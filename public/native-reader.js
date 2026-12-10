const localHosts = new Set(['localhost','127.0.0.1','[::1]']);
const salt = globalThis.crypto?.randomUUID?.() || '';

export async function openNativeReader(status, {location=globalThis.location, request=globalThis.fetch}={}) {
  if (!location || !localHosts.has(location.hostname) || location.protocol !== 'http:') return null;
  const options = {mode:'same-origin', redirect:'error', credentials:'same-origin', cache:'no-store'};
  const endpoint = '/api/reader/';
  const discovery = await request(endpoint+'status',{...options,signal:AbortSignal.timeout(1800)});
  if (!discovery.ok || !(await discovery.json()).available) return null;
  status('Starting the native reader on this computer…');
  const [preparation, vocabulary] = await Promise.all([
    request(endpoint+'prepare',{...options,method:'POST',signal:AbortSignal.timeout(48_000)}),
    request(endpoint+'tokens',options)
  ]);
  if (!preparation.ok || !vocabulary.ok) throw Error('Native reader could not start.');
  const {runtimeInfo} = await preparation.json(), tokens = await vocabulary.json();
  if (runtimeInfo?.backend !== 'native' || !Array.isArray(tokens) || tokens.length !== 5049)
    throw Error('Incompatible native reader.');
  return {runtimeInfo,tokens,async infer(pixels,count,sequence,attention=false) {
    const start = performance.now(), headers = {'Content-Type':'application/octet-stream'};
    if (attention && runtimeInfo.attention) headers['X-Rentak-Decode'] = 'attention';
    if (salt && sequence != null && /^[a-zA-Z0-9_.-]{1,64}$/.test(sequence))
      headers['X-Rentak-Sequence'] = salt+'.'+sequence;
    const response = await request(endpoint+'decode?frames='+count,{
      ...options,method:'POST',body:pixels,headers,signal:AbortSignal.timeout(60_000)
    });
    if (!response.ok) {
      const error=Error(response.status===429?'Another local read is in progress. Try the next phrase.':
        'Native inference unavailable (HTTP '+response.status+').');
      error.busy=response.status===429;
      throw error;
    }
    if (headers['X-Rentak-Decode'] && response.headers.get('Content-Type')?.startsWith('application/json')) {
      const {reading,timing} = await response.json();
      if (!reading || typeof reading.text !== 'string' || !Array.isArray(reading.words)) throw Error('Incomplete native final reading.');
      return {reading,timing:{...timing,nativeRoundTripMs:performance.now()-start}};
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== count*5049*4) throw Error('The native reader returned an incomplete result.');
    const metrics = JSON.parse(response.headers.get('X-Rentak-Metrics') || '{}');
    return {data:new Float32Array(bytes),dims:[count,5049],
      timing:{...metrics,nativeRoundTripMs:performance.now()-start}};
  }};
}

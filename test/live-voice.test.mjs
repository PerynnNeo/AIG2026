import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveObjectURL} from 'node:buffer';
import {createAudienceLink} from '../public/audience-link.js';
import {createLiveOutput} from '../public/live-output.js';
import {bindCloudVoice} from '../public/cloud-voice-setup.js';
import {estimateOutputMs} from '../public/audio-clock.js';
import {listenerSummary} from '../public/live-timing.js';

test('listener timing keeps failed attempts, excludes them from time to understanding and separates warm-up conditions', () => {
  const trial = {source:'webcam',mode:'predictive',warmup:'warm',repairs:0};
  const [warm,cold] = listenerSummary([
    {...trial,outcome:'independent',elapsedMs:100},
    {...trial,outcome:'assisted',elapsedMs:300,repairs:2},
    {...trial,outcome:'abandoned',elapsedMs:900,repairs:1},
    {...trial,warmup:'cold',outcome:'incorrect',elapsedMs:500}
  ]);
  assert.deepEqual([warm.attempted,warm.understood,warm.repairs,warm.medianMs,warm.p95Ms], [3,2,3,200,300]);
  assert.deepEqual([cold.attempted,cold.understood,cold.incorrect,cold.medianMs,cold.p95Ms], [1,0,1,null,null]);
});

function substitute(t, name, value) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {value, configurable:true});
  t.after(() => prior ? Object.defineProperty(globalThis, name, prior) : delete globalThis[name]);
}

function browser(t) {
  const listeners = new Map(), sent = [], handshake = [];
  const location = new URL('http://127.0.0.1:8000/live.html');
  const child = {
    closed:false, focus() {}, close() { this.closed = true; },
    postMessage(data, origin, ports) { handshake.push({data,origin,ports}); }
  };
  const window = {location, open(url) { child.url = new URL(url); return child; },
    addEventListener(type,fn) {listeners.set(type,fn);}, removeEventListener(type) {listeners.delete(type);} };
  class Channel {
    constructor() {
      this.port1 = {postMessage(data) {sent.push(data);}, close() {}};
      this.port2 = {receive: data => this.port1.onmessage({data})};
    }
  }
  substitute(t,'window',window); substitute(t,'location',location); substitute(t,'MessageChannel',Channel);
  const connect = (origin=location.origin, source=child, nonce=child.url.hash.slice(1)) =>
    listeners.get('message')({origin,source,data:{type:'rentak-audience-ready',nonce}});
  return {child,sent,handshake,connect,receive:data => handshake.at(-1).ports[0].receive(data)};
}

test('Audience authenticates its opener session, releases once, and cancels a stale buffer', t => {
  const b = browser(t);
  const events = [];
  const link = createAudienceLink(()=>{},()=>events.push('lost'));
  t.after(()=>link.dispose());
  link.setCaption('Released caption');
  link.open();
  b.connect('https://another.example'); b.connect(undefined, {}); b.connect(undefined, undefined, 'stale-nonce');
  assert.equal(b.handshake.length,0);
  b.connect();
  assert.deepEqual(b.sent,[{type:'caption', text:'Released caption'}]);
  assert.throws(()=>link.play({},()=>true,()=>{},()=>{},()=>{}), /Enable audio/);
  b.receive({type:'activated'});
  const audio = {samples:Float32Array.of(.1,.2),sampleRate:24000};
  let valid = true;
  const callbacks = [()=>valid,()=>events.push('start'),()=>events.push('end'),e=>events.push(e.name)];
  link.play(audio,...callbacks);
  const seq = b.sent.at(-1).seq;
  valid = false; b.receive({type:'buffered',seq});
  assert.equal(b.sent.at(-1).type,'cancel');
  b.receive({type:'started',seq}); b.receive({type:'ended',seq});
  assert.deepEqual(events,['AbortError']);
  valid = true; link.play(audio,...callbacks);
  const next = b.sent.at(-1).seq;
  b.receive({type:'buffered',seq:next});
  assert.deepEqual(b.sent.at(-1),{type:'release',seq:next});
  b.receive({type:'started',seq:next}); b.receive({type:'started',seq:next});
  b.receive({type:'ended',seq:next}); b.receive({type:'ended',seq:next});
  assert.deepEqual(events,['AbortError','start','end']);
  b.receive({type:'leaving'});
  assert.equal(link.state().audienceOpen,false);
  assert.equal(events.at(-1),'lost');
});

function webAudio(t) {
  let starts = 0;
  class Context {
    constructor() {this.state='suspended';}
    async resume() {this.state='running';}
    async close() {this.state='closed';}
    createGain() {return {connect(){},disconnect(){}};}
    createBuffer() {return {copyToChannel(){}};}
    createBufferSource() {return {connect(){},disconnect(){},stop(){},start(){starts++;queueMicrotask(()=>this.onended?.());}};}
    async decodeAudioData() {return {sampleRate:24000,getChannelData:()=>Float32Array.of(.2,.1)};}
  }
  substitute(t,'AudioContext',Context);
  return () => starts;
}
const settled = () => new Promise(resolve=>setImmediate(resolve));

test('cloud release plays only in activated Audience; invalid words and private preparation never leave the device', async t => {
  const b=browser(t), localStarts=webAudio(t), requests=[], starts=[], timings=[];
  substitute(t,'fetch',async (url, options={}) => {
    requests.push([url,options.body]);
    if (url.endsWith('/status')) return Response.json({ready:true});
    return new Response(Uint8Array.of(1),{headers:{'content-type':'audio/mpeg'}});
  });
  const out = createLiveOutput({onLatency:e=>starts.push(e.id),onTiming:e=>timings.push(e)});
  t.after(()=>out.close());
  assert.equal(out.getState().provider,'local');
  out.selectProvider('cloud'); out.setCloudReady(true);
  out.openAudience(); b.connect();
  await assert.rejects(out.setEnabled(true),/Enable audio/);
  b.receive({type:'activated'}); await out.setEnabled(true);
  out.prepareCandidate('private guess'); await settled();
  assert.equal(requests.length,0);
  out.enqueue('expired','stale words',{valid:()=>false}); await settled();
  assert.equal(requests.length,0);
  const inputEndedAt=performance.now();
  out.enqueue('yes','approved words',{valid:()=>true,phraseId:17,jobId:'unit-4',revision:3,endedAt:inputEndedAt}); await settled();
  assert.deepEqual(requests.map(r=>r[0]),['/api/voice/status','/api/voice/speak']);
  assert.deepEqual(JSON.parse(requests[1][1]),{text:'approved words'});
  const seq=b.sent.at(-1).seq;
  const childStart=performance.now()-1;
  b.receive({type:'buffered',seq});
  b.receive({type:'started',seq,at:performance.timeOrigin+childStart,outputAt:performance.timeOrigin+childStart+12});
  assert.deepEqual(starts,['yes']); assert.equal(localStarts(),0);
  out.stop(); assert.equal(b.sent.at(-1).type,'cancel'); assert.equal(out.getState().enabled,false);
  const rows=timings.filter(e=>e.jobId==='unit-4');
  assert.deepEqual(rows.map(e=>e.kind),['queued','synthesis-start','synthesis-ready','audio-ready','playback-start','cancelled']);
  assert.ok(rows.every(e=>e.route==='audience-tab' && e.provider==='cloud' && e.phraseId===17 && e.revision===3 && e.playbackAttempt===rows[0].playbackAttempt));
  assert.equal(rows[0].inputEndedAtMs,inputEndedAt);
  assert.ok(Math.abs(rows[4].atMs-childStart)<.01);
  assert.ok(Math.abs(rows[4].estimatedOutputAtMs-childStart-12)<.01);
  assert.ok(rows[4].receivedAtMs>=rows[4].atMs);
  assert.equal(JSON.stringify(rows).includes('approved words'),false);
});

test('an installed voice works without a reference and is restricted to the room',async t=>{
  const b=browser(t); webAudio(t);
  const played=[];
  substitute(t,'SpeechSynthesisUtterance',class { constructor(text){this.text=text;} });
  substitute(t,'speechSynthesis',{getVoices:()=>[{localService:true,voiceURI:'local',lang:'en-SG'}],
    speak(u){played.push(u.text);queueMicrotask(()=>{u.onstart?.();u.onend?.();});},cancel(){}});
  const timings=[];
  const out=createLiveOutput({onTiming:e=>timings.push(e)}); t.after(()=>out.close());
  out.selectProvider('device');
  await out.setEnabled(true); assert.ok(out.enqueue('a','Good afternoon'));
  await settled(); assert.deepEqual(played,['Good afternoon']); assert.equal(out.enqueue('a','Good afternoon'),false);
  assert.deepEqual(timings.map(e=>e.kind),['queued','device-speech-request','playback-start','playback-end']);
  assert.ok(timings.every(e=>e.route==='room' && e.provider==='device'));
  out.openAudience(); b.connect(); b.receive({type:'activated'});
  await assert.rejects(out.setEnabled(true),/Installed voices/);
});

test('cloud clone sends explicit consent, reports provider verification, and requires confirmation for deletion',async t=>{
  const entries=new Map(), requests=[], changes=[];
  const el=id=>{
    if (!entries.has(id)) entries.set(id,{value:'',checked:false,files:[],addEventListener(){}});
    return entries.get(id);
  };
  substitute(t,'document',{getElementById:el});
  substitute(t,'fetch',async (url, options={})=>{
    requests.push({url,options});
    const clone=options.method==='POST';
    return Response.json({configured:true,source:clone?'clone':'none',ready:false,requiresVerification:clone,canDelete:clone});
  });
  const ui=bindCloudVoice({setCloudReady:(...args)=>changes.push(args)});
  assert.equal(requests.length,0);
  await ui.refresh();
  el('clone-sample').files=[new File([Uint8Array.of(1)],'consented.wav')]; el('clone-name').value='My voice';
  el('create-clone').onclick(); assert.equal(requests.length,1);
  el('clone-consent').checked=true; el('create-clone').onclick(); await settled();
  assert.equal(requests[1].options.body.get('consent'),'true');
  assert.equal(requests[1].options.body.get('sample').name,'consented.wav');
  assert.equal(el('verify-cloud').hidden,false); assert.equal(changes.at(-1)[0],false);
  el('delete-clone').onclick(); assert.equal(requests.length,2);
  el('delete-clone').onclick(); await settled();
  assert.equal(requests.at(-1).options.method,'DELETE');
  assert.equal(el('verify-cloud').hidden,true);
});

test('remembered reference is a bounded mono WAV with leading silence and original file metadata removed',async t=>{
  browser(t);
  const rate=48000, length=rate*18;
  const signal=new Float32Array(length);
  for(let i=rate*2;i<length;i++) signal[i]=0.4*Math.sin(i/20);
  class Decoder {
    async decodeAudioData() {return {sampleRate:rate,length,numberOfChannels:2,getChannelData:()=>signal};}
  }
  substitute(t,'OfflineAudioContext',Decoder);
  const output=createLiveOutput(); t.after(()=>output.close());
  const prepared=await output.setReference(new File([Uint8Array.of(1)],'private-source-filename.m4a'));
  assert.equal(prepared.seconds,10);
  assert.equal(prepared.recording.type,'audio/wav');
  assert.equal(prepared.recording.name,undefined);
  const bytes=new DataView(await prepared.recording.arrayBuffer());
  assert.equal(bytes.byteLength,44+2*10*24000);
  assert.equal(bytes.getUint16(22,true),1);
  assert.equal(bytes.getUint32(24,true),24000);
  const samples=new Int16Array(bytes.buffer,44);
  assert.ok(samples.slice(2400,4800).some(value=>value!==0));
});

test('Audience page rejects stale sequence numbers and duplicate releases and stops on cancellation',async t=>{
  const elements=new Map(), messages=[], listeners=new Map(), started=[], stopped=[];
  const el=id=>{if(!elements.has(id))elements.set(id,{});return elements.get(id);};
  class Context {
    async resume(){this.state='running';}
    createBuffer(){return {copyToChannel(){}};}
    createBufferSource(){return {connect(){},disconnect(){},start(){started.push(this);},stop(){stopped.push(this);}};}
  }
  const owner={postMessage(){}}, location={hash:'#nonce',origin:'https://app.example'};
  const window={opener:owner,AudioContext:Context,addEventListener:(event,callback)=>listeners.set(event,callback)};
  substitute(t,'window',window); substitute(t,'document',{getElementById:el});
  substitute(t,'location',location); substitute(t,'setInterval',()=>{});
  await import('../public/audience.js');
  const port={postMessage:event=>messages.push(event),close(){}};
  const connect={source:owner,origin:location.origin,data:{type:'rentak-audience-connect',nonce:'nonce'},ports:[port]};
  listeners.get('message')({...connect,origin:'https://others.example'}); assert.equal(port.onmessage,undefined);
  listeners.get('message')(connect);
  await el('arm').onclick();
  const send=data=>port.onmessage({data});
  send({type:'caption',text:'Public words'}); assert.equal(el('released').textContent,'Public words');
  send({type:'draft',text:'Private draft'}); assert.equal(el('released').textContent,'Public words');
  const buffer=seq=>({type:'buffer',seq,rate:24000,samples:Float32Array.of(0.3)});
  send(buffer(1)); assert.equal(started.length,0);
  send({type:'release',seq:1}); send({type:'release',seq:1}); assert.equal(started.length,1);
  send({type:'cancel',seq:1}); assert.equal(stopped.length,1);
  send(buffer(1)); send({type:'release',seq:1}); assert.equal(started.length,1);
  send(buffer(2)); send({type:'cancel',seq:2}); send({type:'release',seq:2}); assert.equal(started.length,1);
  assert.equal(messages.filter(x=>x.type==='started').length,1);
});

test('browser estimates local device presentation only when an output timestamp exists',()=>{
  assert.equal(estimateOutputMs({},2),undefined);
  assert.equal(estimateOutputMs({getOutputTimestamp:()=>({contextTime:2,performanceTime:0})},2),undefined);
  assert.equal(estimateOutputMs({getOutputTimestamp:()=>({contextTime:2,performanceTime:300})},2.125),425);
});

test('manual replay uses the same job revision, a distinct attempt, and cache readiness without a second synthesis', async t=>{
  browser(t); webAudio(t);
  const timings=[], requests=[];
  substitute(t,'fetch',async url=>{
    requests.push(url);
    return url.endsWith('/status') ? Response.json({ready:true}) :
      new Response(Uint8Array.of(1),{headers:{'content-type':'audio/mpeg'}});
  });
  const out=createLiveOutput({onTiming:row=>timings.push(row)});
  t.after(()=>out.close()); out.selectProvider('cloud'); out.setCloudReady(true); await out.setEnabled(true);
  const meta={jobId:'same-job',revision:2,phraseId:7};
  assert.ok(out.enqueue('same-job','a released sentence',meta)); await settled();
  assert.ok(out.enqueue('same-job','a released sentence',{...meta,replay:true,releaseKind:'replay'})); await settled();
  const replay=timings.filter(row=>row.releaseKind==='replay');
  assert.deepEqual(replay.map(row=>row.kind),['queued','audio-ready','playback-start','playback-end']);
  assert.ok(replay.every(row=>row.jobId==='same-job' && row.revision===2 && row.playbackAttempt!==timings[0].playbackAttempt));
  assert.equal(replay[1].audioPath,'cache'); assert.equal(replay[1].cacheHit,true);
  assert.equal(requests.filter(url=>url.endsWith('/speak')).length,1);
});

test('typed-only trace export preserves job, revision and stage clocks while excluding sentence and voice data',async t=>{
  const elements=new Map(), target=new EventTarget();
  const el=id=>{if(!elements.has(id))elements.set(id,{value:'final'});return elements.get(id);};
  let saved;
  substitute(t,'document',{getElementById:el,createElement:()=>({click(){saved=resolveObjectURL(this.href);}})});
  substitute(t,'window',target); substitute(t,'MutationObserver',class {observe(){}});
  await import('../public/live-replay.js');
  const detail={kind:'queued',phraseId:'p-1',jobId:'j-2',revision:3,playbackAttempt:4,route:'room',
    provider:'local',atMs:125, text:'private sentence',speakerName:'private voice',filename:'private recording.wav'};
  target.dispatchEvent(new CustomEvent('rentak:timing',{detail}));
  target.dispatchEvent(new CustomEvent('rentak:timing',{detail:{...detail,kind:'audio-ready',atMs:178,cacheHit:true}}));
  el('export-trace').onclick();
  const result=JSON.parse(await saved.text());
  assert.equal(result.source,'typed'); assert.equal(result.traceStartMs,125);
  assert.deepEqual(result.events.map(r=>[r.kind,r.elapsedMs,r.revision,r.jobId,r.playbackAttempt]),
    [['queued',0,3,'j-2',4],['audio-ready',53,3,'j-2',4]]);
  assert.equal(result.events[1].cacheHit,true);
  assert.equal(JSON.stringify(result).includes('private'),false);
});

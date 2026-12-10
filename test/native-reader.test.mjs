import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { openNativeReader } from '../public/native-reader.js';
import { createRentakServer } from '../server.mjs';
import { createNativeReader } from '../server/native-reader.mjs';

test('native discovery never sends a request on a hosted origin', async () => {
  for(const location of [{hostname:'rentak.example',protocol:'https:'},{hostname:'localhost.example',protocol:'http:'}]){
    assert.equal(await openNativeReader(()=>{}, {location,request:()=>assert.fail('unexpected request')}),null);
  }
});

test('native client returns the same float grid shape and keeps camera bytes on same origin', async () => {
  const calls=[], bytes=new Uint8Array(2*88*88), values=Float32Array.from({length:2*5049},(_,i)=>-i);
  const request=async(url,opts)=>{
    calls.push({url,opts});
    if(url.endsWith('/status'))return Response.json({available:true});
    if(url.endsWith('/prepare'))return Response.json({runtimeInfo:{backend:'native'}});
    if(url.endsWith('/tokens'))return Response.json(Array(5049).fill('a'));
    return new Response(values.buffer,{headers:{'X-Rentak-Metrics':'{"modelMs":7.1}'}});
  };
  const reader=await openNativeReader(()=>{}, {location:{protocol:'http:',hostname:'127.0.0.1'},request});
  const output=await reader.infer(bytes,2,'phrase-7');
  assert.deepEqual(output.dims,[2,5049]);assert.equal(output.data[15],-15);
  assert.equal(output.timing.modelMs,7.1);
  const last=calls.at(-1);
  assert.equal(last.opts.body,bytes);
  assert.match(last.opts.headers['X-Rentak-Sequence'],/\.phrase-7$/);
  assert.ok(calls.every(({url,opts})=>url.startsWith('/api/reader/')&&opts.redirect==='error'&&opts.mode==='same-origin'));
});

async function start(t,nativeReader){
  const stateDir=await mkdtemp(path.join(tmpdir(),'rentak-native-account-'));
  const app=createRentakServer({nativeReader,stateDir});app.listen(0,'127.0.0.1');await once(app,'listening');
  const origin='http://127.0.0.1:'+app.address().port;
  t.after(async()=>{app.closeAllConnections();await new Promise(resolve=>app.close(resolve));await rm(stateDir,{recursive:true,force:true});});
  const registration=await fetch(origin+'/api/account/register',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({username:'native-reader',password:'fixture password'})});
  assert.equal(registration.status,201);
  const cookie=registration.headers.get('set-cookie').split(';')[0];
  return {origin,cookie,post:(suffix,body,options={})=>fetch(origin+'/api/reader/'+suffix,{
    method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/octet-stream',...options.headers},body,signal:options.signal
  })};
}

test('only an attention-capable final requests a decoded reading from the local server', async () => {
  const modes=[];
  const reading={text:'BLUE',words:[],continuousCandidate:{text:'BLEW',words:[]}};
  const request=async(url,opts)=>{
    if(url.endsWith('/status'))return Response.json({available:true});
    if(url.endsWith('/prepare'))return Response.json({runtimeInfo:{backend:'native',attention:true}});
    if(url.endsWith('/tokens'))return Response.json(Array(5049).fill('a'));
    modes.push(opts.headers['X-Rentak-Decode']);
    if(opts.headers['X-Rentak-Decode'])return Response.json({reading,timing:{modelMs:5,finalDecodeMs:10}});
    return new Response(new Float32Array(2*5049).buffer);
  };
  const native=await openNativeReader(()=>{}, {location:{protocol:'http:',hostname:'localhost'},request});
  const pixels=new Uint8Array(2*88*88);
  assert.equal((await native.infer(pixels,2,'p1')).data.length,2*5049);
  const final=await native.infer(pixels,2,'p1',true);
  assert.deepEqual(final.reading,reading);
  assert.equal(final.timing.finalDecodeMs,10);
  assert.deepEqual(modes,[undefined,'attention']);
});

function packet(meta,bytes=Buffer.alloc(0)) {
  const json=Buffer.from(JSON.stringify(meta)), header=Buffer.alloc(8);
  header.writeUInt32LE(json.length);header.writeUInt32LE(bytes.length,4);
  return Buffer.concat([header,json,bytes]);
}

test('loopback handles malformed input, cancellation, bounded work and worker restart',async t=>{
  const project=await mkdtemp(path.join(tmpdir(),'rentak-reader-test-'));
  t.after(()=>rm(project,{recursive:true,force:true}));
  for(const file of ['scripts/native_reader.py','lipread_ctc.int8.onnx','tokens.json',
    process.platform==='win32'?'venv/Scripts/python.exe':'venv/bin/python']){
    const filename=path.join(project,file);await mkdir(path.dirname(filename),{recursive:true});await writeFile(filename,'');
  }
  let workers=0, blocked, killed=0, entered;
  const nativeReader=createNativeReader({project,directory:project,spawnWorker(){
    workers++;
    const child=new EventEmitter();
    child.stdin=new PassThrough();child.stdout=new PassThrough();
    child.kill=()=>{killed++;child.stdin.end();child.stdout.end();};
    const parts=[];
    child.stdin.on('data',buf=>{
      parts.push(buf);
      if(parts.length!==3)return;
      const frames=parts[2].length/7744;parts.length=0;
      if(blocked){entered();return;}
      const result=packet({modelMs:3},Buffer.alloc(frames*5049*4));
      child.stdout.write(result.subarray(0,5));child.stdout.write(result.subarray(5,9));child.stdout.write(result.subarray(9));
    });
    child.stdout.write(packet({backend:'native',provider:'test',threads:1}));return child;
  }});
  const {origin,cookie,post}=await start(t,nativeReader), bytes=Buffer.alloc(2*7744);
  assert.equal((await post('decode?frames=2',bytes,{headers:{Origin:'https://elsewhere.example'}})).status,403);
  assert.equal((await post('decode?frames=301',bytes)).status,400);
  assert.equal((await post('decode?frames=2',bytes.subarray(0,20))).status,400);
  assert.equal((await post('decode?frames=2',Buffer.alloc(bytes.length+1))).status,413);
  assert.equal((await post('decode?frames=2',bytes,{headers:{'Content-Type':'application/json'}})).status,415);
  assert.equal(workers,0);
  assert.equal((await fetch(origin+'/api/reader/tokens',{headers:{Cookie:cookie}})).status,503);
  assert.equal((await post('prepare')).status,200);
  const ran=await post('decode?frames=2',bytes);assert.equal(ran.status,200);assert.equal((await ran.arrayBuffer()).byteLength,2*5049*4);
  const gate=new Promise(resolve=>{entered=resolve;});
  blocked=true;
  const abort=new AbortController();
  const pending=post('decode?frames=2',bytes,{signal:abort.signal});await gate;
  assert.equal((await post('decode?frames=2',bytes)).status,429);
  const failed=assert.rejects(pending,{name:'AbortError'});abort.abort();await failed;
  for(let i=0;i<50&&!killed;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(killed,1);blocked=false;
  assert.equal((await post('decode?frames=2',bytes)).status,200);assert.equal(workers,2);
});

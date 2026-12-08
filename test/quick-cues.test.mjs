import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';

const read = file => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
function page(options = {}) {
  const records = options.records || new Map();
  const store = {getItem:k=>records.get(k)||null, setItem:(k,v)=>records.set(k,v)};
  const elements = new Map(), listeners = {};
  function element(id) {
    if (!elements.has(id)) elements.set(id, {id,style:{},dataset:{},elements:[],value:'',textContent:'',innerHTML:'',hidden:false,
      classList:{add(){},toggle(){}},firstElementChild:{style:{}},querySelector(){return null;},focus(){},reset(){},replaceChildren(){},
      addEventListener(key,fn){this['on'+key]=fn;},setAttribute(){},removeAttribute(){}});
    return elements.get(id);
  }
  let camera, timer;
  const state = {clock:0};
  const context = vm.createContext({performance:{now:()=>state.clock},crypto:{randomUUID,getRandomValues:a=>a.fill(1)},
    localStorage:store, sessionStorage:{getItem:()=>options.loan?'true':null},
    location:{hash:'#quick',href:'',replace(url){this.href=url;}},
    history:{pushState(_a,_b,h){context.location.hash=h;}},
    document:{getElementById:element,querySelector:element,querySelectorAll:()=>[],addEventListener:(k,fn)=>listeners[k]=fn},
    addEventListener(){},clearTimeout(){timer=null;},setTimeout(fn,ms){timer={fn,ms};return 1;},
    SilentCamera:class{constructor(_canvas,onFrame){this.onFrame=onFrame;this.active=false;this.roi={x:0.5,y:0.63,width:0.29};camera=this;}
      start(mode){this.mode=mode;this.active=true;return true;}stop(){this.active=false;}}});
  context.window=context;
  for(const name of ['account-context.js','account-scope.js','cue-vocabulary.js','engine.js','examples.js','screens.js','lab.js'])vm.runInContext(read(name),context,{filename:name});
  const run=expr=>vm.runInContext(expr,context);
  const click=id=>listeners.click({target:{closest:()=>({id,dataset:{}})}});
  const save=(cue,message='')=>{element('new-cue-word').value=cue;element('new-cue-text').value=message;element('add-cue-form').onsubmit({preventDefault(){}});};
  // Numeric test-only patch features. No webcam, Chromium process, model, or network is used.
  function capture(shape,variation=0) {
    const start=state.clock+3500;state.clock=start;click('record');const bound=timer?.ms;
    let elapsed=0;
    for(;elapsed<=2520 && run('Boolean(capture)');elapsed+=35){
      state.clock=start+elapsed;
      const u=(elapsed-480-variation*5)/495;
      const scale=u>0&&u<1?(1+variation*0.015)*Math.sin(Math.PI*u):0;
      const v=[0.2,0.45,0.08,0.49];
      if(shape==='greeting')v[0]+=0.37*scale;
      if(shape==='other')v[1]+=0.7*scale;
      camera.onFrame({t:state.clock,v,reason:'fixture'});
    }
    const early=!run('Boolean(capture)'); if(!early && timer){state.clock=start+2550;timer.fn();}
    return {bound,early,elapsed};
  }
  const share=id=>listeners.click({target:{closest:()=>({dataset:{share:id}})}});
  return {records,run,click,share,element,save,capture,context,camera};
}

test('Live quick cue route creates a phrase and enrols actual matcher input in offline crop mode',async()=>{
  assert.match(read('live.html'),/href="index.html#quick"/);
  assert.match(read('communication.html'),/singlecue:"Selected after a single-cue suggestion"/);
  const p=page();
  assert.equal(p.run('view'),'teach');assert.equal(p.run('mode'),'patch');assert.equal(p.run('source'),'live');
  p.save('Morning','Good morning, everyone!');
  const profile=JSON.parse(p.records.get('silent-speech.wireframe.personal.v1'));
  assert.equal(profile.phrases.find(x=>x.cue==='Morning').message,'Good morning, everyone!');
  assert.equal(profile.phrases[0].slots[0].label,'Drink');
  await p.run('power()'); assert.equal(p.camera.mode,'patch');
  for(let i=0;i<3;i++){const result=p.capture('greeting',i);assert.equal(result.bound,2550);assert.equal(result.early,true);assert.ok(result.elapsed<1850);}
  assert.equal(p.run('takesFor(teaching).length'),3);
  p.capture('greeting',2);assert.equal(p.run('takesFor(teaching).length'),3);
  p.click('try-live');p.capture('greeting',4);
  assert.equal(p.run('last.result.state'),'candidate');
  assert.match(p.element('decision').innerHTML,/Good morning, everyone!/);
  assert.match(p.element('decision').innerHTML,/data-share=/);
  assert.equal(p.context.location.href,'');
  p.capture('other',4);
  assert.equal(p.run('last.result.state'),'unknown');assert.doesNotMatch(p.element('decision').innerHTML,/data-share=/);
  assert.equal(p.capture('rest').early,false);assert.equal(p.run('last.result.state'),'retry');
  p.capture('greeting',4);
  const expected=p.run('last.result.ranks[0].id');
  p.share('unknown-id');assert.equal(p.context.location.href,'');
  p.share(expected);assert.equal(p.context.location.href,'communication.html#singlecue='+expected);
  const reopened=page({records:p.records});assert.equal(reopened.run('view'),'recognize');assert.equal(reopened.run('eligible().length'),1);
  reopened.context.location.hash='#live';reopened.run('route()');
  assert.equal(reopened.run('mode'),'mesh');assert.equal(reopened.run('quickMode'),false);
});

test('two trained cues keep distance and margin scoring; blind trials run the full frozen capture',async()=>{
  const p=page();await p.run('power()');
  p.save('Hello');for(let i=0;i<3;i++)p.capture('greeting',i);
  p.save('Different','Select the other phrase');for(let i=0;i<3;i++)p.capture('other',i);
  p.click('try-live');p.capture('other',4);
  assert.equal(p.run('last.result.state'),'match');assert.equal(p.run('cueName(last.result.ranks[0].id)'),'Different');
  p.run('setView("test");startTest()');const result=p.capture('greeting',5);
  assert.equal(result.bound,2550);assert.equal(result.early,false);
  assert.equal(p.run('testSession.rows.length'),1);
  assert.equal(p.run('testSession.model.length'),2);assert.equal(p.run('quickMode'),false);
  assert.equal(JSON.parse(p.records.get('silent-speech.recognition.v2')).logs.length,1);
});

test('cue creation preserves saved phrasebook fields and private loan sessions',()=>{
  const p=page();p.save('Hello');p.save('HELLO','Different words');
  const profile=JSON.parse(p.records.get('silent-speech.wireframe.personal.v1'));
  assert.equal(profile.phrases.filter(x=>x.cue.toLowerCase()==='hello').length,1);
  assert.equal(profile.phrases.at(-1).message,'Hello');assert.match(p.element('add-cue-note').textContent,/already has/);
  const borrower=page({loan:true});assert.equal(borrower.context.location.href,'communication.html#speak');
  borrower.save('Private');assert.equal(borrower.records.size,0);
});

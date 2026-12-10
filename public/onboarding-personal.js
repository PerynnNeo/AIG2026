import {createPersonalizer} from "./live-learning.js";

const $=id=>document.getElementById(id);

// Only confirmed training examples enter the matcher. A test capture is
// transient and never passes through the account save endpoint.
export function testPersonalPhrase(phrase,signature,intent){
  const learner=createPersonalizer({storage:null});
  learner.setCalibration(phrase.samples);
  const match=learner.suggest(signature);
  const recognised=match?.text??null;
  const expected=intent==="phrase"?phrase.text:null;
  return {recognised,expected,correct:recognised===expected};
}

export function createPersonalPractice(){
  let phrase=null,active=false,result=null;
  function setPhrase(value){
    phrase=value;
    result=null;
    $("personal-label").value=phrase?.text??"";
    $("personal-label").readOnly=!!phrase;
    $("personal-count").textContent=phrase?`${phrase.samples.length} of 2 examples saved.`:"";
    $("personal-change").hidden=!phrase;
    $("personal-reset").hidden=true;
    $("personal-result").textContent="";
  }
  function leave(){
    active=false;setPhrase(null);
    $("personal-consent").checked=false;
    $("personal-intent").value="phrase";
    $("personal-trial").hidden=true;
    $("personal-next").hidden=true;
    $("personal-again").hidden=true;
  }
  function describe(){
    const trial=phrase.nextTake===null;
    const count=phrase.samples.length;
    $("practice-title").textContent=trial?"Try a fresh take":"Teach your phrase";
    $("reading-text").textContent=trial?"Recognition test":phrase.text;
    $("reading-count").textContent=`${count} of 2`;
    $("reading-progress").max=2;
    $("reading-progress").value=count;
    $("round-label").textContent=trial?"Test attempts stay unsaved.":`Example ${phrase.nextTake} of 2`;
    $("round-dots").replaceChildren();
    $("short-prompt-label").textContent=trial?"Fresh test attempt":"Silently mouth your chosen phrase";
    $("paragraph-prompt").hidden=true;
    $("personal-trial").hidden=!trial;
    $("personal-next").hidden=false;
    $("personal-live").hidden=!trial;
  }
  function score(signature,intent){
    result=testPersonalPhrase(phrase,signature,intent);
    const observed=result.recognised?`Recognised “${result.recognised}”.`:"No match.";
    const expected=result.expected?`Expected “${result.expected}”.`:"Expected no match.";
    $("personal-result").textContent=observed+" "+expected;
  }
  return {setPhrase,leave,describe,score,
    start(){active=true;result=null;},
    retry(){result=null;$("personal-result").textContent="";},
    get phrase(){return phrase;},
    get active(){return active;},
    get testing(){return active&&phrase?.nextTake===null;},
    get hasResult(){return result!==null;}
  };
}

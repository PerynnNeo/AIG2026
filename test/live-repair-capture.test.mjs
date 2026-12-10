import test from "node:test";
import assert from "node:assert/strict";
import {createRepairCapture} from "../public/live-repair-capture.js";

test("a fresh detection with pre-roll belongs to the private word correction", async () => {
  const capture=createRepairCapture();
  const beforeClick=performance.now()-25;
  const result=capture.request(new AbortController().signal);
  capture.start({phraseId:"word",onsetWall:beforeClick});
  assert.ok(capture.owns("word"));
  capture.candidate("word","Mum");
  assert.ok(capture.end({phraseId:"word",reason:"pause"}));
  assert.equal(await result,"Mum");
  assert.equal(capture.owns("word"),false);
});

test("aborting before delayed detection consumes only the cancelled movement", async () => {
  const capture=createRepairCapture(), controller=new AbortController();
  const result=capture.request(controller.signal);
  const onset=performance.now();
  controller.abort();
  await assert.rejects(result,{name:"AbortError"});
  capture.start({phraseId:"cancelled",onsetWall:onset});
  assert.ok(capture.end({phraseId:"cancelled",reason:"pause"}));
  capture.start({phraseId:"conversation",onsetWall:performance.now()+1});
  assert.equal(capture.owns("conversation"),false);
});

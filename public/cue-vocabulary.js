"use strict";
function freshDefaultCues() { return [
  {id:"kopi", cue:"kopi", message:"One kopi-o kosong, takeaway, please.", group:"Hawker", icon:"cup", slots:[
    {label:"Drink",match:"kopi-o kosong",options:["kopi-o kosong","teh-o kosong","kopi-c"]},
    {label:"Serving",match:"takeaway",options:["takeaway","to have here"]}]},
  {id:"card", cue:"card", message:"Can I pay by card?", group:"Hawker", icon:"card"},
  {id:"takeaway", cue:"takeaway", message:"Takeaway, please.", group:"Hawker", icon:"bag"},
  {id:"repeat", cue:"repeat", message:"Could you say that again?", group:"Everyday", icon:"repeat"},
  {id:"thanks", cue:"thanks", message:"Thank you for waiting.", group:"Everyday", icon:"heart"},
  {id:"wait", cue:"wait", message:"Please give me a moment.", group:"Travel", icon:"time"}
].map(p => ({...p, lang:"en-SG", tapOnly:false})); }
const cueProfileKey = globalThis.rentakStorageKey?.("silent-speech.wireframe.personal.v1") ?? "silent-speech.wireframe.personal.v1";
function saveCueForTraining(storage, cueText, exactText) {
  const cue = cueText.trim(), message = exactText.trim() || cue;
  if (!cue || cue.length > 40 || message.length > 350) throw Error("Enter a cue of up to 40 characters and a message of up to 350.");
  const saved = storage.getItem(cueProfileKey);
  const profile = saved ? JSON.parse(saved) : { phrases: freshDefaultCues(), prefs: { large: false, home: "Hawker" } };
  if (!Array.isArray(profile?.phrases)) throw Error("Open your phrasebook to check its saved vocabulary.");
  const existing = profile.phrases.find(p => p.cue?.toLocaleLowerCase() === cue.toLocaleLowerCase());
  if (existing) {
    if (existing.tapOnly || existing.message !== message) throw Error("This cue already has a phrasebook entry. Choose it from the list or edit its wording in the phrasebook.");
    return existing;
  }
  const entry = { id: crypto.randomUUID(), cue, message, group: "Everyday", lang: "en-SG", tapOnly: false, icon: "chat", slots: [] };
  profile.phrases.push(entry);
  storage.setItem(cueProfileKey, JSON.stringify(profile));
  return entry;
}

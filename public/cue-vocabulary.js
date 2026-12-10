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

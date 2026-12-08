const asset = new URL('./models/conversation-tm1-v1.json', import.meta.url);
let loaded;

export function readConversationCorpus(data) {
  if (data?.format !== 1 || !data.one || !data.two) throw Error('Unsupported conversation model.');
  function table(rows) {
    const result = new Map();
    for (const [context, [total, candidates]] of Object.entries(rows)) {
      if (!Number.isSafeInteger(total) || total < 1) throw Error('Invalid conversation model count.');
      const counts = new Map(Object.entries(candidates));
      let kept = 0;
      for (const count of counts.values()) {
        if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid continuation count.');
        kept += count;
      }
      if (kept > total) throw Error('Invalid conversation model total.');
      result.set(context,{counts,total,missing:total-kept});
    }
    return result;
  }
  return {one:table(data.one),two:table(data.two)};
}

export function loadConversationCorpus() {
  if (!loaded) {
    loaded = fetch(asset,{cache:'force-cache',mode:'same-origin'})
      .then(response => {
        if (!response.ok) throw Error('Conversation model unavailable.');
        return response.json();
      })
      .then(readConversationCorpus)
      .catch(error => { loaded = undefined; throw error; });
  }
  return loaded;
}

const appPages = new Set(['/','/index.html','/live.html','/sentence.html','/communication.html','/wearable.html','/handover.html','/audience.html']);

export function appDestination(next, mode) {
  const home = mode === 'typing' ? '/live.html#type' : '/live.html';
  if (!next) return home;
  try {
    const url = new URL(next, location.origin);
    if (url.origin === location.origin && !url.username && !url.password && appPages.has(url.pathname)) {
      if (['/','/index.html','/live.html'].includes(url.pathname) && !url.hash && !url.search) return home;
      return url.pathname + url.search + url.hash;
    }
  } catch { /* Open Live if the original link is unavailable. */ }
  return home;
}

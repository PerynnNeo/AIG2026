(() => {
  const account = globalThis.rentakAccount;
  const standalone = globalThis.rentakStandalone === true && !account;
  globalThis.rentakStorageKey = key => standalone ? key : 'rentak.user.' + (account?.id || 'unavailable') + '.' + key;
  if (standalone) return;

  function leave() {
    document.documentElement.hidden = true;
    window.speechSynthesis?.cancel();
    location.replace('/onboarding.html');
  }
  if (!account?.id) { leave(); return; }
  async function verifySession() {
    try {
      const response = await fetch('/api/account/session', {cache:'no-store', credentials:'same-origin'});
      if (!response.ok) return;
      const session = await response.json();
      if (session.account?.id !== account.id || !session.account.completed) leave();
    } catch { /* A temporarily disconnected tab keeps its own storage namespace. */ }
  }
  document.addEventListener('DOMContentLoaded', () => {
    for (const link of document.querySelectorAll('[data-account-link]')) link.hidden = false;
  });
  window.addEventListener('storage', event => {
    if (event.key === 'rentak.account.changed.v1' || event.key === null) void verifySession();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void verifySession();
  });
  window.addEventListener('pagehide', event => {
    if (event.persisted) document.documentElement.hidden = true;
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
})();

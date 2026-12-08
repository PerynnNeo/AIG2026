export function accountHeaders(headers = {}) {
  const id = globalThis.rentakAccount?.id;
  return id ? {...headers, 'X-Rentak-Account':id} : headers;
}

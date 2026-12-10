// Match laptop.py's printed spelling before URL normalization or DNS lookup.
export function parseLaptopCameraLink(raw) {
  if (typeof raw !== 'string' || raw.length > 128) return null;
  const match = /^http:\/\/([\d.]+):([1-9]\d{0,4})(\/[\w-]{22}\/stream\.mjpg)$/.exec(raw);
  if (!match) return null;
  const [, host, port, path] = match;
  const octets = host.split('.');
  if (octets.length !== 4 || Number(port) > 65535 ||
      octets.some(value => !/^(?:0|[1-9]\d{0,2})$/.test(value) || Number(value) > 255)) return null;
  const [first, second] = octets.map(Number);
  const privateHost = host === '127.0.0.1' || first === 10 ||
    (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
  return privateHost ? {host, port:Number(port), path} : null;
}

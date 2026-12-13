import dns from 'node:dns/promises';
import net from 'node:net';

// Guarda anti-SSRF para downloads disparados por mensagem do Discord
// (imagens linkadas e anexos): só http(s), sem credenciais na URL, e o host
// precisa resolver para endereço público — nada de loopback, rede privada,
// link-local ou metafadados de nuvem (169.254.169.254). Redirects são
// seguidos manualmente e cada salto é revalidado.

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127)
      || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    return v === '::1' || v === '::' || v.startsWith('fe80:') || v.startsWith('fc') || v.startsWith('fd')
      || v.startsWith('ff') || v.startsWith('2001:db8:') || v.startsWith('::ffff:');
  }
  return false;
}

export async function assertPublicUrl(rawUrl, lookup = dns.lookup, { all = true } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('URL inválida');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`protocolo não permitido: ${url.protocol}`);
  if (url.username || url.password) throw new Error('URL com credenciais não é permitida');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`host não público: ${host}`);
    return url;
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error(`host não público: ${host}`);
  let records;
  try {
    records = await lookup(host, { all, verbatim: true });
  } catch {
    throw new Error(`não consegui resolver o host: ${host}`);
  }
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0 || list.some((r) => isPrivateIp(r.address))) throw new Error(`host não público: ${host}`);
  return url;
}

// fetch com redirect manual: revalida a URL de cada salto (o destino de um
// redirect também precisa ser público) e limita a quantidade de saltos.
export async function safeFetch(rawUrl, { fetchImpl = fetch, maxRedirects = 3, lookup } = {}) {
  let current = rawUrl;
  for (let hop = 0; ; hop += 1) {
    if (hop > maxRedirects) throw new Error('redirects demais ao baixar arquivo');
    const url = await assertPublicUrl(current, lookup);
    const res = await fetchImpl(url, { redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) return res;
      current = new URL(location, url).href;
      continue;
    }
    return res;
  }
}

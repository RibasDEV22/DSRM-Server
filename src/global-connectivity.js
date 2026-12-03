import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function developerAccess(env) {
  const key = env.DEVLOPER_MODE_KEY;
  const expected = typeof key === 'string' && key.length >= 12 ? createHash('sha256').update(key).digest() : null;
  const limits = new Map();
  const verifyCode = (client, code) => {
    const now = Date.now();
    for (const [ip, value] of limits) if (value.until <= now) limits.delete(ip);
    let limit = limits.get(client.ip);
    if (!limit) {
      if (limits.size >= 4096) return false;
      limits.set(client.ip, limit = { until: now + 300000, count: 0 });
    }
    if (++limit.count > 5 || !expected || typeof code !== 'string' || code.length > 256) return false;
    return timingSafeEqual(expected, createHash('sha256').update(code).digest());
  };
  // A separate domain-separated signing key; rotating the developer password invalidates all grants.
  const signing = expected ? createHmac('sha256', expected).update('DSR-NE developer grant v1').digest() : null;
  const ttlMs = 180 * 24 * 60 * 60 * 1000;
  const sign = body => createHmac('sha256', signing).update(body).digest('base64url');
  verifyCode.issue = () => {
    if (!signing) return undefined;
    const body = `v1.${Date.now() + ttlMs}.${randomBytes(24).toString('base64url')}`;
    return `${body}.${sign(body)}`;
  };
  verifyCode.resume = token => {
    if (!signing || typeof token !== 'string' || token.length > 160 || !/^v1\.\d{13}\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const parts = token.split('.');
    const expires = Number(parts[1]), now = Date.now();
    if (!Number.isSafeInteger(expires) || expires <= now || expires > now + ttlMs) return false;
    const body = parts.slice(0, 3).join('.');
    return timingSafeEqual(Buffer.from(parts[3]), Buffer.from(sign(body)));
  };
  return verifyCode;
}

export function cloudflareTurn(env, fetcher = fetch) {
  const id = env.CLOUDFLARE_TURN_KEY_ID, token = env.CLOUDFLARE_TURN_API_TOKEN;
  if (!id && !token) return async () => [];
  if (!id || !token || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Incomplete Cloudflare TURN configuration');
  const ttl = 86400;
  let windowStart = 0, issued = 0;
  const perIp=new Map();
  return async client => {
    if (client.turnUntil > Date.now() + 3600000) return client.turn;
    if (client.turnPending) return client.turnPending;
    const now = Date.now();
    if (now - windowStart >= 60000) { windowStart = now; issued = 0; perIp.clear(); }
    const count=perIp.get(client.ip)??0;
    if (issued >= 60 || count>=8 || (client.turnRetryAt ?? 0) > now) return [];
    issued++; perIp.set(client.ip,count+1);
    client.turnRetryAt = now + 30000;
    client.turnPending = (async () => {
      try {
        const res = await fetcher('https://rtc.live.cloudflare.com/v1/turn/keys/' + id + '/credentials/generate-ice-servers', {
          method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ ttl }), signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error('TURN provider rejected request');
        const body = await res.json();
        if (!Array.isArray(body.iceServers)) throw new Error('Invalid TURN response');
        const result = [];
        for (const entry of body.iceServers) {
          const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls]).filter(url => typeof url === 'string' && /^(stuns?|turns?):[^\s]+$/.test(url) && !/:53(?:\?|$)/.test(url));
          const turn = urls.filter(url => /^turns?:/.test(url));
          const stun = urls.filter(url => /^stuns?:/.test(url));
          if (stun.length) result.push({ urls: stun });
          if (turn.length && typeof entry.username === 'string' && typeof entry.credential === 'string') result.push({ urls: turn, username: entry.username, credential: entry.credential });
        }
        if (!result.some(s => s.urls.some(url => /^turns?:/.test(url)))) throw new Error('No relay credentials');
        client.turn = result; client.turnUntil = Date.now() + ttl * 1000;
        return result;
      } catch {
        return client.turnUntil > Date.now() ? client.turn : [];
      } finally { client.turnPending = null; }
    })();
    return client.turnPending;
  };
}

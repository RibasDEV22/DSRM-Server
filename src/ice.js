import { createHmac } from 'node:crypto';

export function iceConfiguration(env) {
  const urls = (key, fallback) => (env[key] ?? fallback).split(',').map(url => url.trim()).filter(Boolean);
  const stun = urls('STUN_URLS', 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478');
  const turn = urls('TURN_URLS', '');
  const secret = env.TURN_SHARED_SECRET;
  if (stun.length > 4 || stun.some(url => !/^stuns?:[^\s]+$/.test(url))
      || turn.length > 4 || turn.some(url => !/^turns?:[^\s]+$/.test(url))
      || Boolean(turn.length) !== Boolean(secret) || (secret && secret.length < 24)) {
    throw new Error('Invalid STUN_URLS, TURN_URLS or TURN_SHARED_SECRET');
  }
  return playerId => {
    const servers = stun.length ? [{ urls: stun }] : [];
    if (turn.length) {
      const username = `${Math.floor(Date.now() / 1000) + 86400}:${playerId}`;
      const credential = createHmac('sha1', secret).update(username).digest('base64');
      servers.push({ urls: turn, username, credential });
    }
    return servers;
  };
}

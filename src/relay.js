import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

export const DEFAULT_NODES = [
  { id: 'virginia', name: 'Virginia-Server', url: 'https://virginia-server.onrender.com' },
  { id: 'ohio', name: 'Ohio-Server', url: 'https://ohio-server-4hy0.onrender.com' },
  { id: 'oregon', name: 'Oregon-Server', url: 'https://oregon-server-4oef.onrender.com' },
  { id: 'frankfurt', name: 'Frankfurt-Server', url: 'https://frankfurt-server-himy.onrender.com' },
  { id: 'singapore', name: 'Singapore-Server', url: 'https://singapore-server-3aei.onrender.com' },
];
const LEASE = 120000, PROBE_TTL = 45000, MAX_FRAME = 32768;
const uuid = v => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v);
const range = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const bounded = (v, fallback, min, max) => range(Number(v), min, max) ? Math.floor(Number(v)) : fallback;
const open = ws => ws?.readyState === WebSocket.OPEN;

export function clusterConfig(env) {
  const secret = env.CLUSTER_SHARED_SECRET;
  const nodes = env.RELAY_NODES_JSON ? JSON.parse(env.RELAY_NODES_JSON) :
    DEFAULT_NODES.map(n => n.id === 'virginia' && env.MASTER_SERVER_URL ? { ...n, url: env.MASTER_SERVER_URL.replace(/\/$/, '') } : { ...n });
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 32 ||
      nodes.some(n => !n || !/^[a-z0-9-]{1,32}$/.test(n.id) || typeof n.name !== 'string' ||
        n.name.length > 64 || typeof n.url !== 'string' ||
        !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/i.test(n.url)) ||
      new Set(nodes.map(n => n.id)).size !== nodes.length ||
      new Set(nodes.map(n => n.url)).size !== nodes.length) throw new Error('Invalid RELAY_NODES_JSON');
  const inferred = nodes.find(n => n.url === env.RENDER_EXTERNAL_URL);
  const region = env.SERVER_REGION || inferred?.id || 'virginia';
  const node = nodes.find(n => n.id === region);
  const role = env.SERVER_ROLE || (region !== 'virginia' ? 'relay' : 'master-relay');
  const version = Number(env.RELAY_PROTOCOL_VERSION || 1);
  const enabled = typeof secret === 'string' && secret.length >= 32 && version === 1 &&
    Boolean(node) && ['relay', 'master-relay'].includes(role);
  const sign = (domain, body) => createHmac('sha256', secret).update(domain).update('\0').update(body).digest('base64url');
  const verify = (domain, body, sig) => {
    if (!enabled || typeof sig !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
    return timingSafeEqual(Buffer.from(sig), Buffer.from(sign(domain, body)));
  };
  return { enabled, nodes, node, region, role, version, sign, verify, name: env.SERVER_NAME || node?.name,
    capacity: bounded(env.RELAY_MAX_SOCKETS, 120, 2, 600) };
}

export function issueTicket(config, claims, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ v: 1, ...claims, exp: now + LEASE })).toString('base64url');
  return body + '.' + config.sign('relay-ticket-v1', body);
}
export function verifyTicket(config, token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !config.verify('relay-ticket-v1', parts[0], parts[1])) return null;
  try {
    const c = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (c.v !== 1 || c.node !== config.region || !uuid(c.room) || !uuid(c.pair) ||
        !uuid(c.self) || !uuid(c.peer) || c.self === c.peer ||
        !range(c.exp, now + 1, now + LEASE + 5000)) return null;
    return c;
  } catch { return null; }
}

export function signedHealth(config, sockets, now = Date.now()) {
  const sample = { node: config.region, at: now, sockets, capacity: config.capacity };
  return { ...sample, signature: config.sign('relay-health-v1', JSON.stringify(sample)) };
}
function readHealth(config, sample, now) {
  if (!sample || !config.nodes.some(n => n.id === sample.node) ||
      !range(sample.at, now - PROBE_TTL, now + 5000) ||
      !range(sample.capacity, 2, 600) || !range(sample.sockets, 0, sample.capacity)) return null;
  const { node, at, sockets, capacity, signature } = sample;
  return config.verify('relay-health-v1', JSON.stringify({ node, at, sockets, capacity }), signature)
    ? { node, at, sockets, capacity } : null;
}

export class RelayCoordinator {
  reservations = new Map();
  health = new Map();
  constructor(config, localLoad = () => 0) { this.config = config; this.localLoad = localLoad; }
  report(player, rows, now = Date.now()) {
    if (!Array.isArray(rows) || rows.length > this.config.nodes.length) return 'invalid';
    if (now - (player.relayProbeAt || 0) < 1000) return 'rate_limited';
    const probes = new Map();
    for (const r of rows) {
      if (!r || !range(r.rtt, 0, 10000) || !range(r.jitter, 0, 5000) || !range(r.loss, 0, 1)) continue;
      const h = readHealth(this.config, r.health, now);
      if (!h || probes.has(h.node)) continue;
      probes.set(h.node, { rtt: r.rtt, jitter: r.jitter, loss: r.loss });
      if ((this.health.get(h.node)?.at || 0) <= h.at) this.health.set(h.node, h);
    }
    player.relayProbes = probes;
    player.relayProbeAt = now;
  }
  cleanup(now = Date.now()) {
    for (const [id, a] of this.reservations) if (a.exp <= now) this.reservations.delete(id);
  }
  choose(a, b, avoid, now = Date.now(), pair) {
    this.cleanup(now);
    const count = new Map();
    for (const [id, x] of this.reservations) {
      if (id !== pair) count.set(x.node, (count.get(x.node) || 0) + 2);
    }
    const probe = (p, id) => now - (p.relayProbeAt || 0) <= PROBE_TTL ? p.relayProbes?.get(id) : undefined;
    const choices = [];
    for (const n of this.config.nodes) {
      if (n.id === avoid) continue;
      const x = probe(a, n.id), y = probe(b, n.id);
      const h = n.id === this.config.region ? { at: now, sockets: this.localLoad(), capacity: this.config.capacity } : this.health.get(n.id);
      const fresh = h && now - h.at <= PROBE_TTL;
      if (!fresh && n.id !== this.config.region) continue;
      const capacity = fresh ? h.capacity : this.config.capacity;
      const used = Math.max(fresh ? h.sockets : 0, count.get(n.id) || 0);
      if (used + 2 > capacity) continue;
      // RTT cost approximates the host-to-guest path; worst-side RTT and
      // instability are penalized. Missing probes must not beat measured routes.
      const cost = (p) => p ? p.rtt + 3 * p.jitter + 600 * p.loss : 1200;
      const ca = cost(x), cb = cost(y);
      const load = (used + 2) / capacity;
      const score = (ca + cb) / 2 + Math.max(ca, cb) * 0.25 + 350 * load * load +
        ((x && y) ? 0 : 300) + (fresh ? 0 : 100);
      choices.push({ node: n, score });
    }
    choices.sort((x, y) => x.score - y.score || x.node.id.localeCompare(y.node.id));
    return choices[0]?.node;
  }
  assignment(room, guest, { avoid, renew = false } = {}, now = Date.now()) {
    const host = room.host;
    if (!host.client || !guest.client || !host.adaptiveRelay || !guest.adaptiveRelay || room.transport === 'p2p') return 'relay_unavailable';
    let pair = room.relayPairs.get(guest);
    if (!pair) { pair = { id: randomUUID() }; room.relayPairs.set(guest, pair); }
    if (now - (pair.sentAt || 0) < 2000) return 'rate_limited';
    // Only replace an existing route on explicit failover, not on ICE retry.
    // An avoided node must be the current assignment, and switches are debounced.
    if (avoid !== undefined && (avoid !== pair.node || now - (pair.switchedAt || 0) < 10000)) return 'rate_limited';
    let node = pair.node && !avoid ? this.config.nodes.find(n => n.id === pair.node) : null;
    if (renew && !node) return 'relay_unavailable';
    if (!node) node = this.choose(host, guest, avoid, now, pair.id);
    if (!node) return 'relay_unavailable';
    if (pair.node !== node.id) pair.switchedAt = now;
    pair.node = node.id; pair.sentAt = now;
    this.reservations.set(pair.id, { node: node.id, exp: now + LEASE });
    for (const [self, peer] of [[host, guest], [guest, host]]) {
      self.client.send({ type: 'relay_assignment', v: 1, room: room.id, pair: pair.id, peer: peer.id,
        node: node.id, url: node.url.replace(/^https:/, 'wss:') + '/v1/relay',
        expiresAt: now + LEASE, renewAfterMs: 60000,
        ticket: issueTicket(this.config, { node: node.id, room: room.id, pair: pair.id, self: self.id, peer: peer.id }, now) });
    }
  }
  release(room, guest) {
    const pair = room.relayPairs?.get(guest);
    if (pair) this.reservations.delete(pair.id);
    room.relayPairs?.delete(guest);
  }
}

// Isolated data plane. One socket per host–guest pair per player. No game
// parsing, compression, database, cross-region packet forwarding or fan-out.
export class BinaryRelay {
  pairs = new Map();
  sockets = new Set();
  byIp = new Map();
  constructor(config, heartbeatMs = 15000) {
    this.config = config;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const s of this.sockets) {
        if (!s.alive || (s.claims && s.claims.exp <= now)) { s.ws.terminate(); continue; }
        s.alive = false;
        if (open(s.ws)) s.ws.ping();
      }
    }, heartbeatMs);
    this.timer.unref();
    this.wss.on('connection', (ws, ip) => this.accept(ws, ip));
  }
  upgrade(req, socket, head, ip) {
    const reject = (status, label) => socket.end('HTTP/1.1 ' + status + ' ' + label + '\r\nConnection: close\r\n\r\n');
    if (!this.config.enabled || req.headers.origin) return reject(403, 'Forbidden');
    if (this.sockets.size >= this.config.capacity || (this.byIp.get(ip) || 0) >= 24) return reject(429, 'Too Many Requests');
    this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, ip));
  }
  notify(s, type) {
    if (open(s?.ws)) {
      if (s.ws.bufferedAmount > 262144) { s.ws.terminate(); return; }
      s.ws.send(JSON.stringify({ type }));
    }
  }
  other(s) {
    const c = s.claims;
    return c && this.pairs.get(c.pair)?.get(c.peer);
  }
  accept(ws, ip) {
    const s = { ws, ip, alive: true, last: Date.now(), packets: 300, bytes: 524288, controlAt: 0 };
    this.sockets.add(s);
    this.byIp.set(ip, (this.byIp.get(ip) || 0) + 1);
    const timer = setTimeout(() => { if (!s.claims) ws.close(1008, 'auth required'); }, 5000);
    timer.unref();
    ws.on('pong', () => { s.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(timer);
      this.sockets.delete(s);
      const n = (this.byIp.get(ip) || 1) - 1;
      if (n) this.byIp.set(ip, n); else this.byIp.delete(ip);
      const c = s.claims, pair = c && this.pairs.get(c.pair);
      if (pair?.get(c.self) === s) {
        pair.delete(c.self);
        this.notify(pair.get(c.peer), 'peer_offline');
        if (!pair.size) this.pairs.delete(c.pair);
      }
    });
    ws.on('message', (raw, binary) => {
      if (!open(ws)) return;
      const now = Date.now(), elapsed = Math.max(0, now - s.last) / 1000;
      s.last = now;
      s.packets = Math.min(300, s.packets + elapsed * 180);
      s.bytes = Math.min(524288, s.bytes + elapsed * 262144);
      if (--s.packets < 0 || (s.bytes -= raw.length) < 0) return ws.close(1008, 'rate limit');
      if (!binary) {
        if (raw.length > 4096 || now - s.controlAt < 1000) return ws.close(1008, 'control rate');
        s.controlAt = now;
        let msg; try { msg = JSON.parse(raw.toString()); } catch { return ws.close(1007); }
        const c = msg?.type === 'auth' ? verifyTicket(this.config, msg.ticket, now) : null;
        if (!c) return ws.close(1008, 'invalid lease');
        if (s.claims) {
          const prev = s.claims;
          if (['room','pair','self','peer'].some(k => c[k] !== prev[k]) || c.exp < prev.exp)
            return ws.close(1008, 'lease mismatch');
          s.claims = c;
          return this.notify(s, 'lease_ok');
        }
        let pair = this.pairs.get(c.pair);
        if (!pair) this.pairs.set(c.pair, pair = new Map());
        const other = pair.get(c.peer), previous = pair.get(c.self);
        if ((pair.size && !other && !previous) || (other && (other.claims.peer !== c.self || other.claims.room !== c.room)) ||
            (previous && (previous.claims.peer !== c.peer || previous.claims.room !== c.room || previous.claims.exp > c.exp)))
          return ws.close(1008, 'pair mismatch');
        s.claims = c; pair.set(c.self, s); clearTimeout(timer);
        previous?.ws.terminate();
        this.notify(s, 'auth_ok');
        if (other && other.claims.exp > now && open(other.ws)) {
          this.notify(s, 'peer_ready'); this.notify(other, 'peer_ready');
        } else this.notify(s, 'peer_offline');
        return;
      }
      if (!s.claims || s.claims.exp <= now) return ws.close(1008, 'lease required');
      if (raw.length < 2 || raw[0] > 1) return ws.close(1003, 'invalid frame');
      const target = this.other(s);
      if (!target || !open(target.ws) || target.claims.exp <= now) {
        // Reliable traffic must never be silently discarded: the sender must
        // reconnect/replay unacknowledged messages at the application layer.
        if (raw[0] === 0) return ws.close(1013, 'peer offline');
        return;
      }
      if (target.ws.bufferedAmount > 65536 && raw[0] === 1) return;
      if (target.ws.bufferedAmount + raw.length > 262144) {
        target.ws.terminate(); return ws.close(1013, 'congested');
      }
      target.ws.send(raw, { binary: true, compress: false });
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const s of this.sockets) s.ws.terminate();
    this.wss.close();
  }
}

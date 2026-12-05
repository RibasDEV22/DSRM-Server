import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { iceConfiguration } from './ice.js';
import { Lobby } from './lobby.js';
import { clusterConfig, RelayCoordinator, BinaryRelay, signedHealth } from './relay.js';
import { cloudflareTurn, developerAccess } from './global-connectivity.js';

const WS_PATH = '/v1/lobby';
const MAX_PAYLOAD = 32 * 1024;
const RATE_PER_SECOND = 10;
const RATE_BURST = 25;

export function createSignalingServer({ env = process.env, graceMs, heartbeatMs = 15000 } = {}) {
  const cluster = clusterConfig(env);
  const relay = cluster.enabled ? new BinaryRelay(cluster, heartbeatMs) : null;
  const coordinator = cluster.enabled && cluster.role === 'master-relay' ? new RelayCoordinator(cluster, () => relay.sockets.size) : null;
  const localIce = iceConfiguration(env);
  const prepareTurn = cloudflareTurn(env);
  const iceServers = (id, client) => [...localIce(id), ...(client.turnUntil > Date.now() ? client.turn : [])];
  const clients = new Set();
  const byIp = new Map();
  let pendingBroadcast, pendingPresence;
  let lastPresence;
  const publishPresence = () => {
    if (pendingPresence) return;
    pendingPresence = setTimeout(() => {
      pendingPresence = undefined;
      const frame = JSON.stringify(lobby.presence());
      if (frame === lastPresence) return;
      lastPresence = frame;
      for (const client of clients) {
        if (client.player?.client === client) client.sendFrame(frame);
      }
    }, 75);
    pendingPresence.unref();
  };
  const lobby = new Lobby({ graceMs, iceServers, relayCoordinator: coordinator, authorizeDeveloper: developerAccess(env), publishPresence, publish: () => {
    if (pendingBroadcast) return;
    pendingBroadcast = setTimeout(() => {
      pendingBroadcast = undefined;
      const frame = JSON.stringify({ type: 'rooms', rooms: lobby.directory() });
      for (const client of clients) {
        if (client.player?.client === client) client.sendFrame(frame);
      }
    }, 75);
    pendingBroadcast.unref();
  } });

  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/relay/health') {
      const sample = relay ? signedHealth(cluster, relay.sockets.size) : null;
      res.writeHead(sample ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(sample || { error: 'relay_disabled' }));
    }
    if (req.method === 'GET' && req.url === '/v1/relay/nodes') {
      res.writeHead(coordinator ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(coordinator ? { v: 1, nodes: cluster.nodes } : { error: 'not_master' }));
    }
    const healthy = req.url === '/healthz' && req.method === 'GET';
    const connectivity = req.url === '/connectivity' && req.method === 'GET';
    res.writeHead(healthy || connectivity ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(healthy ? '{"status":"ok","protocol":1}' : connectivity ? JSON.stringify({
      protocol: 1,
      stunConfigured: localIce('diagnostic').some(server => server.urls.some(url => /^stuns?:/.test(url))),
      staticTurnConfigured: Boolean(env.TURN_URLS && env.TURN_SHARED_SECRET),
      cloudflareTurnConfigured: Boolean(env.CLOUDFLARE_TURN_KEY_ID && env.CLOUDFLARE_TURN_API_TOKEN),
      ...(cluster.enabled ? { adaptiveRelay: 1, server: cluster.name, region: cluster.region, role: cluster.role } : {}),
    }) : '{"error":"not_found"}');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const fail = (status, label) => socket.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\n\r\n`);
    if (req.url !== WS_PATH && req.url !== '/v1/relay') return fail(404, 'Not Found');
    // Native clients have no Origin. Prevent ordinary webpages from using a visitor as a lobby client.
    if (req.headers.origin) return fail(403, 'Forbidden');
    const forwarded = env.RENDER === 'true' && typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',').at(-1).trim() : '';
    const ip = isIP(forwarded) ? forwarded : req.socket.remoteAddress;
    if (req.url === '/v1/relay') {
      if (!relay) return fail(503, 'Service Unavailable');
      return relay.upgrade(req, socket, head, ip);
    }
    if (cluster.enabled && cluster.role === 'relay') return fail(503, 'Service Unavailable');
    if (clients.size >= 600 || (byIp.get(ip) ?? 0) >= 24) return fail(429, 'Too Many Requests');
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, ip));
  });

  wss.on('connection', (ws, ip) => {
    const helloTimer = setTimeout(() => ws.close(1008, 'hello required'), 5000);
    helloTimer.unref();
    const client = {
      ws, ip, alive: true, tokens: RATE_BURST, last: Date.now(),
      send(message) { this.sendFrame(JSON.stringify(message)); },
      sendFrame(frame) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 128 * 1024) return ws.terminate();
        ws.send(frame);
      },
      close(code) { ws.close(code); },
    };
    clients.add(client);
    byIp.set(ip, (byIp.get(ip) ?? 0) + 1);
    ws.on('pong', () => { client.alive = true; });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      const remaining = byIp.get(ip) - 1;
      if (remaining > 0) byIp.set(ip, remaining);
      else byIp.delete(ip);
      clients.delete(client);
      lobby.disconnect(client);
    });
    ws.on('error', () => ws.terminate());
    ws.on('message', async (raw, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      client.tokens = Math.min(RATE_BURST, client.tokens + (now - client.last) * RATE_PER_SECOND / 1000);
      client.last = now;
      if (client.tokens < 1) return ws.close(1008, 'message rate');
      client.tokens--;
      if (binary) return ws.close(1003);
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return ws.close(1007); }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return ws.close(1007);
      if (!client.player) {
        if (message.type !== 'hello') return ws.close(1008, 'hello required');
        if (client.helloPending) return;
        client.helloPending = true;
        clearTimeout(helloTimer);
        if (typeof message.resume === 'string' && lobby.players.has(message.resume)) await prepareTurn(client);
        if (ws.readyState === WebSocket.OPEN) lobby.hello(client, message);
      } else {
        if (['create', 'join', 'retry', 'comm_retry'].includes(message.type)) {
          if (client.roomRequestPending) return client.send({ type: 'error', req: message.req, code: 'busy' });
          client.roomRequestPending = true;
          try {
            const target=message.type==='join'?lobby.rooms.get(message.room):client.player?.room;
            if (message.type==='create' ? message.transport!=='p2p' : target && target.transport!=='p2p') {
              // Refresh both sides in parallel: a failed or expired allocation on the
              // non-requesting side must not permanently disable the relay fallback.
              const candidates = new Set([client]);
              if (message.type === 'join' && target?.host.client) {
                candidates.add(target.host.client);
              } else if (message.type === 'retry' || message.type === 'comm_retry') {
                const player = client.player;
                const peer = [...target.members].find(member => member.id === message.to && member !== player);
                if (peer?.client && (message.type === 'comm_retry' || player === target.host || peer === target.host)) {
                  const guest = player === target.host ? peer : player;
                  const generation = target.links.get(guest);
                  if (message.type === 'comm_retry' || (generation?.id === message.link && Date.now() - generation.created >= 5000)) candidates.add(peer.client);
                }
              }
              await Promise.all([...candidates].map(prepareTurn));
            }
          } finally { client.roomRequestPending = false; }
        }
        if (ws.readyState === WebSocket.OPEN) lobby.receive(client, message);
      }
    });
  });

  const heartbeat = setInterval(() => {
    if (coordinator) coordinator.cleanup();
    for (const client of clients) {
      if (!client.alive) { client.ws.terminate(); continue; }
      client.alive = false;
      if (client.ws.readyState === WebSocket.OPEN) client.ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();
  server.on('close', () => {
    clearTimeout(pendingBroadcast);
    clearTimeout(pendingPresence);
    clearInterval(heartbeat);
    lobby.close();
    relay?.close();
  });

  return { server, stop(callback) {
    for (const client of clients) client.ws.terminate();
    wss.close();
    relay?.close();
    server.close(callback);
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createSignalingServer();
  const port = Number(process.env.PORT ?? 10000);
  app.server.listen(port, '0.0.0.0', () => console.log(`Signaling listening on port ${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.stop());
}

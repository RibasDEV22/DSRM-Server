import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createSignalingServer } from '../src/index.js';
import { clusterConfig, issueTicket, verifyTicket, signedHealth, RelayCoordinator } from '../src/relay.js';

const secret = 'test-only-secret-not-for-production-123456789';
const env = { CLUSTER_SHARED_SECRET: secret, STUN_URLS: '', SERVER_REGION: 'virginia', SERVER_ROLE: 'master-relay' };
const guestId = '00000000-0000-4000-8000-000000000001';
const hostId = '00000000-0000-4000-8000-000000000002';
const roomId = '00000000-0000-4000-8000-000000000003';
const pairId = '00000000-0000-4000-8000-000000000004';

test('tickets are signed, node scoped, expiring and identity bound', () => {
  const config = clusterConfig(env), now = Date.now();
  const token = issueTicket(config, { node: 'virginia', room: roomId, pair: pairId, self: hostId, peer: guestId }, now);
  assert.equal(verifyTicket(config, token, now).self, hostId);
  assert.equal(verifyTicket(config, token + 'x', now), null);
  assert.equal(verifyTicket(clusterConfig({ ...env, SERVER_REGION: 'ohio', SERVER_ROLE: 'relay' }), token, now), null);
  assert.equal(verifyTicket(config, token, now + 120001), null);
});

test('both endpoints and signed regional capacity influence relay scoring', () => {
  const config = clusterConfig(env), now = Date.now();
  const coordinator = new RelayCoordinator(config, () => 100);
  const ohio = clusterConfig({ ...env, SERVER_REGION: 'ohio', SERVER_ROLE: 'relay' });
  const frankfurt = clusterConfig({ ...env, SERVER_REGION: 'frankfurt', SERVER_ROLE: 'relay' });
  const probe = (rtt, jitter, health) => ({ rtt, jitter, loss: 0, health });
  const a = {}, b = {};
  const h1 = signedHealth(config, 100, now), h2 = signedHealth(ohio, 10, now), h3 = signedHealth(frankfurt, 0, now);
  coordinator.report(a, [probe(80, 25, h1), probe(100, 2, h2), probe(180, 2, h3)], now);
  coordinator.report(b, [probe(100, 25, h1), probe(110, 3, h2), probe(10, 2, h3)], now);
  assert.equal(coordinator.choose(a, b, undefined, now).id, 'ohio');
  assert.notEqual(coordinator.choose(a, b, 'ohio', now).id, 'ohio');
  const forged = { ...h2, sockets: 0 };
  const c = {};
  coordinator.report(c, [probe(0, 0, forged)], now);
  assert.equal(c.relayProbes.size, 0);
});

async function start(t, e) {
  const app = createSignalingServer({ env: e });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise(resolve => app.stop(resolve)));
  return 'http://127.0.0.1:' + app.server.address().port;
}
async function socket(t, base, path) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + path);
  const queue = [];
  ws.on('error', () => {});
  ws.on('message', (raw, binary) => queue.push(binary ? Buffer.from(raw) : JSON.parse(raw.toString())));
  await once(ws, 'open');
  t.after(() => ws.terminate());
  let req = 0;
  return { ws, send: message => ws.send(JSON.stringify(message)),
    async get(type, predicate = () => true) {
      for (let i = 0; i < 400; i++) {
        const n = queue.findIndex(m => (Buffer.isBuffer(m) ? type === 'binary' : m.type === type) && predicate(m));
        if (n >= 0) return queue.splice(n, 1)[0];
        await delay(5);
      }
      assert.fail('missing ' + type);
    },
    async command(type, fields, error) {
      const id = ++req;
      this.send({ type, req: id, ...fields });
      const m = await this.get(error ? 'error' : 'ok', m => m.req === id);
      if (error) assert.equal(m.code, error);
    }
  };
}

test('master authorizes admitted pairs; regional binary relay isolates traffic and rejects forged tickets', async t => {
  const master = await start(t, env);
  const region = await start(t, { ...env, SERVER_REGION: 'ohio', SERVER_ROLE: 'relay' });
  const h = await (await fetch(region + '/v1/relay/health')).json();
  const directory = await (await fetch(master + '/v1/relay/nodes')).json();
  assert.equal(directory.nodes.length, 5);
  const host = await socket(t, master, '/v1/lobby'), guest = await socket(t, master, '/v1/lobby');
  const outsider = await socket(t, master, '/v1/lobby');
  for (const p of [host, guest, outsider]) {
    p.send({ type: 'hello', v: 1, adaptiveRelay: 1 });
    assert.equal((await p.get('welcome')).adaptiveRelay, 1);
  }
  const character = { name: 'Tester', level: 10 };
  const probes = [{ rtt: 10, jitter: 1, loss: 0, health: h }];
  await host.command('relay_probe', { probes });
  await guest.command('relay_probe', { probes });
  await host.command('create', { name: 'test', password: 'test', limit: 2, difficulty: 'normal', allowInvasion: false, character, transport: 'auto' });
  const room = (await host.get('session', m => m.room)).room.id;
  await guest.command('join', { room, role: 'ally', password: 'test', character });
  const session = await host.get('session', m => m.members?.length === 2);
  const target = session.members.find(m => m.role === 'ally');
  assert.equal(target.adaptiveRelay, 1);
  await outsider.command('relay_request', { to: target.id, link: target.link }, 'stale_link');
  await host.command('relay_request', { to: target.id, link: target.link });
  const a = await host.get('relay_assignment'), b = await guest.get('relay_assignment');
  assert.equal(a.node, 'ohio');
  assert.equal(a.pair, b.pair);
  assert.notEqual(a.ticket, b.ticket);
  const ra = await socket(t, region, '/v1/relay'), rb = await socket(t, region, '/v1/relay');
  ra.send({ type: 'auth', ticket: a.ticket });
  await ra.get('auth_ok');
  rb.send({ type: 'auth', ticket: b.ticket });
  await rb.get('auth_ok'); await rb.get('peer_ready'); await ra.get('peer_ready');
  const payload = Buffer.from([1, 4, 5, 6]);
  ra.ws.send(payload);
  assert.deepEqual(await rb.get('binary'), payload);
  const bad = await socket(t, region, '/v1/relay');
  const closed = once(bad.ws, 'close');
  bad.send({ type: 'auth', ticket: a.ticket + 'x' });
  assert.equal((await closed)[0], 1008);
  await guest.command('leave', {});
  await host.command('relay_request', { to: target.id, link: target.link }, 'stale_link');
});

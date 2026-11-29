import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createSignalingServer } from '../src/index.js';
import { iceConfiguration } from '../src/ice.js';

const identity = { name: 'Chosen Undead', level: 21 };
const configuration = { name: 'Lordran', password: 'embers', limit: 3,
  difficulty: 'hard', allowInvasion: true, character: identity };
const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';

async function fixture(t, options = {}) {
  const app = createSignalingServer({ env: { STUN_URLS: '' }, ...options });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const endpoint = `127.0.0.1:${app.server.address().port}`;
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await new Promise(resolve => app.stop(resolve));
  });
  return {
    http: `http://${endpoint}`,
    async open(resume, version = 1) {
      const socket = new WebSocket(`ws://${endpoint}/v1/lobby`);
      sockets.push(socket);
      const queue = [];
      socket.on('message', value => queue.push(JSON.parse(value)));
      await once(socket, 'open');
      let req = 0;
      const send = message => socket.send(JSON.stringify(message));
      send({ type: 'hello', v: version, resume });
      return {
        socket,
        send,
        async receive(type, predicate = () => true) {
          for (let i = 0; i < 300; i++) {
            const index = queue.findIndex(m => m.type === type && predicate(m));
            if (index !== -1) return queue.splice(index, 1)[0];
            await delay(5);
          }
          assert.fail(`Missing ${type}. Queue: ${queue.map(m => m.type + ':' + (m.code ?? '')).join(', ')}`);
        },
        async command(type, fields = {}, error) {
          const id = ++req;
          send({ type, req: id, ...fields });
          const response = await this.receive(error ? 'error' : 'ok', m => m.req === id);
          if (error) assert.equal(response.code, error);
          return response;
        },
      };
    },
  };
}

test('room discovery, capacity, password and the single invader slot', async t => {
  const { open, http } = await fixture(t);
  const health = await fetch(http + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', protocol: 1 });

  const host = await open();
  const ally = await open();
  const invader = await open();
  const visitor = await open();
  await host.command('create', { ...configuration, password: '' }, 'invalid');
  await host.command('create', configuration);
  const directory = await ally.receive('rooms', msg => msg.rooms.length === 1);
  const [room] = directory.rooms;
  assert.deepEqual(Object.keys(room).sort(), ['allowInvasion', 'count', 'difficulty', 'id', 'invasionOpen', 'limit', 'name']);
  assert.equal(room.count, 1);
  assert.equal(room.difficulty, 'hard');
  assert.equal(room.invasionOpen, true);

  const entry = { room: room.id, character: identity };
  await ally.command('join', { ...entry, role: 'ally' }, 'password');
  await ally.command('join', { ...entry, role: 'ally', password: 'wrong' }, 'password');
  await invader.command('join', { ...entry, role: 'invader', password: 'embers' }, 'invalid');
  await invader.command('join', { ...entry, role: 'invader' });
  await visitor.command('join', { ...entry, role: 'invader' }, 'invasion_unavailable');
  await ally.command('join', { ...entry, role: 'ally', password: 'embers' });
  await visitor.command('join', { ...entry, role: 'ally', password: 'embers' }, 'room_full');
  const session = await host.receive('session', msg => msg.members?.length === 3);
  assert.deepEqual(session.members.map(member => member.role), ['host', 'invader', 'ally']);
  assert.equal(session.room.count, 3);
  await invader.command('leave');
  await visitor.receive('rooms', msg => msg.rooms[0]?.invasionOpen && msg.rooms[0].count === 2);

  await host.command('leave');
  await ally.receive('session', msg => msg.reason === 'room_closed');
  await visitor.receive('rooms', msg => !msg.rooms.length);
  await host.command('create', { ...configuration, allowInvasion: false });
  const closed = await visitor.receive('rooms', msg => msg.rooms[0]?.allowInvasion === false);
  await visitor.command('join', { ...entry, room: closed.rooms[0].id, role: 'invader' }, 'invasion_unavailable');
});

test('only an admitted host–guest pair can exchange one data-only offer and answer', async t => {
  const { open } = await fixture(t);
  const host = await open();
  const ally = await open();
  const intruder = await open();
  const invader = await open();
  for (const client of [host, ally, intruder, invader]) await client.receive('welcome');
  await host.command('create', configuration);
  const created = await host.receive('session', msg => msg.room);
  const entry = { room: created.room.id, character: identity };
  await ally.command('join', { ...entry, role: 'ally', password: 'embers' });
  await invader.command('join', { ...entry, role: 'invader' });
  const roster = await host.receive('session', msg => msg.members?.length === 3);
  const [owner, guest, attacker] = roster.members;
  const offer = { to: guest.id, link: guest.link, kind: 'offer', sdp };
  const answer = { to: owner.id, link: guest.link, kind: 'answer', sdp };
  await intruder.command('signal', offer, 'stale_link');
  const guestView = await ally.receive('session', msg => msg.members?.length === 3);
  assert.equal(guestView.members.find(member => member.id === attacker.id).link, undefined);
  await invader.command('signal', { ...answer, to: guest.id, link: attacker.link }, 'stale_link');
  await ally.command('signal', answer, 'invalid_signal');
  await host.command('signal', { ...offer, sdp: sdp + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }, 'invalid_signal');
  await host.command('signal', { ...offer, sdp: sdp + 'a=foo\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' },
    'invalid_signal');
  await host.command('signal', offer);
  assert.deepEqual(await ally.receive('signal'), { type: 'signal', from: owner.id, link: guest.link, kind: 'offer', sdp });
  await host.command('signal', offer, 'invalid_signal');
  await ally.command('signal', answer);
  assert.equal((await host.receive('signal')).from, guest.id);
  await ally.command('retry', answer, 'rate_limited');
});

test('reconnection rotates signal generations, and host expiry closes the room', async t => {
  const { open } = await fixture(t, { graceMs: 500 });
  const original = await open();
  const guest = await open();
  const spectator = await open();
  await spectator.receive('rooms', msg => !msg.rooms.length);
  const hostWelcome = await original.receive('welcome');
  const guestWelcome = await guest.receive('welcome');
  await original.command('create', configuration);
  const { room } = await original.receive('session', msg => msg.room);
  await guest.command('join', { room: room.id, character: identity, role: 'ally', password: 'embers' });
  const old = await guest.receive('session', msg => msg.members?.length === 2);
  await spectator.receive('rooms', msg => msg.rooms.length === 1);

  original.socket.terminate();
  await guest.receive('session', msg => msg.members?.some(m => m.role === 'host' && !m.online));
  await spectator.receive('rooms', msg => !msg.rooms.length);
  const resumed = await open(hostWelcome.resume);
  const welcome = await resumed.receive('welcome');
  assert.equal(welcome.resumed, true);
  assert.equal(welcome.id, hostWelcome.id);
  const refresh = await resumed.receive('session', msg => msg.members?.length === 2);
  const next = refresh.members.find(member => member.id === guestWelcome.id);
  assert.notEqual(next.link, old.members[0].link);
  await resumed.command('signal', { to: next.id, link: old.members[0].link, kind: 'offer', sdp }, 'stale_link');
  await resumed.command('signal', { to: next.id, link: next.link, kind: 'offer', sdp });
  await guest.receive('signal', msg => msg.link === next.link);

  const replacement = await open(hostWelcome.resume);
  assert.equal((await replacement.receive('welcome')).resumed, true);
  await replacement.receive('session', msg => msg.room?.id === room.id);
  replacement.socket.terminate();
  await guest.receive('session', msg => msg.reason === 'room_closed');
  const expired = await open(hostWelcome.resume);
  assert.equal((await expired.receive('welcome')).resumed, false);
  assert.equal((await expired.receive('session')).room, null);
});

test('unsupported protocol and sustained bad passwords are rejected', async t => {
  const { open } = await fixture(t);
  const old = await open(undefined, 2);
  assert.equal((await old.receive('error')).code, 'version');
  const host = await open();
  const guest = await open();
  await host.command('create', configuration);
  const { room } = await host.receive('session', msg => msg.room);
  const entry = { room: room.id, character: identity, role: 'ally', password: 'wrong' };
  for (let i = 0; i < 12; i++) await guest.command('join', entry, 'password');
  const newSocket = await open();
  await newSocket.command('join', { ...entry, password: 'embers' }, 'rate_limited');
});

test('TURN configuration pairs the external relay with per-player expiring credentials', () => {
  assert.throws(() => iceConfiguration({ TURN_URLS: 'turn:example.test' }));
  const forPlayer = iceConfiguration({ TURN_URLS: 'turn:example.test', TURN_SHARED_SECRET: 'secret'.repeat(8) });
  const first = forPlayer('first')[1];
  const second = forPlayer('second')[1];
  assert.match(first.username, /^\d+:first$/);
  assert.ok(Number(first.username.split(':')[0]) > Date.now() / 1000);
  assert.notEqual(first.credential, second.credential);
});

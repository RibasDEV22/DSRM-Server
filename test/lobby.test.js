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
    async open(resume, version = 1, communication, trickleIce = false) {
      const socket = new WebSocket(`ws://${endpoint}/v1/lobby`);
      sockets.push(socket);
      const queue = [];
      socket.on('message', value => queue.push(JSON.parse(value)));
      await once(socket, 'open');
      let req = 0;
      const send = message => socket.send(JSON.stringify(message));
      send({ type: 'hello', v: version, resume, communication, trickleIce });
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

test('room discovery, capacity, password and invasion admission', async t => {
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
  await ally.command('join', { ...entry, role: 'ally', password: 'embers' });
  await visitor.command('join', { ...entry, role: 'invader' }, 'room_full');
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

test('communication isolates channels, renews links and keeps Foundation compatible', async t => {
  const { open } = await fixture(t);
  const modern = { v: 1, coopOnInvasion: false, invadersOnly: false };
  const coop = { ...modern, coopOnInvasion: true };
  const privateInvader = { ...modern, invadersOnly: true };
  const host = await open(undefined, 1, modern);
  const firstAlly = await open(undefined, 1, coop);
  const secondAlly = await open(undefined, 1, coop);
  const invader = await open(undefined, 1, privateInvader);
  const legacy = await open();
  const owner = await host.receive('welcome');
  const first = await firstAlly.receive('welcome');
  const second = await secondAlly.receive('welcome');
  const enemy = await invader.receive('welcome');
  assert.equal(owner.communication, 1);
  assert.equal((await legacy.receive('welcome')).communication, undefined);

  await host.command('create', { ...configuration, limit: 6 });
  const { room } = await host.receive('session', msg => msg.room);
  for (const ally of [firstAlly, secondAlly, legacy]) {
    await ally.command('join', { room: room.id, character: identity, role: 'ally', password: 'embers' });
  }
  const world = (await firstAlly.receive('session', m => m.members?.length === 4)).communication;
  const original = world.links.find(link => link.id === second.id);
  assert.equal(world.channel, 'world');
  assert.deepEqual(world.links.map(link => link.id).sort(), [owner.id, second.id].sort());
  assert.equal((await legacy.receive('session', msg => msg.room)).communication, undefined);

  await invader.command('join', { room: room.id, character: identity, role: 'invader' });
  const isolated = await invader.receive('session', msg => msg.room);
  assert.deepEqual(isolated.communication, { channel: 'invaders', links: [] });
  const switched = await firstAlly.receive('session', m => m.communication?.channel === 'coop');
  assert.equal(switched.communication.links.length, 1);
  const [coopLink] = switched.communication.links;
  assert.equal(coopLink.id, second.id);
  assert.notEqual(coopLink.link, original.link);
  assert.equal(coopLink.offerer, true);
  assert.deepEqual((await secondAlly.receive('session', m => m.communication?.channel === 'coop')).communication.links,
    [{ id: first.id, link: coopLink.link, offerer: false }]);

  const audioSdp = sdp + 'm=audio 9 UDP/TLS/RTP/SAVPF 111 0\r\n';
  const offer = { to: second.id, link: coopLink.link, kind: 'offer', sdp: audioSdp };
  await firstAlly.command('comm_signal', { ...offer, link: original.link }, 'stale_link');
  await invader.command('comm_signal', offer, 'stale_link');
  await firstAlly.command('comm_signal', { ...offer, sdp }, 'invalid_signal');
  await firstAlly.command('comm_signal', { ...offer, sdp: audioSdp + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' },
    'invalid_signal');
  await firstAlly.command('comm_signal', offer);
  assert.deepEqual(await secondAlly.receive('comm_signal'), { type: 'comm_signal', from: first.id,
    link: coopLink.link, kind: 'offer', sdp: audioSdp });
  await secondAlly.command('comm_signal', { to: first.id, link: coopLink.link, kind: 'answer', sdp: audioSdp });
  assert.equal((await firstAlly.receive('comm_signal')).kind, 'answer');

  await invader.command('comm_preferences', { preferences: modern });
  const publicInvader = (await invader.receive('session', m => m.communication?.channel === 'world')).communication;
  assert.deepEqual(publicInvader.links.map(link => link.id), [owner.id]);
  const invaderLink = publicInvader.links[0].link;
  invader.socket.terminate();
  const offline = await host.receive('session', m => m.members?.some(x => x.id === enemy.id && !x.online));
  assert.equal(offline.communication.links.length, 0);
  const resumed = await open(enemy.resume, 1, modern);
  assert.equal((await resumed.receive('welcome')).resumed, true);
  const resumedLink = (await resumed.receive('session', m => m.room)).communication.links[0].link;
  assert.notEqual(resumedLink, invaderLink);
  await resumed.command('leave');
  const restored = await firstAlly.receive('session', m => m.communication?.channel === 'world' && m.members?.length === 4
    && !m.members.some(x => x.id === enemy.id) && m.communication.links.some(link => link.id === second.id && link.link !== original.link));
  assert(restored.communication.links.some(link => link.id === owner.id));
});


test('negotiated late ICE is scoped to the admitted pair and current SDP generation', async t => {
  const {open}=await fixture(t);
  const host=await open(undefined,1,undefined,true);
  const ally=await open(undefined,1,undefined,true);
  const old=await open();
  await host.command('create',configuration);
  const created=await host.receive('session',m=>m.room);
  await ally.command('join',{room:created.room.id,character:identity,role:'ally',password:'embers'});
  await old.command('join',{room:created.room.id,character:identity,role:'invader'});
  const roster=await host.receive('session',m=>m.members?.length===3);
  const [owner,guest,legacy]=roster.members;
  assert.equal(guest.trickleIce,true);
  assert.equal(legacy.trickleIce,undefined);
  const batch=JSON.stringify([{mid:'0',line:0,sdp:'candidate:1 1 UDP 2122260223 192.0.2.10 5000 typ host'}]);
  const offer={to:guest.id,link:guest.link,kind:'offer',sdp};
  const answer={to:owner.id,link:guest.link,kind:'answer',sdp};
  const ice={...offer,kind:'ice',sdp:batch};
  await host.command('signal',ice,'invalid_signal');
  await host.command('signal',offer);
  await ally.receive('signal',m=>m.kind==='offer');
  await host.command('signal',ice);
  assert.equal((await ally.receive('signal',m=>m.kind==='ice')).sdp,batch);
  await ally.command('signal',{...answer,kind:'ice',sdp:batch},'invalid_signal');
  await ally.command('signal',answer);
  await host.receive('signal',m=>m.kind==='answer');
  await ally.command('signal',{...answer,kind:'ice',sdp:batch});
  await host.receive('signal',m=>m.kind==='ice');
  await host.command('signal',{...ice,sdp:'[]'},'invalid_signal');
  await host.command('signal',{...ice,to:legacy.id,link:legacy.link},'invalid_signal');
  await old.command('signal',{...ice,to:guest.id},'stale_link');
});


test('global presence follows live identities, admitted roles and reconnections', async t => {
  const { open } = await fixture(t, { graceMs: 2000 });
  const observer = await open();
  const counts = (online, normal, invaders) => observer.receive('presence',
    m => m.online === online && m.normal === normal && m.invaders === invaders);
  await counts(1, 1, 0);
  const host = await open();
  await counts(2, 2, 0);
  const ally = await open();
  const invader = await open();
  const identityToken = (await invader.receive('welcome')).resume;
  await counts(4, 4, 0);
  await host.command('create', configuration);
  const { room } = await host.receive('session', m => m.room);
  await ally.command('join', { room: room.id, character: identity, role: 'ally', password: 'embers' });
  await invader.command('join', { room: room.id, character: identity, role: 'invader' });
  await counts(4, 3, 1);
  invader.socket.terminate();
  await counts(3, 3, 0);
  const resumed = await open(identityToken);
  assert.equal((await resumed.receive('welcome')).resumed, true);
  await counts(4, 3, 1);
  const replacement = await open(identityToken);
  assert.equal((await replacement.receive('welcome')).resumed, true);
  assert.deepEqual(await replacement.receive('presence'), { type: 'presence', online: 4, normal: 3, invaders: 1 });
  await replacement.command('leave');
  await counts(4, 4, 0);
  await replacement.command('join', { room: room.id, character: identity, role: 'invader' });
  await counts(4, 3, 1);
  await host.command('leave');
  await counts(4, 4, 0);
  ally.socket.terminate();
  await counts(3, 3, 0);
});


test('global room options and connection-scoped developer access', async t => {
  const { open } = await fixture(t, {env:{STUN_URLS:'',DEVLOPER_MODE_KEY:'test-key-12345678'}});
  const host = await open();
  await host.receive('welcome');
  await host.command('developer_unlock',{code:'wrong'},'developer_denied');
  assert.equal((await host.receive('developer_state')).authorized,false);
  await host.command('developer_unlock',{code:'test-key-12345678'});
  assert.equal((await host.receive('developer_state')).authorized,true);
  await host.command('developer_lock');
  assert.equal((await host.receive('developer_state')).authorized,false);
  await host.command('create',{...configuration,country:'BR',transport:'auto'});
  const session=await host.receive('session',m=>m.room?.country==='BR');
  assert.equal(session.room.transport,'auto');
});

test('relay-only rooms fail closed without TURN credentials', async t => {
  const {open}=await fixture(t);
  const host=await open();
  await host.receive('welcome');
  await host.command('create',{...configuration,country:'BR',transport:'relay'},'relay_unavailable');
  await host.command('create',{...configuration,country:'BR',transport:'p2p'});
  const session=await host.receive('session',m=>m.room?.transport==='p2p');
  assert.equal(session.ice.length,0);
});


test('developer grant restores authorization on a new connection and rejects tampering', async t => {
  const { open } = await fixture(t, {env:{STUN_URLS:'',DEVLOPER_MODE_KEY:'test-key-12345678'}});
  const first = await open(); await first.receive('welcome');
  await first.command('developer_unlock',{code:'test-key-12345678'});
  const {grant} = await first.receive('developer_state');
  assert.match(grant,/^v1\./);
  first.socket.terminate();
  const second = await open(); await second.receive('welcome');
  await second.command('developer_resume',{grant});
  assert.equal((await second.receive('developer_state')).authorized,true);
  const bad=grant.slice(0,-1)+(grant.endsWith('A')?'B':'A');
  await second.command('developer_resume',{grant:bad},'developer_denied');
  assert.equal((await second.receive('developer_state')).authorized,false);
});

test('invasion resolves both teams, waits for every invader and leaves defenders in room', async t => {
  const { open } = await fixture(t);
  const [host, ally, first, second, third] = await Promise.all(Array.from({length:5}, () => open()));
  await host.command('create', {...configuration, limit: 6});
  const {room} = await host.receive('session', m => m.room);
  const entry = {room:room.id,character:identity};
  await ally.command('join', {...entry, role:'ally', password:'embers'});
  await first.command('join', {...entry, role:'invader'});
  await second.command('join', {...entry, role:'invader'});
  await third.command('join', {...entry, role:'invader'}, 'invasion_unavailable');
  const {invasionRound:round} = await host.receive('session', m => m.members?.length === 4);
  const report = (who,hp,r=round) => who.command('invasion_health',{room:room.id,round:r,hp,max:100});
  for(const p of [host,ally,first,second]) await report(p,100);
  await report(first,0);
  await delay(1000);
  await report(second,100); // still admitted; one death does not end the round
  await report(second,0);
  assert.equal((await host.receive('invasion_result')).result,'win');
  assert.equal((await ally.receive('invasion_result')).result,'win');
  assert.equal((await first.receive('invasion_result')).result,'loss');
  assert.equal((await second.receive('invasion_result')).result,'loss');
  await first.receive('session',m=>m.reason==='invasion_finished');
  await second.receive('session',m=>m.reason==='invasion_finished');
  await host.receive('session',m=>m.members?.length===2&&!m.invasionRound);
  await first.command('join',{...entry,role:'invader'});
  const {invasionRound:next} = await first.receive('session',m=>m.invasionRound&&m.invasionRound!==round);
  for(const p of [host,ally,first]) await report(p,100,next);
  await report(host,0,next);
  await delay(1000);
  await report(ally,100,next);
  await report(ally,0,next);
  assert.equal((await first.receive('invasion_result')).result,'win');
  assert.equal((await host.receive('invasion_result')).result,'loss');
  assert.equal((await ally.receive('invasion_result')).result,'loss');
  await first.receive('session',m=>m.reason==='invasion_finished');
});

test('global connectivity diagnostics report configuration without secrets', async t => {
  const { http } = await fixture(t, {env:{TURN_URLS:'turn:relay.example.test:3478',TURN_SHARED_SECRET:'secret'.repeat(8)}});
  const response=await fetch(http+'/connectivity');
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{protocol:1,stunConfigured:true,staticTurnConfigured:true,cloudflareTurnConfigured:false});
  const stun=iceConfiguration({})('test').flatMap(server=>server.urls);
  assert.ok(stun.includes('stun:stun.l.google.com:19302'));
  assert.ok(stun.includes('stun:stun.cloudflare.com:3478'));
});

test('automatic retry alternates relay and unrestricted ICE with fresh generations', async () => {
  const {Lobby}=await import('../src/lobby.js');
  const lobby=new Lobby({iceServers:iceConfiguration({TURN_URLS:'turn:relay.example.test:3478',TURN_SHARED_SECRET:'secret'.repeat(8)}),publish:()=>{}});
  try {
    const makeClient=()=>({send(){},close(){}});
    const host=makeClient(),guest=makeClient();
    lobby.hello(host,{v:1});lobby.hello(guest,{v:1});
    lobby.receive(host,{...configuration,type:'create',req:1,transport:'auto'});
    const room=host.player.room;
    assert.ok(room);
    lobby.receive(guest,{type:'join',req:1,room:room.id,character:identity,role:'ally',password:'embers'});
    let link=room.links.get(guest.player);
    assert.ok(link);
    for(const expected of ['relay','auto','relay']){
      const previous=link.id;link.created=Date.now()-6000;
      lobby.receive(guest,{type:'retry',req:2,to:host.player.id,link:previous});
      link=room.links.get(guest.player);
      assert.notEqual(link.id,previous);
      assert.equal(link.transport,expected);
    }
  } finally {lobby.close();}
});

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { Communication, communicationPreferences, COMMUNICATION_VERSION } from './communication.js';

import { InvasionRewards } from './invasion-rewards.js';

export const VERSION = 1;
const difficulties = new Set(['normal', 'hard', 'very_hard']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value, size) => typeof value === 'string' && value.length <= size
  && value.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
const integerIn = (number, min, max) => Number.isInteger(number) && number >= min && number <= max;

export class Lobby {
  players = new Map();
  rooms = new Map();
  rewards = new InvasionRewards();
  #passwordKey = randomBytes(32);
  #passwordLimits = new Map();

  constructor({ iceServers, relayCoordinator = null, authorizeDeveloper = () => false, publish, publishPresence = () => {}, graceMs = 45000, roomLimit = 100, playerLimit = 600 }) {
    Object.assign(this, { iceServers, relayCoordinator, authorizeDeveloper, publish, publishPresence, graceMs, roomLimit, playerLimit });
  }

  hello(client, message) {
    if (message.v !== VERSION) {
      client.send({ type: 'error', code: 'version' });
      client.close(1002);
      return;
    }
    const previous = typeof message.resume === 'string' && message.resume.length === 43
      ? this.players.get(message.resume) : undefined;
    let player = previous;
    if (!player) {
      if (this.players.size >= this.playerLimit) {
        client.send({ type: 'error', code: 'busy' });
        client.close(1013);
        return;
      }
      player = { id: randomUUID(), token: randomBytes(32).toString('base64url'), room: null };
      this.players.set(player.token, player);
    }
    clearTimeout(player.expiration);
    const replaced = player.client;
    player.client = client;
    player.communication = communicationPreferences(message.communication);
    player.trickleIce = message.trickleIce === true;
    player.adaptiveRelay = Boolean(this.relayCoordinator && message.adaptiveRelay === 1);
    player.commTrickle = message.commTrickle === true;
    client.player = player;
    replaced?.close(1000);
    client.send({ type: 'welcome', v: VERSION, id: player.id, resume: player.token,
      resumed: Boolean(previous), graceMs: this.graceMs,
      communication: player.communication ? COMMUNICATION_VERSION : undefined,
      ...(player.adaptiveRelay ? { adaptiveRelay: 1, relayNodes: this.relayCoordinator.config.nodes } : {}) });
    client.send({ type: 'rooms', rooms: this.directory() });
    client.send(this.presence());
    if (player.room) {
      const room = player.room;
      const guests = player === room.host ? [...room.links.keys()] : [player];
      for (const guest of guests) room.links.set(guest, this.#newLink());
      this.#update(room);
    } else {
      client.send({ type: 'session', room: null });
      this.publishPresence();
    }
    this.rewards.replay(player);
  }

  disconnect(client) {
    const player = client.player;
    if (!player || player.client !== client) return;
    player.client = null;
    if (!player.room) {
      if(this.rewards.hasPending(player)){
        player.expiration=setTimeout(()=>{if(!player.client)this.players.delete(player.token);},this.rewards.ttl*2);
        player.expiration.unref();
      }else this.players.delete(player.token);
      this.publishPresence();
      return;
    }
    player.expiration = setTimeout(() => {
      this.#leave(player);
      if(!this.rewards.hasPending(player))this.players.delete(player.token);
    }, this.graceMs);
    player.expiration.unref();
    this.#update(player.room);
  }

  close() {
    for (const player of this.players.values()) clearTimeout(player.expiration);
    this.players.clear();
    for (const room of this.rooms.values()) clearTimeout(room.invasion?.timer);
    this.rooms.clear();
    this.#passwordLimits.clear();
    this.rewards.close();
  }

  presence() {
    let normal = 0, invaders = 0;
    for (const player of this.players.values()) {
      if (!player.client) continue;
      if (player.room && player.role === 'invader') invaders++;
      else normal++;
    }
    return { type: 'presence', online: normal + invaders, normal, invaders };
  }

  directory() {
    return [...this.rooms.values()].filter(room => room.host.client).map(room => this.#summary(room));
  }

  receive(client, message) {
    const player = client.player;
    if (player?.client !== client) return;
    const req = message.req;
    if (!integerIn(req, 1, 2147483647)) return client.send({ type: 'error', code: 'invalid' });
    let error;
    switch (message.type) {
      case 'create': error = this.#create(player, message); break;
      case 'join': error = this.#join(player, message); break;
      case 'leave': this.#leave(player); break;
      case 'keepalive': break;
      case 'invasion_health': error = this.#invasionHealth(player, message); break;
      case 'invasion_reward_receipt': error = this.rewards.receipt(player,message); break;
      case 'developer_unlock': {
        const allowed = this.authorizeDeveloper(client, message.code);
        client.developerUntil = allowed ? Date.now() + 3600000 : 0;
        client.send({ type: 'developer_state', req, authorized: allowed, ttl: allowed ? 3600 : 0, ...(allowed ? { grant: this.authorizeDeveloper.issue?.() } : {}) });
        if (!allowed) error = 'developer_denied';
        break;
      }
      case 'developer_resume': {
        const allowed = this.authorizeDeveloper.resume?.(message.grant) === true;
        client.developerUntil = allowed ? Date.now() + 3600000 : 0;
        client.send({ type: 'developer_state', req, authorized: allowed, ttl: allowed ? 3600 : 0, resume: true });
        if (!allowed) error = 'developer_denied';
        break;
      }
      case 'developer_lock': client.developerUntil = 0; client.send({ type: 'developer_state', req, authorized: false, ttl: 0 }); break;
      case 'relay_probe': error = player.adaptiveRelay
        ? this.relayCoordinator.report(player, message.probes) : 'relay_unavailable'; break;
      case 'relay_request': {
        const pair = this.#pair(player, message);
        error = pair && player.adaptiveRelay
          ? this.relayCoordinator.assignment(player.room, pair.guest, { avoid: message.avoid, renew: message.renew === true })
          : 'stale_link';
        if (!error && pair) { this.#sessions(player.room); this.publish(); }
        break;
      }
      case 'network_stats': error = this.#networkStats(player, message); break;
      case 'signal': error = this.#signal(player, message); break;
      case 'retry': error = this.#retry(player, message); break;
      case 'comm_preferences': error = this.#communicationPreferences(player, message); break;
      case 'comm_signal': error = player.room ? player.room.communication.signal(player, message) : 'stale_link'; break;
      case 'comm_retry': {
        error = player.room ? player.room.communication.retry(player, message) : 'stale_link';
        if (!error) this.#sessions(player.room);
        break;
      }
      default: error = 'invalid';
    }
    client.send(error ? { type: 'error', req, code: error } : { type: 'ok', req });
  }

  #summary(room) {
    return { id: room.id, name: room.name, limit: room.limit, difficulty: room.difficulty,
      allowInvasion: room.allowInvasion, count: room.members.size,
      ...(this.relayCoordinator ? { server: this.relayCoordinator.config.name,
        relayRegions: [...new Set([...room.relayPairs.values()].map(p => this.relayCoordinator.config.nodes.find(n => n.id === p.node)?.name).filter(Boolean))] } : {}),
      ...(room.country ? { country: room.country } : {}),
      ...(room.transport ? { transport: room.transport } : {}),
      ...(this.#roomPing(room) !== null ? { ping: this.#roomPing(room) } : {}),
      invasionOpen: room.allowInvasion && room.members.size < room.limit
        && [...room.members].filter(member => member.role === 'invader').length < 2
        && !room.invasion?.timer };
  }

  #roomPing(room) {
    const values = [...room.links].filter(([g,l]) => g.client && l.pingAt > Date.now() - 10000).map(([,l]) => l.ping);
    return values.length ? Math.round(values.reduce((a,b) => a+b,0)/values.length) : null;
  }

  #networkStats(player, message) {
    if (player !== player.room?.host || !Array.isArray(message.peers) || message.peers.length > 5) return 'invalid';
    const room = player.room, now = Date.now();
    if (now - (room.statsAt ?? 0) < 1500) return;
    room.statsAt = now;
    const seen = new Set();
    for (const row of message.peers) {
      if (!isObject(row) || !integerIn(row.ping, 0, 10000) || !['direct','relay','unknown'].includes(row.route)) continue;
      const guest = [...room.links.keys()].find(g => g.id === row.id && g.client);
      const link = room.links.get(guest);
      if (!link || link.id !== row.link) continue;
      Object.assign(link, { ping: row.ping, route: row.route, pingAt: now });
      seen.add(guest);
    }
    for (const [guest, link] of room.links) if (!seen.has(guest)) { delete link.pingAt; delete link.ping; delete link.route; }
    const peers = [...room.links].filter(([g,l]) => g.client && l.pingAt > now - 10000).map(([g,l]) => ({ id:g.id,ping:l.ping,route:l.route }));
    for (const member of room.members) member.client?.send({type:'network_stats',room:room.id,ping:this.#roomPing(room),peers});
    if (now - (room.statsPublished ?? 0) > 5000) { room.statsPublished = now; this.publish(); }
  }

  #identity(value) {
    if (!isObject(value) || !isText(value.name, 48) || !integerIn(value.level, 1, 999)) return null;
    return { name: value.name.trim(), level: value.level };
  }

  #password(roomId, password) {
    return createHmac('sha256', this.#passwordKey).update(roomId).update(password).digest();
  }

  #newLink(transport) {
    return { id: randomUUID(), created: Date.now(), stage: 'offer', transport };
  }

  #hasTurn(player) { return this.iceServers(player.id, player.client).some(server => server.urls.some(url => /^turns?:/.test(url))); }

  #create(player, message) {
    if (player.room) return 'already_in_room';
    const character = this.#identity(message.character);
    if (!character || !isText(message.name, 48) || !isText(message.password, 64) || message.password.length < 4
        || !integerIn(message.limit, 2, 6) || !difficulties.has(message.difficulty)
        || typeof message.allowInvasion !== 'boolean') return 'invalid';
    if (this.rooms.size >= this.roomLimit) return 'busy';
    if (message.country !== undefined && (typeof message.country !== 'string' || !/^(?:[A-Z]{2})?$/.test(message.country))) return 'invalid';
    if (message.transport !== undefined && !['auto','relay','p2p'].includes(message.transport)) return 'invalid';
    if (message.transport === 'relay' && !player.adaptiveRelay && !this.#hasTurn(player)) return 'relay_unavailable';
    const id = randomUUID();
    const room = { id, name: message.name.trim(), password: this.#password(id, message.password),
      host: player, limit: message.limit, difficulty: message.difficulty, allowInvasion: message.allowInvasion,
      country: message.country || '', transport: message.transport || null,
      members: new Set([player]), links: new Map(), relayPairs: new Map(), communication: new Communication() };
    Object.assign(player, { room, character, role: 'host' });
    this.rooms.set(id, room);
    this.#update(room);
  }

  #allowPasswordAttempt(ip) {
    const now = Date.now();
    for (const [key, entry] of this.#passwordLimits) {
      if (entry.until <= now) this.#passwordLimits.delete(key);
    }
    let entry = this.#passwordLimits.get(ip);
    if (!entry) {
      if (this.#passwordLimits.size >= 2048) return false;
      entry = { until: now + 60000, count: 0 };
      this.#passwordLimits.set(ip, entry);
    }
    return ++entry.count <= 12;
  }

  #join(player, message) {
    if (player.room) return 'already_in_room';
    const character = this.#identity(message.character);
    if (!character || typeof message.room !== 'string' || !['ally', 'invader'].includes(message.role)) {
      return 'invalid';
    }
    const room = this.rooms.get(message.room);
    if (!room?.host.client) return 'room_unavailable';
    if (room.members.size >= room.limit) return 'room_full';
    if (room.transport === 'relay' && !(player.adaptiveRelay && room.host.adaptiveRelay) &&
        (!this.#hasTurn(player) || !this.#hasTurn(room.host))) return 'relay_unavailable';
    if (message.role === 'ally') {
      if (!this.#allowPasswordAttempt(player.client.ip)) return 'rate_limited';
      if (!isText(message.password, 64) || message.password.length < 4
          || !timingSafeEqual(room.password, this.#password(room.id, message.password))) return 'password';
    } else if (!this.#summary(room).invasionOpen) {
      return 'invasion_unavailable';
    } else if ('password' in message) {
      return 'invalid';
    }
    Object.assign(player, { room, character, role: message.role });
    room.members.add(player);
    room.links.set(player, this.#newLink());
    if (player.role === 'invader' && !room.invasion)
      room.invasion = { id: randomUUID(), states: new Map(), timer: null };
    if (room.invasion) {
      // Roster changes cannot inherit a prior member's HP or a pending verdict.
      clearTimeout(room.invasion.timer);
      room.invasion.timer = null;
      for (const member of room.members)
        if (!room.invasion.states.has(member)) room.invasion.states.set(member, { alive: false, dead: false });
    }
    this.#update(room);
  }

  #pair(player, message) {
    const room = player.room;
    if (!room || typeof message.to !== 'string' || typeof message.link !== 'string') return null;
    const target = [...room.members].find(member => member.id === message.to && member !== player);
    if (!target?.client || (player !== room.host && target !== room.host)) return null;
    const guest = player === room.host ? target : player;
    const link = room.links.get(guest);
    return link?.id === message.link ? { target, guest, link } : null;
  }

  #communicationPreferences(player, message) {
    const preferences = communicationPreferences(message.preferences);
    if (!player.communication || !preferences) return 'invalid';
    player.communication = preferences;
    if (player.room) this.#sessions(player.room);
  }

  #signal(player, message) {
    const pair = this.#pair(player, message);
    if (!pair) return 'stale_link';
    const expected = player.role === 'host' ? 'offer' : 'answer';
    // Optional and negotiated per pair; older clients still use complete SDP.
    if (message.kind === 'ice') {
      if (!player.trickleIce || !pair.target.trickleIce || pair.link.stage === 'offer' ||
          (expected === 'answer' && pair.link.stage !== 'complete') ||
          typeof message.sdp !== 'string' || message.sdp.length > 12000) return 'invalid_signal';
      let candidates;
      try { candidates = JSON.parse(message.sdp); } catch { return 'invalid_signal'; }
      const countKey = expected === 'offer' ? 'hostIce' : 'guestIce';
      if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 10 ||
          (pair.link[countKey] ?? 0) + candidates.length > 80 ||
          candidates.some(c => !isObject(c) || typeof c.mid !== 'string' || c.mid.length > 64 ||
            /[\r\n\x00]/.test(c.mid) || !integerIn(c.line,0,0) || typeof c.sdp !== 'string' ||
            c.sdp.length > 1024 || !c.sdp.startsWith('candidate:') || /[\r\n\x00]/.test(c.sdp))) return 'invalid_signal';
      pair.link[countKey] = (pair.link[countKey] ?? 0) + candidates.length;
      pair.target.client.send({type:'signal',from:player.id,link:pair.link.id,kind:'ice',sdp:JSON.stringify(candidates.map(({mid,line,sdp})=>({mid,line,sdp})))});
      return;
    }
    if (message.kind !== expected || pair.link.stage !== expected || typeof message.sdp !== 'string'
        || message.sdp.length > 20000 || !message.sdp.startsWith('v=0\r\n')) return 'invalid_signal';
    const lines = message.sdp.split('\r\n');
    const media = lines.filter(line => line.startsWith('m='));
    if (lines.some(line => /[\r\n\x00]/.test(line)) || media.length !== 1 || !/^m=application [0-9]+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0])
        || lines.filter(line => line.startsWith('a=candidate:')).length > 40) return 'invalid_signal';
    pair.link.stage = expected === 'offer' ? 'answer' : 'complete';
    pair.target.client.send({ type: 'signal', from: player.id, link: pair.link.id, kind: expected, sdp: message.sdp });
  }

  #retry(player, message) {
    const pair = this.#pair(player, message);
    if (!pair) return 'stale_link';
    if (Date.now() - pair.link.created < 5000) return 'rate_limited';
    const room=player.room;
    // Auto mode can recover from a failed forced-relay path too. Keep explicit
    // P2P/relay policies intact, but alternate auto and relay on repeated retries.
    const adaptive = room.host.adaptiveRelay && pair.guest.adaptiveRelay;
    const canRelay = !adaptive && this.#hasTurn(room.host) && this.#hasTurn(pair.guest);
    const mode = room.transport === 'p2p' ? 'p2p'
      : room.transport === 'relay' ? 'relay'
      : canRelay && pair.link.transport !== 'relay' ? 'relay' : 'auto';
    room.links.set(pair.guest, this.#newLink(mode));
    this.#sessions(player.room);
  }

  #invasionHealth(player, message) {
    const room = player.room, round = room?.invasion;
    if (!round || message.room !== room.id || message.round !== round.id ||
        !integerIn(message.max, 1, 1000000) || !integerIn(message.hp, 0, message.max)) return 'invalid';
    const state = round.states.get(player);
    if (!state) return 'invalid';
    state.rewardReady=message.rewardReady===true;
    // A missing snapshot or a player already dead on admission is not an elimination.
    if (!state.dead) {
      if (message.hp > 0) state.alive = true;
      else if (state.alive) state.dead = true;
    }
    this.#checkInvasion(room);
  }

  #invasionWinner(room) {
    const round = room.invasion;
    if (!round) return null;
    const defenders = [...room.members].filter(m => m.role === 'host' || m.role === 'ally');
    const invaders = [...room.members].filter(m => m.role === 'invader');
    if (!defenders.length || !invaders.length) return null;
    // Every participant must have supplied a live sample during this round.
    if ([...defenders, ...invaders].some(m => !round.states.get(m)?.alive)) return null;
    const defendersDead = defenders.every(m => round.states.get(m).dead);
    const invadersDead = invaders.every(m => round.states.get(m).dead);
    return defendersDead && invadersDead ? 'draw' : defendersDead ? 'invaders' : invadersDead ? 'defenders' : null;
  }

  #checkInvasion(room) {
    const round = room.invasion;
    if (!round || round.timer || !this.#invasionWinner(room)) return;
    // Collect nearly simultaneous terminal HP samples before declaring a result.
    round.timer = setTimeout(() => {
      if (room.invasion !== round || !this.rooms.has(room.id)) return;
      round.timer = null;
      const winner = this.#invasionWinner(room);
      if (!winner) return;
      room.invasion = null; // Exactly-once result, even with duplicate reports.
      const invaders = [...room.members].filter(m => m.role === 'invader');
      for (const member of room.members) {
        const team = member.role === 'invader' ? 'invaders' : 'defenders';
        const result = winner === 'draw' ? 'draw' : winner === team ? 'win' : 'loss';
        member.client?.send({ type: 'invasion_result', room: room.id, round: round.id, team, winner, result });
      }
      this.rewards.start(room,round,winner);
      // Keep the host and allies in their current session. Only invaders leave.
      for (const invader of invaders) {
        room.members.delete(invader);
        room.links.delete(invader);
        this.relayCoordinator?.release(room, invader);
        this.#detach(invader, 'invasion_finished');
      }
      this.#update(room);
    }, 900);
    round.timer.unref();
  }

  #leave(player) {
    const room = player.room;
    if (!room) {
      player.client?.send({ type: 'session', room: null });
      return;
    }
    if (player === room.host) {
      this.rooms.delete(room.id);
      for (const guest of room.relayPairs.keys()) this.relayCoordinator?.release(room, guest);
      clearTimeout(room.invasion?.timer);
      room.invasion = null;
      for (const member of room.members) this.#detach(member, 'room_closed');
      this.publish();
      this.publishPresence();
    } else {
      room.members.delete(player);
      room.links.delete(player);
      this.relayCoordinator?.release(room, player);
      if (room.invasion) {
        // Leaving is not a death. Cancel a pending decision and never award
        // a victory merely because an opponent quit.
        clearTimeout(room.invasion.timer);
        room.invasion.timer = null;
        room.invasion.states.delete(player);
        if (![...room.members].some(m => m.role === 'invader')) room.invasion = null;
      }
      this.#detach(player, 'left');
      this.#update(room);
    }
  }

  #detach(player, reason) {
    player.room = null;
    player.role = null;
    player.character = null;
    if (player.client) {
      player.client.send({ type: 'session', room: null, reason });
    } else {
      clearTimeout(player.expiration);
      if(this.rewards.hasPending(player)){
        player.expiration=setTimeout(()=>{if(!player.client)this.players.delete(player.token);},this.rewards.ttl*2);
        player.expiration.unref();
      }else this.players.delete(player.token);
    }
  }

  #sessions(room) {
    room.communication.update(room);
    const summary = this.#summary(room);
    for (const player of room.members) {
      if (!player.client) continue;
      const members = [...room.members].map(member => {
        let generation;
        if (player === room.host) generation = room.links.get(member);
        else if (member === room.host) generation = room.links.get(player);
        const link=generation?.id;
        return { id: member.id, role: member.role, character: member.character, online: Boolean(member.client), link,
          ...(generation?.transport ? { transport:generation.transport } : {}),
          ...(link && player.adaptiveRelay && member.adaptiveRelay && room.transport !== 'p2p' ? { adaptiveRelay: 1 } : {}),
          ...(link && player.trickleIce && member.trickleIce ? { trickleIce: true } : {}) };
      });
      const available=this.iceServers(player.id, player.client);
      const ice=room.transport==='p2p'?available.map(s=>({urls:s.urls.filter(url=>/^stuns?:/.test(url))})).filter(s=>s.urls.length):available;
      player.client.send({ type: 'session', room: summary, self: player.id, members, ice,
        communication: room.communication.snapshot(player), invasionRound: room.invasion?.id ?? null });
    }
  }

  #update(room) {
    this.#sessions(room);
    this.publish();
    this.publishPresence();
  }
}

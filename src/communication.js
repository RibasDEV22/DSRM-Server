import { randomUUID } from 'node:crypto';

export const COMMUNICATION_VERSION = 1;

export function communicationPreferences(value) {
  if (value?.v !== COMMUNICATION_VERSION || typeof value.coopOnInvasion !== 'boolean'
      || typeof value.invadersOnly !== 'boolean') return null;
  return { coopOnInvasion: value.coopOnInvasion, invadersOnly: value.invadersOnly };
}

function channelFor(player, invaded) {
  if (player.role === 'invader') return player.communication.invadersOnly ? 'invaders' : 'world';
  return invaded && player.communication.coopOnInvasion ? 'coop' : 'world';
}

const pairKey = (first, second) => [first.id, second.id].sort().join(':');

function newLink(first, second, channel) {
  return {
    first, second, channel, id: randomUUID(), created: Date.now(), stage: 'offer',
    firstClient: first.client, secondClient: second.client,
  };
}

export class Communication {
  #links = new Map();
  #channels = new Map();

  update(room) {
    const invaded = [...room.members].some(member => member.role === 'invader');
    const members = [...room.members].filter(member => member.client && member.communication);
    this.#channels = new Map(members.map(member => [member, channelFor(member, invaded)]));
    const next = new Map();
    // Room order is stable, giving each new pair exactly one offerer.
    for (const [index, first] of members.entries()) {
      const channel = this.#channels.get(first);
      for (const second of members.slice(index + 1)) {
        if (channel !== this.#channels.get(second)) continue;
        const key = pairKey(first, second);
        const old = this.#links.get(key);
        const same = old?.channel === channel && old.firstClient === first.client && old.secondClient === second.client;
        next.set(key, same ? old : newLink(first, second, channel));
      }
    }
    this.#links = next;
  }

  snapshot(player) {
    if (!player.communication) return undefined;
    const links = [];
    for (const link of this.#links.values()) {
      if (link.first === player) links.push({ id: link.second.id, link: link.id, offerer: true, ...(link.first.commTrickle && link.second.commTrickle ? { trickleIce:true } : {}) });
      if (link.second === player) links.push({ id: link.first.id, link: link.id, offerer: false, ...(link.first.commTrickle && link.second.commTrickle ? { trickleIce:true } : {}) });
    }
    return { channel: this.#channels.get(player), links };
  }

  #pair(player, message) {
    if (!player.communication || typeof message.to !== 'string' || typeof message.link !== 'string') return null;
    const target = [...this.#channels.keys()].find(member => member.id === message.to && member !== player);
    if (!target) return null;
    const key = pairKey(player, target);
    const link = this.#links.get(key);
    return link?.id === message.link ? { key, link, target } : null;
  }

  signal(player, message) {
    const pair = this.#pair(player, message);
    if (!pair) return 'stale_link';
    const { link, target } = pair;
    const expected = player === link.first ? 'offer' : 'answer';
    if (message.kind==='ice') {
      if (!player.commTrickle || !target.commTrickle || link.stage==='offer' || (expected==='answer' && link.stage!=='complete') || typeof message.sdp!=='string' || message.sdp.length>12000) return 'invalid_signal';
      let batch; try {batch=JSON.parse(message.sdp);} catch {return 'invalid_signal';}
      const key=expected==='offer'?'firstIce':'secondIce';
      if (!Array.isArray(batch) || batch.length<1 || batch.length>10 || (link[key]??0)+batch.length>80 || batch.some(c=>!c || typeof c.mid!=='string' || c.mid.length>64 || /[\r\n\x00]/.test(c.mid) || ![0,1].includes(c.line) || typeof c.sdp!=='string' || c.sdp.length>1024 || !c.sdp.startsWith('candidate:') || /[\r\n\x00]/.test(c.sdp))) return 'invalid_signal';
      link[key]=(link[key]??0)+batch.length;
      target.client.send({type:'comm_signal',from:player.id,link:link.id,kind:'ice',sdp:JSON.stringify(batch.map(({mid,line,sdp})=>({mid,line,sdp})))});
      return;
    }
    if (message.kind !== expected || link.stage !== expected || !validCommunicationSdp(message.sdp)) {
      return 'invalid_signal';
    }
    link.stage = expected === 'offer' ? 'answer' : 'complete';
    target.client.send({ type: 'comm_signal', from: player.id, link: link.id, kind: expected, sdp: message.sdp });
  }

  retry(player, message) {
    const pair = this.#pair(player, message);
    if (!pair) return 'stale_link';
    const { link } = pair;
    if (Date.now() - link.created < 5000) return 'rate_limited';
    this.#links.set(pair.key, newLink(link.first, link.second, link.channel));
  }
}

function validCommunicationSdp(sdp) {
  if (typeof sdp !== 'string' || sdp.length > 20000 || !sdp.startsWith('v=0\r\n')) return false;
  const lines = sdp.split('\r\n');
  const media = lines.filter(line => line.startsWith('m='));
  return !lines.some(line => /[\r\n\x00]/.test(line))
    && media.length === 2
    && media.some(line => /^m=application [1-9][0-9]* UDP\/DTLS\/SCTP webrtc-datachannel$/.test(line))
    && media.some(line => /^m=audio [1-9][0-9]* UDP\/TLS\/RTP\/SAVPF(?: [0-9]+)+$/.test(line))
    && lines.filter(line => line.startsWith('a=candidate:')).length <= 40;
}

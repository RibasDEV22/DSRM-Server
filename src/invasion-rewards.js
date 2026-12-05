import { randomInt } from 'node:crypto';

// Initial PvP economy. Never derive a payout from the last HP report: it must
// come from a completed, round-scoped local debit (including that death's stain).
export const REWARD_RULES = Object.freeze({ humanityMin:1, humanityMax:3, resinChance:35, maxSouls:999999999 });
const validInt=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
export function allocateInvasionRewards(total, ids, roll=randomInt) {
  if (!Number.isSafeInteger(total)||total<0||!Array.isArray(ids)||!ids.length||ids.length>6||new Set(ids).size!==ids.length) throw new Error('invalid reward allocation');
  const sorted=[...ids].sort();
  const base=Math.floor(total/sorted.length), extra=total%sorted.length;
  return new Map(sorted.map((id,i)=>[id,{
    souls:Math.min(REWARD_RULES.maxSouls,base+(i<extra?1:0)),
    humanity:roll(REWARD_RULES.humanityMin,REWARD_RULES.humanityMax+1),
    resin:roll(0,100)<REWARD_RULES.resinChance?1:0
  }]));
}

export class InvasionRewards {
  rounds=new Map();
  pending=new Map();
  constructor({ttl=300000}={}){this.ttl=ttl;}
  hasPending(player){return this.pending.has(player);}
  start(room,round,winner){
    if(winner==='draw'||this.rounds.has(round.id)||this.rounds.size>=1000)return false;
    const members=[...room.members];
    // Legacy or unsupported clients still play normally. No one is charged
    // unless every participant has advertised a usable native settlement bridge.
    if(members.some(p=>!p.client||!round.states.get(p)?.rewardReady||this.pending.has(p)))return false;
    const rows=new Map(members.map(p=>[p,{side:p.role==='invader'?'invaders':'defenders',phase:'wait'}]));
    if(![...rows.values()].some(r=>r.side===winner)||![...rows.values()].some(r=>r.side!==winner))return false;
    const entry={id:round.id,room:room.id,winner,rows,allocated:false,timer:null};
    this.rounds.set(entry.id,entry);
    for(const [p,r] of rows){r.phase=r.side===winner?'wait':'loss';this.pending.set(p,entry);}
    entry.timer=setTimeout(()=>this.expire(entry),this.ttl);entry.timer.unref?.();
    for(const p of rows.keys())this.replay(p);
    return true;
  }
  frame(entry,row){
    if(row.phase==='grant')return {type:'invasion_reward',round:entry.id,room:entry.room,action:'grant',...row.reward};
    return {type:'invasion_reward',round:entry.id,room:entry.room,action:row.phase};
  }
  replay(player){
    const e=this.pending.get(player),r=e?.rows.get(player);
    if(r&&player.client)player.client.send(this.frame(e,r));
  }
  receipt(player,m){
    const e=this.rounds.get(m.round),r=e?.rows.get(player);
    if(!r||m.room!==e.room)return 'invalid';
    if(m.action==='loss'){
      if(r.side===e.winner)return 'invalid';
      if(r.phase==='done'){player.client?.send(this.frame(e,r));return;}
      if(r.phase!=='loss'||typeof m.ok!=='boolean'||!validInt(m.souls,0,1999999998)||!validInt(m.humanity,0,198))return 'invalid';
      r.confirmed=m.ok;r.souls=m.ok?m.souls:0;r.phase='done';
      this.pending.delete(player);player.client?.send(this.frame(e,r));
      if([...e.rows.values()].filter(x=>x.side!==e.winner).every(x=>x.phase==='done'))this.allocate(e);
    }else if(m.action==='grant'){
      if(r.side!==e.winner)return 'invalid';
      if(r.phase==='done'){player.client?.send(this.frame(e,r));return;}
      if(r.phase!=='grant'||typeof m.ok!=='boolean')return 'invalid';
      r.phase='done';this.pending.delete(player);player.client?.send(this.frame(e,r));
    }else return 'invalid';
  }
  allocate(e){
    if(e.allocated)return;
    e.allocated=true;
    const losers=[...e.rows.values()].filter(r=>r.side!==e.winner);
    const winners=[...e.rows].filter(([,r])=>r.side===e.winner);
    const confirmed=losers.filter(r=>r.confirmed);
    const total=confirmed.reduce((n,r)=>n+r.souls,0);
    const grants=confirmed.length?allocateInvasionRewards(total,winners.map(([p])=>p.id)):null;
    for(const [p,r] of winners){
      if(!grants){r.phase='cancel';this.pending.delete(p);}
      else{r.phase='grant';r.reward=grants.get(p.id);}
      p.client?.send(this.frame(e,r));
    }
  }
  expire(e){
    if(this.rounds.get(e.id)!==e)return;
    // A disconnected loser must not indefinitely block confirmed debits.
    if(!e.allocated){
      for(const [p,r] of e.rows)if(r.phase==='loss'){r.phase='cancel';this.pending.delete(p);p.client?.send(this.frame(e,r));}
      this.allocate(e);
      e.timer=setTimeout(()=>this.expire(e),this.ttl);e.timer.unref?.();return;
    }
    for(const [p,r] of e.rows)if(this.pending.get(p)===e){r.phase='cancel';this.pending.delete(p);p.client?.send(this.frame(e,r));}
    this.rounds.delete(e.id);
  }
  close(){for(const e of this.rounds.values())clearTimeout(e.timer);this.rounds.clear();this.pending.clear();}
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateInvasionRewards,InvasionRewards } from '../src/invasion-rewards.js';

test('splits the entire ordinary soul pool once, with bounded item rolls',()=>{
  const grants=allocateInvasionRewards(10001,['b','a'],(min,max)=>min);
  assert.equal(grants.get('a').souls,5001);
  assert.equal(grants.get('b').souls,5000);
  for(const g of grants.values())assert.deepEqual([g.humanity,g.resin],[1,1]);
  const high=allocateInvasionRewards(0,['a'],(min,max)=>max-1).get('a');
  assert.deepEqual(high,{souls:0,humanity:3,resin:0});
});
const player=(id,role)=>({id,role,frames:[],client:{send(m){this.owner.frames.push(m);}}});
function fixture(){
  const a=player('a','host'),b=player('b','ally'),c=player('c','invader');
  for(const p of [a,b,c])p.client.owner=p;
  const room={id:'room',members:new Set([a,b,c])},round={id:'round',states:new Map([a,b,c].map(p=>[p,{rewardReady:true}]))};
  return {a,b,c,room,round};
}
test('defender victory waits for the invader debit; duplicate receipts do not reroll',()=>{
  const book=new InvasionRewards(),{a,b,c,room,round}=fixture();
  try{
    assert.equal(book.start(room,round,'defenders'),true);
    assert.equal(a.frames.at(-1).action,'wait');
    assert.equal(c.frames.at(-1).action,'loss');
    const msg={room:'room',round:'round',action:'loss',ok:true,souls:10001,humanity:4};
    assert.equal(book.receipt(a,msg),'invalid');
    assert.equal(book.receipt(c,msg),undefined);
    assert.equal(a.frames.at(-1).souls,5001);
    assert.equal(b.frames.at(-1).souls,5000);
    const before=a.frames.length;
    book.receipt(c,msg);
    assert.equal(a.frames.length,before);
    assert.equal(book.start(room,round,'defenders'),false);
  }finally{book.close();}
});
test('invasion victory debits both defenders and transfers the combined amount',()=>{
  const book=new InvasionRewards(),{a,b,c,room,round}=fixture();
  try{
    assert.equal(book.start(room,round,'invaders'),true);
    const msg={room:'room',round:'round',action:'loss',ok:true,souls:8000,humanity:2};
    book.receipt(a,msg);
    assert.equal(c.frames.at(-1).action,'wait');
    book.receipt(b,{...msg,souls:2000});
    assert.equal(c.frames.at(-1).action,'grant');
    assert.equal(c.frames.at(-1).souls,10000);
  }finally{book.close();}
});
test('draw, legacy clients and unverified debits do not mint souls',()=>{
  const book=new InvasionRewards(),{a,b,c,room,round}=fixture();
  try{
    assert.equal(book.start(room,round,'draw'),false);
    round.states.get(c).rewardReady=false;
    assert.equal(book.start(room,round,'defenders'),false);
    round.states.get(c).rewardReady=true;
    assert.equal(book.start(room,round,'defenders'),true);
    book.receipt(c,{room:'room',round:'round',action:'loss',ok:false,souls:90000,humanity:5});
    assert.equal(a.frames.at(-1).action,'cancel');
    assert.equal(b.frames.at(-1).action,'cancel');
  }finally{book.close();}
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scriptProblems, continuityContext } from '../podcast/editorial.mjs';
const hosts={A:{name:'Jade Chen'},B:{name:'Alok Nair'}};
test('invalid speakers cannot silently become host A',()=>assert.ok(scriptProblems({hosts,turns:[{speaker:'guest',text:'Hello'}]}).length));
test('host cannot address their own name',()=>assert.ok(scriptProblems({hosts,turns:[{speaker:'A',text:'Jade, what do you think?'}]}).length));
test('cross-scene duplicate is blocked',()=>{const text='The calendar and mail stay available through the existing open protocols on compatible clients.';assert.ok(scriptProblems({hosts,turns:[{speaker:'A',text},{speaker:'B',text}]}).length)});
test('all previous turns survive continuity handoff',()=>assert.equal(continuityContext(Array.from({length:20},(_,i)=>({speaker:'A',text:`line${i}`}))).split('\n').length,20));
test('stock prose is rejected',()=>assert.ok(scriptProblems({hosts,turns:[{speaker:'A',text:'That distinction matters.'}]}).length));
test('plain dialogue passes',()=>assert.deepEqual(scriptProblems({hosts,turns:[{speaker:'A',text:'Would you move your inbox?'},{speaker:'B',text:'I would try a spare address first.'}]}),[]));


const {assertFreeFish,FREE_FISH_UNTIL}=await import('../podcast/fish-cost-guard.mjs');
test('free-model guard rejects paid choices and exact/post expiry, accepts just before',()=>{
 assert.doesNotThrow(()=>assertFreeFish('s2.1-pro-free',FREE_FISH_UNTIL-1));
 for(const t of [FREE_FISH_UNTIL,FREE_FISH_UNTIL+1,NaN])assert.throws(()=>assertFreeFish('s2.1-pro-free',t),/expired/);
 assert.throws(()=>assertFreeFish('s2.1-pro',FREE_FISH_UNTIL-1),/Paid Fish/);
});

test('hosts cannot claim private lives',()=>{
 for(const text of ["That's what I tell my wife when the router dies.","Back when I worked at a bank we did this.","My kids broke the home router again."])
  assert.ok(scriptProblems({hosts,turns:[{speaker:'B',text}]}).some(p=>/private life/.test(p)),text);
 assert.deepEqual(scriptProblems({hosts,turns:[{speaker:'B',text:'Imagine an ops team whose router dies mid-patch.'}]}),[]);
});
test('repeated reaction openers are flagged as a verbal tic',()=>{
 const turns=['Wait, really?','[chuckle] Wait, what?','Wait. No.','Wait, so the campus closed?'].map((text,i)=>({speaker:i%2?'B':'A',text}));
 assert.ok(scriptProblems({hosts,turns}).some(p=>/Verbal tic: 4 turns open with "wait"/.test(p)));
});
test('delivery tags are capped but sfx cues are not counted',()=>{
 const turns=Array.from({length:10},(_,i)=>({speaker:i%2?'B':'A',text:i<3?`[laughing] Line number ${i}.`:`Line number ${i} [sfx:notes].`}));
 assert.ok(scriptProblems({hosts,turns}).some(p=>/Too many delivery tags/.test(p)));
 turns[0].text='Line number zero.';
 assert.ok(!scriptProblems({hosts,turns}).some(p=>/delivery tags/.test(p)));
});
const {assertFishModelAllowed,freeFishFallbackAvailable}=await import('../podcast/fish-cost-guard.mjs');
test('paid Fish needs explicit opt-in and guard errors are permanent',()=>{
 let err; try{assertFishModelAllowed('s2.1-pro',{now:FREE_FISH_UNTIL-1})}catch(e){err=e}
 assert.match(err.message,/FISH_ALLOW_PAID/); assert.equal(err.guard,true); assert.equal(err.status,undefined);
 assert.doesNotThrow(()=>assertFishModelAllowed('s2.1-pro',{allowPaid:true,now:FREE_FISH_UNTIL+1}));
 assert.throws(()=>assertFishModelAllowed('s2.1-pro-free',{allowPaid:true,now:FREE_FISH_UNTIL}),/expired/);
 assert.equal(freeFishFallbackAvailable(FREE_FISH_UNTIL-1),true);
 assert.equal(freeFishFallbackAvailable(FREE_FISH_UNTIL),false);
});

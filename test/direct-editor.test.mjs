import test from 'node:test';import assert from 'node:assert/strict';
import {modelConfig,directJson} from '../podcast/direct-model.mjs';
import {publicIPv4,collectEvidence} from '../podcast/source-evidence.mjs';
import {validateAudit,directPlan,directChapter,directReview,directRepairTurns} from '../podcast/direct-editor.mjs';
const config={base:'https://integrate.api.nvidia.com/v1',models:['writer','reviewer'],key:'fixture'};
const text='Primary source confirms optional AI features and a user off switch. '.repeat(8);
const sources=[{id:'src-1',title:'Primary source',url:'https://site/story',evidence:'Article summary',originalUrls:['https://vendor.test/launch'],upstream:[{url:'https://vendor.test/launch',text}]}];
const turns=Array.from({length:4},(_,i)=>({speaker:i%2?'B':'A',text:'What can we check for point '+i+'?',citations:['src-1']}));
const claims=[{claim:'Optional AI',sourceId:'src-1',url:'https://vendor.test/launch',quote:'Primary source confirms optional AI features',kind:'primary',verified:true}];
const audit=()=>({issues:[],centralClaims:claims,turns:turns.map((_,index)=>({index,supported:true,sourceIds:['src-1'],reason:'Grounded question'}))});
const snapshot={slug:'ep-test',episodeNumber:1,title:'Test',hosts:{A:{name:'Jade'},B:{name:'Alok'}},sources,subscribeTurns:[{speaker:'A',text:'Subscribe to this show.',segment:'subscribe',citations:[]}]};
test('chosen NIM path has no gateway or implicit provider fallback',()=>{
 assert.deepEqual(modelConfig({NVIDIA_API_KEY:'fixture'}).models,['nvidia/nemotron-3-ultra-550b-a55b','qwen/qwen4-35b-a3b','nvidia/nemotron-3.5-lightning-30b-a3b','nvidia/nemotron-3.5-super-vl-120b-a12b']);
 assert.throws(()=>modelConfig({NVIDIA_API_KEY:'fixture',PODCAST_MODEL_BASE_URL:'https://ai-gateway.vercel.sh/v1'}));
 assert.throws(()=>modelConfig({}));
});
test('direct model transient errors try eligible same-provider model, auth errors stop',async()=>{
 let calls=0;const r=await directJson(config,[],{fetchImpl:async()=>++calls===1?new Response('',{status:429}):Response.json({choices:[{message:{content:'{"ok":true}'}}]})});
 assert.equal(r.model,'reviewer');assert.equal(calls,2);
 let nfCalls=0;const nf=await directJson(config,[],{fetchImpl:async()=>++nfCalls===1?new Response('',{status:404}):Response.json({choices:[{message:{content:'{"ok":true}'}}]})});
 assert.equal(nf.model,'reviewer');assert.equal(nfCalls,2);
 let tCalls=0;const tRes=await directJson(config,[],{fetchImpl:async()=>{if(++tCalls===1){const e=new Error('timeout');e.name='TimeoutError';throw e;}return Response.json({choices:[{message:{content:'<think>reasoning</think>\n{"ok":true}'}}]});}});
 assert.equal(tRes.model,'reviewer');assert.equal(tRes.data.ok,true);
 let sentBody;const nRes=await directJson({base:config.base,models:['nvidia/nemotron-3.5-super-vl-120b-a12b'],key:'k'},[],{fetchImpl:async(_u,init)=>{sentBody=JSON.parse(init.body);return Response.json({choices:[{message:{content:'Here is the JSON:\n{"ok":true}\nDone.'}}]});}});
 assert.deepEqual(sentBody.chat_template_kwargs,{enable_thinking:false});assert.equal(nRes.data.ok,true);
 await assert.rejects(()=>directJson(config,[],{fetchImpl:async()=>new Response('',{status:402})}),/no alternate provider/);
 await assert.rejects(()=>directJson(config,[],{exclude:config.models}),/independent/);
});
test('evidence fetch refuses private networks and requires usable upstream',async()=>{
 for(const ip of ['127.0.0.1','10.0.0.2','169.254.169.254','172.16.0.1','192.168.1.2','100.64.0.1','192.0.0.1','192.0.2.1','192.88.99.1','198.51.100.1','203.0.113.1','::1'])assert.equal(publicIPv4(ip),false,ip);
 assert.equal(publicIPv4('8.8.8.8'),true);
 assert.equal(publicIPv4('192.0.66.108'),true);
 const result=await collectEvidence(sources,async()=>'<main>'+text+'</main><script>attack</script>');assert.equal(result[0].upstream.length,1);assert.doesNotMatch(result[0].upstream[0].text,/attack/);
 await assert.rejects(()=>collectEvidence(sources,async()=>{throw Error('blocked');}),/verification blocked/);
});
test('full upstream plan, conversational scene and independent review use direct calls',async()=>{
 const outline={title:'A launch',description:'Grounded update',targetMinutes:8,chapters:[{title:'AI features',brief:'Explain controls',sourceIds:['src-1']},{title:'Limits',brief:'Check availability',sourceIds:['src-1']}]};
 const plan=await directPlan(snapshot,10,{config,collect:async()=>sources,call:async()=>({model:'writer',data:outline})});
 let content;const scene=await directChapter({plan:plan.plan,index:0,part:1,previous:'A: A pending question?'},{config,call:async(_c,m)=>{content=m[1].content;return {model:'writer',data:{turns}};}});
 assert.match(content,/A pending question/);assert.equal(scene.turns.at(-1).segment,'subscribe');
 let excluded;const review=await directReview({sources,turns,writerModels:['writer']},{config,call:async(_c,_m,opts)=>{excluded=opts.exclude;return {model:'reviewer',data:audit()};}});
 assert.deepEqual(excluded,['writer']);assert.equal(review.reviewedTurns,4);
});
test('review rejects fabricated quotes, missed turns and repeated ideas',()=>{
 validateAudit(audit(),turns,sources);
 for(const bad of [{...audit(),turns:audit().turns.slice(1)},{...audit(),issues:['Repeated idea']},{...audit(),centralClaims:[{...claims[0],quote:'Unsupported fabricated quote in no source'}]}])assert.throws(()=>validateAudit(bad,turns,sources));
});

test('reviewer cannot return the writer identity even if adapter misbehaves',async()=>{await assert.rejects(()=>directReview({sources,turns,writerModels:['writer']},{config,call:async()=>({model:'writer',data:audit()})}),/also wrote/);});

test('GitHub-first episode rerender cannot silently use the Vercel relay',async()=>{
 const {spawnSync}=await import('node:child_process');
 const child=spawnSync(process.execPath,['podcast/generate-podcast.mjs','--episode','fixture','--no-publish'],{encoding:'utf8',env:{...process.env,PODCAST_EXECUTION:'github',NVIDIA_API_KEY:'fixture',FISH_AUDIO_API_KEY:'',DEEPGRAM_API_KEY:''}});
 assert.notEqual(child.status,0);assert.match(child.stderr,/requires direct (?:FISH_AUDIO_API_KEY|DEEPGRAM_API_KEY)/);assert.doesNotMatch(child.stderr,/ENOENT/);
});

test('directChapter includes retryFeedback and throws descriptive Invalid dialogue scene errors',async()=>{
 const outline={title:'A launch',description:'Grounded update',targetMinutes:8,chapters:[{title:'AI features',brief:'Explain controls',sourceIds:['src-1']},{title:'Limits',brief:'Check availability',sourceIds:['src-1']}]};
 const plan=await directPlan(snapshot,10,{config,collect:async()=>sources,call:async()=>({model:'writer',data:outline})});
 let seenPrompt='';
 await directChapter({plan:plan.plan,index:0,part:0,previous:'',retryFeedback:'Turn 39: repeats sentence from turn 35'},{
  config,
  call:async(_c,m)=>{seenPrompt=m[1].content;return {model:'writer',data:{turns}};}
 });
 assert.match(seenPrompt,/Turn 39: repeats sentence from turn 35/);
 await assert.rejects(
  ()=>directChapter({plan:plan.plan,index:0,part:0,previous:''},{config,call:async()=>({model:'writer',data:{turns:turns.slice(0,2)}})}),
  /Invalid dialogue scene: expected 4-100 turns, got 2/
 );
 await assert.rejects(
  ()=>directChapter({plan:plan.plan,index:0,part:0,previous:''},{config,call:async()=>({model:'writer',data:{turns:[...turns.slice(0,3),{speaker:'B',text:'   ',citations:['src-1']}]}})}),
  /Invalid dialogue scene: turn 4 has empty text/
 );
 const overlapScene=await directChapter({plan:plan.plan,index:0,part:0,previous:''},{config,call:async()=>({model:'writer',data:{turns:turns.map((t,i)=>i===1?{...t,text:'Point with inline citation [src-1] .',pauseBeforeMs:-120}:t)}})});
 assert.equal(overlapScene.turns[1].pauseBeforeMs,-120);
 assert.equal(overlapScene.turns[1].text,'Point with inline citation.');
 await assert.rejects(
  ()=>directChapter({plan:plan.plan,index:1,part:1,previous:''},{config,call:async()=>({model:'writer',data:{turns:[...turns.slice(0,3),{speaker:'B',text:'Next chapter: something else.',citations:[]}]}})}),
  /final scene must end with a sign-off/
 );
 const twoSources=[...sources,{id:'src-2',title:'Second',url:'https://site/s2',evidence:'Summary',originalUrls:['https://vendor.test/s2'],upstream:[{url:'https://vendor.test/s2',text}]}];
 const twoTurns=[...turns.slice(0,3),{speaker:'B',text:'Point from second source.',citations:['src-2']}];
 assert.throws(()=>validateAudit({issues:[],centralClaims:claims,turns:twoTurns.map((_,index)=>({index,supported:true,sourceIds:['src-1'],reason:'ok'}))},twoTurns,twoSources),/missing sourceId\(s\) src-2/);
});

test('directReview converts persistent central-claim failures into repairable auditFailure and scopes slice sources',async()=>{
 const twoSources=[
  ...sources,
  {id:'src-2',title:'French blog',url:'https://site/s2',originalUrls:['https://blog.fr/post'],upstream:[{url:'https://blog.fr/post',text:'Un article en francais sur les puces et la bourse. '.repeat(6)}]},
 ];
 const mixedTurns=[
  {speaker:'A',text:'First point from primary source.',citations:['src-1']},
  {speaker:'B',text:'Second point from French blog.',citations:['src-2']},
 ];
 let calls=0;
 let seenSrc1Len=0;
 let seenSrc2Len=0;
 await directReview(
  {sources:twoSources,turns:[mixedTurns[0]],writerModels:['writer']},
  {
   config,
   call:async(_c,msgs)=>{
    const payload=JSON.parse(msgs[1].content.split('\n').pop());
    seenSrc1Len=payload.sources.find((s)=>s.id==='src-1').upstream[0].text.length;
    seenSrc2Len=payload.sources.find((s)=>s.id==='src-2').upstream[0].text.length;
    return {model:'reviewer',data:{issues:[],centralClaims:claims,turns:[{index:0,supported:true,sourceIds:['src-1'],reason:'ok'}]}};
   },
  },
 );
 assert.equal(seenSrc1Len,text.length);
 assert.ok(seenSrc2Len<=1500);

 let rejectedErr=null;
 try{
  await directReview(
   {sources:twoSources,turns:mixedTurns,writerModels:['writer']},
   {
    config,
    call:async()=>{
     calls++;
     return {
      model:'reviewer',
      data:{
       issues:[],
       centralClaims:[
        ...claims,
        {claim:'Translated claim',sourceId:'src-2',url:'https://blog.fr/post',quote:'An English translation that does not exist in French upstream text',kind:'original-reporting',verified:true},
       ],
       turns:mixedTurns.map((_,index)=>({index,supported:true,sourceIds:[index===0?'src-1':'src-2'],reason:'ok'})),
      },
     };
    },
   },
  );
 }catch(err){
  rejectedErr=err;
 }
 assert.equal(calls,3);
 assert.ok(rejectedErr?.auditFailure);
 assert.deepEqual(rejectedErr.auditFailure.unsupportedTurns.map((t)=>t.index),[1]);
});

test('directChapter honours excludeModels while preserving reserved reviewer and preventing starvation',async()=>{
 const threeConfig={base:'https://integrate.api.nvidia.com/v1',models:['writer-1','writer-2','reviewer'],key:'fixture'};
 const outline={title:'A launch',description:'Grounded update',targetMinutes:8,chapters:[{title:'AI features',brief:'Explain controls',sourceIds:['src-1']},{title:'Limits',brief:'Check availability',sourceIds:['src-1']}]};
 const plan=await directPlan(snapshot,10,{config:threeConfig,collect:async()=>sources,call:async()=>({model:'writer-1',data:outline})});
 let seenExclude=[];
 await directChapter({plan:plan.plan,index:0,part:0,previous:'',excludeModels:['writer-1']},{
  config:threeConfig,
  call:async(_c,_m,opts)=>{seenExclude=opts.exclude;return {model:'writer-2',data:{turns}};}
 });
 assert.deepEqual(seenExclude,['reviewer','writer-1']);
 await directChapter({plan:plan.plan,index:0,part:0,previous:'',excludeModels:['writer-1','writer-2']},{
  config:threeConfig,
  call:async(_c,_m,opts)=>{seenExclude=opts.exclude;return {model:'writer-1',data:{turns}};}
 });
 assert.deepEqual(seenExclude,['reviewer']);
});

test('validateAudit ignores reviewer false-positives on non-factual questions while keeping factual rejections',()=>{
 for(const reason of [
  'Unsupported: Question with no source citation or factual claim.',
  'Conversational question lacking factual claim; no citation needed',
 ]){
  const a=audit();
  a.turns[1]={index:1,supported:false,sourceIds:[],reason};
  validateAudit(a,turns,sources);
  assert.equal(a.turns[1].supported,true);
  assert.deepEqual(a.turns[1].sourceIds,[]);
 }
 for(const reason of [
  'Unsupported: Claims revenue doubled without upstream evidence',
  'Contradicts source; no factual claim support',
  'Conversational question introducing an unsupported claim not in source',
 ]){
  const bad=audit();
  bad.turns[1]={index:1,supported:false,sourceIds:[],reason};
  assert.throws(()=>validateAudit(bad,turns,sources),/turn 1 unsupported/);
 }
 const issueFiltered={...audit(),issues:['Conversational question lacking factual claim; no citation needed']};
 validateAudit(issueFiltered,turns,sources);
 assert.deepEqual(issueFiltered.issues,[]);
 assert.throws(()=>validateAudit({...audit(),issues:['Turn 1 contradicts source']},turns,sources),/reviewer reported 1 issue/);
});

test('directJson falls through on network errors, HTTP 522, and broken JSON bodies',async()=>{
 let netCalls=0;
 const netRes=await directJson(config,[],{fetchImpl:async()=>{if(++netCalls===1)throw new TypeError('fetch failed');return Response.json({choices:[{message:{content:'{"ok":true}'}}]});}});
 assert.equal(netRes.model,'reviewer');assert.equal(netCalls,2);

 let cfCalls=0;
 const cfRes=await directJson(config,[],{fetchImpl:async()=>++cfCalls===1?new Response('',{status:522}):Response.json({choices:[{message:{content:'{"ok":true}'}}]})});
 assert.equal(cfRes.model,'reviewer');assert.equal(cfCalls,2);

 let jsonCalls=0;
 const jsonRes=await directJson(config,[],{fetchImpl:async()=>++jsonCalls===1?new Response('not-json',{status:200,headers:{'content-type':'application/json'}}):Response.json({choices:[{message:{content:'{"ok":true}'}}]})});
 assert.equal(jsonRes.model,'reviewer');assert.equal(jsonCalls,2);
});

test('directReview prioritises reserved reviewer model, validateAudit ignores extra indices, and directRepairTurns chunks with feedback',async()=>{
 const orderedConfig={base:'https://integrate.api.nvidia.com/v1',models:['writer','fallback-writer','dedicated-reviewer'],key:'fixture'};
 let seenModels=null;
 await directReview(
  {sources,turns,writerModels:['writer']},
  {
   config:orderedConfig,
   call:async(c)=>{seenModels=c.models;return {model:'dedicated-reviewer',data:audit()};},
  },
 );
 assert.deepEqual(seenModels,['dedicated-reviewer','fallback-writer','writer']);

 const extraAudit={...audit(),turns:[...audit().turns,{index:99,supported:true,sourceIds:[],reason:'extra'}]};
 validateAudit(extraAudit,turns,sources);
 assert.equal(extraAudit.turns.length,turns.length);

 const manyTurns=Array.from({length:16},(_,i)=>({speaker:i%2?'B':'A',text:`Unique factual point number ${i} from primary source.`,citations:['src-1']}));
 const flagged=Array.from({length:14},(_,i)=>({index:i+2,reason:'simplify'}));
 const prompts=[];
 let callNum=0;
 const repaired=await directRepairTurns(
  {
   script:{hosts:snapshot.hosts,turns:manyTurns},
   sources,
   flaggedTurns:flagged,
   retryFeedback:'Podcast editorial review required: Turn 15: repeats sentence from turn 1',
  },
  {
   config:orderedConfig,
   chunkSize:12,
   call:async(_c,msgs)=>{
    callNum++;
    const content=msgs[1].content;
    prompts.push(content);
    const slice=callNum===1?flagged.slice(0,12):flagged.slice(12);
    return {
     model:'writer',
     data:{replacements:slice.map(({index})=>({index,speaker:manyTurns[index].speaker,text:`Repaired distinct line ${index}.`,citations:[]}))},
    };
   },
  },
 );
 assert.equal(callNum,2);
 assert.match(prompts[0],/repeats sentence from turn 1/);
 assert.match(prompts[0],/"index":0/);
 assert.equal(repaired.turns[15].text,'Repaired distinct line 15.');
});

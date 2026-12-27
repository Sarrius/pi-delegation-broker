import assert from 'node:assert/strict';
import {projectSystem} from './project-system.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {writeJob,updateJob} from '../../src/delegation-job-store.mjs';
import {RoutingHistoryStore} from '../../src/routing-history-store.mjs';
import {ownerKey,routeFact} from '../../src/delegation-history.mjs';
const root=join(process.env.HOME,'.pi','agent'),state=join(root,'delegation-broker'),jobs=join(state,'jobs');
mkdirSync(state,{recursive:true,mode:0o700});mkdirSync(join(state,'reports'),{recursive:true,mode:0o700});
for(const [file,value] of Object.entries({'auth.json':{},'settings.json':{packages:[]},'models-store.json':{},'models.json':{providers:{}}}))writeFileSync(join(root,file),JSON.stringify(value));
const work={taskClass:'diagnosis',deliverable:'Diagnose scheduler race',benefit:'Independent trace',parentWork:'Review auth subsystem',ownedPaths:[join(process.cwd(),'src')]};
const now=Date.now();writeJob(jobs,{schemaVersion:1,jobId:'owned',kind:'task',ownerSessionId:'owner',status:'running',task:'Investigate scheduler',contract:{thinking:'high',route:'auto',work},cwd:process.cwd(),submittedAt:now,startedAt:now,updatedAt:now});
const tools=new Map(),hooks=new Map(),commands=new Map();
const pi={events:{on(){},emit(){}},on(name,handler){hooks.set(name,handler)},registerTool(def){tools.set(def.name,def)},registerCommand(name,def){commands.set(name,def)}};
const provider='openai-codex-account-2';
const notices=[],live=[],calls=[],downloads=[];
const remoteModels={};
for (const [suffix,score] of [['alpha',57],['beta',78]]) {
 const id='openai/gpt-77-'+suffix;
 remoteModels[id]={id,benchmarks:[{name:'SWE-Bench Pro',metric:'pass@1',version:'2',harness:'test',
  variant:'high effort',score,source:'https://benchmark.example/test'}]};
 remoteModels[id].benchmarks.push({...remoteModels[id].benchmarks[0],variant:'max effort',score:suffix==='alpha'?90:80});
}
delete process.env.PI_OFFLINE;
delete process.env.PI_BROKER_PUBLIC_CATALOG;
globalThis.fetch=async(url,init)=>{downloads.push([url,init]);
 return new Response(JSON.stringify({providers:{lab:{id:'lab',models:{}}},models:remoteModels}));};
(await import(process.env.BROKER_EXTENSION_PATH)).default(pi);
const ctx={cwd:process.cwd(),sessionManager:{getSessionId:()=> 'owner'},modelRegistry:{getAll:()=>live},ui:{notify:text=>notices.push(text)},
 controllerProvider:{routePreflight:async request=>{calls.push(request);return {status:'ready'};},
   routeResolver(){throw Error('no provider allowed');},providerTransport:{stream(){throw Error('no inference allowed');}}}};
assert.ok(tools.get('delegate').parameters.required.includes('work'),'new model calls require explicit division of work');
const conflict=await tools.get('delegate').execute('conflict',{task:'Duplicate work',work},null,null,ctx);
assert.equal(conflict.isError,true);assert.equal(conflict.details.cause,'ownership_conflict');
const block=await hooks.get('tool_call')({toolName:'write',input:{path:'src/example.mjs'}},ctx);assert.equal(block.block,true);
const notice=projectSystem(hooks,ctx,'Ordinary owner input');assert.match(notice.systemPrompt,/BASE/);
const ownerMessage={role:'user',content:'Keep the actual owner request'};
const snapshot=await hooks.get('context')({messages:[ownerMessage]},ctx);
assert.match(snapshot.messages[0].content,/Review auth subsystem/);
assert.equal(snapshot.messages.at(-1),ownerMessage,'controller context must not become the last owner turn');
updateJob(jobs,'owned',job=>({...job,status:'cancellation_requested'}));
assert.equal((await hooks.get('tool_call')({toolName:'edit',input:{path:'src/example.mjs'}},ctx)).block,true);
await tools.get('delegate_cancel').execute('cancel',{id:'owned'},null,null,ctx);
assert.equal(await hooks.get('tool_call')({toolName:'write',input:{path:'src/example.mjs'}},ctx),undefined,'only terminal cancellation releases ownership');
const inventory=await tools.get('delegate_inventory').execute('inventory',{verifyLive:false},null,null,ctx);
assert.notEqual(inventory.isError,true,JSON.stringify(inventory.content));
assert.equal(inventory.details.availabilityGuarantee,false);assert.equal(inventory.details.rows.length,0);
const evidence=await tools.get('delegate_model_evidence').execute('model-evidence',{},null,null,ctx);
assert.equal(evidence.details.availabilityGuarantee,false);
assert.equal(evidence.details.status,'advisory_prior_not_verified_success');
assert.equal(evidence.details.rows.length,0);
writeFileSync(join(root,'auth.json'),JSON.stringify({[provider]:{type:'api_key',key:'not-a-secret'}}));
for(const suffix of ['alpha','beta']) live.push({provider,id:'gpt-77-'+suffix,api:'openai-codex-responses',
 reasoning:true,input:suffix==='beta'?['text','image']:['text'],thinkingLevelMap:{high:'high',medium:null,max:'max'}});
const plan=(tier='standard')=>tools.get('delegate_plan').execute('plan',{task:'PRIVATE_SAMPLE',tier,verifyLive:false,
  work:{taskClass:'review',deliverable:'Review a module'},capabilities:['code_reasoning']},null,null,ctx);
const planned=await plan();
assert.equal(planned.details?.rankingBasis,'SWE-Bench Pro',JSON.stringify(planned.content));
assert.equal(planned.details.thinking,'high');
assert.equal(planned.details.comparison,'model_effort');
assert.match(planned.details.protocol,/^[a-f0-9]{16}$/);
assert.equal(planned.details.eligibleCount,2);
assert.equal(planned.details.reserved,false);
assert.deepEqual(calls.map(c=>[c.resourceId,c.requestedThinking]),[[provider+'/gpt-77-beta','high']]);
const cards=await tools.get('delegate_model_evidence').execute('evidence',{provider},null,null,ctx);
assert.equal(cards.details.rows.length,2);
assert.ok(cards.details.rows.every(r=>r.nativeEfforts.automatic[0]==='high' && r.evidence.benchmarks.length===2));
const extended=await plan('frontier');
assert.equal(extended.details.thinking,'max');
assert.equal(extended.details.protocol,planned.details.protocol,'only the effort differs');
assert.equal(calls.at(-1).resourceId,provider+'/gpt-77-alpha');
assert.equal(calls.at(-1).automaticThinking,true);
// Isolated controller ledger: only matching effort receipts can override the board.
const store=new RoutingHistoryStore({path:join(state,'routing-history.sqlite')});
for(const effort of ['low','high']) {
  for(let i=0;i<3;i++)store.append({id:'verified:'+(i+(effort==='high'?3:0)).toString().repeat(64),kind:'quality',data:{
    resourceId:'openai-codex/gpt-77-alpha',context:'routing-v4:review:requested-off',effectiveThinking:effort,
    capabilities:['text_generation','code_reasoning'],outcome:'accepted',latencyMs:100}});
  const result=await plan();
  assert.equal(result.details.rankingBasis,effort==='high'?'local_ranker':'SWE-Bench Pro');
  assert.equal(calls.at(-1).resourceId,provider+(effort==='high'?'/gpt-77-alpha':'/gpt-77-beta'));
}
// An owner-only boundary applies across tiers, even to a freshly loaded registry.
const beforeBlock=calls.length;
writeFileSync(join(state,'allowed-providers.json'),JSON.stringify(['deepseek']));
const blocked=await plan();
assert.equal(blocked.details?.candidateCount,0);
assert.match(blocked.details?.reason,/provider allowlist/);
assert.equal(calls.length,beforeBlock,'excluded providers never reach exact preflight');
const deniedInventory=await tools.get('delegate_inventory').execute('denied',{verifyLive:true},null,null,ctx);
assert.equal(deniedInventory.details.diagnostics.length,2);
assert.ok(deniedInventory.details.diagnostics.every(row=>row.state==='excluded' && row.reasons.includes('provider_not_allowed')));
assert.ok(deniedInventory.details.diagnostics.every(row=>row.supportedEfforts.includes('high')&&!row.supportedEfforts.includes('medium')));
assert.equal(calls.length,beforeBlock,'not even synthetic readiness on excluded providers');
writeFileSync(join(state,'allowed-providers.json'),JSON.stringify([provider]));
live.pop();await plan();
assert.equal(calls.at(-1).resourceId,provider+'/gpt-77-alpha');
live.pop();await plan();
assert.equal(calls.length,5,'withdrawn provider cannot be preflighted');
assert.equal(downloads.length,1);
assert.equal(downloads[0][0],'https://models.dev/catalog.json');
assert.doesNotMatch(JSON.stringify(downloads),/PRIVATE_SAMPLE|not-a-secret|gpt-77|account-2/);

store.append({id:'quality:test',kind:'quality',data:{resourceId:'anthropic/model',context:'routing-v3:diagnosis:requested-high',capabilities:['code_reasoning'],outcome:'accepted',latencyMs:100}});
for(const sessionId of ['owner','foreign']) {
 const taskId=`history-${sessionId}`;
 store.append({id:`route:${taskId}`,kind:'route',data:routeFact({taskId,ownerSessionId:sessionId,
  context:'routing-v3:diagnosis:requested-high',startedAt:now-10,completedAt:now,
  result:{status:'completed',resolved:{provider:'anthropic',modelId:'model',thinkingLevel:'high'},
   route:[{resourceId:'anthropic/model',outcome:'completed'}],usage:{input:2,output:1}}})});
}
store.append({id:'feedback:history-owner',kind:'feedback',data:{taskId:'history-owner',owner:ownerKey('owner'),utility:'used',source:'parent_report'}});
store.close();
await commands.get('delegation-broker').handler('history',ctx);
const history=JSON.parse(notices.at(-1));
assert.equal(history.performance.length,3,'v3 history and both v4 effort cohorts are visible separately');
assert.ok(history.performance.some(row=>row.effectiveThinking==='high' && row.requestedThinking==='off'));
assert.equal(history.scorecard.routeEvents,1,'scorecard is scoped to the requesting owner session');
assert.equal(history.scorecard.cohorts[0].route.effectiveThinking,'high');
assert.equal(history.scorecard.cohorts[0].parentUtility.used,1);
assert.equal(history.recent.length,1);
assert.doesNotMatch(JSON.stringify(history),/history-foreign/,'other sessions task IDs are not exposed');

await commands.get('delegation-broker').handler('stop',ctx);
console.log('product probe passed: ownership, cancellation, context, owner scorecard and persistent quality view');

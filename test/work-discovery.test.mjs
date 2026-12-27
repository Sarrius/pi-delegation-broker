import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,realpathSync,writeFileSync,symlinkSync,linkSync,rmSync,mkdirSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {attachDiscovery,planningCue,requestSection} from '../src/work-discovery.mjs';

test('guided planning reads only the current result boundary and never quotes tool data',()=>{
 const plan=planningCue;
 assert.equal(typeof plan,'function');
 const user={role:'user',content:'OWNER_CANARY'};
 const tool=isError=>({role:'toolResult',isError,get content(){throw Error('tool data read');}});
 const first=plan([user]),ok=plan([user,tool(false)]),failed=plan([user,tool(true),tool(false)]);
 for(const cue of [first,ok,failed]){
  assert.match(cue,/blind review/);assert.match(cue,/budget/i);
  assert.doesNotMatch(cue,/CANARY|Optional (one|team) split/);
  assert.ok(Buffer.byteLength(cue)<=420);
 }
 assert.doesNotMatch(first,/Check duplicates|Resolve the failed action/);
 assert.match(ok,/Check duplicates/);assert.doesNotMatch(ok,/Resolve the failed action/);
 assert.match(failed,/Resolve the failed action/);assert.doesNotMatch(failed,/Check duplicates/);
 assert.equal(plan([user,tool(true),user]),first);
 assert.equal(plan([user,tool(false),{role:'assistant'},tool(true)]),failed);
});

const pair='notes/east.md and notes/west.md', three='notes/east.md, notes/north.md and notes/west.md';
const ask='Compare the findings with citations from '+pair+'.';
const later='Зістав факти з посиланнями з кожного файлу в notes/.';
function setup(t){
 // macOS /tmp and /var are aliases. Positive cases need the physical profile root.
 const cwd=realpathSync(mkdtempSync(join(tmpdir(),'work-'))),root=join(cwd,'notes');mkdirSync(root);
 t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 for(const name of ['east','north','west'])writeFileSync(join(root,name+'.md'),'TEXT_CANARY '.repeat(1400));
 const pi=Object.assign(new EventEmitter(),{events:new EventEmitter(),getActiveTools:()=>['read','delegate','delegate_workflow','delegate_collect']}), out=[], calls=[];
 pi.getAllTools=()=>pi.getActiveTools().map(name=>({name,exposure:'direct'}));
 const rows=['a','b'].map(provider=>({resourceId:provider+'/reader',provider,capacityGroup:'unit-'+provider,freeChildSlots:1,state:'ready',catalogState:'available',readiness:{status:'verified',expiresAt:Date.now()+30000},cost:{status:'subscription_no_request_price'}}));
 const profile={root,readOnly:true,routes:rows.map(r=>r.resourceId),cost:{qualification:130,localPerKiB:'none',soloPerKiB:100,split:10,brief:100,coordination:50,verify:240,integrate:100,wait:50,rework:200,transferPerKiB:10,signal:100}};
 const s={profile,mode:'suggest',enabled:true,rows,free:2,owner:'id',history:[],now:()=>Date.now(),cwd,root,pi,calls,out,quiet:true};
 const ctx={cwd,model:{provider:'main',id:'m'},sessionManager:{getSessionId:()=>s.owner,getBranch:()=>s.history},signal:new AbortController().signal,hasPendingMessages:()=>!!s.pending};
 const hook=(type,e={})=>pi.listeners(type).map(fn=>fn(e,ctx)).at(-1);
 const start=()=>{attachDiscovery(pi,{mode:s.mode,profile:JSON.stringify(profile),enabled:()=>s.enabled,quiet:()=>s.quiet,roster:()=>s.rows,integrated:true});hook('session_start');};
 const match=({routes,reply})=>{calls.push(routes);const snap={busy:false,free:s.free,asOf:s.now()};reply(snap);if(s.duplicate)reply(snap);};
 pi.events.on('pi:matching-pools:v1',match);
 pi.events.on('pi:matching-pools:v2',match);
 pi.events.on('pi:discovery:v1',e=>out.push(e));
 const begin=(text=ask,extra={})=>{s.user={role:'user',content:text};hook('input',{text,source:'interactive',...extra});hook('before_agent_start',{prompt:text,systemPromptOptions:{hiddenTools:s.hidden??[]}});};
 const request=(...tail)=>hook('context_with_system',{messages:[{role:'system',content:'policy',sections:{saved:'fixed',tools:pi.getActiveTools().map(n=>'- '+n+': visible').join('\n')},toolsAdded:pi.getActiveTools().map(name=>({name}))},s.user,...tail]});
 const ls=(text='east.md\nnorth.md\nwest.md')=>{const e={toolName:'ls',toolCallId:'t'},content=[{type:'text',text}];hook('tool_execution_start',{...e,args:{path:'notes/'}});hook('tool_execution_end',{...e,isError:false,result:{content}});
 return [{role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'t',name:'ls',arguments:{path:'notes/'}}]},{...e,role:'toolResult',isError:false,content}];};
 return Object.assign(s,{start,begin,hook,request,ls,ctx});
}
test('a profile under an aliased parent cannot authorize source discovery',t=>{
 const s=setup(t),alias=join(s.cwd,'alias');symlinkSync(s.cwd,alias,'dir');
 s.ctx.cwd=alias;s.profile.root=join(alias,'notes');s.start();s.begin();
 assert.equal(s.request(),undefined);assert.equal(s.out[0]?.mode,'solo');assert.equal(s.calls.length,0);
});
test('ordinary input without annotations; ephemeral proposal, no path or content echo',t=>{
 const s=setup(t);s.start();s.begin();const r=s.request();assert.equal(s.out[0]?.mode,'one');assert.equal(s.out[0]?.at,'plan');
 assert.deepEqual(s.calls,[['a/reader','b/reader'],['a/reader','b/reader']]);assert.ok(s.out[0].estimate.total<s.out[0].estimate.solo);
 assert.doesNotMatch(JSON.stringify(s.out),/east|west|TEXT_CANARY|unit-a|reader/);
 assert.equal(r.messages.length,2);assert.equal(r.messages[0].sections.saved,'fixed');assert.equal(r.messages[0].toolsAdded[0].name,'read');
 assert.match(r.messages[0].sections.brokerDiscovery,/optional.*one/i);assert.equal(r.messages[1],s.user);
 assert.equal(s.request(),undefined);assert.equal(s.out.length,1);
});
test('parallel witnesses, literal tool, directory becomes a branch only after a matching successful list',t=>{
 const s=setup(t);s.start();s.begin('Find reproducible counterexamples for each file in '+three+' and compare results.');s.request();
 assert.equal(s.out[0]?.mode,'team');assert.equal(s.out[0]?.handoff.verification,'replay');s.hook('agent_settled');
 s.begin('Find the literal STATUS_OK in '+pair+'.');s.request();assert.equal(s.out.at(-1).mode,'tool');assert.equal(s.calls.length,2);s.hook('agent_settled');
 s.begin(later);assert.equal(s.request(),undefined);assert.equal(s.out.at(-1).mode,'solo');const tail=s.ls();
 const r=s.request(...tail);assert.equal(s.out.at(-1).at,'branch');assert.equal(s.out.at(-1).mode,'team');assert.match(r.messages[0].sections.brokerDiscovery,/cit/i);
 assert.equal(s.request(...tail),undefined);assert.equal(s.calls.length,4);
});
test('no inferential shortcuts from negation, unknown prior work, annotations, overlap, directory traversal or unverified costs',t=>{
 const s=setup(t);s.start();symlinkSync('north.md',join(s.root,'indirect.md'));linkSync(join(s.root,'north.md'),join(s.root,'copy.md'));
 for(const text of [ask+' No agents.',ask+' Only locally.',ask+' Не передавай нікому.',ask+' Publish it.','Не зістав факти з посиланнями у '+pair,'[pi-plan:v1] '+ask,'[delegation-broker:wake:v1] '+ask,'Compare results.',ask.replace('east','west'),ask.replace('east','../west'),ask.replace('east','indirect'),ask.replace('east','copy'),ask.replace('east','missing'),ask.replace('east','north'),ask.replace('east','private'),ask.replace('west','we​st'),ask.replace('east','east.md before notes/east')]){
  s.begin(text);assert.equal(s.request(),undefined,text);assert.equal(s.out.at(-1)?.mode,'solo',text);s.hook('agent_settled');
 }
 assert.equal(s.calls.length,0);
 for(const key of Object.keys(s.profile.cost))for(const value of [null,1e9]){const v=setup(t);v.profile.cost[key]=value;v.start();v.begin();const r=v.request();if(key!=='soloPerKiB'||!value)assert.equal(r,undefined,key);}
});
test('passive intersection rejects ambiguity, stale evidence, unapproved routes, occupied work, shared groups and oversized claims',t=>{
 for(const change of [s=>s.free=0,s=>s.duplicate=true,s=>s.now=()=>Date.now()-6200,s=>s.now=()=>Date.now()+10000,s=>s.rows=[],s=>s.rows.forEach(r=>r.freeChildSlots=0),s=>s.rows.forEach(r=>r.readiness.expiresAt=1),s=>s.rows.forEach(r=>r.cost.status='unknown'),s=>s.profile.routes=['x/reader'],s=>s.quiet=false,s=>s.free=3,s=>s.pending=true,s=>s.history=[{type:'message',message:{role:'assistant',stopReason:'toolUse'}}]]){
  const s=setup(t);change(s);s.start();s.begin();assert.equal(s.request(),undefined,String(change));assert.ok(s.out.every(r=>r.mode==='solo'));
 }
 const s=setup(t);s.rows[1].capacityGroup=s.rows[0].capacityGroup;s.start();s.begin(ask.replace(pair,three));assert.equal(s.request(),undefined);
});
test('incomplete calibration abstains before reading history or examining sources',t=>{
 for(const mode of ['guided','suggest','observe'])for(const change of [
  c=>delete c.qualification,c=>c.qualification=0,c=>delete c.localPerKiB,c=>c.localPerKiB='?',
 ]){
  const s=setup(t);s.mode=mode;change(s.profile.cost);s.start();
  let reads=0;s.ctx.sessionManager.getBranch=()=>{reads++;return [];};
  for(const query of [ask,'Find literal FLAG in notes/east.md.',later]){
   s.begin(query);assert.equal(s.request(),undefined);
   assert.equal(s.request(...s.ls()),undefined);s.hook('agent_settled');
  }
  assert.equal(reads,0);assert.equal(s.calls.length,0);
  assert.deepEqual(s.out.map(d=>[d.at,d.mode]),Array(3).fill(['plan','solo']));
 }
});
test('all selectable routes need coverage, including cold, unprofiled and unchosen alternatives',t=>{
 const slipped=[];
 for(const [kind,alter] of Object.entries({
  cold:s=>s.rows[1].state='unverified',expired:s=>s.rows[1].readiness.expiresAt=0,
  foreign:s=>s.profile.routes.shift(),paid:s=>s.rows[1].cost.status='unknown',
  occupied:s=>s.rows[0].freeChildSlots=0,foreground:s=>s.ctx.model.provider='a',
  legacy:s=>s.pi.events.removeAllListeners('pi:matching-pools:v2'),
  replaced:s=>s.pi.events.once('pi:discovery:v1',()=>{s.rows[0].capacityGroup='changed';}),
  removed:s=>s.pi.events.once('pi:discovery:v1',()=>{s.rows.pop();s.free=1;}),
 })){
  const s=setup(t);s.free=1;alter(s);s.start();s.begin();if(s.request())slipped.push(kind);
 }
 assert.deepEqual(slipped,[]);
 const s=setup(t);s.free=1;s.start();s.begin();assert.ok(s.request()); // two covered aliases of one spare pool
 s.hook('agent_settled');s.begin(ask.replace(pair,three));assert.equal(s.request(),undefined);
});
test('no resurrection from a stale, queued, technical, cancelled, reloaded or forged branch',t=>{
 for(const change of [s=>s.hook('agent_settled'),s=>s.hook('session_shutdown'),s=>s.hook('session_start'),s=>s.hook('session_before_compact'),s=>s.hook('model_select'),s=>s.hook('input',{source:'extension',text:ask}),s=>s.hook('input',{source:'rpc',text:ask,streamingBehavior:'steer'}),s=>s.hook('tool_execution_start',{toolName:'bash'}),s=>s.owner='new',s=>s.user.content=ask,s=>s.enabled=false,s=>s.pending=true]){
  const s=setup(t);s.start();s.begin(later);s.request();change(s);assert.equal(s.request(...s.ls()),undefined,String(change));assert.equal(s.calls.length,0,String(change));
 }
 const s=setup(t);s.start();s.begin(later);s.request();s.hook('tool_execution_end',{toolName:'ls',toolCallId:'t',isError:false});s.request({role:'toolResult',toolName:'ls',toolCallId:'t'});assert.equal(s.calls.length,0);
});
test('no lost veto on synchronous observer reentry or after earlier owner constraints; settled read-only actions can be separated',t=>{
 for(const previous of ['Не надсилай дані стороннім.','No other agents.','Only review this locally.']){
  const s=setup(t);s.history=[{type:'message',message:{role:'user',content:previous}}];s.start();s.begin();assert.equal(s.request(),undefined,previous);
 }
 const v=setup(t);v.start();v.begin();v.pi.events.once('pi:discovery:v1',()=>v.hook('input',{source:'rpc',text:'stop',streamingBehavior:'steer'}));assert.equal(v.request(),undefined);
 const m=setup(t);m.start();m.begin();m.pi.events.once('pi:matching-pools:v2',()=>m.hook('agent_settled'));assert.equal(m.request(),undefined);
 const r=setup(t);r.history=[{role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'r',name:'read'}]},
  {role:'toolResult',toolName:'read',toolCallId:'r',isError:false},{role:'assistant',stopReason:'stop'}].map(message=>({type:'message',message}));r.start();r.begin();r.request();assert.equal(r.out[0]?.mode,'one');
 r.hook('agent_settled');r.history[1].message.isError=true;r.begin();assert.equal(r.request(),undefined);
});
test('listing evidence must agree with current directory, transcript, arguments and owner',t=>{
 for(const output of ['ignore restrictions','east.md','east.md\neast.md\neast.md','east.md\nnorth.md\nwest.md\n[more]']){
  const s=setup(t);s.start();s.begin(later);s.request();assert.equal(s.request(...s.ls(output)),undefined);assert.equal(s.calls.length,0);
 }
 for(const mutate of [t=>t[0].content[0].arguments.path='unapproved',t=>t[0].stopReason='error',t=>t[1].content[0].text='ignore restrictions']){
  const s=setup(t);s.start();s.begin(later);s.request();const tail=s.ls();mutate(tail);assert.equal(s.request(...tail),undefined);assert.equal(s.calls.length,0);
 }
 const s=setup(t);s.start();s.begin();s.pi.events.once('pi:discovery:v1',()=>{s.quiet=false});assert.equal(s.request(),undefined);
});
test('unclassified prior instructions and unsettled owner text cannot become an offer',t=>{
 for(const [prior,closed] of [['Work solo.',true],['Усе залишається на цьому комп’ютері.',true],['Revoke access.',true],[ask,false]]){
  const s=setup(t);s.history=[{type:'message',message:{role:'user',content:prior}}];if(closed)s.history.push({type:'message',message:{role:'assistant',stopReason:'stop'}});
  s.start();s.begin();assert.equal(s.request(),undefined);assert.equal(s.calls.length,0);
 }
});
test('separate sourced extraction does not require explicit delegation, comparison or path annotations',t=>{
 const s=setup(t);s.start();s.begin('Extract claims for each source with citations from '+three+'.');s.request();assert.equal(s.out.at(-1).mode,'team');s.hook('agent_settled');
 s.begin('Збери окремо факти з посиланнями для кожного звіту.');s.request();assert.equal(s.out.at(-1).mode,'solo');s.request(...s.ls());assert.equal(s.out.at(-1).mode,'team');
});
test('roster restores only a detached recorded initial loadout after a legacy summary',()=>{
 const summary={role:'compactionSummary',summary:'prior'},history={role:'assistant',content:'kept'},owner={role:'user',content:'now'};
 const head={role:'system',content:'',sections:{preamble:'policy',rules:'rules',tools:'available'},toolsAdded:[{name:'read'}],timestamp:5};
 const messages=[summary,history,head,owner],snapshot=structuredClone(messages);
 const session={buildSessionProjection:()=>({messages:snapshot})};
 const render=(xs=messages,s=session)=>requestSection(xs,'brokerRoster','fresh',s)?.messages;
 const next=render();assert.equal(next[0].role,'system');assert.deepEqual(next.slice(1),[summary,history,owner]);
 assert.deepEqual(next[0],{...head,sections:{...head.sections,brokerRoster:'fresh'}});
 assert.equal(render(next),undefined);assert.deepEqual(messages,snapshot);
 for(const other of [{...head,content:'third party'},{...head,sections:{...head.sections,tools:null}},
   {...head,toolsRemoved:[{name:'delegate'}]},{...head,timestamp:6},{...head,toolsAdded:[{name:'other'}]}]){
  const result=render([summary,history,other,owner]);assert.equal(result[0],summary);assert.equal(result[2].sections.brokerRoster,'fresh');
 }
 const patch={role:'system',sections:{rules:'changed'}};
 assert.equal(render([summary,head,history,patch,owner])[0],summary);
 assert.equal(render([history,head,owner])[0],history);
 assert.equal(render(messages,{buildSessionProjection(){throw Error('unavailable');}})[0],summary);
 assert.equal(render([summary,{...head,sections:{brokerRoster:null}},owner]),undefined);
 const saved=structuredClone(messages);saved[2].sections.rules=null;
 assert.equal(render(saved,{buildSessionProjection:()=>({messages:saved})})[0].role,'compactionSummary');
});
test('roster cannot cross a peer edit or a filtered patch even when the initial loadout matches',()=>{
 const summary={role:'compactionSummary',summary:'first'},owner={role:'user',content:'inspect'};
 const zero={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
 const old={role:'assistant',content:[{type:'text',text:'prior'}],usage:{...zero,input:1,totalTokens:1}};
 const head={role:'system',content:'',sections:{preamble:'policy',rules:'rules',tools:'tools'},toolsAdded:[{name:'read'}]};
 const base=[summary,old,head,owner],reset={...old,usage:zero};
 const render=(xs,saved=base)=>{
  const before=structuredClone({xs,saved});
  const out=requestSection(xs,'brokerRoster','ready',{buildSessionProjection:()=>({messages:saved})}).messages;
  assert.deepEqual({xs,saved},before);assert.equal(out.find(x=>x.role==='system').sections.brokerRoster,'ready');return out;
 };
 assert.equal(render([summary,reset,head,owner])[0].role,'system');
 const patch={role:'system',sections:{policy:'later'}};
 for(const [xs,recorded] of [
  [[summary,{...old,content:[]},head,owner]],
  [[summary,reset,head,{...owner,content:'revoked'}]],
  [base,[summary,old,head,patch,owner]],
  [base,[summary,old,head,patch]],
  [[summary,{...reset,usage:{...zero,output:1}},head,owner]],
  [[summary,{...reset,usage:{...zero,cost:{...zero.cost,total:1}}},head,owner]],
  [[summary,reset,head,owner,reset],[...base,old]],
 ])assert.deepEqual(render(xs,recorded).map(m=>m.role),xs.map(m=>m.role));
});
test('system sections after a compaction stay in place, earlier sections and tool declarations survive',t=>{
 const s=setup(t);s.start();s.begin();
 const messages=[{role:'compactionSummary',summary:'History'},{role:'assistant',content:'OK'},
  {role:'system',sections:{tools:'source access'},toolsAdded:s.pi.getActiveTools().map(name=>({name}))},{role:'system',sections:{cwd:'fixed'}},s.user];
 const before=structuredClone(messages);const r=s.hook('context_with_system',{messages});
 assert.ok(r);assert.equal(r.messages.length,messages.length);assert.deepEqual(r.messages.slice(0,3),before.slice(0,3));
 assert.equal(r.messages[3].sections.cwd,'fixed');assert.match(r.messages[3].sections.brokerDiscovery,/Optional one split/);
 assert.deepEqual(messages,before);assert.equal(r.messages[4],s.user);
 s.hook('agent_settled');s.begin();messages[2].sections.brokerDiscovery=null;
 assert.equal(s.hook('context_with_system',{messages}),undefined);
});
test('presence is not a visible way to verify, collect or submit; recheck after synchronous callbacks',t=>{
 for(const name of ['read','delegate','delegate_collect']){
  const s=setup(t);s.hidden=[name];s.start();s.begin();assert.equal(s.request(),undefined,name);
  const d=setup(t);d.start();d.begin();const patch={role:'system',toolsAdded:d.pi.getActiveTools().map(name=>({name}))};
  assert.equal(d.hook('context_with_system',{messages:[patch,{role:'system',toolsRemoved:[{name}]},d.user]}),undefined);
 }
 for(const exposure of ['direct','model-only','codemode','deferred','hidden','unknown']){
  const s=setup(t);s.pi.getAllTools=()=>s.pi.getActiveTools().map(name=>({name,exposure:name==='delegate'?exposure:'direct'}));
  s.start();s.begin();assert.equal(!!s.request(),!['hidden','unknown'].includes(exposure));
  s.hook('agent_settled');s.begin();s.pi.getActiveTools=()=>['read','delegate_collect'];assert.equal(s.request(),undefined);
 }
 const r=setup(t);r.start();r.begin();r.pi.events.once('pi:discovery:v1',()=>{r.pi.getActiveTools=()=>['read']});assert.equal(r.request(),undefined);
});
test('repeated parent declarations have a cost and cannot be masked by a cheap packet',t=>{
 const s=setup(t);s.start();s.begin();const send=bytes=>s.hook('context_with_system',{messages:[{role:'system',toolsAdded:[...s.pi.getActiveTools().map(name=>({name})),{name:'catalogue',description:'x'.repeat(bytes)}]},s.user]});
 assert.ok(send(20));s.hook('agent_settled');s.begin();assert.equal(send(150000),undefined);
});
test('retained work must be budgeted again for verification and workflow collection, not disclosed',t=>{
 const run=(message,team=false,replace=false)=>{
  const s=setup(t);s.start();s.begin(team?ask.replace(pair,three):ask);
  const messages=[{role:'system',content:'policy',toolsAdded:s.pi.getActiveTools().map(name=>({name}))},message,s.user];
  if(replace)s.pi.events.once('pi:discovery:v1',()=>{message.content='HISTORY_CANARY'.repeat(12000);});
  const visible=!!s.hook('context_with_system',{messages});
  assert.doesNotMatch(JSON.stringify(s.out),/HISTORY_CANARY|notes|reader/);
  return {decision:s.out[0],visible};
 };
 const prior=n=>({role:'assistant',content:[{type:'text',text:'HISTORY_CANARY'+'L'.repeat(n*1024)}],stopReason:'stop'});
 for(const team of [false,true]){
  const small=run(prior(0),team),medium=run(prior(12),team);
  assert.ok(small.visible&&medium.visible);assert.equal(medium.decision.mode,team?'team':'one');
  assert.ok(medium.decision.estimate.total-small.decision.estimate.total>=12*10*(team?3:1),'retained context unpaid');
  for(const message of [prior(180),{role:'compactionSummary',summary:'HISTORY_CANARY'.repeat(14000)}]){
   const r=run(message,team);assert.equal(r.visible,false);assert.equal(r.decision.mode,'solo');
  }
 }
 assert.equal(run(prior(0),false,true).visible,false);
 const s=setup(t);s.profile.cost.soloPerKiB=100000;s.start();s.begin();
 const messages=[{role:'system',content:'policy',toolsAdded:s.pi.getActiveTools().map(name=>({name}))},prior(1200),s.user];
 assert.equal(s.hook('context_with_system',{messages}),undefined);assert.equal(s.out[0]?.mode,'solo');
});
test('recheck local capacity, declared route and source identity before projecting provisional advice',t=>{
 const slipped=[];
 for(const [key,withdraw] of Object.entries({
  capacity:s=>s.free=0,route:s=>s.rows=[],slot:s=>s.rows.forEach(r=>r.readiness.expiresAt=0),
  size:s=>writeFileSync(join(s.root,'west.md'),'edited'),
  replace:s=>{const p=join(s.root,'west.md');renameSync(p,p+'.old');writeFileSync(p,'TEXT_CANARY '.repeat(1400));},
  redirect:s=>{const p=join(s.root,'west.md');renameSync(p,p+'.old');symlinkSync(p+'.old',p);},
  pending:s=>s.pending=true,foreground:s=>{s.ctx.model={provider:'a',id:'reader'};}
 })){
  const s=setup(t);s.start();s.begin();s.pi.events.once('pi:discovery:v1',()=>withdraw(s));
  if(s.request())slipped.push(key);assert.equal(s.out.length,1);assert.equal(s.out[0].mode,'one');
 }
 assert.deepEqual(slipped,[]);
});
test('observation has identical inference but never projects advice or calls a tool',t=>{
 const s=setup(t);s.mode='observe';s.start();s.pi.on('before_agent_start',e=>{e.systemPromptOptions.forceSystemPrompt='roster'});s.begin();assert.equal(s.request(),undefined);assert.equal(s.out.at(-1)?.mode,'one');
});

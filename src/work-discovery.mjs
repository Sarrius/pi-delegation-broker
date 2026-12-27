import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {basename,dirname,join,resolve} from 'node:path';
import {lstatSync,opendirSync,realpathSync} from 'node:fs';
import {getCurrentSystemMessage,getCurrentTools} from '@earendil-works/pi-ai';
import {advise} from './planning-shadow.mjs';

// Discover, never dispatch. No credential, tool output, branch text, path or
// approval is copied to a tool, event payload, stored entry or system section.
const solo=reason=>({mode:'solo',reason});
const word=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const file=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.(?:md|txt|json|js|ts|py|csv)$/;
const privateName=/(?:privat|secret|credential|token|password|auth|personal|confidential|customer)/i;
const digest=s=>createHash('sha256').update(s).digest('hex');
const upper=['split','brief','coordination','verify','integrate','wait','rework'];
const valid=n=>Number.isSafeInteger(n)&&n>0&&n<=1e9;
function profileOf(raw){
 if(typeof raw!=='string'||raw.length>8192)return;
 try{
  const p=JSON.parse(raw);
  if(p.readOnly!==true||typeof p.root!=='string'||resolve(p.root)!==p.root||!word.test(basename(p.root))||privateName.test(basename(p.root)))return;
  if(!Array.isArray(p.routes)||p.routes.length>32||!p.routes.every(r=>typeof r==='string'&&/^[a-zA-Z0-9._+-]{1,128}\/[a-zA-Z0-9._+:/-]{1,192}$/.test(r)))return;
  if(![...upper,'transferPerKiB','signal','soloPerKiB'].every(k=>valid(p.cost?.[k])))return;
  return p;
 }catch{return;}
}

// Deliberately a small, positive language. Unrecognized clauses (including
// qualifications and corrections) are not stripped to manufacture consent.
function interpret(input,root){
 if(input.includes('@')||/[.]\w+(?:[a-z0-9_-]+\/)/i.test(input))return;
 const dir=basename(root);
 const files=[];
 const rest=input.replace(/[a-zA-Z0-9_-]+\/(?:[a-zA-Z0-9_-]+\.[a-zA-Z]+)?/g,path=>{
  if(!path.startsWith(dir+'/'))return '?';
  files.push(path.slice(dir.length+1));return ' @ ';
 }).trim().replace(/[.]$/,'').replace(/[ ,]+/g,' ').trim();
 if(files.length>3||new Set(files).size!==files.length)return;
 const list=!files.length||files.length===1&&files[0]==='';
 if(!list&&!files.every(name=>file.test(name)&&!privateName.test(name)))return;
 if(/^(?:Find (?:the )?literal|Знайди (?:точний )?рядок) [A-Za-z0-9_-]{1,64} (?:in|у|в) @(?:(?: (?:and|і|та))? @){0,2}$/iu.test(rest)&&!list)return {work:'literal',files};
 const text=rest.toLowerCase();
 const parts=text.split(' ');
 const vocabulary=new Set(('please compare cross-check collect gather extract summarize verify find facts factual evidence claims findings results and with citations cite sources references lines line numbers from in for each file files report reports independently separately the then per source compare reproducible counterexamples a counterexample '+
 'зістав порівняй перевір знайди збери наведи підсумуй факти твердження висновки докази джерела джерелами посиланнями посилання номери рядків цитати цитатами по для кожного кожному окремо незалежно файлу файла файлі файлів звіту звіті джерелі з із у в на та і й потім результати відтворювані відтворюваний контрприклади контрприклад @').split(' '));
 if(parts.length>40||!parts.every(w=>vocabulary.has(w)))return;
 const has=(...ws)=>ws.some(w=>parts.includes(w));
 const separate=has('each','per','independently','separately','кожного','кожному','окремо','незалежно');
 if(!files.length&&(!separate||!has('source','report','file','файлу','файла','файлі','звіту','звіті','джерела','джерелі')))return;
 if(!has('compare','cross-check','зістав','порівняй')&&!(separate&&has('collect','extract','gather','find','збери','наведи','знайди')))return;
 const facts=has('findings','claims','evidence','facts','факти','твердження','висновки','докази')&&has('cite','citations','references','посиланнями','посилання','цитати','цитатами');
 const replay=has('counterexample','counterexamples','контрприклад','контрприклади')&&has('reproducible','відтворюваний','відтворювані');
 if(facts===replay||(!list&&files.length<2))return;
 return {work:facts?'facts':'counterexample',list,files};
}
// Treat ls output solely as an exact, bounded manifest. Never lift a file
// name or an instruction from the result into a prompt or decision record.
function listing(message){
 const text=plain(message);
 if(typeof text!=='string'||text.length>256)return;
 const names=text.split('\n').sort();
 if(names.length<2||names.length>3||new Set(names).size!==names.length||!names.every(n=>file.test(n)&&!privateName.test(n)))return;
 return digest(JSON.stringify(names));
}
function sources(root,cwd,task){
 if(dirname(root)!==cwd||realpathSync(root)!==root||!lstatSync(root).isDirectory())return;
 let names=task.files;
 if(task.list){
  const dir=opendirSync(root);names=[];
  try{for(let e;(e=dir.readSync());){if(names.length===3||!file.test(e.name)||privateName.test(e.name))return;names.push(e.name);}}
  finally{dir.closeSync();}
  if(digest(JSON.stringify(names.sort()))!==task.manifest)return;
 }
 const sizes=[],objects=new Set(),stamp=[];
 for(const name of names){
  const p=join(root,name),s=lstatSync(p);
  const object=s.dev+':'+s.ino;
  if(!s.isFile()||s.nlink!==1||s.size<1||s.size>262144||objects.has(object)||realpathSync(p)!==p)return;
  objects.add(object);sizes.push(s.size);stamp.push([object,s.size,s.mtimeMs,s.ctimeMs]);
 }
 return {sizes,key:JSON.stringify(stamp)};
}

// Any permitted alternative can be probed and leased, even a cold one.
// A healthy subset is NOT a bound on the selector. No calls or reservations.
function candidates(rows,profile,foreground){
 if(!Array.isArray(rows)||!rows.length||rows.length>32)return;
 const routes=[],providers=new Set(),groups=new Set();
 for(const row of rows){
  const p=row.provider;
  if(!profile.routes.includes(row.resourceId)||!row.resourceId.startsWith(p+'/')||p===foreground||
   row.state!=='ready'||row.catalogState!=='available'||!valid(row.freeChildSlots)||!row.capacityGroup||
   row.cost?.status!=='subscription_no_request_price'||row.readiness?.status!=='verified'||
   !Number.isSafeInteger(row.readiness.expiresAt)||row.readiness.expiresAt<=Date.now()||
   groups.has(row.capacityGroup)||providers.has(p))return;
  routes.push(row.resourceId);providers.add(p);groups.add(row.capacityGroup);
 }
 return {routes:Object.freeze(routes),key:JSON.stringify([routes,[...groups]])};
}
function capacity(pi,roster,profile,foreground,branches,proof){
 const set=candidates(roster(),profile,foreground);
 if(!set||set.routes.length<branches||!proof||(proof.routes&&proof.routes!==set.key))return 0;
 const recheck=!!proof.routes;
 proof.routes=set.key;
 const {routes}=set;
 let count=0,s;
 pi.events.emit('pi:matching-pools:v2',{routes,reply:value=>{count++;s=value;}});
 if(recheck&&candidates(roster(),profile,foreground)?.key!==set.key)return 0;
 const now=Date.now();
 return count===1&&s?.busy===false&&Number.isSafeInteger(s.asOf)&&now>=s.asOf&&now-s.asOf<=5000&&valid(s.free)&&s.free<=routes.length?s.free:0;
}
// Language-independent, non-affirmative checkpoint. The model still has the
// owner request and must resolve its meaning. A directory mention on its own
// is not an opportunity: require a later real matching ls. Veto words merely
// suppress an optional question; their absence never grants a split.
function reviewOnly(text,root){
 if(!text.split(/\s+/u).includes(basename(root)+'/'))return;
 if(/\b(?:only|offline|local|private|secret|cancel|stop|instead|do not|never|no|revoke|machine|ignore)\b|заборон|відклич|приват|не\s|стоп|лише|тільки|локаль|невідом|замість|\[.*:v\d+\]/iu.test(text))return;
 return {list:true,files:[],work:'review'};
}
// Replay transcript deltas and initial loadout masks; script reachability alone is insufficient.
function surface(pi,options,messages,n,branch){
 if(!Array.isArray(options?.hiddenTools))return;
 const needed=['read','delegate_collect',n===1?'delegate':'delegate_workflow'];
 // The SDK refreshes masks after a tool call without refreshing the start event.
 // Require each visible snippet as a further veto, never as authority.
 if(branch){
  const lines=getCurrentSystemMessage(messages)?.sections?.tools?.split('\n');
  if(!needed.every(k=>lines?.some(line=>line.startsWith('- '+k+': '))))return;
 }
 const active=new Set(pi.getActiveTools()),hidden=new Set(options.hiddenTools);
 const registered=new Map(pi.getAllTools().map(t=>[t.name,t.exposure]));
 const tools=getCurrentTools(messages).filter(t=>!hidden.has(t.name));
 if(!needed.every(k=>active.has(k)&&tools.some(t=>t.name===k)&&
   ['direct','model-only','codemode','deferred'].includes(registered.get(k))))return;
 // Local comparison only. Fold tool replacements/deletions once and
 // include prior work; never retain the serialized prompt or its hash.
 const system=getCurrentSystemMessage(messages.filter(m=>m.role==='system').map(m=>({...m,content:m.content??''})));
 let room=1048576;
 const replay=JSON.stringify([{...system,toolsAdded:tools},...messages.filter(m=>m.role!=='system')],(_,v)=>{
  if((room-=typeof v==='string'?v.length+2:1)<0)throw RangeError();
  return v;
 });
 const bytes=Buffer.byteLength(replay);
 if(bytes<=1048576)return {bytes,key:digest(replay)};
}
function evaluate(task,packet,p,interfaceFor,ceiling){
 const sizes=packet?.sizes;
 if(!sizes)return solo('unverified sources');
 if(task.work==='literal')return {mode:'tool',reason:'literal lookup: use a local fixed-string search'};
 if(sizes.length<2)return solo('no independent parent work');
 // Parent keeps the first source AND all synthesis. Bounds are workspace
 // estimates, not metered tokens. Never offset one uneconomic split with another.
 const c=p.cost,n=sizes.length-1,parts=sizes.slice(1);
 const per=bytes=>c.transferPerKiB*Math.ceil(bytes/1024);
 const lower=bytes=>c.soloPerKiB*Math.floor(bytes/1024);
 if(c.localPerKiB!=='none'){
  const cheaper=parts.every(bytes=>c.localPerKiB*Math.ceil(bytes/1024)+c.signal<lower(bytes));
  return cheaper&&task.work!=='review'?{mode:'tool',reason:'check the equivalent local operation first'}:solo('compare the ordinary operation locally');
 }
 // Versus parallel local reads: verify the returned evidence. Workflows
 // also need the unread list and collection. Share fixed costs once.
 const visible=interfaceFor(n);
 if(!visible)return solo('unbounded replay or incomplete tool surface');
 const replay=per(visible.bytes),fixed=c.signal+replay*(n===1?1:3);
 const overhead=upper.reduce((a,k)=>a+c[k],c.qualification+Math.max(c.signal+replay,Math.ceil(fixed/n)));
 if(parts.some(bytes=>lower(bytes)<=overhead+per(bytes)))return solo('small branch or excessive overhead');
 const cost=Object.fromEntries(upper.map(k=>[k,c[k]*n]));
 cost.coordination+=c.qualification*n;
 cost.brief+=parts.reduce((a,b)=>a+per(b),fixed);
 cost.solo=parts.reduce((a,b)=>a+lower(b),0);cost.tool=null;
 const free=ceiling(n);
 if(task.work==='review')return free>=n?{...solo('intent and independence require local review'),review:{sources:sizes.length}}:solo('no spare evidence');
 return advise({intent:'stable',prior:'none',context:'shareable',scope:'readOnly',disjoint:true,independent:true,
  parentWork:true,work:task.work,verification:task.work==='facts'?'citations':'replay',branches:n,
  resources:free>=n?'ready':'denied',cost},free);
}
function cue(d){
 if(d.review)return 'Local review: '+d.review.sources+' substantial files, not proof of independence. Resolve prior restrictions, dependencies and cheapest equivalent local checks yourself. Default solo; no transfer proposed or authorized.';
 if(d.mode==='tool')return d.reason.startsWith('literal')?'Optional local check: fixed-string search, then verify the matches. No delegation needed.':'Optional local check: use the equivalent ordinary tool if it covers the requested evidence. Verify locally.';
 if(!d.handoff)return;
 return 'Optional '+d.mode+' split under estimated bounds only. No permission granted. Prefer solo or local tools if sufficient. Recheck intent, data scope, capacity and cost. If separately authorized, keep first source and synthesis; remaining sources independently read-only, one each. '+d.handoff.check+'. Stop and reconcile uncertain outcomes.';
}
function plain(m){
 if(typeof m?.content==='string')return m.content;
 if(m?.content?.length===1&&m.content[0].type==='text')return m.content[0].text;
}
function cleanHistory(ctx,root){
 const branch=ctx.sessionManager.getBranch();
 if(!Array.isArray(branch)||branch.length>1024)return false;
 // Raw entries, never a summary as evidence of cleared authority. Abstain on
 // prior actions or pending corrections. A fresh input is not a retry license.
 let unanswered=false,ownerSeen=false;
 const pending=new Map(),seen=new Set();
 for(const e of branch){
  if(['custom_message','context_edit','branch_summary'].includes(e.type)||e.type==='compaction'&&!ownerSeen)return false;
  if(e.type!=='message')continue;
  const m=e.message;
  if(m?.role==='toolResult'){
   if(m.isError!==false||!pending.has(m.toolCallId)||pending.get(m.toolCallId)!==m.toolName)return false;
   pending.delete(m.toolCallId);continue;
  }
  if(pending.size||!['assistant','system','user'].includes(m?.role))return false;
  if(m.role==='assistant'){
   const tools=m.content?.filter?.(b=>b.type==='toolCall')??[];
   if(m.stopReason!==(tools.length?'toolUse':'stop'))return false;
   if(!tools.length)unanswered=false;
   for(const call of tools){
    if(!['ls','read','grep','find'].includes(call.name)||!call.id||seen.has(call.id))return false;
    pending.set(call.id,call.name);seen.add(call.id);
   }
  }
  if(m.role==='user'){
   const value=plain(m);
   // A blacklist cannot disprove a prior owner's restriction. Only an
   // already understood read-only request with a finished reply is neutral.
   if(unanswered||!value||value.length>1024||!interpret(value,root))return false;
   ownerSeen=true;unanswered=true;
  }
 }
 return !pending.size&&!unanswered?{length:branch.length,tip:branch.at(-1)?.id}:false;
}

// Input can be followed by a second user's entry or a context edit even
// without another input event. Pi entries are immutable; bind the raw tip
// and allow only the observed owner and, at branch time, the exact ls pair.
function intact(ctx,s){
 if(!s.task)return true;
 const log=ctx.sessionManager.getBranch(),{length,tip}=s.history;
 if(log.length<length||log.length>length+32||(length&&log[length-1]?.id!==tip))return false;
 const tail=[];
 for(const e of log.slice(length)){
  if(['custom_message','context_edit','branch_summary','compaction'].includes(e.type))return false;
  if(e.type==='message'&&e.message?.role!=='system')tail.push(e.message);
 }
 if(!tail.length)return true; // Some hosts have not journalled the current call yet.
 if(tail[0]?.role!=='user'||digest(plain(tail[0]))!==s.hash)return false;
 return tail.length===1||s.phase==='branch'&&tail.length===3&&matchesListing(tail[1],tail[2],s);
}
function matchesListing(message,last,s){
 const calls=message?.content?.filter?.(b=>b.type==='toolCall');
 return message?.role==='assistant'&&message.stopReason==='toolUse'&&calls?.length===1&&calls[0].name==='ls'&&
  calls[0].id===s.call&&calls[0].arguments?.path===s.path&&last?.role==='toolResult'&&last.toolCallId===s.call&&
  last.toolName==='ls'&&last.isError===false&&listing(last)===s.task.manifest;
}

// A compacted/resumed transcript can begin with history, followed by one
// or more system patches. Never override a section or its deletion.
function slot(messages,name){
 let index=-1;
 for(const [i,m] of messages.entries())if(m.role==='system'){
  if(m.sections&&Object.hasOwn(m.sections,name))return -1;
  index=i;
 }
 return index;
}
export function requestSection(messages,name,value,session){
 const i=slot(messages,name);
 if(i<0)return;
 const copy=messages.slice(),m=messages[i];
 copy[i]={...m,sections:{...m.sections,[name]:value}};
 // Legacy checkpoint without a head. Restore only Pi's unchanged full
 // initial prompt, never a later delta or a peer's request-time edit.
 if(session&&messages[0]?.role==='compactionSummary'&&m.content===''&&
    m.sections?.preamble&&m.sections.tools&&m.sections.rules&&m.toolsAdded?.length&&
    !m.toolsRemoved&&!Object.values(m.sections).includes(null)&&messages.findIndex(x=>x.role==='system')===i){
  try{
   const p=session.buildSessionProjection().messages;
   // A handoff may clear old usage, not change the conversation.
   const zero={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
   const expected=p.map((x,j)=>j<i&&x.role==='assistant'&&x.usage&&same(messages[j]?.usage,zero)?{...x,usage:zero}:x);
   if(same(expected,messages))copy.unshift(...copy.splice(i,1));
  }catch{/* Uncertain origin: keep Pi's order. */}
 }
 return {messages:copy};
}

// One ephemeral planning question for the parent. Inspect only the trailing
// result batch: neither tool data nor file metadata grants authority.
export function planningCue(messages){
 let next='';
 for(let i=messages.length-1;i>=0&&messages[i]?.role==='toolResult';i--){
  if(messages[i].isError!==false){next=' Resolve the failed action first; never replay uncertain work.';break;}
  next=' Check duplicates, dependencies and conflicts locally.';
 }
 return ' Reassess at new branches: solo or a local tool?'+next+
  ' Without clear intent, permission, data scope and budget stay local. For disjoint work alongside yours compare one helper or a team, counting qualification, transfer, coordination, wait, checks, integration and rework. Consider blind review for quality; verify against sources.';
}

export function attachDiscovery(pi,{mode,profile,enabled,quiet,roster,integrated}){
 if(!['observe','suggest','guided'].includes(mode))return;
 const p=profileOf(profile);
 if(!p)return;
 // Require both launch rechecks and the local alternative to be priced
 // before inspecting any history, directory or file, even for a literal.
 const priced=valid(p.cost.qualification)&&(p.cost.localPerKiB==='none'||valid(p.cost.localPerKiB));
 let state,open=false,epoch=0;
 const clear=()=>{epoch++;state=undefined;};
 pi.on('session_start',()=>{open=true;clear();});
 pi.on('session_shutdown',()=>{open=false;clear();});
 for(const event of ['agent_settled','agent_end','session_before_compact','session_before_switch','session_before_tree','session_before_fork','model_select'])pi.on(event,clear);
 pi.on('input',(event,ctx)=>{
  clear();
  try{
   if(!open||!enabled()||event.streamingBehavior||!['interactive','rpc'].includes(event.source)||event.images?.length||typeof event.text!=='string'||event.text.length>1024)return;
   const id=ctx.sessionManager.getSessionId();
   if(!id)return;
   const history=priced&&cleanHistory(ctx,p.root);
   const task=history?(interpret(event.text,p.root)??(mode==='guided'?reviewOnly(event.text,p.root):undefined)):undefined;
   state={id,hash:digest(event.text),phase:'input',task,history};
  }catch{clear();}
 });
 pi.on('before_agent_start',e=>{
  if(state?.phase!=='input'||e.systemPromptOptions?.forceSystemPrompt!==undefined||typeof e.prompt!=='string'||digest(e.prompt)!==state.hash)return clear();
  state.phase='plan';state.options=e.systemPromptOptions;
 });
 pi.on('tool_execution_start',e=>{
  if(state?.phase!=='waiting'||e.toolName!=='ls'||!e.toolCallId||e.parentToolCallId||typeof e.args?.path!=='string'||!['','/'].some(s=>e.args.path===basename(p.root)+s))return clear();
  state.phase='listing';state.call=e.toolCallId;state.path=e.args.path;
 });
 pi.on('tool_execution_end',e=>{
  if(state?.phase!=='listing'||e.toolCallId!==state.call||e.toolName!=='ls'||e.parentToolCallId||e.isError!==false)return clear();
  const manifest=listing(e.result);
  if(!manifest)return clear();
  state.task={...state.task,manifest};state.phase='branch';
 });
 pi.on('context_with_system',({messages},ctx)=>{
  const s=state;
  if(!s||!['plan','branch'].includes(s.phase))return;
  clear();
  const current=epoch;
  try{
   if(!enabled()||!open||ctx.signal?.aborted||ctx.hasPendingMessages?.()||s.id!==ctx.sessionManager.getSessionId()||(s.task&&!quiet(ctx)))return;
   const system=slot(messages,'brokerDiscovery'),last=messages.at(-1),i=messages.findLastIndex(m=>m.role==='user');
   if(system<0||system>=i||digest(plain(messages[i]))!==s.hash)return;
   if(s.phase==='plan'&&i!==messages.length-1)return;
   if(s.phase==='branch'&&(i!==messages.length-3||!matchesListing(messages[i+1],last,s)))return;
   if(!intact(ctx,s))return;
   const wait=s.phase==='plan'&&s.task?.list;
   let d=solo(!priced?'unknown qualification or ordinary cost':wait?'inspect source list locally':'unverified intent, policy or history');
   let proof,packet;
   const model=()=>JSON.stringify([ctx.model.provider,ctx.model.id]);
   const ceiling=n=>capacity(pi,roster,p,ctx.model.provider,n,proof);
   const measure=n=>surface(pi,s.options,messages,n,s.phase==='branch'&&mode!=='observe');
   if(wait)state={...s,phase:'waiting'};
   else if(s.task){
    try{
     packet=sources(p.root,ctx.cwd,s.task);
     d=evaluate(s.task,packet,p,n=>{
      if(!integrated)return;
      const visible=measure(n);
      if(visible)proof={n,key:visible.key,model:model()};
      return visible;
     },ceiling);
    }
    catch{d=solo('missing source or capacity evidence');}
   }
   if(current!==epoch||s.id!==ctx.sessionManager.getSessionId())return;
   const hint=mode==='observe'?undefined:cue(d);
   pi.events.emit('pi:discovery:v1',{at:s.phase,...d,hintBytes:hint?Buffer.byteLength(hint):0});
   // Synchronous observers can withdraw resources or change the packet.
   if(!hint||s.options?.forceSystemPrompt!==undefined||current!==epoch||!enabled()||!open||ctx.signal?.aborted||ctx.hasPendingMessages?.())return;
   if(proof&&(proof.model!==model()||ceiling(proof.n)<proof.n||proof.model!==model()||measure(proof.n)?.key!==proof.key))return;
   if(current!==epoch||!enabled()||ctx.signal?.aborted||ctx.hasPendingMessages?.()||!quiet(ctx)||!intact(ctx,s)||s.id!==ctx.sessionManager.getSessionId()||
    packet?.key!==sources(p.root,ctx.cwd,s.task)?.key)return;
   if(current===epoch)return requestSection(messages,'brokerDiscovery',hint);
  }catch{clear();}
 });
 return clear;
}

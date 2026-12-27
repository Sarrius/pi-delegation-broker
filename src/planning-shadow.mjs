import { randomUUID } from 'node:crypto';

// The parent supplies bounds for the *whole* package, in a single unit.
// This module has no provider, inventory refresh, execution or lease path.
const costs = ['split','brief','coordination','verify','integrate','wait','rework'];
const bounded = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
const solo = reason => ({mode:'solo', reason});
const proofs = {
  facts: { verification:'citations', result:'independent facts with source locations', check:'open every cited source and compare each claim' },
  counterexample: { verification:'replay', result:'one reproducible witness, input and observed mismatch', check:'replay locally; absence is not proof' },
};

export function advise(f, ceiling = 16) {
  if (!f || f.intent !== 'stable') return solo('parent retains intent and critical decisions');
  if (f.prior !== 'none') return solo('reconcile prior action; no replay');
  if (f.context !== 'shareable') return solo('context not approved for separation');
  if (f.scope !== 'readOnly' || f.disjoint !== true) return solo('overlap or write authority');
  const proof = typeof f.work==='string' && Object.hasOwn(proofs,f.work) && proofs[f.work];
  if (!proof || proof.verification !== f.verification) return solo('no independent verification contract');
  if (f.independent !== true || f.parentWork !== true) return solo('no useful independent split');
  if (!bounded(f.branches) || f.branches < 1 || f.branches > 16) return solo('branch count not bounded');
  if (!['ready','denied'].includes(f.resources)) return solo('resource evidence missing');
  const c = f.cost;
  if (!c || !bounded(c.solo) || (c.tool !== null && !bounded(c.tool)) || costs.some(k=>!bounded(c[k])))
    return solo('unknown cost or error/rework exposure');
  const total = costs.reduce((n,k)=>n+c[k],0);
  const estimate = { solo:c.solo, tool:c.tool, ...Object.fromEntries(costs.map(k=>[k,c[k]])), total };
  const eligible = f.resources === 'ready' && bounded(ceiling) && ceiling >= f.branches;
  if (c.tool !== null && c.tool < c.solo && (!eligible || c.tool <= total))
    return {mode:'tool',reason:'equivalent ordinary check is cheaper',estimate};
  if (!eligible) return {...solo('insufficient independently available capacity'),estimate};
  if (total >= c.solo) return {...solo('overhead or error exposure consumes the saving'),estimate};
  return {mode:f.branches === 1 ? 'one' : 'team', reason:'independent checkable work, net positive lower bound',
    estimate, handoff:{...proof, branches:f.branches, scope:'read-only approved material only; no effects',
      owner:'parent verifies, decides and integrates', failure:'stop, reconcile, then reassess solo; never retry unknown work'}};
}

// Synchronous, advisory, one fresh reply. A second responder is not another quota.
function spare(events) {
  let count=0, snapshot;
  events?.emit('pi:spare-pools:v1',{reply(value){count++; snapshot=value;}});
  if (count!==1 || !snapshot || snapshot.busy!==false || !Number.isSafeInteger(snapshot.asOf)) return 0;
  const age = Date.now()-snapshot.asOf;
  return age>=0 && age<=5000 && bounded(snapshot.free) && snapshot.free<=16 ? snapshot.free : 0;
}

/** Opt-in, local shadow. Only input identifies owner *candidates*. Never infer
 * intent from reads, usage or technical turns. No history, prompt changes or
 * synthetic continuation; untrusted annotations have no authority. */
export function attachShadow(pi, enabled, integrated = false) {
  let off, key, next=0, closed=true, context, revision=false, sequence=0;
  const clear = () => { key=undefined; context=undefined; next=0; revision=false; };
  const publish = (at,index,advice) => {
    const row = {key,at,index,...advice};
    try { context?.ui?.setStatus?.('broker-shadow', 'Shadow: '+row.mode+' · '+row.reason); } catch {}
    pi.events?.emit('pi:work-advice:v1',row);
  };
  const receive = plan => {
    if (!key || !enabled() || plan?.key!==key) return;
    if (plan.at==='correction') {
      const old=key, ui=context?.ui;
      clear();
      const decision=solo('new intent; discard prior plan, no replay');
      try { ui?.setStatus?.('broker-shadow','Shadow: solo · '+decision.reason); } catch {}
      pi.events?.emit('pi:work-advice:v1',{key:old,at:'correction',index:0,...decision});
      return;
    }
    if (next>=32 || plan.index!==next || plan.at!==(next===0?'plan':'branch')) return;
    const index=next++;
    let decision;
    try { decision=advise(plan.facts, integrated ? spare(pi.events) : undefined); }
    catch { decision=solo('incomplete evidence'); }
    if (key===plan.key && enabled()) publish(plan.at,index,decision);
  };
  pi.on('session_start',()=>{
    off?.(); clear(); closed=false;
    const detach=pi.events?.on('pi:work-plan:v1',receive);
    off=typeof detach==='function' ? detach : ()=>pi.events?.off?.('pi:work-plan:v1',receive);
  });
  pi.on('input',(event,ctx)=>{
    if (closed || !enabled() || !['interactive','rpc'].includes(event.source)) return;
    clear(); context=ctx;key=randomUUID();sequence++;
    // A real queued correction fences assistant output already in flight.
    revision=!!event.streamingBehavior;
    publish('boundary',0,solo('awaiting a bounded plan'));
    pi.events?.emit('pi:work-boundary:v1',{key,sequence,queued:revision});
  });
  pi.on('message_end',({message:m})=>{
    if (!key || revision || !enabled() || m?.role!=='assistant' || !['stop','toolUse'].includes(m.stopReason)) return;
    for (const block of Array.isArray(m.content)?m.content:[]) {
      if (block?.type!=='text' || typeof block.text!=='string' || !block.text.startsWith('[pi-plan:v1] ') || block.text.length>4096) continue;
      try { receive({...JSON.parse(block.text.slice(13)),key}); } catch { /* not a plan */ }
      break;
    }
  });
  // First-party queued inputs are counted once on receipt; technical re-entry
  // never creates an owner. No previous advice is resumed after cancellation.
  pi.on('agent_settled',event=>{
    if (event?.aborted) { try { context?.ui?.setStatus?.('broker-shadow',undefined); } catch {} }
    clear();
  });
  pi.on('session_shutdown',()=>{closed=true;off?.();off=undefined;clear();});
}

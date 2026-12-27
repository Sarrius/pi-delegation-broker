import {createHash} from 'node:crypto';
import {baseRouteProvider} from './model-provenance-policy.mjs';
import {effectiveQualityEvents} from './routing-history-store.mjs';
import {current, SOURCE} from './public-model-catalog.mjs';

export const MODEL_CRITERIA_VERSION = 'models.dev/catalog-v1';
const LEVELS = ['off','minimal','low','medium','high','xhigh','max'];
const ID = /^[a-zA-Z0-9._~-]+\/[a-zA-Z0-9._/:~-]{1,160}$/;
const date = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) ? v : undefined;
const price = n => Number.isFinite(n) && n > 0 && n < 1e6;
const lookup = (record,key) => record && Object.hasOwn(record,key) && record[key]?.id === key ? record[key] : undefined;

/** Account numbers are capacity identities. Never guess a snapshot from a similar name. */
export function criteriaIdentity(resourceId) {
  if (typeof resourceId !== 'string' || !ID.test(resourceId)) return undefined;
  const [provider,...parts] = resourceId.split('/');
  return `${baseRouteProvider(provider)}/${parts.join('/')}`;
}

/** Only controller-authenticated finalized observations; never parent feedback or public scores. */
export function checkedModelOutcomes(history,identity,{now=Date.now()}={}){
  if(!history || typeof history.list!=='function') return [];
  const groups=new Map();
  for(const row of effectiveQualityEvents(history)){
    const d=row.data??{};
    if(d.resourceId!==identity || row.timestamp<now-30*24*3600*1000 || !['accepted','rejected'].includes(d.outcome)) continue;
    const context=typeof d.context==='string'?d.context:'unknown';
    const effort=typeof d.effectiveThinking==='string'?d.effectiveThinking:'unknown';
    const key=JSON.stringify([context,effort]);
    const item=groups.get(key)??{context,effort,accepted:0,rejected:0,lastObservedAt:0};
    item[d.outcome]++;item.lastObservedAt=Math.max(item.lastObservedAt,row.timestamp);groups.set(key,item);
  }
  return [...groups.values()].sort((a,b)=>b.lastObservedAt-a.lastObservedAt).slice(0,16);
}

// A task vocabulary, not a table of model scores. Only higher-is-better benchmarks.
const TASKS = {
  review:['SWE-Atlas Codebase QnA','SWE-Bench Pro','SWE-Bench Verified','DeepSWE','Terminal-Bench'],
  diagnosis:['DeepSWE','SWE-Bench Verified','SWE-Bench Pro','Terminal-Bench'],
  implementation:['SWE-Bench Pro','DeepSWE','Terminal-Bench','SWE-Bench Verified','Aider Polyglot','LiveCodeBench'],
  research:['BrowseComp','DeepSearchQA','GPQA Diamond'],
  lookup:['BrowseComp','IFBench'], summary:['IFBench','MRCR'],
  general:['IFBench','MCP Atlas','Toolathlon-Verified'],
};
function dimensions(taskClass, capabilities) {
  const kind = Object.hasOwn(TASKS,taskClass) && taskClass !== 'general' ? taskClass
    : capabilities.includes('code_reasoning') ? 'implementation' : 'general';
  return [...(capabilities.includes('vision_input') ? ['MMMU Pro','CharXiv Reasoning'] : []),
    ...(capabilities.includes('large_context') ? ['MRCR','LongBench'] : []),
    ...TASKS[kind]];
}
const names = new Set(dimensions('general',['vision_input','large_context']).concat(Object.values(TASKS).flat()));
function measurement(row) {
  if (!names.has(row?.name) || !Number.isFinite(row.score) || row.score < 0 || row.score > 100
    || typeof row.source !== 'string' || row.source.length > 360 || !URL.canParse(row.source)) return [];
  const url = new URL(row.source);
  if (url.protocol !== 'https:' || url.username || url.password) return [];
  const fields = ['version','harness','metric','dataset','variant'];
  if (fields.some(k => row[k] !== undefined && (typeof row[k] !== 'string' || row[k].length > 100 || /[\x00-\x1f]/.test(row[k])))) return [];
  const effort = LEVELS.find(l => [l,`${l} effort`,`reasoning effort ${l}`].includes(row.variant?.toLowerCase()));
  return [{name:row.name, score:row.score, source:url.href, date:date(row.date), effort,
    protocol:protocolId([row.name,url.href,row.version,row.harness,row.metric,row.dataset,effort ? 'effort' : row.variant]),
    ...Object.fromEntries(fields.filter(k => row[k]).map(k => [k,row[k]]))}];
}

export function modelCriteria(resourceId,{history,now=Date.now(),modelEvidence}={}) {
  const identity = criteriaIdentity(resourceId);
  if (!identity) return undefined;
  const provider = identity.split('/')[0], id = identity.slice(provider.length+1);
  const catalog = current(modelEvidence,now) ? modelEvidence.catalog : undefined;
  const endpoint = lookup(lookup(catalog?.providers,provider)?.models,id);
  // The public v1 catalog omits Codex subscription endpoints. Match an exact lab id
  // for benchmark facts only, never API pricing, reasoning switches or availability.
  const canonical = endpoint?.canonical_model_id ?? (provider==='openai-codex' ? `openai/${id}` : undefined);
  const model = typeof canonical==='string' && ID.test(canonical) ? lookup(catalog?.models,canonical) : undefined;
  const efforts = Array.isArray(endpoint?.reasoning_options) ? endpoint.reasoning_options.find(r=>r?.type==='effort')?.values : undefined;
  const cost = endpoint?.cost;
  const benchmarks = Array.isArray(model?.benchmarks) ? model.benchmarks.slice(0,64).flatMap(measurement) : [];
  return {identity, canonical:model?.id ?? null, fetchedAt:catalog ? modelEvidence.fetchedAt : null,
    source:catalog ? SOURCE : null, release:date(model?.release_date), updated:date(endpoint?.last_updated),
    efforts:Array.isArray(efforts) ? LEVELS.filter(l=>efforts.includes(l)) : [],
    tools:typeof endpoint?.tool_call==='boolean' ? endpoint.tool_call : null,
    rates:price(cost?.input) && price(cost?.output) ? {input:cost.input,output:cost.output} : null,
    benchmarks, localCheckedOutcomes:checkedModelOutcomes(history,identity,{now}),
    unknowns:!catalog ? ['no fresh catalog'] : !model ? ['unmatched snapshot'] : benchmarks.length ? [] : ['no relevant benchmark']};
}

/** Only export closed facts to the optional advisor, not arbitrary public descriptions, URLs or variants. */
export function compactModelCriteria(resourceId,options={}) {
  const card=modelCriteria(resourceId,options);
  if (!card) return undefined;
  const wanted=dimensions(options.taskClass,options.capabilities??[]);
  const summary={identity:card.identity,canonical:card.canonical,source:card.source,fetchedAt:card.fetchedAt,
    effortSupport:card.efforts,unknowns:card.unknowns,localCheckedOutcomes:card.localCheckedOutcomes,
    externalBenchmark:null};
  const relevant=card.benchmarks.filter(row=>wanted.includes(row.name)).slice(0,5);
  if (relevant.length) summary.externalBenchmark={notSuccessProbability:true,
    rows:relevant.map(({name,score,effort,protocol})=>({name,score,effort:effort??null,protocol}))};
  while (summary.localCheckedOutcomes.length && Buffer.byteLength(JSON.stringify(summary))>1800) summary.localCheckedOutcomes.pop();
  return summary;
}

const protocolId = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0,16);

/** Order the already admitted set. Compare one common protocol, not raw points across
 * benchmarks. A missing result keeps its fallback slot. Account aliases get one vote. */
export function orderByTask(entries,{modelEvidence,now,taskClass,capabilities,thinking,auto,tier,explicitFrontier}) {
  const cards = new Map();
  const complex = ['diagnosis','implementation','research','review'].includes(taskClass)
    || !['lookup','summary'].includes(taskClass) && capabilities.includes('code_reasoning');
  // Bound automatic increases. A cold start is task policy, not a quality claim.
  const ceiling = !complex ? 'off' : tier === 'cheap' ? 'low' : 'high';
  for (const entry of entries) {
    const card = modelCriteria(entry.id,{modelEvidence,now});
    cards.set(entry.id,card);
    entry.comparison = !card?.source ? 'no_fresh_catalog' : !card.canonical ? 'unmatched_model' : 'no_comparable_benchmark';
    const positive = entry.resource.catalog?.efforts?.automatic ?? [];
    // Extended levels require a frontier subscription task and a matching
    // comparison. They are never the cold-start default.
    const extended = explicitFrontier && complex && ['native_subscription','included_subscription'].includes(entry.provenance?.billingPool);
    const levels = auto ? positive.filter(l => (extended || LEVELS.indexOf(l) <= LEVELS.indexOf(ceiling))
      && (!card?.efforts.length || card.efforts.includes(l))) : [];
    entry.levels = levels.length ? levels : [thinking];
    entry.thinking = levels.findLast(l => LEVELS.indexOf(l) <= LEVELS.indexOf(ceiling)) ?? thinking;
  }
  if (!current(modelEvidence,now)) return;
  function reorder(subset, compare, basis) {
    const ranked = entries.filter(e=>subset.has(e.id)).sort(compare);
    let index=0;
    for (let i=0;i<entries.length;i++) if (subset.has(entries[i].id)) {
      entries[i]=ranked[index++];
      entries[i].basis=basis;
    }
  }
  // Never compare a subscription to a token tariff. Prefer lower published rates
  // only when the same metered vendor is cheaper on both input and output.
  const paid=entries.filter(e=>e.provenance?.billingPool==='native_metered' && cards.get(e.id)?.rates);
  for (const group of Map.groupBy(paid,e=>e.provenance.baseProvider).values()) {
    const rates=group.map(e=>cards.get(e.id).rates);
    const minIn=Math.min(...rates.map(r=>r.input)), minOut=Math.min(...rates.map(r=>r.output));
    const best=new Set(group.filter(e=>{
      const r=cards.get(e.id).rates; return r.input===minIn && r.output===minOut;
    }).map(e=>e.id));
    const strict=rates.every(r=>(r.input===minIn && r.output===minOut) || (r.input>minIn && r.output>minOut));
    if (strict && best.size && best.size<group.length) reorder(new Set(group.map(e=>e.id)),
      (a,b)=>Number(best.has(b.id))-Number(best.has(a.id)), 'published_rates');
  }
  for (const name of dimensions(taskClass,capabilities)) {
    const groups = new Map();
    for (const entry of entries) {
      const card = cards.get(entry.id);
      for (const row of card?.benchmarks ?? []) {
        if (row.name !== name || (row.variant && !row.effort) || (row.effort && !entry.levels.includes(row.effort))
          || !['accuracy','success rate','resolve rate','resolution rate','pass@1','score','resolved','F1','percent correct'].includes(row.metric)) continue;
        // Effort is the only protocol variable allowed to change. Never pool
        // unspecified effort with an explicit level, even on the same board.
        const key = row.protocol;
        if (!groups.has(key)) groups.set(key,{row,pairs:new Set(),scores:new Map(),models:new Set()});
        const group = groups.get(key);
        const pair = JSON.stringify([entry.id,row.effort]);
        if (group.pairs.has(pair)) group.ambiguous = true;
        group.pairs.add(pair);
        group.models.add(card.canonical);
        const old = group.scores.get(entry.id);
        if (!old || row.score > old.score || (row.score === old.score && LEVELS.indexOf(row.effort) < LEVELS.indexOf(old.effort))) {
          group.scores.set(entry.id,row);
        }
      }
    }
    const common = [...groups.values()].filter(g => !g.ambiguous && (g.models.size > 1 || g.pairs.size > g.scores.size))
      .sort((a,b) => b.models.size - a.models.size || Number(!!b.row.effort) - Number(!!a.row.effort)
        || (b.row.version ?? '').localeCompare(a.row.version ?? '', 'en', {numeric:true})
        || a.row.protocol.localeCompare(b.row.protocol))[0];
    if (!common) continue;
    if (common.models.size > 1 && new Set([...common.scores.values()].map(r=>r.score)).size === 1) {
      for (const entry of entries) if (common.scores.has(entry.id)) entry.comparison = 'tied';
      continue;
    }
    for (const entry of entries) {
      const row = common.scores.get(entry.id);
      if (!row) continue;
      if (row.effort) entry.thinking = row.effort;
      entry.comparison = row.effort ? 'model_effort' : 'model_only';
      entry.protocol = row.protocol;
    }
    reorder(common.scores,(a,b) => common.scores.get(b.id).score - common.scores.get(a.id).score,name);
    break;
  }
}

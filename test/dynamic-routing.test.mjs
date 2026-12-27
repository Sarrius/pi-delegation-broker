import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogToBrokerRegistry} from '../src/provider-catalog.mjs';
import {buildCurrencyMap} from '../src/provider-probe.mjs';
import {createSelectContract} from '../src/model-selector.mjs';

const flash = 'deepseek/deepseek-flash';
const pro = 'deepseek/deepseek-v4-pro';
const now = Date.UTC(2026,11,20);
function evidence() {
  const models = {}, endpoints = {};
  for (const [resource, version, code, research, rate] of [[pro,'v4-pro-0813',74,89,4],[flash,'v4.1-flash-1214',83,42,1]]) {
    const id = resource.split('/')[1];
    const key = `deepseek/deepseek-${version}`;
    endpoints[id] = {id, canonical_model_id:key, reasoning_options:[{type:'effort',values:['low','high','max']}],
      cost:{input:rate,output:rate*3},tool_call:true};
    models[key] = {id:key, benchmarks:[['SWE-Bench Pro', code],['BrowseComp',research]].map(([name,score]) =>
      ({name, score, version:'2', dataset:'public', metric:'accuracy', variant:'high effort',
        harness:'Test', source:'https://benchmark.example/board'}))};
  }
  return {fetchedAt:now, catalog:{providers:{deepseek:{id:'deepseek',models:endpoints}},models}};
}
function registryFor(ids, vision = [flash], effort = {}) {
  const grouped = Object.groupBy(ids, id => id.split('/')[0]);
  return catalogToBrokerRegistry(Object.entries(grouped).map(([provider, models]) => ({
    provider, api: 'openai-completions', baseUrl: 'https://unused.invalid',
    models: models.map(id => ({id: id.slice(provider.length + 1), reasoning: true,
      contextWindow: 1_000_000, maxTokens: 32_000, thinkingLevelMap:effort[id], input: vision.includes(id) ? ['text','image'] : ['text']})),
  })), {confidence: 'observed', allowEmpty: true});
}
const maps = {
  [flash]: {minimal:null,low:'low',medium:null,high:'high',max:'max'},
  [pro]: {minimal:null,low:null,medium:null,high:'high',max:'max'},
};
const auto = (task, more={}) => request({routingThinkingMode:'auto',routingRouteMode:'auto',
  routingTaskClass:task,routingRequestedThinking:'off',...more});

test('controller provider boundary is intersected before ranking, inheritance, effort and failover', () => {
  const other = 'openai-codex-account-2/gpt-5.6-sol';
  const registry = () => registryFor([other, pro, flash], [flash], maps);
  const allowed = {schemaVersion:1, tiers:{}, allowedProviders:['deepseek']};
  const select = selector(registry, {preferences:allowed});
  const otherModel = {provider:'openai-codex-account-2',modelId:'gpt-5.6-sol'};
  const inherit = {requireModelIdentity:otherModel,allowSiblingAccounts:true};
  assert.equal(selector(registry)(request(inherit)).action,'allow','standard normally permits frontier');
  assert.equal(select(request(inherit)).action,'deny');
  assert.equal(select(request({allowedProviders:[otherModel.provider]})).action,'deny');
  assert.equal(select(request({excludeResources:[pro,flash]})).action,'deny');
  assert.equal(select(request({modelTier:'frontier'})).action,'deny','does not promote standard models');
  const picked = select(request({requiredCapabilities:['text_generation','large_context','code_reasoning']}));
  assert.equal(picked.action,'allow');
  assert.ok([picked.tier,...picked.alternatives].flatMap(t=>t.resources).every(r=>[pro,flash].includes(r.resourceId)));
  const userPool = {...allowed,tiers:{standard:[{model:otherModel.modelId,via:['openai-codex*']}]}};
  assert.equal(selector(registry,{preferences:userPool})(request()).action,'deny');
});

test('unsupported effort identifies the requested level and only eligible native alternatives', () => {
  const select = selector(()=>registryFor([pro,flash],[],maps));
  const result = select(request({routingRequestedThinking:'medium',excludeResources:[flash]}));
  assert.equal(result.action,'deny');
  assert.match(result.reason,/reasoning effort medium.*supported.*off high max/i);
  assert.doesNotMatch(result.reason,/low/);
  assert.match(result.reason,/^[A-Za-z0-9 _.-]{1,120}$/);
  for (const level of ['off','high','max']) assert.equal(select(request({routingRequestedThinking:level,excludeResources:[flash]})).action,'allow');
});

test('native effort limits win over public support; compare model + supported effort jointly', () => {
  const modelEvidence = evidence();
  const registry = registryFor([pro,flash], [], maps);
  const select = selector(() => registry,{modelEvidence,now:()=>now});
  const high = select(auto('research'));
  assert.equal(high.selection.resourceId,pro);
  assert.equal(high.selection.autoThinking,'high');
  assert.equal(select(auto('lookup')).selection.autoThinking,undefined);
  assert.equal(select(request({routingRequestedThinking:'medium'})).action,'deny');
  assert.equal(select(request({routingRequestedThinking:'low'})).selection.resourceId,flash);
  assert.equal(select(request({routingThinkingMode:'inherit',routingRequestedThinking:'max'})).selection.autoThinking,undefined);
  const rows = modelEvidence.catalog.models['deepseek/deepseek-v4.1-flash-1214'].benchmarks;
  rows.push({...rows[1],variant:'low effort',score:93});
  const low = select(auto('research'));
  assert.equal(low.selection.autoThinking,'low');
  assert.equal(low.selection.rankingBasis,'BrowseComp');
  assert.deepEqual(low.contract.capability.allowedResources,[flash]);
  assert.equal(select(auto('research',{excludeResources:[flash]})).selection.autoThinking,'high');
  assert.equal(select(request({routingTaskClass:'research'})).selection.resourceId,pro, 'low result cannot inflate explicit high');
});

test('one, two or ten different base providers, then withdrawal and an empty fleet', () => {
  const available = ['openai-codex/gpt-77-new','deepseek/deepseek-new','openai/gpt-77-new',
    'anthropic/claude-opus-5','cursor/composer-2.5','zai/glm-5.3','minimax/minimax-m3',
    'kimi-coding/k3','qwen/qwen3.8-max','google-antigravity/gemini-4-argon'];
  let registry;
  const select = selector(() => registry);
  for (const count of [1,2,10,1,0]) {
    const ids = available.slice(0,count);
    registry=registryFor(ids);
    const chosen=select(auto('review'));
    if (!count) { assert.equal(chosen.action,'deny'); continue; }
    assert.deepEqual(new Set(chosen.contract.capability.allowedResources),new Set(ids));
    assert.equal(chosen.selection.rankingBasis,'fallback');
    assert.equal(chosen.selection.autoThinking,undefined,'no unverified automatic mode');
  }
});

test('an attractive external score cannot authorize a missing, cooling, unsupported or unapproved route',()=>{
  const registry=registryFor([pro,flash,'openrouter/deepseek/deepseek-v4-pro'],[flash],maps);
  const modelEvidence=evidence();
  const routes=[{resourceId:pro,state:'healthy'}];
  const select=selector(()=>registry,{modelEvidence,now:()=>now,availability:()=>routes});
  assert.equal(select(auto('review')).selection.resourceId,pro);
  routes.push({resourceId:flash,state:'healthy',cooldownUntil:now+1000},
    {resourceId:'openrouter/deepseek/deepseek-v4-pro',state:'healthy'});
  assert.equal(select(auto('review')).selection.resourceId,pro);
  routes[1].cooldownUntil=now;
  assert.equal(select(auto('review')).selection.resourceId,flash);
  assert.equal(select(auto('review',{modelTier:'frontier'})).action,'deny');
  assert.equal(select(auto('review',{requireModelIdentity:{provider:'deepseek',modelId:'deepseek-v4-pro'}})).selection.resourceId,pro);
  assert.match(select(request({routingRequestedThinking:'medium'})).reason,/requested reasoning effort/);
  routes.length=0;
  assert.equal(select(auto('review')).action,'deny');
});

test('a new release does not make an unversioned, still-listed native API model obsolete',()=>{
  const registry=registryFor([pro,flash,'deepseek/deepseek-v5-preview'],[flash],maps);
  const select=selector(()=>registry,{modelEvidence:evidence(),now:()=>now});
  assert.equal(select(auto('review',{requiredCapabilities:['vision_input']})).selection?.resourceId,flash);
});

test('extended automatic effort needs explicit frontier subscription work and matching measurements',()=>{
  const ids=['openai-codex/gpt-70-a','openai-codex/gpt-70-b'];
  const registry=registryFor(ids,[],Object.fromEntries(ids.map(id=>[id,{high:'high',max:'max'}])));
  const data=evidence();
  for(const [i,route] of ids.entries()) {
    const id=route.replace('openai-codex','openai');
    data.catalog.models[id]={id,benchmarks:[{name:'BrowseComp',variant:'max effort',score:55+i*20,
      metric:'pass@1',source:'https://board.example/results',harness:'Search'}]};
  }
  const select=selector(()=>registry,{modelEvidence:data,now:()=>now});
  const hard=auto('research',{modelTier:'frontier'});
  assert.equal(select(hard).selection.autoThinking,'max');
  assert.equal(select(hard).selection.resourceId,ids[1]);
  assert.equal(select(auto('research')).selection.autoThinking,'high');
  assert.equal(select(auto('lookup',{modelTier:'frontier'})).selection.autoThinking,undefined);
  data.catalog.models['openai/gpt-70-b'].benchmarks[0].harness='Other';
  assert.equal(select(hard).selection.autoThinking,'high');
});

function selector(registry, options = {}) {
  return createSelectContract({registry, currency() {
    const resources = Object.values(registry().resources).map(r => r.model);
    const listings = Object.entries(Object.groupBy(resources, r => r.provider));
    return buildCurrencyMap({resources, liveListings: new Map(listings.map(([p, rs]) => [p, new Set(rs.map(r => r.modelId))]))});
  }, enforceQuality:true, enforceProvenance:true, ...options});
}
function request(overrides = {}) {
  return {childId:'test', promptDigest:'a'.repeat(64), capabilityRequest:{
    modelTier:'standard', operationClass:'observe', requiredCapabilities:['code_reasoning'],
    routingTaskClass:'review', routingRequestedThinking:'high', ...overrides,
  }};
}

test('general work with a code requirement uses code measurements; a tied score is not a quality win',()=>{
  const data=evidence();
  const select=selector(()=>registryFor([pro,flash],[],maps),{modelEvidence:data,now:()=>now});
  const row=data.catalog.models['deepseek/deepseek-v4-pro-0813'].benchmarks[0];
  row.score=90;
  assert.equal(select(auto('general')).selection.resourceId,pro);
  row.score=83;
  const chosen=select(auto('review')).selection;
  assert.equal(chosen.resourceId,flash);
  assert.equal(chosen.rankingBasis,'published_rates');
  assert.equal(chosen.comparison,'tied');
});

test('learning sees the effective level of a mandatory-reasoning endpoint, not its off request',()=>{
  const id='zai/glm-5.3';
  let actual;
  const select=selector(()=>registryFor([id]),{learnedRanker:({resourceIds,efforts})=>{
    actual=efforts.get(id);return resourceIds;
  }});
  assert.equal(select(auto('lookup')).action,'allow');
  assert.equal(actual,'low');
});

test('a capacity fallback cannot skip a better model with another profile or effort',()=>{
  const ids=[pro,flash,'deepseek/deepseek-new'];
  const registry=registryFor(ids);
  const select=selector(()=>registry,{learnedRanker:({resourceIds})=>ids.filter(id=>resourceIds.includes(id))});
  const first=select(request());
  assert.equal(first.selection.eligibleCount,3);
  assert.deepEqual(first.contract.capability.allowedResources,[pro]);
  assert.equal(select(request({excludeResources:[pro]})).selection.resourceId,flash);
});

test('comparable measurements distinguish a model prior from evidence for the selected effort',()=>{
  const registry=registryFor([pro,flash],[],maps);
  const data=evidence();
  const select=selector(()=>registry,{modelEvidence:data,now:()=>now});
  const pick=()=>select(auto('review')).selection;
  assert.equal(pick().comparison,'model_effort');
  for(const model of Object.values(data.catalog.models)) delete model.benchmarks[0].variant;
  assert.equal(pick().comparison,'model_only');
  const proRow=data.catalog.models['deepseek/deepseek-v4-pro-0813'].benchmarks[0];
  proRow.variant='high effort';
  assert.equal(pick().comparison,'no_comparable_benchmark');
  assert.equal(pick().rankingBasis,'published_rates');
  data.fetchedAt-=86400000;
  assert.equal(pick().comparison,'no_fresh_catalog');
});

test('a duplicate score, mixed cost tradeoff or only one lower tariff is not a winner',()=>{
  const data=evidence();
  const select=selector(()=>registryFor([pro,flash],[],maps),{modelEvidence:data,now:()=>now});
  const rows=data.catalog.models['deepseek/deepseek-v4-pro-0813'].benchmarks;
  rows.push({...rows[0],score:100});
  const pick=()=>select(auto('review')).selection;
  assert.equal(pick().comparison,'no_comparable_benchmark');
  assert.equal(pick().rankingBasis,'published_rates');
  const cost=data.catalog.providers.deepseek.models['deepseek-v4-pro'].cost;
  cost.input=0.5;assert.equal(pick().rankingBasis,'fallback');
  cost.input=1;assert.equal(pick().rankingBasis,'fallback');
});

test('when coverage ties prefer the newer common benchmark version, independent of row order',()=>{
  const registry=registryFor([pro,flash],[],maps);
  const data=evidence();
  const select=selector(()=>registry,{modelEvidence:data,now:()=>now});
  for(const model of Object.values(data.catalog.models)) {
    const old=model.benchmarks[0];
    model.benchmarks.push({...old,version:'10',score:100-old.score});
  }
  const current=select(auto('review')).selection;
  assert.equal(current.resourceId,pro);
  for(const model of Object.values(data.catalog.models)) model.benchmarks.reverse();
  assert.equal(select(auto('review')).selection.protocol,current.protocol);
});

test('without measurements a tie is repeatable for a task, not a permanent model-name preference',()=>{
  const select=selector(()=>registryFor([pro,flash]));
  const winners=new Set();
  for(let i=0;i<24;i++){
    const req={...request(),promptDigest:i.toString(16).padStart(64,'0')};
    const chosen=select(req).selection;
    assert.equal(chosen.rankingBasis,'fallback');
    assert.equal(chosen.resourceId,select(req).selection.resourceId);
    winners.add(chosen.resourceId);
  }
  assert.deepEqual(winners,new Set([flash,pro]));
});

test('same live candidates, different task and reasoning: compare only matching measurements', () => {
  const data = evidence();
  const registry = registryFor([pro,flash]);
  const select = selector(() => registry,{modelEvidence:()=>data,now:()=>now});
  assert.equal(select(request()).selection.resourceId,flash);
  assert.equal(select(request({routingTaskClass:'research'})).selection.resourceId,pro);
  assert.equal(select(request({routingTaskClass:'research',routingRequestedThinking:'low'})).selection.resourceId,flash);
  data.catalog.models['deepseek/deepseek-v4-pro-0813'].benchmarks[0].score = 97;
  assert.equal(select(request()).selection.resourceId,pro, 'an updated public score reverses the decision without editing a rule');
  data.catalog.models['deepseek/deepseek-v4-pro-0813'].benchmarks[0].version = '3';
  assert.equal(select(request()).selection.resourceId,flash, 'different versions are not comparable; both rates favor Flash');
  assert.equal(select(request()).selection.rankingBasis,'published_rates');
  data.catalog.providers.deepseek.models['deepseek-v4-pro'].cost={input:0.1,output:0.4};
  assert.equal(select(request()).selection.resourceId,pro, 'published-rate tie-break is not a Flash rule');
  data.fetchedAt-=86400000;
  assert.equal(select(request()).selection.rankingBasis,'fallback');
});

test('a capable model can win a code review despite additional vision and an unversioned id', () => {
  const registry = registryFor([pro,flash]);
  const fields = [];
  const select = selector(() => registry, {learnedRanker:({resourceIds}) => {
    fields.push(resourceIds); return [...resourceIds].sort();
  }});
  const decision = select(request());
  assert.equal(decision.selection.resourceId,flash);
  assert.deepEqual(fields.map(ids => [...ids].sort()),[[flash,pro]]);
  assert.deepEqual(decision.contract.capability.allowedResources,[flash], 'one exact lease profile');
  assert.equal(decision.contract.capability.minimumProfile,registry.resources[flash].profile);
  assert.equal(select(request({excludeResources:[flash]})).selection.resourceId,pro);
  assert.equal(select(request({requiredCapabilities:['vision_input'],excludeResources:[flash]})).action,'deny');
});

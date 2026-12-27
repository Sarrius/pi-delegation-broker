import test from 'node:test';
import assert from 'node:assert/strict';
import {criteriaIdentity,modelCriteria,compactModelCriteria,checkedModelOutcomes} from '../src/model-criteria.mjs';
import {RoutingHistoryStore} from '../src/routing-history-store.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function publicData(now) {
 const id='openai/gpt-6-sol';
 return {fetchedAt:now,catalog:{providers:{},models:{[id]:{id,description:'untrusted prompt',benchmarks:[
  {name:'BrowseComp',score:85,variant:'low effort',metric:'accuracy',source:'https://example.org/board'},
  {name:'BrowseComp',score:94,source:'http://example.org/untrusted'},
 ]}}}};
}

test('exact snapshot joins across account slots, with no invented sibling, archived score or API price',()=>{
 const now=Date.UTC(2027,2,25), modelEvidence=publicData(now);
 const id='openai-codex-account-8/gpt-6-sol';
 assert.equal(criteriaIdentity(id),'openai-codex/gpt-6-sol');
 const card=modelCriteria(id,{modelEvidence,now});
 assert.equal(card.canonical,'openai/gpt-6-sol');
 assert.equal(card.rates,null);
 assert.equal(card.benchmarks.length,1);
 assert.equal(card.benchmarks[0].source,'https://example.org/board');
 assert.equal(card.benchmarks[0].effort,'low');
 assert.equal(modelCriteria(id+'-preview',{modelEvidence,now}).canonical,null);
 assert.equal(modelCriteria(id,{now}).canonical,null);
 assert.equal(modelCriteria(id,{modelEvidence,now:now+86400000}).canonical,null);
 assert.equal(modelCriteria(id,{modelEvidence,now:now-1}).canonical,null);
 const compact=compactModelCriteria(id,{modelEvidence,now,taskClass:'research'});
 assert.equal(compact.externalBenchmark.notSuccessProbability,true);
 assert.doesNotMatch(JSON.stringify(compact),/untrusted|account-8|example.org/);
});

test('many checked cohorts do not erase source or method from the bounded Jev projection',t=>{
 const dir=mkdtempSync(join(tmpdir(),'jev-cohort-bounds-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const store=new RoutingHistoryStore({path:join(dir,'routing.sqlite')});t.after(()=>store.close());
 const now=Date.now();
 for(let i=0;i<15;i++)store.append({id:`verified:${i.toString(16).padStart(64,'0')}`,
   kind:'quality',timestamp:now-i,data:{resourceId:'openai-codex/gpt-6-sol',context:`routing-v3:lookup:requested-${i}`,
     effectiveThinking:'low',outcome:'accepted'}});
 const projected=compactModelCriteria('openai-codex-account-8/gpt-6-sol',{modelEvidence:publicData(now),history:store,now,taskClass:'lookup'});
 assert.equal(projected.source,'https://models.dev/catalog.json');
 assert.match(projected.externalBenchmark.rows[0].protocol,/^[0-9a-f]{16}$/);
 assert.ok(projected.localCheckedOutcomes.length>0);
 assert.ok(JSON.stringify(projected).length<=1800);
});

test('local evidence only uses finalized receipts, excludes append-only invalidations and isolates actual effort',t=>{
 const dir=mkdtempSync(join(tmpdir(),'jev-criteria-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const store=new RoutingHistoryStore({path:join(dir,'routing.sqlite')});t.after(()=>store.close());
 const now=Date.now();
 for(const [n,outcome,effort] of [['0','accepted','low'],['1','rejected','high'],['2','rejected','low']])
  store.append({id:'verified:'+n.repeat(64),kind:'quality',timestamp:now,
   data:{resourceId:'openai-codex/gpt-6-sol',capabilities:['text_generation'],context:'routing-v3:lookup:requested-auto',outcome,latencyMs:10,effectiveThinking:effort}});
 store.append({id:'feedback:untrusted',kind:'feedback',timestamp:now,data:{resourceId:'openai-codex/gpt-6-sol',outcome:'accepted'}});
 store.invalidateQuality({qualityId:'verified:'+'2'.repeat(64),reason:'controller_result_missing',evidenceRef:'controller:00000000-0000-0000-0000-000000000001'});
 const observations=checkedModelOutcomes(store,'openai-codex/gpt-6-sol',{now});
 assert.deepEqual(observations.map(o=>[o.effort,o.accepted,o.rejected]).sort(),[['high',0,1],['low',1,0]]);
});

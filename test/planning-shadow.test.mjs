import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { advise, attachShadow } from '../src/planning-shadow.mjs';

const facts = { work:'facts', scope:'readOnly', context:'shareable', intent:'stable', independent:true,
  disjoint:true, prior:'none', branches:1, verification:'citations', parentWork:true, resources:'ready',
  cost:{solo:901, tool:null, split:100, brief:100, coordination:100, verify:100, integrate:100, wait:100, rework:100} };
test('all bounded costs, proof, no uncertainty or pressure to split',()=>{
  assert.equal(advise(facts).mode,'one');
  assert.equal(advise({...facts,branches:3}).mode,'team');
  for (const key of Object.keys(facts)) assert.equal(advise({...facts,[key]:undefined}).mode,'solo',key);
  for (const key of Object.keys(facts.cost)) {
    for (const value of [undefined,NaN,Infinity,-1,'100',2**53])
      assert.equal(advise({...facts,cost:{...facts.cost,[key]:value}}).mode,'solo',key);
    if(!['solo','tool'].includes(key)) assert.equal(advise({...facts,cost:{...facts.cost,[key]:500}}).mode,'solo',key);
  }
  for (const delta of [{intent:'changed'},{prior:'uncertain'},{verification:'replay'},{resources:'denied'},
    {context:'private'},{scope:'edit'},{work:'generate'},{work:['facts']},{branches:1.25},{disjoint:false},{parentWork:false}])
    assert.equal(advise({...facts,...delta}).mode,'solo');
  assert.equal(advise({...facts,cost:{...facts.cost,solo:700}}).mode,'solo');
  assert.equal(advise({...facts,cost:{...facts.cost,tool:13}}).mode,'tool');
  assert.equal(advise({...facts,cost:{...facts.cost,tool:790}}).mode,'one');
  assert.equal(advise({...facts,branches:2},1).mode,'solo');
  assert.equal(advise({...facts,context:'private',cost:{...facts.cost,tool:2}}).mode,'solo');
  assert.deepEqual(advise({...facts,secret:'PRIVATE'}),advise(facts));
});
function rig(integrated=false) {
  const events = new EventEmitter(), pi=Object.assign(new EventEmitter(),{events});
  const replies=[], starts=[];let enabled=true;
  events.on('pi:work-advice:v1',r=>replies.push(r));events.on('pi:work-boundary:v1',r=>starts.push(r));
  attachShadow(pi,()=>enabled,integrated);
  pi.emit('session_start'); pi.emit('input',{source:'interactive',text:'PRIVATE'});
  const send=(at='plan',index=0,data=facts,key=starts.at(-1)?.key)=>events.emit('pi:work-plan:v1',{key,at,index,facts:data});
  return {pi,events,replies,starts,send,stop(){enabled=false;}};
}
test('boundary is owner input, not turn, custom wake, queue resumption or retry',()=>{
  const {pi,events,replies,starts,send,stop}=rig(); const original=starts[0].key;
  send();send();send('branch',1);send('branch',1);send('branch',3);
  for (const type of ['agent_end','agent_start','turn_start','session_compact','auto_retry_start']) pi.emit(type,{});
  pi.emit('message_start',{message:{role:'custom',customType:'delegation-broker-wake'}});
  pi.emit('input',{source:'extension'});pi.emit('input',{source:'other'});
  assert.equal(starts.length,1);assert.deepEqual(replies.map(x=>x.mode),['solo','one','one']);
  pi.emit('input',{source:'rpc',streamingBehavior:'followUp'});send('branch',2,facts,original);
  assert.equal(starts.length,2); assert.equal(replies.at(-1).mode,'solo');
  send('correction',0);send();assert.equal(replies.at(-1).mode,'solo');
  assert.equal(JSON.stringify([starts,replies]).includes('PRIVATE'),false);
  pi.emit('agent_settled',{aborted:true});send();stop();pi.emit('input',{source:'interactive'});
  assert.equal(starts.length,2);assert.equal(replies.length,5);
  pi.emit('session_shutdown'); assert.equal(events.listenerCount('pi:work-plan:v1'),0);
});
test('optional aggregate is a ceiling only; absent, late, stale, busy or ambiguous means no spare pool',()=>{
  for (const state of ['ready','stale','future','busy','duplicate','invalid','gone','late']) {
    const {events,replies,send}=rig(true);
    let late;
    events.on('pi:spare-pools:v1',({reply})=>{
      const snapshot={asOf:Date.now()+(state==='future'?60000:state==='stale'?-50000:0),free:state==='invalid'?1.1:1,busy:state==='busy'};
      if(state==='late') { late=()=>reply(snapshot);return; }
      if(state!=='gone') reply(snapshot); if(state==='duplicate') reply(snapshot);
    });
    send();late?.();assert.equal(replies.at(-1).mode,state==='ready'?'one':'solo',state);
    events.removeAllListeners('pi:spare-pools:v1');send('branch',1);assert.equal(replies.at(-1).mode,'solo');
  }
});
test('standalone parent annotations are suggestions only; no text retained, no replay after abort',()=>{
  const {pi,replies}=rig(); const offer=(role,stopReason,at='plan',index=0)=>pi.emit('message_end',{message:{role,stopReason,content:[{type:'text',text:'[pi-plan:v1] '+JSON.stringify({at,index,facts})}]}});
  offer('toolResult','stop');offer('assistant','error');offer('assistant','toolUse');offer('assistant','stop');
  assert.deepEqual(replies.map(x=>x.mode),['solo','one']);
  pi.emit('agent_settled',{aborted:true});offer('assistant','stop','branch',1);assert.equal(replies.length,2);
});

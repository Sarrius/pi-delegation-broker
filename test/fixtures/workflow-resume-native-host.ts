import assert from 'node:assert/strict';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qualificationResponse } from './qualification-response.mjs';
const usage={input:8,output:4,cacheRead:0,cacheWrite:0,totalTokens:12,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
function emit(stream:any,model:any,content:any[],reason='stop'){
 const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,content,usage,stopReason:reason,timestamp:Date.now()};
 stream.push({type:'start',partial:message});const part=content[0];
 if(part.type==='text'){stream.push({type:'text_start',contentIndex:0,partial:message});stream.push({type:'text_delta',contentIndex:0,delta:part.text,partial:message});stream.push({type:'text_end',contentIndex:0,content:part.text,partial:message});}
 else{stream.push({type:'toolcall_start',contentIndex:0,partial:message});stream.push({type:'toolcall_delta',contentIndex:0,delta:JSON.stringify(part.arguments),partial:message});stream.push({type:'toolcall_end',contentIndex:0,toolCall:part,partial:message});}
 stream.push({type:'done',reason,message});stream.end(message);
}
export default function fixture(pi:any){
 const live=process.env.WORKFLOW_RESUME_LIVE==='1';
 const phase=process.env.WORKFLOW_RESTART_PHASE;
 const model={id:'claude-sonnet-4-6',name:'Fixture',reasoning:false,input:['text'],contextWindow:200000,maxTokens:8192,cost:usage.cost};
 const calls={ask:0,sibling:0,dependent:0};let retained=false;
 if(!live) pi.registerProvider('anthropic',{name:'Fixture child',baseUrl:'https://fixture.invalid',api:'anthropic-messages',apiKey:'fixture-native',models:[model],streamSimple(model:any,context:any,options:any){
  const stream=createAssistantMessageEventStream();queueMicrotask(()=>{
   options?.onResponse?.({status:200,headers:{'request-id':'fixture'}});
   const q=qualificationResponse(context);if(q){emit(stream,model,q.content,q.reason);return;}
   const messages=JSON.stringify(context.messages);
   if(messages.includes('WORKFLOW_SIBLING')){calls.sibling++;emit(stream,model,[{type:'text',text:'SIBLING_OK'}]);}
   else if(messages.includes('WORKFLOW_DEPENDENT')){calls.dependent++;emit(stream,model,[{type:'text',text:'DEPENDENT_OK'}]);}
   else {calls.ask++;if(messages.includes('CLARIFICATION_7391')){
    retained=messages.includes('Which exact marker?');emit(stream,model,[{type:'text',text:retained?'RESUMED_OK':'HISTORY_LOST'}]);
   }else emit(stream,model,[{type:'toolCall',id:'ask-parent',name:'broker_report',arguments:{state:'blocked',question:'Which exact marker?',summary:'Need clarification'}}],'toolUse');}
  });return stream;
 }});
 let before:any,reportId:string,childFile:string,childBefore:string;
 if(phase==='second'){
  const saved=JSON.parse(readFileSync(process.env.WORKFLOW_RESTART_META!,'utf8'));
  ({before,reportId,childFile,childBefore}=saved);Object.assign(calls,saved.calls);
 }
 pi.registerProvider('workflow-resume-parent',{name:'Fixture parent',baseUrl:'https://parent.invalid',api:'fixture-parent-api',apiKey:'fixture-parent',models:[{...model,id:'parent'}],streamSimple(model:any,context:any){
  const stream=createAssistantMessageEventStream();setTimeout(()=>{try{
   const r=[...context.messages].reverse().find((m:any)=>m.role==='toolResult');
   const call=(name:string,args:any)=>emit(stream,model,[{type:'toolCall',id:`p-${Date.now()}`,name,arguments:args}],'toolUse');
   const state=process.env.PI_DELEGATION_BROKER_STATE_DIR!;
   if(!r){
    const node=(id:string,task:string,answer:string,extra:any={})=>({id,task,tier:live?'frontier':'standard',thinking:live?'low':'off',work:{taskClass:!live && id==='sibling'?'review':'lookup',deliverable:answer,maxAttempts:3},acceptance:[{id:'answer-equals',content:answer}],...extra});
    if(phase==='second'){call('delegate_resume',{id:reportId,message:'CLARIFICATION_7391: return RESUMED_OK.',expectedGeneration:0,wait:true});return;}
    call('delegate_workflow',{wait:true,concurrency:2,deadlineMs:120000,joins:[{id:'all',kind:'sectioning',members:['ask/source','sibling','dependent'],policy:'all_accepted'}],nodes:[node('ask/source','WORKFLOW_ASK: call broker_report with state blocked and question exactly Which exact marker? Await parent clarification; do not invent the marker.','RESUMED_OK'),node('sibling','WORKFLOW_SIBLING: return SIBLING_OK','SIBLING_OK'),node('dependent','WORKFLOW_DEPENDENT: read the supplied dependency report; if it contains RESUMED_OK return exactly DEPENDENT_OK.','DEPENDENT_OK',{dependsOn:['ask/source'],inputs:['ask/source']})]});return;
   }
   if(r.toolName==='delegate_workflow'){
    before=r.details;assert.equal(before.status,'failed',JSON.stringify(r));
    const node=before.nodes.find((n:any)=>n.id==='ask/source');assert.equal(node.result.status,'blocked',JSON.stringify(node));
    reportId=node.result.reportTaskId;childFile=node.result.sessionFile;childBefore=readFileSync(childFile,'utf8');
    call('delegate_collect',{taskId:reportId});return;
   }
   if(r.toolName==='delegate_collect'&&r.details?.status==='blocked'){
    assert.notEqual(r.isError,true);assert.match(JSON.stringify(r.content),/expectedGeneration/);
    if(phase==='first'){
     writeFileSync(process.env.WORKFLOW_RESTART_META!,JSON.stringify({before,reportId,childFile,childBefore,calls}));
     emit(stream,model,[{type:'text',text:'WORKFLOW_RESTART_FIRST_OK'}]);return;
    }
    call('delegate_resume',{id:reportId,message:'CLARIFICATION_7391: return RESUMED_OK.',expectedGeneration:0,wait:true});return;
   }
   if(r.toolName==='delegate_resume'){
    assert.notEqual(r.isError,true,JSON.stringify(r));const after=r.details.job;
    assert.equal(after.status,'completed',JSON.stringify(after));assert.equal(after.resumeCount,1);
    assert.equal(after.team.joinStates[0].status,'accepted');
    assert.equal(after.nodes[0].startedAttempts,2);assert.equal(after.team.usage.startedAttempts,4);
    assert.ok(after.team.usage.outputTokens>before.team.usage.outputTokens);assert.equal(after.deadlineAt,before.deadlineAt);
    assert.deepEqual(after.nodes[1],before.nodes[1]);
    if(!live){assert.equal(after.team.usage.outputTokens,16);assert.equal(calls.sibling,1);assert.equal(calls.dependent,1);assert.equal(calls.ask,2);assert.equal(retained,true);}
    assert.equal(readFileSync(childFile,'utf8'),childBefore);
    if(live){retained=readFileSync(r.details.report.sessionFile,'utf8').includes('Which exact marker?');assert.equal(retained,true);}
    assert.equal(r.details.report.verificationStatus,'accepted');
    call('delegate_collect',{taskId:after.nodes[1].result.reportTaskId});return;
   }
   assert.equal(r.toolName,'delegate_collect');assert.equal(r.details.status,'completed');assert.equal(r.details.text,'SIBLING_OK');
   const job=JSON.parse(readFileSync(join(state,'jobs',`${before.jobId}.json`),'utf8'));
   const summary=JSON.parse(readFileSync(join(state,'reports',`${before.jobId}.json`),'utf8'));
   assert.equal(summary.resumeCount,1);assert.equal(summary.status,'completed');
   writeFileSync(process.env.WORKFLOW_RESUME_RESULT!,JSON.stringify({calls,retained,job,summary}));
   emit(stream,model,[{type:'text',text:'WORKFLOW_RESUME_OK'}]);
  }catch(e){emit(stream,model,[{type:'text',text:`WORKFLOW_RESUME_FAILED ${e.stack}`}]);}},50);return stream;
 }});
}

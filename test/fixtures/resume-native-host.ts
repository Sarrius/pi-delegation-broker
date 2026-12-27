import assert from 'node:assert/strict';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {qualificationResponse} from './qualification-response.mjs';

const usage={input:8,output:4,cacheRead:0,cacheWrite:0,totalTokens:12,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
function emit(stream:any,model:any,content:any[],reason='stop') {
 const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,content,usage,stopReason:reason,timestamp:Date.now()};
 stream.push({type:'start',partial:message});
 if(content[0]?.type==='text') {
  stream.push({type:'text_start',contentIndex:0,partial:message});
  stream.push({type:'text_delta',contentIndex:0,delta:content[0].text,partial:message});
  stream.push({type:'text_end',contentIndex:0,content:content[0].text,partial:message});
 }
 if(content[0]?.type==='toolCall') {
  stream.push({type:'toolcall_start',contentIndex:0,partial:message});
  stream.push({type:'toolcall_delta',contentIndex:0,delta:JSON.stringify(content[0].arguments),partial:message});
  stream.push({type:'toolcall_end',contentIndex:0,toolCall:content[0],partial:message});
 }
 stream.push({type:'done',reason,message});stream.end(message);
}
export default function resumeNativeHost(pi:any) {
 const scenario=process.env.RESUME_SCENARIO??'blocked';
 let childRequests=0, retainedHistory=false, childAborts=0;
 const childSessionIds:string[]=[];
 const model={id:'claude-sonnet-4-6',name:'Resume fixture',reasoning:false,input:['text'],contextWindow:200000,maxTokens:8192,cost:usage.cost};
 pi.registerProvider('anthropic',{
  name:'Resume fixture',baseUrl:'https://resume.invalid',api:'anthropic-messages',apiKey:'fixture-native',models:[model],
  streamSimple(model:any,context:any,options:any) {
   const stream=createAssistantMessageEventStream();
   queueMicrotask(()=>{
    options?.onResponse?.({status:200,headers:{'request-id':'resume-fixture'}});
    const qualification=qualificationResponse(context);
    if(qualification){emit(stream,model,qualification.content,qualification.reason);return;}
    childRequests++;
    childSessionIds.push(options?.sessionId);
    const messages=JSON.stringify(context.messages);
    if(messages.includes('CLARIFICATION_USE_RESUMED_OK')) {
     retainedHistory=messages.includes('Which exact marker should I return?');
     if(scenario==='cancel') {
      const onAbort=()=>{childAborts++;emit(stream,model,[{type:'text',text:'CANCELLED'}]);};
      if(options?.signal?.aborted)onAbort();else options?.signal?.addEventListener('abort',onAbort,{once:true});
      return;
     }
     emit(stream,model,[{type:'text',text:retainedHistory?'RESUMED_OK':'HISTORY_LOST'}]);
    } else {
     emit(stream,model,[{type:'toolCall',id:'ask-parent',name:'broker_report',arguments:{state:scenario==='handback'?'handback':'blocked',question:'Which exact marker should I return?',reason:'Parent must select the exact marker.',summary:'Need an exact marker before finishing.'}}],'toolUse');
    }
   });return stream;
  },
 });
 let id:string, blocked:any, beforeSession:string, resumedTurn=false, cancelSent=false;
 pi.registerProvider('resume-parent',{
  name:'Resume parent',baseUrl:'https://parent.invalid',api:'resume-parent-api',apiKey:'fixture-parent',models:[{...model,id:'parent'}],
  streamSimple(model:any,context:any) {
   const stream=createAssistantMessageEventStream();
   setTimeout(()=>{
    const result=[...context.messages].reverse().find((m:any)=>m.role==='toolResult');
    const call=(name:string,args:any)=>emit(stream,model,[{type:'toolCall',id:`parent-${Date.now()}`,name,arguments:args}],'toolUse');
    try {
     if(!result) {call('delegate',{task:'Ask the parent for the exact marker with broker_report blocked; after clarification return that marker.',wait:false,tier:'standard',thinking:'off',
      acceptance:[{id:'answer-equals',content:'RESUMED_OK'}],deadlineMs:60000,
      work:{taskClass:'lookup',deliverable:'Exact parent-selected marker',maxAttempts:3}});return;}
     if(result.toolName==='delegate') {
      id=result.details?.taskId;assert.equal(typeof id,'string',JSON.stringify(result));
      call('delegate_status',{id});return;
     }
     const jobPath=join(process.env.PI_DELEGATION_BROKER_STATE_DIR!,'jobs',`${id}.json`);
     if(result.toolName==='delegate_status' || result.toolName==='delegate_cancel') {
      const job=JSON.parse(readFileSync(jobPath,'utf8'));
      if(job.status==='failed')throw new Error(JSON.stringify(job));
      if(scenario==='cancel' && resumedTurn) {
       if(childRequests===2 && !cancelSent){cancelSent=true;call('delegate_cancel',{id});return;}
       if(job.status!=='cancelled'){call('delegate_status',{id});return;}
       assert.equal(childRequests,2);assert.equal(job.startedAttempts,2);assert.equal(childAborts,1);
       assert.equal(readFileSync(blocked.sessionFile,'utf8'),beforeSession);
       assert.equal(new Set(childSessionIds).size,2);
       writeFileSync(process.env.RESUME_RESULT!,JSON.stringify({scenario,childRequests,retainedHistory,childAborts,childSessionIds,blocked,job}));
       emit(stream,model,[{type:'text',text:'RESUME_PARENT_OK'}]);return;
      }
      if(!['blocked','handback'].includes(job.status)){call('delegate_status',{id});return;}
      blocked=job;beforeSession=readFileSync(blocked.sessionFile,'utf8');
      call('delegate_collect',{taskId:id});return;
     }
     if(result.toolName==='delegate_collect') {
      assert.equal(result.details?.status,scenario==='handback'?'handback':'blocked',JSON.stringify(result));
      call('delegate_resume',{id,message:'CLARIFICATION_USE_RESUMED_OK: return RESUMED_OK.',wait:scenario!=='cancel'});return;
     }
     assert.equal(result.toolName,'delegate_resume');
     if(scenario==='cancel'){resumedTurn=true;call('delegate_status',{id});return;}
     const job=JSON.parse(readFileSync(jobPath,'utf8'));
     assert.equal(job.status,'completed',JSON.stringify(result));
     assert.equal(result.details?.report?.verificationStatus,'accepted',JSON.stringify(result));
     assert.equal(job.startedAttempts,2);assert.equal(job.deadlineAt,blocked.deadlineAt);
     assert.deepEqual(job.acceptance,blocked.acceptance);
     assert.notEqual(job.sessionFile,blocked.sessionFile,'resume must fork rather than append to old child');
     assert.equal(readFileSync(blocked.sessionFile,'utf8'),beforeSession,'original child transcript is immutable');
     assert.equal(retainedHistory,true);assert.equal(childRequests,2);
     assert.equal(new Set(childSessionIds).size,2,'each resume acquires a new provider session/lease identity');
     const archive=JSON.parse(readFileSync(join(process.env.PI_DELEGATION_BROKER_STATE_DIR!,'reports','history',id,'0',`${id}.json`),'utf8'));
     assert.equal(archive.status,scenario==='handback'?'handback':'blocked');
     writeFileSync(process.env.RESUME_RESULT!,JSON.stringify({scenario,childRequests,retainedHistory,childSessionIds,blocked,job,report:result.details.report}));
     emit(stream,model,[{type:'text',text:'RESUME_PARENT_OK'}]);
    } catch(error) {
     emit(stream,model,[{type:'text',text:`RESUME_FAILED ${error.stack}`}]);
    }
   },50);return stream;
  },
 });
}

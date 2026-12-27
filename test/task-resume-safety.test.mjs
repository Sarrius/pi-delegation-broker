import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as jobs from '../src/delegation-job-store.mjs';
import {writeReport, readReport, markReportRead} from '../src/report-store.mjs';

function fixture(t, extra={}) {
 const root=mkdtempSync(join(tmpdir(),'resume-safe-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const j=join(root,'jobs'),r=join(root,'reports');
 jobs.writeJob(j,{schemaVersion:1,jobId:'ticket',kind:'task',status:'blocked',task:'Return OK',cwd:root,
  ownerSessionId:'owner',submittedAt:1000,updatedAt:1500,startedAt:1100,completedAt:1500,admittedAt:1100,
  startedAttempts:1,sessionFile:join(root,'child.jsonl'),deadlineAt:5000,
  inputBudgetPolicy:'metered_default_v1',outputBudgetPolicy:'metered_default_v2',
  contract:{work:{taskClass:'lookup',deliverable:'OK',benefit:'independent',parentWork:'wait',maxAttempts:3},thinking:'auto',route:'auto'},
  acceptance:[{id:'answer-equals',content:'OK'}],...extra});
 writeReport(r,{taskId:'ticket',status:'blocked',task:'Return OK',question:'Which marker?',startedAt:1100,completedAt:1500});
 markReportRead(r,'ticket',1600);
 return {j,r,root};
}

test('resume rejects foreign owner, expiry, exhausted attempts and unsafe capped replay without modifying evidence',t=>{
 for(const [extra,owner,now,pattern] of [[{},'foreign',2000,/owner/],[{},'owner',5000,/deadline/],
  [{startedAttempts:3},'owner',2000,/attempt/],[{maxOutputTokens:100},'owner',2000,/budget/]]) {
  const {j,r}=fixture(t,extra);const before=readFileSync(join(j,'ticket.json'),'utf8');const report=readFileSync(join(r,'ticket.json'),'utf8');
  assert.throws(()=>jobs.resumeTaskJob(j,'ticket',{message:'Use OK',ownerSessionId:owner,now,reportsRoot:r}),pattern);
  assert.equal(readFileSync(join(j,'ticket.json'),'utf8'),before);
  assert.equal(readFileSync(join(r,'ticket.json'),'utf8'),report);
 }
});

test('resume keeps original acceptance, deadline and total attempts and archives prior report before dispatch',t=>{
 const {j,r}=fixture(t);const original=jobs.readJob(j,'ticket');
 const next=jobs.resumeTaskJob(j,'ticket',{message:'Use OK',ownerSessionId:'owner',now:2000,reportsRoot:r});
 assert.equal(next.startedAttempts,1);assert.equal(next.deadlineAt,original.deadlineAt);
 assert.deepEqual(next.acceptance,original.acceptance);assert.deepEqual(next.contract,original.contract);
 assert.equal(next.admittedAt,undefined);assert.equal(next.resumePending,false);assert.equal(readReport(r,'ticket'),undefined);
 assert.equal(JSON.parse(readFileSync(join(r,'history','ticket','0','ticket.json'),'utf8')).status,'blocked');
 jobs.markTaskAdmitted(j,'ticket',2100,{maxAttempts:3});assert.equal(jobs.readJob(j,'ticket').startedAttempts,2);
});

test('durable resume intent survives interruption before report rotation and can finalize idempotently',t=>{
 const {j,r}=fixture(t);
 const next=jobs.resumeTaskJob(j,'ticket',{message:'Use OK',ownerSessionId:'owner',now:2000});
 assert.equal(next.resumePending,true);assert.equal(readReport(r,'ticket').status,'blocked');
 const finished=jobs.finishTaskResume(j,r,'ticket',2001);
 assert.equal(finished.resumePending,false);assert.equal(readReport(r,'ticket'),undefined);
 assert.equal(jobs.finishTaskResume(j,r,'ticket',2002).resumePending,false);
});

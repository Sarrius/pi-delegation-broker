import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {writeReport,readReport,resetReportForResume,claimReportWake,markReportWoken} from '../src/report-store.mjs';
import {ParentWakeCoordinator} from '../src/parent-wake.mjs';
test('a delayed old wake cannot acknowledge the resumed report generation',async t=>{
 const root=mkdtempSync('/tmp/wgen-');t.after(()=>rmSync(root,{recursive:true,force:true}));const sent=[];
 const wake=new ParentWakeCoordinator({sendMessage:m=>sent.push(m),claimWake:id=>claimReportWake(root,id),markWoken:(id,g)=>markReportWoken(root,id,Date.now(),g),loadReport:id=>readReport(root,id)});t.after(()=>wake.close());
 const report={taskId:'ticket',task:'Find marker',status:'blocked',question:'Which?',startedAt:1,completedAt:2};
 wake.enqueue(writeReport(root,report));await wake.flush();
 resetReportForResume(root,'ticket',{resumeCount:1});wake.resetTask('ticket');
 wake.enqueue(writeReport(root,{...report,resumeCount:1,status:'completed',startedAt:3,completedAt:4}));await wake.flush();
 assert.equal(await wake.acknowledge(sent[0].details.reports),false);assert.equal(readReport(root,'ticket').wakeAt,null);
 assert.equal(await wake.acknowledge(sent[1].details.reports),true);assert.ok(readReport(root,'ticket').wakeAt>=4);
 assert.throws(()=>writeReport(root,report),/generation/);
});

import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
const [root,role,mode]=process.argv.slice(2);
function pause(){fs.writeFileSync(join(root,'held'),'1');const end=Date.now()+10000;while(!fs.existsSync(join(root,'go'))){if(Date.now()>end)throw new Error('barrier timeout');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}}
if(role==='old'){
 if(mode==='rename'){const original=fs.renameSync;fs.renameSync=(from,to)=>{if(to===join(root,'ticket.json'))pause();return original(from,to)};}
 else {const original=fs.openSync;fs.openSync=(path,...args)=>{if(path===join(root,'ticket.json.wake.sent'))pause();return original(path,...args)};}
 syncBuiltinESMExports();
}
const {writeReport,resetReportForResume,markReportWoken}=await import('../../src/report-store.mjs');
if(role==='old'){
 if(mode==='rename')writeReport(root,{taskId:'ticket',task:'Old',status:'completed',text:'old',startedAt:1,completedAt:3});
 else markReportWoken(root,'ticket',4,0);
}else{
 fs.writeFileSync(join(root,'rotating'),'1');resetReportForResume(root,'ticket',{resumeCount:1});
 writeReport(root,{taskId:'ticket',resumeCount:1,task:'New',status:'completed',text:'new',startedAt:5,completedAt:6});
 fs.writeFileSync(join(root,'rotated'),'1');
}

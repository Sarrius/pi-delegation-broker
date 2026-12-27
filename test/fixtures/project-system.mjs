import assert from 'node:assert/strict';
import {getCurrentSystemPrompt} from '@earendil-works/pi-ai';

// Observe a normal request, not the optional return from a single listener.
// The native AgentSession test covers Pi event dispatch, force and the serializer.
export function projectSystem(hooks,ctx,prompt){
 const base='BASE';
 const event={type:'before_agent_start',messageType:'user',prompt,systemPrompt:base,systemPromptOptions:{sections:{}}};
 const started=hooks.get('before_agent_start')(event,ctx);
 assert.notEqual(typeof started?.then,'function','ordinary Enter is synchronous');
 assert.equal(started?.message,undefined,'do not manufacture a user message');
 const messages=[{role:'system',content:base,sections:event.systemPromptOptions.sections,timestamp:0},{role:'user',content:prompt,timestamp:1}];
 const projected=hooks.get('context_with_system')?.({type:'context_with_system',messages},ctx);
 assert.notEqual(typeof projected?.then,'function','cached projection does not wait for qualification');
 const transcript=projected?.messages??messages;
 assert.equal(transcript.length,2);assert.deepEqual(transcript[1],{role:'user',content:prompt,timestamp:1});
 const systemPrompt=started?.systemPrompt??getCurrentSystemPrompt(transcript);
 assert.match(systemPrompt,/BASE/);
 assert.equal(systemPrompt.split('Delegation ready roster').length,2,'one current roster per ordinary request');
 return {systemPrompt};
}

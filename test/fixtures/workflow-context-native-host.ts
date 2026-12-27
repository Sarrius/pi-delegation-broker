import assert from 'node:assert/strict';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qualificationResponse } from './qualification-response.mjs';

const usage = { input: 8, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 12,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function emit(stream: any, model: any, content: any[], reason = 'stop') {
  const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
    content, usage, stopReason: reason, timestamp: Date.now() };
  stream.push({ type: 'start', partial: message });
  const part = content[0];
  if (part.type === 'text') {
    stream.push({ type: 'text_start', contentIndex: 0, partial: message });
    stream.push({ type: 'text_delta', contentIndex: 0, delta: part.text, partial: message });
    stream.push({ type: 'text_end', contentIndex: 0, content: part.text, partial: message });
  } else {
    stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
    stream.push({ type: 'toolcall_delta', contentIndex: 0, delta: JSON.stringify(part.arguments), partial: message });
    stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: part, partial: message });
  }
  stream.push({ type: 'done', reason, message }); stream.end(message);
}
export default function workflowContextHost(pi: any) {
  const scenario = process.env.WORKFLOW_QA_SCENARIO;
  const live = process.env.WORKFLOW_QA_LIVE === '1';
  const fixturePath = process.env.WORKFLOW_QA_INPUT!;
  let childRequests = 0;
  const observed: any[] = [];
  const model = { id: 'claude-sonnet-4-6', name: 'Workflow fixture', reasoning: false,
    input: ['text'], contextWindow: 200000, maxTokens: 8192, cost: usage.cost };
  if (!live) pi.registerProvider('anthropic', {
    name: 'Offline workflow child', baseUrl: 'https://workflow.invalid', api: 'anthropic-messages',
    apiKey: 'fixture-native', models: [model],
    streamSimple(selected: any, context: any, options: any) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        options?.onResponse?.({ status: 200, headers: { 'request-id': 'workflow-fixture' } });
        const qualification = qualificationResponse(context);
        if (qualification) { emit(stream, selected, qualification.content, qualification.reason); return; }
        childRequests++;
        const messages = JSON.stringify(context.messages);
        const result = [...context.messages].reverse().find((m: any) => m.role === 'toolResult' && m.toolName === 'read');
        if (scenario === 'blocked' || scenario === 'handback') {
          emit(stream, selected, [{ type: 'toolCall', id: 'ask-parent', name: 'broker_report', arguments: {
            state: scenario, question: 'Where is the exact source file?', reason: 'Needs parent-only source selection.',
            summary: 'No source has been evaluated.' } }], 'toolUse');
        } else if (scenario === 'budget') {
          emit(stream, selected, [{ type: 'text', text: 'BUDGET_OK' }]);
        } else if (result) {
          const ok = JSON.stringify(result.content).includes('SOURCE_VALUE_7391');
          observed.push({ readSucceeded: ok, dependencyPresent: messages.includes('Dependency first') });
          emit(stream, selected, [{ type: 'text', text: ok ? 'CONTEXT_OK' : 'READ_FAILED' }]);
        } else if (messages.includes(fixturePath)) {
          emit(stream, selected, [{ type: 'toolCall', id: 'read-pointer', name: 'read', arguments: { path: fixturePath } }], 'toolUse');
        } else {
          emit(stream, selected, [{ type: 'toolCall', id: 'missing-pointer', name: 'broker_report', arguments: {
            state: 'blocked', question: 'Where is the exact source file?', summary: 'contextFiles did not arrive.' } }], 'toolUse');
        }
      }); return stream;
    },
  });
  let workflowId: string;
  const dynamic = scenario === 'dynamic';
  pi.registerProvider('workflow-parent', {
    name: 'Offline workflow parent', baseUrl: 'https://parent.invalid', api: 'workflow-parent-api',
    apiKey: 'fixture-parent', models: [{ ...model, id: 'parent' }],
    streamSimple(selected: any, context: any) {
      const stream = createAssistantMessageEventStream();
      setTimeout(() => {
        try {
          const result = [...context.messages].reverse().find((m: any) => m.role === 'toolResult');
          const call = (name: string, args: any) => emit(stream, selected, [{ type: 'toolCall', id: `parent-${Date.now()}`, name, arguments: args }], 'toolUse');
          const node = (id: string, extra: any = {}) => ({ id,
            task: `Stage ${id}: read the exact source in contextFiles using read. Return only the source's contents, without whitespace or commentary. Do not guess the path; the controller supplies it.`,
            tier: live ? 'frontier' : 'standard', thinking: live ? 'low' : 'off',
            acceptance: ['context', 'dynamic'].includes(scenario!) ? [{ id: 'answer-equals', content: live ? 'SOURCE_VALUE_7391' : 'CONTEXT_OK' }] : undefined,
            work: { taskClass: 'lookup', deliverable: `Source marker ${id}`, maxAttempts: 1, contextFiles: [fixturePath] }, ...extra });
          if (!result) {
            const nodes = scenario === 'context' ? [node('first'), node('independent'), node('dependent', { dependsOn: ['first'], inputs: ['first'] })]
              : [node('first')];
            emit(stream, selected, [{ type: 'toolCall', id: 'launch-workflow', name: 'delegate_workflow', arguments: {
              nodes, concurrency: 2, wait: !dynamic, deadlineMs: live ? 120000 : 30000,
              ...(dynamic ? { dynamic: true } : {}),
              ...(scenario === 'budget' ? { budgets: { maxOutputTokens: 100 } } : {}),
            } }], 'toolUse'); return;
          }
          if (dynamic) {
            if (result.toolName === 'delegate_workflow') {
              workflowId = result.details?.workflowId; assert.equal(typeof workflowId, 'string', JSON.stringify(result));
              call('delegate_workflow_append', { workflowId, nodes: [node('appended', { dependsOn: ['first'], inputs: ['first'] })] }); return;
            }
            if (result.toolName === 'delegate_workflow_append') {
              assert.notEqual(result.isError, true, JSON.stringify(result)); call('delegate_workflow_close', { workflowId }); return;
            }
            if (result.toolName === 'delegate_workflow_close') { call('delegate_status', { id: workflowId }); return; }
          }
          const job = dynamic ? JSON.parse(readFileSync(join(process.env.PI_DELEGATION_BROKER_STATE_DIR!, 'jobs', `${workflowId}.json`), 'utf8')) : result.details;
          assert.ok(job?.nodes, JSON.stringify(result));
          if (dynamic && !['completed', 'failed', 'cancelled', 'expired'].includes(job.status)) { call('delegate_status', { id: workflowId }); return; }
          const reports = job.nodes.filter((node: any) => node.result?.reportTaskId).map((node: any) => JSON.parse(readFileSync(join(process.env.PI_DELEGATION_BROKER_STATE_DIR!, 'reports', `${node.result.reportTaskId}.json`), 'utf8')));
          writeFileSync(process.env.WORKFLOW_QA_RESULT!, JSON.stringify({ scenario, childRequests, observed, job, reports, content: result.content }));
          if (scenario === 'blocked' || scenario === 'handback') {
            assert.match(JSON.stringify(result.content), scenario === 'blocked' ? /Where is the exact source file/ : /Needs parent-only source selection/);
            assert.doesNotMatch(JSON.stringify(result.content), /no terminal reason recorded/);
          } else {
            assert.equal(job.status, 'completed', JSON.stringify(result));
            if (['context', 'dynamic'].includes(scenario!)) {
              assert.ok(reports.every((r: any) => r.verificationStatus === 'accepted'));
              if (!live) {
                assert.equal(observed.length, dynamic ? 2 : 3); assert.ok(observed.every(r => r.readSucceeded));
                assert.ok(observed.some(r => r.dependencyPresent));
              }
            }
          }
          assert.equal(job.team.usage.outputTokens, reports.reduce((sum: number, report: any) => sum + report.usage.output, 0));
          assert.ok(job.team.usage.outputTokens > 0);
          emit(stream, selected, [{ type: 'text', text: 'WORKFLOW_QA_OK' }]);
        } catch (error) { emit(stream, selected, [{ type: 'text', text: `WORKFLOW_QA_FAILED ${error.stack}` }]); }
      }, 50); return stream;
    },
  });
}

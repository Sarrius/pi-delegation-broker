import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

for (const scenario of ['context', 'dynamic', 'budget', 'blocked', 'handback']) {
  test(`fresh Pi workflow ${scenario}: task context, reasons and usage reach the public boundary`, { timeout: 45000 }, async t => {
    const home = mkdtempSync('/tmp/piwqa-');
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const agent = join(home, '.pi/agent'), result = join(home, 'result.json'), input = join(home, 'source.txt');
    mkdirSync(agent, { recursive: true, mode: 0o700 }); writeFileSync(input, 'SOURCE_VALUE_7391\n');
    writeFileSync(join(agent, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'fixture-native' } }));
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({ packages: [], quietStartup: true, defaultProjectTrust: 'always', defaultProvider: 'workflow-parent', defaultModel: 'parent', retry: { enabled: false } }));
    const pi = process.env.PI_BIN ?? new URL('../node_modules/.bin/pi', import.meta.url).pathname;
    const child = spawn(pi, ['--offline', '--no-context-files', '--no-skills', '--no-extensions', '--no-session',
      '-e', new URL('./fixtures/workflow-context-native-host.ts', import.meta.url).pathname,
      '-e', new URL('../extensions/pi-delegation-broker.ts', import.meta.url).pathname,
      '-p', '--mode', 'json', 'Run offline workflow acceptance'], {
      stdio: ['ignore', 'pipe', 'pipe'], cwd: home, detached: true,
      env: { PATH: dirname(pi) + delimiter + process.env.PATH, HOME: home, TMPDIR: home, LANG: 'en_US.UTF-8',
        PI_OFFLINE: '1', PI_NO_LOCAL_LLM: '1', PI_CODING_AGENT_DIR: agent, PI_DELEGATION_BROKER_STATE_DIR: join(home, 'state'),
        WORKFLOW_QA_RESULT: result, WORKFLOW_QA_INPUT: input, WORKFLOW_QA_SCENARIO: scenario },
    });
    t.after(() => { if (child.exitCode === null) try { process.kill(-child.pid, 'SIGTERM'); } catch {} });
    let output = ''; child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { output += d; });
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0, output); assert.match(output, /"text":"WORKFLOW_QA_OK"/, output);
    const evidence = JSON.parse(readFileSync(result, 'utf8'));
    assert.equal(evidence.scenario, scenario); assert.ok(evidence.childRequests > 0);
    assert.doesNotMatch(output, /"type":"extension_error"/);
  });
}

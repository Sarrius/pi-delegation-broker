import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {publicCatalog} from '../src/public-model-catalog.mjs';
import {modelCriteria} from '../src/model-criteria.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'public-models-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const path = join(root,'catalog.json');
  const catalog = {providers:{p:{id:'p',models:{m:{id:'m',canonical_model_id:'p/m-2'}}}},models:{'p/m-2':{id:'p/m-2'}}};
  let time = Date.UTC(2026,11,20);
  const calls=[];
  const create = (response=()=>new Response(JSON.stringify(catalog))) => publicCatalog({path,now:()=>time,
    fetchImpl:(...args)=>{calls.push(args);return response(...args);}});
  return {root,path,catalog,calls,create,tick:hours=>{time+=hours*3600_000;},now:()=>time};
}

test('one anonymous fixed download; disk hit on restart; failed refresh cannot extend a prior', async t=>{
  const {path,root,create,calls,tick,now}=fixture(t);
  const client=create();
  await Promise.all([client.refresh(),client.refresh(),client.refresh()]);
  assert.equal(calls.length,1);
  const [[url,{signal,...options}]]=calls;
  assert.equal(url,'https://models.dev/catalog.json');
  assert.deepEqual(options,{redirect:'error',credentials:'omit'});
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(readdirSync(root),['catalog.json']);
  assert.equal(statSync(path).mode & 0o777,0o600);
  assert.deepEqual(JSON.parse(readFileSync(path)),client.read());
  const cached=create(()=>{throw Error('offline');});
  await cached.refresh();
  assert.equal(calls.length,1);
  assert.equal(modelCriteria('p/m',{modelEvidence:cached.read(),now:now()}).canonical,'p/m-2');
  tick(6);
  await cached.refresh();
  assert.equal(calls.length,2);
  assert.deepEqual(cached.read(),client.read());
  await cached.refresh();assert.equal(calls.length,2,'back off on error');
  tick(18);
  await cached.refresh();assert.equal(cached.read(),undefined);
  assert.equal(client.read(),undefined);
});

test('an unchanged model name can acquire a different canonical snapshot after refresh',async t=>{
  const {create,catalog,calls,tick,now}=fixture(t);
  const client=create();
  const identity=()=>modelCriteria('p/m',{modelEvidence:client.read(),now:now()}).canonical;
  await client.refresh();assert.equal(identity(),'p/m-2');
  catalog.providers.p.models.m.canonical_model_id='p/m-3';
  catalog.models={'p/m-3':{id:'p/m-3'}};
  tick(5);await client.refresh();assert.equal(identity(),'p/m-2');
  tick(1);await client.refresh();assert.equal(identity(),'p/m-3');assert.equal(calls.length,2);
  client.close();
});

test('reject corrupted, malformed, over-limit, failed and invalid-shape responses without replacing a good snapshot',async t=>{
  const {create,path,tick}=fixture(t);
  const good=create();await good.refresh();tick(7);
  const original=readFileSync(path,'utf8');
  for (const response of [
    ()=>new Response('no',{status:500}),()=>new Response('{'),
    ()=>new Response('{"models":{},"providers":{}}'),()=>new Response('{"models":{"m":null},"providers":{"p":{}}}'),
    ()=>new Response('{"models":{"a":{}},"providers":{"a":{}}},"fetchedAt":1'),
    ()=>new Response('{}',{headers:{'content-length':'20000000'}}),
    ()=>new Response(new Uint8Array(16*1024*1024+1)),
  ]) {
    const client=create(response);await client.refresh();
    assert.deepEqual(client.read(),good.read());
    assert.equal(readFileSync(path,'utf8'),original);
  }
  writeFileSync(path,'damaged');
  const broken=create(()=>new Response('offline',{status:503}));
  await broken.refresh();assert.equal(broken.read(),undefined);
});

test('closing cancels an in-flight request and fences late downloads',async t=>{
  const {create,calls,root,catalog}=fixture(t);
  const started=Promise.withResolvers(),response=Promise.withResolvers();
  const client=create(()=>{started.resolve();return response.promise;});
  const pending=client.refresh();await started.promise;
  client.close();assert.equal(calls[0][1].signal.aborted,true);
  response.resolve(new Response(JSON.stringify(catalog)));await pending;
  await client.refresh();assert.equal(calls.length,1);
  assert.equal(client.read(),undefined);assert.deepEqual(readdirSync(root),[]);
});

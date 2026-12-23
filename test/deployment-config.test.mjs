import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadDeploymentConfig, parseDeploymentConfig } from '../src/deployment-config.mjs';

const account = { uf:'demo',kind:'worklog', credentialRef:'cred:00000000-0000-4000-8000-000000000000', enabled:true,projects:['TEST'] };
const sample = { version:1,instance:'https://jira-test.invalid',projects:['TEST'],accounts:[account] };
const bad = /INVALID_JIRA_DEPLOYMENT_CONFIG/;
test('deployment config is frozen and its digest changes on account changes',()=>{
  const p = parseDeploymentConfig(JSON.stringify(sample));
  assert.ok(Object.isFrozen(p.accounts[0].projects));
  assert.notEqual(p.digest,parseDeploymentConfig(JSON.stringify({...sample,accounts:[{...account,enabled:false}]})).digest);
});
test('no secret, approval bypass, out-of-scope account or duplicate UF',()=>{
  for (const changes of [{allowWrite:true},{instance:'https://jira-test.invalid/jira/../path'},
    {accounts:[{...account,token:'synthetic-sentinel'}]},{accounts:[{...account,projects:['OUT']}]},
    {accounts:[account,{...account,uf:'DEMO'}]}]) assert.throws(()=>parseDeploymentConfig(JSON.stringify({...sample,...changes})),bad);
});
test('reads only explicit file and rejects missing files, excess size and invalid encoding',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'jira-deploy-test-'));t.after(()=>rm(dir,{force:true,recursive:true}));
  const path=join(dir,'jira.json'); await assert.rejects(loadDeploymentConfig(path),bad);
  await writeFile(path,JSON.stringify(sample));assert.equal((await loadDeploymentConfig(path)).instance,sample.instance);
  for (const bytes of [Buffer.alloc(32769,32),Buffer.from([0xff])]) {await writeFile(path,bytes);await assert.rejects(loadDeploymentConfig(path),bad);}
});

test('accounts are one uniform model: legacy kind is ignored and no kind or reader limit is stored', () => {
  const legacyRead = parseDeploymentConfig(JSON.stringify({ ...sample, accounts: [{ ...account, kind: 'read' }] }));
  assert.deepEqual(legacyRead.accounts[0], { uf: 'demo', credentialRef: account.credentialRef, enabled: true, projects: ['TEST'] });
  assert.equal(parseDeploymentConfig(JSON.stringify(sample)).digest, legacyRead.digest, 'kind does not change the canonical digest');
  const many = parseDeploymentConfig(JSON.stringify({ ...sample, accounts: [
    { ...account, kind: 'read' }, { ...account, uf: 'second', kind: 'read', credentialRef: 'cred:00000000-0000-4000-8000-000000000002' }] }));
  assert.deepEqual(many.accounts.map(a => a.uf), ['demo', 'second']);
  assert.throws(() => parseDeploymentConfig(JSON.stringify({ ...sample, accounts: [{ ...account, kind: 'admin' }] })), bad);
  assert.throws(() => parseDeploymentConfig(JSON.stringify({ ...sample, accounts: [{ ...account, extra: 1 }] })), bad);
});

test('deployment config preserves the exact HTTPS base path', () => {
  const instance = sample.instance + '/Apps/Jira';
  const parsed = parseDeploymentConfig(JSON.stringify({ ...sample, instance }));
  assert.equal(parsed.instance, instance);
  assert.notEqual(parsed.digest, parseDeploymentConfig(JSON.stringify(sample)).digest);
  for (const suffix of ['/', '/%6a ira', '/jira//nested', '/jira?x=1', '/jira#part', '/jira/', '/jira/.', '/%2e%2e/jira', '/jira\n']) {
    assert.throws(() => parseDeploymentConfig(JSON.stringify({ ...sample, instance: sample.instance + suffix })), bad);
  }
});

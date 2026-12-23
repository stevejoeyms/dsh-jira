import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadDeploymentAccounts } from '../src/deployment-accounts.mjs';
const origin='https://jira-fixture.invalid';
const account={uf:'demo',kind:'worklog',credentialRef:'cred:00000000-0000-4000-8000-000000000001',enabled:true,projects:['TEST']};
async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'jira-deploy-accounts-'));t.after(()=>rm(dir,{force:true,recursive:true}));
  const path=join(dir,'config.json');let lookups=0,probes=0;
  await writeFile(path,JSON.stringify({version:1,instance:origin,projects:['TEST'],accounts:[account,{...account,uf:'retired',enabled:false,credentialRef:account.credentialRef.slice(0,-1)+'2'}]}));
  const opts={path,approvedInstance:origin,approvedProjects:['TEST'],credentialStore:{has:async()=>{lookups++;return true;}},
    approveStore:()=>({isolated:true,envFallback:false,immutableReferences:true}),
    checks:{identity:async()=>{probes++;return 'demo';},readOnly:async()=>false,projectAccess:async()=>true}};
  return {opts,counts:()=>[lookups,probes]};
}
test('startup imports only active references and requires fresh verification on restart',async t=>{
  const {opts,counts}=await fixture(t); const {service,disabled}=await loadDeploymentAccounts(opts);
  assert.deepEqual(disabled,['retired']);assert.deepEqual(counts(),[1,0]);
  const init=service.snapshot();assert.equal(init.accounts[0].identityVerified,false);assert.doesNotMatch(JSON.stringify(init),/cred:/);
  const a=await service.validateIdentity({expectedRevision:init.revision,uf:'demo'});
  const b=await service.validateProject({expectedRevision:a.revision,uf:'demo',project:'TEST'});
  assert.equal(b.accounts[0].verifiedProjects[0],'TEST');
  assert.equal((await loadDeploymentAccounts(opts)).service.snapshot().accounts[0].identityVerified,false);
});
test('file cannot authorize another instance, widen scope or approve a store',async t=>{
  const {opts,counts}=await fixture(t);
  await assert.rejects(loadDeploymentAccounts({...opts,approvedInstance:'https://other.invalid'}),/INSTANCE_NOT_APPROVED/);
  await assert.rejects(loadDeploymentAccounts({...opts,approvedProjects:['OTHER']}),/INVALID_PROJECT_SCOPE/);
  await assert.rejects(loadDeploymentAccounts({...opts,approveStore:()=>false}),/STORE_NOT_APPROVED/);
  assert.deepEqual(counts(),[0,0]);
});

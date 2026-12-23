import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDeploymentSettings } from '../src/deployment-settings.mjs';
import { createSettingsBridge } from '../src/settings-bridge.mjs';
const instance='https://jira-test.invalid';
const original={version:1,instance,projects:['TEST'],accounts:[]};
const account={uf:'demo',kind:'read',credentialRef:'cred:00000000-0000-4000-8000-000000000001',enabled:true,projects:['TEST']};
async function setup(t) {
  const dir=await mkdtemp(join(tmpdir(),'jira-settings-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'jira.json');await writeFile(path,JSON.stringify(original));
  return {dir,settings:createDeploymentSettings({path,approvedInstance:instance,approvedProjects:['TEST','ALSO']})};
}
test('serialized saves reject stale drafts and only display nonsecret metadata',async t=>{
  const {dir,settings}=await setup(t);const {digest}=await settings.snapshot();
  const changed=JSON.stringify({...original,accounts:[account]});
  const [first,second]=await Promise.allSettled([settings.save(digest,changed),settings.save(digest,JSON.stringify({...original,projects:['ALSO']}))]);
  assert.equal(first.status,'fulfilled');assert.equal(second.status,'rejected');assert.match(second.reason.message,/STALE_SETTINGS/);
  const snapshot=await settings.snapshot();assert.deepEqual(snapshot,first.value);assert.doesNotMatch(JSON.stringify(snapshot),/cred:/);
  assert.deepEqual(await readdir(dir),['jira.json']);
});
test('invalid configuration never replaces the previous file',async t=>{
  const {settings}=await setup(t);const before=await settings.snapshot();
  for (const [input, error] of [[{...original,projects:['OUT']},/SETTINGS_SCOPE_DENIED/],
    [{...original,allowWrite:true},/INVALID_JIRA_DEPLOYMENT_CONFIG/]]) {
    await assert.rejects(settings.save(before.digest,JSON.stringify(input)),error);
    assert.deepEqual(await settings.snapshot(),before);
  }
});

test('administrator replacement may change instance and scope but needs the current digest',async t=>{
  const {dir,settings}=await setup(t);const {digest}=await settings.snapshot();
  const moved=JSON.stringify({...original,instance:'https://jira-other.invalid',projects:['NEW'],accounts:[{...account,projects:['NEW']}]});
  const view=await settings.replace(digest,moved);
  assert.equal(view.instance,'https://jira-other.invalid');assert.deepEqual(view.projects,['NEW']);assert.doesNotMatch(JSON.stringify(view),/cred:/);
  await assert.rejects(settings.replace(digest,moved),/STALE_SETTINGS/);
  await assert.rejects(settings.replace(view.digest,JSON.stringify({...original,projects:['NEW'],oops:1})),/INVALID_JIRA_DEPLOYMENT_CONFIG/);
  await assert.rejects(settings.replace(view.digest,{}),/INVALID_SETTINGS_EDIT/);
  assert.equal((await createDeploymentSettings({path:join(dir,'jira.json'),approvedInstance:'https://jira-other.invalid',approvedProjects:['NEW']}).snapshot()).digest,view.digest);
});
test('narrow disable action needs no credential reference and rejects stale saves',async t=>{
  const {settings}=await setup(t);const {digest}=await settings.snapshot();
  const configured=await settings.save(digest,JSON.stringify({...original,accounts:[account]}));
  await assert.rejects(settings.disableAccount(digest,'demo'),/STALE_SETTINGS/);
  const disabled=await settings.disableAccount(configured.digest,'demo');
  assert.deepEqual(disabled.accounts,[{uf:'demo',enabled:false,projects:['TEST']}]);
  assert.notEqual(disabled.digest,configured.digest);
  await assert.rejects(settings.disableAccount(disabled.digest,'demo'),/ACCOUNT_NOT_ACTIVE/);
  assert.deepEqual(await settings.snapshot(),disabled);
});

test('authenticated UI handler persists a disable and rejects a second page with a stale snapshot',async t=>{
  const {settings}=await setup(t); const {digest}=await settings.snapshot();
  await settings.save(digest,JSON.stringify({...original,accounts:[account]}));
  const admin={}, guest={};
  const route=createSettingsBridge({settings,identifyCaller:ctx=>ctx===admin?{role:'admin'}:{role:'viewer'},authorizeAdmin:p=>p.role==='admin'});
  const before=await route(admin,{action:'snapshot'});
  assert.equal(before.ok,true);assert.doesNotMatch(JSON.stringify(before),/cred:/);
  const disable={action:'disable',digest:before.data.digest,uf:'demo'};
  assert.equal((await route(guest,disable)).code,'SETTINGS_ACCESS_DENIED');
  const result=await route(admin,disable);assert.equal(result.ok,true);assert.equal(result.data.accounts[0].enabled,false);
  assert.equal((await route(admin,disable)).code,'STALE_SETTINGS');
  assert.deepEqual(await settings.snapshot(),result.data);
});

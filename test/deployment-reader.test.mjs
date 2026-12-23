import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDeploymentReader } from '../src/deployment-reader.mjs';

test('file-account-query composition withholds results after a saved change',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'jira-reader-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'jira.json'),instance='https://jira-reader.invalid',uf='reader';
  const account={uf,kind:'read',enabled:true,credentialRef:'cred:00000000-0000-4000-8000-000000000001',projects:['TEST']};
  const save=enabled=>writeFile(path,JSON.stringify({version:1,instance,projects:['TEST'],accounts:[{...account,enabled},{...account,uf:'writer',kind:'worklog',credentialRef:'cred:00000000-0000-4000-8000-000000000002'}]}));
  await save(true);
  let sent=0, disableDuringRead=false;
  const host=await openDeploymentReader({path,approvedInstance:instance,approvedProjects:['TEST'],
    credentialStore:{has:async({ref})=>{assert.equal(ref,account.credentialRef);return true;}},approveStore:()=>({isolated:true,envFallback:false,immutableReferences:true}),
    checks:{identity:async()=>uf,readOnly:async()=>true,projectAccess:async()=>true},authorizeRead:p=>p.session==='ok',
    getAuthorization:async()=> 'Bearer synthetic-sentinel',transport:async(url,init)=>{
      sent++;assert.equal(init.method,'GET');
      if(disableDuringRead) await save(false);
      const p=new URL(url).pathname;
      if(p.endsWith('/myself'))return Response.json({key:uf,active:true});
      if(p.endsWith('/worklog'))return Response.json({total:0,startAt:0,maxResults:50,worklogs:[]});
      return Response.json({key:'TEST-1',id:'1',fields:{project:{key:'TEST'},issuetype:{id:'2',subtask:false,name:'Epic'},assignee:null}});
    }});
  assert.deepEqual((await host.admin.snapshot()).accounts.map(a=>a.uf),[uf]);
  const model=host.bindRead({operator:'op',session:'ok'});
  assert.deepEqual(Object.keys(model),['query']);
  const denied=/JIRA_QUERY_NOT_AVAILABLE/;
  await assert.rejects(model.query('TEST-1'),denied);assert.equal(sent,0);
  for(const method of ['verifyIdentity','verifyReadOnly','verifyProject']) {
    await host.admin[method]({expectedRevision:(await host.admin.snapshot()).revision,uf,...(method==='verifyProject'?{project:'TEST'}:{})});
  }
  assert.equal((await model.query('TEST-1')).issue.key,'TEST-1');assert.equal(sent,5);
  disableDuringRead=true;
  await assert.rejects(model.query('TEST-1'),denied);assert.equal(sent,6);
  await assert.rejects(model.query('TEST-1'),denied);assert.equal(sent,6);
  await save(true); // An observed revocation cannot be undone by restoring old bytes.
  await assert.rejects(model.query('TEST-1'),denied);assert.equal(sent,6);
  await assert.rejects(host.admin.snapshot(),/DEPLOYMENT_RELOAD_REQUIRED/);
  await assert.rejects(host.admin.verifyIdentity({uf,expectedRevision:0}),/DEPLOYMENT_RELOAD_REQUIRED/);
});

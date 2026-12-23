import test from 'node:test';
import assert from 'node:assert/strict';
import { createScopedQuery } from '../src/scoped-query.mjs';
import { createAccountConfig } from '../src/account-config.mjs';

async function setup() {
  const instance='https://jira-test.invalid', uf='reader', project='TEST';
  const accounts=createAccountConfig({approvedInstance:instance,approvedProjects:[project],credentialStore:{has:async()=>true},
    approveStore:()=>({isolated:true,envFallback:false,immutableReferences:true}),
    checks:{identity:async()=>uf,readOnly:async()=>true,projectAccess:async()=>true}});
  accounts.setScope({instance,expectedRevision:0,projects:[project]});
  const revision=()=>accounts.snapshot().revision;
  await accounts.addAccount({instance,expectedRevision:revision(),uf,kind:'read',ref:'cred:00000000-0000-4000-8000-000000000001',projects:[project]});
  const verify=async()=>{
    await accounts.validateIdentity({expectedRevision:revision(),uf});
    await accounts.validateReadOnly({expectedRevision:revision(),uf});
    await accounts.validateProject({expectedRevision:revision(),uf,project});
  };
  const calls=[];
  let onRequest=()=>{}, getCalls=0, allowed=true;
  const query=createScopedQuery({accounts,authorize:(p,k)=>allowed&&p?.session==='trusted'&&k===project,
    getAuthorization:async()=>{getCalls++;return 'Bearer synthetic-sentinel';},transport:async(url,init)=>{
      const path=new URL(url).pathname;
      assert.equal(init.method,'GET');calls.push(path);onRequest();
      if(path.endsWith('/myself')) return Response.json({key:uf,active:true});
      if(path.endsWith('/TEST-1')) return Response.json({key:'TEST-1',id:'1',fields:{project:{key:project},issuetype:{id:'2',subtask:false,name:'Epic'},assignee:null}});
      if(path.endsWith('/worklog')) return Response.json({startAt:0,total:0,maxResults:50,worklogs:[]});
      throw new Error('unexpected');
    }});
  const read=(issue='TEST-1',session='trusted')=>query({session},issue);
  return {verify,calls,read,lookups:()=>getCalls,revoke:()=>{onRequest=()=>{allowed=false;};},disable:()=>{onRequest=()=>{accounts.disable({expectedRevision:revision(),uf});};}};
}
const denied=/JIRA_QUERY_NOT_AVAILABLE/;
test('only a freshly verified reader and authorized session reach GET transport',async()=>{
  const f=await setup();await assert.rejects(f.read(),denied);await f.verify();
  await assert.rejects(f.read('OUT-1'),denied);await assert.rejects(f.read('TEST-1','spoof'),denied);
  assert.equal(f.lookups(),0);assert.deepEqual(f.calls,[]);
  const result=await f.read();assert.equal(result.issue.key,'TEST-1');assert.deepEqual(result.worklogs,[]);
  assert.equal(f.lookups(),1);assert.equal(f.calls.length,5);
  assert.doesNotMatch(JSON.stringify(result),/synthetic-sentinel|cred:/);
});
test('revocation or disable during query stops later GETs and withholds results',async()=>{
  for(const stop of ['revoke','disable']){
    const f=await setup();await f.verify();f[stop]();await assert.rejects(f.read(),denied);assert.equal(f.calls.length,1);
  }
});

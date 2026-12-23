import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createApprovalGate} from '../src/approval-gate.mjs';
import {openMockHost} from '../src/mock-host.mjs';
import {syntheticFixture} from '../src/fixture.mjs';
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const brokerKey=publicKey.export({type:'spki',format:'pem'});
const seal=(b,decision='approve')=>({decision,signature:sign(null,Buffer.from(JSON.stringify({...b,decision})),privateKey).toString('base64url')});
function setup(t) {
  const f=syntheticFixture(), db=openMockHost({jira:f.jira});t.after(()=>db.close());db.configure(f.config);
  const batch=db.modelFor(f.principal).preview(f.rows),host=db.hostFor(f.principal);
  return {...f,batch,host,input:{principal:f.principal,batchId:batch.batchId,host}};
}
test('signed exact snapshot reaches atomic consume once, full rows are presented',async t=>{
  const f=setup(t);const confirm=createApprovalGate({brokerKey,activePolicy:()=> 'ask',present:async({binding,ledger})=>{
    assert.deepEqual(ledger,f.batch);assert.equal(binding.digest,ledger.digest);assert.equal(f.calls.length,0);return seal(binding);
  }});
  assert.equal((await confirm(f.input)).state,'verified');
  const second=createApprovalGate({brokerKey,activePolicy:()=> 'ask',present:async({binding})=>seal(binding)});
  await assert.rejects(second(f.input),/STALE_OR_CONSUMED/);assert.equal(f.calls.length,2);
});
test('waterfall string, wrong digest, nonce replay and policy change never reach a write',async t=>{
  const f=setup(t);let policy='ask',previous;
  for(const present of [async()=> 'allowed-once',async({binding})=>seal({...binding,digest:'0'.repeat(64)}),
    async({binding})=>{previous=seal(binding);return {}},async()=>previous,
    async({binding})=>{policy='never';return seal(binding)}]) {
    await assert.rejects(createApprovalGate({brokerKey,activePolicy:()=>policy,present})(f.input),/HUMAN_APPROVAL_NOT_VERIFIED/);
  }
  assert.equal(f.calls.length,0);
});
test('proper rejection does not write',async t=>{
  const f=setup(t);const confirm=createApprovalGate({brokerKey,activePolicy:()=> 'ask',present:async({binding})=>seal(binding,'reject')});
  assert.equal((await confirm(f.input)).state,'rejected');assert.equal(f.calls.length,0);
});

test('cancelling a pending UI request aborts presentation and ignores a later signed response',async t=>{
  const f=setup(t);const controller=new AbortController();let complete, rendered;
  const ready=new Promise(resolve=>{rendered=resolve;});
  const confirm=createApprovalGate({brokerKey,activePolicy:()=> 'ask',present:({binding,signal})=>new Promise(resolve=>{
    complete=()=>resolve(seal(binding)); rendered(signal);
  })});
  const pending=confirm({...f.input,signal:controller.signal});
  const presenting=await ready;controller.abort();
  await assert.rejects(pending,/HUMAN_APPROVAL_NOT_VERIFIED/);
  assert.equal(presenting.aborted,true);complete();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.length,0);
});

test('silent UI is closed at snapshot expiry without any decision',async t=>{
  const f=setup(t);let clock=f.batch.expiresAt-10, signal;
  const confirm=createApprovalGate({brokerKey,activePolicy:()=> 'ask',now:()=>clock,present:input=>{
    clock=f.batch.expiresAt;signal=input.signal;return new Promise(()=>{});
  }});
  await assert.rejects(confirm(f.input),/HUMAN_APPROVAL_NOT_VERIFIED/);
  assert.equal(signal.aborted,true);assert.equal(f.calls.length,0);
});

test('tampered display data with the original digest never reaches confirmation',async t=>{
  const f=setup(t);let shown=0;
  const confirm=createApprovalGate({brokerKey,activePolicy:()=> 'ask',present:async({binding})=>{shown++;return seal(binding);}});
  const host={...f.host,ledger(id){const ledger=f.host.ledger(id);ledger.rows[0].seconds++;return ledger;}};
  await assert.rejects(confirm({...f.input,host}),/HUMAN_APPROVAL_NOT_VERIFIED/);
  assert.equal(shown,0);assert.equal(f.calls.length,0);
});

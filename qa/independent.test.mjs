import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MOCK_NOT_APPLIED, openMockHost } from '../src/mock-host.mjs';

const principal = {operator:'O1',session:'S1'};
const day = '2026-01-12';
const add = {op:'add',uf:'QA-A',issue:'DEMO-1',day,seconds:3600,comment:'synthetic'};
const adjust = {op:'adjust',uf:'QA-B',issue:'DEMO2-1',worklogId:'W42',seconds:2700};
const approve = (h,b) => h.decide({batchId:b.batchId,digest:b.digest,decision:'approve'});

function setup(t,{persist=false,policy}={}) {
  const dir = persist && mkdtempSync(join(import.meta.dirname,'scratch-'));
  const filename = persist ? join(dir,'qa.sqlite') : ':memory:';
  const calls = [], writes = [];
  const rows = [{id:'W42',uf:'QA-B',issue:'DEMO2-1',day,seconds:1800,comment:'old',start_time:'20:45'}];
  const cfg = {instance:'https://qa.invalid',zone:'Asia/Shanghai',projects:['DEMO','DEMO2'],
    read:{uf:'Q',ref:'mock-read',enabled:true,projects:['DEMO','DEMO2']},
    accounts:{'QA-A':{ref:'mock-a',enabled:true,projects:['DEMO']},'QA-B':{ref:'mock-b',enabled:true,projects:['DEMO2']}},
    operators:{O1:{uf:['QA-A','QA-B'],projects:['DEMO','DEMO2']},O2:{uf:['QA-A'],projects:['DEMO']}}};
  const state = {now:Date.parse(day), complete:true, fail:null, afterAdd:null};
  const identity = ref => ({'mock-a':'QA-A','mock-b':'QA-B','mock-read':'Q'})[ref];
  const jira = {instance:cfg.instance,zone:cfg.zone,projects:[...cfg.projects,'OUT'],identity,
    readOnly:ref=>ref==='mock-read',can:()=>true,role:()=>({name:'OTHER',verified:true}),
    issue:(ref,key)=>({key,type:'Sub-task',assignee:identity(ref)}),
    monthly:(ref,ym)=>({complete:state.complete,rows:structuredClone(rows.filter(r=>r.uf===identity(ref)&&r.day.startsWith(ym)))}),
    query:(ref,key)=>{calls.push(['query',ref,key]);return {key};},
    get:(ref,key,id)=>{calls.push(['get',ref,key,id]);return structuredClone(rows.find(r=>r.issue===key&&r.id===id));},
    add:(ref,body)=>{writes.push(['add',ref,body]); calls.push(['add',ref,body.issue]);
      const id='W'+(100+writes.length); rows.push({id,uf:identity(ref),issue:body.issue,day:body.day,seconds:body.seconds,comment:body.comment,start_time:body.start_time});
      state.afterAdd?.(); return {id};},
    adjust:(ref,body)=>{writes.push(['adjust',ref,body]); calls.push(['adjust',ref,body.issue]);
      if(state.fail==='reject') return MOCK_NOT_APPLIED;
      if(state.fail==='forged-reject') throw new Error('WRITE_NOT_APPLIED synthetic-token-sentinel');
      rows.find(r=>r.issue===body.issue&&r.id===body.id).seconds=body.seconds;
      if(state.fail==='timeout') throw new Error('TIMEOUT_AFTER_COMMIT'); return {id:body.id};}};
  const open=()=>openMockHost({filename,jira,now:()=>state.now,policy});
  let root=open(); root.configure(cfg);
  t.after(()=>{root.close();if(dir)rmSync(dir,{recursive:true});});
  return {get root(){return root;},get model(){return root.modelFor(principal);},get host(){return root.hostFor(principal);},
    restart(){root.close();root=open();},cfg,rows,writes,calls,jira,state};
}

test('QA-01/02/06 read-only and frozen mixed batch; exact writes and readbacks once',t=>{
  const f=setup(t); assert.deepEqual(f.model.query(add.issue),{key:add.issue});
  assert.deepEqual(f.calls,[['query','mock-read',add.issue]]);
  const draft=structuredClone([add,adjust]); const b=f.model.preview(draft);
  assert.equal(f.writes.length,0); assert.deepEqual(f.host.ledger(b.batchId),b);
  assert.equal(b.zone,'Asia/Shanghai'); assert.equal(b.rows[1].before.seconds,1800);
  draft[0].seconds=99; b.rows[0].seconds=88;
  f.state.afterAdd=()=>assert.throws(()=>approve(f.host,b),/STALE_OR_CONSUMED/);
  const result=approve(f.host,b); assert.equal(result.state,'verified');
  assert.deepEqual(f.writes,[['add','mock-a',{issue:add.issue,day,seconds:3600,comment:add.comment,start_time:f.host.ledger(b.batchId).rows[0].start_time,estimate:'leave'}],
    ['adjust','mock-b',{issue:adjust.issue,id:'W42',seconds:2700,estimate:'leave'}]]);
  for (const [mode,ref,key,id] of [['add','mock-a',add.issue,'W101'],['adjust','mock-b',adjust.issue,'W42']]) {
    const n=f.calls.findIndex(c=>c[0]===mode); assert.deepEqual(f.calls[n+1],['get',ref,key,id]);
  }
  assert.deepEqual(result.rows.map(r=>r.status),['verified','verified']);
  assert.throws(()=>approve(f.host,b),/STALE_OR_CONSUMED/); assert.equal(f.writes.length,2);
});

test('QA-03 scope, wrong UF and unverified rules fail closed',t=>{
  const f=setup(t); const other=f.root.modelFor({operator:'O2',session:'S2'});
  assert.throws(()=>other.query('DEMO2-1'),/PROJECT_ACCESS_DENIED/);
  assert.throws(()=>other.preview([adjust]),/WRITE_SCOPE_DENIED/);
  assert.throws(()=>f.model.preview([{...add,issue:'OUT-1'}]),/WRITE_SCOPE_DENIED/);
  assert.throws(()=>f.model.preview([{...add,uf:'WRONG'}]),/WRITE_SCOPE_DENIED/);
  assert.throws(()=>f.model.preview([{...add,issue:'DEMO2-1'}]),/PROJECT_ACCESS_DENIED/);
  f.jira.role=()=>({name:'BA',verified:false}); assert.throws(()=>f.model.preview([add]),/RULE_DATA_UNVERIFIED/);
  f.jira.role=()=>({name:'BA',verified:true,epic:'DEMO-1'}); assert.throws(()=>f.model.preview([add]),/OWNERSHIP_RULE/);
  assert.equal(f.writes.length,0);
});

test('QA-04/05 reject, policy-off, fake decision, wrong session, expiry, config revision',t=>{
  const f=setup(t); let b=f.model.preview([{...add,decision:'approve'}]);
  assert.equal(f.model.decide,undefined); assert.equal(f.writes.length,0);
  assert.throws(()=>f.root.hostFor({...principal,session:'S2'}).decide({...b,decision:'approve'}),/BINDING_MISMATCH/);
  assert.throws(()=>f.host.decide({...b,decision:'allowed-once'}),/APPROVAL_UNAVAILABLE/);
  assert.throws(()=>approve(f.host,{...b,digest:'bad'}),/STALE_OR_CONSUMED/);
  assert.equal(f.host.decide({...b,decision:'reject'}).state,'rejected'); assert.throws(()=>approve(f.host,b),/STALE_OR_CONSUMED/);
  b=f.model.preview([add]); f.state.now=b.expiresAt; assert.throws(()=>approve(f.host,b),/STALE_OR_CONSUMED/);
  b=f.model.preview([add]); f.root.configure(f.cfg); assert.throws(()=>approve(f.host,b),/STALE_OR_CONSUMED/);
  const off=setup(t,{policy:'never'}); assert.throws(()=>approve(off.host,off.model.preview([add])),/APPROVAL_UNAVAILABLE/);
  assert.equal(f.writes.length+off.writes.length,0);
});

test('QA-07 conflicts at preflight and between writes',t=>{
  const f=setup(t); const b=f.model.preview([add,adjust]); f.rows[0].seconds++;
  assert.equal(approve(f.host,b).outcome,'OLD_VALUE_CHANGED'); assert.equal(f.writes.length,0);
  const g=setup(t); const c=g.model.preview([add,adjust]); g.state.afterAdd=()=>{g.rows[0].seconds++;};
  const r=approve(g.host,c); assert.equal(r.outcome,'OLD_VALUE_CHANGED');
  assert.deepEqual(r.rows.map(x=>x.status),['verified','not-executed']); assert.equal(g.writes.length,1);
});

test('QA-08 cross-project total, boundary, duplicates and incomplete data',t=>{
  const f=setup(t); f.rows.push({id:'W7',uf:'QA-A',issue:'DEMO2-9',day,seconds:25200,comment:'other project',start_time:'21:30'});
  assert.throws(()=>f.model.preview([{...add,seconds:3601}]),/DAILY_LIMIT/);
  assert.throws(()=>f.model.preview([add,{...add,comment:'another'}]),/DAILY_LIMIT/);
  assert.throws(()=>f.model.preview([add,{...add,comment:' synthetic '}]),/DUPLICATE_WORKLOG/);
  assert.throws(()=>f.model.preview([{...add,day:'2026-02-30'}]),/INVALID_ADD/);
  assert.throws(()=>f.model.preview([{...add,seconds:-1}]),/INVALID_ROW/);
  f.state.complete=false; assert.throws(()=>f.model.preview([add]),/INCOMPLETE_DAILY_TOTAL/);
  assert.equal(f.writes.length,0); f.state.complete=true;
  assert.equal(approve(f.host,f.model.preview([add])).state,'verified'); assert.equal(f.writes.length,1);
});

test('QA-10 committed timeout is durable; no retry or subsequent dispatch after restart',t=>{
  const f=setup(t,{persist:true}); const b=f.model.preview([adjust,add]); f.state.fail='timeout';
  const r=approve(f.host,b); assert.equal(r.state,'reconcile');
  assert.deepEqual(r.rows.map(x=>x.status),['uncertain','not-executed']);
  assert.equal(f.rows[0].seconds,2700); assert.equal(f.writes.length,1);
  f.restart(); assert.deepEqual(f.host.receipt(b.batchId),r);
  assert.throws(()=>approve(f.host,b),/STALE_OR_CONSUMED/);
  assert.throws(()=>approve(f.host,f.model.preview([add])),/RECONCILIATION_OR_BUSY/);
  assert.equal(f.writes.length,1);
});

test('QA-10 incorrect readback pauses remainder and never resends',t=>{
  const f=setup(t); const b=f.model.preview([add,adjust]);
  f.state.afterAdd=()=>{f.rows.find(r=>r.id==='W101').seconds=3599;};
  const r=approve(f.host,b); assert.equal(r.state,'reconcile');
  assert.deepEqual(r.rows.map(x=>x.status),['uncertain','not-executed']);
  assert.throws(()=>approve(f.host,b),/STALE_OR_CONSUMED/); assert.equal(f.writes.length,1);
});

test('QA-09 definitive rejection must be distinguishable from an unknown outcome',t=>{
  const f=setup(t); f.state.fail='reject'; const r=approve(f.host,f.model.preview([add,adjust]));
  assert.equal(f.rows[0].seconds,1800); assert.equal(f.writes.length,2);
  assert.deepEqual(r.rows.map(x=>x.status),['verified','failed']);
  assert.match(JSON.stringify(r),/WRITE_NOT_APPLIED/);
  const g=setup(t); g.state.fail='forged-reject';
  const uncertain=approve(g.host,g.model.preview([adjust,add]));
  assert.deepEqual(uncertain.rows.map(x=>x.status),['uncertain','not-executed']);
  assert.doesNotMatch(JSON.stringify(uncertain),/synthetic-token-sentinel/); assert.equal(g.writes.length,1);
});

test('QA-07 late conflict receipt names the affected row and blocking reason',t=>{
  const f=setup(t); const b=f.model.preview([add,adjust]); f.state.afterAdd=()=>{f.rows[0].seconds++;};
  const r=approve(f.host,b); assert.equal(f.writes.length,1);
  assert.match(JSON.stringify(r),/OLD_VALUE_CHANGED/);
});

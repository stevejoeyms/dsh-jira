import test from 'node:test';
import assert from 'node:assert/strict';
import {openMockHost} from '../src/mock-host.mjs';
import {syntheticFixture} from '../src/fixture.mjs';

test('budget sufficient for a preview but not for complete execution blocks every write', t=>{
  const f=syntheticFixture(), root=openMockHost({jira:f.jira,requestBudget:22});
  t.after(()=>root.close());root.configure(f.config);
  const b=root.modelFor(f.principal).preview(f.rows);
  const r=root.hostFor(f.principal).decide({batchId:b.batchId,digest:b.digest,decision:'approve'});
  assert.equal(r.outcome,'REQUEST_BUDGET_EXCEEDED');
  assert.equal(r.state,'stopped');
  assert.deepEqual(r.rows.map(row=>row.status),['not-executed','not-executed']);
  assert.equal(r.usage.execution.cap,22);assert.ok(r.usage.execution.used>0);
  assert.equal(f.calls.length,0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMockHost } from '../src/mock-host.mjs';
import { syntheticFixture } from '../src/fixture.mjs';

for (const during of ['dispatch','readback']) test('hard process exit during '+during+' keeps uncertainty and blocks replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jira-synthetic-'));
  const filename = join(dir, 'b.sqlite'); const captured = join(dir, 'approved.json');
  try {
    const child = [
      'import {writeFileSync} from "node:fs";',
      'import {openMockHost} from '+JSON.stringify(new URL('../src/mock-host.mjs',import.meta.url).href)+';',
      'import {syntheticFixture} from '+JSON.stringify(new URL('../src/fixture.mjs',import.meta.url).href)+';',
      'const {jira,config,principal,rows,calls} = syntheticFixture();',
      during === 'dispatch' ?
        'const add = jira.add; jira.add = (...args) => { add(...args); if (calls.length !== 1) process.exit(92); process.exit(77); };' :
        'const get = jira.get; jira.get = (...args) => { if (calls.length === 1) process.exit(77); return get(...args); };',
      'const host=openMockHost({jira,filename:'+JSON.stringify(filename)+'}); host.configure(config);',
      'const {batchId,digest}=host.modelFor(principal).preview(rows); const choice={batchId,digest,decision:"approve"};',
      'writeFileSync('+JSON.stringify(captured)+',JSON.stringify(choice)); host.hostFor(principal).decide(choice);',
    ].join('\n');
    assert.throws(() => execFileSync(process.execPath, ['--input-type=module','-e',child], {stdio:'ignore'}), {status:77});
    const choice = JSON.parse(readFileSync(captured,'utf8'));
    const {jira,principal,calls,rows}=syntheticFixture();
    const host=openMockHost({jira,filename});
    try {
      const trusted = host.hostFor(principal);
      const receipt = trusted.receipt(choice.batchId);
      assert.deepEqual(receipt.rows.map((r) => r.status), ['uncertain','pending']);
      assert.equal(receipt.rows[0].worklogId,during === 'readback' ? 'new-1' : null);
      assert.throws(() => trusted.decide(choice), /STALE_OR_CONSUMED_APPROVAL/);
      const { batchId,digest } = host.modelFor(principal).preview(rows);
      assert.throws(() => trusted.decide({ batchId,digest,decision:'approve' }), /RECONCILIATION_OR_BUSY/);
      assert.equal(calls.length,0);
    } finally { host.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

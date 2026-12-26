import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAccountStore } from '../src/account-store.mjs';
import { createConfigEndpoint } from '../src/config-endpoint.mjs';
import { createSecretProtector } from '../src/secret-protector.mjs';
import { createWorklogService } from '../src/worklog-service.mjs';
import { createIssueService } from '../src/issue-service.mjs';
import { verifyAccount } from '../src/account-verify.mjs';
import { formatLedgerDetail, requestHumanConfirmation } from '../src/human-confirm.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-jira-v2-'));
}

test('createSecretProtector encrypts/decrypts on macOS/Linux via file key and via DSH credentials', async () => {
  const dir = makeTempDir();
  try {
    const fileProtector = createSecretProtector({ keyPath: join(dir, 'secrets.key'), platform: 'darwin' });
    const blob = await fileProtector.protect('pat-secret-123');
    assert.ok(blob.startsWith('aes256gcm:file:v1:'));
    assert.ok(!blob.includes('pat-secret-123'));
    assert.equal(await fileProtector.unprotect(blob), 'pat-secret-123');

    const mem = new Map();
    const creds = {
      async readRecord(k) { return mem.get(k); },
      async modifyRecord(k, mutate) {
        const next = await mutate(mem.get(k));
        if (next === undefined) mem.delete(k); else mem.set(k, next);
        return next;
      },
    };
    const dshProtector = createSecretProtector({ keyPath: join(dir, 'secrets.key'), getCredentials: () => creds, platform: 'win32' });
    const blob2 = await dshProtector.protect('pat-dsh-456');
    assert.ok(blob2.startsWith('aes256gcm:dsh:v1:'));
    assert.equal(await dshProtector.unprotect(blob2), 'pat-dsh-456');
    // Key-source tagging ensures previously file-encrypted tokens remain decryptable even after DSH credentials become available!
    assert.equal(await dshProtector.unprotect(blob), 'pat-secret-123');
    assert.ok(mem.has('jira-assistant/master-key'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config endpoint blocks sending old PAT to a new Jira instance and supports http/underscore/email UF', async () => {
  const dir = makeTempDir();
  try {
    const configPath = join(dir, 'jira-assistant.json');
    const secretsPath = join(dir, 'jira-assistant.secrets.json');
    const protector = createSecretProtector({ keyPath: secretsPath + '.key', platform: 'darwin' });
    const store = createAccountStore({ path: secretsPath, ...protector });
    const probed = [];
    const verify = async (input) => {
      probed.push(input);
      return { status: 'ok', at: Date.now(), projects: Object.fromEntries(input.projects.map((p) => [p, true])) };
    };
    const endpoint = createConfigEndpoint({ configPath, store, verify });
    const snap = await endpoint.snapshot();

    // Save with internal http:// URL, underscore project key, and email-like UF
    const saved = await endpoint.save({
      action: 'save',
      digest: snap.digest,
      instance: 'http://jira.corp.local:8080/jira',
      projects: ['AI_QC'],
      accounts: [{ uf: 'alice.chen@corp.com', enabled: true, projects: ['AI_QC'], token: 'old-instance-pat' }],
    });
    assert.equal(saved.instance, 'http://jira.corp.local:8080/jira');
    assert.equal(saved.accounts[0].hasToken, true);

    // Changing instance in verifyDraft without a new token must be refused before any network probe
    await assert.rejects(
      endpoint.verify({
        action: 'verify',
        digest: saved.digest,
        uf: 'alice.chen@corp.com',
        draft: { instance: 'https://evil-jira.example.com', projects: ['AI_QC'], credentialUf: 'alice.chen@corp.com' },
      }),
      /TOKEN_REQUIRED_FOR_NEW_INSTANCE/,
    );
    assert.equal(probed.length, 0);

    // Changing instance in save without providing a new token removes the old instance's stored secret
    const migrated = await endpoint.save({
      action: 'save',
      digest: saved.digest,
      instance: 'https://new-jira.corp.com',
      projects: ['AI_QC'],
      accounts: [{ uf: 'alice.chen@corp.com', enabled: true, projects: ['AI_QC'] }],
    });
    assert.equal(migrated.accounts[0].hasToken, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('jira_commit uses userQuestions.ask() even when DSH approval policy always rejects (danger-full-access)', async () => {
  const dir = makeTempDir();
  try {
    const configPath = join(dir, 'jira-assistant.json');
    const secretsPath = join(dir, 'jira-assistant.secrets.json');
    const dbPath = join(dir, 'nested', 'ledger.sqlite');
    const protector = createSecretProtector({ keyPath: secretsPath + '.key', platform: 'darwin' });
    const store = createAccountStore({ path: secretsPath, ...protector });
    const ref = 'cred:11111111-1111-4111-8111-111111111111';
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      instance: 'https://jira.example.com',
      projects: ['AI_QC'],
      accounts: [{ uf: 'uf1', credentialRef: ref, enabled: true, projects: ['AI_QC'] }],
    }));
    await store.setToken(ref, 'pat-token-1');

    const createdPayloads = [];
    const transport = async (url, init) => {
      if (url.endsWith('/myself')) return json({ key: 'uf1', name: 'uf1', active: true });
      if (url.includes('/issue/AI_QC-1') && !url.includes('/worklog') && !url.includes('/transitions')) {
        return json({
          id: '1001',
          key: 'AI_QC-1',
          fields: {
            project: { key: 'AI_QC' },
            issuetype: { id: '10', name: 'Sub-task', subtask: true },
            assignee: { key: 'uf1' },
            summary: 'Test subtask',
            status: { name: 'In Progress' },
            resolution: null,
          },
        });
      }
      if (url.includes('/worklog') && init.method === 'GET') {
        if (url.endsWith('/worklog/9001')) {
          return json({ id: '9001', issueId: '1001', author: { key: 'uf1', name: 'uf1' }, started: '2026-12-24T20:00:00.000+0800', timeSpentSeconds: 3600, comment: '开发完成' });
        }
        return json({ startAt: 0, maxResults: 50, total: 0, worklogs: [] });
      }
      if (url.includes('/worklog') && init.method === 'POST') {
        createdPayloads.push(JSON.parse(init.body));
        return json({ id: '9001', issueId: '1001', author: { key: 'uf1', name: 'uf1' }, started: '2026-12-24T20:00:00.000+0800', timeSpentSeconds: 3600, comment: '开发完成' }, 201);
      }
      if (url.includes('/search?')) return json({ startAt: 0, maxResults: 50, total: 0, issues: [] });
      return json({}, 404);
    };

    const service = createWorklogService({ configPath, store, dbPath, transport, profilePath: join(dir, 'nonexistent.profiles.json') });
    const preview = await service.previewBatch({
      rows: [{ op: 'add', uf: 'uf1', issue: 'AI_QC-1', day: '2026-12-24', startTime: '20:00', seconds: 3600, comment: '开发完成' }],
    });

    // Simulate DSH danger-full-access: approval.request ALWAYS returns 'rejected',
    // while userQuestions.ask prompts the human with the full ledger!
    const asked = [];
    const userQuestions = {
      async ask(req) {
        asked.push(req);
        return { answers: [{ id: 'jira-commit', selected: ['确认提交'] }] };
      },
    };
    const alwaysRejectApproval = { async request() { return 'rejected'; } };

    const committed = await service.commitBatch(
      { batchId: preview.batchId, digest: preview.digest },
      { userQuestions, approval: alwaysRejectApproval, exec: { agent: {} } },
    );
    assert.equal(committed.status, 'completed');
    assert.equal(createdPayloads.length, 1);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].wait, undefined);
    assert.equal(asked[0].questions.length, 1);
    assert.equal(asked[0].questions[0].intent.kind, 'approval');
    assert.match(asked[0].questions[0].detail, /AI_QC-1/);
    assert.match(asked[0].questions[0].detail, /开发完成/);
    service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('issueService supports generic create/update/comment without profiles.json, wraps POST /issue in { fields }, and allows closing Sub-task without ACC', async () => {
  const dir = makeTempDir();
  try {
    const configPath = join(dir, 'jira-assistant.json');
    const secretsPath = join(dir, 'jira-assistant.secrets.json');
    const dbPath = join(dir, 'ledger.sqlite');
    const protector = createSecretProtector({ keyPath: secretsPath + '.key', platform: 'darwin' });
    const store = createAccountStore({ path: secretsPath, ...protector });
    const ref = 'cred:22222222-2222-4222-8222-222222222222';
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      instance: 'https://jira.example.com',
      projects: ['AI_QC'],
      accounts: [{ uf: 'uf1', credentialRef: ref, enabled: true, projects: ['AI_QC'] }],
    }));
    await store.setToken(ref, 'pat-token-2');

    const sentBodies = [];
    let closedStatus = 'In Progress';
    const transport = async (url, init) => {
      if (url.endsWith('/myself')) return json({ key: 'uf1', name: 'uf1', active: true });
      if (url.endsWith('/issue') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        sentBodies.push({ url, body });
        assert.ok(body.fields && body.fields.project?.key === 'AI_QC', 'POST /issue must wrap payload in { fields }');
        return json({ id: '2001', key: 'AI_QC-2' }, 201);
      }
      if (url.includes('/issue/AI_QC-2')) {
        return json({ id: '2001', key: 'AI_QC-2', fields: { project: { key: 'AI_QC' }, summary: '新建任务', description: '描述', issuetype: { name: 'Task' } } });
      }
      if ((url.includes('/issue/AI_QC-9') || url.includes('/issue/2009')) && url.includes('transitions')) {
        if (init.method === 'POST') { closedStatus = 'Closed'; return new Response(null, { status: 204 }); }
        return json({ transitions: [{ id: '31', name: 'Close', to: { name: 'Closed' }, fields: {} }] });
      }
      if (url.includes('/issue/AI_QC-9')) {
        return json({
          id: '2009',
          key: 'AI_QC-9',
          fields: {
            project: { key: 'AI_QC' },
            issuetype: { id: '5', name: 'Sub-task', subtask: true },
            assignee: { key: 'uf1' },
            summary: 'Subtask without ACC',
            status: { name: closedStatus },
            resolution: closedStatus === 'Closed' ? { name: 'Done' } : null,
          },
        });
      }
      return json({}, 404);
    };

    const issueService = createIssueService({ configPath, store, dbPath, transport, profilePath: join(dir, 'nonexistent.profiles.json') });
    const approveAll = { async ask() { return { answers: [{ id: 'jira-commit', selected: ['确认提交'] }] }; } };

    // 1. Create issue without profiles.json -> verifies { fields } wrapper!
    const createPreview = await issueService.previewCreate({
      uf: 'uf1', project: 'AI_QC', issueType: 'Task', summary: '新建任务', description: '描述',
    });
    const created = await issueService.commitBatch(
      { batchId: createPreview.batchId, digest: createPreview.digest },
      { userQuestions: approveAll, exec: { agent: {} } },
    );
    assert.equal(created.status, 'completed');
    assert.equal(sentBodies.length, 1);

    // 2. Close a Sub-task without profiles.json / ACC -> must succeed!
    const trPreview = await issueService.previewTransition({ uf: 'uf1', issue: 'AI_QC-9', to: 'Closed' });
    const trDone = await issueService.commitBatch(
      { batchId: trPreview.batchId, digest: trPreview.digest },
      { userQuestions: approveAll, exec: { agent: {} } },
    );
    assert.equal(trDone.status, 'completed');
    issueService.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyAccount falls back to Basic on SSO 302 redirect and reports TLS_ERROR accurately', async () => {
  let calls = 0;
  const ssoTransport = async (url, init) => {
    calls++;
    if (init.headers.Authorization.startsWith('Bearer ')) {
      return new Response(null, { status: 302, headers: { location: 'https://sso.corp.com/login' } });
    }
    if (url.endsWith('/myself')) return json({ key: 'uf1', name: 'uf1', active: true });
    if (url.endsWith('/project/AI_QC')) return json({ key: 'AI_QC', id: '100' });
    if (url.includes('/mypermissions')) return json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: true } } });
    return json({}, 404);
  };
  const ok = await verifyAccount({ instance: 'https://jira.example.com', uf: 'uf1', token: 'secret', projects: ['AI_QC'], transport: ssoTransport });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.projects.AI_QC, true);
  assert.ok(calls >= 2);

  const tlsTransport = async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    throw err;
  };
  const tls = await verifyAccount({ instance: 'https://jira.example.com', uf: 'uf1', token: 'secret', projects: ['AI_QC'], transport: tlsTransport });
  assert.equal(tls.status, 'failed');
  assert.equal(tls.reason, 'TLS_ERROR');
});

test('requestHumanConfirmation strictly rejects ambiguous answers, custom text, and aborted signals; formatLedgerDetail shows full values', async () => {
  const longComment = 'A'.repeat(120) + ' END_MARKER';
  const batch = {
    id: '11111111-1111-4111-8111-111111111111',
    digest: 'a'.repeat(64),
    instance: 'https://jira.example.com',
    expiresAt: Date.now() + 60_000,
    rows: [
      { n: 1, op: 'update', uf: 'uf1', issue: 'AI_QC-1', before: { description: 'old' }, payload: { description: 'new value' } },
      { n: 2, op: 'comment', uf: 'uf1', issue: 'AI_QC-1', body: longComment },
    ],
  };
  const detail = formatLedgerDetail(batch);
  assert.ok(detail.includes('new value'), 'update value shown in confirmation detail');
  assert.ok(detail.includes('old'), 'update before value shown in confirmation detail');
  assert.ok(detail.includes('END_MARKER'), 'full comment body shown without truncation');

  // Ambiguous duplicate answers -> cancelled
  assert.equal(await requestHumanConfirmation({
    batch,
    userQuestions: { async ask() { return { answers: [{ id: 'jira-commit', selected: ['确认提交'] }, { id: 'jira-commit', selected: ['取消'] }] }; } },
  }), 'cancelled');

  // Approve + custom text -> cancelled
  assert.equal(await requestHumanConfirmation({
    batch,
    userQuestions: { async ask() { return { answers: [{ id: 'jira-commit', selected: ['确认提交'], custom: '不要提交' }] }; } },
  }), 'cancelled');

  // Aborted signal after ask resolves -> cancelled
  const ac = new AbortController();
  assert.equal(await requestHumanConfirmation({
    batch,
    exec: { signal: ac.signal },
    userQuestions: { async ask() { ac.abort(); return { answers: [{ id: 'jira-commit', selected: ['确认提交'] }] }; } },
  }), 'cancelled');
});

test('previewUpdate blocks ACC bypass, comment verifies via GET readback, and transition catches issue-type change before commit', async () => {
  const dir = makeTempDir();
  try {
    const configPath = join(dir, 'jira-assistant.json');
    const secretsPath = join(dir, 'jira-assistant.secrets.json');
    const dbPath = join(dir, 'ledger.sqlite');
    const profilePath = join(dir, 'profiles.json');
    const protector = createSecretProtector({ keyPath: secretsPath + '.key', platform: 'darwin' });
    const store = createAccountStore({ path: secretsPath, ...protector });
    const ref = 'cred:33333333-3333-4333-8333-333333333333';
    writeFileSync(configPath, JSON.stringify({
      version: 1, instance: 'https://jira.example.com', projects: ['AI_QC'],
      accounts: [{ uf: 'uf1', credentialRef: ref, enabled: true, projects: ['AI_QC'] }],
    }));
    writeFileSync(profilePath, JSON.stringify({
      version: 1,
      projects: { AI_QC: { acc_field: 'customfield_10100' } },
    }));
    await store.setToken(ref, 'pat-3');

    let currentType = { id: '5', name: 'Sub-task', subtask: true };
    const transport = async (url, init = {}) => {
      if (url.endsWith('/myself')) return json({ key: 'uf1', name: 'uf1', active: true });
      if (url.includes('/issue/3001/comment/777') && (init.method ?? 'GET') === 'GET') {
        return json({ id: '777', body: '真实评论内容', author: { key: 'uf1' } });
      }
      if (url.includes('/issue/3001/comment') && init.method === 'POST') {
        return json({ id: '777', body: '真实评论内容', author: { key: 'uf1' } }, 201);
      }
      if ((url.includes('/issue/AI_QC-10') || url.includes('/issue/3001')) && url.includes('transitions')) {
        return json({ transitions: [{ id: '31', name: 'Close', to: { name: 'Closed' }, fields: {} }] });
      }
      if (url.includes('/issue/AI_QC-10')) {
        return json({
          id: '3001', key: 'AI_QC-10',
          fields: {
            project: { key: 'AI_QC' },
            issuetype: currentType,
            assignee: { key: 'uf1' },
            summary: 'Test issue',
            status: { name: 'In Progress' },
            resolution: null,
            customfield_10100: '[{"name":"验收1","checked":false}]',
          },
        });
      }
      return json({}, 404);
    };

    const issueService = createIssueService({ configPath, store, dbPath, transport, profilePath });
    const approveAll = { async ask() { return { answers: [{ id: 'jira-commit', selected: ['确认提交'] }] }; } };

    // P0-03: previewUpdate must block direct modification of ACC field
    await assert.rejects(
      issueService.previewUpdate({ uf: 'uf1', issue: 'AI_QC-10', fields: { customfield_10100: '[]' } }),
      (e) => e.code === 'ACC_USE_DEDICATED_ACTION',
    );

    // P1-03: comment performs independent GET readback and succeeds when body & author match
    const commentPreview = await issueService.previewComment({ uf: 'uf1', issue: 'AI_QC-10', body: '真实评论内容' });
    const commentDone = await issueService.commitBatch(
      { batchId: commentPreview.batchId, digest: commentPreview.digest },
      { userQuestions: approveAll, exec: { agent: {} } },
    );
    assert.equal(commentDone.status, 'completed');

    // P1-05: preview as Sub-task, then issue changes to Task before commit -> must fail with ISSUE_CHANGED!
    const trPreview = await issueService.previewTransition({ uf: 'uf1', issue: 'AI_QC-10', to: 'Closed' });
    currentType = { id: '2', name: 'Task', subtask: false };
    const trResult = await issueService.commitBatch(
      { batchId: trPreview.batchId, digest: trPreview.digest },
      { userQuestions: approveAll, exec: { agent: {} } },
    );
    assert.equal(trResult.status, 'paused');
    assert.equal(trResult.rows[0].reason, 'ISSUE_CHANGED');
    issueService.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Round-2 hardening: transition blocks ACC field bypass, update detects concurrent before change, and reconcile preserves readback mismatches', async () => {
  const dir = makeTempDir();
  try {
    const configPath = join(dir, 'jira-assistant.json');
    const secretsPath = join(dir, 'jira-assistant.secrets.json');
    const dbPath = join(dir, 'ledger.sqlite');
    const profilePath = join(dir, 'profiles.json');
    const protector = createSecretProtector({ keyPath: secretsPath + '.key', platform: 'darwin' });
    const store = createAccountStore({ path: secretsPath, ...protector });
    const ref = 'cred:44444444-4444-4444-8444-444444444444';
    writeFileSync(configPath, JSON.stringify({
      version: 1, instance: 'https://jira.example.com', projects: ['AI_QC'],
      accounts: [{ uf: 'uf1', credentialRef: ref, enabled: true, projects: ['AI_QC'] }],
    }));
    writeFileSync(profilePath, JSON.stringify({
      version: 1,
      projects: { AI_QC: { acc_field: 'customfield_10100' } },
    }));
    await store.setToken(ref, 'pat-4');

    let currentSummary = 'Original summary';
    const transport = async (url, init = {}) => {
      if (url.endsWith('/myself')) return json({ key: 'uf1', name: 'uf1', active: true });
      if (url.endsWith('/issue') && init.method === 'POST') return json({ id: '4002', key: 'AI_QC-42' }, 201);
      if (url.includes('/issue/AI_QC-42')) {
        // Server returns wrong issuetype & summary on readback
        return json({ id: '4002', key: 'AI_QC-42', fields: { project: { key: 'AI_QC' }, issuetype: { name: 'Bug' }, summary: 'Wrong summary' } });
      }
      if (url.includes('/issue/4001/comment/888') && (init.method ?? 'GET') === 'GET') {
        return json({ id: '888', body: 'Hello', author: { key: 'someone_else' } });
      }
      if (url.includes('/issue/4001/comment') && init.method === 'POST') {
        return json({ id: '888', body: 'Hello', author: { key: 'someone_else' } }, 201);
      }
      if ((url.includes('/issue/AI_QC-40') || url.includes('/issue/4001')) && url.includes('transitions')) {
        return json({ transitions: [{ id: '31', name: 'Close', to: { name: 'Closed' }, fields: { customfield_10100: { required: false } } }] });
      }
      if (url.includes('/issue/AI_QC-40')) {
        return json({
          id: '4001', key: 'AI_QC-40',
          fields: {
            project: { key: 'AI_QC' },
            issuetype: { id: '2', name: 'Task', subtask: false },
            assignee: { key: 'uf1' },
            summary: currentSummary,
            status: { name: 'In Progress' },
            resolution: null,
            customfield_10100: '[{"name":"验收1","checked":true}]',
          },
        });
      }
      return json({}, 404);
    };

    const issueService = createIssueService({ configPath, store, dbPath, transport, profilePath });
    const approveAll = { async ask() { return { answers: [{ id: 'jira-commit', selected: ['确认提交'] }] }; } };

    // 1. transition.fields cannot bypass ACC
    await assert.rejects(
      issueService.previewTransition({ uf: 'uf1', issue: 'AI_QC-40', to: 'Closed', fields: { customfield_10100: '[]' } }),
      (e) => e.code === 'ACC_USE_DEDICATED_ACTION',
    );

    // 2. update detects concurrent modification of `before`
    const updPreview = await issueService.previewUpdate({ uf: 'uf1', issue: 'AI_QC-40', fields: { summary: 'My edit' } });
    currentSummary = 'Someone else edited this';
    const updResult = await issueService.commitBatch(
      { batchId: updPreview.batchId, digest: updPreview.digest },
      { userQuestions: approveAll, exec: { agent: {} } },
    );
    assert.equal(updResult.status, 'paused');
    assert.equal(updResult.rows[0].reason, 'OLD_VALUE_CHANGED');

    // 3. create readback mismatch -> paused, and reconcile MUST NOT downgrade it to completed
    const crPreview = await issueService.previewCreate({ uf: 'uf1', project: 'AI_QC', issueType: 'Task', summary: 'Expected summary' });
    const crResult = await issueService.commitBatch(
      { batchId: crPreview.batchId, digest: crPreview.digest },
      { userQuestions: approveAll, exec: { agent: {} } },
    );
    assert.equal(crResult.status, 'paused');
    assert.equal(crResult.rows[0].reason, 'READBACK_MISMATCH');
    const crReconciled = await issueService.reconcileBatch({ batchId: crPreview.batchId });
    assert.notEqual(crReconciled.status, 'completed');
    assert.equal(crReconciled.rows[0].state, 'needs_reconcile');

    // 4. comment author mismatch -> paused, and reconcile MUST NOT downgrade it to completed
    const cmPreview = await issueService.previewComment({ uf: 'uf1', issue: 'AI_QC-40', body: 'Hello' });
    const cmResult = await issueService.commitBatch(
      { batchId: cmPreview.batchId, digest: cmPreview.digest },
      { userQuestions: approveAll, exec: { agent: {} } },
    );
    assert.equal(cmResult.status, 'paused');
    assert.equal(cmResult.rows[0].reason, 'READBACK_MISMATCH');
    const cmReconciled = await issueService.reconcileBatch({ batchId: cmPreview.batchId });
    assert.notEqual(cmReconciled.status, 'completed');
    assert.equal(cmReconciled.rows[0].state, 'needs_reconcile');

    // 5. Chain transition extras & duplicate ACC names rendered in confirmation detail
    const detail = formatLedgerDetail({
      id: '22222222-2222-4222-8222-222222222222',
      digest: 'b'.repeat(64),
      instance: 'https://jira.example.com',
      expiresAt: Date.now() + 60_000,
      rows: [
        { n: 1, op: 'transition', uf: 'uf1', issue: 'AI_QC-40', fromName: 'Open', toName: 'Closed', path: [{ toName: 'In Progress' }, { toName: 'Closed' }], extras: { customfield_99: 'chainVal' }, payload: null },
        { n: 2, op: 'acc', uf: 'uf1', issue: 'AI_QC-40', before: [{ name: 'Dup', checked: false }, { name: 'Dup', checked: false }], after: [{ name: 'Dup', checked: false }, { name: 'Dup', checked: true }] },
      ],
    });
    assert.ok(detail.includes('chainVal'), 'chain transition extras shown in confirmation detail');
    assert.ok(detail.includes('变更 1 项'), 'duplicate ACC item name change counted accurately');

    issueService.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cascading select child mismatch is caught on both update concurrency check and create readback/reconcile', async () => {
  const dir = makeTempDir();
  try {
    const configPath = join(dir, 'jira-assistant.json');
    const secretsPath = join(dir, 'jira-assistant.secrets.json');
    const dbPath = join(dir, 'ledger.sqlite');
    const profilePath = join(dir, 'nonexistent.profiles.json');
    const protector = createSecretProtector({ keyPath: secretsPath + '.key', platform: 'darwin' });
    const store = createAccountStore({ path: secretsPath, ...protector });
    const ref = 'cred:55555555-5555-4555-8555-555555555555';
    writeFileSync(configPath, JSON.stringify({
      version: 1, instance: 'https://jira.example.com', projects: ['AI_QC'],
      accounts: [{ uf: 'uf1', credentialRef: ref, enabled: true, projects: ['AI_QC'] }],
    }));
    await store.setToken(ref, 'pat-5');

    let cascading = { id: '10', value: 'Parent', child: { id: '101', value: 'Child A' } };
    const transport = async (url, init = {}) => {
      if (url.endsWith('/myself')) return json({ key: 'uf1', name: 'uf1', active: true });
      if (url.endsWith('/issue') && init.method === 'POST') return json({ id: '5002', key: 'AI_QC-52' }, 201);
      if (url.includes('/issue/AI_QC-52')) {
        return json({
          id: '5002', key: 'AI_QC-52',
          fields: { project: { key: 'AI_QC' }, issuetype: { name: 'Task' }, summary: 'Cascading test',
            customfield_10200: { id: '10', child: { id: '999' } } },
        });
      }
      if (url.includes('/issue/AI_QC-50')) {
        return json({
          id: '5001', key: 'AI_QC-50',
          fields: { project: { key: 'AI_QC' }, issuetype: { id: '2', name: 'Task', subtask: false }, assignee: { key: 'uf1' },
            summary: 'Cascading update', status: { name: 'Open' }, resolution: null, customfield_10200: cascading },
        });
      }
      return json({}, 404);
    };

    const issueService = createIssueService({ configPath, store, dbPath, transport, profilePath });
    const approveAll = { async ask() { return { answers: [{ id: 'jira-commit', selected: ['确认提交'] }] }; } };

    // Update concurrency check catches child option change even when parent id matches
    const upd = await issueService.previewUpdate({ uf: 'uf1', issue: 'AI_QC-50', fields: { customfield_10200: { id: '10', child: { id: '102' } } } });
    cascading = { id: '10', value: 'Parent', child: { id: '103', value: 'Child C' } };
    const updRes = await issueService.commitBatch({ batchId: upd.batchId, digest: upd.digest }, { userQuestions: approveAll, exec: { agent: {} } });
    assert.equal(updRes.status, 'paused');
    assert.equal(updRes.rows[0].reason, 'OLD_VALUE_CHANGED');

    // Create readback & reconcile catch cascading child mismatch
    const cr = await issueService.previewCreate({
      uf: 'uf1', project: 'AI_QC', issueType: 'Task', summary: 'Cascading test',
      fields: { customfield_10200: { id: '10', child: { id: '102' } } },
    });
    const crRes = await issueService.commitBatch({ batchId: cr.batchId, digest: cr.digest }, { userQuestions: approveAll, exec: { agent: {} } });
    assert.equal(crRes.status, 'paused');
    assert.equal(crRes.rows[0].reason, 'READBACK_MISMATCH');
    const crRec = await issueService.reconcileBatch({ batchId: cr.batchId });
    assert.notEqual(crRec.status, 'completed');
    assert.equal(crRec.rows[0].state, 'needs_reconcile');
    issueService.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

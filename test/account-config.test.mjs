import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountConfigError, createAccountConfig } from '../src/account-config.mjs';

const instance = 'https://jira-qa.invalid';
const refA = 'cred:00000000-0000-4000-8000-000000000001';
const refB = 'cred:00000000-0000-4000-8000-000000000002';
const refR = 'cred:00000000-0000-4000-8000-000000000003';
const refNew = 'cred:00000000-0000-4000-8000-000000000004';
const evidence = { isolated: true, envFallback: false, immutableReferences: true };
const rejects = (promise, code) => assert.rejects(promise, { name: 'AccountConfigError', code, message: code });
const throws = (fn, code) => assert.throws(fn, { name: 'AccountConfigError', code, message: code });
const deferred = () => {
  let fulfill;
  const promise = new Promise((resolve) => { fulfill = resolve; });
  return { promise, fulfill };
};
function fixture() {
  // All providers are offline fakes; the map contains identity labels, never secrets.
  const identities = new Map([[refA, 'QA-A'], [refB, 'QA-B'], [refR, 'QA-READER'], [refNew, 'QA-A']]);
  const logs = [];
  const control = {
    time: 1_000,
    has: ({ ref }) => identities.has(ref),
    identity: ({ ref }) => identities.get(ref),
    readOnly: ({ ref }) => ref === refR,
    projectAccess: ({ uf, project }) => (uf === 'QA-A' && project === 'DEMO') ||
      (uf === 'QA-B' && project === 'DEMO2') || uf === 'QA-READER',
  };
  const logged = (name) => (args) => {
    assert.ok(Object.isFrozen(args));
    logs.push([name, args]);
    return control[name](args);
  };
  const store = { has: logged('has') };
  const policy = { approvedInstance: instance, approvedProjects: ['DEMO', 'DEMO2', 'THIRD'],
    credentialStore: store, approveStore: (candidate, ctx) => candidate === store && ctx.instance === instance && evidence,
    checks: { identity: logged('identity'), readOnly: logged('readOnly'), projectAccess: logged('projectAccess') },
    now: () => control.time, validationTtlMs: 100 };
  return { policy, control, logs };
}
function open() {
  const f = fixture();
  const svc = createAccountConfig(f.policy);
  const rev = () => svc.snapshot().revision;
  const dto = (data = {}) => ({ expectedRevision: rev(), ...data });
  svc.setScope(dto({ instance, projects: ['DEMO', 'DEMO2'] }));
  const add = (extra = {}) => svc.addAccount(dto({ instance, uf: 'QA-A', kind: 'write', ref: refA, projects: ['DEMO'], ...extra }));
  const identity = (uf = 'QA-A') => svc.validateIdentity(dto({ uf }));
  const project = (uf = 'QA-A', p = 'DEMO') => svc.validateProject(dto({ uf, project: p }));
  const readerProof = () => svc.validateReadOnly(dto({ uf: 'QA-READER' }));
  const resolve = (extra = {}) => svc.resolve(dto({ instance, uf: 'QA-A', kind: 'write', project: 'DEMO', ...extra }));
  return { ...f, svc, rev, dto, add, identity, project, readerProof, resolve };
}

test('composition denies absent, self-declared, ENV-backed or non-immutable stores', () => {
  const { policy } = fixture();
  for (const delta of [
    { credentialStore: undefined }, { credentialStore: { ...evidence, has: () => true } },
    { approveStore: undefined }, { approveStore: () => true }, { approveStore: async () => evidence },
    { approveStore: () => Object.create(evidence) },
    { approveStore: async () => { throw new Error('synthetic async failure'); } },
    { approveStore: () => ({ ...evidence, envFallback: true }) },
    { approveStore: () => ({ ...evidence, isolated: false }) },
    { approveStore: () => ({ ...evidence, immutableReferences: false }) },
    { approveStore: () => { throw new Error('synthetic store detail'); } },
  ]) throws(() => createAccountConfig({ ...policy, ...delta }), 'STORE_NOT_APPROVED');
  throws(() => createAccountConfig({ ...policy, checks: { ...policy.checks, readOnly: undefined } }), 'CHECKS_REQUIRED');
});

test('approved HTTPS instance is a fixed verbatim literal; scope cannot exceed Host policy', async () => {
  const { svc, dto, add, policy, logs } = open();
  for (const variant of ['http://jira-qa.invalid', instance + '/', instance + '/rest', instance + '?x=1',
    instance + '#x', instance + ':443', ' https://jira-qa.invalid', 'https://jira-qa.invalid.',
    'https://JIRA-QA.invalid', 'https://operator@jira-qa.invalid', 'https://jira-else.invalid']) {
    throws(() => svc.setScope(dto({ instance: variant, projects: ['DEMO'] })), 'INSTANCE_NOT_APPROVED');
    await rejects(add({ instance: variant }), 'INSTANCE_NOT_APPROVED');
    if (variant !== 'https://jira-else.invalid') {
      throws(() => createAccountConfig({ ...policy, approvedInstance: variant }), 'INVALID_APPROVED_INSTANCE');
    }
  }
  for (const projects of [['OUT'], ['DEMO2', 'DEMO2'], ['DEMO\n'], Array(1)]) {
    throws(() => svc.setScope(dto({ instance, projects })), 'INVALID_PROJECT_SCOPE');
  }
  await rejects(add({ projects: ['THIRD'] }), 'INVALID_PROJECT_SCOPE');
  await rejects(add({ token: 'synthetic-extra-field' }), 'INVALID_INPUT');
  await rejects(add({ ref: 'synthetic-not-a-reference' }), 'INVALID_REFERENCE');
  assert.deepEqual(logs, []);
  svc.setScope(dto({ instance, projects: ['THIRD'] }));
  await add({ projects: ['THIRD'] });
  assert.deepEqual(svc.snapshot().accounts[0].projects, ['THIRD']);
});

test('identity and project checks are separate and scoped per writer; malformed proof is denied', async () => {
  const { svc, control, logs, dto, add, identity, project, resolve } = open();
  await add({ projects: ['DEMO', 'DEMO2'] });
  await add({ uf: 'QA-B', ref: refB, projects: ['DEMO2'] });
  await rejects(project(), 'IDENTITY_NOT_VERIFIED');
  control.identity = () => 'QA-B';
  await rejects(identity(), 'IDENTITY_MISMATCH');
  control.identity = ({ ref }) => ref === refA ? 'QA-A' : 'QA-B';
  await identity();
  await rejects(resolve(), 'PROJECT_NOT_VERIFIED');
  await rejects(project('QA-A', 'DEMO2'), 'PROJECT_ACCESS_DENIED');
  const policyCheck = control.projectAccess;
  control.projectAccess = () => ({ allowed: true });
  await rejects(project(), 'PROJECT_ACCESS_DENIED');
  control.projectAccess = policyCheck;
  await project();
  await identity('QA-B');
  await project('QA-B', 'DEMO2');
  assert.equal((await resolve()).ref, refA);
  assert.equal((await resolve({ uf: 'QA-B', project: 'DEMO2' })).ref, refB);
  await rejects(resolve({ uf: 'QA-B' }), 'PROJECT_SCOPE_DENIED');
  await rejects(resolve({ uf: 'QA-A', project: 'DEMO2' }), 'PROJECT_NOT_VERIFIED');
  await rejects(resolve({ uf: ' QA-A' }), 'INVALID_UF');
  await rejects(resolve({ uf: 'qa-a' }), 'ACCOUNT_NOT_ACTIVE');
  await rejects(resolve({ uf: 'UNKNOWN' }), 'ACCOUNT_NOT_ACTIVE');
  assert.deepEqual(logs.find(([type]) => type === 'identity')[1], { instance, ref: refA });
  assert.deepEqual(logs.filter(([type]) => type === 'projectAccess').at(-1)[1],
    { instance, ref: refB, uf: 'QA-B', project: 'DEMO2', mode: 'write' });
  const view = svc.snapshot();
  assert.ok(!JSON.stringify(view).includes('cred:'));
  view.projects.length = 0;
  view.accounts[0].projects.length = 0;
  view.accounts[0].verifiedProjects.length = 0;
  assert.equal((await resolve()).ref, refA);
  await rejects(svc.validateReadOnly(dto({ uf: 'QA-A' })), 'NOT_READER');
});

test('read account is independent by UF, reference, kind and positive read-only proof', async () => {
  const { svc, logs, control, add, identity, project, readerProof, resolve } = open();
  await add();
  await rejects(add({ uf: 'qa-a', kind: 'read', ref: refR }), 'UF_ALREADY_CONFIGURED');
  await rejects(add({ uf: 'QA-READER', kind: 'read', ref: refA }), 'REFERENCE_ALREADY_USED');
  await add({ uf: 'QA-READER', kind: 'read', ref: refR });
  await rejects(add({ uf: 'QA-OTHER', kind: 'read', ref: refB }), 'READER_ALREADY_CONFIGURED');
  await rejects(add({ uf: 'QA-OTHER', ref: refR }), 'REFERENCE_ALREADY_USED');
  await rejects(readerProof(), 'IDENTITY_NOT_VERIFIED');
  await identity('QA-READER');
  const reader = { uf: 'QA-READER', kind: 'read' };
  await rejects(resolve(reader), 'READ_ONLY_NOT_VERIFIED');
  await rejects(project('QA-READER'), 'READ_ONLY_NOT_VERIFIED');
  control.readOnly = () => ({ readOnly: true });
  await rejects(readerProof(), 'READ_ONLY_NOT_PROVEN');
  control.readOnly = () => true;
  await readerProof();
  await rejects(resolve(reader), 'PROJECT_NOT_VERIFIED');
  await project('QA-READER');
  assert.equal((await resolve(reader)).ref, refR);
  assert.deepEqual(logs.find(([type]) => type === 'readOnly')[1], { instance, ref: refR, uf: 'QA-READER' });
  assert.deepEqual(logs.find(([type]) => type === 'projectAccess')[1],
    { instance, ref: refR, uf: 'QA-READER', project: 'DEMO', mode: 'read' });
  await rejects(resolve({ uf: 'QA-READER' }), 'ACCOUNT_KIND_MISMATCH');
  await rejects(resolve({ kind: 'read' }), 'ACCOUNT_KIND_MISMATCH');
  control.readOnly = () => false;
  await rejects(readerProof(), 'READ_ONLY_NOT_PROVEN');
  await rejects(resolve(reader), 'READ_ONLY_NOT_VERIFIED');
  assert.deepEqual(svc.snapshot().accounts[1].verifiedProjects, []);
});

test('rotation and disable use CAS; old references and proof cannot be reused', async () => {
  const { svc, control, rev, dto, add, identity, project, resolve } = open();
  await add();
  const stale = rev();
  await identity();
  await project();
  await rejects(svc.rotate({ expectedRevision: stale, uf: 'QA-A', ref: refNew }), 'STALE_REVISION');
  throws(() => svc.disable({ expectedRevision: stale, uf: 'QA-A' }), 'STALE_REVISION');
  const available = control.has;
  control.has = ({ ref }) => ref === refA;
  await rejects(svc.rotate(dto({ uf: 'QA-A', ref: refNew })), 'REFERENCE_UNAVAILABLE');
  assert.equal((await resolve()).ref, refA);
  control.has = available;
  await svc.rotate(dto({ uf: 'QA-A', ref: refNew }));
  await rejects(resolve(), 'IDENTITY_NOT_VERIFIED');
  await rejects(svc.rotate(dto({ uf: 'QA-A', ref: refA })), 'REFERENCE_ALREADY_USED');
  await rejects(add({ uf: 'QA-OTHER', ref: refA }), 'REFERENCE_ALREADY_USED');
  await identity();
  await project();
  assert.equal((await resolve()).ref, refNew);
  svc.disable(dto({ uf: 'QA-A' }));
  await rejects(resolve(), 'ACCOUNT_NOT_ACTIVE');
  await rejects(identity(), 'ACCOUNT_NOT_ACTIVE');
  await rejects(add(), 'UF_ALREADY_CONFIGURED');
  await rejects(svc.rotate(dto({ uf: 'QA-A', ref: refNew })), 'REFERENCE_ALREADY_USED');
  await svc.rotate(dto({ uf: 'QA-A', ref: refB }));
  await rejects(resolve(), 'IDENTITY_NOT_VERIFIED');
  await rejects(identity(), 'IDENTITY_MISMATCH');
});

test('scope edits invalidate evidence and widening cannot revive a trimmed grant', async () => {
  const { svc, dto, add, identity, project, resolve } = open();
  await add({ projects: ['DEMO', 'DEMO2'] });
  await identity();
  await project();
  svc.setAccountScope(dto({ uf: 'QA-A', projects: ['DEMO', 'DEMO2'] }));
  await rejects(resolve(), 'IDENTITY_NOT_VERIFIED');
  await identity();
  await project();
  svc.setScope(dto({ instance, projects: ['DEMO2'] }));
  await rejects(resolve(), 'PROJECT_SCOPE_DENIED');
  svc.setScope(dto({ instance, projects: ['DEMO', 'DEMO2'] }));
  await rejects(resolve(), 'PROJECT_SCOPE_DENIED');
  assert.deepEqual(svc.snapshot().accounts[0].projects, ['DEMO2']);
});

test('validation expires, cannot outlive identity, and invalid clocks fail closed', async () => {
  const { control, svc, add, identity, project, resolve } = open();
  await add();
  await identity();
  control.time = 1_090;
  await project();
  control.time = 1_099;
  assert.equal((await resolve()).ref, refA);
  control.time = 1_001;
  await rejects(resolve(), 'INVALID_CLOCK');
  assert.equal(svc.snapshot().accounts[0].identityVerified, false);
  control.time = 1_100;
  await rejects(resolve(), 'IDENTITY_NOT_VERIFIED');
  assert.deepEqual(svc.snapshot().accounts[0].verifiedProjects, []);
  const gate = deferred();
  control.identity = () => gate.promise;
  const pending = identity();
  control.time = 1_200;
  gate.fulfill('QA-A');
  await rejects(pending, 'VALIDATION_EXPIRED');
});

test('failed recheck invalidates prior proof and adapter errors are redacted', async () => {
  const { control, add, identity, project, resolve } = open();
  await add();
  await identity();
  await project();
  control.projectAccess = () => { throw new Error('synthetic internal detail'); };
  const pending = project();
  await rejects(resolve(), 'PROJECT_NOT_VERIFIED');
  await assert.rejects(pending, (err) => err instanceof AccountConfigError &&
    err.code === 'PROJECT_CHECK_FAILED' && err.message === err.code && !('cause' in err));
  control.projectAccess = () => true;
  await project();
  control.has = () => 'true';
  await rejects(resolve(), 'REFERENCE_UNAVAILABLE');
  control.has = () => { throw new Error('synthetic backend detail'); };
  await rejects(resolve(), 'STORE_UNAVAILABLE');
});

test('an in-flight identity result cannot validate a credential after rotation', async () => {
  const { svc, control, dto, add, identity, resolve } = open();
  await add();
  const gate = deferred();
  const invoked = deferred();
  control.identity = () => { invoked.fulfill(); return gate.promise; };
  const inflight = identity();
  await invoked.promise;
  await svc.rotate(dto({ uf: 'QA-A', ref: refNew }));
  gate.fulfill('QA-A');
  await rejects(inflight, 'STALE_REVISION');
  await rejects(resolve(), 'IDENTITY_NOT_VERIFIED');
});

test('a validation result after scope edit and a resolution after disable fail CAS', async () => {
  const { svc, control, dto, add, identity, project, resolve } = open();
  await add();
  await identity();
  const gate = deferred();
  const invoked = deferred();
  control.projectAccess = () => { invoked.fulfill(); return gate.promise; };
  const inflight = project();
  await invoked.promise;
  svc.setAccountScope(dto({ uf: 'QA-A', projects: ['DEMO'] }));
  gate.fulfill(true);
  await rejects(inflight, 'STALE_REVISION');
  await identity();
  await project();
  const storeGate = deferred();
  control.has = () => storeGate.promise;
  const resolving = resolve();
  svc.disable(dto({ uf: 'QA-A' }));
  storeGate.fulfill(true);
  await rejects(resolving, 'STALE_REVISION');
});

test('concurrent mutations cannot both commit against the same revision', async () => {
  const { svc, control, add } = open();
  const gate = deferred();
  control.has = () => gate.promise;
  const first = add();
  const second = add({ uf: 'QA-B', ref: refB });
  gate.fulfill(true);
  const results = await Promise.allSettled([first, second]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.code, 'STALE_REVISION');
  assert.deepEqual(svc.snapshot().accounts.map(({ uf }) => uf), ['QA-A']);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyAccount } from '../src/account-verify.mjs';

const INSTANCE = 'https://jira-test.invalid/Jira';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const me = { key: 'uf1', name: 'Zhang San', active: true };
function rig(handle) {
  const calls = [];
  const transport = async (url, init) => {
    calls.push({ url, authorization: init.headers.Authorization, redirect: init.redirect });
    return handle(url, init) ?? json(me);
  };
  return { calls, transport };
}
const run = (transport, token = 'abc123') => verifyAccount({ instance: INSTANCE, uf: 'uf1', token, projects: ['TEST', 'OTHER'], transport });

test('Jira Data Center identity: the UF matches the login name ignoring case while /myself key is an opaque JIRAUSER id', async () => {
  const dc = { key: 'JIRAUSER10100', name: 'UF1', active: true };
  const { calls, transport } = rig((url) => {
    if (url.endsWith('/project/TEST')) return json({ key: 'TEST', id: '110' });
    if (url.endsWith('/project/OTHER')) return json({ key: 'OTHER', id: '111' });
    if (url.includes('mypermissions')) return json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: true } } });
    return url.endsWith('/myself') ? json(dc) : undefined;
  });
  const result = await run(transport);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.projects, { TEST: true, OTHER: true });
  const wrongUser = rig((url) => url.endsWith('/myself') ? json({ ...dc, name: 'uf2' }) : undefined);
  const failed = await run(wrongUser.transport);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'IDENTITY_MISMATCH');
});

test('a personal access token is verified with Bearer and every project is probed', async () => {
  const { calls, transport } = rig((url) => {
    if (url.endsWith('/project/TEST')) return json({ key: 'TEST', id: '110' });
    if (url.endsWith('/project/OTHER')) return json({ key: 'OTHER', id: '111' });
    if (url.includes('mypermissions')) return json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: url.includes('projectId=110') } } });
    return undefined;
  });
  const result = await run(transport);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.projects, { TEST: true, OTHER: false });
  assert.ok(calls.every((call) => call.authorization === 'Bearer abc123' && call.redirect === 'manual'));
  assert.equal(calls[0].url, INSTANCE + '/rest/api/2/myself');
  assert.ok(calls.every(({ url }) => url.startsWith(INSTANCE + '/rest/api/2/')));
  assert.doesNotMatch(JSON.stringify(result), /abc123/);
});

test('a password falls back to Basic only after the token scheme is rejected', async () => {
  let myself = 0;
  const { calls, transport } = rig((url) => url.endsWith('/myself') && myself++ === 0 ? new Response('', { status: 401 }) : undefined);
  const result = await run(transport);
  assert.equal(result.status, 'ok');
  assert.equal(calls[0].authorization, 'Bearer abc123');
  assert.equal(calls[1].authorization, 'Basic ' + Buffer.from('uf1:abc123').toString('base64'));
  const projects = rig((url) => url.endsWith('/project/TEST') ? json({ key: 'TEST', id: '110' }) : url.endsWith('/project/OTHER') ? json({ key: 'OTHER', id: '111' })
    : url.includes('mypermissions') ? json({ permissions: { BROWSE_PROJECTS: { key: 'BROWSE_PROJECTS', havePermission: true } } }) : undefined);
  const direct = await run(projects.transport, 'p@ss word');
  assert.equal(direct.status, 'ok');
  assert.deepEqual(direct.projects, { TEST: true, OTHER: true });
  assert.ok(projects.calls.every((call) => call.authorization === 'Basic ' + Buffer.from('uf1:p@ss word').toString('base64')));

});

test('mismatched identity, rejected credentials and unreachable servers fail with distinct reasons', async () => {
  const outcome = async (handle, token = 'abc123') => { const { transport } = rig(handle); const result = await run(transport, token); return result; };
  const expect = (result, status, reason) => { assert.equal(result.status, status); assert.equal(result.reason, reason); assert.ok(Number.isSafeInteger(result.at)); };
  expect(await outcome(() => json({ ...me, key: 'someone-else' })), 'failed', 'IDENTITY_MISMATCH');
  expect(await outcome(() => json({ ...me, active: false })), 'failed', 'IDENTITY_MISMATCH');
  const rejected = rig(() => new Response('', { status: 401 }));
  expect(await run(rejected.transport), 'failed', 'AUTH_REJECTED');
  assert.equal(rejected.calls.length, 2, 'both schemes tried once');
  expect(await outcome(() => { throw new Error('ECONNREFUSED'); }), 'failed', 'UNREACHABLE');
  expect(await outcome(() => new Response(null, { status: 302, headers: { location: 'https://evil.invalid/' } })), 'failed', 'UNREACHABLE');
  const partial = rig((url) => { if (url.includes('/project/')) throw new Error('ECONNRESET'); return undefined; });
  const partialResult = await run(partial.transport);
  assert.equal(partialResult.status, 'ok');
  assert.deepEqual(partialResult.projects, { TEST: null, OTHER: null }, 'a probe that could not run is unknown, not denied');
});

test('a later Basic rejection does not mask an identity mismatch from Bearer', async () => {
  for (const [user, status] of [[{ ...me, key: 'someone-else' }, 401], [{ ...me, active: false }, 403]]) {
    const { calls, transport } = rig((_url, init) => init.headers.Authorization.startsWith('Bearer ')
      ? json(user) : new Response(null, { status }));
    assert.equal((await run(transport)).reason, 'IDENTITY_MISMATCH');
    assert.deepEqual(calls.map(({ url }) => url), Array(2).fill(INSTANCE + '/rest/api/2/myself'));
  }
});

test('Basic can still verify the exact identity after a Bearer mismatch', async () => {
  const { transport } = rig((_url, init) => init.headers.Authorization.startsWith('Bearer ')
    ? json({ ...me, key: 'someone-else' }) : json(me));
  assert.equal((await run(transport)).status, 'ok');
});

test('HTTP 404 at the configured API is not rejected authentication or a network failure', async () => {
  const { calls, transport } = rig(() => new Response(null, { status: 404 }));
  const result = await run(transport);
  assert.equal(result.reason, 'NOT_JIRA');
  assert.equal(calls.length, 1, 'does not retry credentials or guess an alternate address');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createDpapi } from '../src/windows-dpapi.mjs';

test('the plaintext travels only through stdin, never the command line', async () => {
  const seen = [];
  const spawn = (command, args) => {
    seen.push({ command, args: args.join(' ') });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = Object.assign(new EventEmitter(), { resume() {} }); child.stdin = new EventEmitter();
    child.kill = () => {};
    child.stdin.end = (chunk) => { seen.push({ stdin: Buffer.from(chunk).toString() }); queueMicrotask(() => { child.stdout.emit('data', 'QUJD'); child.emit('close', 0); }); };
    return child;
  };
  assert.equal(await createDpapi({ spawn }).protect('ABC'), 'QUJD');
  assert.equal(await createDpapi({ spawn }).unprotect('QUJD'), 'ABC');
  assert.equal(seen.length, 4);
  assert.ok(seen.filter((entry) => entry.args).every((entry) => !entry.args.includes('ABC')));
  assert.deepEqual(seen[1], { stdin: Buffer.from('ABC').toString('base64') });
  assert.deepEqual(seen[3], { stdin: 'QUJD' }, 'the protected blob is sent as bytes, not as text');
});

test('Windows DPAPI roundtrip through the built-in PowerShell', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const dpapi = createDpapi();
  const token = 'pat-ABCD_123-/=+~中文';
  const protectedText = await dpapi.protect(token).catch((error) => { throw new Error(error.message + ' ' + error.detail); });
  assert.match(protectedText, /^AQAAANCMnd8BFdERjHoAwE\//);
  assert.doesNotMatch(protectedText, /ABCD_123/);
  assert.equal(await dpapi.unprotect(protectedText).catch((error) => { throw new Error(error.message + ' ' + error.detail); }), token);
});

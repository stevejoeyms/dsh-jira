import { spawn } from 'node:child_process';

// Windows Data Protection API scoped to the current OS user, reached through the
// built-in Windows PowerShell. The plaintext travels only over stdin, never the
// command line, so it does not appear in process listings or logs.
const SCRIPT = (method) => "Add-Type -AssemblyName System.Security; " +
  "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
  "$r=[System.Security.Cryptography.ProtectedData]::" + method + "($b,$null,'CurrentUser'); " +
  "[Console]::Out.Write([Convert]::ToBase64String($r))";

// stdin carries transport-base64 of the exact bytes the operation needs: the
// UTF-8 plaintext for Protect, the protected blob for Unprotect.
function run(method, bytes, spawnImpl, platform) {
  return new Promise((resolve, reject) => {
    const finish = (ok) => { if (done) return; done = true; clearTimeout(timer); ok ? resolve(out.trim()) : reject(Object.assign(new Error('DPAPI_UNAVAILABLE'), { detail: errors.trim().slice(-300) })); };
    let out = '', errors = '', done = false, child;
    const timer = setTimeout(() => { child?.kill(); finish(false); }, 20000);
    if (platform !== 'win32') { finish(false); return; }
    try { child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT(method)],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch { finish(false); return; }
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0 && out.length > 0));
    child.stdin.on('error', () => {});
    child.stdin.end(bytes.toString('base64'));
  });
}

export function createDpapi({ spawn: spawnImpl = spawn, platform = spawnImpl === spawn ? process.platform : 'win32' } = {}) {
  return Object.freeze({
    protect: (text) => run('Protect', Buffer.from(text, 'utf8'), spawnImpl, platform),
    unprotect: async (text) => Buffer.from(await run('Unprotect', Buffer.from(text, 'base64'), spawnImpl, platform), 'base64').toString('utf8'),
  });
}

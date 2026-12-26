import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createDpapi } from './windows-dpapi.mjs';

// Cross-platform token protector with explicit key-source tagging:
// - `aes256gcm:dsh:v1:`  -> 32-byte master key in DSH native `ctx.credentials`
// - `aes256gcm:file:v1:` -> 32-byte master key in mode-0600 local key file
// - Legacy base64 blob   -> Windows DPAPI (CurrentUser)
// Decryption routes strictly by prefix and NEVER creates a replacement key.

const PREFIX_DSH = 'aes256gcm:dsh:v1:';
const PREFIX_FILE = 'aes256gcm:file:v1:';
const CRED_KEY = 'jira-assistant/master-key';

function encryptWithKey(prefix, plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return prefix + iv.toString('base64') + ':' + tag.toString('base64') + ':' + encrypted.toString('base64');
}

function decryptWithKey(prefix, blob, key) {
  if (typeof blob !== 'string' || !blob.startsWith(prefix)) throw new Error('DPAPI_UNAVAILABLE');
  const parts = blob.slice(prefix.length).split(':');
  if (parts.length !== 3) throw new Error('DPAPI_UNAVAILABLE');
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

async function readFileKey(keyPath) {
  if (!keyPath) throw new Error('DPAPI_UNAVAILABLE');
  try {
    const raw = (await readFile(keyPath, 'utf8')).trim();
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 32) return buf;
  } catch { /* fall through */ }
  throw new Error('DPAPI_UNAVAILABLE');
}

async function loadOrCreateFileKey(keyPath) {
  if (!keyPath) throw new Error('DPAPI_UNAVAILABLE');
  try { return await readFileKey(keyPath); } catch { /* create below */ }
  await mkdir(dirname(keyPath), { recursive: true });
  const key = randomBytes(32);
  try {
    const handle = await open(keyPath, 'wx', 0o600);
    try {
      await handle.writeFile(key.toString('base64') + '\n', 'utf8');
      await handle.sync();
    } finally {
      await handle.close().catch(() => {});
    }
    return key;
  } catch (error) {
    if (error?.code === 'EEXIST') return readFileKey(keyPath);
    throw new Error('DPAPI_UNAVAILABLE');
  }
}

async function readDshKey(credentials) {
  if (typeof credentials?.readRecord !== 'function') throw new Error('DPAPI_UNAVAILABLE');
  const existing = await credentials.readRecord(CRED_KEY);
  if (existing?.kind === 'api-key' && typeof existing.key === 'string') {
    const buf = Buffer.from(existing.key, 'base64');
    if (buf.length === 32) return buf;
  }
  throw new Error('DPAPI_UNAVAILABLE');
}

async function loadOrCreateDshKey(credentials) {
  if (typeof credentials?.readRecord !== 'function' || typeof credentials?.modifyRecord !== 'function') {
    throw new Error('DPAPI_UNAVAILABLE');
  }
  try { return await readDshKey(credentials); } catch { /* create below */ }
  let resolvedKey = null;
  await credentials.modifyRecord(CRED_KEY, async (current) => {
    if (current?.kind === 'api-key' && typeof current.key === 'string') {
      const buf = Buffer.from(current.key, 'base64');
      if (buf.length === 32) { resolvedKey = buf; return current; }
    }
    resolvedKey = randomBytes(32);
    return { kind: 'api-key', key: resolvedKey.toString('base64') };
  });
  if (resolvedKey) return resolvedKey;
  throw new Error('DPAPI_UNAVAILABLE');
}

export function createSecretProtector({ keyPath, getCredentials, platform = process.platform, dpapi } = {}) {
  const winDpapi = dpapi ?? (platform === 'win32' ? createDpapi() : null);

  return Object.freeze({
    async protect(text) {
      const creds = typeof getCredentials === 'function' ? getCredentials() : null;
      if (creds) {
        const key = await loadOrCreateDshKey(creds);
        return encryptWithKey(PREFIX_DSH, text, key);
      }
      if (platform === 'win32' && winDpapi) {
        return winDpapi.protect(text);
      }
      const key = await loadOrCreateFileKey(keyPath);
      return encryptWithKey(PREFIX_FILE, text, key);
    },
    async unprotect(blob) {
      if (typeof blob !== 'string' || !blob) throw new Error('DPAPI_UNAVAILABLE');
      if (blob.startsWith(PREFIX_DSH)) {
        const creds = typeof getCredentials === 'function' ? getCredentials() : null;
        const key = await readDshKey(creds);
        return decryptWithKey(PREFIX_DSH, blob, key);
      }
      if (blob.startsWith(PREFIX_FILE)) {
        const key = await readFileKey(keyPath);
        return decryptWithKey(PREFIX_FILE, blob, key);
      }
      if (platform === 'win32' && winDpapi) {
        return winDpapi.unprotect(blob);
      }
      throw new Error('DPAPI_UNAVAILABLE');
    },
  });
}

import { open, rename, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadDeploymentConfig, parseDeploymentConfig } from './deployment-config.mjs';

// Only for a single trusted writer in a Host-owned directory. This is not a
// cross-process lock or a secrets store. Keep direct edits out of active deployments.
export function createDeploymentSettings({ path, approvedInstance, approvedProjects }) {
  if (typeof path !== 'string' || !isAbsolute(path) || !Array.isArray(approvedProjects)) throw new Error('SETTINGS_NOT_CONFIGURED');
  const scope = new Set(approvedProjects);
  function enforce(value) {
    if (value.instance !== approvedInstance || !value.projects.every(p => scope.has(p))) throw new Error('SETTINGS_SCOPE_DENIED');
    return value;
  }
  const load = async () => enforce(await loadDeploymentConfig(path));
  const view = config => ({ ...config, accounts:config.accounts.map(({ credentialRef:_, ...a })=>a) });
  let queue = Promise.resolve();
  async function commit(expectedDigest, text, scoped = true) {
    const previous = await (scoped ? load() : loadDeploymentConfig(path));
    if (previous.digest !== expectedDigest) throw new Error('STALE_SETTINGS');
    const parsed = parseDeploymentConfig(typeof text === 'function' ? text(previous) : text);
    const config = scoped ? enforce(parsed) : parsed;
    const { digest:_, ...metadata } = config;
    const temp = path+'.'+randomUUID()+'.tmp';
    let ownsTemp = false;
    try {
      const handle = await open(temp,'wx',0o600);
      ownsTemp = true;
      try { await handle.writeFile(JSON.stringify(metadata)+'\n','utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temp,path);
      ownsTemp = false;
    } catch { throw new Error('SETTINGS_SAVE_FAILED'); }
    finally { if (ownsTemp) await unlink(temp).catch(()=>{}); }
    return view(config);
  }
  function enqueue(expectedDigest, draft, scoped = true) {
    const result = queue.then(()=>commit(expectedDigest,draft,scoped));
    queue = result.catch(()=>{});
    return result;
  }
  return Object.freeze({
    snapshot: async () => view(await load()),
    // Host-only full configuration import; never expose to the browser or model.
    save(expectedDigest,text) {
      if (typeof text !== 'string') return Promise.reject(new Error('INVALID_SETTINGS_EDIT'));
      return enqueue(expectedDigest,text);
    },
    // Administrator edit through the trusted panel: the instance and scope may change,
    // but the request must be based on the current file (digest) and still be a valid configuration.
    replace(expectedDigest, text) {
      if (typeof text !== 'string') return Promise.reject(new Error('INVALID_SETTINGS_EDIT'));
      return enqueue(expectedDigest, text, false);
    },
    // Narrow seam for an authenticated administrator: no credential reference input/output.
    disableAccount(expectedDigest, uf) {
      return enqueue(expectedDigest, previous => {
        if (!previous.accounts.some(a=>a.uf===uf && a.enabled)) throw new Error('ACCOUNT_NOT_ACTIVE');
        const {digest:_, ...metadata} = previous;
        return JSON.stringify({...metadata,accounts:metadata.accounts.map(a=>a.uf===uf ? {...a,enabled:false} : a)});
      });
    },
  });
}

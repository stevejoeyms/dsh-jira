import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

const MAX = 32_768;
const fail = () => { throw new Error('INVALID_JIRA_DEPLOYMENT_CONFIG'); };
const need = value => { if (!value) fail(); };
const keys = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value,k));
const match = (value, re) => typeof value === 'string' && re.exec(value)?.[0] === value;
const uf = /^[A-Za-z0-9_.@-]{1,64}$/;
const project = /^[A-Z][A-Z0-9_]{0,31}$/;
const ref = /^cred:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Jira base address: an HTTP/HTTPS origin plus, when Jira is served under one, its
// deployment path (for example https://portal.example.com/jira or http://jira.corp.local:8080).
// Canonical form only: lowercase host, no default port, trailing slash, dot segment,
// percent-encoding, userinfo, query or fragment. Used by the Host draft and deployment file parser.
const INSTANCE = /^https?:\/\/[A-Za-z0-9.\[\]:-]+(?:\/[A-Za-z0-9._~-]+)*$/;
export const instanceOK = (value) => {
  if (typeof value !== 'string' || value.length > 2048 || !match(value, INSTANCE)) return false;
  try {
    const url = new URL(value);
    return (url.pathname === '/' ? url.origin : url.origin + url.pathname) === value && !url.username && !url.password &&
      !url.hostname.endsWith('.') && !url.hostname.includes('_') &&
      url.pathname.slice(1).split('/').every(segment => segment !== '.' && segment !== '..');
  } catch { return false; }
};

// Metadata only. A valid file grants neither network access nor write authority.
export function parseDeploymentConfig(text) {
  need(typeof text === 'string' && Buffer.byteLength(text) <= MAX);
  let raw; try { raw = JSON.parse(text); } catch { fail(); }
  need(keys(raw,['version','instance','projects','accounts']) && raw.version === 1);
  need(instanceOK(raw.instance));
  const validProjects = list => Array.isArray(list) && list.length >= 1 && list.length <= 100 &&
    new Set(list).size === list.length && list.every(p=>match(p,project));
  need(validProjects(raw.projects) && Array.isArray(raw.accounts) && raw.accounts.length <= 100);
  const users = new Set(), refs = new Set();
  const accounts = raw.accounts.map(a=>{
    // One uniform account model: every entry may read and write its allowed
    // projects. A legacy "kind" from older files is validated and ignored.
    const legacy = keys(a,['uf','kind','credentialRef','enabled','projects']) && ['read','worklog'].includes(a.kind);
    need((legacy || keys(a,['uf','credentialRef','enabled','projects'])) &&
      match(a.uf,uf) && match(a.credentialRef,ref) &&
      !users.has(a.uf.toUpperCase()) && !refs.has(a.credentialRef) &&
      typeof a.enabled === 'boolean' && validProjects(a.projects) && a.projects.every(p=>raw.projects.includes(p)));
    users.add(a.uf.toUpperCase()); refs.add(a.credentialRef);
    return Object.freeze({uf:a.uf,credentialRef:a.credentialRef,enabled:a.enabled,projects:Object.freeze(a.projects)});
  });
  const config = {version:1,instance:raw.instance,projects:Object.freeze(raw.projects),accounts:Object.freeze(accounts)};
  return Object.freeze({...config,digest:createHash('sha256').update(JSON.stringify(config)).digest('hex')});
}

// Only the deployment Host may select this path. Never search profiles or ENV.
export async function loadDeploymentConfig(path) {
  let file;
  try {
    file = await open(path,'r');
    need((await file.stat()).isFile());
    const buffer = Buffer.alloc(MAX+1);
    let count = 0;
    while (count < buffer.length) {
      const {bytesRead} = await file.read(buffer,count,buffer.length-count,count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    need(count <= MAX);
    return parseDeploymentConfig(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,count)));
  } catch { fail(); }
  finally { if (file) await file.close(); }
}

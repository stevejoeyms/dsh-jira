// Host-only: do not expose this factory, its methods, or resolved references to model tools.
// Only an independently reviewed composition root supplies policy and adapters. This module
// does not provision/revoke secrets, perform HTTP, authorize operators, or approve Jira writes.
const UF = /^[A-Za-z0-9_-]{1,64}$/;
const PROJECT = /^[A-Z][A-Z0-9]{0,31}$/;
const REF = /^cred:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value) && !/\s/.test(value);
const keyOf = (uf) => uf.toUpperCase();
const requireThat = (condition, code) => { if (!condition) throw new AccountConfigError(code); };

export class AccountConfigError extends Error {
  constructor(code) {
    super(code);
    this.name = 'AccountConfigError';
    this.code = code;
  }
}

function canonicalHttpsOrigin(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.hostname.endsWith('.');
  } catch { return false; }
}

// Reject extra fields (e.g. Token or caller-provided validation flags) and accessors.
function fields(input, ...names) {
  requireThat(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_INPUT');
  const values = Object.create(null);
  const own = Object.getOwnPropertyDescriptors(input);
  requireThat(Reflect.ownKeys(own).length === names.length, 'INVALID_INPUT');
  for (const name of names) {
    requireThat(Object.hasOwn(own, name) && Object.hasOwn(own[name], 'value'), 'INVALID_INPUT');
    values[name] = own[name].value;
  }
  return values;
}

function projectSet(input, allowed) {
  requireThat(Array.isArray(input) && input.length <= 256, 'INVALID_PROJECT_SCOPE');
  const result = new Set();
  for (let i = 0; i < input.length; i++) {
    const field = Object.getOwnPropertyDescriptor(input, i);
    const project = field && field.value;
    requireThat(matches(PROJECT, project) && !result.has(project) &&
      (!allowed || allowed.has(project)), 'INVALID_PROJECT_SCOPE');
    result.add(project);
  }
  return result;
}

/**
 * approveStore(exactStore, {instance}) is a synchronous, out-of-band Host policy gate;
 * require explicit isolation, no ENV fallback, and immutable per-version references.
 * It must not rely on self-described store flags. No default store/provider is supplied.
 * store.has({instance, ref}) returns strict true for an existing usable reference. The
 * store allocates unique cred:<UUIDv4> references; reference-to-credential mapping must
 * never change or be reissued. There is no secret getter or intake in this service.
 * checks.identity({instance, ref}) returns the authenticated canonical UF, not a claim.
 * checks.readOnly({instance, ref, uf}) attests effective lack of write privilege for
 * the reader (not merely lack of a write check). checks.projectAccess receives those
 * fields plus {project, mode}; 'write' means explicitly allowed worklog delegation,
 * not project visibility. Both checks must return strict true. Adapters must stay on
 * the approved endpoint (including rejecting redirects) and protect secrets themselves.
 *
 * CAS and evidence are process-local. All methods except snapshot require the current
 * expectedRevision; a probe invalidates its prior proof before I/O and publishes only
 * if its revision is still current. A caller should refresh its snapshot after errors.
 * Supply a monotonic millisecond clock if overriding now(), and bound adapter I/O.
 * Failed staging of a new reference does not replace the old one. Use disable() for
 * immediate local cutoff; rotate() requires a fresh reference and fresh checks.
 * Neither operation revokes a remote credential or stops already-dispatched I/O.
 */
export function createAccountConfig({ approvedInstance, approvedProjects, credentialStore,
  approveStore, checks, now = () => Math.floor(performance.now()), validationTtlMs = 300_000 } = {}) {
  requireThat(canonicalHttpsOrigin(approvedInstance), 'INVALID_APPROVED_INSTANCE');
  const approved = projectSet(approvedProjects);
  requireThat(approved.size > 0, 'INVALID_PROJECT_SCOPE');
  requireThat(typeof now === 'function' && Number.isSafeInteger(validationTtlMs) &&
    validationTtlMs > 0 && validationTtlMs <= 600_000, 'INVALID_VALIDATION_POLICY');
  let storeHas;
  try {
    const evidence = typeof approveStore === 'function' && credentialStore &&
      approveStore(credentialStore, Object.freeze({ instance: approvedInstance }));
    if (typeof evidence?.then === 'function') {
      // Reject asynchronous gates without leaving their rejected promise unhandled.
      void Promise.resolve(evidence).catch(() => {});
      throw new AccountConfigError('STORE_NOT_APPROVED');
    }
    const claims = fields(evidence, 'isolated', 'envFallback', 'immutableReferences');
    requireThat(claims.isolated === true && claims.envFallback === false &&
      claims.immutableReferences === true, 'STORE_NOT_APPROVED');
    storeHas = credentialStore.has.bind(credentialStore);
  } catch { throw new AccountConfigError('STORE_NOT_APPROVED'); }
  requireThat(typeof checks?.identity === 'function' && typeof checks.readOnly === 'function' &&
    typeof checks.projectAccess === 'function', 'CHECKS_REQUIRED');
  const checkIdentity = checks.identity.bind(checks);
  const checkReadOnly = checks.readOnly.bind(checks);
  const checkProject = checks.projectAccess.bind(checks);

  let revision = 0;
  let highTime = -1;
  let projects = new Set();
  let reader;
  const accounts = new Map();
  const usedRefs = new Set();
  const advance = () => {
    requireThat(revision < Number.MAX_SAFE_INTEGER, 'REVISION_EXHAUSTED');
    return ++revision;
  };
  const cas = (expected) => requireThat(expected === revision, 'STALE_REVISION');
  const exactInstance = (instance) => requireThat(instance === approvedInstance, 'INSTANCE_NOT_APPROVED');
  function clock() {
    let time;
    try { time = now(); } catch { throw new AccountConfigError('INVALID_CLOCK'); }
    requireThat(Number.isSafeInteger(time) && time >= 0 && time >= highTime &&
      time <= Number.MAX_SAFE_INTEGER - validationTtlMs, 'INVALID_CLOCK');
    highTime = time;
    return time;
  }
  const fresh = (expiresAt, time) => time < expiresAt;
  function active(uf) {
    requireThat(matches(UF, uf), 'INVALID_UF');
    const entry = accounts.get(keyOf(uf));
    requireThat(entry?.uf === uf && entry.enabled, 'ACCOUNT_NOT_ACTIVE');
    return entry;
  }
  function evidenceStatus(entry, time) {
    return {
      uf: entry.uf, kind: entry.kind, enabled: entry.enabled, projects: [...entry.projects],
      identityVerified: entry.enabled && fresh(entry.identityUntil, time),
      ...(entry.kind === 'read' ? { readOnlyVerified: entry.enabled && fresh(entry.readOnlyUntil, time) } : {}),
      verifiedProjects: [...entry.grants].filter(([, until]) => entry.enabled && fresh(until, time)).map(([p]) => p),
    };
  }
  function snapshot() {
    // An invalid clock blocks all use but should not prevent settings/disable or inspection.
    let time = Infinity;
    try { time = clock(); } catch { /* All evidence is displayed as unverified. */ }
    return { revision, instance: approvedInstance, projects: [...projects],
      accounts: [...accounts.values()].map((entry) => evidenceStatus(entry, time)) };
  }
  function resetProof(entry) {
    entry.identityUntil = 0;
    entry.readOnlyUntil = 0;
    entry.grants.clear();
  }
  function setScope(input) {
    const value = fields(input, 'expectedRevision', 'instance', 'projects');
    cas(value.expectedRevision);
    exactInstance(value.instance);
    const next = projectSet(value.projects, approved);
    advance();
    projects = next;
    for (const entry of accounts.values()) {
      entry.projects = new Set([...entry.projects].filter((p) => next.has(p)));
      resetProof(entry);
    }
    return snapshot();
  }
  function request(ref) {
    return Object.freeze({ instance: approvedInstance, ref });
  }
  // Adapter failures never echo response bodies, tokens, references or URLs.
  async function invoke(adapter, args, code, guard) {
    let result;
    try { result = await adapter(args); }
    catch { guard(); throw new AccountConfigError(code); }
    guard();
    return result;
  }
  async function present(ref, guard) {
    requireThat(await invoke(storeHas, request(ref), 'STORE_UNAVAILABLE', guard) === true, 'REFERENCE_UNAVAILABLE');
    guard();
  }
  function newRef(ref) {
    requireThat(matches(REF, ref), 'INVALID_REFERENCE');
    requireThat(!usedRefs.has(ref), 'REFERENCE_ALREADY_USED');
  }
  async function addAccount(input) {
    const { expectedRevision, instance, uf, kind, ref, projects: list } =
      fields(input, 'expectedRevision', 'instance', 'uf', 'kind', 'ref', 'projects');
    cas(expectedRevision);
    exactInstance(instance);
    requireThat(matches(UF, uf), 'INVALID_UF');
    requireThat(kind === 'read' || kind === 'write', 'INVALID_ACCOUNT_KIND');
    const key = keyOf(uf);
    requireThat(!accounts.has(key), 'UF_ALREADY_CONFIGURED');
    requireThat(kind !== 'read' || !reader, 'READER_ALREADY_CONFIGURED');
    newRef(ref);
    const scope = projectSet(list, projects);
    requireThat(scope.size > 0, 'INVALID_PROJECT_SCOPE');
    await present(ref, () => cas(expectedRevision));
    cas(expectedRevision);
    advance();
    const entry = { uf, kind, ref, projects: scope, enabled: true, grants: new Map() };
    resetProof(entry);
    accounts.set(key, entry);
    usedRefs.add(ref);
    if (kind === 'read') reader = entry;
    return snapshot();
  }
  function setAccountScope(input) {
    const { expectedRevision, uf, projects: list } = fields(input, 'expectedRevision', 'uf', 'projects');
    cas(expectedRevision);
    const entry = active(uf);
    const scope = projectSet(list, projects);
    advance();
    entry.projects = scope;
    resetProof(entry);
    return snapshot();
  }
  async function rotate(input) {
    const { expectedRevision, uf, ref } = fields(input, 'expectedRevision', 'uf', 'ref');
    cas(expectedRevision);
    requireThat(matches(UF, uf), 'INVALID_UF');
    const entry = accounts.get(keyOf(uf));
    requireThat(entry?.uf === uf, 'UNKNOWN_ACCOUNT');
    newRef(ref);
    await present(ref, () => cas(expectedRevision));
    cas(expectedRevision);
    advance();
    entry.ref = ref;
    usedRefs.add(ref);
    entry.enabled = true;
    resetProof(entry);
    return snapshot();
  }
  function disable(input) {
    const { expectedRevision, uf } = fields(input, 'expectedRevision', 'uf');
    cas(expectedRevision);
    const entry = active(uf);
    advance();
    entry.enabled = false;
    entry.ref = undefined;
    resetProof(entry);
    return snapshot();
  }
  function needScope(entry, project) {
    requireThat(matches(PROJECT, project) && projects.has(project) && entry.projects.has(project), 'PROJECT_SCOPE_DENIED');
  }
  function needIdentity(entry, time) {
    requireThat(fresh(entry.identityUntil, time), 'IDENTITY_NOT_VERIFIED');
  }
  function needReadOnly(entry, time) {
    requireThat(entry.kind !== 'read' || fresh(entry.readOnlyUntil, time), 'READ_ONLY_NOT_VERIFIED');
  }
  async function probe({ expectedRevision, uf, project }, kind) {
    cas(expectedRevision);
    const entry = active(uf);
    if (kind === 'readOnly') requireThat(entry.kind === 'read', 'NOT_READER');
    if (kind === 'project') needScope(entry, project);
    const startedAt = clock();
    cas(expectedRevision);
    if (kind !== 'identity') needIdentity(entry, startedAt);
    if (kind === 'project') needReadOnly(entry, startedAt);
    const ticket = advance();
    const guard = () => cas(ticket);
    if (kind === 'identity') resetProof(entry);
    if (kind === 'readOnly') {
      entry.readOnlyUntil = 0;
      entry.grants.clear();
    }
    if (kind === 'project') entry.grants.delete(project);

    const { ref } = entry;
    await present(ref, guard);
    guard();
    const args = Object.freeze({ ...request(ref), uf });
    if (kind === 'identity') {
      const observed = await invoke(checkIdentity, request(ref), 'IDENTITY_CHECK_FAILED', guard);
      guard();
      requireThat(observed === uf, 'IDENTITY_MISMATCH');
    } else if (kind === 'readOnly') {
      const result = await invoke(checkReadOnly, args, 'READ_ONLY_CHECK_FAILED', guard);
      guard();
      requireThat(result === true, 'READ_ONLY_NOT_PROVEN');
    } else {
      const result = await invoke(checkProject, Object.freeze({ ...args, project, mode: entry.kind }), 'PROJECT_CHECK_FAILED', guard);
      guard();
      requireThat(result === true, 'PROJECT_ACCESS_DENIED');
    }
    const time = clock();
    guard();
    let until = startedAt + validationTtlMs;
    if (kind !== 'identity') until = Math.min(until, entry.identityUntil);
    if (kind === 'project' && entry.kind === 'read') until = Math.min(until, entry.readOnlyUntil);
    requireThat(fresh(until, time), 'VALIDATION_EXPIRED');
    advance();
    if (kind === 'identity') entry.identityUntil = until;
    else if (kind === 'readOnly') entry.readOnlyUntil = until;
    else entry.grants.set(project, until);
    return snapshot();
  }
  const validateIdentity = (input) => probe(fields(input, 'expectedRevision', 'uf'), 'identity');
  const validateReadOnly = (input) => probe(fields(input, 'expectedRevision', 'uf'), 'readOnly');
  const validateProject = (input) => probe(fields(input, 'expectedRevision', 'uf', 'project'), 'project');

  // For trusted Host consumers only. Resolve just in time and never use it as write approval.
  async function resolve(input) {
    const { expectedRevision, instance, uf, kind, project } =
      fields(input, 'expectedRevision', 'instance', 'uf', 'kind', 'project');
    cas(expectedRevision);
    exactInstance(instance);
    const entry = active(uf);
    requireThat(entry.kind === kind, 'ACCOUNT_KIND_MISMATCH');
    needScope(entry, project);
    const guard = () => {
      cas(expectedRevision);
      const time = clock();
      cas(expectedRevision);
      needIdentity(entry, time);
      needReadOnly(entry, time);
      requireThat(fresh(entry.grants.get(project), time), 'PROJECT_NOT_VERIFIED');
    };
    guard();
    const { ref } = entry;
    await present(ref, guard);
    guard();
    return Object.freeze({ instance: approvedInstance, revision, uf, kind, project, ref });
  }
  return Object.freeze({ snapshot, setScope, addAccount, setAccountScope, rotate, disable,
    validateIdentity, validateReadOnly, validateProject, resolve });
}

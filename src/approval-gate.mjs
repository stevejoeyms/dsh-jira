import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';

function freeze(value) {
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

// This gate is deployable only in an isolated Host. No signing key or browser
// minting code belongs here. The approved broker must attest an authenticated
// decision after rendering all of the passed snapshot, never model text.
export function createApprovalGate({ brokerKey, present, activePolicy, now = Date.now }) {
  const key = createPublicKey(brokerKey);
  if (key.asymmetricKeyType !== 'ed25519' || typeof present !== 'function' || typeof activePolicy !== 'function') throw new Error('INVALID_APPROVAL_BROKER');
  return async function requireDecision({ principal, batchId, host, signal }) {
    const denied = () => { throw new Error('HUMAN_APPROVAL_NOT_VERIFIED'); };
    const interactive = () => !signal?.aborted && activePolicy(principal) === 'ask';
    if (!interactive()) denied();
    const ledger = structuredClone(host.ledger(batchId));
    if (ledger.batchId !== batchId || ledger.operator !== principal.operator || ledger.session !== principal.session ||
        !Array.isArray(ledger.rows) || ledger.rows.length === 0 || !/^[a-f0-9]{64}$/.test(ledger.digest) ||
        !Number.isSafeInteger(ledger.expiresAt) || !Number.isSafeInteger(ledger.configurationVersion) ||
        typeof ledger.instance !== 'string' || now() >= ledger.expiresAt) denied();
    // Match the Host storage contract: digest covers the full serialized snapshot,
    // excluding only the digest field. Never present mismatched display data.
    const { digest, ...snapshot } = ledger;
    if (createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') !== digest) denied();
    const binding = Object.freeze({ version:1, nonce:randomUUID(), batchId, digest:ledger.digest, instance:ledger.instance,
      operator:ledger.operator, session:ledger.session, configurationVersion:ledger.configurationVersion, expiresAt:ledger.expiresAt });
    freeze(ledger);
    const controller = new AbortController();
    let cancel;
    const stopped = new Promise((_, reject) => { cancel = () => { controller.abort(); reject(new Error('HUMAN_APPROVAL_NOT_VERIFIED')); }; });
    const timer = setTimeout(cancel, Math.min(300_000, Math.max(0, binding.expiresAt - now())));
    signal?.addEventListener('abort',cancel,{once:true});
    let payload;
    try {
      if (signal?.aborted) cancel();
      payload = await Promise.race([stopped, Promise.resolve().then(() => {
        if (controller.signal.aborted) denied();
        return present({ binding, ledger, signal:controller.signal });
      })]);
    } catch { denied(); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort',cancel); }
    const decision = payload?.decision;
    if (!interactive() || now() >= binding.expiresAt || !['approve','reject'].includes(decision) ||
        typeof payload?.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(payload.signature)) denied();
    const signed = Buffer.from(JSON.stringify({ ...binding, decision }));
    if (!verify(null,signed,key,Buffer.from(payload.signature,'base64url'))) denied();
    // The Host still owns all binding validation and atomic once-only consumption.
    return host.decide({ batchId, digest:binding.digest, decision });
  };
}

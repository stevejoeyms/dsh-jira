import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { createSettingsBridge } from './settings-bridge.mjs';

export const SERVICE_KEY = 'jiraAssistantSettings';
const OWNER = Object.freeze({ role: 'admin' });
// The TC39 method decorator, applied without decorator syntax (plain ESM, Node >=22.20).
const INITIALIZE = [];

/**
 * Host side of the left-sidebar configuration page. Every public method is a Typert
 * Remote endpoint, so the Desktop Gateway can only reach it from a browser carrier.
 *
 * Caller identity: only a Gateway-derived Context carries `invocation`; plain in-process
 * callers (model tools, other plugins) read undefined and are refused. The owner Peer is
 * the Desktop user's authenticated browser transport. It is transport identity, not a
 * proof of a human click, so this service never grants Jira writes or approvals.
 */
export class JiraAssistantSettings extends TypertRemoteService {
  #bridge;
  constructor(ctx, { settings } = {}) {
    super(ctx, SERVICE_KEY);
    for (const init of INITIALIZE) init.call(this);
    this.#bridge = createSettingsBridge({ settings,
      identifyCaller: () => (this.#isOwnerRemoteCall() ? OWNER : null),
      authorizeAdmin: (principal) => principal === OWNER });
  }
  #isOwnerRemoteCall() {
    return this.ctx?.invocation?.peer?.principal?.kind === 'owner';
  }
  async snapshot() {
    if (!this.ctx.invocation) throw new Error('NOT_REMOTE_CALL');
    return this.#bridge('remote', { action: 'snapshot' });
  }
  async disable(input) {
    if (!this.ctx.invocation) throw new Error('NOT_REMOTE_CALL');
    // Rebuild the message from exactly two fields; never forward a caller object.
    if (!input || typeof input !== 'object' || Object.keys(input).length !== 2 ||
        !Object.hasOwn(input, 'digest') || !Object.hasOwn(input, 'uf')) throw new Error('INVALID_SETTINGS_ACTION');
    return this.#bridge('remote', { action: 'disable', digest: input.digest, uf: input.uf });
  }
}
// Decorate after the class binding exists: the Gateway reads these prototype markers.
for (const name of ['snapshot', 'disable']) {
  Remote(Reflect.get(JiraAssistantSettings.prototype, name), { kind: 'method', name, private: false, static: false,
    addInitializer(fn) { INITIALIZE.push(fn); } });
}

// Transport-neutral handlers for an authenticated Host UI. Do not register as model tools.
export function createSettingsBridge({ settings, identifyCaller, authorizeAdmin }) {
  if (typeof identifyCaller !== 'function' || typeof authorizeAdmin !== 'function') throw new Error('SETTINGS_BRIDGE_NOT_CONFIGURED');
  return async function handle(context, message) {
    try {
      const principal=await identifyCaller(context);
      if (!principal || await authorizeAdmin(principal) !== true) return {ok:false,code:'SETTINGS_ACCESS_DENIED'};
      if (!message || typeof message!=='object' || Array.isArray(message)) return {ok:false,code:'INVALID_SETTINGS_ACTION'};
      const keys=Object.keys(message);
      if (message.action==='snapshot' && keys.length===1) return {ok:true,data:await settings.snapshot()};
      if (message.action==='disable' && keys.length===3 && Object.hasOwn(message,'digest') && Object.hasOwn(message,'uf') &&
          typeof message.digest==='string' && message.digest.length===64 && /^[a-f0-9]+$/.test(message.digest) &&
          typeof message.uf==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(message.uf) && !/\s/.test(message.uf)) {
        return {ok:true,data:await settings.disableAccount(message.digest,message.uf)};
      }
      return {ok:false,code:'INVALID_SETTINGS_ACTION'};
    } catch(error) {
      return {ok:false,code:['STALE_SETTINGS','ACCOUNT_NOT_ACTIVE'].includes(error?.message) ? error.message : 'SETTINGS_UNAVAILABLE'};
    }
  };
}

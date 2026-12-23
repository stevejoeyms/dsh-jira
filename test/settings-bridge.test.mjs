import test from 'node:test';
import assert from 'node:assert/strict';
import {createSettingsBridge} from '../src/settings-bridge.mjs';

test('only authenticated admins can read or disable, no import or credential payloads',async()=>{
  const trusted={};const calls=[];const digest='a'.repeat(64);
  const bridge=createSettingsBridge({identifyCaller:context=>context===trusted?{role:'admin'}:null,
    authorizeAdmin:p=>p.role==='admin',settings:{snapshot:async()=>({digest,accounts:[]}),
      disableAccount:async(...args)=>{calls.push(args);return {accounts:[]};}}});
  assert.deepEqual(await bridge({role:'admin'},{action:'disable',digest,uf:'demo'}),{ok:false,code:'SETTINGS_ACCESS_DENIED'});
  for(const msg of [{action:'save',text:'{}'},{action:'disable',digest,uf:'demo',token:'synthetic'},
    {action:'snapshot',principal:{role:'admin'}}]) assert.deepEqual(await bridge(trusted,msg),{ok:false,code:'INVALID_SETTINGS_ACTION'});
  assert.deepEqual(calls,[]);
  assert.deepEqual(await bridge(trusted,{action:'snapshot'}),{ok:true,data:{digest,accounts:[]}});
  assert.equal((await bridge(trusted,{action:'disable',digest,uf:'demo'})).ok,true);
  assert.deepEqual(calls,[[digest,'demo']]);
});

test('bridge does not pass raw backend errors to clients',async()=>{
  const bridge=createSettingsBridge({identifyCaller:()=>({}),authorizeAdmin:()=>true,
    settings:{snapshot:()=>{throw new Error('synthetic internal detail');}}});
  assert.deepEqual(await bridge({}, {action:'snapshot'}),{ok:false,code:'SETTINGS_UNAVAILABLE'});
});

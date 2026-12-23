import { defineTool } from '@deepseek-ai/dsh-tools';
import { createConfigEndpoint } from './src/config-endpoint.mjs';
import { createAccountStore } from './src/account-store.mjs';
import { createDpapi } from './src/windows-dpapi.mjs';
import { verifyAccount } from './src/account-verify.mjs';
import { createWorklogService, WorklogError } from './src/worklog-service.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'jira-assistant';
export const inject = ['tools'];

const ROUTE = '/jira-assistant/config';
const MAX_BODY = 65_536;
const STATUS = { FORBIDDEN: 403, CROSS_SITE_REQUEST: 403, INVALID_REQUEST: 400, INVALID_SETTINGS: 400, INVALID_JSON: 400, STALE_SETTINGS: 409,
  ACCOUNT_NOT_FOUND: 404, TOKEN_MISSING: 409, NO_CONFIG_PATH: 409, REQUEST_TOO_LARGE: 413, CONFIG_UNREADABLE: 409,
  SECRETS_UNAVAILABLE: 500, STORE_UNREADABLE: 500, STORE_CORRUPT: 500 };

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
// onOverflow runs synchronously while the body is still arriving, so the refusal
// is written before the connection is closed.
function readJson(req, onOverflow) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { req.removeAllListeners('data'); onOverflow(); reject(new Error('REQUEST_TOO_LARGE')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('INVALID_JSON')); }
    });
    req.on('error', reject);
  });
}

export function apply(ctx, config = {}) {
  // Default locations for local Desktop use; the profile row may override them.
  // Tokens are protected for the current OS user and never pass through the model.
  const configPath = config?.configPath ?? join(homedir(), '.dsh', 'jira-assistant.json');
  const secretsPath = config?.secretsPath ?? configPath.replace(/\.json$/i, '') + '.secrets.json';
  const dbPath = config?.dbPath ?? configPath.replace(/\.json$/i, '') + '.ledger.sqlite';
  const store = config?.store ?? createAccountStore({ path: secretsPath, ...createDpapi() });
  const verify = (input) => verifyAccount({ ...input, transport: (url, init) => fetch(url, init) });
  const endpoint = createConfigEndpoint({ configPath, store, verify });

  const service = createWorklogService({ configPath, store, dbPath,
    transport: config?.transport ?? ((url, init) => fetch(url, init)),
    now: config?.now ?? Date.now,
    ...(config?.ttlMs ? { ttlMs: config.ttlMs } : {}) });
  const approvalService = () => { try { return ctx.get?.('approval'); } catch { return undefined; } };
  const ERROR_HINTS = {
    TOKEN_MISSING: '该账号还没保存令牌，请在左侧「Jira 助手」的账号配置里填写并验证。',
    NO_ACCOUNT_FOR_PROJECT: '该项目没有启用中的账号，请在「Jira 助手」里添加并启用账号。',
    AUTH_REJECTED: 'Jira 拒绝了这个令牌，请确认保存的是 Jira 个人访问令牌（PAT）并重新验证。',
    UNREACHABLE: '无法连接 Jira，请检查网络和「Jira 助手」里的连接地址。',
    NOT_JIRA: '配置的地址不像 Jira REST API，请检查「Jira 助手」里的连接地址。',
    IDENTITY_MISMATCH: 'Jira 返回的账号与配置的 UF 不一致，请在「Jira 助手」里重新验证。',
    CONFIG_UNREADABLE: '读取不到 Jira 配置，请在「Jira 助手」里检查连接设置。',
    SECRETS_UNAVAILABLE: '读取不到令牌，请在「Jira 助手」里重新保存令牌。',
    JIRA_PAGINATION_INCOMPLETE: 'Jira 返回的工时列表不完整，请稍后重试。',
    JIRA_RESPONSE_TOO_LARGE: '这张工单的工时数据过大，可缩小日期范围后重试。',
    JIRA_TIMEOUT: '读取 Jira 超时，请稍后重试。',
    JIRA_REDIRECTED: 'Jira 返回了跳转（常见于登录失效），请在「Jira 助手」里重新验证账号。',
    JIRA_UNREACHABLE: '无法连接 Jira，请检查网络和「Jira 助手」里的连接地址。',
    JIRA_UNEXPECTED_RESPONSE: 'Jira 返回了无法识别的响应，请确认地址指向 Jira Data Center 并重新验证账号。',
    JIRA_UNAVAILABLE: '读取 Jira 失败，请稍后重试；若持续失败请在「Jira 助手」里重新验证账号。',
    ISSUE_UNAVAILABLE: '读取不到该工单，请检查工单号是否正确以及账号是否有权限。',
    PROJECT_ACCESS_DENIED: '当前账号没有这个项目的浏览权限。',
    OUT_OF_SCOPE: '这个工单不在当前账号允许的项目范围内。',
    BATCH_EXPIRED: '这个预览已过期，请重新生成台账。',
    BATCH_NOT_PENDING: '这个台账已经提交过，请重新预览。',
    BATCH_NOT_FOUND: '找不到这个台账，请确认 batchId 是否正确。',
    BATCH_ACTIVE: '这个台账正在提交中，请稍后用 jira_receipt 查看结果。',
    BATCH_NOT_RECONCILABLE: '这个台账还在预览或审批中，不需要对账。',
    DIGEST_MISMATCH: '台账摘要不一致，请重新预览后再提交。',
    CONFIG_CHANGED: '配置已变更，请重新预览。',
    PREFLIGHT_FAILED: '预览校验没有通过，请按返回的行号修正后重试。',
    INVALID_REQUEST: '参数不符合要求，请按工具说明检查。',
  };
  const run = (work) => async (args, exec) => {
    try { return JSON.stringify(await work(args, exec)); }
    catch (error) {
      if (error instanceof WorklogError) {
        const hint = ERROR_HINTS[error.code];
        throw new Error(error.code + (error.detail ? ' ' + JSON.stringify(error.detail) : '') + (hint ? '：' + hint : ''));
      }
      throw new Error('JIRA_TOOL_FAILED');
    }
  };
  const output = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] };

  ctx.tools.register(defineTool({
    name: 'jira_query_issue',
    description: '只读查询 Jira 工单及其工时记录（默认全部；可用 from/to 按业务日期筛选）。不写入，不需要批准。',
    parameters: {
      issue: { type: 'string', required: true, description: 'Jira 工单键，如 DEMO-123' },
      from: { type: 'string', description: '可选：起始业务日期 YYYY-MM-DD（含），按 Asia/Shanghai 划分' },
      to: { type: 'string', description: '可选：结束业务日期 YYYY-MM-DD（含），按 Asia/Shanghai 划分' },
    },
    output, execute: run(({ issue, from, to }) => service.queryIssue({ issue,
      ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) })),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_preview_worklogs',
    description: '校验草案并冻结一份待审批的 Jira 工时台账；不写入 Jira。rows 为 1–50 行：' +
      '新增 {"op":"add","uf":"账号","issue":"KEY-1","day":"YYYY-MM-DD","startTime?":"HH:MM","seconds":秒,"comment":"备注"}；' +
      '原时长调整 {"op":"adjust","uf":"账号","issue":"KEY-1","worklogId":"ID","seconds":新秒数}。' +
      '把返回的台账完整展示给用户；只有用户明确同意后才可调用 jira_commit_worklogs。',
    parameters: { rows: { type: 'array', required: true, items: { type: 'json' },
      description: '1–50 行 add/adjust 工时操作；时长 1–28800 秒；时间为北京时间。' } },
    output, execute: run(({ rows }) => service.previewBatch({ rows })),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_commit_worklogs',
    description: '提交一份已预览且未过期的台账；执行前会通过 DSH 原生审批请求真人确认，只有「允许一次」才会写入。' +
      '同一台账只能提交一次；任何结果不确定都会暂停余项，不会自动重发。',
    parameters: {
      batchId: { type: 'string', required: true, description: 'jira_preview_worklogs 返回的 batchId' },
      digest: { type: 'string', required: true, description: '台账的 SHA-256 摘要' },
    },
    output, execute: run((args, exec) => service.commitBatch(args, { approval: approvalService(), exec })),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_receipt',
    description: '查看某批次台账的当前状态与逐行回执（不访问 Jira）。',
    parameters: { batchId: { type: 'string', required: true, description: '批次 ID' } },
    output, execute: run(({ batchId }) => service.receipt({ batchId })),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_reconcile_worklogs',
    description: '对结果不确定（待核实）的批次只读核对 Jira 实际状态并更新回执；绝不重发写入。',
    parameters: { batchId: { type: 'string', required: true, description: '批次 ID' } },
    output, execute: run(({ batchId }) => service.reconcileBatch({ batchId })),
  }));

  // Sidebar page data. Optional: the plugin still loads when no web server exists.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: ROUTE,
      auth: 'required',
      handler: async (req, res, peer) => {
        let overflowed = false;
        try {
          // Admission only proves a live Peer; this configuration is owner-only,
          // so a non-owner Peer is refused before any method is dispatched.
          if (peer?.principal?.kind !== 'owner') { send(res, STATUS.FORBIDDEN, { error: 'FORBIDDEN' }); return; }
          if (req.method === 'GET' || req.method === 'HEAD') {
            const body = await endpoint.snapshot();
            if (req.method === 'HEAD') { res.writeHead(200, { 'cache-control': 'no-store' }); res.end(); return; }
            send(res, 200, body);
            return;
          }
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, HEAD, POST' }); res.end(); return; }
          // The browser sets sec-fetch-site; a cross-site form post cannot forge it.
          if (req.headers['sec-fetch-site'] !== 'same-origin') { send(res, 403, { error: 'CROSS_SITE_REQUEST' }); return; }
          const body = await readJson(req, () => {
            overflowed = true;
            send(res, STATUS.REQUEST_TOO_LARGE, { error: 'REQUEST_TOO_LARGE' });
            req.destroy();
          });
          send(res, 200, body?.action === 'verify' ? await endpoint.verify(body) : await endpoint.save(body));
        } catch (error) {
          if (overflowed) return;
          const code = typeof error?.message === 'string' && Object.hasOwn(STATUS, error.message) ? error.message : 'REQUEST_REJECTED';
          send(res, STATUS[code] ?? 400, { error: code, ...(code === 'INVALID_SETTINGS' && error.reason ? { reason: error.reason, field: error.field } : {}) });
        }
      },
    }));
  });
}

import { defineTool } from '@deepseek-ai/dsh-tools';
import { createConfigEndpoint } from './src/config-endpoint.mjs';
import { createAccountStore } from './src/account-store.mjs';
import { createSecretProtector } from './src/secret-protector.mjs';
import { verifyAccount } from './src/account-verify.mjs';
import { createWorklogService, WorklogError } from './src/worklog-service.mjs';
import { createIssueService, IssueError } from './src/issue-service.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export const name = 'jira-assistant';
export const inject = ['tools'];

const ROUTE = '/jira-assistant/config';
const RPC_PATH = '/api/jira-assistant/config';
const RPC_METHOD = 'jira-assistant/config';
const MAX_BODY = 65_536;
const STATUS = {
  FORBIDDEN: 403, CROSS_SITE_REQUEST: 403, INVALID_REQUEST: 400, INVALID_SETTINGS: 400, INVALID_JSON: 400,
  INVALID_VERIFICATION: 400, STALE_SETTINGS: 409, ACCOUNT_NOT_FOUND: 404, TOKEN_MISSING: 409,
  TOKEN_REQUIRED_FOR_NEW_INSTANCE: 409, NO_CONFIG_PATH: 409, REQUEST_TOO_LARGE: 413, CONFIG_UNREADABLE: 409,
  SECRETS_UNAVAILABLE: 500, STORE_UNAVAILABLE: 500, STORE_UNREADABLE: 500, STORE_CORRUPT: 500,
};

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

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

const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

export function apply(ctx, config = {}) {
  const baseDir = process.env.DSH_HOME || join(homedir(), '.dsh');
  const configPath = config?.configPath ?? join(baseDir, 'jira-assistant.json');
  const secretsPath = config?.secretsPath ?? configPath.replace(/\.json$/i, '') + '.secrets.json';
  const dbPath = config?.dbPath ?? configPath.replace(/\.json$/i, '') + '.ledger.sqlite';

  const getService = (key) => { try { return ctx.get?.(key); } catch { return undefined; } };
  const protector = createSecretProtector({
    keyPath: secretsPath + '.key',
    getCredentials: () => getService('credentials'),
  });
  const store = config?.store ?? createAccountStore({ path: secretsPath, ...protector });
  const transport = config?.transport ?? ((url, init) => fetch(url, init));
  const verify = (input) => verifyAccount({ ...input, transport });
  const endpoint = createConfigEndpoint({ configPath, store, verify });

  const service = createWorklogService({
    configPath, store, dbPath, transport,
    now: config?.now ?? Date.now,
    ...(config?.ttlMs ? { ttlMs: config.ttlMs } : {}),
    ...(config?.profilePath ? { profilePath: config.profilePath } : {}),
    ...(config?.calendarPath ? { calendarPath: config.calendarPath } : {}),
    ...(config?.exportsDir ? { exportsDir: config.exportsDir } : {}),
  });
  const issueService = createIssueService({
    configPath, store, dbPath, transport,
    now: config?.now ?? Date.now,
    ...(config?.ttlMs ? { ttlMs: config.ttlMs } : {}),
    ...(config?.profilePath ? { profilePath: config.profilePath } : {}),
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { service.close(); } catch { /* ignore */ }
      try { issueService.close(); } catch { /* ignore */ }
    });
  }

  const ERROR_HINTS = {
    TOKEN_MISSING: '该账号还没保存令牌，请在左侧「Jira 助手」的账号配置里填写并验证。',
    TOKEN_REQUIRED_FOR_NEW_INSTANCE: '修改 Jira 地址后，必须重新输入新实例的令牌，不能复用旧地址的令牌。',
    NO_ACCOUNT_FOR_PROJECT: '该项目没有启用中的账号，请在「Jira 助手」里添加并启用账号。',
    AUTH_REJECTED: 'Jira 拒绝了这个令牌，请确认保存的是 Jira 个人访问令牌（PAT）并重新验证。',
    UNREACHABLE: '无法连接 Jira，请检查网络和「Jira 助手」里的连接地址。',
    NOT_JIRA: '配置的地址不像 Jira REST API，请检查「Jira 助手」里的连接地址。',
    IDENTITY_MISMATCH: 'Jira 返回的账号与配置的 UF 不一致，请在「Jira 助手」里重新验证。',
    CONFIG_UNREADABLE: '读取不到 Jira 配置，请在「Jira 助手」里检查连接设置。',
    SECRETS_UNAVAILABLE: '读取不到令牌，请在「Jira 助手」里重新保存令牌。',
    JIRA_PAGINATION_INCOMPLETE: 'Jira 返回的数据分页不完整，请稍后重试。',
    JIRA_RESPONSE_TOO_LARGE: '返回数据过大，可缩小查询范围后重试。',
    JIRA_TIMEOUT: '读取 Jira 超时，请稍后重试。',
    JIRA_REDIRECTED: 'Jira 返回了跳转（常见于登录失效或 SSO 重定向），请在「Jira 助手」里重新验证账号。',
    JIRA_UNREACHABLE: '无法连接 Jira，请检查网络和「Jira 助手」里的连接地址。',
    JIRA_UNEXPECTED_RESPONSE: 'Jira 返回了无法识别的响应，请确认地址指向 Jira REST API 并重新验证账号。',
    JIRA_UNAVAILABLE: '读取 Jira 失败，请稍后重试；若持续失败请在「Jira 助手」里重新验证账号。',
    ISSUE_UNAVAILABLE: '读取不到该工单，请检查工单号是否正确以及账号是否有权限。',
    PROJECT_ACCESS_DENIED: '当前账号没有这个项目的浏览权限。',
    OUT_OF_SCOPE: '这个工单不在当前账号允许的项目范围内。',
    BATCH_EXPIRED: '这个预览已过期，请重新生成台账。',
    BATCH_NOT_PENDING: '这个台账已经处理过，请重新预览。',
    BATCH_NOT_FOUND: '找不到这个台账，请确认 batchId 是否正确。',
    BATCH_ACTIVE: '这个台账正在确认或提交中，请稍后查看回执。',
    BATCH_NOT_RECONCILABLE: '这个台账还在预览中，不需要对账。',
    DIGEST_MISMATCH: '台账摘要不一致，请重新预览后再提交。',
    CONFIG_CHANGED: '配置已变更，请重新预览。',
    PREFLIGHT_FAILED: '预览校验没有通过，请按返回的行号修正后重试。',
    INVALID_REQUEST: '参数不符合要求，请按工具说明检查。',
    BATCH_BUSY: '该账号正有另一个台账在写入，请稍后重新提交。',
    PROFILE_REQUIRED: (d) => `克隆高级模板需要本机配置文件 jira-assistant.profiles.json（位于 ${d?.path ?? '~/.dsh/jira-assistant.profiles.json'}）；也可改用 jira_plan(action="create") 直接新建工单。`,
    PROFILE_INVALID: '本机配置文件格式不正确，请检查 jira-assistant.profiles.json。',
    RESTORE_EMPTY: '没有可恢复的已删除工时（只恢复已确认删除成功的行）。',
    CALENDAR_COVERAGE_MISSING: '日期超出内置节假日日历的覆盖范围，请显式允许按工作日回退或缩小范围。',
    CALENDAR_UNAVAILABLE: '节假日数据不可用，无法展开日期区间。',
    GLOBAL_CHECK_INCOMPLETE: '月度工时全量核对未能完整取得数据，已拒绝本次预览。',
    SELECTOR_REQUIRED: '需要至少提供一个查询范围（工单键、Epic、JQL 或项目）。',
    SELECTOR_EMPTY: '按该条件没有找到任何工单。',
    EPIC_NOT_FOUND: '找不到指定的 Epic。',
    INVALID_SELECTOR: '查询条件格式不正确。',
    ACCEPTANCE_REQUIRED: '验收清单修改需要显式确认 accepted: true 才能提交。',
    ACC_USE_DEDICATED_ACTION: '验收清单受专用规则保护，请使用 jira_plan(action="acc") 修改，不能通过普通 update 绕过。',
    ACC_CHECKLIST_INVALID: '验收清单格式不正确。',
    ACC_CHECKLIST_HEADER_ONLY: '验收清单只有标题行，没有可勾选项。',
    ACC_CHECKLIST_CHANGED: '验收清单与 Jira 当前内容不一致，请重新预览。',
    ACC_CHECKLIST_REGRESSION: '不能取消已勾选的验收项。',
    ACC_NOTHING_TO_DO: '验收清单没有需要变更的项。',
    ACC_FIELD_UNCONFIGURED: '项目未配置验收清单字段（acc_field）。',
    ACC_FIELD_UNRECOGNIZED: 'Jira 中的验收清单内容无法识别。',
    ACC_ISSUE_TYPE_UNSUPPORTED: '验收清单只支持 Story/Task。',
    ACC_NOT_COMPLETE: '流转到完成类状态前，Story/Task 的验收清单必须全部勾选。',
    ACC_HEADER_NOT_CHECKABLE: '标题行不能勾选。',
    TRANSITION_UNAVAILABLE: '当前没有可用的流转到目标状态。',
    TRANSITION_CHAIN_UNCONFIGURED: '项目未配置状态流转链，请直接指定目标状态名 `to`。',
    TRANSITION_CHAIN_UNKNOWN_STATUS: '当前状态不在配置的流转链中，请直接指定目标状态名 `to`。',
    TRANSITION_ALREADY_FINAL: '已经处于流转链的最后状态。',
    TRANSITION_FIELD_REQUIRED: '流转界面有必填字段未提供。',
    TRANSITION_FIELD_NOT_ON_SCREEN: '提供的字段不在该流转界面上。',
    SUBTASK_PARENT_REQUIRED: '克隆子任务必须指定父工单。',
    REQUIRED_FIELD_MISSING: '必填字段缺失，请补充后重新预览。',
    REQUIRED_FIELD_UNCONFIGURED: '必填字段缺少字段映射配置。',
    FIELD_UNCONFIGURED: '字段未在配置文件中映射。',
    FIELD_NOT_COPYABLE: '该字段不允许复制。',
  };

  const isToolError = (error) => error instanceof WorklogError || error instanceof IssueError;
  const run = (work) => async (args, exec) => {
    try { return JSON.stringify(await work(args, exec)); }
    catch (error) {
      if (isToolError(error)) {
        const entry = ERROR_HINTS[error.code];
        const hint = typeof entry === 'function' ? entry(error.detail) : entry;
        throw new Error(error.code + (error.detail ? ' ' + JSON.stringify(error.detail) : '') + (hint ? '：' + hint : ''));
      }
      ctx.logger?.error?.('[jira-assistant] tool execution failed', error?.message ?? String(error));
      throw new Error('JIRA_TOOL_FAILED');
    }
  };
  const output = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] };

  // Bundled skill. Optional: a host without the `skills` service still gets all tools.
  let skillRegistered = false;
  try {
    const content = readFileSync(new URL('./skills/jira-assistant/SKILL.md', import.meta.url), 'utf8');
    if (typeof ctx.inject === 'function') ctx.inject(['skills'], (skillCtx) => {
      try {
        skillCtx.effect(() => {
          let dispose;
          try {
            dispose = skillCtx.skills.register({
              name: 'jira-assistant',
              source: 'bundled',
              content,
              description: 'Jira 助手业务规范：只读查询自由使用 jira_read；所有增删改先经 jira_plan 生成冻结台账，再经 jira_commit 弹窗由真人确认后写入。',
              invocation: { modelInvocable: true, userInvocable: true },
            });
            skillRegistered = true;
          } catch { skillRegistered = false; }
          return () => { skillRegistered = false; try { dispose?.(); } catch { /* ignore */ } };
        });
      } catch { skillRegistered = false; }
    });
  } catch { skillRegistered = false; }

  // ── 3-Tool Surface: jira_read / jira_plan / jira_commit ──────────────────
  ctx.tools.register(defineTool({
    name: 'jira_read',
    description: '统一只读查询工具（不写入 Jira、无需人工确认）。按 action 区分：' +
      'accounts（查已配置的 Jira 地址、允许项目与启用账号）；' +
      'search（按 keys/epics/jql/project+status 搜工单，可传 fields）；' +
      'issue（查单个工单详情、可用流转 transitions 与可选工时 includeWorklogs）；' +
      'worklogs（按范围/from/to/uf/author 查工时明细，支持 by=entry|issue|author 与 export=json|csv|xlsx）；' +
      'meta（动态获取 Jira 字段定义 /field、建单元数据 /createmeta 与可见项目列表）；' +
      'holidays（查中国法定工作日历）；' +
      'history（查最近台账批次 runs、传 batchId 查回执、传 batchId+reconcile=true 对待核实批次只读对账）；' +
      'doctor（环境自检，可选 ping=true）。',
    parameters: {
      action: { type: 'string', required: true, description: 'accounts | search | issue | worklogs | meta | holidays | history | doctor' },
      uf: { type: 'string', description: '指定执行账号 UF（可选）' },
      issue: { type: 'string', description: 'issue：单个工单键，如 DEMO-1' },
      keys: { type: 'string', description: 'search/worklogs：逗号分隔的工单键' },
      epics: { type: 'string', description: 'search/worklogs：逗号分隔的 Epic 键（含子项）' },
      jql: { type: 'string', description: 'search/worklogs：JQL 片段（限账号项目范围）' },
      project: { type: 'string', description: 'search/worklogs/meta：项目键' },
      status: { type: 'string', description: 'search/worklogs：配合 project 的状态名' },
      extraJql: { type: 'string', description: 'search/worklogs：附加 JQL' },
      fields: { type: 'array', items: { type: 'string' }, description: 'search/issue：指定返回的 Jira 字段列表' },
      includeTransitions: { type: 'boolean', description: 'issue：是否返回可用状态流转（默认 true）' },
      includeWorklogs: { type: 'boolean', description: 'issue：是否同时返回工时列表（默认 false）' },
      includeProjects: { type: 'boolean', description: 'meta：是否列出当前账号可见的 Jira 项目' },
      includeFields: { type: 'boolean', description: 'meta：是否返回全部字段定义（默认 true）' },
      from: { type: 'string', description: 'worklogs/holidays：起始日期 YYYY-MM-DD' },
      to: { type: 'string', description: 'worklogs/holidays：结束日期 YYYY-MM-DD' },
      year: { type: 'number', description: 'holidays：整年查询' },
      allowWeekdayFallback: { type: 'boolean', description: 'holidays：超出覆盖范围是否允许按工作日回退' },
      author: { type: 'string', description: 'worklogs：按作者 key/登录名/显示名过滤' },
      by: { type: 'string', description: 'worklogs：entry（默认）| issue | author' },
      full: { type: 'boolean', description: 'worklogs：是否包含备注' },
      export: { type: 'string', description: 'worklogs：导出 json | csv | xlsx' },
      unit: { type: 'string', description: 'worklogs：xlsx 交叉表单位 h | d' },
      batchId: { type: 'string', description: 'history：查指定批次的回执或对账' },
      reconcile: { type: 'boolean', description: 'history：配合 batchId 对待核实批次只读对账' },
      limit: { type: 'number', description: 'history：列出最近批次数（1–50）' },
      ping: { type: 'boolean', description: 'doctor：是否对启用账号做只读身份校验' },
    },
    output,
    execute: run(async ({ action, ...rest }) => {
      const args = defined(rest);
      if (action === 'accounts') return service.listAccounts();
      if (action === 'search') return service.searchIssues(args);
      if (action === 'issue') return service.getIssue(args);
      if (action === 'worklogs') return service.queryWorklogs(args);
      if (action === 'meta') return service.getMeta(args);
      if (action === 'holidays') return service.holidays(args);
      if (action === 'history') {
        if (args.batchId) {
          const info = service.receipt({ batchId: args.batchId });
          if (args.reconcile === true) {
            return info.kind === 'issue' ? issueService.reconcileBatch({ batchId: args.batchId }) : service.reconcileBatch({ batchId: args.batchId });
          }
          return info;
        }
        return service.runs(args.limit !== undefined ? { limit: args.limit } : {});
      }
      if (action === 'doctor') {
        const result = await service.doctor(args.ping !== undefined ? { ping: args.ping } : {});
        const skill = { name: 'skill', ok: true, registered: skillRegistered, ...(skillRegistered ? {} : { warning: 'SKILL_NOT_REGISTERED' }) };
        return { ...result, checks: [...result.checks, skill] };
      }
      throw new WorklogError('INVALID_REQUEST');
    }),
  }));

  ctx.tools.register(defineTool({
    name: 'jira_plan',
    description: '统一写操作预览与台账冻结工具（不写入 Jira）。生成带 batchId 和 digest 的不可变台账，随后调用 jira_commit 弹窗让用户确认提交。' +
      'action=worklog：工时新增/区间新增/调整/删除（传 rows[]）；' +
      'action=restore：从已删除工时批次生成恢复台账（传 batchId）；' +
      'action=create：新建工单（uf, project, summary, issueType?, description?, parent?, estimate?, fields? 或 items[]）；' +
      'action=clone：克隆工单（uf, source, targetProject, fields?, parent?, estimate?, count? 或 sources[]）；' +
      'action=update：修改工单任意字段（uf, issue, fields 或 items[]）；' +
      'action=transition：流转状态（uf, issue/issues/范围, to?, resolution?, fields?, useChain?）；' +
      'action=acc：修改验收清单（uf, issue/items, checklist）；' +
      'action=comment：添加工单评论（uf, issue, body 或 items[]）。',
    parameters: {
      action: { type: 'string', required: true, description: 'worklog | restore | create | clone | update | transition | acc | comment' },
      uf: { type: 'string', description: '执行账号 UF（issue 类操作必填）' },
      rows: { type: 'array', items: { type: 'json' }, description: 'worklog：1–50 行 add/adjust/delete 工时操作' },
      allowWeekdayFallback: { type: 'boolean', description: 'worklog：区间补记超出日历覆盖时是否允许按工作日回退' },
      batchId: { type: 'string', description: 'restore：包含已删除工时的源批次 ID' },
      project: { type: 'string', description: 'create/transition：项目键' },
      issueType: { type: 'json', description: 'create：工单类型名（如 Task/Story/Sub-task）或对象' },
      summary: { type: 'string', description: 'create：工单标题' },
      description: { type: 'string', description: 'create：工单描述' },
      source: { type: 'string', description: 'clone：源工单键' },
      targetProject: { type: 'string', description: 'clone：目标项目键' },
      parent: { type: 'string', description: 'create/clone：子任务父工单键' },
      estimate: { type: 'string', description: 'create/clone：原始估时（无单位自动补 h）' },
      count: { type: 'number', description: 'clone：一次克隆 1–20 份' },
      sources: { type: 'array', items: { type: 'json' }, description: 'clone：多个克隆来源' },
      issue: { type: 'string', description: 'update/transition/acc/comment：目标工单键' },
      issues: { type: 'array', items: { type: 'string' }, description: 'transition：多个工单键' },
      keys: { type: 'string', description: 'transition：逗号分隔工单键范围' },
      epics: { type: 'string', description: 'transition：逗号分隔 Epic 键' },
      jql: { type: 'string', description: 'transition：JQL 范围' },
      status: { type: 'string', description: 'transition：配合 project 的状态名' },
      extraJql: { type: 'string', description: 'transition：附加 JQL' },
      useChain: { type: 'boolean', description: 'transition：是否强制按配置状态链逐步推进' },
      to: { type: 'string', description: 'transition：目标状态名或流转名' },
      resolution: { type: 'string', description: 'transition：解决结果' },
      fields: { type: 'json', description: 'create/clone/update/transition：Jira 字段对象' },
      checklist: { type: 'array', items: { type: 'json' }, description: 'acc：验收清单' },
      body: { type: 'string', description: 'comment：评论正文' },
      items: { type: 'array', items: { type: 'json' }, description: 'create/update/acc/comment：批量项' },
    },
    output,
    execute: run(({ action, ...rest }) => {
      const args = defined(rest);
      if (action === 'worklog') return service.previewBatch(args);
      if (action === 'restore') return service.previewRestore(args);
      if (action === 'create') return issueService.previewCreate(args);
      if (action === 'clone') return issueService.previewClone(args);
      if (action === 'update') return issueService.previewUpdate(args);
      if (action === 'acc') return issueService.previewAcc(args);
      if (action === 'transition') return issueService.previewTransition(args);
      if (action === 'comment') return issueService.previewComment(args);
      throw new WorklogError('INVALID_REQUEST');
    }),
  }));

  ctx.tools.register(defineTool({
    name: 'jira_commit',
    description: '唯一写入入口：提交一份 jira_plan 冻结的台账。插件会直接弹出原生台账确认卡片（不受 DSH 完全授权设置影响），用户点「确认提交」后才会写入 Jira 并回读核验。验收清单批次需传 accepted: true。',
    parameters: {
      batchId: { type: 'string', required: true, description: 'jira_plan 返回的 batchId' },
      digest: { type: 'string', required: true, description: '台账 SHA-256 摘要' },
      accepted: { type: 'boolean', description: '验收清单修改需传 true' },
    },
    output,
    execute: run(async (args, exec) => {
      const info = service.receipt({ batchId: args.batchId });
      const ctxArgs = {
        userQuestions: getService('userQuestions'),
        approval: getService('approval'),
        exec,
        toolName: 'jira_commit',
      };
      if (info.kind === 'issue') return issueService.commitBatch(args, ctxArgs);
      return service.commitBatch({ batchId: args.batchId, digest: args.digest }, ctxArgs);
    }),
  }));

  // ── Shared config action dispatcher ──────────────────────────────────────
  async function dispatchConfigAction(body) {
    if (body?.action === 'snapshot') return endpoint.snapshot();
    if (body?.action === 'verify') return endpoint.verify(body);
    return endpoint.save(body);
  }

  // Channel 1: DSH official client connection RPC (works seamlessly in Desktop & Web).
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (connCtx) => {
      if (typeof connCtx.connection?.fetch?.register !== 'function') return;
      connCtx.effect(() => connCtx.connection.fetch.register({
        path: RPC_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
            return new Response(null, { status: 415 });
          }
          const frame = await request.json().catch(() => null);
          if (frame?.type !== 'client-request' || frame.method !== RPC_METHOD || typeof frame.rpcId !== 'string' || !frame.payload) {
            return new Response(null, { status: 400 });
          }
          try {
            const value = await dispatchConfigAction(frame.payload);
            return Response.json(
              { type: 'server-response', rpcId: frame.rpcId, result: { ok: true, value } },
              { headers: { 'Cache-Control': 'no-store' } },
            );
          } catch (error) {
            const code = typeof error?.message === 'string' && Object.hasOwn(STATUS, error.message) ? error.message : 'REQUEST_REJECTED';
            if (code === 'REQUEST_REJECTED') {
              ctx.logger?.error?.('[jira-assistant] config RPC error', error?.message ?? String(error));
            }
            return Response.json(
              {
                type: 'server-response',
                rpcId: frame.rpcId,
                result: {
                  ok: false,
                  error: {
                    code,
                    message: code,
                    details: code === 'INVALID_SETTINGS' && error.reason ? { reason: error.reason, field: error.field } : {},
                  },
                },
              },
              { headers: { 'Cache-Control': 'no-store' } },
            );
          }
        },
      }));
    });

    // Channel 2: Direct HTTP route fallback (compatible with Web & Desktop Electron proxy).
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: ROUTE,
        auth: 'required',
        handler: async (req, res, peer) => {
          let overflowed = false;
          try {
            if (peer?.principal?.kind !== 'owner') { send(res, STATUS.FORBIDDEN, { error: 'FORBIDDEN' }); return; }
            if (req.method === 'GET' || req.method === 'HEAD') {
              const body = await endpoint.snapshot();
              if (req.method === 'HEAD') { res.writeHead(200, { 'cache-control': 'no-store' }); res.end(); return; }
              send(res, 200, body);
              return;
            }
            if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, HEAD, POST' }); res.end(); return; }
            // Align with DSH `isTrustedApiRequest`: reject explicit cross-site headers
            // while allowing Electron Desktop's `forwardWebRequest()` which strips `sec-fetch-site`.
            const fetchSite = req.headers['sec-fetch-site'];
            if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
              send(res, 403, { error: 'CROSS_SITE_REQUEST' });
              return;
            }
            const body = await readJson(req, () => {
              overflowed = true;
              send(res, STATUS.REQUEST_TOO_LARGE, { error: 'REQUEST_TOO_LARGE' });
              req.destroy();
            });
            send(res, 200, body?.action === 'verify' ? await endpoint.verify(body) : await endpoint.save(body));
          } catch (error) {
            if (overflowed) return;
            const code = typeof error?.message === 'string' && Object.hasOwn(STATUS, error.message) ? error.message : 'REQUEST_REJECTED';
            if (code === 'REQUEST_REJECTED') {
              ctx.logger?.error?.('[jira-assistant] config route error', error?.message ?? String(error));
            }
            send(res, STATUS[code] ?? 400, {
              error: code,
              ...(code === 'INVALID_SETTINGS' && error.reason ? { reason: error.reason, field: error.field } : {}),
            });
          }
        },
      }));
    });
  }
}

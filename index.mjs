import { defineTool } from '@deepseek-ai/dsh-tools';
import { createConfigEndpoint } from './src/config-endpoint.mjs';
import { createAccountStore } from './src/account-store.mjs';
import { createDpapi } from './src/windows-dpapi.mjs';
import { verifyAccount } from './src/account-verify.mjs';
import { createWorklogService, WorklogError } from './src/worklog-service.mjs';
import { createIssueService, IssueError } from './src/issue-service.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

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
    ...(config?.ttlMs ? { ttlMs: config.ttlMs } : {}),
    ...(config?.profilePath ? { profilePath: config.profilePath } : {}),
    ...(config?.calendarPath ? { calendarPath: config.calendarPath } : {}),
    ...(config?.exportsDir ? { exportsDir: config.exportsDir } : {}) });
  const issueService = createIssueService({ configPath, store, dbPath,
    transport: config?.transport ?? ((url, init) => fetch(url, init)),
    now: config?.now ?? Date.now,
    ...(config?.ttlMs ? { ttlMs: config.ttlMs } : {}),
    ...(config?.profilePath ? { profilePath: config.profilePath } : {}) });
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
    BATCH_BUSY: '该账号正有另一个台账在写入，请稍后重新提交。',
    PROFILE_REQUIRED: (d) => `这个操作需要本机配置文件 jira-assistant.profiles.json（字段映射、验收清单字段等）。请在 ${d?.path ?? '%USERPROFILE%\\.dsh\\jira-assistant.profiles.json'} 创建，可参考示例文件 ${d?.example ?? 'jira-assistant.profiles.example.json'}。`,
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
    ACC_CHECKLIST_INVALID: '验收清单格式不正确。',
    ACC_CHECKLIST_HEADER_ONLY: '验收清单只有标题行，没有可勾选项。',
    ACC_CHECKLIST_CHANGED: '验收清单与 Jira 当前内容不一致，请重新预览。',
    ACC_CHECKLIST_REGRESSION: '不能取消已勾选的验收项。',
    ACC_NOTHING_TO_DO: '验收清单没有需要变更的项。',
    ACC_FIELD_UNCONFIGURED: '项目未配置验收清单字段（acc_field）。',
    ACC_FIELD_UNRECOGNIZED: 'Jira 中的验收清单内容无法识别。',
    ACC_ISSUE_TYPE_UNSUPPORTED: '验收清单只支持 Story/Task。',
    ACC_NOT_COMPLETE: '流转到完成类状态前，验收清单必须全部勾选。',
    ACC_HEADER_NOT_CHECKABLE: '标题行不能勾选。',
    TRANSITION_UNAVAILABLE: '当前没有可用的流转到目标状态。',
    TRANSITION_CHAIN_UNCONFIGURED: '项目未配置状态流转链。',
    TRANSITION_CHAIN_UNKNOWN_STATUS: '当前状态不在配置的流转链中。',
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
      throw new Error('JIRA_TOOL_FAILED');
    }
  };
  const output = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] };

  // Bundled skill. Optional: a host without the `skills` service, a missing file or a
  // failing register() leaves every tool registered and only the doctor warning behind.
  let skillRegistered = false;
  try {
    const content = readFileSync(new URL('./skills/jira-assistant/SKILL.md', import.meta.url), 'utf8');
    if (typeof ctx.inject === 'function') ctx.inject(['skills'], (skillCtx) => {
      try {
        skillCtx.effect(() => {
          let dispose;
          try {
            dispose = skillCtx.skills.register({ name: 'jira-assistant', source: 'bundled', content,
              description: 'Jira 批量操作（工时核查、新增、删除与恢复，克隆工单，验收清单，状态流转）：写入铁律与业务规则；所有写入先预览、经用户明确同意并通过 DSH 审批后才提交。',
              invocation: { modelInvocable: true, userInvocable: true } });
            skillRegistered = true;
          } catch { skillRegistered = false; }
          return () => { skillRegistered = false; try { dispose?.(); } catch { /* disposal must not throw */ } };
        });
      } catch { skillRegistered = false; }
    });
  } catch { skillRegistered = false; }

  ctx.tools.register(defineTool({
    name: 'jira_preview_worklogs',
    description: '校验草案并冻结一份待审批的 Jira 工时台账；不写入 Jira。rows 为 1–50 行：' +
      '新增 {"op":"add","uf":"账号","issue":"KEY-1","day":"YYYY-MM-DD","startTime?":"HH:MM","seconds":秒,"comment":"备注"}；' +
      '区间新增 {"op":"add","uf":"账号","issue":"KEY-1","start":"YYYY-MM-DD","end":"YYYY-MM-DD","seconds":秒,"actuals":{"YYYY-MM-DD":{"comment":"备注"}}}（按日历跳过休息日）；' +
      '原时长调整 {"op":"adjust","uf":"账号","issue":"KEY-1","worklogId":"ID","seconds":新秒数}；' +
      '删除 {"op":"delete","uf":"账号","issue":"KEY-1","worklogId":"ID"}（可恢复，见 jira_preview_restore）。' +
      '把返回的台账完整展示给用户；写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: { rows: { type: 'array', required: true, items: { type: 'json' },
      description: '1–50 行 add/adjust/delete 工时操作；时长 1–28800 秒；时间为北京时间。' },
      allowWeekdayFallback: { type: 'boolean', description: '区间补记的日期超出内置日历覆盖范围时，是否按周一至周五回退（默认拒绝）' } },
    output, execute: run((args) => service.previewBatch(args)),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_receipt',
    description: '查看某批次台账的当前状态与逐行回执（不访问 Jira）。写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: { batchId: { type: 'string', required: true, description: '批次 ID' } },
    output, execute: run(({ batchId }) => service.receipt({ batchId })),
  }));
  // ── Migrated capabilities (intent-level; no role selection or command syntax) ──
  const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
  ctx.tools.register(defineTool({
    name: 'jira_query_worklogs',
    description: '只读查询工时明细（不写入、不需要批准）。可按工单键 keys、Epic epics、JQL、项目 project（可配 status）或 extraJql 选择范围，' +
      '再用 from/to（业务日）、uf、author 过滤；by 可按 entry/issue/author 聚合；full 返回备注；export 可导出 json/csv/xlsx 到本机目录' +
      '（xlsx 为多表工作簿：按月/按Issue/按人汇总、人x月份、人xEpic、明细与说明，1 人天 = 8 小时）。' +
      '只给一个工单键（无其他选择条件、无 uf/author 过滤、不导出、by 为 entry）时，改为返回该工单的摘要、类型、状态、解决结果、经办人及其工时。' +
      '写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: {
      keys: { type: 'string', description: '逗号分隔的工单键，如 DEMO-1,DEMO-2' },
      epics: { type: 'string', description: '逗号分隔的 Epic 键（含子项）' },
      jql: { type: 'string', description: 'JQL 片段（在账号项目范围内）' },
      project: { type: 'string', description: '项目键' },
      status: { type: 'string', description: '配合 project 的状态名' },
      extraJql: { type: 'string', description: '附加 JQL（与 jql 取交集）' },
      from: { type: 'string', description: '起始业务日 YYYY-MM-DD' },
      to: { type: 'string', description: '结束业务日 YYYY-MM-DD' },
      uf: { type: 'string', description: '只看该账号自己的工时' },
      author: { type: 'string', description: '按作者 key 或登录名过滤' },
      by: { type: 'string', description: 'entry（默认）| issue | author' },
      full: { type: 'boolean', description: '是否包含备注' },
      export: { type: 'string', description: 'json、csv 或 xlsx：导出到本机导出目录' },
      unit: { type: 'string', description: '交叉表单位：h 小时（默认）| d 人天（1d = 8h），仅影响 xlsx 交叉表' },
    },
    output, execute: run((args) => service.queryWorklogs(args)),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_preview_restore',
    description: '为某个已确认删除工时的批次生成「恢复」预览台账：只包含已核实删除的行，保留原始时间/时长/备注；不写入 Jira，需另行提交审批。写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: { batchId: { type: 'string', required: true, description: '包含已删除工时的批次 ID' } },
    output, execute: run(({ batchId }) => service.previewRestore({ batchId })),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_preview_issue',
    description: '为工单类写操作生成待审批台账（不写入 Jira）：' +
      'action=clone 克隆工单（uf, source, targetProject, fields?, parent?, estimate?, count? 或 sources[]）；' +
      'action=acc 修改验收清单（uf, issue 或 items:[{issue,checklist}]，checklist:[{name,checked,isHeader?}]，只允许把非标题项从否改为是）；' +
      'action=transition 流转状态（uf, issue 或 issues[] 或 keys/epics/jql/project+status 范围, to?（状态或动作名，缺省按状态链推进）, useChain?, resolution?, fields?）。' +
      '把返回台账完整展示给用户；写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: {
      action: { type: 'string', required: true, description: 'clone | acc | transition' },
      uf: { type: 'string', required: true, description: '执行账号 UF' },
      source: { type: 'string', description: 'clone：源工单键' },
      targetProject: { type: 'string', description: 'clone：目标项目键' },
      parent: { type: 'string', description: 'clone 子任务时的父工单' },
      estimate: { type: 'string', description: 'clone：原始估时，无单位自动补 h' },
      count: { type: 'number', description: 'clone：一次克隆 1–20 份（覆盖摘要时追加 (n) 后缀）' },
      sources: { type: 'array', items: { type: 'json' }, description: 'clone：多个来源 {source,targetProject,fields?,parent?,estimate?}，每个来源一行台账' },
      issue: { type: 'string', description: 'acc/transition：工单键' },
      issues: { type: 'array', items: { type: 'string' }, description: 'transition：多个工单键' },
      keys: { type: 'string', description: 'transition：逗号分隔工单键范围' },
      epics: { type: 'string', description: 'transition：逗号分隔 Epic 键（含子项）' },
      jql: { type: 'string', description: 'transition：JQL 片段（限账号项目范围）' },
      project: { type: 'string', description: 'transition：项目键（可配 status）' },
      status: { type: 'string', description: 'transition：配合 project 的状态名' },
      extraJql: { type: 'string', description: 'transition：附加 JQL（与 jql 取交集）' },
      useChain: { type: 'boolean', description: 'transition：是否强制按配置状态链逐步推进（默认目标可达时直接流转）' },
      checklist: { type: 'array', items: { type: 'json' }, description: 'acc：完整验收清单' },
      items: { type: 'array', items: { type: 'json' }, description: 'acc：多个工单 {issue,checklist}' },
      to: { type: 'string', description: 'transition：目标状态名或流转名' },
      resolution: { type: 'string', description: 'transition：解决结果（完成类状态默认 Done）' },
      fields: { type: 'json', description: 'clone/transition：附加字段' },
    },
    output, execute: run(({ action, ...rest }) => {
      const args = defined(rest);
      if (action === 'clone') return issueService.previewClone(args);
      if (action === 'acc') return issueService.previewAcc(args);
      if (action === 'transition') return issueService.previewTransition(args);
      throw new WorklogError('INVALID_REQUEST');
    }),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_commit',
    description: '唯一的提交/写入工具：提交任意一份已预览且未过期的台账（工时、克隆、验收、流转）；仅在用户明确同意所展示的台账后调用；执行前通过 DSH 原生审批请求真人确认，只有「允许一次」才会写入。' +
      '验收清单批次必须显式传 accepted: true。同一台账只能提交一次；结果不确定会暂停余项，不会自动重发。',
    parameters: {
      batchId: { type: 'string', required: true, description: '预览返回的 batchId' },
      digest: { type: 'string', required: true, description: '台账的 SHA-256 摘要' },
      accepted: { type: 'boolean', description: '验收清单修改必须为 true' },
    },
    output, execute: run(async (args, exec) => {
      const info = service.receipt({ batchId: args.batchId });
      const ctxArgs = { approval: approvalService(), exec, toolName: 'jira_commit' };
      if (info.kind === 'issue') return issueService.commitBatch(args, ctxArgs);
      return service.commitBatch({ batchId: args.batchId, digest: args.digest }, ctxArgs);
    }),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_reconcile',
    description: '对任意结果不确定（待核实）的批次只读核对 Jira 实际状态并更新回执；绝不重发写入。写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: { batchId: { type: 'string', required: true, description: '批次 ID' } },
    output, execute: run(async ({ batchId }) => {
      const info = service.receipt({ batchId });
      return info.kind === 'issue' ? issueService.reconcileBatch({ batchId }) : service.reconcileBatch({ batchId });
    }),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_runs',
    description: '列出最近的台账批次（类型、状态、行数、已核实数），不访问 Jira。写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: { limit: { type: 'number', description: '返回条数 1–50，默认 20' } },
    output, execute: run((args) => service.runs(args)),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_holidays',
    description: '查询内置中国法定工作日历：覆盖范围、节假日与调休工作日；超出覆盖范围默认拒绝。写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: {
      from: { type: 'string', description: '起始日期 YYYY-MM-DD' },
      to: { type: 'string', description: '结束日期 YYYY-MM-DD' },
      year: { type: 'number', description: '整年查询（与 from/to 二选一）' },
      allowWeekdayFallback: { type: 'boolean', description: '超出覆盖范围时是否允许按周一至周五回退' },
    },
    output, execute: run((args) => service.holidays(args)),
  }));
  ctx.tools.register(defineTool({
    name: 'jira_doctor',
    description: '本机环境自检：配置、账号令牌可读性、台账、配置档案与日历覆盖；默认不访问 Jira，ping=true 时只对每个启用账号做一次只读身份校验。写入只能经由 jira_commit，且必须在用户明确同意所展示的台账之后。',
    parameters: { ping: { type: 'boolean', description: '是否做只读身份校验' } },
    output, execute: run(async (args) => {
      const result = await service.doctor(args);
      // A missing skill is a warning only: the tools work without it, so `ok` is untouched.
      const skill = { name: 'skill', ok: true, registered: skillRegistered, ...(skillRegistered ? {} : { warning: 'SKILL_NOT_REGISTERED' }) };
      return { ...result, checks: [...result.checks, skill] };
    }),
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

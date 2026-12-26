// DSH 0.3 web bundle: sidebar panel, flat inline account table and worklog ledger view.
// The page edits address, scope and accounts through the Host route; tokens are
// write-only inputs sent to the Host and never read back, shown or logged here.
window.__ModuleLoader__.load({
  id: 'dsh-jira-assistant',
  factory(require) {
    const { createElement: h, useState, useEffect } = require('react');
    const PANEL_ID = 'jira-assistant';
    const ENDPOINT = '/jira-assistant/config';
    const RPC_METHOD = 'jira-assistant/config';
    const TOOL_KEYS = ['jira_plan', 'jira_commit'];
    const UF_OK = /^[A-Za-z0-9_.@-]{1,64}$/;
    const PROJECT_OK = /^[A-Z][A-Z0-9_]{0,31}$/;
    const INSTANCE_HINT = '请输入 Jira 的基础地址（https:// 或内网 http://），可带部署路径，例如 https://portal.corp.com/jira。';
    const normalizeInstance = (value) => {
      const text = value.trim();
      const parts = /^(https?):\/\/([A-Za-z0-9.\[\]:-]+)((?:\/[A-Za-z0-9._~-]+)*)(\/?)$/.exec(text);
      if (text.length > 2048 || parts?.[0] !== text) return null;
      try {
        const url = new URL(text);
        if (url.hostname.endsWith('.') || url.pathname !== (parts[3] + parts[4] || '/')) return null;
        return url.origin + parts[3];
      } catch { return null; }
    };
    const REASONS = {
      INVALID_INSTANCE: INSTANCE_HINT, INVALID_PROJECTS: '项目 key 需为大写字母开头（可含数字和下划线），如 DEMO 或 AI_QC。',
      INVALID_UF: '账号格式不正确（允许字母、数字、点、@、下划线、短横线）。', DUPLICATE_UF: '该账号已存在。',
      INVALID_ENABLED: '启用状态不正确。', INVALID_TOKEN: '令牌不能为空、含空格或超过 1024 个字符。',
    };
    const EXPLAIN = {
      STALE_SETTINGS: '配置已在别处更新，已重新读取，请再试一次。', TOKEN_MISSING: '该账号还没有设置令牌。',
      TOKEN_REQUIRED_FOR_NEW_INSTANCE: '修改 Jira 地址后，请重新输入新实例的令牌再验证或保存（不能复用旧地址的令牌）。',
      SECRETS_UNAVAILABLE: '本机无法加解密令牌，请重新输入并重试。', ACCOUNT_NOT_FOUND: '账号已不存在，请刷新。',
      CONFIG_UNREADABLE: '配置文件无法读取。', CROSS_SITE_REQUEST: '请求来源被拒绝，请刷新页面。',
      FORBIDDEN: '当前会话无权管理此配置（仅限本机所有者）。',
      STORE_UNAVAILABLE: '账号配置已写入，但令牌未能保存，请重新编辑该账号并输入令牌。',
      STORE_CORRUPT: '令牌存储损坏，账号配置已写入但令牌未能保存；请排查后重新输入令牌。',
      STORE_UNREADABLE: '令牌存储无法读取，账号配置已写入但令牌未能保存；请排查后重新输入令牌。',
    };
    // After these the page no longer shows the truth, so it reloads before explaining.
    const RELOAD = new Set(['STALE_SETTINGS', 'STORE_UNAVAILABLE', 'STORE_CORRUPT', 'STORE_UNREADABLE']);
    const REASON_TEXT = {
      IDENTITY_MISMATCH: 'Jira 返回的账号与配置的 UF 不一致，或该账号未启用。请确认 UF 就是 Jira 用户名（不区分大小写）。',
      AUTH_REJECTED: 'Jira 拒绝了该凭据。请填写 Jira 个人访问令牌（Personal Access Token，在 Jira 个人资料中生成），或确认凭据未过期。',
      BAD_INSTANCE: '该 Jira 地址无法用于连接，请检查地址。',
      NOT_JIRA: 'Jira 接口返回 HTTP 404。请核对 Jira 基础地址；如果 Jira 部署在 /jira 下，地址末尾需要加上 /jira。',
      TLS_ERROR: 'HTTPS 证书校验失败（常见于内网自签证书），请确认系统已信任该证书或使用正确的内网地址。',
      DNS_ERROR: '域名无法解析，请检查 Jira 地址或是否已连接公司内网/VPN。',
      CONNECTION_REFUSED: '目标端口拒绝连接，请检查 Jira 地址和端口是否正确。',
      TIMEOUT: '连接 Jira 超时，请检查网络或 VPN 状态。',
      RATE_LIMITED: 'Jira 返回限流（HTTP 429），请稍后再试。',
      UNREACHABLE: '无法连接 Jira，请检查地址、网络、SSO 跳转或证书。',
    };
    const clock = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false });
    const RULES = [
      ['哪些操作需要你确认？', '查询工单、查工时、查节假日和体检不需要确认。补记、调整、删除工时，以及克隆建单、验收清单修改、状态流转，提交前都会在对话里先列出完整台账；只有你本人确认这一批台账后，才会提交给 Jira。改了内容、换了账号或过期，都要重新确认。'],
      ['工时记在哪里？', 'BA、DA 的工时记在指定的 Epic；其他角色只记在分配给本人的 Sub-task。默认仅提示不拦截；本机配置 ownership.mode=enforce 后才拦截。验号（确认身份）和项目权限分别检查，不因为同一个人能登录就默认可代办。'],
      ['怎么防止超时和重复？', '同一人每天合计不超过 8 小时，开启跨工单月度校验后合计范围覆盖该账号在本机配置里被授权的项目；未授权的项目看不到也不计入，所以请把本人会记工时的项目都列进账号配置。作者、工单、日期、时长相同，且备注去掉首尾空白后也相同，视为重复。同一批台账里的删除行不会提前释放当天的 8 小时额度。任何一项查不全就不写入。'],
      ['补记的日期和备注怎么填？', '按每天实际做的内容填写，助手不会编造备注。日期区间补记会跳过已核实的休息日；没指定开始时间时，默认落在北京时间 20:00–21:59。'],
      ['调整、删除和恢复工时？', '调整按 Worklog ID 原地改时长，保留原作者、日期、开始时间、备注和剩余估时；删除前先冻结原始快照（含备注），提交前再次确认未被改动，删除后回读确认已不存在。调整和删除都可以作用于他人的工时（由当前启用账号代办，Jira 服务端校验权限），确认台账会明确列出目标工时的作者；每日 8 小时与重复校验按目标作者统计。补记仍记在当前账号名下，并校验子任务指派。之后可从回执恢复，按原备注、时长和开始时间以原作者账号重建为新工时；找不到原作者的启用账号时跳过并说明，已有相同工时不重复恢复。'],
      ['克隆、验收清单和状态流转？', '克隆按本机配置复制字段（含原始估时，无单位自动补 h）并做必填校验，子任务必须指定父项；支持一次克隆多份（count）或多个来源（sources），选项字段按本机映射把显示名转成选项 ID（映射不到会列出候选），选择器字段沿用 key: 前缀。验收清单只能把未勾选项改为已勾选，不能回退、不能勾选分组标题，可一次处理多个工单，提交时还需显式确认接受。状态流转可一次处理多个工单或一个筛选范围，按配置状态链或指定目标；目标有多步时逐步流转并跳过不可用的中间步，每步只传该步屏幕字段，流转到完成前要求验收清单全部勾选，最后回读状态与解决结果。'],
      ['哪些查询不写入？', '查工时（按工单、Epic、JQL 或项目筛选，作者可按键值、登录名或显示名匹配，可分组和导出 CSV/JSON/XLSX；按工单分组附带估时、关系、类型、状态、指派、摘要与有无工时标记）、节假日、运行记录和体检都是只读；导出文件只写到本机目录。不做任意 API 透传、删除工单、改权限或跨项目搬移。'],
      ['写完怎么核对？', '逐条回读实际存下的内容，再复核涉及月份的可见工时。遇到结果不确定，暂停剩余写入并标记待核实，不会自动重发。'],
    ];

    const CSS = `
.ja{color-scheme:light;color:#14171f;font:14px/1.55 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif;max-width:760px;margin:0 auto;padding:26px 32px 72px;background:#fff;-webkit-font-smoothing:antialiased}
.ja *{box-sizing:border-box}
.ja h1{margin:0;font-size:20px;font-weight:600;letter-spacing:-.02em}
.ja-sub{margin:6px 0 18px;color:#4b5563;font-size:13px}
.ja-tabs{display:inline-flex;gap:2px;background:#f4f6fa;border-radius:8px;padding:2.5px;margin:0 0 16px}
.ja-tabs button{appearance:none;border:0;background:transparent;color:#4b5563;font:inherit;font-size:13px;font-weight:500;padding:5px 14px;border-radius:6px;cursor:pointer}
.ja-tabs button:hover{color:#14171f}
.ja-tabs button[aria-pressed="true"]{background:#fff;color:#14171f;box-shadow:0 1px 2px rgba(15,23,42,.06)}
.ja-card{background:#fff;border:1px solid #e8ecf2;border-radius:12px;padding:16px 18px;margin:0 0 14px}
.ja-card h2{margin:0;font-size:14px;font-weight:600}
.ja-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:4px}
.ja-desc{margin:2px 0 10px;color:#8b94a5;font-size:12.5px}
.ja-row{display:flex;align-items:flex-start;gap:12px;padding:9px 0;border-top:1px solid #f1f4f8}
.ja-row:first-of-type{border-top:0}
.ja-label{flex:0 0 84px;padding-top:6px;color:#4b5563;font-size:12.5px;font-weight:500}
.ja-grow{flex:1;min-width:0}
.ja-input{width:100%;border:1px solid #d7dde8;border-radius:8px;padding:6px 10px;font:inherit;font-size:13px;color:#14171f;background:#fff;outline:none}
.ja-input:focus{border-color:#4d6bfe;box-shadow:0 0 0 3px rgba(77,107,254,.10)}
.ja-input::placeholder{color:#b3bccb}
.ja-input:disabled{background:#f4f6fa;color:#8b94a5}
.ja-chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.ja-chip{display:inline-flex;align-items:center;gap:2px;background:#eef2ff;border:1px solid #d4deff;color:#3b58ee;border-radius:999px;padding:1px 4px 1px 9px;font-size:12.5px;font-weight:500}
.ja-chip button{appearance:none;border:0;background:transparent;color:#4d6bfe;cursor:pointer;font-size:13px;line-height:1;padding:2px 5px;border-radius:999px}
.ja-chip button:hover{background:#dfe6ff}
.ja-inline{display:flex;gap:8px;align-items:center}
.ja-inline .ja-input{flex:1}
.ja-btn{appearance:none;border:1px solid #d7dde8;background:#fff;color:#14171f;font:inherit;font-size:12.5px;font-weight:500;padding:5px 10px;border-radius:8px;cursor:pointer;white-space:nowrap}
.ja-btn:hover:not(:disabled){background:#f4f6fa;border-color:#c7d0df}
.ja-btn:disabled{opacity:.48;cursor:default}
.ja-btn-primary{background:#14171f;border-color:#14171f;color:#fff}
.ja-btn-primary:hover:not(:disabled){background:#2a2f3a;border-color:#2a2f3a}
.ja-btn-danger{color:#e11d48;border-color:#fecdd3;background:#fff1f2}
.ja-btn-danger:hover:not(:disabled){background:#ffe4e8;border-color:#fda4af}
.ja-btn-sm{padding:3px 8px;font-size:12px}
.ja-table{width:100%;border-collapse:collapse;table-layout:fixed}
.ja-table th{text-align:left;font-size:11.5px;font-weight:500;color:#8b94a5;padding:4px 6px 8px;border-bottom:1px solid #e8ecf2;white-space:nowrap}
.ja-table td{padding:10px 6px;border-bottom:1px solid #f1f4f8;vertical-align:top}
.ja-table tr:last-child td{border-bottom:0}
.ja-table th:first-child,.ja-table td:first-child{padding-left:0}
.ja-table th:last-child,.ja-table td:last-child{padding-right:0}
.ja-checks{display:flex;flex-wrap:wrap;gap:4px 10px;padding-top:4px}
.ja-check{display:inline-flex;align-items:center;gap:4px;font-size:12.5px;color:#14171f;white-space:nowrap}
.ja-check input{accent-color:#4d6bfe;margin:0}
.ja-badge{display:inline-flex;align-items:center;border-radius:999px;padding:1px 8px;font-size:11.5px;font-weight:500;white-space:nowrap}
.ja-badge[data-tone="good"]{color:#15803d;background:#f0fdf4;border:1px solid #bbf7d0}
.ja-badge[data-tone="warn"]{color:#b45309;background:#fffbeb;border:1px solid #fde68a}
.ja-badge[data-tone="bad"]{color:#e11d48;background:#fff1f2;border:1px solid #fecdd3}
.ja-badge[data-tone="muted"]{color:#4b5563;background:#f4f6fa;border:1px solid #e8ecf2}
.ja-evidence{margin-top:4px;font-size:11.5px;color:#8b94a5;line-height:1.45;overflow-wrap:anywhere}
.ja-actions{display:flex;flex-wrap:wrap;gap:4px;justify-content:flex-end}
.ja-token-note{margin-top:3px;font-size:11px;color:#8b94a5}
.ja-empty{padding:18px 0 6px;color:#8b94a5;font-size:13px;text-align:center}
.ja-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
.ja-notice{margin:10px 0 0;font-size:12.5px;color:#4b5563;min-height:18px;overflow-wrap:anywhere}
.ja-notice[data-tone="ok"]{color:#15803d}
.ja-notice[data-tone="bad"]{color:#b91c1c;padding:8px 10px;border-radius:8px;background:#fff1f2;border:1px solid #fecdd3}
.ja-banner{margin:0 0 12px;padding:8px 10px;border-radius:8px;font-size:12.5px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;overflow-wrap:anywhere}
.ja-banner.bad{color:#b91c1c;background:#fff1f2;border-color:#fecdd3}
.ja-hint{margin:6px 0 0;font-size:12px;color:#8b94a5}
.ja-rules dt{margin-top:14px;font-weight:600;font-size:13px}
.ja-rules dd{margin:4px 0 0;color:#4b5563;font-size:12.5px}
.ja-ledger h2{margin:0;font-size:14px;font-weight:600}
.ja-ledger table{width:100%;border-collapse:collapse;font-size:12px}
.ja-ledger th{text-align:left;padding:6px 8px;color:#8b94a5;font-weight:500;border-bottom:1px solid #e8ecf2;white-space:nowrap}
.ja-ledger td{padding:7px 8px;border-bottom:1px solid #f1f4f8;vertical-align:top;overflow-wrap:anywhere}
.ja-ledger th:first-child,.ja-ledger td:first-child{padding-left:0}
.ja-ledger th:last-child,.ja-ledger td:last-child{padding-right:0}
.ja-meta{margin:8px 0 0;font-size:12px;color:#8b94a5}
.ja-meta dt{margin-top:6px;color:#8b94a5}
.ja-meta dd{margin:1px 0 0;color:#4b5563;overflow-wrap:anywhere}
.ja-wide{overflow-x:auto;margin-top:10px}
`;

    let seq = 0;
    const fromServer = (data) => ({
      instance: data.instance,
      projects: [...data.projects],
      projectInput: '',
      accounts: data.accounts.map((a) => ({ key: 'row-' + a.uf, original: a.uf, uf: a.uf, enabled: a.enabled,
        projects: [...a.projects], token: '', hasToken: a.hasToken, verification: a.verification, draftCheck: null })),
    });
    const sameList = (a, b) => a.length === b.length && a.every((p) => b.includes(p));
    function isDirty(form, server) {
      if (!form || !server) return false;
      if (form.instance !== server.instance || !sameList(form.projects, server.projects)) return true;
      if (form.accounts.length !== server.accounts.length) return true;
      return form.accounts.some((row, i) => {
        const saved = server.accounts[i];
        return !saved || row.original !== saved.uf || row.uf !== saved.uf || row.enabled !== saved.enabled ||
          !sameList(row.projects, saved.projects) || row.token !== '';
      });
    }
    function statusOf(row, saved) {
      if (!row.enabled) return ['已停用', 'muted'];
      if (row.draftCheck) {
        const result = row.draftCheck;
        if (result.status !== 'ok') return ['验证失败（待保存）', 'bad'];
        const outcomes = Object.values(result.projects ?? {});
        return outcomes.some((ok) => ok === false || (ok !== true && ok !== false))
          ? ['验证通过（待保存）', 'warn'] : ['验证通过（待保存）', 'good'];
      }
      if (!saved) return row.token ? ['待保存', 'warn'] : ['未设置令牌', 'warn'];
      if (!saved.hasToken) return row.token ? ['待保存', 'warn'] : ['未设置令牌', 'warn'];
      const result = saved.verification;
      if (!result) return ['待验证', 'warn'];
      if (result.status !== 'ok') return ['验证失败', 'bad'];
      const outcomes = Object.values(result.projects ?? {});
      return outcomes.some((ok) => ok !== true && ok !== false) ? ['已验证 · 部分项目未能检查', 'warn']
        : outcomes.some((ok) => ok === false) ? ['已验证 · 部分项目无权限', 'warn'] : ['已验证', 'good'];
    }
    function evidenceOf(row, saved, checking) {
      if (!row.enabled) return null;
      if (checking) return '正在验证…';
      if (row.draftCheck) {
        const result = row.draftCheck;
        if (result.status !== 'ok') return '草稿验证未通过：' + (REASON_TEXT[result.reason] || '请重新验证。') + '（尚未保存）';
        return '草稿验证通过 · ' + clock(result.at) + (result.projects ? '；项目权限：' +
          Object.entries(result.projects).map(([p, ok]) => p + (ok === true ? ' ✓' : ok === false ? ' ✗' : ' ?')).join('、') : '') +
          '（尚未保存，保存后生效）';
      }
      if (!saved || !saved.enabled) return null;
      if (!saved.hasToken) return row.token ? null : '还没有设置令牌，填入后保存。';
      const result = saved.verification;
      if (!result) return '尚未验证：点「验证」核对身份和项目权限。';
      if (result.status !== 'ok') return '验证未通过：' + (REASON_TEXT[result.reason] || '请重新验证。');
      return '已验证身份 · ' + clock(result.at) + (result.projects ? '；项目权限：' +
        Object.entries(result.projects).map(([p, ok]) => p + (ok === true ? ' ✓' : ok === false ? ' ✗' : ' ?')).join('、') : '');
    }

    function PanelIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M4 6h16M4 12h10M4 18h13' }));
    }

    let rpcClient = null;

    function AccountTab() {
      const [state, setState] = useState({ status: 'loading' });
      const [form, setForm] = useState(null);
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(false);
      const [verifying, setVerifying] = useState([]);
      const [confirmDelete, setConfirmDelete] = useState(null);

      function applySnapshot(data) {
        if (!data || typeof data !== 'object') { setState({ status: 'unavailable', code: 'INVALID_RESPONSE' }); return; }
        setState({ status: 'ready', data });
        setForm(data?.configured === true ? fromServer(data) : null);
      }
      function patchForm(data) {
        setForm((current) => {
          if (!current) return current;
          return { ...current, accounts: current.accounts.map((row) => {
            if (!row.original) return row;
            const saved = data.accounts?.find((a) => a.uf === row.original);
            return saved ? { ...row, hasToken: saved.hasToken, verification: saved.verification } : row;
          }) };
        });
      }
      async function callRpc(payload) {
        const res = await rpcClient.call('/api', RPC_METHOD, payload);
        if (res && typeof res === 'object' && 'ok' in res) {
          if (res.ok) return res.value;
          const code = res.error?.code || 'REQUEST_REJECTED';
          throw Object.assign(new Error(code), { data: { error: code, ...(res.error?.details ?? {}) } });
        }
        return res;
      }
      async function load() {
        setState({ status: 'loading' });
        try {
          if (rpcClient) {
            applySnapshot(await callRpc({ action: 'snapshot' }));
            return;
          }
          const response = await fetch(ENDPOINT, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
          if (!response.ok) throw new Error('HTTP_' + response.status);
          const json = await response.json().catch(() => null);
          if (!json || typeof json !== 'object') throw new Error('INVALID_RESPONSE');
          applySnapshot(json);
        } catch (error) { setState({ status: 'unavailable', code: /^(?:HTTP_\d+|INVALID_RESPONSE)$/.test(error?.message ?? '') ? error.message : '' }); }
      }
      useEffect(() => { void load(); }, []);

      async function post(body) {
        if (rpcClient) return callRpc(body);
        const response = await fetch(ENDPOINT, { method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw Object.assign(new Error(data.error || 'HTTP_' + response.status), { data });
        return data;
      }
      const explain = (error) => error.message === 'INVALID_SETTINGS'
        ? (REASONS[error.data?.reason] || '内容不符合要求，请检查后重试。')
        : (EXPLAIN[error.message] || ('操作未完成，请刷新后重试（' + error.message + '）。'));
      // A stale draft must not be replayed: save replaces the whole account list,
      // so retrying it would silently drop whoever changed the config meanwhile.
      async function recover(error) {
        if (RELOAD.has(error.message)) await load();
        setNotice({ tone: 'bad', code: error.message, text: explain(error) });
      }
      async function verify(uf, digest, { draft = null, rowKey = null } = {}) {
        const track = rowKey ?? uf;
        setVerifying((list) => [...list, track]);
        try {
          const data = await post({ action: 'verify', digest, uf, ...(draft ? { draft } : {}) });
          if (draft) {
            setForm((f) => (f ? { ...f, accounts: f.accounts.map((r) => r.key === rowKey ? { ...r, draftCheck: data.verification } : r) } : f));
          } else {
            setState({ status: 'ready', data });
            patchForm(data);
          }
          return data;
        } catch (error) { await recover(error); return null; }
        finally { setVerifying((list) => list.filter((item) => item !== track)); }
      }
      // After a save, accounts whose token has not been checked yet are verified right away.
      async function verifyPending(data) {
        let latest = data;
        for (const account of data.accounts) {
          if (!account.enabled || !account.hasToken || account.verification) continue;
          latest = await verify(account.uf, latest.digest, { rowKey: 'row-' + account.uf }) || latest;
        }
      }
      const patchField = (patch) => setForm((f) => (f ? { ...f, ...patch,
        ...(('instance' in patch || 'projects' in patch) ? { accounts: f.accounts.map((r) => ({ ...r, draftCheck: null })) } : {}) } : f));
      const patchRow = (key, patch) => setForm((f) => (f ? { ...f, accounts: f.accounts.map((r) => r.key === key ? { ...r, ...patch, draftCheck: null } : r) } : f));
      // Build the read-only verification request for the visible draft. The token
      // travels only over this owner-only route and is never persisted by verify.
      function draftVerify(row) {
        const instance = normalizeInstance(form.instance);
        if (!instance) return { error: INSTANCE_HINT };
        const uf = row.uf.trim();
        if (!UF_OK.test(uf)) return { error: '账号允许字母、数字、点、@、下划线和短横线，长度 1–64。' };
        const projects = form.projects.filter((p) => row.projects.includes(p));
        if (!projects.length) return { error: '账号 ' + uf + ' 至少选择一个允许项目。' };
        const token = row.token.trim();
        if (token.length > 1024) return { error: '令牌过长（最多 1024 个字符）。' };
        if (/\s/.test(token)) return { error: '令牌或密码不能包含空格。' };
        return { uf, draft: { instance, projects, ...(token ? { token } : {}),
          ...(row.original ? { credentialUf: row.original } : {}) } };
      }

      function addRow() {
        setNotice(null); setConfirmDelete(null);
        setForm((f) => (f ? { ...f, accounts: [...f.accounts, { key: 'new-' + (++seq), original: null, uf: '', enabled: true,
          projects: [], token: '', hasToken: false, verification: null, draftCheck: null }] } : f));
      }
      function addScopeProject() {
        const p = form.projectInput.trim().toUpperCase();
        if (!PROJECT_OK.test(p)) { setNotice({ tone: 'bad', text: '项目 key 需以大写字母开头，仅含大写字母、数字和下划线。' }); return; }
        setNotice(null);
        patchField({ projectInput: '', projects: form.projects.includes(p) ? form.projects : [...form.projects, p] });
      }
      function removeScopeProject(p) {
        const stuck = form.accounts.filter((r) => r.projects.length === 1 && r.projects[0] === p);
        if (stuck.length) {
          setNotice({ tone: 'bad', text: '项目 ' + p + ' 是账号 ' + stuck.map((r) => r.uf || '新账号').join('、') + ' 的唯一项目：请先调整或删除该账号。' });
          return;
        }
        setNotice(null);
        setForm((f) => ({ ...f, projects: f.projects.filter((x) => x !== p),
          accounts: f.accounts.map((r) => ({ ...r, projects: r.projects.filter((x) => x !== p) })) }));
      }
      function toggleRowProject(row, p) {
        patchRow(row.key, { projects: row.projects.includes(p) ? row.projects.filter((x) => x !== p) : [...row.projects, p] });
      }
      function reset() {
        setNotice(null); setConfirmDelete(null);
        if (state.data?.configured === true) setForm(fromServer(state.data));
      }
      async function save() {
        if (!form || !state.data || busy) return;
        setNotice(null); setConfirmDelete(null);
        const instance = normalizeInstance(form.instance);
        if (!instance) { setNotice({ tone: 'bad', text: INSTANCE_HINT }); return; }
        if (!form.projects.length) { setNotice({ tone: 'bad', text: '项目范围至少保留一个项目。' }); return; }
        const seen = new Set();
        const accounts = [];
        for (const row of form.accounts) {
          const uf = row.uf.trim();
          if (!UF_OK.test(uf)) { setNotice({ tone: 'bad', text: '账号允许字母、数字、点、@、下划线和短横线，长度 1–64。' }); return; }
          const upper = uf.toUpperCase();
          if (seen.has(upper)) { setNotice({ tone: 'bad', text: '账号 UF 不能重复（不区分大小写）。' }); return; }
          seen.add(upper);
          const projects = form.projects.filter((p) => row.projects.includes(p));
          if (!projects.length) { setNotice({ tone: 'bad', text: '账号 ' + uf + ' 至少选择一个允许项目。' }); return; }
          const token = row.token.trim();
          if (token.length > 1024) { setNotice({ tone: 'bad', text: '令牌过长（最多 1024 个字符）。' }); return; }
          if (/\s/.test(token)) { setNotice({ tone: 'bad', text: '令牌或密码不能包含空格。' }); return; }
          accounts.push({ uf, enabled: row.enabled, projects, ...(token ? { token } : {}) });
        }
        setBusy(true);
        try {
          const data = await post({ action: 'save', digest: state.data.digest, instance, projects: [...form.projects], accounts });
          applySnapshot(data);
          setNotice({ tone: 'ok', text: '已保存。' });
          await verifyPending(data);
        } catch (error) { await recover(error); }
        finally { setBusy(false); }
      }

      if (state.status === 'loading') return h('p', { className: 'ja-notice', role: 'status' }, '正在读取配置…');
      if (state.status !== 'ready') {
        return h('section', { className: 'ja-card' },
          h('h2', null, '账号配置'),
          h('p', { className: 'ja-desc' }, '当前未连接配置服务（需要 DSH 桌面端的本地网关）。' + (state.code ? '（' + state.code + '）' : '')),
          h('div', { className: 'ja-bar' }, h('button', { type: 'button', className: 'ja-btn', onClick: () => void load() }, '重新读取')));
      }
      if (state.data.configured !== true) {
        return h('section', { className: 'ja-card' },
          h('h2', null, '账号配置'),
          h('p', { className: 'ja-desc' }, state.data.reason === 'NO_CONFIG_PATH' ? '尚未指定配置文件（插件条目 configPath）。' : '未能读取配置文件，自动创建模板也未成功。已有文件不会被覆盖，请检查文件内容或路径权限后重试：'),
          state.data.path ? h('p', { className: 'ja-hint' }, state.data.path) : null,
          h('div', { className: 'ja-bar' }, h('button', { type: 'button', className: 'ja-btn', onClick: () => void load() }, '重新读取')));
      }
      const data = state.data;
      const dirty = isDirty(form, data);
      const locked = busy || verifying.length > 0;
      const checking = (uf) => verifying.includes(uf);
      const savedOf = (row) => (row.original ? data.accounts.find((a) => a.uf === row.original) ?? null : null);
      const connectionDirty = form.instance !== data.instance || !sameList(form.projects, data.projects);
      // Only rows whose own values or the connection settings differ need the
      // unsaved-draft verification path; a clean row keeps the saved path even
      // while another row is being edited.
      const rowDirty = (row) => {
        const saved = savedOf(row);
        return !saved || row.uf !== saved.uf || row.enabled !== saved.enabled ||
          !sameList(row.projects, saved.projects) || row.token !== '';
      };

      const connectionCard = h('section', { className: 'ja-card', 'aria-label': '连接设置' },
        h('h2', null, '连接设置'),
        h('p', { className: 'ja-desc' }, 'Jira 基础地址与可维护的项目范围。地址或范围变更后，相关账号需要重新验证。'),
        h('div', { className: 'ja-row' },
          h('label', { className: 'ja-label', htmlFor: 'ja-instance' }, 'Jira 地址'),
          h('div', { className: 'ja-grow' },
            h('input', { id: 'ja-instance', className: 'ja-input', value: form.instance, disabled: locked,
              onChange: (e) => patchField({ instance: e.target.value }), placeholder: 'https://jira.corp.com 或 https://portal.corp.com/jira',
              autoComplete: 'off', spellCheck: false, 'aria-label': 'Jira 地址' }),
            data.instance.endsWith('.example.com')
              ? h('p', { className: 'ja-hint', role: 'status' }, '当前是示例地址，请把「Jira 地址」改成你们公司的 Jira 地址。') : null)),
        h('div', { className: 'ja-row' },
          h('span', { className: 'ja-label' }, '项目范围'),
          h('div', { className: 'ja-grow' },
            h('div', { className: 'ja-chips' },
              form.projects.map((p) => h('span', { key: p, className: 'ja-chip', 'aria-label': '项目 ' + p }, p,
                h('button', { type: 'button', disabled: locked, 'aria-label': '移除项目 ' + p, onClick: () => removeScopeProject(p) }, '×'))),
              h('input', { className: 'ja-input', style: { width: 150, flex: '0 0 150px' }, value: form.projectInput, disabled: locked,
                onChange: (e) => patchField({ projectInput: e.target.value }), placeholder: '添加项目，如 DEMO',
                'aria-label': '新项目', autoComplete: 'off' }),
              h('button', { type: 'button', className: 'ja-btn', disabled: locked, onClick: addScopeProject }, '添加项目')))));

      const rows = form.accounts.map((row) => {
        const saved = savedOf(row);
        const [label, tone] = statusOf(row, saved);
        const evidence = evidenceOf(row, saved, checking(row.key));
        const isChecking = checking(row.key);
        const hasCredential = row.token !== '' || saved?.hasToken === true;
        const affected = connectionDirty || rowDirty(row);
        const verifyDisabled = locked || (affected
          ? (!row.enabled || !hasCredential || !row.projects.some((p) => form.projects.includes(p)))
          : (!row.original || !saved?.enabled || !saved?.hasToken));
        const tokenPlaceholder = saved?.hasToken ? '已保存；留空保留，填入则替换' : '个人访问令牌或密码';
        const removing = confirmDelete === row.key;
        return h('tr', { key: row.key, 'data-row': row.key, 'aria-label': '账号行 ' + (row.original ?? (row.uf || row.key)) },
          h('td', null,
            h('input', { className: 'ja-input', value: row.uf, disabled: locked || row.original !== null,
              onChange: (e) => patchRow(row.key, { uf: e.target.value }), placeholder: '例如 uf000000',
              autoComplete: 'off', spellCheck: false, 'aria-label': '账号 ' + row.key })),
          h('td', null,
            h('input', { type: 'password', className: 'ja-input', value: row.token, disabled: locked,
              onChange: (e) => patchRow(row.key, { token: e.target.value }), autoComplete: 'new-password', maxLength: 1024,
              placeholder: tokenPlaceholder, 'aria-label': '令牌 ' + row.key }),
            h('div', { className: 'ja-token-note' }, saved?.hasToken ? '已保存令牌，留空保留；只写不回显。' : '令牌只写不回显，加密保存在本机。')),
          h('td', null,
            h('div', { className: 'ja-checks' }, form.projects.map((p) => h('label', { key: p, className: 'ja-check' },
              h('input', { type: 'checkbox', checked: row.projects.includes(p), disabled: locked,
                'aria-label': '允许项目 ' + row.key + ' ' + p, onChange: () => toggleRowProject(row, p) }), p)))),
          h('td', null,
            h('span', { className: 'ja-badge', 'data-tone': tone }, label),
            evidence ? h('div', { className: 'ja-evidence' }, evidence) : null),
          h('td', null,
            h('div', { className: 'ja-actions' },
              h('button', { type: 'button', className: 'ja-btn ja-btn-sm', disabled: verifyDisabled,
                onClick: () => {
                  setNotice(null);
                  if (!affected) { void verify(row.original, data.digest, { rowKey: row.key }); return; }
                  const built = draftVerify(row);
                  if (built.error) { setNotice({ tone: 'bad', text: built.error }); return; }
                  void verify(built.uf, data.digest, { draft: built.draft, rowKey: row.key }).then((res) => {
                    if (!res) return;
                    const v = res.verification;
                    setNotice({ tone: v.status === 'ok' ? 'ok' : 'bad',
                      text: v.status === 'ok' ? '草稿验证通过（尚未保存），保存后生效。' :
                        '草稿验证未通过：' + (REASON_TEXT[v.reason] || '请重新验证。') });
                  });
                } }, isChecking ? '验证中…' : '验证'),
              h('button', { type: 'button', className: 'ja-btn ja-btn-sm', disabled: locked,
                onClick: () => patchRow(row.key, { enabled: !row.enabled }) }, row.enabled ? '停用' : '启用'),
              removing
                ? [h('button', { key: 'yes', type: 'button', className: 'ja-btn ja-btn-sm ja-btn-danger', disabled: locked,
                    onClick: () => {
                      setConfirmDelete(null);
                      setNotice({ tone: 'ok', text: '已移除账号 ' + (row.original ?? (row.uf || '新账号')) + '，保存后生效。' });
                      setForm((f) => ({ ...f, accounts: f.accounts.filter((r) => r.key !== row.key) }));
                    } }, '确认删除'),
                  h('button', { key: 'no', type: 'button', className: 'ja-btn ja-btn-sm', disabled: locked,
                    onClick: () => setConfirmDelete(null) }, '取消')]
                : h('button', { type: 'button', className: 'ja-btn ja-btn-sm', disabled: locked,
                    onClick: () => { setNotice(null); setConfirmDelete(row.key); } }, '删除'))));
      });

      const accountsCard = h('section', { className: 'ja-card', 'aria-label': '账号' },
        h('div', { className: 'ja-head' },
          h('div', null,
            h('h2', null, '账号'),
            h('p', { className: 'ja-desc', style: { margin: '2px 0 0' } }, '每位同事一行，可读可写；勾选允许的项目，右侧可单独验证。')),
          h('button', { type: 'button', className: 'ja-btn', disabled: locked, onClick: addRow }, '添加账号')),
        data.storeError ? h('p', { className: 'ja-banner bad', role: 'alert' }, '令牌存储无法读取（' + data.storeError + '），令牌与验证状态未知；请排查后再验证。') : null,
        form.accounts.length === 0
          ? h('p', { className: 'ja-empty', role: 'status' }, '还没有账号。点「添加账号」录入第一位同事的账号、允许项目和令牌。')
          : h('div', { className: 'ja-wide' },
            h('table', { className: 'ja-table' },
              h('colgroup', null,
                h('col', { style: { width: '17%' } }), h('col', { style: { width: '25%' } }), h('col', { style: { width: '17%' } }),
                h('col', { style: { width: '23%' } }), h('col', { style: { width: '18%' } })),
              h('thead', null, h('tr', null, ['账号（UF）', '令牌', '允许项目', '状态', '操作'].map((label) => h('th', { key: label, scope: 'col' }, label)))),
              h('tbody', null, rows))));

      return h('form', { onSubmit: (e) => { e.preventDefault(); void save(); }, noValidate: true },
        connectionCard,
        accountsCard,
        h('p', { className: 'ja-notice', role: 'status', 'data-tone': notice?.tone }, notice?.text ?? ''),
        h('div', { className: 'ja-bar' },
          h('button', { type: 'submit', className: 'ja-btn ja-btn-primary', disabled: locked || !dirty }, busy ? '保存中…' : '保存更改'),
          h('button', { type: 'button', className: 'ja-btn', disabled: locked || !dirty, onClick: reset }, '撤销'),
          h('button', { type: 'button', className: 'ja-btn', disabled: locked,
            onClick: () => { setNotice(null); setConfirmDelete(null); void load(); } }, '刷新'),
          dirty ? h('span', { className: 'ja-hint', style: { margin: 0 } }, '有未保存的更改') : null));
    }

    function RulesTab() {
      return h('section', { className: 'ja-card ja-rules' },
        h('h2', null, '规则说明'),
        h('p', { className: 'ja-desc' }, '只读 · 首版固定规则，暂不支持在此修改。查询不写入；补记和调整都需要你确认完整台账。'),
        h('dl', null, RULES.flatMap(([title, text]) => [
          h('dt', { key: title }, title),
          h('dd', { key: title + '#' }, text)])));
    }

    function JiraAssistantPage() {
      const [tab, setTab] = useState('accounts');
      const items = [['accounts', '账号配置'], ['rules', '规则说明']];
      return h('main', { 'aria-label': 'Jira 助手', className: 'ja' },
        h('style', null, CSS),
        h('h1', null, 'Jira 助手'),
        h('p', { className: 'ja-sub' }, '为同事快速维护jira任务和log，减轻维护台账工作。'),
        h('nav', { 'aria-label': 'Jira 助手页面', className: 'ja-tabs' },
          items.map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': tab === id, onClick: () => setTab(id) }, label))),
        h('div', { hidden: tab !== 'accounts' }, h(AccountTab)),
        h('div', { hidden: tab !== 'rules' }, h(RulesTab)));
    }

    const VALID_OPS = new Set(['add', 'adjust', 'delete', 'create', 'clone', 'update', 'acc', 'transition', 'comment']);
    const OP_TEXT = {
      add: '新增工时', adjust: '调整工时', delete: '删除工时', create: '新建工单',
      clone: '克隆工单', update: '修改工单', acc: '验收清单', transition: '状态流转', comment: '添加评论',
    };
    function readBatch(block) {
      if (block?.isError || !Array.isArray(block?.content) || block.content.length !== 1) return null;
      const [item] = block.content;
      if (item?.type !== 'text' || typeof item.text !== 'string' || item.text.length > 131072) return null;
      try {
        const data = JSON.parse(item.text);
        if (data?.synthetic !== false || typeof data.batchId !== 'string' || typeof data.digest !== 'string' ||
          !Array.isArray(data.rows) || data.rows.length > 100 ||
          !data.rows.every((row) => row && VALID_OPS.has(row.op) && typeof row.uf === 'string' && typeof row.state === 'string' &&
            (!['add', 'adjust'].includes(row.op) || (Number.isSafeInteger(row.seconds) && row.seconds > 0)))) return null;
        return data;
      } catch { return null; }
    }
    const printable = (value) => typeof value === 'string' || typeof value === 'number' ? String(value) : '—';
    const duration = (seconds) => Number.isSafeInteger(seconds) && seconds >= 0 ? seconds + ' 秒' : '—';
    const expiry = (date) => Number.isSafeInteger(date) && Math.abs(date) <= 8640000000000000 ? new Date(date).toISOString() : printable(date);
    const BATCH_STATUS = { preview: '待审批预览', approving: '审批中', executing: '提交中', completed: '已完成', paused: '已暂停',
      rejected: '已拒绝', cancelled: '已取消', unavailable: '审批不可用', expired: '已过期', stale: '配置已变更', reconciled: '已核对' };
    const ROW_STATE = { pending: ['待执行', 'muted'], dispatching: ['提交中', 'warn'], verified: ['已核实', 'good'],
      failed: ['失败', 'bad'], unknown: ['待核实', 'warn'], not_applied: ['未写入', 'muted'],
      needs_reconcile: ['待人工核对', 'warn'], not_executed: ['未执行', 'muted'] };
    const WARNINGS = {
      DAILY_TOTAL_SCOPE_LIMITED: '每日 8 小时合计仅覆盖本批次涉及的工单，未跨工单查询；请留意其他工单的工时。',
      OWNERSHIP_SUBTASK_ASSIGNEE: '仅子任务校验负责人必须是本账号；非子任务按账号可访问范围处理。',
    };
    const APPROVAL = { 'allowed-once': '已允许一次', rejected: '已拒绝', cancelled: '已取消', unavailable: '审批不可用' };

    function LedgerView({ phase, block }) {
      if (phase !== 'result') return h('p', { className: 'ja-ledger ja-meta', role: 'status' }, '正在准备 Jira 台账…');
      const data = readBatch(block);
      if (!data) return h('p', { className: 'ja-ledger ja-meta', role: 'status' }, block?.isError ? 'Jira 台账工具未能完成。' : '返回结果不符合台账格式，未渲染。');
      const isIssue = data.rows.some((r) => ['create', 'clone', 'update', 'acc', 'transition', 'comment'].includes(r.op));
      const status = BATCH_STATUS[data.status] || printable(data.status);
      const tone = data.status === 'completed' ? 'good' : ['paused', 'preview', 'reconciled'].includes(data.status) ? 'warn'
        : ['rejected', 'cancelled', 'unavailable', 'expired', 'stale'].includes(data.status) ? 'muted' : 'warn';
      const headers = isIssue
        ? ['#', '操作', '账号', '目标', '变更内容', '状态']
        : ['#', '操作', '账号', '工单', '业务日期', '开始时间（原 → 拟）', '时长（原 → 拟）', 'Worklog ID', '备注', '状态'];
      const warnings = Array.isArray(data.warnings) ? data.warnings : [];
      const approval = data.approval && typeof data.approval === 'object' ? data.approval : null;
      const describeIssueRow = (row) => {
        if (row.op === 'create') return '新建 [' + printable(row.targetProject) + '] ' + printable(row.payload?.summary);
        if (row.op === 'clone') return '克隆 ' + printable(row.source) + ' → ' + printable(row.targetProject) + '：' + printable(row.payload?.summary);
        if (row.op === 'update') return '修改字段：' + Object.keys(row.payload ?? {}).join(', ');
        if (row.op === 'transition') return printable(row.fromName) + ' → ' + printable(row.toName) + (row.resolution ? '（' + row.resolution + '）' : '');
        if (row.op === 'acc') return '验收清单更新（' + (Array.isArray(row.after) ? row.after.filter((i) => !i.isHeader && i.checked).length : 0) + ' 项已勾选）';
        if (row.op === 'comment') return '评论：' + printable(row.body).slice(0, 100);
        return printable(row.op);
      };
      return h('section', { className: 'ja ja-ledger', 'aria-label': isIssue ? 'Jira 工单台账' : 'Jira 工时台账' },
        h('style', null, CSS),
        h('div', { className: 'ja-card' },
          h('div', { className: 'ja-head' },
            h('h2', null, isIssue ? 'Jira 工单台账' : 'Jira 工时台账'),
            h('span', { className: 'ja-badge', 'data-tone': tone }, status)),
          h('p', { className: 'ja-desc' }, '业务时区：' + printable(data.zone) + '；共 ' + data.rows.length + ' 行' + (isIssue ? '。' : '；剩余估时不变。')),
          warnings.map((code) => h('p', { key: code, className: 'ja-banner' }, WARNINGS[code] || printable(code))),
          data.rows.length ? h('div', { className: 'ja-wide', tabIndex: 0, role: 'region', 'aria-label': isIssue ? '工单行' : '工时行' },
            h('table', null,
              h('thead', null, h('tr', null, headers.map((label) => h('th', { key: label, scope: 'col' }, label)))),
              h('tbody', null, data.rows.map((row, i) => {
                const [stateLabel, stateTone] = ROW_STATE[row.state] || [printable(row.state), 'muted'];
                if (isIssue) {
                  return h('tr', { key: i },
                    h('td', null, printable(row.n ?? i + 1)),
                    h('td', null, OP_TEXT[row.op] || printable(row.op)),
                    h('td', null, printable(row.uf)),
                    h('td', null, printable(row.createdKey ?? (row.issue && row.issue !== '(new)' ? row.issue : row.targetProject))),
                    h('td', null, describeIssueRow(row)),
                    h('td', null,
                      h('span', { className: 'ja-badge', 'data-tone': stateTone }, stateLabel),
                      row.reason ? h('div', { className: 'ja-evidence' }, row.reason) : null));
                }
                const start = row.op === 'adjust' && row.before ? printable(row.before.start_time) + ' → ' + printable(row.start_time) : printable(row.start_time);
                const span = row.op === 'adjust' && row.before ? duration(row.before.seconds) + ' → ' + duration(row.seconds)
                  : row.op === 'delete' ? duration(row.before?.seconds ?? row.seconds) + ' → 删除' : duration(row.seconds);
                const id = row.worklogId ?? row.before?.id ?? '—';
                return h('tr', { key: i },
                  h('td', null, printable(row.n ?? i + 1)),
                  h('td', null, row.restore ? '恢复工时' : (OP_TEXT[row.op] || printable(row.op))),
                  h('td', null, printable(row.uf)),
                  h('td', null, printable(row.issue)),
                  h('td', null, printable(row.day)),
                  h('td', null, start),
                  h('td', null, span),
                  h('td', null, printable(id)),
                  h('td', null, printable(row.comment ?? row.before?.comment)),
                  h('td', null,
                    h('span', { className: 'ja-badge', 'data-tone': stateTone }, stateLabel),
                    row.reason ? h('div', { className: 'ja-evidence' }, row.reason + (row.createdId ? ' · #' + row.createdId : '')) : null));
              })))) : h('p', { className: 'ja-empty' }, '没有操作行。'),
          h('details', null,
            h('summary', { className: 'ja-meta' }, '批次信息'),
            h('dl', { className: 'ja-meta' },
              [['批次 ID', data.batchId], ['SHA-256 摘要', data.digest], ['有效期（UTC）', expiry(data.expiresAt)],
                ['实例', data.instance], ...(approval ? [['审批结果', APPROVAL[approval.outcome] || printable(approval.outcome)]] : [])]
                .flatMap(([label, value]) => [h('dt', { key: label }, label), h('dd', { key: label + '#' }, printable(value))])))));
    }

    return {
      name: 'jira-assistant',
      inject: ['slots'],
      apply(ctx) {
        if (typeof ctx.inject === 'function') {
          ctx.inject(['connection'], (connCtx) => {
            if (typeof connCtx.connection?.rpc?.call === 'function') {
              rpcClient = connCtx.connection.rpc;
              return () => { if (rpcClient === connCtx.connection.rpc) rpcClient = null; };
            }
          });
        }
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: 'Jira 助手',
        }, PanelIcon));
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, JiraAssistantPage));
        for (const key of TOOL_KEYS) {
          ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key }, LedgerView));
        }
      },
    };
  },
});

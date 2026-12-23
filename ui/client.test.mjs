import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
const snapshot = { configured: true, path: 'C:/cfg/jira.json', digest: 'a'.repeat(64), instance: 'https://jira-test.invalid',
  projects: ['DEMO', 'DEMO2'], accounts: [
    { uf: 'reader', enabled: true, projects: ['DEMO', 'DEMO2'], hasToken: true,
      verification: { status: 'ok', at: Date.UTC(2026, 11, 9, 8, 0), projects: { DEMO: true, DEMO2: true } } },
    { uf: 'writer-a', enabled: true, projects: ['DEMO'], hasToken: true, verification: null },
    { uf: 'writer-b', enabled: false, projects: ['DEMO2'], hasToken: false, verification: null }] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const TOOL_KEYS = ['jira_preview_worklogs', 'jira_commit_worklogs', 'jira_receipt', 'jira_reconcile_worklogs'];
const SUBTITLE = '为同事快速维护jira任务和log，减轻维护台账工作。';

function boot({ failFetch = false, data = snapshot } = {}) {
  let bundle; const slots = new Map(); const toolviews = new Map(); const calls = [];
  let cursor = 0, effectCursor = 0, state = []; const effectsRan = new Set();
  const box = { data, failFetch, verifyFail: false };
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v; }]; },
    useEffect(fn) { const i = effectCursor++; if (!effectsRan.has(i)) { effectsRan.add(i); fn(); } },
  };
  async function fetchMock(url, init = {}) {
    calls.push([url, init]);
    if (box.failFetch) throw new Error('offline');
    const current = box.data;
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.digest !== current.digest) return { ok: false, status: 409, json: async () => ({ error: 'STALE_SETTINGS' }) };
      if (body.action === 'verify') {
        if (body.draft) {
          const verification = box.verifyFail ? { status: 'failed', at: 5, reason: 'IDENTITY_MISMATCH' }
            : { status: 'ok', at: 5, projects: Object.fromEntries(body.draft.projects.map((p) => [p, true])) };
          return { ok: true, status: 200, json: async () => ({ verification }) };
        }
        const account = current.accounts.find((a) => a.uf === body.uf);
        if (!account?.hasToken) return { ok: false, status: 409, json: async () => ({ error: 'TOKEN_MISSING' }) };
        const verification = box.verifyFail ? { status: 'failed', at: 5, reason: 'IDENTITY_MISMATCH' }
          : { status: 'ok', at: 5, projects: Object.fromEntries(account.projects.map((p) => [p, true])) };
        box.data = { ...current, accounts: current.accounts.map((a) => a.uf === body.uf ? { ...a, verification } : a) };
        return { ok: true, status: 200, json: async () => box.data };
      }
      if (body.instance === 'https://reject.invalid') return { ok: false, status: 400, json: async () => ({ error: 'INVALID_SETTINGS', reason: 'INVALID_INSTANCE', field: 'instance' }) };
      const addressChanged = body.instance !== current.instance;
      const saved = body.accounts.map((a) => {
        const before = current.accounts.find((x) => x.uf === a.uf);
        const projectsChanged = !before || before.projects.length !== a.projects.length || !before.projects.every((p) => a.projects.includes(p));
        return { uf: a.uf, enabled: a.enabled, projects: a.projects,
          hasToken: a.token ? true : (before?.hasToken ?? false),
          verification: (a.token || addressChanged || projectsChanged) ? null : (before?.verification ?? null) };
      });
      box.data = { configured: true, path: current.path, digest: 'b'.repeat(64), instance: body.instance, projects: body.projects, accounts: saved };
      return { ok: true, status: 200, json: async () => box.data };
    }
    return { ok: true, status: 200, json: async () => box.data };
  }
  runInNewContext(source, { URL, window: { __ModuleLoader__: { load(r) { bundle = r; } } }, fetch: fetchMock });
  assert.equal(bundle.id, 'dsh-jira-assistant');
  const plugin = bundle.factory((key) => { assert.equal(key, 'react'); return react; });
  plugin.apply({ slots: {
    inject(name, register) { const before = slots.size + toolviews.size; register(); assert.ok(slots.size + toolviews.size > before, name); },
    register(config, render) {
      if (config.name === 'tool.call.toolview') toolviews.set(config.key, { config, render });
      else slots.set(config.name, { config, render });
    },
  } });
  function expand(tree) {
    if (Array.isArray(tree)) return tree.map(expand);
    if (!tree || typeof tree !== 'object') return tree;
    if (typeof tree.type === 'function') return expand(tree.type(tree.props));
    return { ...tree, children: expand(tree.children) };
  }
  return { slots, toolviews, calls, box, state, tick,
    render(element) { cursor = 0; effectCursor = 0; return expand(element); },
    page() { return this.render(slots.get('main').render()); },
    view(key, value) { return this.render(toolviews.get(key).render(value)); } };
}
function nodes(tree, type) {
  if (Array.isArray(tree)) return tree.flatMap((node) => nodes(node, type));
  if (!tree || typeof tree !== 'object') return [];
  return [...(tree.type === type ? [tree] : []), ...nodes(tree.children, type)];
}
const text = (tree) => JSON.stringify(tree);
// Text a user can read: string children only, never component props such as an input's value.
function words(tree) {
  if (Array.isArray(tree)) return tree.map(words).join('');
  if (!tree || typeof tree !== 'object') return typeof tree === 'string' ? tree : '';
  if (typeof tree.type === 'function') return words(tree.type(tree.props));
  return words(tree.children);
}
const button = (tree, label) => nodes(tree, 'button').filter((b) => words(b.children) === label || b.props?.['aria-label'] === label);
const field = (tree, label) => nodes(tree, 'input').find((i) => i.props['aria-label'] === label);
const rowOf = (tree, key) => nodes(tree, 'tr').find((tr) => tr.props?.['data-row'] === key);
const badges = (tree) => nodes(tree, 'span').filter((n) => n.props?.['data-tone']).map((n) => [n.children[0], n.props['data-tone']]);
const posts = (client) => client.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => JSON.parse(init.body));
const submit = (tree) => nodes(tree, 'form')[0].props.onSubmit({ preventDefault() {} });
async function settle(client) { for (let i = 0; i < 8; i++) await tick(); return client.page(); }

test('registers the sidebar row, main page and a ledger view for every batch tool', () => {
  const client = boot();
  assert.deepEqual([...client.slots.keys()].sort(), ['main', 'sidebar.panellist']);
  assert.deepEqual([...client.toolviews.keys()].sort(), [...TOOL_KEYS].sort());
  for (const entry of client.toolviews.values()) {
    assert.equal(entry.config.name, 'tool.call.toolview');
    assert.equal(typeof entry.render, 'function');
  }
  const row = client.slots.get('sidebar.panellist').config;
  assert.equal(row.id, 'jira-assistant');
  assert.equal(row.label, 'Jira 助手');
  assert.equal(row.order, 20);
  assert.equal(client.slots.get('main').config.key, 'jira-assistant');
});

test('the flat account page shows the exact subtitle, meeting-assistant tokens and a table of inline inputs', async () => {
  const client = boot();
  client.page();
  await settle(client);
  const page = client.page();
  const body = words(page);
  assert.ok(body.includes(SUBTITLE), 'exact subtitle');
  for (const value of ['Jira 地址', '项目范围', 'DEMO', 'DEMO2', '已验证身份', 'DEMO ✓', '尚未验证', '已保存令牌', '待验证', '已停用']) {
    assert.ok(text(page).includes(value), value);
  }
  assert.deepEqual(badges(page), [['已验证', 'good'], ['待验证', 'warn'], ['已停用', 'muted']]);
  assert.ok(!body.includes('高级'), 'the advanced details block is gone');
  assert.ok(!body.includes('只读查询') && !body.includes('代办写入'), 'no account kind labels');
  assert.ok(!text(page).includes('cred:') && !text(page).includes('t0ken'));
  assert.ok(!body.includes('C:/cfg/jira.json'), 'the config path is no longer shown');
  assert.equal(field(page, 'Jira 地址').props.value, 'https://jira-test.invalid');
  assert.equal(nodes(page, 'details').length, 0, 'no collapsible blocks left on the account page');
  const rows = nodes(page, 'tr').filter((tr) => tr.props?.['data-row']);
  assert.deepEqual(rows.map((tr) => tr.props['data-row']), ['row-reader', 'row-writer-a', 'row-writer-b']);
  assert.equal(field(rowOf(page, 'row-reader'), '账号 row-reader').props.disabled, true, 'existing UF is not renamed inline');
  const token = field(rowOf(page, 'row-writer-a'), '令牌 row-writer-a');
  assert.equal(token.props.type, 'password');
  assert.equal(token.props.autoComplete, 'new-password');
  assert.equal(token.props.value, '');
  assert.equal(button(page, '保存更改')[0].props.disabled, true, 'nothing to save yet');
  assert.equal(button(page, '撤销')[0].props.disabled, true);
  // Styling uses the light meeting-assistant palette rather than currentColor wireframes.
  const css = nodes(page, 'style')[0].children[0];
  assert.match(css, /\.ja\{color-scheme:light;color:#14171f/);
  assert.match(css, /border:1px solid #e8ecf2;border-radius:12px/);
  assert.doesNotMatch(css, /currentColor/);
});

test('verifying uses saved state when clean and the unsaved draft when dirty', async () => {
  const client = boot();
  client.page();
  await settle(client);
  let page = client.page();
  assert.equal(button(rowOf(page, 'row-writer-b'), '验证')[0].props.disabled, true, 'a disabled account without token cannot be verified');
  button(rowOf(page, 'row-writer-a'), '验证')[0].props.onClick();
  page = await settle(client);
  assert.deepEqual(posts(client), [{ action: 'verify', digest: 'a'.repeat(64), uf: 'writer-a' }]);
  assert.deepEqual(badges(page), [['已验证', 'good'], ['已验证', 'good'], ['已停用', 'muted']]);
  assert.ok(words(page).includes('已验证身份') && words(page).includes('DEMO ✓'));
  // Editing marks the draft dirty: verification now tests the values on screen.
  field(rowOf(page, 'row-writer-a'), '令牌 row-writer-a').props.onChange({ target: { value: 'new-secret' } });
  page = client.page();
  assert.equal(button(rowOf(page, 'row-reader'), '验证')[0].props.disabled, false, 'a saved token can be tested against the draft');
  assert.equal(button(rowOf(page, 'row-writer-a'), '验证')[0].props.disabled, false, 'a typed token can be tested before saving');
  assert.equal(button(page, '保存更改')[0].props.disabled, false);
  assert.ok(words(page).includes('有未保存的更改'));
  button(rowOf(page, 'row-writer-a'), '验证')[0].props.onClick();
  page = await settle(client);
  assert.deepEqual(posts(client).at(-1), { action: 'verify', digest: 'a'.repeat(64), uf: 'writer-a',
    draft: { instance: 'https://jira-test.invalid', projects: ['DEMO'], token: 'new-secret', credentialUf: 'writer-a' } });
  assert.deepEqual(badges(page)[1], ['验证通过（待保存）', 'good']);
  assert.ok(words(page).includes('草稿验证通过'));
  assert.ok(!words(page).includes('new-secret'), 'the draft token is never shown');
  assert.equal(posts(client).filter((p) => p.action === 'save').length, 0, 'verification alone saves nothing');
  button(page, '撤销')[0].props.onClick();
  page = client.page();
  assert.equal(button(rowOf(page, 'row-reader'), '验证')[0].props.disabled, false);
  assert.equal(field(rowOf(page, 'row-writer-a'), '令牌 row-writer-a').props.value, '', 'undo discards the typed token');
  assert.ok(!JSON.stringify(client.state).includes('new-secret'));
});

test('a clean row keeps the saved verification path while another row is dirty', async () => {
  const client = boot();
  client.page();
  await settle(client);
  field(client.page(), '令牌 row-writer-a').props.onChange({ target: { value: 'new-secret' } });
  let page = client.page();
  button(rowOf(page, 'row-reader'), '验证')[0].props.onClick();
  page = await settle(client);
  assert.deepEqual(posts(client).at(-1), { action: 'verify', digest: 'a'.repeat(64), uf: 'reader' });
  assert.ok(words(page).includes('有未保存的更改'), 'the other row stays dirty');
  assert.equal(field(rowOf(page, 'row-writer-a'), '令牌 row-writer-a').props.value, 'new-secret', 'the dirty token survives the snapshot refresh');
  assert.deepEqual(badges(page)[0], ['已验证', 'good']);
  assert.equal(posts(client).filter((p) => p.action === 'save').length, 0);
});

test('a new account can be verified before saving without persisting the token or a verdict', async () => {
  const client = boot();
  client.page();
  await settle(client);
  button(client.page(), '添加账号')[0].props.onClick();
  let page = client.page();
  field(rowOf(page, 'new-1'), '账号 new-1').props.onChange({ target: { value: 'uf000001' } });
  page = client.page();
  field(rowOf(page, 'new-1'), '令牌 new-1').props.onChange({ target: { value: 'S3cretToken' } });
  page = client.page();
  assert.equal(button(rowOf(page, 'new-1'), '验证')[0].props.disabled, true, 'no project is selected yet');
  field(rowOf(page, 'new-1'), '允许项目 new-1 DEMO').props.onChange();
  page = client.page();
  assert.equal(button(rowOf(page, 'new-1'), '验证')[0].props.disabled, false);
  button(rowOf(page, 'new-1'), '验证')[0].props.onClick();
  const inFlight = client.page();
  assert.equal(field(rowOf(inFlight, 'new-1'), '令牌 new-1').props.disabled, true, 'editing is locked while verification is in flight');
  assert.equal(field(rowOf(inFlight, 'new-1'), '账号 new-1').props.disabled, true);
  assert.equal(button(rowOf(inFlight, 'new-1'), '验证中…')[0].props.disabled, true);
  assert.equal(button(inFlight, '保存更改')[0].props.disabled, true);
  page = await settle(client);
  assert.equal(field(rowOf(page, 'new-1'), '令牌 new-1').props.disabled, false, 'editing unlocks after the verdict arrives');
  assert.deepEqual(posts(client), [{ action: 'verify', digest: 'a'.repeat(64), uf: 'uf000001',
    draft: { instance: 'https://jira-test.invalid', projects: ['DEMO'], token: 'S3cretToken' } }]);
  assert.ok(words(page).includes('验证通过（待保存）'));
  assert.ok(words(page).includes('草稿验证通过'));
  assert.equal(button(page, '保存更改')[0].props.disabled, false, 'the draft is still unsaved');
  assert.ok(!words(page).includes('S3cretToken'), 'the draft token is never rendered as text');
});

test('adding an account inline sends metadata plus a write-only token and never keeps the token', async () => {
  const client = boot();
  client.page();
  await settle(client);
  button(client.page(), '添加账号')[0].props.onClick();
  let page = client.page();
  const row = rowOf(page, 'new-1');
  assert.ok(row, 'new row is appended to the table');
  assert.equal(field(row, '账号 new-1').props.disabled, false);
  field(row, '账号 new-1').props.onChange({ target: { value: 'uf000001' } });
  page = client.page();
  field(rowOf(page, 'new-1'), '允许项目 new-1 DEMO2').props.onChange();
  page = client.page();
  field(rowOf(page, 'new-1'), '令牌 new-1').props.onChange({ target: { value: 'S3cretToken' } });
  page = client.page();
  assert.equal(field(rowOf(page, 'new-1'), '令牌 new-1').props.type, 'password');
  assert.ok(!words(page).includes('S3cretToken'), 'the token is never rendered as text');
  assert.equal(nodes(page, 'input').filter((i) => i.props.value === 'S3cretToken').length, 1, 'only the password input holds it');
  assert.equal(button(page, '保存更改')[0].props.disabled, false);
  submit(page);
  page = await settle(client);
  const [save, ...verifies] = posts(client);
  assert.deepEqual(save, { action: 'save', digest: 'a'.repeat(64), instance: 'https://jira-test.invalid', projects: ['DEMO', 'DEMO2'], accounts: [
    { uf: 'reader', enabled: true, projects: ['DEMO', 'DEMO2'] },
    { uf: 'writer-a', enabled: true, projects: ['DEMO'] },
    { uf: 'writer-b', enabled: false, projects: ['DEMO2'] },
    { uf: 'uf000001', enabled: true, projects: ['DEMO2'], token: 'S3cretToken' }] });
  assert.ok(save.accounts.every((a) => !('kind' in a)), 'the draft carries no account kind');
  assert.deepEqual(verifies, [{ action: 'verify', digest: 'b'.repeat(64), uf: 'writer-a' }, { action: 'verify', digest: 'b'.repeat(64), uf: 'uf000001' }]);
  assert.ok(!words(page).includes('S3cretToken') && !text(page).includes('S3cretToken'));
  assert.ok(!text(page).includes('cred:'));
  assert.deepEqual(badges(page), [['已验证', 'good'], ['已验证', 'good'], ['已停用', 'muted'], ['已验证', 'good']]);
  assert.equal(field(rowOf(page, 'row-uf000001'), '令牌 row-uf000001').props.value, '', 'the token field is cleared after save');
  assert.ok(!JSON.stringify(client.state).includes('S3cretToken'), 'nothing in component state retains the token');
});

test('inline validation refuses a bad address, an empty project list and an over-long token without sending anything', async () => {
  const client = boot();
  client.page();
  await settle(client);
  const hint = '请输入 Jira 的 HTTPS 基础地址，可带部署路径，例如 https://portal.corp.com/jira。';
  field(client.page(), 'Jira 地址').props.onChange({ target: { value: 'http://bad.example.com' } });
  let page = client.page();
  assert.equal(button(page, '保存更改')[0].props.disabled, false);
  submit(page);
  page = await settle(client);
  assert.ok(words(page).includes(hint));
  assert.equal(posts(client).length, 0, 'an invalid address never leaves the page');
  // Add a project: lowercase input is normalized; an invalid key is explained.
  field(page, '新项目').props.onChange({ target: { value: '1BAD' } });
  page = client.page();
  button(page, '添加项目')[0].props.onClick();
  page = client.page();
  assert.ok(words(page).includes('项目 key 需以大写字母开头'));
  field(page, '新项目').props.onChange({ target: { value: 'ops' } });
  page = client.page();
  button(page, '添加项目')[0].props.onClick();
  page = client.page();
  assert.equal(nodes(page, 'span').filter((n) => n.props?.['aria-label'] === '项目 OPS').length, 1);
  // A new account without a project or with an over-long token is refused inline.
  button(page, '添加账号')[0].props.onClick();
  page = client.page();
  field(rowOf(page, 'new-1'), '账号 new-1').props.onChange({ target: { value: 'uf000001' } });
  page = client.page();
  field(page, 'Jira 地址').props.onChange({ target: { value: 'https://jira-test.invalid' } });
  page = client.page();
  submit(page);
  page = await settle(client);
  assert.ok(words(page).includes('至少选择一个允许项目'));
  assert.equal(posts(client).length, 0);
  field(rowOf(page, 'new-1'), '允许项目 new-1 DEMO').props.onChange();
  page = client.page();
  field(rowOf(page, 'new-1'), '令牌 new-1').props.onChange({ target: { value: 'x'.repeat(1025) } });
  page = client.page();
  submit(page);
  page = await settle(client);
  assert.ok(words(page).includes('令牌过长（最多 1024 个字符）'));
  assert.ok(!/空格/.test(words(page)), 'an over-long token is not reported as containing spaces');
  assert.equal(posts(client).length, 0);
});

test('editing the connection normalizes the address, keeps account projects and guards project scope removal', async () => {
  const client = boot();
  client.page();
  await settle(client);
  field(client.page(), 'Jira 地址').props.onChange({ target: { value: 'https://Jira.Corp.com/Apps/Jira/' } });
  let page = client.page();
  field(page, '新项目').props.onChange({ target: { value: 'ops' } });
  page = client.page();
  button(page, '添加项目')[0].props.onClick();
  page = client.page();
  // Removing DEMO2 is refused while writer-b has it as its only project.
  nodes(page, 'button').find((b) => b.props?.['aria-label'] === '移除项目 DEMO2').props.onClick();
  page = client.page();
  assert.ok(words(page).includes('writer-b') && words(page).includes('唯一项目'));
  assert.equal(nodes(page, 'span').filter((n) => n.props?.['aria-label'] === '项目 DEMO2').length, 1);
  submit(page);
  page = await settle(client);
  const [save] = posts(client);
  assert.equal(save.instance, 'https://jira.corp.com/Apps/Jira');
  assert.deepEqual(save.projects, ['DEMO', 'DEMO2', 'OPS']);
  assert.deepEqual(save.accounts.map((a) => a.projects), [['DEMO', 'DEMO2'], ['DEMO'], ['DEMO2']], 'existing accounts keep their projects');
  assert.equal(field(page, 'Jira 地址').props.value, 'https://jira.corp.com/Apps/Jira');
  // Now drop writer-b's only project by unchecking it on the row? Scope removal is allowed once no account depends on it.
  const deleting = rowOf(page, 'row-writer-b');
  button(deleting, '删除')[0].props.onClick();
  page = client.page();
  button(rowOf(page, 'row-writer-b'), '确认删除')[0].props.onClick();
  page = client.page();
  submit(page);
  page = await settle(client);
  assert.ok(!rowOf(page, 'row-writer-b'));
  field(page, 'Jira 地址').props.onChange({ target: { value: 'https://jira-test.invalid' } });
  page = client.page();
  submit(page);
  page = await settle(client);
  assert.equal(nodes(page, 'span').filter((n) => n.props?.['aria-label'] === '项目 DEMO2').length, 1, 'DEMO2 is still in scope');
  // Unchecking DEMO2 on the reader row leaves it with DEMO only, so scope removal becomes possible.
  field(rowOf(page, 'row-reader'), '允许项目 row-reader DEMO2').props.onChange();
  page = client.page();
  nodes(page, 'button').find((b) => b.props?.['aria-label'] === '移除项目 DEMO2').props.onClick();
  page = client.page();
  assert.equal(nodes(page, 'span').filter((n) => n.props?.['aria-label'] === '项目 DEMO2').length, 0);
  assert.ok(!field(rowOf(page, 'row-reader'), '允许项目 row-reader DEMO2'), 'the checkbox is gone with the scope');
});

test('disabling and deleting are draft edits applied by the single save button', async () => {
  const client = boot();
  client.page();
  await settle(client);
  button(rowOf(client.page(), 'row-writer-a'), '停用')[0].props.onClick();
  let page = client.page();
  assert.equal(posts(client).length, 0, 'toggling is a draft edit until saved');
  assert.deepEqual(badges(page), [['已验证', 'good'], ['已停用', 'muted'], ['已停用', 'muted']]);
  button(rowOf(page, 'row-writer-a'), '启用')[0].props.onClick();
  page = client.page();
  assert.deepEqual(badges(page), [['已验证', 'good'], ['待验证', 'warn'], ['已停用', 'muted']], 'toggling back restores the draft state');
  button(rowOf(page, 'row-writer-a'), '停用')[0].props.onClick();
  page = client.page();
  submit(page);
  page = await settle(client);
  assert.deepEqual(posts(client)[0], { action: 'save', digest: 'a'.repeat(64), instance: 'https://jira-test.invalid', projects: ['DEMO', 'DEMO2'], accounts: [
    { uf: 'reader', enabled: true, projects: ['DEMO', 'DEMO2'] },
    { uf: 'writer-a', enabled: false, projects: ['DEMO'] },
    { uf: 'writer-b', enabled: false, projects: ['DEMO2'] }] });
  assert.deepEqual(badges(page), [['已验证', 'good'], ['已停用', 'muted'], ['已停用', 'muted']]);
  // Deleting needs a confirmation and only removes the draft row until saved.
  button(rowOf(page, 'row-writer-b'), '删除')[0].props.onClick();
  page = client.page();
  assert.equal(button(rowOf(page, 'row-writer-b'), '确认删除').length, 1);
  assert.equal(posts(client).length, 1, 'nothing is sent by confirming a draft delete');
  button(rowOf(page, 'row-writer-b'), '取消')[0].props.onClick();
  page = client.page();
  assert.equal(button(rowOf(page, 'row-writer-b'), '确认删除').length, 0);
  button(rowOf(page, 'row-writer-b'), '删除')[0].props.onClick();
  page = client.page();
  button(rowOf(page, 'row-writer-b'), '确认删除')[0].props.onClick();
  page = client.page();
  assert.ok(!rowOf(page, 'row-writer-b'));
  assert.ok(words(page).includes('已移除账号 writer-b，保存后生效。'));
  submit(page);
  page = await settle(client);
  assert.deepEqual(posts(client)[1].accounts.map((a) => a.uf), ['reader', 'writer-a']);
  assert.ok(words(page).includes('已保存。'));
});

test('a stale save reloads the newer configuration, discards the draft, and the retry uses the new digest', async () => {
  const client = boot();
  client.page();
  await settle(client);
  button(client.page(), '添加账号')[0].props.onClick();
  let page = client.page();
  field(rowOf(page, 'new-1'), '账号 new-1').props.onChange({ target: { value: 'uf000001' } });
  page = client.page();
  field(rowOf(page, 'new-1'), '允许项目 new-1 DEMO').props.onChange();
  page = client.page();
  field(rowOf(page, 'new-1'), '令牌 new-1').props.onChange({ target: { value: 'S3cretToken' } });
  page = client.page();
  // Another writer updates the configuration meanwhile.
  client.box.data = { ...snapshot, digest: 'c'.repeat(64), accounts: [...snapshot.accounts,
    { uf: 'someone', enabled: true, projects: ['DEMO'], hasToken: true, verification: { status: 'ok', at: 9, projects: { DEMO: true } } }] };
  submit(page);
  page = await settle(client);
  assert.equal(posts(client)[0].action, 'save');
  assert.equal(posts(client)[0].digest, 'a'.repeat(64));
  assert.ok(words(page).includes('配置已在别处更新'), 'the stale refusal is explained');
  assert.ok(rowOf(page, 'row-someone'), 'the page reloaded the accounts saved meanwhile');
  assert.ok(!rowOf(page, 'new-1'), 'the stale draft is discarded instead of overwriting the newer config');
  assert.equal(field(page, '令牌 row-someone').props.value, '');
  assert.ok(!JSON.stringify(client.state).includes('S3cretToken'), 'the discarded token is gone');
  assert.equal(button(page, '保存更改')[0].props.disabled, true);
  // The next change is saved against the new digest, not a replay of the stale draft.
  field(page, '令牌 row-someone').props.onChange({ target: { value: 'T2oken' } });
  page = client.page();
  submit(page);
  page = await settle(client);
  const saves = posts(client).filter((p) => p.action === 'save');
  assert.deepEqual(saves.map((p) => p.digest), ['a'.repeat(64), 'c'.repeat(64)]);
  assert.deepEqual(saves[1].accounts, [
    { uf: 'reader', enabled: true, projects: ['DEMO', 'DEMO2'] },
    { uf: 'writer-a', enabled: true, projects: ['DEMO'] },
    { uf: 'writer-b', enabled: false, projects: ['DEMO2'] },
    { uf: 'someone', enabled: true, projects: ['DEMO'], token: 'T2oken' }]);
  assert.ok(posts(client).some((p) => p.action === 'verify' && p.uf === 'someone'));
  assert.ok(words(page).includes('已保存。'));
  assert.ok(!text(page).includes('T2oken') && !JSON.stringify(client.state).includes('T2oken'));
});

test('a Host refusal is explained in Chinese; an unreachable endpoint shows no form and no data', async () => {
  const rejected = boot();
  rejected.page();
  await settle(rejected);
  field(rejected.page(), 'Jira 地址').props.onChange({ target: { value: 'https://reject.invalid' } });
  submit(rejected.page());
  const page = await settle(rejected);
  assert.ok(words(page).includes('HTTPS 基础地址'), 'the Host reason is shown in the page language');

  const offline = boot({ failFetch: true });
  offline.page();
  await settle(offline);
  const offlinePage = offline.page();
  assert.ok(words(offlinePage).includes('未连接配置服务'));
  assert.equal(nodes(offlinePage, 'input').length, 0);
  assert.equal(button(offlinePage, '重新读取').length, 1);
});

test('an unreadable token store is reported as such, not as a gateway problem or a known token state', async () => {
  const client = boot({ data: { ...snapshot, storeError: 'STORE_CORRUPT', accounts: snapshot.accounts.map((a) => ({ ...a, hasToken: false, verification: null })) } });
  client.page();
  await settle(client);
  const page = client.page();
  assert.ok(words(page).includes('令牌存储无法读取（STORE_CORRUPT）'));
  assert.ok(!words(page).includes('未连接配置服务'));
  assert.ok(button(page, '验证').every((b) => b.props.disabled), 'nothing claims a token exists');
  assert.deepEqual(badges(page), [['未设置令牌', 'warn'], ['未设置令牌', 'warn'], ['已停用', 'muted']]);
});

test('a failed verification shows the reason beside the row and can be retried', async () => {
  const initial = { ...snapshot, digest: 'e'.repeat(64), accounts: [snapshot.accounts[0]] };
  const client = boot({ data: initial });
  client.box.verifyFail = true;
  client.page();
  await settle(client);
  button(rowOf(client.page(), 'row-reader'), '验证')[0].props.onClick();
  let page = await settle(client);
  assert.deepEqual(badges(page), [['验证失败', 'bad']]);
  assert.ok(words(page).includes('Jira 返回的账号与配置的 UF 不一致，或该账号未启用'));
  assert.equal(button(rowOf(page, 'row-reader'), '验证')[0].props.disabled, false);
  client.box.verifyFail = false;
  button(rowOf(page, 'row-reader'), '验证')[0].props.onClick();
  page = await settle(client);
  assert.deepEqual(badges(page), [['已验证', 'good']]);
  assert.ok(words(page).includes('已验证身份') && words(page).includes('DEMO ✓'));
});

test('first run turns the seeded template into an inline empty state without the advanced block or file syntax', async () => {
  const client = boot({ data: { configured: true, created: true, path: 'C:/cfg/jira.json', digest: 'c'.repeat(64),
    instance: 'https://jira.example.com', projects: ['DEMO', 'DEMO2'], accounts: [] } });
  client.page();
  await settle(client);
  const page = client.page();
  const body = words(page);
  for (const phrase of ['示例地址', '还没有账号', '添加账号', 'DEMO', 'DEMO2']) assert.ok(text(page).includes(phrase), phrase);
  assert.doesNotMatch(text(page), /credentialRef|UUID|"accounts":\[/);
  assert.equal(nodes(page, 'pre').length, 0);
  assert.equal(nodes(page, 'details').length, 0);
  assert.ok(!text(page).includes('C:/cfg/jira.json'), 'the config file path is no longer surfaced');
  assert.equal(button(page, '停用').length + button(page, '验证').length, 0);
  assert.equal(button(page, '刷新').length, 1);
  assert.equal(field(page, 'Jira 地址').props.value, 'https://jira.example.com');
  assert.equal(button(page, '保存更改')[0].props.disabled, true);
});

test('rules tab is read-only and covers the fixed first-version rules', async () => {
  const client = boot();
  client.page();
  await settle(client);
  button(client.page(), '规则说明')[0].props.onClick();
  const page = client.page();
  const section = nodes(page, 'section').find((node) => text(node).includes('首版固定规则'));
  assert.ok(section, 'rules section');
  assert.equal(nodes(section, 'input').length + nodes(section, 'form').length, 0);
  assert.equal(button(section, '停用').length + button(section, '刷新').length + button(section, '重新读取').length, 0);
  assert.deepEqual(nodes(page, 'button').slice(0, 2).map((b) => b.props['aria-pressed']), [false, true]);
  const body = text(section);
  for (const phrase of ['8 小时', 'Epic', 'Sub-task', '重复', '20:00–21:59', 'Worklog ID', '剩余估时', '待核实', '查询不写入']) assert.ok(body.includes(phrase), phrase);
});

test('the ledger view renders real worklog batches, warnings and approvals, and refuses anything else', () => {
  const client = boot();
  const batch = { synthetic: false, batchId: 'b1', digest: 'd'.repeat(64), status: 'preview', instance: 'https://jira-test.invalid',
    zone: 'Asia/Shanghai (+08:00)', createdAt: 1, expiresAt: Date.UTC(2026, 11, 23, 4, 0),
    warnings: ['DAILY_TOTAL_SCOPE_LIMITED', 'OWNERSHIP_SUBTASK_ASSIGNEE'], rows: [
      { n: 1, op: 'add', uf: 'uf-a', issue: 'DEMO-1', day: '2026-11-23', start_time: '20:10', before: null, seconds: 7200,
        worklogId: null, comment: '<b>text</b>', estimate: 'leave', state: 'pending', reason: null, createdId: null },
      { n: 2, op: 'adjust', uf: 'uf-a', issue: 'DEMO-1', day: '2026-11-23', start_time: '09:00',
        before: { id: '7', start_time: '09:00', seconds: 1800 }, seconds: 3600, worklogId: '7', comment: '旧备注',
        estimate: 'leave', state: 'pending', reason: null, createdId: null }] };
  const result = (value) => ({ phase: 'result', block: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
  const preview = client.view('jira_preview_worklogs', result(batch));
  assert.equal(nodes(preview, 'table').length, 1);
  assert.ok(nodes(preview, 'td').some((n) => n.children[0] === '<b>text</b>'), 'comment is rendered as text');
  assert.equal(nodes(preview, 'b').length, 0, 'markup in comments is never parsed');
  assert.equal(nodes(preview, 'pre').length, 0);
  const shown = words(preview);
  for (const phrase of ['待审批预览', '待执行', '1800 秒 → 3600 秒', '每日 8 小时合计仅覆盖本批次涉及的工单', '子任务校验负责人']) {
    assert.ok(shown.includes(phrase), phrase);
  }
  const completed = { ...batch, status: 'completed', approval: { outcome: 'allowed-once', at: 2 },
    rows: [{ ...batch.rows[0], state: 'verified', createdId: '99' }] };
  const receipt = client.view('jira_receipt', result(completed));
  assert.ok(words(receipt).includes('已完成') && words(receipt).includes('已核实') && words(receipt).includes('已允许一次'));
  assert.deepEqual(badges(receipt).map(([label, tone]) => [label, tone]), [['已完成', 'good'], ['已核实', 'good']]);
  for (const bad of [result({ ...batch, synthetic: true }), result({ ...batch, rows: [null] }),
    { phase: 'result', block: { isError: true } }, { phase: 'start' },
    { phase: 'result', block: { content: [{ type: 'text', text: 'malformed{' }] } }]) {
    assert.equal(nodes(client.view('jira_preview_worklogs', bad), 'table').length, 0);
  }
});

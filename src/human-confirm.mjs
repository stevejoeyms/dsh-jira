// Independent human-in-the-loop confirmation gate for Jira writes.
// Uses DSH's `userQuestions.ask()` with `intent.kind === 'approval'` so that
// Jira write confirmation is completely decoupled from DSH's sandbox approval
// policy (in `danger-full-access`, `ctx.approval.request()` deterministically
// returns `'rejected'` without prompting).

const APPROVE_LABEL = '确认提交';
const REJECT_LABEL = '取消';

const OP_LABEL = {
  add: '新增工时',
  adjust: '调整工时',
  update: '修改工单',
  delete: '删除工时',
  create: '新建工单',
  clone: '克隆工单',
  acc: '验收清单',
  transition: '状态流转',
  comment: '添加评论',
};

// Neutralize Markdown injection without mangling issue keys or underscores.
const esc = (v) => String(v ?? '').replace(/([`*\[\]<>|#\\])/g, '\\$1').replace(/\r?\n/g, ' ↵ ');
const jsonBlock = (obj) => '```json\n' + JSON.stringify(obj, null, 2).replace(/```/g, '\\`\\`\\`') + '\n```';

function formatDuration(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return '—';
  const hours = seconds / 3600;
  return Number.isInteger(hours) ? `${hours}h (${seconds}s)` : `${hours.toFixed(2).replace(/\.?0+$/, '')}h (${seconds}s)`;
}

function summarizeRow(row) {
  const op = OP_LABEL[row.op] ?? row.op;
  const idx = row.n ?? '';
  if (row.op === 'add') {
    const tag = row.restore ? '恢复工时' : op;
    return `- **#${idx} ${tag}** | 账号 \`${esc(row.uf)}\` | 工单 \`${esc(row.issue)}\` | ${esc(row.day)} ${esc(row.startTime ?? '')} | ${formatDuration(row.seconds)} | 备注：${esc(row.comment || '（无）')}`;
  }
  if (row.op === 'adjust') {
    const beforeDur = formatDuration(row.before?.seconds);
    const afterDur = formatDuration(row.seconds);
    const author = row.before?.authorKey ? `（原作者 ${esc(row.before.authorKey)}）` : '';
    return `- **#${idx} 调整工时** | 账号 \`${esc(row.uf)}\`${author} | 工单 \`${esc(row.issue)}\` (#${esc(row.worklogId)}) | ${esc(row.day)} ${esc(row.startTime ?? '')} | ${beforeDur} → ${afterDur} | 备注：${esc(row.before?.comment || '（无）')}`;
  }
  if (row.op === 'delete') {
    const author = row.before?.authorKey ? `（原作者 ${esc(row.before.authorKey)}）` : '';
    return `- **#${idx} 删除工时** | 账号 \`${esc(row.uf)}\`${author} | 工单 \`${esc(row.issue)}\` (#${esc(row.worklogId)}) | ${esc(row.day)} ${esc(row.startTime ?? '')} | ${formatDuration(row.before?.seconds)} | 备注：${esc(row.before?.comment || '（无）')}`;
  }
  if (row.op === 'create') {
    return `- **#${idx} 新建工单** | 账号 \`${esc(row.uf)}\` | 项目 \`${esc(row.targetProject)}\`\n${jsonBlock(row.payload ?? {})}`;
  }
  if (row.op === 'clone') {
    return `- **#${idx} 克隆工单** | 账号 \`${esc(row.uf)}\` | 源 \`${esc(row.source)}\` → 项目 \`${esc(row.targetProject)}\`\n${jsonBlock(row.payload ?? {})}`;
  }
  if (row.op === 'update') {
    return `- **#${idx} 修改工单** | 账号 \`${esc(row.uf)}\` | 工单 \`${esc(row.issue)}\`\n${jsonBlock({ before: row.before ?? null, after: row.payload ?? {} })}`;
  }
  if (row.op === 'acc') {
    const beforeList = Array.isArray(row.before) ? row.before : [];
    const changes = (row.after ?? [])
      .map((item, i) => ({ item, prev: beforeList[i] }))
      .filter(({ item, prev }) => !item.isHeader && (!prev || prev.checked !== item.checked || prev.name !== item.name))
      .map(({ item }) => `  - [${item.checked ? 'x' : ' '}] ${esc(item.name)}`);
    return `- **#${idx} 验收清单** | 账号 \`${esc(row.uf)}\` | 工单 \`${esc(row.issue)}\`（变更 ${changes.length} 项）\n${changes.join('\n')}`;
  }
  if (row.op === 'transition') {
    const steps = Array.isArray(row.path) && row.path.length > 1
      ? row.path.map((s) => esc(s.toName)).join(' → ')
      : esc(row.toName ?? '?');
    const res = row.resolution ? `（Resolution: ${esc(row.resolution)}）` : '';
    const shownFields = row.payload && Object.keys(row.payload).length
      ? row.payload
      : (row.extras && Object.keys(row.extras).length ? row.extras : null);
    const extraFields = shownFields ? `\n${jsonBlock(shownFields)}` : '';
    return `- **#${idx} 状态流转** | 账号 \`${esc(row.uf)}\` | 工单 \`${esc(row.issue)}\` | ${esc(row.fromName ?? '?')} → ${steps}${res}${extraFields}`;
  }
  if (row.op === 'comment') {
    return `- **#${idx} 添加评论** | 账号 \`${esc(row.uf)}\` | 工单 \`${esc(row.issue)}\`\n  > ${esc(row.body ?? '')}`;
  }
  return `- **#${idx} ${esc(op)}** | 账号 \`${esc(row.uf)}\` | 目标 \`${esc(row.issue ?? row.targetProject ?? '')}\``;
}

export function formatLedgerDetail(batch, { globalAll = false } = {}) {
  const counts = {};
  for (const r of batch.rows) counts[r.op] = (counts[r.op] ?? 0) + 1;
  const summaryParts = Object.entries(counts).map(([op, n]) => `${OP_LABEL[op] ?? op} ${n} 条`);
  const ufs = [...new Set(batch.rows.map((r) => r.uf))].map(esc).join('、');
  const lines = [
    `### Jira 写入台账（共 ${batch.rows.length} 条：${summaryParts.join('，')}）`,
    `- **实例**：${esc(batch.instance)}`,
    `- **执行账号**：${ufs}`,
    `- **批次 ID**：\`${batch.id.slice(0, 8)}\` · 摘要 \`${batch.digest.slice(0, 12)}\``,
    `- **有效期至**：${new Date(batch.expiresAt).toISOString()}`,
  ];
  if (globalAll) lines.push('- **8 小时校验范围**：当前令牌可见的全部项目');
  if (Array.isArray(batch.warnings) && batch.warnings.length) {
    lines.push(`- **风险提示**：${batch.warnings.map(esc).join('、')}`);
  }
  lines.push('', '#### 完整变更明细');
  for (const row of batch.rows) lines.push(summarizeRow(row));
  return lines.join('\n');
}

export async function requestHumanConfirmation({
  batch,
  userQuestions,
  approval,
  exec,
  toolName = 'jira_commit',
  fallbackRequest,
  globalAll = false,
} = {}) {
  // Primary path: DSH native `userQuestions.ask()` (independent of sandbox approval policy).
  if (typeof userQuestions?.ask === 'function') {
    if (exec?.signal?.aborted) return 'cancelled';
    const detail = formatLedgerDetail(batch, { globalAll });
    const question = `确认按台账提交这 ${batch.rows.length} 条 Jira 变更吗？`;
    try {
      const response = await userQuestions.ask({
        questions: [{
          id: 'jira-commit',
          header: 'Jira 写入确认',
          question,
          detail,
          options: [
            { label: APPROVE_LABEL, description: '按上述台账逐条写入 Jira 并回读核验' },
            { label: REJECT_LABEL, description: '取消本次写入，不对 Jira 做任何修改' },
          ],
          intent: {
            kind: 'approval',
            approve: APPROVE_LABEL,
            reject: REJECT_LABEL,
            subject: { name: 'Jira 助手' },
          },
        }],
        ...(exec?.agent !== undefined ? { agent: exec.agent } : {}),
        ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
      });
      if (exec?.signal?.aborted) return 'cancelled';
      const answers = Array.isArray(response?.answers) ? response.answers : [];
      // Strict validation: must contain exactly one unambiguous answer for 'jira-commit',
      // selecting only APPROVE_LABEL with no conflicting custom text.
      if (answers.length !== 1) return 'cancelled';
      const [answer] = answers;
      if (!answer || answer.id !== 'jira-commit') return 'cancelled';
      const selected = Array.isArray(answer.selected) ? answer.selected : [];
      const hasCustom = answer.custom !== undefined &&
        !(typeof answer.custom === 'string' && answer.custom.trim().length === 0);
      if (selected.length === 1 && selected[0] === APPROVE_LABEL && !hasCustom) return 'allowed-once';
      if (selected.includes(REJECT_LABEL)) return 'rejected';
      return 'cancelled';
    } catch (error) {
      if (exec?.signal?.aborted || error?.name === 'AbortError') return 'cancelled';
      return 'unavailable';
    }
  }

  // Fallback path: legacy/test mock approval service (only when userQuestions is absent).
  if (typeof approval?.request === 'function' && exec?.agent !== undefined && fallbackRequest) {
    if (exec?.signal?.aborted) return 'cancelled';
    try {
      const answer = await approval.request({
        agent: exec.agent,
        toolName,
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        ...fallbackRequest,
        ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
      });
      if (exec?.signal?.aborted) return 'cancelled';
      return ['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(answer) ? answer : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  return 'unavailable';
}

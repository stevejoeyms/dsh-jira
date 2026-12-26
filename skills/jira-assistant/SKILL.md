---
name: jira-assistant
description: Jira 助手业务规范：查无所谓（自由使用 jira_read），增删改谨慎（必须经 jira_plan 生成完整台账，再由 jira_commit 弹窗经真人确认后提交）。
---

# Jira 助手

本插件提供 **GUI 账号/项目配置** 与 **3 个工具**，查询完全放开、所有写入都有不可绕过的台账确认底线：

| 工具 | 定位 | 是否需人工确认 |
|---|---|---|
| `jira_read` | 统一只读查询：`accounts` / `search` / `issue` / `worklogs` / `meta` / `holidays` / `history` / `doctor` | 不需要，自由调用 |
| `jira_plan` | 统一写操作预览与台账冻结：`worklog` / `restore` / `create` / `clone` / `update` / `transition` / `acc` / `comment` | 不写入 Jira |
| `jira_commit` | 唯一写入入口：自动弹出原生确认卡片展示完整台账（不受 DSH 完全授权设置影响），用户点「确认提交」后执行并回读 | **强制弹窗确认一次** |

---

## 核心原则

1. **查无所谓，先查清楚再动手。**
   - 不确定账号或项目范围时先调 `jira_read(action="accounts")`；
   - 不确定自定义字段 ID 或建单元数据时先调 `jira_read(action="meta", project=...)`；
   - 不确定工单当前状态或可用流转时先调 `jira_read(action="issue", issue=...)`。
2. **增删改必走 `jira_plan` → `jira_commit`。**
   - `jira_commit` 会直接把服务端冻结的完整台账弹给用户点「确认提交」，无需先让用户在聊天里打字确认再弹一次；
   - 如果需求本身有歧义（如工单归属、备注内容、涉及范围），先向用户澄清再生成台账；
   - **删除后重新补记**必须拆成两份台账：先删、提交、核对回执，再单独新增。
3. **不编造关键业务数据。**
   - 工时备注必须基于用户提供的真实工作内容；
   - 区间补记默认按内置中国法定工作日历跳过休息日，没指定开始时间时默认落在北京时间 `20:00–21:59`。
4. **守住工时、归属与验收底线。**
   - **工时归属**：BA、DA 的工时记在指定的 Epic；其他角色记在分配给本人的 Sub-task；同一人每日合计不超过 8 小时（开启全局月度检查时覆盖当前令牌可见项目）、不重复记账；一份台账尽量归属单一账号，避免混用多人。
   - **删除与恢复**：删除工时前会保留快照，误删可通过 `jira_read(action="history")` 找到删除批次，再用 `jira_plan(action="restore", batchId=...)` 恢复。
   - **验收清单（ACC）**：Story/Task 的 ACC 修改必须走 `jira_plan(action="acc")`，且提交时显式传 `accepted: true`；流转到完成类状态（Resolved/Closed/Done）前需全部勾选。
5. **诚实汇报结果，异常绝不盲目重试。**
   - 提交后逐条报告成功、失败、跳过与待核实项；
   - 若用户拒绝（`rejected`）、取消（`cancelled`）或确认通道不可用（`unavailable`），停止并如实告知，不自动重提；
   - 若某批次暂停（`paused`）或出现 `unknown`，用 `jira_read(action="history", batchId=..., reconcile=true)` 只读对账并汇报，绝不重发写入。

---

## 参数速查示例

### 工时写入：`jira_plan(action="worklog", rows=[...])`

```json
[
  { "op": "add", "uf": "alice", "issue": "DEMO-1", "day": "2026-12-23", "startTime": "20:00", "seconds": 7200, "comment": "完成接口联调" },
  { "op": "add", "uf": "alice", "issue": "DEMO-1", "start": "2026-12-24", "end": "2026-12-25", "seconds": 28800, "actuals": { "2026-12-24": { "comment": "需求评审" }, "2026-12-25": { "comment": "联调自测" } } },
  { "op": "adjust", "uf": "alice", "issue": "DEMO-1", "worklogId": "1001", "seconds": 3600 },
  { "op": "delete", "uf": "alice", "issue": "DEMO-1", "worklogId": "1002" }
]
```

### 工单操作：`jira_plan(action="create" | "clone" | "update" | "transition" | "acc" | "comment", ...)`

- 新建：`{ "action": "create", "uf": "alice", "project": "DEMO", "issueType": "Task", "summary": "标题", "description": "描述" }`
- 克隆：`{ "action": "clone", "uf": "alice", "source": "DEMO-10", "targetProject": "DEMO", "count": 1, "fields": { "summary": "新标题" } }`
- 修改：`{ "action": "update", "uf": "alice", "issue": "DEMO-1", "fields": { "summary": "新标题" } }`
- 流转：`{ "action": "transition", "uf": "alice", "issue": "DEMO-1", "to": "Closed", "resolution": "Done" }`
- 评论：`{ "action": "comment", "uf": "alice", "issue": "DEMO-1", "body": "已完成自测" }`
- 验收：`{ "action": "acc", "uf": "alice", "issue": "DEMO-1", "checklist": [...] }`（提交时传 `accepted: true`）

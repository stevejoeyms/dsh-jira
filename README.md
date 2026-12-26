# Jira 助手｜侧栏配置页与台账确认

左侧栏提供 **Jira 助手** 入口，包含两个页签：

- **账号配置**：配置 Jira 基础地址（支持 `https://` 与内网 `http://` 及部署路径如 `/jira`）、项目范围（支持下划线如 `AI_QC`）与多同事账号（UF 支持字母/数字/点/`@`/下划线/短横线）。
  - 令牌只写不回显，跨平台加密存储（优先使用 DSH 原生 `ctx.credentials`，无宿主凭据服务时 Windows 走 DPAPI、macOS/Linux 走 `0600` 本机 AES-256-GCM 密钥文件），绝不进入配置文件、对话或日志。
  - 通信同时兼容 DSH 官方 RPC（`/api/jira-assistant/config`）与本地路由（`/jira-assistant/config`），适配 DSH Desktop 与 Web 端。
  - 切换 Jira 基础地址时不会将旧地址令牌发往新地址，需重新填写新实例令牌。
- **规则说明**：只读说明，明确查询放开与写入保底台账确认规则。

## 对话中的 3 个工具

本插件将工具收敛为 **3 个高内聚工具**，由大模型与内置技能 `skills/jira-assistant/SKILL.md` 主导业务编排，插件守住鉴权、范围与写入确认底线：

1. **`jira_read`**（统一只读查询，免确认）：
   - `accounts`：查看已配置的 Jira 地址、项目与启用账号（不含令牌）
   - `search`：按 JQL / Epic / 工单键 / 项目搜索工单
   - `issue`：查单工单详情、可用状态流转与可选工时
   - `worklogs`：查工时明细、聚合与导出（JSON / CSV / XLSX）
   - `meta`：动态探测 Jira `/field`、`/createmeta` 与可见项目（无需手写 `profiles.json`）
   - `holidays`：查内置中国法定工作日历（覆盖至 2027-12-31）
   - `history`：查最近台账批次、单批回执或对不确定批次只读对账
   - `doctor`：本机环境自检
2. **`jira_plan`**（统一写操作预览与台账冻结，零副作用）：
   - 支持 `worklog`（新增/区间补记/调整/删除）、`restore`（恢复已删工时）、`create`（新建工单）、`clone`（克隆）、`update`（修改任意字段）、`transition`（状态流转）、`acc`（验收清单）、`comment`（添加评论）。
3. **`jira_commit`**（唯一写入入口）：
   - 通过 DSH 原生 `ctx.userQuestions.ask()` 弹出包含**服务端冻结完整台账**的真人确认卡片（**独立于 DSH 沙箱「完全授权」策略，不会因 `approval: 'never'` 而默认拒绝**）。
   - 用户点击「确认提交」后逐条写入、回读核验并在本地 SQLite（`jira-assistant.ledger.sqlite`）留痕；结果不确定时自动暂停，绝不盲目重试。

## 测试与维护

```bash
node --test test/*.test.mjs ui/client.test.mjs qa/*.test.mjs
```

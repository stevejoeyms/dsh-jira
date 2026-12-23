# Jira 助手 Web UI · DSH 0.3.0-rc.1

左侧栏独立入口「Jira 助手」（`sidebar.panellist` + `main`），整页含「账号配置 / 规则说明」两页签。账号配置是一张扁平的行内表格：连接设置（Jira 地址、项目范围）+ 账号表（账号、令牌、允许项目、状态、操作），通过同源 Host 路由 `GET/POST /jira-assistant/config` 读写；令牌为只写密码框，保存时一次性提交，不回显。页面不提供任何 Jira 写入或审批控件。

## 打包接口

在包名为 `dsh-jira-assistant` 的插件 manifest 中，包含 `ui/client.js`，导出 `./client` 指向该文件，声明 `dsh.client: { "platform": "web" }`。保留 Host 入口和 `dsh.bundle.patch`。Bundle patch 的启用 Loader 行的 `name` 必须精确等于包名。这个 JS 文件是预构建 browser factory；只请求共享 React，不需另行转译。禁止直接用 Node import 此入口或在别的页面通过 DOM 注入执行。

- `sidebar.panellist`：注册 `{ name: 'sidebar.panellist', id: 'jira-assistant', order: 20, label: 'Jira 助手' }`；`main`：注册 `{ name: 'main', key: 'jira-assistant' }`。
- `tool.call.toolview`：为 `jira_preview_worklogs`、`jira_commit_worklogs`、`jira_receipt`、`jira_reconcile_worklogs` 四个键注册同一个台账视图。服务端工具结果应为单个 `{ type: 'text', text: JSON.stringify(data) }`，数据形状为 `{ synthetic: false, batchId, digest, status, instance, zone, createdAt, expiresAt, warnings, rows, ... }`；计划行至少包含 `op`（`add` 或 `adjust`）、`uf`、`issue`、正整数 `seconds`、`state`，另展示 `n`、`day`、`start_time`、`comment`、`before`、`worklogId`、`reason`、`createdId` 等已提供字段。任何 `synthetic: true`、格式不符或错误结果显示为不可渲染，不输出原始内容。视图只展示台账，不是安全认证或批准依据；写入审批由对话中的 DSH 原生审批完成。

## 证据与验收

离线契约测试：`node --test ui/client.test.mjs qa/in-page-config-ui.test.mjs`；真实 Host 端点联调在 `qa/in-page-config.test.mjs`。这些测试使用 VM 和最小 React 替身，不证明已安装 GUI 的实际挂载；真实 GUI 验证在隔离 `DSH_HOME` 用真实 0.3.0-rc.1 运行时启动后，以 Playwright 实际打开 Web UI 检查。不要在运行中的用户 profile 上直接改写或重启常驻进程。

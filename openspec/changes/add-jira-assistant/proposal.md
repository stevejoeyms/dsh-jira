## Why

授权操作员需要跨项目代办 Jira 工时。旧 CLI 的参数不能证明真人批准，原地调整也需要独立契约。

## What Changes

- 新增「Jira 助手」：左侧栏账号配置（扁平行内表格，账号可读可写统一模型）、只读规则说明，以及对话中的 5 个工时工具（查询、预览冻结台账、审批后写入、回执、对账）。
- Jira 地址、项目范围、账号与令牌在左侧栏页面内配置并验号；令牌只写入、按当前 Windows 用户加密保存。
- 真实写入通过 DSH 原生审批（仅 allowed-once 才执行），不确定结果暂停并待核实、不自动重发；对账只读。离线回归用假 Jira transport 与假审批闭环。
- 本期不改旧 CLI、不碰现有 ENV、不做通用写入或规则 GUI。真实目标 Jira 写入、真实人工审批与凭据隔离（3.A.2）仍待在目标环境验证。

## Capabilities

### New Capabilities
- `jira-worklog-assistant`: 受限查询、冻结台账、批准执行及对账。

### Modified Capabilities

无。

## Impact

独立工作区模块，目标 Windows x64 / DSH 0.3.0-rc.1（兼容声明 `^0.2.2-rc.5 || ^0.3.0-rc.1`）；生产凭据隔离、真人事件来源及目标 Jira 契约尚待验证。

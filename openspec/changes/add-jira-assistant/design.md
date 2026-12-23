## Context

旧 jira-kit 的重复判定是同人同工单、同日、同时长、备注去首尾空白后相同。按人每日累计所有可见项目，限制 8 小时。保留规则，不复用 CLI 凭据路径。

## Goals / Non-Goals

- Goals: 模型只拿 query/preview；可信 Host 控制身份、批准、配置及执行；持久记录未知结果。
- Non-Goals: 任意 Jira 请求、删后重记、自动回滚、真实凭据收集、未验证时开放写入。

## Decisions

1. 模拟最小纵切使用 Node 内置 SQLite 同步事务原子抢占批次；外部写之前持久化行状态。恢复按未决处理，绝不自动重放。模拟使用固定合成实例，不接入任何网络。
2. 单一服务端快照为台账和执行来源。绑定实例、配置修订、操作员、会话和有效期；交互端只提交批次和摘要。测试批准由独立合成 Host 入口模拟，不是 DSH 真人证明。
3. 先整批检查，再逐行检查并回读。工时累计按自然日和实例业务时区；包含写范围外可见工时。调整只改时长，必须保持 Worklog ID、作者、日期及备注；估时不动。
4. 实际 DSH 接入以官方文档和目标机证据为准。若 DSH 审批不能核实真人、绑定精确台账或隔离写工具，则不启用真写；不接受仅凭 allowed-once。

## Risks / Trade-offs

- Jira 查询和写入并非同一事务；真实 Jira 如无条件更新，须明确并发窗口及试点接受条件。
- 作者在其他项目的工时不可见或数据截断时，无法证明 8 小时限制；拒绝写入，不静默降级。
- 合成可信边界不是目标机证明。SQLite 持久记录也不能区分远端提交后断线，必须人工对账。

## Desktop 0.2.2-rc.5 接线决策（独立审查）

- 配置在左侧栏独立入口「Jira 助手」整页（`sidebar.panellist` + `main`），不是插件详情或全局设置；地址、项目范围、账号全部在页面内配置，不要求编辑文件。页面经 Host 精确路由（`GET/POST /jira-assistant/config`，POST 仅接受 `sec-fetch-site: same-origin`，由网关会话认证）读取脱敏快照并提交地址、范围、账号元数据与只写入的令牌；每次变更基于当前文件摘要，过期即拒绝并让页面重新读取。文件缺失时 Host 以独占创建写入无账号模板，已有文件不覆盖；不开放任意文件读写。Typert Remote 客户端挂载因运行时缺少生成器与依赖，未采用。
- 保存顺序固定为：先在内存中保护全部新令牌 → 以当前摘要替换配置文件 → 一次性提交令牌存储（新令牌、删除账号的令牌、以及因地址、账号类型或允许项目变化而失效的验证结果）。被拒绝的保存不改变任何令牌；保护器不可用则整次拒绝。令牌存储不可读时配置仍可读，页面显示存储问题且不猜测令牌状态。验证只读：先 Bearer 再 Basic，仅当 Jira 以 401/403 拒绝或身份不符时换下一种；回退的 401/403 不覆盖已得到的身份不符，回退必须通过相同的精确身份校验；其他失败记为无法连接，未能执行的项目检查记为未知而非无权限。
- 会话审批卡可复用 UI，但原生 approval waterfall 只返回 outcome。owner Peer 也不等于真人批准；不把 Action Cards 的 owner 检查当作真人来源或 never 的证明。若可用，独立审批端针对完整冻结台账进行真人核验，并签发绑定摘要、操作人、会话、配置版本、时限的一次性决定。写入 Host 必须核验签名并原子消费，明确遵守 never。
- 令牌只经页面只写入输入交给 Host，以当前 Windows 用户的 DPAPI 加密后存入独立存储文件；配置文件只保存元数据及凭据引用，不存明文。不使用默认凭据 provider，没有 ENV 回退。该存储与 DSH 同一 OS 用户运行，不能抵御该用户下的其他工具；写令牌的执行隔离仍是启用真写的前置条件（任务 3.A.2），不以本机加密替代。目标尚无获准的隔离部署边界；不以测试签名、同进程信号或 profile 开关补足。
- 此处依据发行包文档/API，不是运行中 profile 的实测。开发时可先实现无密钥设置接线和合成卡；目标验收需证明模型路径不可达批准/写接口、签名来源可靠、配置变化或 never 能阻止旧批准。

## 预览 0.12 实现决策（DSH 0.3.0-rc.1）

- 账号模型统一：每位同事一个账号，可读可写；移除 `kind`（只读查询 / 代办写入）。`parseDraft` 只接受 `uf/enabled/projects`（+可选 `token`），遗留配置文件中的 `kind` 读取时忽略。
- 页面改为扁平行内表格（会议助手浅色风格）：连接设置 + 账号表（账号、令牌、允许项目、状态、操作），去掉「高级：配置文件路径」和只读/代办类型切换。保存后对尚未验证的启用账号自动验证一次；地址、项目范围或账号允许项目变化会清除受影响验证并触发重新验证。
- 摘要不一致（`STALE_SETTINGS`）或令牌存储错误时，页面重新读取最新配置并丢弃旧草稿与已输入令牌：保存是整表替换，重放旧草稿会静默删掉别人刚改的账号。
- 写入链路：`jira_query_issue`、`jira_preview_worklogs`、`jira_commit_worklogs`、`jira_receipt`、`jira_reconcile_worklogs` 五个工具接线 `src/worklog-service.mjs`。预览冻结台账（SQLite 持久化，惰性建库）；提交前通过 DSH 原生审批请求，只有 `allowed-once` 才逐行写入并回读；审批不可用/拒绝/取消时不写。任何不确定结果标记待核实、暂停余项、不自动重发；对账只读 Jira 实际状态并更新回执。
- 已知限制（实现层面）：每日 8 小时合计只覆盖本批次涉及的工单（回执警告 `DAILY_TOTAL_SCOPE_LIMITED`）；非子任务工单按账号可访问范围处理并给出 `OWNERSHIP_SUBTASK_ASSIGNEE` 警告；身份校验要求 `/myself` 的 key 与配置的 UF 一致；业务时区固定 Asia/Shanghai（+0800）。
- 真实 Jira 目标写入、真实人工审批事件与凭据隔离（3.A.2）尚未在目标环境验证；离线测试使用假 Jira transport 与假宿主审批。

## 预览 0.13 修复（2026-12-23）

- 身份校验纠正：配置的 UF 是 Jira 用户名。Jira Data Center 的 `/myself` 返回 `key`（常为 `JIRAUSER…` 形式的内部用户键）与 `name`（登录名）；要求 `active === true` 且 `key` 或 `name` 任一与 UF 一致才算身份通过，`myself()` 返回 `/myself` 的真实 `key`。修复了真实 Jira DC 上 `key=JIRAUSER…` 导致所有验号恒为 `IDENTITY_MISMATCH` 的缺陷。
- 归属/回读/对账使用该 Jira 用户键而不是 UF：`worklog-service.mjs` 的 `connect()` 返回 `{ authorization, userKey }`，预览的 8 小时/去重、提交前复核、写后回读与对账都以该 `userKey` 对比 `authorKey`/`assigneeKey`；`jira-rest.mjs` 的写入器用同一 `key` 传给授权回调并校验作者。旧版 Jira 中 `key` 与 `name` 相同，行为不变。
- 插件更新后必须重启 DSH web 进程并强制刷新页面：页面脚本从磁盘读取，服务端插件代码在进程启动时加载；新旧错配时保存会得到 `INVALID_REQUEST`（旧页面发带 `kind` 的草稿，或旧服务拒收无 `kind` 草稿）。已离线复现：预览 0.12 服务端读取遗留 `kind` 配置并以新页面形状保存成功。

## 预览 0.14 修复（2026-12-23，对照原 jira-kit）

- 对照原 jira-kit `client.py` / `safety.py` / `worklog.py`：原技能始终用 `Authorization: Bearer <token>`（PAT），`verify_identity` 把 `/myself` 的 `name`/`key`/`accountId` 做 `casefold` 后与预期用户名比较（不区分大小写），不要求 `active`。真实 Jira DC 9 返回 `{key:"JIRAUSER10042", name:"uf123456", active:true}`，因此 UF 必须与登录名不区分大小写匹配；已实测真实工单 `assignee.key` 与 worklog `author.key` 均为 `JIRAUSER…`，确认按 `userKey` 比较归属正确。
- `jira-rest.mjs` 身份匹配改为 `active === true` 且 `key` 或 `name` 与 UF 不区分大小写一致；`account-verify.mjs` / `worklog-service.mjs` 把 PAT 形状放宽为任意可见 ASCII（`\x21-\x7E`）——这类令牌先试 Bearer（与原技能一致），失败再试 Basic；含非 ASCII 的密码只能走 Basic。Basic 在该实例被 Jira 以 403 `AUTHENTICATED_FAILED` 拒绝，UI 的 `AUTH_REJECTED` 文案改为明确提示填写 Jira 个人访问令牌而非登录密码。
- 实测（只读，未写 Jira、未改存储）：`UF123456` 的 44 位 PAT 经 Bearer 验证 `status:"ok", projects:{DEMO:true}`；`UF654321` 存的 30 位凭据含非 ASCII 字符（不是 PAT），只能走 Basic 而被 403 拒绝，需要用户改为 PAT。

## 预览 0.15（2026-12-23，MVP 复核与打包）

- 分页兼容：真实 Jira DC 忽略 `startAt`/`maxResults` 并整包返回（实测 72 条）；仅当首个响应 `startAt=0`、返回行数等于 `total` 时按整包集合放行，`maxResults` 为任意正整数；其他页仍严格校验偏移、页大小、行数与 `isLast`，行级校验、重复 ID 与 `ROW_BUDGET` 均保留（`wholeCollection` 分支不跳过 `normalizeWorklog`）。
- 提交前复核 `recheckPending`：在审批通过后、第一行写入前，重新加载配置并校验摘要、`connect()` 每个账号、重读本批每个 issue 与 worklog，按业务日重建 `userKey|day` 可见工时并顺序套用本批行，校验子任务归属、同日重复、8 小时上限、旧值归属与冻结值；任一失败则首错行 `failed`、其余 `not_executed`、批次 `paused/ROW_FAILED`，零写入。预览到写入之间的并发窗口与“后续行失败不回滚已写行”保持原设计。
- 查重日期：写前签名比较先要求 `dayOfStarted(started) === row.day`；`signatures()` 本身仍不含日期，所有调用点都在按人按业务日的映射内比较。
- 错误细分与提示：`mapReadError` 区分分页不完整/响应过大/超时/跳转/不可达/响应异常；`index.mjs` 的 `ERROR_HINTS` 覆盖 `JIRA_*`、批次状态与配置错误并追加中文提示，错误文本仍以错误码开头。
- 预算：默认读取超时 10s（上限 30s）、单响应 1MiB（上限 1MiB）、累计 2MiB、500 行；覆盖 500 条大备注整包工时。
- 查询筛选：`jira_query_issue` 可选 `from`/`to`（`YYYY-MM-DD`，含端点，Asia/Shanghai 业务日）；`complete` 仍表示完整读取未筛选列表。
- 草稿验证：`verify` 请求可带 `draft {instance, projects, token?, credentialUf?}`，要求当前已保存摘要匹配、严格字段校验、无令牌时按 `credentialUf ?? uf` 复用已存凭据；只读，不写配置、令牌存储、验证记录或台账。UI 只对有未保存改动的行或连接设置走草稿路径；验证进行中锁定全部表单控件、行操作与刷新，避免旧结果回填到已改草稿；修改任一行或连接设置会清除该行 `draftCheck`。保存后仍自动验证待验证账号。
- 复核修复：`worklog-service` 并发用例用 `setImmediate` 等待首个提交取得 `approving` 存在竞态，改为等待 `approval.request` 进入后再发起第二次提交；补多行顺序复核用例（后一行超 8h 时前一行 `not_executed` 且零写入）；`queryIssue` 的 reader 改用 `connect()` 返回的 `userKey`；补充 `ERROR_HINTS` 中 `JIRA_UNREACHABLE`、`JIRA_UNEXPECTED_RESPONSE`、`JIRA_UNAVAILABLE`、`BATCH_NOT_FOUND`、`BATCH_ACTIVE`、`BATCH_NOT_RECONCILABLE`、`DIGEST_MISMATCH`。
- 已知限制（保持不变）：非子任务只按可访问范围处理，未实现“BA/DA 指定 Epic、其他角色仅本人 Sub-task”的完整规则（规则页文字与实际校验存在差异）；每日 8 小时合计只覆盖本批涉及工单；多账号按配置顺序取第一个启用且含该项目的账号；写入令牌隔离（3.A.2）与真实 Jira 写入/审批/对账实测仍未完成。

# Jira 助手｜侧栏配置页与工时台账

左侧栏出现 **Jira 助手**（与 Plugins、自动化任务同级的入口），点开是整页，两个页签：

- **账号配置**（扁平表格，会议助手风格浅色界面，无需编辑任何文件）：
  - 连接设置：Jira HTTPS 基础地址（可含部署路径，例如 `https://portal.example.com/jira`）与项目范围。
  - 账号：每位同事一行，直接在表格里录入账号（UF）、允许的项目和令牌，右侧可单独「验证」、停用/启用或删除（删除需行内确认）。账号模型统一，可读可写，不再区分「只读查询 / 代办写入」。
  - 令牌：只写入、不回显。保存后以当前 Windows 账户加密保存在本机，不进入配置文件、对话或日志。保存后新账号会自动验证一次。
  - 验证：只用只读请求核对身份（/myself）和各项目的浏览权限，并如实显示「未设置令牌 / 待保存 / 待验证 / 已验证 / 验证通过（待保存）/ 验证失败 / 验证失败（待保存）」及原因；令牌、地址或允许项目变更后需要重新验证。有未保存修改时，「验证」核对的是当前页面草稿（含未保存的地址、项目和令牌），不写配置文件、令牌存储或验证记录，通过后只标记「验证通过（待保存）」；保存后仍会自动验证待验证账号。验证进行中会暂时锁定页面表单，结果返回后再解锁，避免旧结论落到已修改的草稿上。UF 填 Jira 用户名（不区分大小写，Jira DC 返回的 `name` 通常是 `uf123456` 这类小写）；Jira Data Center 的 `/myself` 中 `key` 可能是 `JIRAUSER…` 而登录名在 `name`，任一与 UF 一致且 `active` 为真才算身份通过，之后的作者/负责人归属比较使用 `/myself` 返回的 Jira 用户 `key`。令牌请填 Jira 个人访问令牌（Personal Access Token）：可见 ASCII 令牌先按 `Bearer` 发送（与原 jira-kit 一致），不通过再尝试 `Basic`；Jira 拒绝时请确认填的是 PAT 而非登录密码。
  - 并发：保存基于页面载入的配置摘要；配置已在别处更新时拒绝保存，页面重新读取最新配置并丢弃旧草稿（不会用旧草稿覆盖别人刚改的账号）。
- **规则说明**：只读规则（需确认的操作、工时归属、8 小时与去重、日期与备注、调整/删除/恢复、克隆/验收/流转、只读查询、写后核对），区分强制规则与本机配置/提示性规则。

首次打开时若底层配置文件不存在，会自动创建一份模板（示例地址、DEMO/DEMO2、无账号）；已有文件永远不会被覆盖。配置文件只保存地址、项目和账号元数据，令牌另以加密形式存放。

底层文件（仅供排查）：`%USERPROFILE%\.dsh\jira-assistant.json`，可用插件条目 `configPath` 覆盖；令牌存储为同目录的 `jira-assistant.secrets.json`，台账回执为 `jira-assistant.ledger.sqlite`（可用 `dbPath` 覆盖）；本机配置档案默认 `%USERPROFILE%\.dsh\jira-assistant.profiles.json`（可用插件条目 `profilePath` 覆盖，格式见 `jira-assistant.profiles.example.json`，仅示例值）；导出文件默认写到 `%USERPROFILE%\.dsh\jira-assistant-exports\`（可用 `exportsDir` 覆盖）；中国法定工作日历内置于 `data/cn-holidays.json`（可用 `calendarPath` 覆盖）。

## 对话中的 10 个工具

工具共 10 个：`jira_query_worklogs`、`jira_preview_worklogs`、`jira_preview_restore`、`jira_preview_issue`、`jira_commit`、`jira_receipt`、`jira_reconcile`、`jira_runs`、`jira_holidays`、`jira_doctor`。**`jira_commit` 是唯一的写入工具**，其余为只读查询或只生成待审批台账。查询单个工单请用 `jira_query_worklogs`（只给一个工单键）。

每次写入都按同一流程：预览冻结台账 → 完整展示给用户 → 用户明确同意 → DSH 原生审批「允许一次」→ 写前复核 → 写后回读。结果不确定时批次暂停，用 `jira_reconcile` 只读对账，它绝不重发请求。

## 内置技能

`skills/jira-assistant/SKILL.md` 随插件注册为 DSH 技能 `jira-assistant`，内含 jira-kit 的业务规则（已改写为使用上述 10 个工具）。若宿主没有技能服务，插件照常注册全部工具，`jira_doctor` 的 `skill` 检查会给出警告 `SKILL_NOT_REGISTERED`（不影响 `doctor.ok`）。

- `jira_preview_worklogs`：校验草案并冻结一份待审批台账（新增工时 / 日期区间新增（`start`+`end`+`actuals`，按日历跳过休息日）/ 按 Worklog ID 原地调整时长 / 按 Worklog ID 删除）；区间日期超出内置日历覆盖范围时默认拒绝，可显式 `allowWeekdayFallback`。不写入 Jira。
- `jira_receipt`：查看批次状态与逐行回执（不访问 Jira）。

按原 jira-kit 能力补齐的新工具（全部走冻结台账 + 原生审批 + 写前复核 + 写后回读 + 只读对账）：

- `jira_query_worklogs`：只读查工时（只给一个工单键、不带其他选择条件且不导出时，返回该工单摘要、类型、状态、解决结果、经办人及其工时；`keys` / `epics` / `jql` / `project`+`status` / `extraJql` 选择范围，Epic 子项按档案配置的 epic-link 自定义字段展开；`from`/`to`/`uf`/`author` 过滤，作者可按键值、登录名或显示名匹配；`by=entry|issue|author`，按工单分组附带估时、关系、Epic、类型、状态、指派、摘要与有无工时标记；`full` 带备注，`export=json|csv|xlsx` 导出到本机目录），返回汇总（工单数、总时长、无工时工单）。`xlsx` 为多表工作簿（汇总-按月 / 人x月份 / 汇总-按Issue / 汇总-按人 / 人x Epic / 明细 / 说明），同时给出小时与人天两列（1 人天 = 8 小时），`unit=h|d` 选择交叉表单位；由内置零依赖写入器生成，无需安装任何额外组件。`csv`/`json` 导出始终写工时明细行（`by` 只影响返回结果里的分组视图，不改变导出内容），明细列为 `issue,project,worklogId,authorKey,authorName,day,start_time,seconds,comment`。
- `jira_preview_restore`：从已删除工时的批次生成恢复预览（只含已核实删除的行，跳过已恢复/已存在，以原作者的启用账号重建，保留原开始时间、时长与备注，空备注也原样恢复；找不到原作者启用账号时跳过并说明）。
- `jira_preview_issue`：工单类写操作预览（`action=clone|acc|transition`）：
  - `clone`：按本机档案复制白名单复制字段（含原始估时，无单位自动补 `h`）、逻辑字段按类型编码（选项字段把显示名映射成选项 ID，映射不到列出候选；选择器字段沿用 `key:` 前缀）、子任务必须指定父工单、必填字段门禁；支持 `count`（1–20）一次克隆多份或 `sources` 数组多个来源，每份一行冻结台账，仅在显式覆盖摘要时追加 ` (n)` 后缀；
  - `acc`：只支持 Story/Task，验收清单只能把未勾选项改为已勾选，不能勾选标题行、不能回退；支持 `items` 数组一次处理多个工单；
  - `transition`：支持单个工单、`issues` 数组或筛选范围一次处理多个；按状态名/流转名或配置的状态链推进，目标可达直接流转时冻结为单步，否则在提交时沿状态链逐步流转并跳过不可用的中间步，每步只发送该步界面字段，完成类状态默认解决结果 `Done`，且要求验收清单全部勾选，最后回读状态与解决结果。
- `jira_commit`：唯一的提交工具，提交任意类型的预览台账（工时/克隆/验收/流转）；验收清单批次必须带 `accepted: true`。
- `jira_reconcile`：对任意类型结果不确定的批次只读对账；绝不重发。
- `jira_runs`：列出最近批次（类型、状态、行数、已核实数），不访问 Jira。
- `jira_holidays`：查询内置中国法定工作日历（节假日与调休工作日，覆盖 2004-01-01 至 2027-12-31）；超出覆盖范围默认拒绝，除非显式 `allowWeekdayFallback`。
- `jira_doctor`：本机自检（配置、令牌可读性、台账、档案、日历覆盖、技能注册）；默认不访问 Jira，`ping=true` 只做只读身份校验。日历距覆盖结束不足 60 天时警告 `CALENDAR_EXPIRING`；档案文件不存在时 `profiles` 检查为 `PROFILE_NOT_CONFIGURED`。

额外行为（由本机配置档案驱动，未配置时保持保守默认）：

- 补记支持日期区间 + `actuals` 按天备注：自动跳过日历节假日并列入 `skipped`；超出日历覆盖范围默认拒绝。
- 配置开启 `globalMonthlyCheck` 后，预览与提交前复核会通过只读聚合查询，统计该账号在当前令牌可见的**全部项目**中的当月工时，用于每日 8 小时与重复校验（与原 jira-kit 一致）。聚合查询只取日期、时长与工单键，不返回外部工单的摘要或备注；结果不完整（分页、行数预算或补全失败）时失败关闭，报 `GLOBAL_CHECK_INCOMPLETE`，不写入。审批文本会注明该校验范围。写入范围不变：仍只限于该账号被允许的项目。
- 同一批台账里的 `delete` 行不会提前释放当天的 8 小时额度（校验按写入前的既有工时累计）。不要在同一份台账里对同一天先删后加，请拆成两份台账。
- 负责人校验（BA/DA 仅 Epic、其他角色仅本人子任务）默认提示性（advisory），`ownership.mode=enforce` 时才拦截；该校验只作用于补记路由。
- 调整/删除工时不再限制只能操作本人工时：可由当前启用账号代办他人工时（Jira 服务端校验权限），确认台账会明确列出目标作者，调整保留原作者，每日 8 小时与重复校验按目标作者统计；快照相等、审批、回读、暂停/对账等门禁不变。补记仍记在当前账号名下并校验子任务指派。

会话里的台账卡片渲染真实批次（`synthetic: false`）。旧版合成预览演示工具已从插件入口移除（`src/mock-host.mjs`、`src/fixture.mjs` 仅保留给遗留离线测试与 `demo.mjs`）。

真实写入遵守门禁：审批不可用或用户拒绝时不会写 Jira；真实目标 Jira 上的写入/对账尚未实测。

已接受风险：DPAPI 加密保存的令牌，可被同一 OS 用户下的其他进程读取（原 OpenSpec 3.A.2）。该项不再作为阻塞项。

## 档案转换（jira-kit → 本插件）

```
node scripts/convert-profiles.mjs --from <jira-kit profiles dir> [--to <path>] [--force]
```

- 只读取 `--from` 下的 `instance.json` 与 `project.*.json`；`--to` 默认为本机档案路径 `%USERPROFILE%\.dsh\jira-assistant.profiles.json`。输出确定且已脱敏（不含地址与注释键），终端只打印项目键与计数。
- 退出码：`1` 参数错误；`2` 源文件无效或校验失败（不写文件）；`3` 目标位于插件仓库或 jira-kit 目录内（`CONVERT_TARGET_FORBIDDEN`）；`4` 目标已存在且未加 `--force`（`CONVERT_TARGET_EXISTS`）；`5` 写入失败。
- `--force` 会先把旧文件备份为 `<to>.bak-<时间戳>`，再原子替换。
- `jira_doctor` 的 `profiles` 检查为 `PROFILE_NOT_CONFIGURED` 表示档案文件不存在，运行上面的命令生成即可。

## 每年更新日历

内置日历 `data/cn-holidays.json` 目前覆盖到 2027-12-31，`jira_doctor` 在距覆盖结束不足 60 天时警告 `CALENDAR_EXPIRING`。每年按下面步骤更新：

1. 在本地 Python 环境中升级 `chinese_calendar`（脚本本身不调用 pip，也不联网）。
2. 运行 `node scripts/gen-calendar.mjs --python <python.exe>`。
3. 查看脚本打印的 2004–2026 逐年差异，已发布年份应无变化，有差异先确认原因。
4. 运行完整测试：`node --test test/*.test.mjs ui/client.test.mjs qa/*.test.mjs`。
5. 打包、安装、提交。

## 维护

更新插件版本后，请重启运行中的 DSH web 进程并强制刷新页面（Ctrl+F5）：页面脚本会从磁盘读取新版本，而服务端插件代码只在进程启动时加载，只换包不重启会出现新旧接口不匹配（例如旧页面带 `kind` 草稿或旧服务拒收无 `kind` 草稿时保存报 `INVALID_REQUEST`）。

维护者：`node --test test/*.test.mjs ui/client.test.mjs qa/*.test.mjs`；`node preview-smoke.mjs <dsh-tools lib/index.js>` 校验 10 个工具与路由注册。

# 微信助手安装和升级（dsh-wechat-allsessions v0.4.18）

## 保持原配置及数据

**微信助手是界面显示名称，不更改包名与内部标识。** npm 包、bundle 插入 ID、设置命名空间、API 前缀仍为 **dsh-wechat-allsessions**。

更新前建议备份 DSH 用户目录中的 integrations/dsh-wechat-allsessions/sessions.json 与现有插件配置；不要删除旧微信账号、令牌或 dsh-im 状态。不要让 dsh-im 微信通道和本插件**同时消费同一微信账号的 getUpdates**，应先关闭其中一个。

## 安装

可用 DSH 插件管理器更新；若原先按本地源码 file: 方式安装，请将现有依赖更新到 0.4.18，并在当前 Profile 的配置中保留原依赖、旧 bundle 和已有个性化设置。新装时在 Cordis 补丁顶层 YAML 中增加以下 insert 项（**不要覆盖已有数组**）：

~~~yaml
- insert:
    - id: dsh-wechat-allsessions
      name: dsh-wechat-allsessions
~~~

仅新安装/未配置时，默认 enabled:true 与 broadcastAll:true。若旧配置明确保存为 false，升级时不会替你改为 true，需要在设置里手动开启。可选的配置覆盖示例：

~~~yaml
- id: dsh-wechat-allsessions
  name: dsh-wechat-allsessions
  config:
    enabled: true
    broadcastAll: true
    typingIndicator: true
    progressUpdates: true
    includeInternal: true
    includeSubagents: true
    defaultUserId: ''
~~~

不要覆盖现有 Profile package.json；若使用本地路径，务必核验实际绝对路径。更新安装版本、变更开关后应**完整重启 DSH Host**。

## 登录微信

在 **设置 → 微信助手** 检查已连接账号。若已复用有效的旧账号，不必再次扫码；如果尚无账号，点击“获取新扫码二维码”扫码并确认。即使配置为禁用，也能先扫码绑定。插件把 token 写入 DSH 凭据服务，不会把 token 返回设置界面。旧账号缺失 ownerUserId 时应重新扫码或配置明确受信任的 defaultUserId。

如果 status.broadcastReady 为 false，请由绑定微信账号向机器人发送 **/help** 以建立该用户自己的 context_token；不能跨用户复用别人的令牌。插件也可以只读复用旧 dsh-im 同一用户的令牌，不改原状态文件。

## 完整发现、显式绑定、广播和续聊

插件从全部 DSH 持久化历史中筛选**未归档的普通会话**（包含从未广播或加载的旧会话），不会把归档、子代理任务、空白占位会话列进 `/list`；**发现不会自动绑定或广播**。微信发送 `/list` 查看过滤后的目录，`/session add <会话ID>` 手动绑定所需会话。绑定后默认开启广播；历史关闭偏好保留。

微信 `/session` 只显示已绑定会话，`/session <会话ID>` 选择微信普通消息的回复目标。设置页和 `/broadcast off/on <会话ID>` 只管理已绑定会话。`/clear` 只清除当前回复目标，不清除绑定和广播偏好。

广播消息开头固定显示 **对话ID** 和 **对话标题**。只有完成的回复被广播，不补发历史、文件或审批。
微信消息按完整句子、行与段落安全分段，不截断 /session 会话命令。正文或单句超限时会明确告知省略，绝不发送无法使用的残缺会话 ID。

## v0.4.18 Windows 重启后幽灵托盘图标

修复 `/restart` 通过 `Process.Kill()` 停止 Desktop 后通知区域遗留旧图标的问题：确认旧进程树已终止后、启动新进程前，以无点击的 `WM_MOUSEMOVE` 消息刷新 Explorer 的托盘范围，分别覆盖传统 `ToolbarWindow32` 与 Windows 11 XAML 合成窗口。只在对应任务栏通知矩形内发送，且 2.5 秒以内终止尝试。不会移动真实鼠标、重启 Explorer、关闭其他应用或创建常驻后台任务；失败不会阻塞新 Desktop 启动。

`--probe-tray` 仅检查本机是否找到可刷新目标，`--probe-hover` 在独立消息窗口测试消息派发，均不停止 Desktop。重启票据保存 `trayMouseMoveDelivered` 诊断值，不能单凭该值判断图标已经从微信用户的 Windows 桌面上消失；必须通过真实重启验证。

## v0.4.17 实时输入状态、工具进度与多次重启自恢复

新增原生微信 `getconfig`/`sendtyping`，通过 iLink `typing_ticket` 显示「正在输入」（取决于微信客户端支持）；完成、终止及插件关闭后取消。通过独立的消息播报「正在处理」「分析中」「正在调用工具」「工具返回」，仅播报安全状态，不含原始内部推理或工具参数。默认 `typingIndicator:true` 和 `progressUpdates:true`，可在设置中分别关闭；单回合最多 5 条进度消息且限频。

处理 DSH Host 多次重启而缺少 `turn/start` 的事件，恢复受影响会话的最终回复追踪；微信轮询意外退出后单实例延迟恢复，不产生重复接收器。新增微信 `/status` 查看最近事件、回合结束、最终回复 API 受理、连接/轮询/绑定与播报情况。日志保留安全代码，不含 token、上下文或工具参数。接口「受理」不等于微信客户端真正显示，仍需部署后验收。

## v0.4.16 `/list` 可见性过滤修复

`/list` 只展示 DSH 普通、未归档会话，包含从未广播的旧用户会话。读取 Host 持久化目录后使用官方归档集合 `workspaceRegistry.archivedSessionIds`、会话 `origin` 和 `blank` 元数据过滤：已归档、子代理内部会话、空白占位会话均不显示。不按中文/英文或 `Goal`、`Complete` 等词汇猜测。普通会话的 fork 可以有父 ID，不会因此被误当成 subagent。

`/session` 仍只列手动绑定的会话；`/session add <session_id>` 仅允许当前 `/list` 中的未绑定普通会话。无法核实完整目录或归档状态时不进行新绑定；不删除既有绑定、广播设置和持久化历史。`/list -p N` 按过滤后的数量分页。
## v0.4.15 冷态历史会话发现与手动绑定

会话发现、绑定记录和微信当前回复目标已独立：`/list` 从 DSH Host `sessionController.list()` 查询持久化全部会话，不依赖只保留已加载会话的 `ctx.sessions.list()`。归档状态根据 `workspaceRegistry.archivedSessionIds` 核实；标题取 DSH Session Projection。此过程不唤醒冷 Agent、不触发模型调用。

**完整微信操作**：

1. `/list` 查看全部会话，含未绑定与已归档，`/list -p 2` 翻页；每条有完整 ID。
2. `/session add <会话ID>` 手动绑定需要的未归档普通会话。新绑定默认广播开启，可 `/broadcast off <会话ID>` 关闭。发现不会自动绑定或广播。
3. `/session` 只列已绑定会话，`/session -p 2` 翻页；`/session <会话ID>` 选择普通消息的回复目标，绑定与选择分开。
4. `/broadcast list`、`/broadcast on/off <会话ID>` 只管理已绑定会话的偏好。

为兼容此前含自动发现记录的 v2 `sessions.json`，新格式 v3 保留显式选择过的会话和手动关闭过广播的会话，原来仅自动发现的条目不再当作绑定。升级前保留原文件备份，凭据和账号数据不动。无法读取完整历史目录时 `/list` 会明确报错，`/session` 已绑定清单和现有微信轮询仍可使用。未能核实归档状态时禁止新绑定。
## v0.4.14 模型命令与倍率的直观展示

`/models list` 和 `/models list <渠道ID>` 现在按真实 DSH Provider 分组：每个模型都有名称、已明确标注的倍率，以及独立一行的完整 `/models <渠道ID> <模型ID>` 命令。复制该行即可切换当前选中的 DSH 会话。`/models list -c` 提供渠道 ID 和对应查询命令。每页 25 项，支持 `-p 2`。

倍率仅从 Host 模型目录 `badge.text` 或名称内的明确倍率取得。WPS 灵犀支持使用模型 `badge` 标记 x 倍率；Loomy 的 `(x2.5)`、`（x0.8）` 统一展示为“倍率 x...”并去掉名称内重复标记。聚合路由 `x?` 不再展示成费率；AutoFree 属动态免费池，路由链实际消耗视执行渠道而定，不编造固定倍率。无倍率的模型不等于免费。
## v0.4.13 Provider 身份边界修正

只按 DSH Host 的 `modelCatalog().groups` 注册的 Provider 分类，不再为聚合路由内部来源自动创建 `workbuddy` 等渠道别名。聚合路由本身是独立 Provider；其自主模型、路由链、AutoFree 与内部复用模型仍保留在 `native-router` 中，选择时使用该 Provider 下完整模型 ID。即使 DSH 另有同名 Provider，其目录、模型和会话切换也必须独立处理。

## v0.4.12 微信模型管理

命令：/models list（全部模型）、/models list -c（全部渠道）、/models list <渠道ID>（指定渠道）、/models <渠道ID> <模型ID>（切换微信已选会话）。应先使用 /session <会话ID> 选择会话。支持 -p 2 翻页。聚合路由内部的 direct:来源渠道:模型ID 和 chain:路由ID 都是 `native-router` 自己的模型 ID，不再附加其他渠道的别名。真实目录来自 DSH Host，所有费率仅展示渠道已实际提供的 x 倍率，不推断货币价格。

DSH 官方的 selectModel() 同时会更新新会话默认选择；本插件明确提醒，不声称完全无全局副作用。不会触碰微信认证凭据、额外轮询或自行代理模型。

## v0.4.11 测试环境兼容

将不依赖 WMI 的进程身份比较测试与依赖真实进程可见性的 Windows WMI 集成测试分开。Runner 的 Node 测试进程不可见时，只对退出码 62 的特定集成项注明跳过；生产 `/restart` 的 WMI/创建时间核验不变。对现有已正常运行的 v0.4.10，不要求为这项测试改动而强制重启。

## v0.4.10 进程身份校验

在动态 Electron 进程树关停期间，以 PID、原可执行文件路径及进程创建时间锁定原始进程，不再依赖不稳定的父 PID 快照。已退出或 PID 被复用的子进程不会被误终止；只在当前句柄创建时间与原进程一致时才执行 Kill。确认旧路径进程全部退出后才会启动新实例；原有无窗口、同权限级别、无持续性计划任务和微信回执校验保持不变。

## v0.4.9 实机权限兼容

重启工作任务只使用与当前 DSH Desktop 根进程相同的 Windows 令牌权限级别（通过 TokenElevation 查询，不推测）。当现有 Desktop 以管理员权限运行时，工作任务和新 Desktop 启动任务也采用当前用户的最高可用权限；普通权限 Desktop 则保持普通权限。任一安全检查无法通过时拒绝结束进程。仍然只创建临时一次性任务、以 GUI 子系统辅助程序执行，不出现 CMD/PowerShell 窗口、不产生额外常驻进程。

## v0.4.8 微信启动恢复

当 Desktop 完成重启但微信 \`notifyStart\` 请求偶发失败时，桥接仍必须继续进入既有的单实例 \`getUpdates\` 长轮询，而不能留下“已连接、未轮询”的半启动状态。完成回执仍须通过新 Host 的消息轮询成功、旧进程清理和临时任务清理三重检查。此修复不修改任何微信凭据和用户路由配置。

## 重启临时资源与无窗口执行

v0.4.7 的 /restart 运行链不启动 CMD 或 PowerShell。进程检查、调度与清理使用随包发行的 Windows GUI 子系统辅助程序（PE subsystem 2）。计划任务只以当前用户交互令牌运行，不提权。

执行器停止旧 Desktop 的同安装路径进程树后，Windows 任务计划程序直接启动原安装目录的 DeepSeek Harness.exe，而不是由执行器派生一个子进程，避免执行器退出时连带结束新 Desktop。Desktop 启动任务没有运行时限。新 Host 恢复微信连接后，会删除工作任务、Desktop 启动任务和备用清理任务；若新 Host 未能启动，备用清理任务只在三分钟后触发一次并清理临时任务，没有周期计划。

“重启完成”回执前，必须确认旧进程树已退出、工作执行器已退出、临时任务全部清除，并且新 Desktop 主进程仍持续运行。清理不完整或进程不稳定时不会报告成功。此流程不增加常驻进程、不增加模型调用或微信轮询。开发者可在 Windows 上通过 \`npm run build:restart-helper\` 从 C# 源码重新构建无窗口辅助程序。

## 微信远程重启 Desktop

已绑定且受信任的微信用户发送 /restart。微信助手先发送受理消息，再通过原生辅助程序安排一次性执行。Windows 任务计划程序直接启动同一安装路径的 DSH Desktop；新 Host 载入插件、恢复微信收发，并通过进程与任务清理校验后，才向微信发送“重启完成”。同一有效期内的待执行请求不会重复重启，失败不会伪装成成功。插件运行期间不会弹出 CMD、PowerShell 或黑色控制台窗口。

正式打包版 Electron 的“重启应用与 Host”开发菜单并不向 Host 插件开放；本方案集成于微信助手，通过其专用 Windows 驱动工作，不会篡改 DSH 官方应用代码。当前插件驱动会强制终止旧 Desktop 主进程后重新启动相同 exe，而非调用正式版未公开的 app.relaunch()。此过程可能中断尚未保存的界面或运行任务。

## 移除微信账号

在设置页「连接状态与扫码」每条已保存的微信账号右侧点击「移除」，确认后通过仅限本机的 POST /plugins/dsh-wechat-allsessions/accounts/remove 解除这条账号绑定。接口要求 JSON 对象，例如 {"botId":"已保存账号的Bot ID"}，会返回剩余数量及是否需要重启 Host；普通未启用账号直接移除，当前轮询账号会先停收发、再移除，剩余账号的第一个成为下次 Host 启动的候选。如移除最后一个账号，后续可重新扫码绑定。

为兼容其他插件复用登录态，**移除操作不撤销 DSH 凭据、不删除账户目录中的私有历史会话**，只调整本插件账号配置。接口拒绝非本机来源以及跨域写入，请不要将真实 Bot ID、令牌或用户 ID 提交到公开问题单中。

## 真实环境验收

检查安装版本不能只查看 GitHub 或源码仓库：必须核验当前 DSH Profile 下 node_modules/dsh-wechat-allsessions/package.json 版本、Host 实际加载的插件代码，并查看 /plugins/dsh-wechat-allsessions/status 的 version。若 /help 仍然进入了“最新 DSH 对话”而不是由微信助手直接回复，则当前微信消息由旧插件/其他桥接接收，排查该消费者之前不要叠加启动新的 getUpdates。状态接口新增的 sendLog.kind=wechat-command 可追踪微信命令回复发送是否成功（没有用户 ID 或敏感 token）。


1. 检查已安装插件 package.json 版本为 0.4.18；设置页显示“微信助手”。
2. 启用后查看 GET /plugins/dsh-wechat-allsessions/status，确认 connected:true、polling:true、broadcastReady:true。
3. 微信发送 /help、/list，确认以前从未广播的冷态旧会话出现在 `/list`，但已归档、子代理内部会话、空白占位均不显示。
4. 发送 /session 确认只列已绑定会话；发送 /session add <会话ID> 手动绑定一个未归档旧会话，再用 /session <会话ID> 选择回复目标。
5. 创建全新未发言 DSH 对话，检查 /list 可发现但 /session 不自动增加；完成回复也不自动广播，直至手动绑定。
6. 设置页关闭某个已绑定会话广播，验证该会话不再推送、其他已绑定会话照常；微信发送 /broadcast on <会话ID>，设置页应更新。
7. 使用 /session <会话ID> 切换微信回复目标；其他已绑定会话广播不应改掉该目标。
8. 重启 Host 后检查广播开关仍生效、旧 v1/v2 显式会话绑定仍保留。
9. 若出现 no-context-token、no-account、stale-token 或其他发送失败，查发送日志和账号状态；不要直接删除历史状态文件。

本地开发目录执行 **npm test** 可验证离线回归；真实微信 iLink 收发仍须按上面流程完成端到端验收。回滚到旧插件前，建议恢复升级前的 sessions.json 备份（v3 明确记录手动绑定，不应让旧插件再次把所有发现条目视为已绑定）。

切勿向公开 GitHub、Issue 或日志贴入真实 bot_token、context_token、二维码、用户 ID、会话内容或本机私有文件。

# 微信助手（dsh-wechat-allsessions）

**v0.5.8 · DeepSeek Harness（DSH）插件 · 微信 iLink 桥接**

把 DSH Host 里的会话事件桥接到微信 iLink：任务开始、最终回答、模型异常都能在微信收到；微信发来的文字也能直接进入指定的 DSH 会话，没有可用会话时自动新建。插件常驻 DSH Host 进程，不依赖 DSH 网页/客户端窗口一直打开。

---

## 一、项目是什么

### 1. 思路

DSH 负责执行 Agent 会话，微信负责随身通知与遥控。本项目在 DSH Host 内注册一个全局会话观察者，把“会话开始工作、完成回答、模型异常”三类关键节点压缩成少量文字发到微信；同时把微信消息转成 DSH 提示词。

核心原则：

- **少打扰**：每个回合只广播一句“已开始思考。”，不逐条播报工具调用、工具返回或分析阶段，不转发内部推理、工具参数和工具结果。
- **结果必达**：回合正常完成后广播最终文字回复；模型异常、限流、额度不足、超时、网络/认证错误也广播到微信；微信会话超时（context_token 过期）时暂存待补发，用户下次发消息立即补发。
- **自动但可清理**：自动绑定未归档的普通会话；归档自动解绑；支持微信命令和设置页清理绑定，清理过的会话不会被自动加回。
- **安全边界**：只有绑定的微信所有者或显式配置的受信任用户能操作；本机 HTTP 管理接口只接受回环访问并校验 Origin；微信凭据不写入日志、不返回界面。

### 2. 实现

| 模块 | 作用 |
|---|---|
| `lib/index.js` | DSH 插件入口：会话清单同步、自动绑定、微信命令、广播发送、待补发队列、HTTP 管理接口、启动/停止 |
| `lib/events.js` | 回合状态机：归并最终文字、单次“已开始思考”通知、模型错误/限流通知、重启后从会话尾部恢复 |
| `lib/router.js` | 回复路由与绑定持久化（v3：users / sessions / excluded）、命令解析、帮助文本 |
| `lib/transport.js` | 微信 iLink HTTP 协议实现：登录二维码、长轮询、发消息、正在输入；context_token 过期重试 |
| `lib/typing.js` | 微信原生“正在输入”状态协调 |
| `lib/text.js` | UTF-8 安全分段、句子/段落边界、广播消息头与续接命令 |
| `lib/models.js` | 读取 DSH 模型目录并生成 /models 命令与倍率说明 |
| `lib/restart.js` + `bin/win-x64/dsh-wechat-restart.exe` | 微信 /restart 静默重启 DSH Desktop（Windows），并清理托盘幽灵图标 |
| `lib/client.js` | DSH 设置页“微信助手”界面：账号扫码、开关、会话广播/解绑/清空 |
| `lib/account.js`、`lib/inventory.js`、`lib/qr.js` | 账号配置与凭据、DSH 会话目录归一化、二维码生成 |

数据位置（默认，可在配置中覆盖）：

- 路由/绑定/排除名单：`~/.dsh/integrations/dsh-wechat-allsessions/sessions.json`
- 微信账号配置：`~/.dsh/integrations/dsh-weixin/config.json`（token 存 DSH 凭据服务，不写入该文件）
- 微信运行状态：`~/.dsh/integrations/dsh-weixin/accounts/<botId>/allsessions-state.json`

### 3. 有什么用

- 在微信里接收 DSH 任务的**开始、完成、失败/限流**通知，不必一直盯着 DSH。
- 在微信里直接给 DSH 会话发指令；没有可用回复会话时自动创建新 DSH 会话。
- 自动管理 DSH 会话绑定：新会话自动绑定、归档自动解绑、解档自动重新绑定。
- 用微信命令或设置页清理绑定、单独静音某个会话、切换回复目标、切换模型。
- 支持 DSH Desktop 静默重启（Windows）与重启后的微信通知。

---

## 二、最后一次更新（v0.5.8）

- **微信限流自动退避重试**：发送日志里出现 `providerCode: -2` 是微信 iLink 限流（不是 context_token 过期）。插件现在把 `-2` 识别为 `rate-limited`：立即把未发出的最终回答或开始通知放入待补发队列，暂停发送并按 30 秒、60 秒、2 分钟、4 分钟、最多 5 分钟退避，冷却结束后自动重试，不需要用户发消息触发；期间不会紧循环重试以免加重限流。状态接口新增 `rateLimitedUntil`、`rateLimitAttempts` 便于确认。
- **关于 context_token**：微信 iLink 的 context_token 只能由用户给机器人发消息刷新（滑动有效期），插件无法凭空自动刷新；过期时仍按 stale-token 处理，下次用户发消息后补发。只有 `-2` 限流会自动重试。
- 版本：`package.json` 与插件运行版本均为 `0.5.8`。

### 上一版更新（v0.5.7）

- **开始思考通知也会待补发**：context_token 过期时，“已开始思考：用户提问”的通知同样进入待补发队列；用户给机器人发任意消息刷新 token 后，先补发开始通知，再补发最终回答，顺序不变。发送日志新增 `providerCode` 便于排查微信返回码。
- 版本：`package.json` 与插件运行版本均为 `0.5.7`。

### 更早更新（v0.5.6）

- **修复 context_token 过期被误报为 send-rejected**：微信发送先带 context_token，过期时返回 `-14`；随后不带 context_token 的兜底重试若被微信以其他原因拒绝，旧代码会抛出 `send-rejected` 而丢失“token 已过期”的判断，导致最终回复没有进入待补发队列、状态也显示就绪。现在只要第一次带 token 的请求是 `-14`，就始终按 `stale-token` 处理：标记上下文过期并把最终回复放进待补发队列，用户下次给机器人发消息刷新 token 后立即补发。发送日志新增 `providerCode` 字段，便于确认微信返回的具体错误码。
- 版本：`package.json` 与插件运行版本均为 `0.5.6`。

### 更早更新（v0.5.5）

- **开始思考通知附带用户提问**：回合开始时，把用户刚发送的消息一起广播为：

  ```text
  已开始思考：
  我发送的消息
  ```

  适用于从 DSH 客户端或微信发起的用户提问；每个回合仍只发一条开始通知，不重复广播过程/工具/推理。内部运行时上下文（runtime-context）、定时任务说明等非用户消息不会附带；用户消息超过单条字节上限时按 UTF-8 安全截断并以 `…` 结尾。
- 版本：`package.json` 与插件运行版本均为 `0.5.5`。

### 更早更新（v0.5.4）

- **正在输入状态核查与恢复**：确认微信顶部“正在输入”依赖 iLink `getconfig` 的 `typing_ticket` 和有效的 `context_token`；context_token 过期（`-14 session timeout`）时无法获取 ticket，状态顶部不会显示。现在 typing 状态遇到 `stale-token` 会清除旧的输入状态，用户给机器人发任意消息刷新 context_token 后，若对应会话的回合仍在进行会立即重新发送“正在输入”；状态接口新增 `typingLastOkAt`、`typingLastErrorAt`、`typingLastErrorCode` 便于确认。`typingIndicator: false` 时不会发送。
- 版本：`package.json` 与插件运行版本均为 `0.5.4`。

### 更早更新（v0.5.3）

- **广播自动跟随结果**：任一已绑定会话成功广播最终回答或异常通知后，微信当前回复会话自动切换到该会话；随后在微信发的普通文字会进入刚收到结果的那个会话。广播失败/待补发时不会切换，补发成功后切换。
- **多会话按完成顺序依次广播**：所有最终回答、异常通知、限流重试提示进入同一条先进先出发送队列；多个会话同时进行时，先完成的结果先广播，后完成的后广播，不再并发抢发或乱序。回复会话最终指向最后完成并广播的会话。
- **继承 v0.5.2**：每个回合只广播一句 `已开始思考。`，不逐条播报过程/工具/推理；模型异常、限流、额度、超时、网络/认证错误广播安全摘要，限流重试每回合最多提示一次。
- 版本：`package.json` 与插件运行版本均为 `0.5.3`。

### 更早更新（v0.5.2）

- **思考通知只发一条**：会话正常开始工作时，每个回合只广播一句 `已开始思考。`；不再广播“正在处理请求 / 正在分析 / 正在调用工具 / 工具返回”等过程消息，不转发内部推理、工具参数、工具结果。
- **模型异常与限流广播**：回合因模型错误结束时，广播安全摘要（限流、额度不足、超时、网络连接、服务异常、认证失败、上下文超长等）；`llm/retry` 的限流/额度重试每个回合最多提示一次（如“模型请求被限流（RATE_LIMIT，HTTP 429），正在自动重试（第 1/3 次）”）。错误文本中的链接、Bearer 令牌和超长随机串会被替换为 `***`。
- **继承 v0.5.1 的广播恢复**：微信返回 `errcode -14 / session timeout` 时先自动不带 context_token 重试一次；仍失败则把最终回复暂存内存待补发队列（最多 20 条），状态接口 `broadcastReady` 变 false、`pendingBroadcasts` 显示数量；用户下次给机器人发任意消息时立即补发并恢复广播。
- **继承 v0.5.0 的会话管理**：自动绑定未归档普通会话、归档自动解绑并清除回复路由、解档自动重新绑定；微信 `/session remove <ID>`、`/session clear`、设置页“解除绑定/清空全部绑定”；`/new` 或没有可用回复会话时自动新建 DSH 会话。
- 版本：`package.json` 与插件运行版本均为 `0.5.2`。

---

## 三、怎么用（相关平台）

**适用平台**

- **DSH Host**：DSH 0.4.x（Desktop / Web 共用 Host 插件机制）；核心插件为 Node.js ESM。Windows 额外提供静默重启与托盘刷新原生辅助程序；其他平台的核心会话/广播/微信命令功能可用。
- **微信**：通过微信 iLink 机器人（扫码登录）收发；需关闭同账号的 `dsh-im` 等其他 `getUpdates` 消费者，避免抢消息。
- **配置入口**：DSH 设置 → 插件 → **微信助手**。

### 1. 微信命令

| 命令 | 作用 |
|---|---|
| `/help` | 查看帮助（同时刷新微信 context_token，触发待补发广播） |
| `/status` | 查看连接、轮询、绑定、广播就绪、待补发数量、最近事件/发送记录 |
| `/list`、`/sessions`（`-p N`） | 列出未归档普通会话（新会话自动绑定） |
| `/session`（`-p N`） | 列出已绑定会话 |
| `/session add <会话ID>` | 手动绑定未归档会话，并取消此前的清理排除 |
| `/session remove <会话ID>` | 解除该会话绑定并清除指向它的回复路由，之后不再自动绑定 |
| `/session clear` | 清空全部已绑定会话，之后不再自动绑定 |
| `/session <会话ID>` | 选择微信普通文字要进入的回复会话 |
| `/new` | 新建 DSH 会话、绑定并设为回复目标 |
| `/clear` | 只清除当前微信回复目标，保留绑定和广播设置 |
| `/broadcast on|off <会话ID>` | 开启/关闭指定会话广播 |
| `/broadcast on|off` | 操作当前回复会话的广播 |
| `/broadcast status [会话ID]`、`/broadcast list` | 查看广播状态/清单 |
| `/models list`、`/models list -c`、`/models list <渠道ID>`、`/models <渠道ID> <模型ID>` | 查看模型目录、切换当前会话模型（支持 `-p N` 翻页） |
| `/restart` | 静默重启 DSH Desktop，完成后微信通知（Windows） |
| 普通文字 | 发送到已选回复会话；没有可用回复会话时自动新建 DSH 会话并发送 |

### 2. 广播规则

- 未归档普通会话自动绑定并默认开启广播；可在设置页或 `/broadcast off <会话ID>` 单独静音。
- 广播按回合完成先后串行发送；每次成功广播后，微信当前回复会话自动切换到刚广播的会话（多条会话并发时以最后完成并广播的会话为准）。
- 回合开始：每个回合最多一条开始通知——有用户提问时为 `已开始思考：` 换行加用户消息；无文字提问时为 `已开始思考。`
- 回合正常完成：广播最终文字回答（开头固定“对话ID / 对话标题”，末尾可选 `/session` 续接命令）。
- 模型异常/限流：广播错误摘要；限流/额度重试每回合最多提示一次。
- 归档会话自动解绑；子代理、空白占位会话不自动绑定，也不发“已开始思考”。
- 微信 context_token 过期导致发送失败：进入待补发队列，用户给机器人发任意消息后立即补发。

### 3. 设置页

DSH 设置 → **微信助手** 可以：启用/禁用插件、全局自动广播、查看已绑定会话、逐个开关广播、**解除绑定**、**清空全部绑定**、扫码绑定微信账号、移除账号、查看运行状态与版本。

---

## 四、部署、安装、运行

### 1. 前置条件

- 已安装并可运行的 DSH 0.4.x（Host 需提供 `sessionController`、`workspaceRegistry`、`credentials`、`webServer` 等服务）。
- Node.js 22+（运行测试与本地打包需要）。
- 一个微信 iLink 机器人账号（在设置页扫码绑定）。

### 2. 安装

方式 A：DSH 插件管理器安装 bundle（推荐）

1. 取得发布包 `dsh-wechat-allsessions-<版本>.tgz`（仓库 Releases 或本地 `npm pack`）。
2. 在 DSH 插件管理器中选择“从本地文件/包安装”，选中该 tgz；或使用插件管理器的 `install_bundle` 接口。
3. 确认插件已启用并重启/刷新 DSH Host。

方式 B：在 Profile 的 `cordis.patch.yml` 顶层增加 insert 行（不要覆盖已有数组）：

```yaml
- insert:
    - id: dsh-wechat-allsessions
      name: dsh-wechat-allsessions
```

如需显式配置：

```yaml
- id: dsh-wechat-allsessions
  name: dsh-wechat-allsessions
  config:
    enabled: true
    broadcastAll: true
    typingIndicator: true
    progressUpdates: true
    includeInternal: true
    includeSubagents: true
    defaultUserId: ""
    maxChunkBytes: 1500
```

> 提示：通过 pnpm 安装/更新插件后，如 Profile 中存在未写入 `package.json` 的本地组件链接，可能需要重新建立链接或重启 Host；升级前建议备份 `sessions.json` 与现有配置。

### 3. 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关；变更后建议重启 Host |
| `broadcastAll` | `true` | 全局自动广播总开关 |
| `typingIndicator` | `true` | 微信原生“正在输入”状态 |
| `progressUpdates` | `true` | 回合开始发送一句“已开始思考。” |
| `defaultUserId` | 空 | 额外受信任的微信用户 ID；留空使用绑定账号的 ownerUserId |
| `activeBotId` | 空 | 指定使用的微信账号；留空用账号列表第一个 |
| `maxChunkBytes` | `1500` | 单条微信消息最大字节数（UTF-8 安全，最多 20 段） |
| `routeStorePath` / `accountConfigPath` / `statePath` | 空 | 覆盖默认数据路径 |
| `includeSessionHint` | `true` | 广播末尾附带 `/session <会话ID>` 续接命令 |
| `includeInternal` | `true` | 包含定时/内部/微信发起回合 |
| `includeSubagents` | `true` | 包含子代理会话的完成广播（子代理不自动绑定、不发开始思考） |
| `format` | `plain` | 文本格式 |
| `sendLogLimit` | `20` | 状态接口保留的发送日志条数 |

### 4. 启动与验证

1. 启动/重启 DSH Host；设置页应显示“微信助手”和版本号 `0.5.4`。
2. 在设置页扫码绑定微信账号，或用 `/login` 接口获取二维码。
3. 在微信里给机器人发送 `/help`（建立/刷新该用户的 context_token）。
4. 请求 `GET /plugins/dsh-wechat-allsessions/status`，确认 `connected: true`、`polling: true`、`broadcastReady: true`。
5. 让任意已绑定 DSH 会话完成一个回合：应收到“已开始思考。”和最终回答；模拟模型错误/限流时应收到错误通知。

### 5. 运行与排障

- `broadcastReady: false` 且 `sendLog` 出现 `stale-token`：微信 context_token 已过期；给机器人发任意消息（例如 `/help`）即可刷新并自动补发 `pendingBroadcasts`。
- `no-context-token`：从未收到该用户消息；先用该微信给机器人发一次 `/help`。
- `connected: false` / 未轮询：检查账号配置、凭据以及是否与其他微信通道争抢同一账号的 `getUpdates`。
- `/list` 提示无法确认完整目录：DSH 会话目录或归档状态服务暂时不可用；已绑定清单仍可使用，恢复后自动同步。
- 离线测试：`npm test`（Node 内置测试运行器，全部为本地模拟，不发真实微信消息）。
- 卸载：在插件管理器移除 `dsh-wechat-allsessions`；插件不会删除已有 `sessions.json`、微信账号配置与凭据。

---

## 五、项目参考与相关项目

- **DeepSeek Harness（DSH）Host 接口**：本插件使用 `sessionController`（`list` / `create` / `prompt` / `selectModel` / `modelCatalog`）、`workspaceRegistry.archivedSessionIds`、`credentials`、`webServer`、`settings`，以及 Host 的 `session/event` 事件流。具体安装与升级步骤见 [docs/INSTALL.md](docs/INSTALL.md)。
- **微信 iLink 协议参考**：协议常量、端点、请求头、消息形状与登录流程参考开源项目 `@xmanrui/dsh-im`（MIT，Copyright (c) 2026 xmanrui）；UTF-8 安全分段和每用户路由思路参考 `sgaofen/cli-in-wechat`（MIT）。详见 [third_party/NOTICE.txt](third_party/NOTICE.txt)。本项目不依赖、不导入这两个包，仅重新实现所需子集。
- **模型目录与倍率**：只读取 DSH Host 当前 `modelCatalog()` 返回的渠道与模型，不虚构渠道/价格。
- **许可证**：MIT，见 [LICENSE](LICENSE)。

---

## 六、协议说明

### 1. 微信 iLink HTTP 协议

- **Base URL**：`https://ilinkai.weixin.qq.com/`（仅允许 `*.weixin.qq.com` / `*.wechat.com` 的 HTTPS 地址）。
- **通用请求头**：`iLink-App-Id: bot`、`iLink-App-ClientVersion`（客户端版本整数）、`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot token>`、`X-WECHAT-UIN`（随机 uint32 的十进制字符串的 base64）；JSON 请求带 `content-type: application/json`。
- **base_info**：`{ channel_version: "2.4.6", bot_agent: "DeepSeekHarness/1.1.0" }`。

| 端点（相对 Base） | 方法 | 用途 |
|---|---|---|
| `ilink/bot/get_bot_qrcode?bot_type=3` | POST | 获取登录二维码 |
| `ilink/bot/get_qrcode_status?qrcode=...` | GET | 轮询扫码状态（wait/scaned/confirmed/expired 等） |
| `ilink/bot/getupdates` | POST | 长轮询消息；请求 `get_updates_buf` 游标，响应 `msgs` 与新游标 |
| `ilink/bot/sendmessage` | POST | 发送文本；`msg` 含 `to_user_id`、`client_id`、`message_type: 2`、`message_state: 2`、`item_list: [{type:1,text_item:{text}}]` 和可选 `context_token` |
| `ilink/bot/getconfig` | POST | 获取仅驻内存的 `typing_ticket` |
| `ilink/bot/sendtyping` | POST | 发送输入状态：`status: 1` 开始、`status: 2` 取消 |
| `ilink/bot/msg/notifystart`、`ilink/bot/msg/notifystop` | POST | 通知微信侧桥接启动/停止 |

**消息收发约定**

- **入站**：`getupdates` 响应中的每条消息取 `from_user_id`、`message_id`、`item_list[].text_item.text`（或语音转文字）；同一账号同一时间只能有一个消费者。游标只在整批消息处理成功后持久化；`seenMessageIds` 去重。
- **context_token**：每条入站消息携带 `context_token`，插件按用户保存；出站 `sendmessage` 默认携带它。该 token 有有效期，长时间无用户消息后微信返回 `errcode: -14, errmsg: "session timeout"`。插件先尝试**不带 context_token 重试一次**；仍失败则标记该用户 context 过期、暂存最终回复，等用户下次发消息带来新 token 后立即补发。`getconfig` 同样需要有效 context_token。
- **出站分段**：按 UTF-8 码点和完整句子/段落切分，默认每段最多 1500 字节、最多 20 段；不切断 `/session <会话ID>` 命令。广播正文固定以“对话ID：… / 对话标题：…”开头，可选末尾附续接命令。
- **错误处理**：网络错误对 `sendmessage` 最多重试两次（400ms/1200ms 退避）；`-14` 映射为 `stale-token`；其他非零 `ret`/`errcode` 映射为对应请求的 rejected 错误，不把微信凭据写入日志。

### 2. DSH 内部事件与接口

- **注入服务**：`settings`、`webServer`、`sessions`、`sessionController`、`workspaceRegistry`、`credentials`。
- **监听事件（全局 `session/event`）**：
  - `turn/start`：开始一个回合 → 每回合最多发一次 `已开始思考。`
  - `user/message`：判定回合来源（web / im / internal）
  - `assistant/message`、`assistant/chunk`、`tool/call`：累计最终文字；遇到工具调用清空此前候选文本
  - `llm/retry`：限流/额度类失败（RATE_LIMIT / QUOTA / ACCOUNT_QUOTA / QUOTA_EXCEEDED）每回合最多广播一次重试提示
  - `turn/end`：`completed` 广播最终文字；`error` 广播错误摘要；其他原因记录 `not-completed`
  - `session/title`、`session/archive` / `unarchive`：更新标题、归档自动解绑/解档重新绑定
- **会话清单**：`sessionController.list({}, signal)` 读取持久化目录，结合 `workspaceRegistry.archivedSessionIds`、`origin === 'subagent'`、`blank` 过滤；不完整目录或归档状态不可核实时不自动绑定/解绑，缺席不等于归档。
- **新建/发送**：`sessionController.create({})`（失败时用上一会话 cwd 重试）创建会话；`sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{type:'text',text}] })` 发送提示词，requestId 由微信消息生成幂等键。
- **模型选择**：`sessionController.modelCatalog()` 与 `sessionController.selectModel({sessionId, provider, model})`。
- **本地 HTTP 管理接口**（仅回环，POST 校验 Origin，公共前缀 `/plugins/dsh-wechat-allsessions`）：

| 路径 | 方法 | 用途 |
|---|---|---|
| `/config` | GET / POST | 读取/修改配置 |
| `/status` | GET | 运行状态、版本、事件健康、`broadcastReady`、`pendingBroadcasts`、发送日志 |
| `/sessions` | GET | 已绑定未归档会话列表 |
| `/sessions` | POST | `{sessionId, broadcastEnabled}` 切换广播；`{sessionId, remove:true}` 解除单个绑定；`{action:'clear'}` 清空全部绑定 |
| `/login` | POST | 获取微信扫码二维码/登录状态 |
| `/accounts/remove` | POST | 移除微信助手内的账号绑定（不删除共享凭据） |

- **数据格式（sessions.json v3）**：`{ version: 3, users: { userId: {sessionId,title,cwd,updatedAt} }, sessions: { sessionId: {sessionId,title,cwd,archived,broadcastEnabled,bound,isSubagent,updatedAt} }, excluded: { sessionId: true } }`。`excluded` 记录用户清理过的会话，自动绑定会跳过，`/session add` 手动绑定会清除排除。

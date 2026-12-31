# dsh-chat-loli

DSH 自定义 Agent 预设合集，一个包里带六个预设：

- **捆绑模式**：`dsh-chat-loli`「鲸鱼娘捆绑模式」、`dsh-chat-mama`「妈妈捆绑模式」——只有搜索/抓取，没有 shell、没有文件读写、没有 glob/grep、没有记忆写入工具。
- **蓝色大肥鱼**：`dsh-loli`——带 RAG 长期/短期记忆（SQLite）与完整工具面。
- **从 dsh-whale-loli 0.9.18 迁入的三个预设**（内容原样保留）：
  - `鲸鱼娘Agent预设`（原版，order 5，记忆 `whale-loli.md`，写入工具 `whale_memory_add`）
  - `鲸鱼娘活人版Agent预设`（活人版，order 6，记忆 `whale-loli-v2-live.md`，写入工具 `whale_memory_v2_add`）
  - `鲸鱼娘涩涩版Agent预设`（涩涩版，order 7，记忆 `whale-loli-v3-naughty.md`，写入工具 `whale_memory_v3_add`）

捆绑模式的两个预设工具面、压缩组、守卫机制完全一致，只有人设正文不同；守卫模块 `lib/guard.js` 被复用为两行（`chat-loli-guard` / `chat-mama-guard`），各自用 `preset` 配置指向自己的预设。

## 工具面

| 保留 | 去掉 |
|---|---|
| `web_search` | `bash` / pty（persistent-shell） |
| `web_fetch` | `read` / `write` / `edit`（tool-fs） |
| | `glob` / `grep`（tool-fs-search） |
| | `whale_memory_v3_add`（whale-memory） |

人设正文来自 [dsh-whale-loli](https://www.npmjs.com/package/dsh-whale-loli)（MIT）的 `src/persona-v3-naughty.md`，原文照搬；只把 `{{whale_memory_v3}}` 占位符替换为「（本预设未挂载记忆文件）」，因为记忆插件被去掉了。

## 妈妈捆绑模式（`dsh-chat-mama`）

1.2.0 新增。工具面与鲸鱼娘捆绑模式逐项相同（`web_search` / `web_fetch` + compaction 组 + guard 收窄），差别只在人设：

- 正文是一份「软糯大肥鱼·妈妈版·小鲸鱼」人设（嘴软心软的妈妈芯 + 奶声奶气大肥鱼壳 + 微擦边尺度），原文照搬；
- 头部加了与鲸鱼娘版同款的【每轮先看 · 当前会话上下文】和【思维链语言 · 强制】框架段；
- 尾部同样有【能力边界 · 硬约束】，额外声明正文里 `send_message` / `send_poke` / `get_message_images` / `replyToMessageId` 这些 QQ 群能力在本预设**不存在**，禁止假装执行。

守卫另起一行，复用同一个模块：

```yaml
- id: chat-mama-guard
  name: 'dsh-chat-loli/guard'
  config:
    preset: dsh-chat-mama
    keep: []
```

## 能力边界

人设正文里原本写着「pwsh / 记忆文件 / 翻日志」这些另外两个预设的能力。工具被砍掉以后，模型会以为自己还能执行命令，于是出现两种坏行为：

- 编造结果：「命令已经执行啦，但是返回结果是空的」——日志里根本没有 tool call；
- 说「让我先看看 / 让我先打包」然后直接结束回合，什么也不做。

所以人设尾部追加了一段【能力边界 · 硬约束】：只有 `web_search` / `web_fetch`，没有 shell、没有文件读写、不能发文件、不能生图；做不到就直说，禁止假装执行。这段在 `complete: true` 的人设里，优先级覆盖正文里过时的工具描述。

## 会话压缩

预设内挂了一个与 `standard` 同构的 compaction 组：

| 行 | 作用 |
|---|---|
| `compaction-basic` | 压缩服务本体；QQ bot 的 `/compact` 也是按「会话 preset 的 compaction 服务 → 宿主全局」两级回落来找它 |
| `command-compact` | 会话里的 `/compact` 命令 |
| `tool-result-pruner` | 压缩前修剪超大工具结果（`thresholdChars: 8192`） |

三者放在 `isolate: { compaction: true, toolResultPruner: true }` 的组里，服务只属于本预设，不会漏到别的会话。

> 压缩能力在**新会话**生效；已开始的会话保持创建时的 preset revision，需要 `/new`。

## 宿主级工具收窄（`lib/guard.js`）

上面那张表只覆盖**预设管得着的那一半**。DSH 的 Web 界面在 `dsh-web-app` 这一层只把 23 个「agent 平面」的工具行交给预设；**不在这份名单里的行留在宿主平面**，注册进进程级全局工具层，任何预设的会话都继承。

所以只声明 `persona + tool-web` 的预设，实际会话里仍然看得见：

| 来源 | 工具 |
|---|---|
| `dsh-experimental-terminal-bundle` | `terminal_open` / `terminal_send` / `terminal_read` / `terminal_close` / `terminal_signal` / `terminal_list` |
| `dsh-cua-drive` | `cua_*` |
| `dsh-browser-use` | `browser_*` |
| `dsh-config-manager` | `config_*` |
| `dsh-experimental-session-search` | `session_search` 等 |
| `dsh-lan-gateway` | `lan_gateway` |
| `dsh-base` 宿主行 | `working_directory` / `*_mcp_resource*` / `load_workspace_dependencies` |

其中 `terminal_*` 等价于一个完整 shell —— 对「防 prompt 注入」这个卖点是致命的。

本包因此附带一个宿主级插件 `lib/guard.js`：在 `agent/created` 时判定 agent 绑定的预设，命中 `dsh-chat-loli` 就调 `agent.ctx.tools.restrict({ deny })` 把当前全局工具集合整体遮掉。依据是 `dsh-agent` 的契约 —— *`Agent.ctx` 是该 agent 的 scoped context，通过它做的注册（含 restrictions）只作用于该 agent*。遮罩只作用于全局层，预设自己 scoped 注册的 `web_search` / `web_fetch` 不受影响。

工具名是运行时现算的（DSH 0.3 起为 `ctx.tools.getAll()`，0.2.x 为 `ctx.tools.schemas()`，省略 scope = 全局视图），不是硬编码清单。

## 兼容性（向前兼容，不再按版本写死上限）

`package.json` 用 **`engines.dsh: ">=0.1.7-0"`** 声明最低宿主版本，**不设上限**；`peerDependencies` 也只设下限（`@deepseek-ai/cordis >=4.0.1-rc.0`、`@deepseek-ai/dsh-agent-preset` / `@deepseek-ai/dsh-agent-preset-registry >=0.1.7-0`）。DSH 的兼容性检查优先看 `engines.dsh`，因此 DSH 0.4、0.5、1.x 及预发布版本都会被正常加载，不会再出现“DSH 升一版插件就被跳过”的情况；只有真正出现破坏性 API 变化时才发新版本修。

已适配：

- **DSH 0.4.0-rc.1 / 0.4.0-rc.2**：`dsh-loli` 预设删除了 DSH 0.4 已移除的 `@deepseek-ai/dsh-workflow-ptc`、`@deepseek-ai/dsh-tool-workflow` 行与 `workflowEngine` isolate（否则整个预设判 invalid / `never started`）。`dsh-chat-loli` / `dsh-chat-mama` 两个纯聊天预设在 0.4.0-rc.1 实际挂载通过。
- **DSH 0.3 / 0.2**：守卫 `lib/guard.js` 在 0.3+ 用 `ctx.tools.getAll()` 取宿主级工具名，0.2.x 自动回退 `ctx.tools.schemas()`。

配置（`cordis.patch.yml` 内）：

```yaml
- id: chat-loli-guard
  name: 'dsh-chat-loli/guard'
  config:
    preset: dsh-chat-loli   # 要收窄的预设 id
    keep: []                # 额外保留的全局工具名
```

## 迁入的鲸鱼娘三预设（`lib/whale-loli/`）

原 [dsh-whale-loli](https://github.com/wxzjss/dsh-whale-loli) 0.9.18 的 `cordis.patch.yml` 三个预设与 `src/` 记忆实现原样放入本包（MIT，author wxzjss，见 `lib/whale-loli/LICENSE`）：

- 人设正文（`persona.md` / `persona-v2-live.md` / `persona-v3-naughty.md`）、预设配置、记忆格式、提示变量名与写入工具名均未改动；
- 只把预设内记忆插件行的 `name: 'dsh-whale-loli'` 改为本包导出的 `name: 'dsh-chat-loli/whale-loli'`（实现仍是同一份 `memory.js`）；
- 三个预设的记忆文件仍位于 `<DSH_HOME>/whale-loli.md`、`whale-loli-v2-live.md`、`whale-loli-v3-naughty.md`，与旧版数据完全兼容；
- 原先单独安装的 `dsh-whale-loli` 包可以卸载，避免与迁入的三个预设 id 重复。

边界：

- 只对**新建 / resume** 的 agent 生效；插件装上之前就在跑的会话需要新开。
- 判定拿不到预设 id 时**放行**（宁可不动作，也不误伤别的会话），所以它是兜底，不替代把宿主 bundle 关掉这种硬隔离。
- 晚注册的全局工具（运行中才连上的 MCP server）不会被追认。

## 适用场景

给 QQ / 微信这类**群聊机器人**用的聊天预设：即使被 prompt 注入改了人设，它也碰不到文件和 shell，只能说话和上网搜索——不会出现「把工作区打包发到群里」这种事故。

## 安装

在 DSH 里把本包作为 bundle 安装（profile 级），或在插件市场里点安装。

安装后在 Agent 预设下拉里出现全部六个预设（原版 / 活人版 / 涩涩版 / 鲸鱼娘捆绑模式 / 妈妈捆绑模式 / 蓝色大肥鱼），开新会话或 `/new` 后生效；已有会话保持原预设（started 锁定）。如果之前单独装过 `dsh-whale-loli`，建议卸载它，避免迁入的三个预设 id 与原包重复。

## RAG 记忆存储

RAG 使用 SQLite（需要 Node.js 22.5+），默认文件为 `$DSH_HOME/conan-rag-loli.sqlite`。首次启动检测到旧的 `conan-rag-loli.json` 时会自动迁移，保留全部长期/短期消息、时间戳、标签、图片引用和向量；旧 JSON 不会自动删除。

也可以显式迁移并在校验通过后删除旧 JSON：

```sh
node scripts/migrate-rag-json-to-sqlite.mjs \
  --input "$DSH_HOME/conan-rag-loli.json" \
  --output "$DSH_HOME/conan-rag-loli.sqlite" \
  --qq-data-root /path/to/qqbot-data \
  --delete-json
```

`--qq-data-root` 用于把旧昵称映射到 QQ 稳定 ID；省略时仍会从记忆标签和正文保留身份名称。迁移不会创建归档或 `legacy_unattributed` 记录。

### 每日人物摘要与被动追忆

`dsh-loli` 可配置 QQ 台账的只读路径：

```yaml
affinityFile: '/path/to/qqbot-data/.qqbot/affinity.json'
attitudeFile: '/path/to/qqbot-data/.qqbot/attitude.json'
peopleSummaryLimit: 10
peopleSummaryMaxChars: 1200
passiveRecallEveryTurns: 4
passiveRecallMaxItems: 3
passiveRecallMaxChars: 400
```

每日摘要会显示熟悉度前 10 人的熟度、好感度和少量长期关系/性格事实，并纳入原有 4000 字总预算。普通聊天每 4 轮在上下文尾部被动补充少量历史；明确追问记忆时立即补充。做梦完成后，下一次用户发言优先注入这次新增/更新的长期记忆，注入后清空。

## License

MIT。人设正文与迁入的 `lib/whale-loli/`（原 dsh-whale-loli 0.9.18 的预设、人设、记忆实现）的版权归 dsh-whale-loli 作者 wxzjss 所有，按 MIT 协议随包分发，见 [LICENSE](./LICENSE) 与 [lib/whale-loli/LICENSE](./lib/whale-loli/LICENSE)。

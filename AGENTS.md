# dsh-plug（仓库根）

公开仓库，推上去即等于公开。本文件管**跨目录通用**的规矩；某个插件自己的
约定写在它目录下的 `AGENTS.md`（目前：`magpie/AGENTS.md` —— 脱敏自查清单、
"归档永不删除"红线、发版流程）。

## 提交前脱敏（全仓库适用）

任何提交/推送前跑一遍，命中即停、先清理再提交：

```sh
git diff --cached | grep -nE 'sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|npm_[A-Za-z0-9]{20,}|xox[baprs]-|Bearer [A-Za-z0-9]|/(Users|vol[0-9])/|192\.168\.|@appdata'
```

这条会命中它自己那一行（正则字面量），属预期；判据是**除这行以外没有别的命中**。
要更干净的判据，把加号开头的行拿出来、去掉本条命令再匹配一遍。

四类不得入库：凭据（API key、token、密码、cookie、sudo 口令）、只属于某台
机器的绝对路径与内网地址、测试探针用的假密钥/邮箱/姓名/session id、运行期
产物（归档、`*.jsonl`、`*.tgz`）。

## npm 发布与权限

**谁能发一个包，有两条彼此独立的通道，收紧权限时两条都要看**：

1. **npm 侧**：访问权挂在 npm 组织的 team 上，不是一个个邀请协作者。
   入口：头像 → Account → Organizations → 组织 → **Teams** → `developers`
   （组织默认 team，新成员自动进）→ **Packages** → 输入包名 →
   **Add Existing Package** → 选 Read and write。
   **公开的 unscoped 包同样能这么归组织管**——别以为它只能属于一个用户。
   生效后 `npm owner ls <pkg>` 会同时列出个人与组织侧账号，
   `GET /-/org/<org>/package` 返回包名到角色的映射。
2. **CI 侧**：包的 trusted publisher 绑定「GitHub 仓库 + workflow 文件名」。
   于是**任何能往本仓库推发版标签的人，都能借 CI 发包**，与 npm 团队权限无关。
   要收口就得同时管仓库的写权限和 npm 的 team 权限。

改权限**只能在网页上做**，CLI 三条路实测都被拒：网页登录的 session token
→ 403（要 2FA）；勾了 bypass 2FA 的 granular token → 在
`GET /-/user/org.couchdb.user:<name>` 上 401（账号类操作已不接受这类 token）；
`npm trust` → 账号没开 2FA 时 403。别在 CLI 上反复试，直接说明要点哪。

其余 npm 规矩（首版不能用 trusted publishing、GAT 要勾 bypass、新 trust 默认
只允许 `npm stage publish`、新包发布后 `latest` 会短暂指向 `0.0.0-stage`）
写在 `magpie/AGENTS.md`，对其他包同样适用。

## 已发布版本不可撤回

`npm unpublish` 是删除。留痕类插件（`magpie/`）明确不许有删除行为，发版前
想清楚；文档改动可以攒着随下一次真实改动一起出版本，不必逐笔发。

## 自维护插件版本号

- 次版本号只保留一位十进制数字（0~9）；`x.y.9` 的下一个版本是 `x.(y+1).0`。
- 例如 `1.7.9` 之后发布 `1.8.0`，禁止写成 `1.7.10`、`1.7.11`。

## dsh-botqq 媒体与会话硬约束

- 图片聚合固定支持 **2~100 张**，设置页不再提供 `max`。
- 合并转发图片必须先完成 **1→2→4→8 四轮进阶下载**，允许阻塞；四轮都失败才
  不进聚合。不要恢复 120 秒 `Promise.race` 超时。
- 缓存命中的图片也必须加入聚合，不能只添加新下载结果。
- 所有候选图片必须**先下载、再完成可解析性检查**，成功后才进入缓冲。WebP 保留
  原路径，聚合渲染时直接解码为 RGBA/Jimp，禁止中转 PNG 编解码或 PNG 缓存；其他
  格式按需预解码，只保留路径与元数据，不跨请求驻留 Jimp/Buffer。
- 正文序号与合成图角标必须来自同一份 pending 顺序；无法映射的 URL 不得伪造序号。
- 去重键使用 QQ fileid、dHash、SHA-256；分辨率变化不能造成重复注入。发送后
  清理缓冲，失败项不能永久 pending。
- 100 张合并消息重复 3 次、乱序、60 张交叉、40 张各自独立时，必须无漏图、无错位、
  无内存无界增长。
- debounce `flush` 必须有并发锁；fork 失败保留当前可用会话，不能返回已销毁 agent。
- 不再注入 `qqbot:group-rules`，配置、UI、热更新链路均删除 `groupPrompt`；
  群提示由 Agent preset 替代。
- `qqbot:session-kind` 每个 sessionId 整个会话只注入一次并持久化，不做内容比较。
- 公开 `.d.ts` 引用的类型文件必须存在；`build/test/check:package` 脚本必须可执行。
- 所有入站昵称、正文、引用、合并转发、历史和插话文本必须清除 Unicode 双向控制字符
  （U+061C、U+200B、U+200E/U+200F、U+202A–U+202E、U+2066–U+206F）；RAG 自动保存和
  检索输出同样必须清洗，已有记忆加载时也要兼容清理，禁止控制字符进入模型上下文。
- RAG 图片块必须写成 `[SHA256前12位]`，禁止使用无信息量的 `[image]` 占位符；旧占位符
  清理后若缺少 attachmentId/路径无法回填哈希，不得猜测。
- `send_media`/`read_image`/RAG 工具提示词必须简短准确：注明 M4V/WebP 可直接交给插件处理、
  `read_image` 支持路径/完整 hash/12 位 hash 且 M4V 自动提取精灵图、RAG 图片 hash 用
  `read_image` 查看；不得写成长段说明或承诺未实现的能力。
- 出站风格检查等“拒绝后立即重写”的反馈必须走当前回合插话（steer/inject），不得排到下一轮；没有当前回合时才回落正常唤醒。
- 引用块必须内联被引内容发送者；纯图引用按 URL fileid/图库来源或本地图片指纹回查历史，机器人自己发的媒体也要记录指纹，禁止无发送者的裸附件行。
- Jimp 是插件正式依赖，使用静态导入；缺依赖应在安装或启动时直接暴露。
- dHash 也必须使用随包 Jimp，不能静默依赖宿主 `sharp`。
- debounce 同一 key 必须串行派发；批次摘出后等待期间的新消息要保留在新窗口，不能被旧批次删除。
- `/bot-reset` 必须轮换 sessionId，禁止 resume 原持久化上下文。
- 聚合构建按会话串行；不支持解码的图片直接跳过，禁止 raw 原图逐张发送兜底。
- 极端宽高比图片先补白再进入 uvpack，渲染统一等比 contain；不得改切分树、模拟退火、token 预算和编号规则。
- fork 成功路径必须释放/替换旧 agent，`composed` 等局部变量不得越出作用域。
- reset/remove/fork 必须取消该会话全部在途出站；插话注入前必须重新校验会话仍活跃。
- `model-prefs.json` 的读盘合并必须在跨进程锁内进行；StickerStore 索引必须临时文件原子替换，写失败保留 dirty 重试。
- 图片 pending 只保存路径/元数据，超过内存会话上限要落盘；预解码 Jimp/Buffer 不得跨请求驻留。
- 群历史使用文件存储；名称、冷却、中止会话、segment、引用 peer 等长期缓存必须有 LRU/TTL/总量上限。

## 表情库数据保护与动图性能红线

- **NAS 属主纪律**：部署、迁移、复制或提权修改后，插件运行目录和表情库数据必须恢复为
  `fn-deepseek-harness:fn-deepseek-harness`；表情库与 `referenced` 目录设置 setgid，保证
  运行时新文件继承正确组。完成后必须用 `find` 确认属主不一致为 0，并以运行用户实测可读可写。
  以 `bemly`/`root` 执行迁移或部署产生的文件，绝不能直接留在生产库中。
- **NAS 部署前必须确认 DSH 真正停止**：用 `ps -eo args=` 检查 `/dsh web`，不能只看 `comm=node`；fnOS 上 Node 进程的 `comm` 可能是 `MainThread`。迁移和覆盖运行副本期间若 DSH 仍在跑，会写坏数据库或混入旧进程状态。
- **部署后必须按实际运行用户做读写冒烟**：至少以 `fn-deepseek-harness` 打开 SQLite 读写、调用 RAG 摘要与 pre-step 检索，并用 `dsh --profile web --dump-config` 核对预设内插件配置；只做文件哈希、只读查询或 `bemly` 用户测试不算完成。
- 预设内插件的配置必须写在预设所属层；profile 根层按 `id` 覆盖嵌套插件会报 `entry not found`，用 `preset-*` 覆盖整个 `config.plugins` 会替换掉其他人设/工具。运行时若需绝对路径，优先只改安装包内对应 `cordis.patch.yml`，升级后重新应用并记录哈希差异。
- **禁止新增或调用任何自动清理、TTL、滚动删除、物理删除表情库文件或索引的逻辑。** 现有未接入运行时的删除方法也不得因重构而被调用。
- 静态图、`tags`、`desc` 和 `index.json` 不得因迁移或优化删除。动态图转换为 M4V 并校验通过后，原 GIF 不再进入正式库；只有用户明确授权“转换后删除原动图”时，才可删除 `originals/` 和旧 `lib/` 中对应的动图文件。
- 动态图 canonical `hash` 与 `storageHash` 必须使用 M4V 内容的 SHA-256；原 GIF 哈希只可作为 `sourceHash` 用于避免重复转换。迁移只更新哈希/路径字段，不得重新打标或覆盖既有标签描述。
- 动图检测必须直接解析 GIF/WebP 容器结构，快速取得帧数、帧延时和透明标记；禁止为了判断是否多帧而整图解码、启动 ffprobe、反复建索引或重复读取同一文件。
- HEVC 与精灵图必须在**同一次 ffmpeg 调用**中产出，禁止单开 ffmpeg 抽帧、禁止多管道切换。
- 动图 HEVC 编码**只走 VAAPI 硬编**（`-vaapi_device /dev/dri/renderD128` + `hevc_vaapi`），**禁止添加 `libx265` 等软编回退**。硬编失败应直接报错暴露；运行账号必须在 `render` 组（NAS 上 `fn-deepseek-harness` 须属于 `render`，`/dev/dri/renderD128` 是 `root:render 0660`），权限问题就修组/权限，不得静默降级。改完组后必须**重启整个 fnOS 应用**（`gateway-proxy` 也要重启；只重启 `dsh web` 子进程会继承旧 `gateway-proxy` 的组），并核对 `/proc/<dsh-web-pid>/status` 的 `Groups` 含 `render`（105）。
- `maskedmerge` 前必须把灰度 alpha 转成正确的 YUV420P mask：`alphaextract → split → U/V 缩放一半 → mergeplanes=yuv420p`，并使用 `maskedmerge=planes=7` 同时合并 Y/U/V。
- 五帧精灵图按时间均匀取首帧、25%、50%、75%、末帧，按视频宽高比缩至长边不超过 256，3×2 无缝排列（末格留白）；禁止方形补白、外边距和帧间距。WebP 质量 45、最快预设。精灵图只用于模型上下文、自动打标和图片聚合，用完即丢，不缓存、不落盘。
- 聚合成功时只注入聚合块，不得再叠加独立动图精灵块；聚合未成功时才保留精灵图兜底。
- WebCodecs 解码与 GIF 编码必须复用 Buffer、限制并发和帧队列，禁止无界驻留所有帧、禁止频繁非零拷贝。QQ 输出 GIF 只走内存 Buffer，禁止写 GIF 临时文件或缓存。

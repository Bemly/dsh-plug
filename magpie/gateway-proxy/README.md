# magpie-gateway-proxy（fnOS 网关 sidecar 补丁版）

magpie 在飞牛 fnOS 上不是直接暴露端口，而是由 `trim_open_gateway` 把
`/app/magpie/*` 转发给一个 Unix socket，本脚本就是那个 socket 后面的 sidecar：
剥掉 `/app/magpie` 前缀后按路由分流到 magpie 的网关端口（`/v1/*`、`/v1beta/*`、
`/mcp/*`）或 UI 端口（其它），并在响应层做重写。

这里的文件是**装好的那份的完整拷贝 + 补丁**，不是另写一个替代品：上游逻辑
（`inject_key` 透明免密、`rewrite_body` 前缀改写、`rewrite_plugin_pages`、
chunked/SSE 透传、CSS 移动端适配、缓存头、watchdog 重启）全部原样保留。

## 为什么需要补丁

插件页在 Web 模式下会出现「页面能加载但一片空白 / 一直是加载中 / 无限重连」。
逐条实测出来的原因都不是同一件事：

1. **插件 iframe 被 sandbox 成不透明源**。magpie 用
   `f.setAttribute("sandbox", "allow-scripts")` 挂插件页（无 `allow-same-origin`），
   浏览器把它当跨站，fnOS 的会话 cookie（`ost`）**不随 iframe 的子资源与 XHR 发送**，
   只随 iframe 导航本身发送。于是入口文档能下来、CSS/JS/`api/*` 全被网关回
   `200` + 13 字节 `invalid token`，页面只剩骨架。
2. **插件文档响应头里的 CSP 还带 `sandbox`**，就算去掉 iframe 属性，单个文档
   仍然是不透明源。
3. **CSP 里的插件来源少一段前缀**。magpie 按请求 origin 拼
   `https://host:port/_magpie/plugin/<token>/`，浏览器实际请求的是
   `https://host:port/app/magpie/_magpie/plugin/<token>/`，路径对不上 →
   `img-src`/`script-src` 把这些资源全拦掉。
4. **插件页的 body 也被做了 `/api/` 前缀改写**。插件把自己的相对 API 基地址拼在
   service 目录后面，被加上前缀后变成
   `_magpie/service/app/magpie/api/...` → 404。
5. **插件页对自己的 API 用 `credentials: "omit"`**（桌面版同机直连不需要 cookie）。
   经网关时请求不带 `ost` → 又回到 13 字节 `invalid token`，页面无限重试
   「正在连接对话服务…（第 N 次）」。

## 五处改动

| # | 位置 | 内容 |
| --- | --- | --- |
| 1 | `rewrite_body` | 把 `f.setAttribute("sandbox", "allow-scripts");` 替换成 `void 0;`，另给 `pluginpages.js` 的 URL 加 `patched=5` 打掉旧缓存 |
| 2 | `strip_csp_sandbox` | 插件文档（`/_magpie/plugin/`）的 CSP 去掉 `sandbox` 指令 |
| 3 | `csp_with_prefix` | 同上路径的 CSP 里，把 `https?://host/**p**/_magpie/` 补成 `https?://host/<prefix>/_magpie/` |
| 4 | `rewrite_body(plugin=True)` | 插件页的 body 原样透传，不再做 `/api/`、`href="/`、`src="/` 前缀改写 |
| 5 | `fix_plugin_credentials` | 插件 JS 里 `credentials: "omit"` → `credentials: "same-origin"`（同源请求带上 cookie） |

配套的缓存策略：插件路径下的 JS/CSS **不写 `immutable`**，改写后的内容才不会被
永久缓存挡住后续修正。

## 部署

脚本要求与 socket 同目录（默认值由脚本自身位置推导，也可用环境变量覆盖）：

```sh
MAGPIE_GATEWAY_SOCK    socket 路径，默认 <脚本目录>/magpie-gateway.sock
MAGPIE_UPSTREAM_HOST   上游地址，默认 127.0.0.1
MAGPIE_WEB_PORT        UI 端口，默认 36140
MAGPIE_GW_PORT         网关端口，默认 36141
MAGPIE_GATEWAY_PREFIX  统一前缀，默认 /app/magpie
MAGPIE_WEB_KEYFILE     免密 key 文件，默认 /var/apps/magpie/var/web-key
```

放到 magpie 安装目录、覆盖同名文件，然后让 watchdog 重启即可（`kill -TERM`
pid 文件里那个进程，约 12 秒内会被拉起）。

## 手工一步（不属于本脚本）

`magpie-fingerprint`（模型指纹检测）的 `lib/magpie.mjs` 里
`DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425"` 是**桌面版**的网关端口，Web 模式下
没人监听 → `ECONNREFUSED`，页面卡在「参考库加载中…」。用插件自己的设置接口写一次
真实网关地址即可（等价于在页面里填「网关地址」）：

```sh
curl -X PUT "http://127.0.0.1:<插件端口>/api/settings" \
  -H "Origin: http://127.0.0.1:<插件端口>" \
  -H "x-fp-token: <页面 meta 里的 fp-token>" \
  -H "content-type: application/json" \
  -d '{"gatewayUrl":"http://127.0.0.1:36141"}'
```

## 注意

- **magpie 升级会覆盖这个文件**，升级后补丁需要重新打（本目录就是为此留的底）。
- 去掉 iframe sandbox 后，插件页与 magpie 同源，可以读到 magpie 的存储与 cookie。
  这是「所有设备都能用、且不需要任何 URL token」的代价，单用户 NAS 上可接受，
  多用户/不可信插件环境不要这么做。

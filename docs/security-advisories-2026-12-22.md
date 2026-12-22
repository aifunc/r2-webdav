# r2-webdav 安全公告增量核查 · 2026-12-22

基线：60626e8，2026-11-07 23:45:43 至 2026-12-22 19:51（北京时间）。按本地提交而非生产部署日期。仅对照已公开公告与版本、配置，未访问线上服务或尝试利用。

## 修复后复核（本地，未部署）

- 已更新 Wrangler 4.176.0 → Miniflare 5.20261216.0 → ws 8.23.1。npm 全量与生产审计均为 0；OSV 复核 139 个锁文件条目无命中。Node.js 24.24.0 已设为本机 nvm 默认版本。开发服务默认仅监听回环地址。
- TypeScript 更新至 5.9.3，仅收窄摘要函数的参数类型，无鉴权行为变化。189 项单测通过。干净副本执行 npm ci 和 npm run check 通过；原工作区另有 23 个未跟踪的工具文件未通过格式检查。
- 本地 R2 和 Durable Object 模拟环境：litmus basic 16/16、copymove 13/13、props 30/30、locks 40/41。fail_cond_put_unlocked 在新旧版本均返回 204，使用原始提交和原始锁文件复测确认，未更改锁语义。另有 URI 片段及 COPY/MOVE 覆盖时响应状态码的警告。
- 下文保留升级前审计记录，版本与监听地址均为当时的状态。

## 升级前确认命中：开发工具链高危拒绝服务

[GHSA-37g9-w4hg-h9qr / CVE-2026-140009](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) 北京时间 12 月 2 日发布。自动 Pong 响应积压可耗尽进程内存。8.x 在 8.23.0 修复。[锁文件](../package-lock.json)及 npm ls 均为 wrangler 4.158.0 → miniflare 5.20261104.0-beta → ws 8.21.0。npm audit 的 3 个 high 是同一公告沿链传递；[OSV 批量查询](https://api.osv.dev/v1/querybatch)覆盖 95 个锁文件依赖条目，也只返回这一条。

[开发脚本](../scripts/wrangler-dev.sh#L13)默认监听所有 IPv4 接口。需不可信对端能与受影响的 WebSocket 建立连接，未确认普通 WebDAV 路由具备此条件。建议先用 WRANGLER_DEV_IP=127.0.0.1 npm run dev；容器按需限制宿主端口映射。[生产依赖](../package.json)仅 @xmldom/xmldom 0.8.15，由 [XML 模块](../src/webdav/xml.ts#L1) 引用；npm audit --omit=dev 为 0，未发现生产引入 ws。

隔离复制清单和锁文件，使用 npm install --package-lock-only --ignore-scripts -D wrangler@4.176.0，得到 miniflare 5.20261216.0 → ws 8.23.1，npm audit --package-lock-only 为 0。未修改原依赖，未验证升级后的行为兼容性；合入前需运行单测、检查和 litmus。

## Node.js 本地运行环境

本机 v24.22.2 早于两次[安全发布](https://nodejs.org/dist/index.json)，建议升级至最新 24.x LTS，至少 24.24.0。以下为两批公告跨版本索引，不是本项目确认命中数。Node 用于开发和构建，生产是 Workers。HTTP/2、TLS 服务端、权限模型等条目有特定功能前提，未确认本项目启用；代理和 HTTPS 客户端风险取决于本机配置及工具调用。未核验 CI 实际解析的补丁版本。

### [11 月官方公告](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases)

- HTTP/2: remote abort, `CHECK_EQ(current_nghttp2_memory_, 0)` in `~Http2Session()` (CVE-2026-123863) - (high)
- HTTPS: a zero-length TLS write re-enters llhttp_execute(), and the server copies its own heap into the request body (CVE-2026-123864) - (high)
- HTTP/2 sessions never clean up if a protocol error is triggered during connection shutdown (CVE-2026-123865) - (high)
- HTTP/2 stream teardown can send freed response memory to the peer (CVE-2026-123866) - (high)
- Node.js is vulnerable to a remotely triggerable uncaught exception in TLS servers via deferred handshake callbacks (CVE-2026-126051) - (high)
- TLS 1.2 renegotiation allows clients to change servername unilaterally to bypass client certificate authentication (CVE-2026-123872) - (high)
- HTTP/2: use-after-free of Http2Stream when a respondWithFile() stream is reset during a pending write (CVE-2026-123874) - (high)
- Remote unauthenticated HTTP/2 heap-buffer-overflow in session.altsvc() with a long origin (CVE-2026-123828) - (medium)
- CA-only SNI client-CA overrides fail open to the default CA, bypassing per-host mTLS authorization (CVE-2026-123867) - (medium)
- HTTP/2 inbound data queued on an undrained stream is charged to no session budget, so maxSessionMemory neither bounds it nor refuses new streams (CVE-2026-123868) - (medium)
- Proxy credentials disclosed in ERR_PROXY_INVALID_CONFIG error messages (CVE-2026-123871) - (medium)
- Certificate validation bypass in Node.js https.Agent via cross-policy TLS session reuse (CVE-2026-123877) - (medium)
- HTTP/2: cancelling one respondWithFile() download crashes the server (NULL dereference in StreamPipe) (CVE-2026-123875) - (medium)
- Permission Model Bypass in recursive fs.watch Leaks Names of Denied Descendants (CVE-2026-123829) - (low)
- zlib: a pending params() plus destroy() throws an uncatchable ERR_INTERNAL_ASSERTION (CVE-2026-123862) - (low)
- Permission Model filesystem over-grant via wildcard radix lookup (CVE-2026-106071) - (low)

### [12 月官方公告](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases)

- HTTP/2: use-after-free of an in-flight file read when a respondWithFD() stream is reset (remote crash) (CVE-2026-143941) - (high)
- TLS clients who renegotiate to switch their client certificate leave authorized: true even if unauthorized (CVE-2026-143942) - (high)
- Incomplete fix for CVE-2026-106072: a bracketed IPv6 literal skips IP SAN matching, so a DNS-name certificate authenticates an IPv6 endpoint (CVE-2026-143943) - (high)
- crypto: PEM public key with Proc-Type/DEK-Info headers makes OpenSSL read a pass phrase from stdin/TTY, blocking the event loop (CVE-2026-143948) - (high)
- Http2Session::HasStreamsAbandonedByNghttp2 Session Hang & Error Bypasses (CVE-2026-143884) - (medium)
- Http2Session OnStreamAfterWrite, Pull-Mode & ReadStart maxSessionMemory Bypasses (CVE-2026-143936) - (medium)
- Potential Incomplete Remediation of CVE-2026-123871: Proxy Credential Disclosure in ERR_PROXY_INVALID_CONFIG (CVE-2026-144275) - (medium)
- Node.js v26.13.1 PSK ticket crosses distinct per-TLSSocket authentication realms after CVE-2026-123872 (CVE-2026-143937) - (medium)
- ca: [] SNI context inherits the default mTLS CA (CVE-2026-143938) - (medium)
- BindSessionsToServerName and CertCbDone mTLS Resumption & SNI CRL Revocation Bypasses (CVE-2026-143940) - (medium)
- Node.js Permission Model: fs.readFile/writeFile check a second copy of a Buffer path, so a race reads/writes outside grants (CVE-2026-143946) - (medium)
- Incomplete fix for CVE-2026-58040: the per-request checkServerIdentity reuse exemption is skipped for http.request() with an https.Agent (CVE-2026-144276) - (medium)
- TLS session wrap binds claimed servername after CSI failure; secure resume skips hostname verification (CVE-2026-144277) - (medium)
- Node.js TLS external session cache resumes mTLS identities across SNI trust policies (CVE-2026-143947) - (medium)
- net.Server blockList silently dropped on Worker transfer leads to inbound authorization bypass (CVE-2026-143949) - (medium)
- An https or http2 server that refuses a client with socket.destroy() in a 'secureConnection' listener still runs that client's request handler (CVE-2026-144283) - (medium)
- Permission Model Bypass: v8.setHeapSnapshotNearHeapLimit() Writes Heap Snapshots Outside --allow-fs-write (CVE-2026-123873) - (low)

## 平台与 CI 公告核对

范围：HEAD `60626e8`（2026-11-07 23:45:43 +08:00）至 2026-12-22 19:49 +08:00。本节仅查平台和 CI 公开资料。以下来源中未确认窗口内新增、直接适用于本仓库的安全公告；不等于无漏洞，亦未验证实际账户配置。

- [workerd 公告](https://api.github.com/repos/cloudflare/workerd/security-advisories)最近发布于 2023-11-21；[Workers SDK 公告](https://api.github.com/repos/cloudflare/workers-sdk/security-advisories)最近为 2026-01-21 的 `wrangler pages deploy`，均早于窗口。锁文件中的本地 workerd 为 `1.20261104.1`，[发行记录](https://github.com/cloudflare/workerd/releases)已到 `v1.20261219.1`；窗口内发布说明未检出 CVE、security 或 vulnerability 字样。版本差距不是已知漏洞证据，且本地版本不代表托管生产运行时。
- 核对 [Workers](https://github.com/cloudflare/cloudflare-docs/tree/production/src/content/changelog/workers) 与 [R2](https://github.com/cloudflare/cloudflare-docs/tree/production/src/content/changelog/r2) 官方变更标题。11-28 的 [拒绝重定向](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/changelog/workers/2026-11-28-fetch-redirect-error.mdx)是出站 fetch 可选能力；12-07 的 [R2 弃用通知](https://github.com/cloudflare/cloudflare-docs/blob/production/src/content/changelog/r2/2026-12-07-r2-legacy-custom-domain-routes-deprecated.mdx)针对管理 API，不是 Worker 桶绑定漏洞。
- `.github/workflows/litmus.yml:4-32` 使用 `pull_request`、`contents: read`、完整 SHA 固定的两个 Action。[checkout](https://api.github.com/repos/actions/checkout/security-advisories) 与 [setup-node](https://api.github.com/repos/actions/setup-node/security-advisories) 的公开仓库公告列表均为空。可按[官方说明](https://github.com/actions/checkout#usage)设置 `persist-credentials: false`，减少测试步骤接触 Git 凭据的机会。未覆盖托管 runner 系统包及所有上游间接组件。

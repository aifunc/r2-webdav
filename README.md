# r2-webdav

使用 Cloudflare Workers 为 Cloudflare R2 提供 WebDAV 接口。[从本项目源码安装](#快速开始)。

支持 WebDAV Class 1 和 Class 2（LOCK/UNLOCK）。文件 `GET` / `HEAD` 返回 `ETag` 和 `Last-Modified`；文件 `PUT`、`DELETE`、`PROPPATCH`、`COPY`、`MOVE` 支持 `If-Unmodified-Since`。

## 相比原版新增的能力

| 能力           | 最初版本                           | 当前版本                                                                                                                            |
| -------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 目录元数据存储 | 依赖 R2 里的同名目录标记对象       | 使用 sidecar 保存目录死属性和锁，遇到同名文件时保护目录元数据                                                                       |
| 多用户鉴权     | 仅支持单个 `USERNAME` / `PASSWORD` | 支持 `AUTH_USERS` 多行 `username:password`，并兼容旧单用户配置                                                                      |
| 文件并发控制   | 缺少明确的版本头和条件写入支持     | 文件 `GET` / `HEAD` 返回 `ETag` / `Last-Modified`，文件 `PUT` / `DELETE` / `PROPPATCH` / `COPY` / `MOVE` 支持 `If-Unmodified-Since` |
| 本地开发适配   | 直接依赖本机 Wrangler 配置         | `npm run dev` 使用项目级 `XDG_CONFIG_HOME`，默认仅监听本机，可按需开放 Docker 访问                                                  |

## 客户端读写约定

- 断点续传优先使用 `Range` 和服务端返回的强 `ETag` 作为 `If-Range`。收到 `206` 才能追加对应分段；收到 `200` 应用完整响应替换本地旧副本。日期型 `If-Range` 必须与 `Last-Modified` 按秒相等，不能区分同一秒内的多次更新。
- 文件 `GET` / `HEAD` / `PUT` 中，`If-Match` 优先于 `If-Unmodified-Since`；读取时 `If-None-Match` 优先于 `If-Modified-Since`。`GET` / `HEAD` 的非法实体标签列表返回 `400`，包括根目录、目录和缺失路径。HTML 目录列表不使用目录标记的 ETag；对已存在的目录，`If-Match: *` 通过，具体的 `If-Match` 标签返回 `412`，`If-None-Match: *` 返回 `304`。
- 条件 `PUT` 在写入时复核文件 ETag，或要求对象仍不存在，冲突返回 `412`。这也适用于 DAV `If` 中针对请求路径、整组匹配的 ETag 条件，不包括其他 URI 或单独的锁令牌。仅创建新文件请使用 `If-None-Match: *`。ETag 相同的外部改写（例如只修改元数据）不能由此区分。
- `DELETE` / `PROPPATCH` / `COPY` / `MOVE` 的 `If-None-Match` 命中当前 ETag（含弱匹配）时返回 `412`。对已存在的集合，包括仅靠子项存在的隐式目录，`If-Match: *` 通过，`If-None-Match: *` 返回 `412`。这些检查在写守卫内进行，不是针对外部 R2 写入的跨对象事务。
- `COPY` / `MOVE` 的 `If-Match` 和 `If-None-Match` 约束源，不会取消对目标的 `If-Unmodified-Since` 检查。需要分别约束两端时，可在 DAV `If` 中给源和目标各指定 URI 和 ETag；两端都要通过，每端可提供多组备选条件。日期检查只适用于有时间信息的资源，不会递归比较所有后代。
- `Destination` 中的裸 `#`（包括末尾空片段）会返回 `400`，文件名中的 `#` 请写成 `%23`。不要在请求 URI 中使用片段；客户端或代理可能在请求到达 Worker 前将其移除。
- 把文件复制或移动到**带尾斜杠的已有目录**时，`Overwrite: F` 返回 `412`。`T` 或缺省只允许替换可确认为纯净空目录的目标：只有标准 `MKCOL` 元数据，正文与内联一致，且没有任何子项、附加属性、锁或恢复记录。成功时移除目录元数据并返回 `204`，否则拒绝替换（`409`，锁授权不足时可能先返回 `423`）。**不带尾斜杠**时仍按文件目标处理，`F` 防止覆盖已有文件，但不阻止创建遮住同名虚拟目录的文件。
- DAV `If` 中没有 URI 标签的条件只用于请求路径，即 `COPY` / `MOVE` 的源。目标、目标下的被覆盖成员或单独加锁的父目录要用对应 URI 标记，例如 `If: </docs/> (<urn:uuid:…>)`。普通 `COPY` 不要求持有源写锁。
- `PUT` 只支持完整写入。带 `Content-Range` 的部分上传返回 `400`，不会用片段替换原文件。请使用已知长度的请求体；未知长度的分块上传返回 `411 Length Required`，Worker 不会把整个文件缓存在内存中计算长度。空文件可正常上传。
- 同步目录时可用 `PROPFIND`、`Depth: 1`，显式请求 `DAV:getetag`、`DAV:getcontentlength`、`DAV:getlastmodified` 和 `DAV:resourcetype`。这些字段不需要逐个读取已有文件的 sidecar 正文。仅剩空子目录时，HTML 和 `PROPFIND` 仍会列出其可见祖先。单次列举超过 5,000 个可见子项（含补出的目录，不含自身）会返回 `507`。大型多状态响应在检查条数后分块输出；清单和所需元数据仍占内存，属性较大的目录请分层读取，避免对整棵树请求 `allprop`。
- `PROPPATCH` 写入的 `DAV:displayname` 优先于默认资源名，移除后恢复默认值。自定义属性按命名空间和本地名区分，支持属性元素上的 `xml:lang` 和自定义 XML 属性；例如 `urn:example` 下的 `getetag` 不会改变只读的 `DAV:getetag`。更新必须包含有效的 DAV `set` 或 `remove` 和非空的 `prop`，空更新或冒用其他命名空间的动作返回 `400`。

## 项目结构

- `src/index.ts`: 入口 shim，转发到 `src/app/worker.ts`
- `src/app/`: 顶层入口与方法分发
- `src/domain/`: 鉴权、路径、锁、目录 sidecar、R2 存储
- `src/webdav/`: HTTP/WebDAV 方法处理、XML 渲染、响应工厂
- `src/shared/`: 常量、类型、通用工具
- `tests/`: 轻量回归测试
- `scripts/`: 本地开发和迁移脚本

## 快速开始

使用本项目已核对的提交或完整源码，不要从上游项目部署。准备 **Node.js 24**（与 CI 一致）、npm 和 POSIX shell。在项目根目录运行：

```sh
npm ci
npm run test:unit
npm run check
npm run deploy -- --dry-run
```

最后一条只打包，不发布。仅做[本地开发](#开发)时无需创建云端资源。下面的步骤用于**首次部署到新 Worker**，不是升级或迁移步骤。

### 准备绑定和认证

1. 用 `npx wrangler login` 登录，执行 `npx wrangler whoami` 核对目标账号。确认 `wrangler.toml` 顶层 `name` 对应一个未使用的 Worker 名，避免覆盖已有服务。
2. 在同一账号启用 R2，创建专用私有桶。把 `[[r2_buckets]]` 的 `bucket_name` 改成实际桶名（示例 `webdav`），保持 `binding = "bucket"`。保留 `[vars].SIDECAR_PREFIX = ".__sidecar__"`，不要在该前缀下放业务文件。若使用分支预览，`[[previews.r2_buckets]]` 必须使用独立测试桶。
3. 保留 `[[durable_objects.bindings]]` 中的 `MUTATION_GUARD` → `MutationGuardDurableObject`，以及 `[[migrations]]` 中 `v1` 的 `new_sqlite_classes`。这是写协调器的 SQLite 类注册，不是 R2 数据迁移。
4. 暂不添加公网路由。核对配置后执行 `npm run deploy` **实际发布**，在该 Worker 的「设置 → 变量和机密」中添加 **Secret** `AUTH_USERS` 并部署更改。每行一组 `username:password`，使用非空强密码；这些账号共用同一个桶，不是独立目录。不要把凭据写进 `wrangler.toml`、提交到 Git 或复用开发密码。没有有效的 `AUTH_USERS` 条目时，仍兼容 `USERNAME` / `PASSWORD` 两个单用户密钥。

### 接通 HTTPS 入口

仓库默认 `workers_dev = false`、`preview_urls = false`，也未声明 `routes`。新装不能假定有可用的 `workers.dev` 地址。先准备由 Cloudflare 管理的域名，选一个专用主机名，在 `wrangler.toml` **顶层（第一个表头之前）** 二选一：

```toml
# Worker 直接服务该主机名，使用未被其他记录占用的子域名
routes = [{ pattern = "dav.example.com", custom_domain = true }]

# 或：已有启用 Cloudflare 代理的 DNS 记录，改用覆盖根路径的 Route
# routes = [{ pattern = "dav.example.com/*", zone_name = "example.com" }]
```

替换示例域名，确认不会接管其他站点的流量，再执行 `npm run deploy`。等 DNS 和证书生效后，只通过 HTTPS 使用 Basic 认证。先确认匿名 `GET /` 返回 `401`，再用 `curl -i -u alice -X PROPFIND -H 'Depth: 0' https://dav.example.com/` 验证返回 `207`（换成实际账号和域名，按提示输入密码）。`OPTIONS` 允许匿名访问，不能用来验证认证。已有部署请先核对实际域名、路由和绑定，不要照搬新装配置。

## 写守卫与 WebDAV 锁

`MutationGuardDurableObject` 是单实例的写入协调器，负责 shared/exclusive 层级守卫；已有部署升级时需要保留该 migration tag。未配置该绑定时，Worker 对写方法返回 503（fail-closed）；单元测试直接调用 handler 时使用 R2 CAS 回退。

写守卫的内部租期为 120 秒，与客户端 WebDAV 锁的 `Timeout` 无关。Worker 每 30 秒尝试续租，续租最多尝试 3 次；申请、续租和释放每次最多等待 5 秒。租期从发出已确认的申请或续租请求时起算。实际守卫冲突返回 `423`；申请时协调器不可用、容量不足、响应无效或超时返回 `503`。申请超时不代表协调器未授予租约，短时间内重试仍可能遇到 `423`。

失租后不再发起新的 R2 写入或删除，后续写入尝试返回 `503`，已发出的操作无法撤回。对缺失文件发起 `LOCK` 时，若创建占位文件后、写锁信息前失租，可能留下无锁空文件。先用 `HEAD` 和 `PROPFIND`（`Depth: 0`，请求 `DAV:lockdiscovery`）核对文件和锁，再决定是否重新申请锁。不要把 `503` 当作已回滚，也不要仅凭零字节就删除文件。

通过子路径刷新或解除祖先锁时，Worker 按实际锁根协调写入，取得守卫后重新验证令牌。刷新会更新指定锁的期限，并校正历史记录中缺失或错误的锁根路径，不改变锁的范围、深度或所有者。即使 URL 没有尾斜杠，`LOCK` 也会先检查隐式目录，再决定是否创建空文件。

目录的 `Depth: 0` 锁保护其直接成员的新增、移除和替换，包括 `LOCK` 创建空文件、`MOVE` 移入或移出、`COPY` 写入目标。它不阻止 `PUT` 更新已有子文件的正文，也不锁住孙级路径。共享锁重叠时，更新同一资源只需一把有效的共享锁；涉及成员变更时，还要满足父集合的锁。刷新或解除只影响指定令牌。

即使文件遮住了同名目录，访问后代时仍按目录检查祖先锁。通过子路径刷新或解除继承锁时，修改的是目录锁，不是同名文件。删除或移走单个文件不会递归检查同名目录里的独立子项锁；真正递归删除、移动或覆盖集合时仍检查后代。对另有共享锁的后代，可在该后代的 URI 上明确提交其继承的有效共享锁。

`PROPFIND` 请求 `DAV:lockdiscovery` 或 `allprop` 时会列出当前资源上的锁和从祖先继承的无限深度锁，保留实际锁根，按剩余有效秒数返回 `Timeout`。申请 `Infinite` 仍受 7 天（604,800 秒）上限约束。`LOCK` 的 `owner` 支持文本或单个 `DAV:href`；其他历史标记不作为任意 XML 输出。

为兼容现有行为，本项目的 `MOVE` 会随资源迁移自身和后代的有效锁并更新锁根，**与 [RFC 4918 §7.6](https://www.rfc-editor.org/rfc/rfc4918.html#section-7.6) 不迁移源锁的规则不同**。从源祖先继承的锁不迁移，`COPY` 也不复制锁。若迁入锁与目标祖先的 `Depth: infinity` 锁重叠，只有双方均为共享锁才兼容；否则即使提交两端令牌，也会在写入前返回 `423`。父目录的 `Depth: 0` 锁仍需授权成员变更，但不与迁入锁重叠。

## 目录与迁移

目录死属性和锁状态保存在 `.__sidecar__/<path>.json` 这样的内部 sidecar 中，不再依赖 R2 里的同名目录标记对象。文件和同名目录仍共用一个元数据键，`PROPPATCH`、`LOCK` 或 `UNLOCK` 如果需要改写另一种资源的记录，会返回 `409`。请先分开两个资源的路径，不要直接删除目录元数据。

文件请使用无尾斜杠的 URI，目录请使用带尾斜杠的 URI。若文件 `/x` 遮住同名目录，删除或移走文件前会写入内部标记 `<SIDECAR_PREFIX>/x/.file-removed`。目录重新可见后，重复对 `/x` 执行 `DELETE` 或 `MOVE` 不会递归处理该目录，默认返回 `409`。要操作目录，先确认其内容，再显式使用 `/x/`；删除或移走目录时一起清理标记。普通目录无需该标记。此保护不提供针对路径被重新创建的通用幂等保证。

迁移和回填前，先核对 Wrangler 环境、桶名、绑定和当前 `[vars].SIDECAR_PREFIX`。未设置时使用 `.__sidecar__`；`/.meta/` 与 `.meta` 等价。脚本对显式空值、非点号开头、含空路径段或 `.`、`..` 路径段的前缀报错，不会自动改写到默认位置。不要用变更此配置的方式迁移命名空间。

两个脚本都可用 `--env <name>` 和 `--binding <name>` 选择目标。选中的绑定必须有明确的 `bucket_name`；若 `preview_bucket_name` 与它不同，预演和正式执行都会在连接存储前退出。请用 `--config <path>` 指定只指向预期桶的维护配置，并核对停写范围。`--allow-local` 不绕过这项检查。

`--prefix /docs/` 只处理 `docs` 本身和后代，不含 `docs2`；**`--prefix /` 和不传 `--prefix` 都是全范围**。预演和正式执行应使用相同的配置、环境、绑定和范围。操作远程桶需要在所选环境的 R2 绑定中开启远程访问：

```toml
[[r2_buckets]]
binding = "bucket"
bucket_name = "webdav"
remote = true
```

### 迁移旧目录标记

1. 备份标记和 sidecar。先运行 `node scripts/migrate-directory-sidecars.mjs --dry-run`，核对计划和冲突。预演只读，不预留对象。
2. 暂停所选范围内 **所有** 写入，包括 WebDAV、直接访问 R2/S3 的客户端、其他脚本与自动重试，等在途写入结束。保持停写，重新预演并确认无冲突后，再运行 `node scripts/migrate-directory-sidecars.mjs --confirm-writes-paused`。
3. 仅迁移零字节、路径无歧义的旧标记。有首尾斜杠、空路径段、`.`、`..`、反斜杠或 NUL 的键不可转换。无法保留的 HTTP 元数据（如 `Content-Language`、`Content-Type`）、未知自定义字段、损坏或混用的锁记录、不可读取的 XML 属性或缺失的标记时间会报冲突，保留原件。旧锁的 `owner: null` 按未指定所有者处理，不会丢弃这把锁。
4. 目标不存在时才创建，并重新读取验证。新建或已有目标都要核对正文、内联值（如有）、有效锁、属性和目录时间。正文中的 `uploaded` 必须带 `Z` 或明确的时区偏移，未指定时取目标对象时间，必须与旧标记时间精确到毫秒一致。如果旧标记只剩目录类型，已核实的 sidecar 中的属性和锁仍然有效。清理前复核两端的 R2 `version`。**确认参数不会加锁**，R2 的 `delete` 不支持条件删除，最后一次复核与删除之间仍可能发生并发写入。无法保证停写时只做预演。
5. 冲突会保留现场、继续检查其他键并以非零状态退出，已完成的操作不会回滚。检查旧标记和目标的正文、内联值、时间、属性及锁，不要直接删除其中一端。若只是创建成功后清理中断，核实两端一致后可在停写期间重跑。最后再次预演，确认无残留标记、无冲突，并验证目录可读后再恢复写入。

**迁移前后如何核验：** 比较父目录的 `Depth: 1` 清单、目录自身的 `DAV:resourcetype`、创建和修改时间、死属性及有效锁。旧零字节标记的 ETag 只标识标记正文，不是集合内容的版本。移除标记后，显式请求目录的 `DAV:getetag` 可能从 `200` 变成该属性的 `404`（`PROPFIND` 整体仍为 `207`），不表示目录消失。依赖目录 ETag 的同步客户端应先在副本上验证并刷新清单；无法适配时不要迁移。

### 回填旧 sidecar 的内联元数据

内联只用于加速读取。Worker、迁移与回填要求正文不超过 4096 个 UTF-8 字节，并对合并后的全部自定义元数据键和值按 UTF-8 和本地模拟器两种口径分别估算，每种都不超过 8192 字节。这是预检查，不保证远程 R2 一定接受。超预算时 Worker 和迁移只写正文；如果内联写入被 R2 明确拒绝为元数据超限（`10012`），保留原写入条件、不带内联值重试一次。列举时若需要读取未内联的 sidecar，Worker 每批最多读取 4 个正文。

回填前也建议停写：脚本按 ETag 条件写入，但同内容的元数据变更可能不改变 ETag。

```bash
node scripts/backfill-inline-sidecar-metadata.mjs --dry-run
node scripts/backfill-inline-sidecar-metadata.mjs
```

缺少 `uploaded` 的目录会把重写前的对象时间写入正文和内联值；已有有效时间不变。回填对超预算或收到 `10012` 的对象计入 `Skipped (oversized)`，保持原样并继续下一项；无法确定时间或 ETag 冲突时跳过并报冲突，其他存储错误仍会中断。可再次预演验证：已内联对象只需在列表中检查，不会重复写入。

## MOVE 失败后的处理

R2 不提供跨对象事务。目录 COPY/MOVE 会先写入目标，再清理多余的旧目标键；失败时只尝试回滚新建的键，已被覆盖的旧版本不会自动恢复。旧目录标记的转换与迁移脚本使用相同的安全检查。对含尾斜杠的原始对象键（例如 `docs/foo/`）、非空或元数据不可安全转换的旧目录标记，递归传输会在写入前返回 `409`。

两类 MOVE 会写入 `<SIDECAR_PREFIX>/<源路径>/.move-pending`：目录删源超过 1,000 个键时，在第一批删除前写入；文件替换目录且需处理旧键（包括纯净空目录的元数据）时，在替换目标前写入。后者即使目标写入没有得到确认，也会保留记录。残留记录表示操作结果未确认，不代表目标缺失。这不是自动续传，也不会阻止其他客户端直接修改 R2。

源仍可解析且锁和其他前置条件通过时，默认 MOVE 重试返回 `409`，目标存在且 `Overwrite: F` 时返回 `412`。带锁目录可能已将锁写到目标，源锁也尚未清理。此时只重发原请求的源令牌不能授权目标，即使指定 `Overwrite: F` 也可能先返回 `423`。不要据此推断目标未写入，也不要自动解锁后重试。

1. 暂停源、目标路径上的写入和自动重试，保留两端数据及记录。不要先删除记录再重试。
2. 从记录读取 `destination` 和 `count`（计划删除的源键数）或 `replacedKeys`（旧目标根对象之外的旧键数，含元数据）。用操作前清单或备份逐项核对两端内容、属性、锁和残留键。仅凭数量不能证明数据完整。
3. 对跨类型覆盖，先确认目标文件是否已写成、旧目录有哪些已核实的残留。不要按前缀直接删除同名目录。只有目标完整且旧项已处理完毕，才能清理已核实的源残留，最后移除记录。证据不足时保留现场并从备份核对或恢复，不要用残缺的源覆盖目标。

## 开发

按[快速开始](#快速开始)安装依赖。保留默认的本地 R2 模拟配置，不要启用维护用的 `remote = true`。在未纳入 Git 的 `.dev.vars` 中设置仅用于本地的账号，例如：

```text
AUTH_USERS="alice:secret-1
bob:secret-2"
```

运行 `npm run dev -- --local`，默认仅监听 `127.0.0.1`，未设置 `XDG_CONFIG_HOME` 时使用项目内目录。端口被占用时可追加 `--port 8790`，测试地址也要相应修改。容器内需要对外监听时，可用 `WRANGLER_DEV_IP=0.0.0.0 npm run dev -- --local`，建议将宿主端口限制为 `-p 127.0.0.1:8787:8787`。

## 测试

本地快速回归使用 `npm run test:unit`，WebDAV 集成验证建议使用 [litmus](https://github.com/notroj/litmus)：

```bash
litmus -k http://127.0.0.1:8787/ <user> <pass>
```

GitHub Actions 会先运行 `npm run test:unit`（含迁移和回填回归）、`npm run check` 和依赖审计，再运行 `basic`、`copymove`、`props`、`locks` 四组 litmus 测试；`http` 套件仍因本地 Workers 的 `Expect: 100-continue` 限制被排除。

## 许可证

[Apache-2.0](LICENSE)。本项目基于 [abersheeran/r2-webdav](https://github.com/abersheeran/r2-webdav) 修改，原始版权与许可证声明保留在 `LICENSE` 中。

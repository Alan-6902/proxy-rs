# 原生 Serena 2.0.0 → 2.1.0 迁移与回退说明

本文记录 `proxy-rs` 与原生 CLI（`serena-native`）对 Serena `2.0.0` / `2.1.0` 双版本并存过渡、受控迁移与可恢复回退的实现边界，以及后续真实部署与演练阶段必须按序核验的独立事项。

> **当前状态**：本分支（`feat/serena-2-1-migration`）仅在隔离 worktree 完成源码改造与隔离自动化测试，**尚未部署到 `/Applications/Proxy RS.app`，也未切换本机运行中的 `2.0.0` 服务**。

## 1. 架构不变量与安全边界

1. **整份同版，禁止混版**：`~/.local/share/serena-native/registry.json` 只接受整份同为 `2.0.0` 或整份同为 `2.1.0` 的服务清单；未知版本、混版、重复根/端口、非法路径、越权权限（非 `0600` 或符号链接）一律拒绝。
2. **权威 JSON 与 SQLite 镜像一致**：`registry.json` 是唯一权威准入源；`services.sqlite3` 仅作为同步镜像，每次读取都会校验摘要与逐行内容，单改数据库无法伪造或切换版本。
3. **版本派生与正常注册边界**：可执行文件（`runtime/<ver>/bin/serena`）、CA 证书（`runtime/<ver>/lib/python3.13/site-packages/certifi/cacert.pem`）、launchd plist、进程命令行校验与页面版本展示均严格按登记版本派生。非空登记执行 `register` 永远沿用当前登记版本；`refresh` 只重写同版本陈旧配置，绝不用于跨版本迁移。
4. **独有 `0700` 迁移目录与共享非重入锁**：
   - 运行时版本迁移记录、私有备份与释放锁归档统一落在独有目录 `~/.local/share/serena-native/runtime-migrations/`（`0700`、非软链、当前用户所有），与历史 `migrations/`（可能为 `0755`）完全隔离，**不修改历史 `migrations/` 权限**，也不放宽敏感备份权限。
   - 注册发布（`publish`）、维护（`refresh`/`unregister`）、公共启停（`control`）与版本迁移（`apply`/`rollback`）共用非重入 `registration.lock`（含锁主元数据 `owner.json`），杜绝启停与迁移并发竞态；任何早退错误都会可靠释放自己的锁，不覆盖原始异常。
   - 持久挂起标记 `migration-pending.json`（`0600`）存在或损坏时，正常管理、快照、自动清理已删项目、登录恢复（`resume`）及 `register`/`refresh`/`unregister`/`dedupe` 一律阻断，绝不读取半迁移状态。
5. **解释器信任边界与旧版可回退预检**：
   - 升级预检同时验证新候选 `2.1.0` 与保留旧版 `2.0.0`（均绑入 `planHash`），防止「升级通过但旧版无法回退」。
   - 预检对两版运行时只读核对已安装发行版，不执行 `serena` 控制台脚本：用受验证的 venv 解释器以 `python -I -S -B` 只调用标准库，在显式 `site-packages` 中定位唯一的 `serena-agent`，核对精确版本、`console_scripts` 中 `serena = serena.cli:top_level` 恰好一个，并逐个比对 RECORD 中带 sha256 的文件（全部位于该运行时目录内、哈希一致，且包含 `bin/serena`）。不导入 Serena、不执行 `.pth`、不写字节码、不触碰 `SERENA_HOME`；探针超时、非零退出、输出不合法或任何一项不符都拒绝。
   - 解释器校验一律拒绝 world-writable（`0o002`）；常规路径严格禁止组写/他写（`0o022`）；仅对 macOS 官方 `/Library/Frameworks/Python.framework/Versions/3.13/...` 精确路径且解释器本体为 `root:(wheel|admin)` 拥有时，允许安装包标准 `0775` 布局，不放开任意组可写解释器，也不免验新候选。
   - 该路径的祖先目录（`Python.framework` 至解释器所在 `bin`）必须逐级为实际目录、非软链、不可被 other 写、组为 `wheel`/`admin`，属主为 `root` 或当前有效 UID。python.org 安装器的实际布局是 `Python.framework`（当前用户:wheel `0755`）、`Versions`（当前用户:wheel `0775`）、`Versions/3.13` 与其 `bin`（root:wheel `0775`）；属于其他用户、other 可写或组不在信任范围的祖先一律拒绝。
6. **方向单一且防覆盖的可恢复回退**：
   - 方向约定：`migrate-apply` 仅支持 `2.0.0 → 2.1.0`；`migrate-rollback` **无论升级失败挂起、回退中途失败挂起还是已完成切换后的主动回退，方向均唯一收敛回 `2.0.0`**，绝不因回退中途失败而反向推回 `2.1.0`。
   - 强制先执行 `migrate-rollback-preview` 核对方向、模式与影响范围，再以 `--to 2.0.0 --plan-hash <SHA256> --confirm` 执行。
   - 回退不依赖即将离开的 `2.1.0` 磁盘证书或二进制是否完好，但仍严格校验每个保留服务的 `service.plist` 哈希、安全配置（`tools`、`127.0.0.1`、无 `activate_project`）与 launchd/进程归属。
   - 保留既有根、端口、`project.yml`、`serena_config.yml`、语言服务器与 `desired-state.json`，切换与回退默认仅恢复原已启项，原停用项不启动。
   - 若切到 `2.1.0` 后有已消失项目目录经正常自动清理移出登记，主动回退允许对**严格证明为本次迁移记录的子集**（缺失项必须同时满足项目根目录 `ENOENT`、服务目录 `ENOENT` 且无 launchd job/进程）执行回退，绝不重建已删项目，也绝不覆盖新增、重配、手动注销仍在目录或修改 plist 的第三方变更。

## 2. 专门迁移、回退与失效锁回收命令

以下命令由 `proxy-rs/scripts/serena-native.ts` 提供（打包后同步至 `~/.local/share/serena-native/tools/serena-native.cjs`）：

```bash
# 1. 只读升级预检（2.0.0 -> 2.1.0，零写盘副作用，同时核验 2.1.0 与 2.0.0 可回退性并输出 planHash；不执行 serena 控制台脚本）
serena-native migrate-preview --to 2.1.0

# 2. 受确认切换（必须带 --confirm 和预检得到的 --plan-hash；加 --no-start 可只发布不启动）
serena-native migrate-apply --to 2.1.0 --plan-hash <PLAN_HASH> --confirm

# 3. 只读回退预检（收敛目标始终为 2.0.0；挂起恢复可省略 --migration，已完成主动回退需传 --migration）
serena-native migrate-rollback-preview [--migration <MIGRATION_ID>] --to 2.0.0

# 4. 受确认回退（必须显式指定 --to 2.0.0、预检得到的 --plan-hash 与 --confirm）
serena-native migrate-rollback [--migration <MIGRATION_ID>] --to 2.0.0 --plan-hash <ROLLBACK_PLAN_HASH> --confirm

# 5. 只读锁诊断（不跑迁移预检，不读写登记、运行时、迁移记录或启动状态；未安装 2.1.0 时同样可用）
serena-native lock-status

# 6. 已证实失效锁的显式归档回收（仅当 lock-status 输出 status === "stale" 时可用；不自动抢锁、不删除不明锁）
serena-native migrate-unlock-stale --lock-hash <LOCK_HASH> --confirm
```

### 锁诊断与失效锁回收

`registration.lock` 由注册发布、维护、公共启停与版本迁移共用。持锁进程意外退出（强制退出、崩溃、断电）会留下锁，之后登录恢复、页面启停、注销与迁移都会安全失败为 `busy`。诊断入口是 `lock-status`，不要用 `migrate-preview` / `migrate-rollback-preview` 充当锁诊断：它们还会核验运行时与迁移记录，在旧环境（只有 `2.0.0`、无迁移记录）下会先因这些前置条件失败。

`lock-status` 只读取锁目录与 `owner.json`、本机进程表和同机身份，输出：

| `status`     | 含义                                                                                     | 能否回收                                                                                |
| ------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `absent`     | 无锁                                                                                     | 无需处理                                                                                |
| `active`     | 锁主进程（PID 与启动时间）仍存活，且与本机同机身份一致                                   | **停手**：等待其结束，绝不回收或杀进程                                                  |
| `stale`      | `owner.json` 完整、同机身份一致，且实时进程表证明原 PID 已退出或被启动时间不同的进程复用 | 可以：用输出的 `lockHash` 执行 `migrate-unlock-stale --lock-hash <LOCK_HASH> --confirm` |
| `unverified` | 无法证明归属（见下）                                                                     | **停手**：不回收，需人工核查现场                                                        |

允许归档的条件全部满足才成立：锁目录与 `owner.json` 为当前用户私有、非软链；`owner.json` 为当前格式（`schemaVersion: 2`）且含非空进程启动时间；锁主写入的同机身份与本机一致；进程表可读且证明锁主已不存在。回收时会重新核验以上条件、比对 `lockHash` 与锁目录 inode，再原子移入 `runtime-migrations/reclaimed-lock-*`，不删除。只有 `stale` 输出才带 `lockHash`。

同机身份是本机硬件 UUID（`IOPlatformUUID`，经 `/usr/sbin/ioreg` 本地读取）的带域 SHA-256 摘要，只写入私有的 `owner.json`，原值不落盘，`lock-status` 与迁移预检的输出也不包含该摘要。主机名（`host`）只作诊断：主机名随网络变化不会让锁失效，也不会阻止判定。

出现以下 `unverified.reason` 时必须停手，不得手工删锁或绕过：`missingLockOwnerMetadata`（空锁目录）、`ownerMetadataMalformed`（格式不符，含旧版 `schemaVersion: 1` 只有主机名的锁）、`missingProcessStartFingerprint`、`missingMachineIdentity`（写锁时读不到同机身份）、`machineIdentityUnavailable`（当前读不到同机身份）、`lockMachineMismatch`（锁来自另一台机器，例如共享或同步的 home）、`processTableUnavailable`，以及权限、软链或不安全目录类原因。这些情况需由用户核实锁主进程确已不存在、确属本机后再人工处理。

MCP 语义验证器支持受控版本断言（不传 `--expected-version` 时默认兼容 `2.0.0`）：

```bash
python3 proxy-rs/scripts/verify-serena-native.py \
  --url http://127.0.0.1:<PORT>/mcp \
  --root <CANONICAL_PROJECT_ROOT> \
  --expected-version 2.1.0
```

> 说明：`proxy-rs/scripts/migrate-serena-native.py` 属于从历史 `serena-guard` 迁到原生 `2.0.0` 的一次性旧脚本，不用于 `2.0.0 → 2.1.0` 版本迁移。

## 3. 后续真实部署与切换阶段清单（当前未执行）

真实切换前必须严格按序完成以下四阶段，切勿颠倒顺序：

### 阶段 A：依赖锁与旧 App / 旧运行时备份
1. **依赖锁核对**：确认 `proxy-rs/package-lock.json` 未漂移，按锁文件安装构建依赖（`npm ci`）。
2. **退出并备份旧 App 与 CLI**：先正常退出当前运行中的 `/Applications/Proxy RS.app`，备份旧 `.app` 与 `~/.local/share/serena-native/tools/serena-native.cjs`。
3. **保留旧运行时与配置快照**：完整保留 `~/.local/share/serena-native/runtime/2.0.0`（含 Python 3.13 虚拟环境与 `certifi/cacert.pem`），切勿删除或覆盖；只读备份 `registry.json`、`exemptions.json` 及关键项目的 `services/<id>/home`（供共用 `SERENA_HOME` 回退对照）。

### 阶段 B：部署过渡版 App / CLI 并安装隔离的 `2.1.0` 运行时
1. 构建并安装过渡版 `/Applications/Proxy RS.app`，启动后确认其已将过渡版 `serena-native.cjs` 同步至 `~/.local/share/serena-native/tools/serena-native.cjs`，且对现有 `2.0.0` 服务的只读 `inspect`、页面展示、常规启停全部无回归。
2. 在独立目录 `~/.local/share/serena-native/runtime/2.1.0` 安装固定 Python 3.13 与锁定版本的 `serena-agent==2.1.0`（确保 `bin/serena` 与 `cacert.pem` 仅属主可写，保留 `runtime/2.0.0` 原样不动）。
3. **八项受管启动参数在隔离准备环节核验**：正式预检（`migrate-preview` / `migrate-rollback-preview`）不再执行 `bin/serena start-mcp-server --help`，因为它会导入 Serena，冷启动写入约 709 个 `.pyc`（约 10.8 MiB）并在 `SERENA_HOME` 下创建 `memories/global`（`SerenaPaths.__init__` 无条件 `mkdir`）。`--transport`、`--host`、`--port`、`--context`、`--agent-interface`、`--project`、`--enable-web-dashboard`、`--log-level` 八项参数只在锁定发布包的隔离准备副本中执行一次 `--help` 核验（隔离 `HOME`/`SERENA_HOME`/XDG/`TMPDIR`，用后丢弃该副本），不得对正式安装的 `runtime/2.x.x` 或真实用户目录执行。

### 阶段 C：受控切换与宿主重连
1. 先执行 `serena-native lock-status` 确认 `status === "absent"`，再执行 `serena-native migrate-preview --to 2.1.0`，人工核对：`runtime` 与 `preservedOldRuntime` 均验证通过、`lock.status === "absent"`、各项目端口/实际态/期望态准确，记录 `planHash`。
2. 在维护窗口内执行 `serena-native migrate-apply --to 2.1.0 --plan-hash <PLAN_HASH> --confirm`，保存输出的 `migrationId`。
3. **宿主重连**：各项目固定端口与 URL（`http://127.0.0.1:<PORT>/mcp`）不变，但服务进程重启会断开既有 HTTP 会话，需在 Claude Code、Cursor、Codex、Antigravity、Kiro、Pi 中逐一重连 MCP 客户端。

### 阶段 D：独立语义验收与回退演练
1. 对每个已启动项目运行 `verify-serena-native.py --expected-version 2.1.0`，核验 `serverInfo.version == "2.1.0"`、仅 `127.0.0.1` 监听、`tools` 接口、无 `activate_project`/`serena_repl`、精确 canonical 根、双客户端隔离及各类已声明语言（TypeScript / Python / Rust / Java / Vue 等）的真实语义查询与引用结果。
2. 抽查确认原停用项保持停止、`desired-state.json` 未被改写。
3. 如需整体回退至旧版 App：**必须先使用过渡版执行 `migrate-rollback-preview` + `migrate-rollback --to 2.0.0 --plan-hash ... --confirm` 将服务登记完整退回 `2.0.0` 并验收，再退出过渡版 App、恢复备份的旧版 `/Applications/Proxy RS.app`**。

## 4. 隔离 fixture 无法覆盖的真实演练风险项

以下四项无法在无真实运行时/无真实 macOS launchd 会话的隔离单测中验证，必须在后续真实演练阶段单独确认：

1. **只读预检的真实运行时副作用（隔离冷环境已核验，真实安装仍需复核）**：预检已不再执行 `bin/serena start-mcp-server --help`。在隔离冷 venv（CPython 3.13.0、两版均按哈希锁离线安装、无任何 `.pyc`）与空的隔离 `HOME`/`SERENA_HOME` 中，用真实 `2.0.0`、`2.1.0` 包执行生产探测路径（`verifyCandidateRuntime` 与完整 `migrate-preview`），三个 venv 与隔离 Serena home 前后文件树零增删改、`.pyc` 新增 0；同一快照下旧 `--help` 新增 709 个 `.pyc` 与 `memories/global`，证明测量有效。仍需在真实 `runtime/2.1.0` 安装后复核一次预检无落盘、无联网。
2. **跨版本共用 `SERENA_HOME`（`services/<id>/home`）的回退兼容性**：迁移与回退复用同一项目外置 `SERENA_HOME`（含 `language_servers/static/` 下载物与 JDTLS/tsserver/pyright 等工作区索引）。需在真实演练中核实 `2.1.0` 启动读写语言服务器缓存后，回退至 `2.0.0` 时旧版语言服务器仍能正常加载且无缓存格式冲突。
3. **旧 App 启动自动覆写 CLI 的运维约束**：打包版 `Proxy RS.app` 每次启动都会执行 `installNativeCli`（`ipc-handlers.ts:40-46`），用包内 `serena-native.cjs` 覆盖 `~/.local/share/serena-native/tools/serena-native.cjs`。演练与部署期间不得让旧版 App 在安装过渡版 CLI 后再次启动（否则会静默覆写回旧 CLI），也不得在登记仍为 `2.1.0` 时换回旧 App（旧 App 会报 `nativeRegistryInvalid`）。
4. **登录恢复代理 `com.proxy-rs.serena.resume` 的真实 macOS `RunAtLoad` 链路**：`installResumeAgent` 仅在 `app.isInApplicationsFolder()` 为真时刷新 `~/Library/LaunchAgents/com.proxy-rs.serena.resume.plist`，并通过 App 可执行文件设置 `ELECTRON_RUN_AS_NODE=1` 拉起 `serena-native.cjs resume`。需在真实安装到 `/Applications/Proxy RS.app` 后实测该 plist 路径、权限及开机/重载恢复行为。

## 5. 超出本仓的关联消费者（仅记录证据，不越仓修改）

- **已安装的 `/Applications/Proxy RS.app`、`~/.local/share/serena-native/tools/serena-native.cjs` 与 `~/Library/LaunchAgents/com.proxy-rs.serena.resume.plist`**：部署前仍为旧版，必须先于切换更新。
- **Antigravity `SessionStart` hook**：读取 `~/.local/share/serena-native/registry.json` 同步 `<项目>/.agents/mcp_config.json` 与 `git info/exclude`；切换后需确认其对 `version: "2.1.0"` 无硬编码拒绝。
- **活动 AI 规则源（`~/cache/sparrow-doc/@AI/rules/`）**：如 `serena-admission.md`、`refs/serena-project-whitelist.md` 中的版本说明需在规则源仓库另行审阅同步。
- **各宿主项目级配置文件**：`.mcp.json`、`.cursor/mcp.json`、`.codex/config.toml`、`.kiro/settings/mcp.json`、`.pi/mcp.json`、`.agents/mcp_config.json` URL 保持不变，但重连后需逐宿主验证实际会话已落到 `2.1.0`。

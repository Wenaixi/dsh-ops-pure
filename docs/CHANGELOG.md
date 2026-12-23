# Changelog

本项目所有值得记录的变更都记录在这个文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

`### Verified` 是本项目的自定义类别，只记录发行前的验收证据，不属于 Keep a Changelog 的标准变更类别（Added / Changed / Deprecated / Removed / Fixed / Security）。

版本号从 `0.1.0` 重新起算。纯净版是本插件的独立发行线：双包名
`@wenaixi/dsh-ops-pure` 与 `dsh-ops-pure` 同源同内容，只差 npm 包名本身；
与上游 `dsh-ops` 共用工具语义，但对外不带 `ops_` 前缀。对应的上游基线
（`0.5.8` 白名单发行线）不在本文件记账范围内，移植过程见 git 历史。

## [Unreleased]

## [0.2.1] - 2026-12-23

### Changed

- **OPS 搜索工具的公共名唯一化**：`glob`/`grep` 的公共名改为 `glob_files`/`grep_files`（原始 API 名与参数名不变，仍无 `ops_` 前缀）。裸名化后它们与宿主官方工具完全同名，而宿主对同名条件注册保留“已登记未准入”的第三态：PTC 行未激活时仍会遮住 Native 子作用域继承的官方 provider，官方工具也无法在不误遮自家同名工具的前提下被隐藏。唯一公共名恢复了普通替换的全部语义：官方 `glob`/`grep` 可被正确隐藏与恢复，子作用域继承不再受父级 PTC 行影响。`publicToolName` 的映射是唯一事实来源，测试与文档均经它派生。
- **Cordis peer 统一为 `^4.2.0`**：此前的枚举 `4.2.0-alpha.1 || 4.2.0-alpha.2 || 4.2.0-alpha.4 || ~4.2.0`
  只为本仓特有，其余仓都是 `^4.2.0`；枚举里的 alpha 在 `^4.2.0` 下本就不成立，且 cordis 每发一版都要手工维护。
  `^4.2.0` 覆盖整个稳定 4.x 线、排除预发行，`engines.dsh` 的 `>=0.3.0-0` 下界仍负责排除携带 Cordis 4.1 的宿主。
- **`react` 补为可选 peer 依赖 `^19.3.1`**：客户端产物 `lib/client.js` 直接 require `react` 与
  `react/jsx-runtime`，声明层与其余客户端插件仓对齐；`peerDependenciesMeta` 标为 optional
  （由宿主提供），`devDependencies` 不变。
- **Node 类型声明跟进运行时下界**：`@types/node` 从 `22.20.5` 升到 `^24`，主版本与 `engines.node`
  下界（24.22.3）一致；两份贡献指南同步改述为 Node 24/26 API，`test/node-floor.test.mjs`
  断言类型包主版本等于下界主版本。

### Fixed

- **bare 变体包可正常发布**：`pack-variant.mjs` 生成的 `dsh-ops-pure` 清单沿用了源包的
  `"private": true`，npm 因而以 `EPRIVATE` 拒绝发布；变体清单现在显式移除该字段。
  `0.2.0` 的 scoped 包 `@wenaixi/dsh-ops-pure` 曾单独发布成功，本次 `0.2.1` 一并补齐
  bare 包与 GitHub Release，`0.2.0` 不再作为完整版本。
- **cache reclaim 的隔离代清理与回收字节统计**：通用循环不再直接改名删除 `ipc-quarantine`，
  隔离代只由 `reclaimBashGenerations` 在 IPC 生命周期锁与租约复核下清理（删除失败也不再留下
  IPC 清单认不出的 `.reclaim-*` 名字）；reused/restored 的 Niubash 兄弟目录只是移动，不再计入
  `deletedBytes`，改为单独计数。结果缓存启动清扫的「欠一次」标志也不再被嵌套的
  sweep-disabled 恢复无条件抹掉。
- **文档与目录描述对齐真实能力**：侧栏示例改用真实行 id（`@wenaixi/dsh-ops-pure`，bare 变体
  `dsh-ops-pure`）；使用指南删掉不存在的 `session.header.cwd` 回退说法；手动验收清单按 0.1.0
  单行架构重写，0.4.0 版归档到 `docs/history/`；预设文档不再否定 `ops-ptc` 的
  `disclosurePolicy`；bench 手册只列当前 `--switch` 七项；批量教学不再教 `console.log`；
  工具目录的 inspect/diff 描述收窄到真实参数；CHANGELOG 不再声称删除 Cordis 4.1 根回退；
  `apply-ruleset` 与 CI 管理员文档改为面向 `Wenaixi/dsh-ops-pure`，并要求显式 `GH_REPO`。
- **panel 查看器拒绝看不懂的文档，畸形字段不再中途静默中断**：`accept()` 与 CLI 服务端一样校验
  `format`/`schemaVersion`，不匹配时显示可见警告并保留选择器；`render()` 兜底捕获渲染错误；
  `stamp()` 只接受 Date 能表示的毫秒范围；`verify.notes` 与 `toolCalls` 先做数组守卫。
  错误行颜色改为 `light-dark(#c62828, #ff8a80)`，暗色主题下也满足 WCAG AA 对比度。
- **panel 保留宿主上报的 `usage.totalTokens`**：折叠时与四个核心桶、`reasoningTokens` 一起累加，
  文档与查看器的 usage 表都能看到；删除从未使用的 `OPTIONAL_BUCKETS` 死常量。
  `grandTotal` 仍只是四个核心桶之和，两者是独立事实。
- **配置页的 ARIA id 对任意预设 id 都合法**：`group.id` 与字段路径先规范化为
  `[A-Za-z0-9_-]` 片段，含空白字符的预设 id 不再让 `aria-labelledby`/`aria-describedby` 指向不存在的片段。
- **执行器卡片显示「重新扫描」的失败原因**：`row-settings.tsx` 把 `runtime.message` 传进卡片，
  重新扫描失败或 remote 断开时按钮下方出现错误文本，而不是保持无反应与陈旧候选列表。
- **状态卡的括号统一为 ASCII**：执行器来源、PowerShell 版本与伴生插件版本不再在英文界面里拼全角括号。

- **纯净版发布产物补齐 Unix worker 权限位与校验和**：bare 变体 tarball 在 `npm pack` 之后与主包一样
  修复并复核三个 Unix worker 的 0755 模式位（CI 暂存了全部运行时；本地缺运行时则跳过），发布工作流
  在打包后再次校验，并把变体摘要以 `sha256sum -c` 格式追加进 `SHA256SUMS`，Release 资产不再有包无校验和。
- **本仓文档与测试对齐当前事实**：panel 的缺失目录提示改用安装后的真实行名（`packageIdentity()`，
  bare 变体不再提示 scoped 行）；native TUI 的版本断言改读 `native/Cargo.toml` 的独立版本线而非 npm
  包版本；`docs/ci.md` 补齐 `.github/workflows` 下全部八条工作流，故障排查文档的 3.4 标题去掉已删除的
  旧 `node-floor` 作业。
- **pure 文档口径统一**：英文 README 删掉中文页没有的 Upstar 徽章、许可段改称
  `@wenaixi/dsh-ops-pure`；`docs/release-notes/README.md` 分别写清 `release.yml` 与
  `pure-publish.yml` 的 Release 正文来源；发布流程在 pure 小节写明 tag 推 `fork` 而不是上游
  `origin`；新增 `CLAUDE.md` 指向 `AGENTS.md` 并记录 pure 发行线事实。
- **PTC surface lock 的 delegation keep 名单改用真实工具名**：`LOCK_ALWAYS_VISIBLE` 此前写的是
  Loader 行 id `subagent-control`，而该行注册的工具是 `send_message`、`interrupt_agent`、
  `list_agents`、`wait_agent`（`subagent`/`subagent_fork` 来自 tool-subagent），紧凑预设里
  delegation 的控制工具因此被全部遮掉。测试夹具改用工具目录里的独立名单，不再拿常量自证。
- **`apply_patch` 纳入 PTC 面板锁的官方保留表**：rc.4 的 `tool-fs` 在 `applyPatch` 未配置时跟随
  `edit` 默认注册 `apply_patch`，而 `LOCK_OFFICIAL_TOOLS` 是 allowlist，未列出的工具会被遮掉；
  profile 在预设之外挂载官方文件工具时，模型会失去这个官方能力。测试显式列出 rc.4 默认文件工具
  逐个断言在表内，不再引用常量自证。
- **`loadUserMessage` 优先从运行中的宿主解析 `dsh-llm`**：此前裸 `import('@deepseek-ai/dsh-llm')`
  只能靠传递提升解析，pnpm 隔离布局下从插件自身位置解析不到，step-tail 注入会静默失效。现在复用
  宿主入口锚点（与 `dsh-scope` 同一套 `hostModuleUrl`）解析宿主副本，解析不到再退回裸导入，失败时
  抛出带排查提示的错误而不是裸 `ERR_MODULE_NOT_FOUND`；适配层导入的七个宿主包补进
  `devDependencies`，`adapter-boundary` 新增门禁：适配层导入的包必须在清单中声明。
- **预设身份回退不再读已弃用的 `sessionProjections.stateOf`**：改为读
  `session.readonlyView().getState('agentPreset')`（该弃用方法内部就是这一步加一条警告），
  条目存在、无错误且值为非空字符串时采用，否则落到会话头。
- **插件管理页的伴生版本改由 `inspect` 解析**：`listPlugins` 返回的行（`PluginInfo`）没有
  `version` 字段，详情页此前读它，版本永远显示「版本不可得」；现在列表只报告存在性，版本单独
  调用 `inspect`，安装器命名空间变化或卸载时中止并清零。
- **宿主元数据与清单测试改为读取真实来源**：cordis 开发钉版对齐 `4.2.1`，行 id/名称断言改用
  `package.json` 的包名，卡片标题不再与包名相比较（短名 `dsh-ops` 是有意的）。

- **卸载竞态下不再留下无法回收的全局注册行**：`registerNativeCapability`、`joinIntegration` 与
  `ownScopes` 在 `await loadScopes()` 之后先 `ctx.fiber.assertActive()`，上下文在等待期间进入
  UNLOADING 时直接拒绝，而不是先把行写进根级状态、再让 `ctx.effect` 抛错；effect 注册失败时还会
  撤销已入表的 provider / preset binding。PTC 行把 ownership 绑定到上下文生命周期，堵住
  「`ownScopes` 返回后、后续注册前还有 await」的窗口。此前这类卸载会让同名能力或预设永久无法
  再注册，`changed` 回调也会继续在已销毁的上下文上运行。

- **凭据围栏补齐常见密钥库**：除云厂商目录与密钥文件外，`~/.gnupg`、`~/.password-store`、
  `~/.config/gh`、`~/.cargo/credentials(.toml)`、`~/.vault-token`、`~/.pgpass`、
  `~/.local/share/keyrings`、`~/.config/op` 同样一律拒绝读写，`*credentials.toml` 按文件名也拒绝；
  `glob`/`grep` 遍历按身份跳过这些目录。此前这些位置不在清单里，文件工具能读到它们。
- **下载失败提示不再回显代理凭据**：`provision-shells` 的下载失败行只打印代理的协议与主机
  （如 `http://proxy:8080`），用户名密码被掩码；解析不了的代理值按文本抹掉 userinfo 段。
  代理地址常带 `user:password@`，此前会原样写进终端与 CI 日志。
- **PTC 配置的 `allowedTools`/`alwaysLoaded` 显式 `null` 不再被当作缺省**：此前 `??` 会把 YAML 空值
  静默放开为全部工具，与「本意收紧」相反；现在只有键不存在才取默认值，显式 `null` 或其它非数组值
  抛出点名字段的 `ConfigError`，与 discovery 解析器同一口径。已有写 `null` 的配置会从静默放开
  变成显式报错，这是有意的收紧，删掉该键或写成数组即可恢复。
- **CLI 帮助与文档统一使用真实可执行名 `dsh-ops-pure`**：用法横幅从 `package.json` 的 `bin`
  读取而非硬编码；运行时错误提示、`disk`/`cache`/`result-cache` 子命令输出与磁盘报告改为引用
  `src/cli-name.ts` 的同一常量，不再教用户执行上游 `dsh-ops` 命令；使用指南、升级/卸载文档与
  README 里的命令示例同步（`npx` 用带 scope 的 `@wenaixi/dsh-ops-pure`），`--help` 也作为显式选项生效。
- **使用指南的宿主版本改为 `engines.dsh` 区间**：两处表格由旧的
  `0.3.0-alpha.1`/`0.3.0-rc.1`/`0.3.0-rc.2` 白名单改为 `>=0.3.0-0 <=0.3.99`，并清除
  0.5.x 候选叙述、0.5.9 版本号与 rc.1 开发目标，统一为 0.1.0 纯发行线（以 `package.json` 为准）。
- **随包文档对齐当前行为**：Windows Bash 载荷按内嵌 Niubash 1.5.0 描述，`@dsh-ops/bash-win32-x64`
  与 PortableGit 只保留在 legacy git-bash 构建段；工具名改为裸名（`bash`、`grep` 等），并清掉其余
  `ops_` 前缀旧名与「`ops_` 是保留前缀」的错误说法（host target 实际拒绝的是 OPS 自有公开名，
  `grep`/`glob` 这类官方同名替代除外）；集成文档的 import 说明符改为 `@wenaixi/dsh-ops-pure/...`，
  PROVENANCE 的相对链接与 macOS 的合并行配置示例一并修正；
  README 侧栏改用 `tui.enabled`；FastCtx 的 0.3.2 分界归到上游历史，纯发行线从 0.1.0 起即不含；
  docs-facts 门禁扩展覆盖这些事实。
- **自识别名统一读自身清单**：目录向导写设置、profile 的安装/卸载/状态查询、companion 链接检测
  都改用 `package.json` 的 name（即行 id），不再硬编码改名前的 `dsh-ops`。旧名安装仍作为
  companion 的回退兼容，但向导不会再写到不存在的行上。
- **`effectiveMode` 尊重已校验的 `publishBashTool`**：`bash` 的回退值取自已解析配置，
  不再被硬编码的 `true` 覆盖。
- **目录向导与读取侧共用路径规则**：允许 `.` 段与重复分隔符（读取侧本就接受），
  仍拒绝 `..`、绝对路径和逃出 DSH home 的路径。
- **mode / PTC / activity 校验统一抛 `ConfigError`**：与 `resolveConfig` 的错误身份和
  `dsh-ops config:` 前缀一致。
- **宿主集成文档对齐当前事实**：`docs/host-integration.md` 与 `docs/宿主集成.md` 的开发树版本
  改为 `package.json` 的锁定值（不再手写 rc 号），工具名改为裸名（`bash`、`discover_tools`、
  `inspect_local_file`），并删除 0.5.9 adapter 标签；docs-facts 门禁扩展覆盖这两份文档。
- **CHANGELOG 版本链接修正**：补 `[Unreleased]` 链接，`[0.1.0]` 不再指向 `HEAD`。
- **贡献指南的宿主基线改为跟随 `package.json`**：`docs/CONTRIBUTING.md` 与 `docs/贡献指南.md`
  不再写死 `0.2.2-rc.1` 宿主与 React 18.3.1，改为 0.3 线与 React 19.3.1（peer `^19.3.1`）；
  支持区间指向 `engines.dsh`、开发基线指向 `devDependencies`，docs-facts 门禁覆盖这两份文档。
- **文档与提示改用已安装包名**：使用指南、配置参考、组件参考、路线图与 Linux 构建文档不再把合并行
  称作 `dsh-ops`（那是卡片标题），统一为 `@wenaixi/dsh-ops-pure`（bare 变体 `dsh-ops-pure`）；
  路线图不再沿用上游 0.3.x/0.4.0 叙事；`load_sdk` 参数说明与 TUI 联动提示同步改为裸公开名与真实
  包名。docs-facts 与 settings-editor 门禁覆盖这些事实。
- **凭据围栏覆盖 WSL/UNC Linux home 与批量复制/移动目标（实现；Rust 待编译验收）**：WSL 委托与 Rust/TS 判定识别
  `\\wsl.localhost`/`\\wsl$` 下的 Linux home 凭据后缀（含 `.cargo/credentials.toml` 等）与
  `/home/<user>/<credential>`、`/root/<credential>`，不冻结合法 UNC 或项目路径；委托 Linux worker
  时追加可推导用户的凭据 `deny_roots` 并去重。TS 侧 files/jobs 共享 `credentialDestinationVerdict`
  在启动 worker 前拒绝敏感 `to`；Rust `ops-files`/`ops-batch` 同源实现逐节点目标授权与单测
  （当前环境无 cargo/worker，未编译未 stage，不计端到端通过）。
- **发布前字节预检与 pure 单一发布入口（本地桩/lint 已验；真实发布未执行）**：新增 `scripts/publish-release-guard.mjs` 严格解析
  `SHA256SUMS`，校验 dist 自洽、已有 Release 资产和已发布 npm 精确 tarball 字节；任一不一致在
 任何 `npm publish`/`npm upload`/`gh release create/upload` 前失败。`pure-publish.yml` 在两个
  npm 发布及 Release 步骤前执行共享预检，已有 Release 只补传校验后缺失项且禁止 `--clobber`；
  `release.yml` 发布步骤采用同一校验，并在 `Wenaixi/dsh-ops-pure` 仓库停用 publish job，避免
  pure tag 双入口并发。
- **spill 账本跨进程一致性与锁归属**：已删除条目以 tombstone 保持删除，后续 rewrite 不再把进程
  内存旧条目写回复活的路径；`record`/`rewrite` 等变更统一受 0600 写锁串行保护，锁记录
  `{pid, token, at}`，释放前校验 token 不误删 replacement 锁，活 pid 锁即使 mtime 过期也不按
  stale 回收，死 pid/过期畸形锁才在身份复核后回收。
- **向导相同目录仍需补齐配置与记忆，目录写盘零越界残留**：`executeRun` 将“目录字节未变”只用于
  跳过文件重写与回读，仍执行路由记忆与行配置并汇报配置失败，重试相同答案会再次补写；失败后不会
  以干净 `unchanged` 掩盖半完成。`writeCatalogAtomic` 先校验最深已存在祖先真实路径，再逐段创建
  并记录本次新建目录，失败时仅逆序删除本次新建的空目录，既有目录不受影响。
- **客户端过期响应守卫与文件选择器可访问名（DOM 已验；真实浏览器/读屏未验）**：runtime preview/dismiss 使用代次隔离防止旧计划
  覆盖新计划或复活已关闭预览；执行器路径校验使用代次守卫避免旧结果覆盖新结果或回写到已切换的
  引擎；状态卡卸载或插件命名空间变化后丢弃迟到的安装结果且不再广播 `companionChanged`；
  `useEditor.save` 同样在卸载后停止写入状态。panel 的文件输入框补充关联可见 label
  “选择报告 JSON 文件”。
- **本地验证文档与 CI 事实同步**：`docs/verify-locally.md` 改为由 `test/*.test.mjs` 与校验命令
  派生套件/清单数量，不再写死现值；说明载荷随主包 runtime 树携带而非 optionalDependency、
  Bash fixture 使用 `provision-shells --bash --pin`、registration exclusions 与
  `DSH_OPS_REQUIRE_RUNTIME=1` 在所有平台（含 Windows）由 gate 设置；更新 `ci.yml` 注释与空转
  检查步骤并扩展 docs-facts 断言。
- **当前宿主 PTC 入口判据与测试夹具同步**：`test/lib/ptc-entry.mjs` 不再用已退役的
  `ops_*` 前缀作为 PTC 路由证据，改为要求线上顶层只有 `run_code` 且请求携带宿主渲染的
  `tools:sdk` 声明（`interface ToolArgsMap` 与 `declare const tools`），并补独立谓词回归测试。
  依赖本地 native worker 的 `prompt-budget` 与 `consumer-assembly` 改为显式 `requireWorker`
  受控跳过；`preset-registration` 夹具补齐 `lib/paths.js` 并使用安装后的真实行 id；
  `publication-scope-owner` 以 registered 视图捕获未展示授予的注册对象；能力快照哈希随裸名
  描述更新；发布流程文档补充字节预检、只追加与 Release 正文来源。本轮未执行
  Rust/worker/WSL/UNC 与真实浏览器验收，发布门禁仍以隔离环境补跑结果为准。

## [0.1.0] - 2026-12-16

### Changed

- **`engines.dsh` 放宽为整条 0.3 线区间 `>=0.3.0-0 <=0.3.99`**：从上游的精确枚举
  白名单 `0.3.0-alpha.1 || 0.3.0-rc.1 || 0.3.0-rc.2` 放宽。下界带 `-0` 是刻意的：
  字面 `>=0.3.0` 在宿主 `semver.satisfies(..., { includePrerelease: true })` 判定下会拒掉
  当前官方最新发布 `0.3.0-rc.2`（实测），`>=0.3.0-0` 放行 0.3.0 整条预发布线
  （alpha/rc）到正式版 `0.3.0`，但拒绝一切 `<0.3.0`；上界 `<=0.3.99` 放行 `0.3.x`
  全部补丁，拒绝 `0.3.100` 与 `0.4.0`。DSH peer 同步为同一区间，Cordis peer 不动。
  必过：`0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0`、`0.3.99`；
  必拒：`0.2.3-alpha.4`、`0.2.2-rc.5`、`0.3.100`、`0.4.0`。
- **工具名去掉 `ops_` 前缀，裸名注册**：`TOOL_PREFIX` 清空后 20 个工具以裸名发布
  （`bash`、`inspect_local_file`、`glob`、`grep`、`read_files`、`write_file`、
  `edit_file`、`diff`、`stat`、`copy`、`move`、`remove`、`read_table`、
  `read_docx`、`read_pdf`、`replace`、`batch`、`load_sdk`、`discover_tools`、
  `result`）。`glob`/`grep`/`bash` 与宿主内置同名，但通过 agent 作用域注册实现
  遮蔽而非同层撞车；恒等替换映射（`glob→glob`、`grep→grep`）在组装处短路剔除，
  避免就绪与泄漏判定自指。内部靠前缀认自家工具的表面锁、发现归一化与四处分类门
  改为自有裸名集合判定。旧 `ops_` 前缀名在发现层仍可识别并归一化为裸名，
  已保存的旧写法不会静默失效。
- **双包名同源发布**：主包 `@wenaixi/dsh-ops-pure`，变体包 `dsh-ops-pure`
  由 `scripts/pack-variant.mjs` 在临时目录重建（改写包名、插件行 id/name、
  客户端 loader id 后重新构建并自检），两包代码、工具名与行为完全一致。
- **清理 `<0.3.0` 残留的宿主面**：保留 Cordis 4.1 字符串根（`ctx.root`）的回退，
  读取时符号 `Symbol.for('cordis.root')` 优先、旧属性回退，一个构建同时服务两代宿主；
  工具方言只认 0.3 代，旧代分类分支随真值表同步退役。文档与设置文案中残留的
  `ops_` 字面量（例如 `ops_bash` 说明句）属展示文案，不参与注册与判定，后续轮次再清。

### Added

- **`scripts/pack-variant.mjs`**：双包名变体打包器。复制 `files` 白名单内容到临时目录，
  改写 `package.json` name、插件行、客户端产物 id 后重建并自检，末行输出 tarball 绝对路径；
  失败即退出码 1，不产出可用变体。
- **纯净版 CI**：`.github/workflows/pure-fast.yml`（Windows 快速编译双包）、
  `pure-fast-win.yml` 已并入发版流最终形态（见发布工作流段），云端完成四平台工人编译、
  发布门禁与组装，产物可直接下载做隔离验收。

### Verified

- **清单与类型门禁**：`scripts/build.mjs` + `validate-manifest` 113 项全过；
  `npm run typecheck` 零错误。
- **隔离实例验收（全新临时 `DSH_HOME`，主实例零接触已回读确认）**：
  零端口转储退出码 0、插件段出现、三项报错计数（`skipping`/`incompatible`/
  `ERR_MODULE_NOT_FOUND`）为 0；真启动服务 401 握手正常、日志零报错；
  客户端产物 loader id 与包名一致；工人对真实临时工作区逐个真调通过
  （读、搜、glob、批量读、stat、diff、write、replace、edit、copy、move、
  remove、read_table、result put/page、batch plan/run 均完成，参数错误按预期拒绝）；
  配置热更新改/恢复后转储同步、服务不中断；卸载后插件段消失、补丁层无残留。
  隔离实例已删除。

[Unreleased]: https://github.com/Wenaixi/dsh-ops-pure/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/Wenaixi/dsh-ops-pure/releases/tag/v0.2.1
[0.1.0]: https://github.com/Wenaixi/dsh-ops-pure/releases/tag/v0.1.0

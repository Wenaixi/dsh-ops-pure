# CLAUDE.md

本仓库的完整说明在 [AGENTS.md](AGENTS.md)：目录布局、硬性规则、命令与代码约定都以它为准。
本文件不覆盖它，只补充 pure 发行线特有的事实。

## Pure 发行线事实

- 包名：`@wenaixi/dsh-ops-pure`（scoped）与 `dsh-ops-pure`（bare），同源同内容，只差 npm
  包名，不要同时安装（会注册同一个插件行）。
- 当前版本：`0.2.0`（`release/0.5.9-range` 上准备中，以 `package.json` 为准；npm 已发布的是 `0.1.0`）。
- 远端：`fork` = <https://github.com/Wenaixi/dsh-ops-pure>（pure 发行线）；`origin` 是上游
  `T-Auto/dsh-ops`。pure 线的 tag 推 `fork`，不要推 `origin`。
- 发布：`.github/workflows/pure-publish.yml`（workflow 名 `Pure publish`，tag `v*` 触发），
  同时发布两个 npm 包名并创建/补齐 GitHub Release；流程见 `docs/release-process.md` 的
  「Pure 发行线」。
- 宿主兼容面：`engines.dsh` 为 `>=0.3.0-0 <=0.3.99`，与 peer 依赖一致。

## 记忆维护

- 通用规则写进 [AGENTS.md](AGENTS.md)，pure 发行线特有的决策写进本文件。

## 裸名化后的搜索工具命名（已定）

- OPS 的 `glob`/`grep` 公共名改为 `glob_files`/`grep_files`（`src/policy.ts` 的
  `PUBLIC_TOOL_NAMES` 是唯一映射源；原始 API 名与参数名不变，仍无 `ops_` 前缀）。
- 原因：完全同名时，宿主保留的同名条件注册第三态会被 Native 子作用域继承并遮住祖先 provider，
  而官方工具也无法在不误遮自家同名工具的前提下被隐藏。唯一公共名恢复了普通替换的全部语义。
- 因此恒等替换不再存在：`glob`/`grep` 是普通替换目标，官方工具可被正确隐藏与恢复。
- 测试中的 OPS 名一律经 `publicToolName` 派生；官方/宿主名保持字面量；`load_sdk` 与
  `allowedTools` 等入参仍用原始名。
- `0.2.0` 发布准备：`docs/CHANGELOG.md` 已切出版本段，清单/锁文件版本同步；fork `main`
  已快进到发布提交，等待 `ci.yml` 的 macOS arm64 Runner 容量恢复后打 `v0.2.0` 标签，
  由 `pure-publish.yml` 发布两个 npm 包名与 GitHub Release。

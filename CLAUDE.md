# CLAUDE.md

本仓库的完整说明在 [AGENTS.md](AGENTS.md)：目录布局、硬性规则、命令与代码约定都以它为准。
本文件不覆盖它，只补充 pure 发行线特有的事实。

## Pure 发行线事实

- 包名：`@wenaixi/dsh-ops-pure`（scoped）与 `dsh-ops-pure`（bare），同源同内容，只差 npm
  包名，不要同时安装（会注册同一个插件行）。
- 当前版本：`0.1.0`，以 `package.json` 为准。
- 远端：`fork` = <https://github.com/Wenaixi/dsh-ops-pure>（pure 发行线）；`origin` 是上游
  `T-Auto/dsh-ops`。pure 线的 tag 推 `fork`，不要推 `origin`。
- 发布：`.github/workflows/pure-publish.yml`（workflow 名 `Pure publish`，tag `v*` 触发），
  同时发布两个 npm 包名并创建/补齐 GitHub Release；流程见 `docs/release-process.md` 的
  「Pure 发行线」。
- 宿主兼容面：`engines.dsh` 为 `>=0.3.0-0 <=0.3.99`，与 peer 依赖一致。

## 记忆维护

- 通用规则写进 [AGENTS.md](AGENTS.md)，pure 发行线特有的决策写进本文件。

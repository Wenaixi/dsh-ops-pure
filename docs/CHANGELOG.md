# Changelog

本项目所有值得记录的变更都记录在这个文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

版本号从 `0.1.0` 重新起算。纯净版是本插件的独立发行线：双包名
`@wenaixi/dsh-ops-pure` 与 `dsh-ops-pure` 同源同内容，只差 npm 包名本身；
与上游 `dsh-ops` 共用工具语义，但对外不带 `ops_` 前缀。对应的上游基线
（`0.5.8` 白名单发行线）不在本文件记账范围内，移植过程见 git 历史。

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
- **清理 `<0.3.0` / Cordis 4.1 残留的宿主面**：删除 Cordis 4.1 字符串根
  （`ctx.root`）的测试期待，产品侧只认 `Symbol.for('cordis.root')`；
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

## [Unreleased]

[0.1.0]: https://github.com/Wenaixi/dsh-ops-pure/compare/v0.1.0...HEAD

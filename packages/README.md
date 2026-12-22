# Platform package skeletons

The default release embeds the complete Niubash 1.5.0 Bash payload in the main package, so no
platform package is assembled. `bash-win32-x64/` is the committed skeleton kept only for the legacy
git-bash distribution build, which assembles it from the verified pinned upstream tree plus a
per-package `provenance.json`. `pwsh-win32-x64/` is historical only: PowerShell stays host-managed
and is never packaged.

| Skeleton | Released as | What it carries |
| --- | --- | --- |
| `bash-win32-x64/` | `@dsh-ops/bash-win32-x64@0.2.1`, only from the legacy git-bash build backend | Git for Windows PortableGit, the pinned upstream release, unchanged (GNU bash 5.3.15) |
| `pwsh-win32-x64/` | not published (historical skeleton) | — |

**No binary is ever committed here.** The default release declares no `optionalDependencies`: the
Niubash payload ships inside the main package. Only the legacy git-bash build declares
`@dsh-ops/bash-win32-x64@0.2.1` as an optional dependency, and npm then fetches it automatically on
Windows x64; POSIX keeps the system Bash. `dsh-ops-pure bash-runtime install` remains the repair
path when a payload is missing or damaged. See [usage](../docs/usage.md).

这些目录保留平台包骨架：默认发行版把完整 Niubash 1.5.0 载荷内嵌在主包里，不组装任何平台包；`bash-win32-x64/` 仅为 legacy git-bash 发行构建保留，发布构建用固定的上游 PortableGit 树与 `provenance.json` 组装；`pwsh-win32-x64/` 仅作历史记录，PowerShell 始终由宿主管理，不随包发布。只有 legacy git-bash 构建才在 `optionalDependencies` 中声明 `@dsh-ops/bash-win32-x64@0.2.1`，Windows x64 上 npm 安装时自动拉取，其它平台跳过并继续使用系统 bash；`dsh-ops-pure bash-runtime install` 仍是载荷缺失或损坏时的修复路径。详见[使用指南](../docs/使用指南.md)。

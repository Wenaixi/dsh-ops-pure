# Roadmap

中文：[路线图](路线图.md).

This page covers only the pure release line (the main package `@wenaixi/dsh-ops-pure`
and its bare variant `dsh-ops-pure`). Version numbers restart at `0.1.0`; see
[CHANGELOG.md](CHANGELOG.md). The upstream `dsh-ops` 0.3 line and 0.4 candidate
narrative are upstream history, not this package's release state; check the upstream
repository for its direction.

Directional, not a schedule or a commitment. Priorities can change with upstream DSH
releases and community feedback.

## Shipped

- 0.1.0 — the first pure-line release: both npm names ship the same content, tools
  register under their bare names, and the plugin accepts the whole DSH 0.3 line.
  Details are in the changelog.

## Later

- Platform coverage: Windows ARM64 and Linux ARM64; macOS Intel and older macOS
  fallbacks as host support allows.
- Tool surface: document formats beyond the bounded DOCX/PDF subsets; web search,
  HTML-to-Markdown, more PTC tools and bounded result projections.
- Documentation: keep the English/Chinese pairs in sync and expand the
  troubleshooting and Windows verification notes.
- Ecosystem: track upstream DSH releases and adapt the plugin APIs promptly.

## How to influence it

Open an issue describing the use case. See [贡献指南.md](贡献指南.md) for the
contribution workflow.

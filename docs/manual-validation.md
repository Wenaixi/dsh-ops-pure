# Manual acceptance

中文：[手动验收](手动验收.md). These are operator checks, not claims that every UI or deployment
has been exercised. Use a disposable profile and workspace; retain commands, observed results,
platform/host versions and candidate commit. Do not install or upgrade a real runtime merely to
open its settings page.

This checklist follows the 0.1.0 single-row layout: one `@wenaixi/dsh-ops-pure` row
(`dsh-ops-pure` in the bare variant; the card title shows only the short name `dsh-ops`).
The 0.4.0 version is archived at
[history/manual-validation-0.4.0.md](history/manual-validation-0.4.0.md) (Chinese:
[history/手动验收-0.4.0.md](history/手动验收-0.4.0.md)).

## Build and gate evidence

Run the [full release gate](CONTRIBUTING.md#the-verification-gate) with the required worker and,
on Windows, the verified Bash fixture. A skipped required runtime is not a pass. Keep the raw
pass/skip/fail counts from `npm run verify`; the release review preserves every failure and skip.

## One-row configuration

1. On a disposable profile whose patch contains exactly one `@wenaixi/dsh-ops-pure` row, open its
   plugin page. Confirm the five preset sections `minimal`, `standard`, `ptc`, `ops-ptc` and
   `cordis`, each with its own switch, plus `discovery`, `panel` and `tui`. The five presets and
   discovery default on; panel and TUI default off.
2. Toggle one section off, save and restart: the saved value survives, and toggling it back on
   restores the tool surface. An unknown key or a wrong type is rejected without changing saved
   values, and a stale revision cannot overwrite a newer edit.
3. Enable `panel` and observe new events; disable it and confirm queued collection stops with no
   final fold. On a host exposing the `tuiPanels` API, enable `tui.enabled` and confirm the sidebar
   registers once; without that service it only waits and never breaks the other tools.

## Preset registration and tool publication

1. Confirm `ops-ptc` is registered at runtime by the plugin: the host preset picker shows
   `OPS (PTC)` and the plugin manager has no separate preset row for it. Disable the
   `@wenaixi/dsh-ops-pure` row and confirm the preset disappears with it.
2. In an `ops-ptc` session, inspect the first provider request: only `run_code` is visible, and its
   JSON directory binds `discover_tool` and `tool_info`. Select one entry and confirm the matching
   OPS executor appears on the next model step, never in the current one.
3. Confirm the read-only `status` diagnostic is mounted for every built-in mode and is not a
   directory entry. With `batchingGuidance` on (the `ops-ptc` default), accept one pre-step batch
   and confirm the lesson arrives once as a user-role message; set it to false and confirm no
   lesson is delivered.
4. In `standard` and `cordis`, confirm resident Native tools and Bash follow the row switches; in
   `minimal`, confirm there is no resident file baseline. A call to an unpublished tool fails with
   a clear refusal and never silently falls back.

## Authority, runtime and teardown

Use read-only, workspace-write and full-access sessions. Credential-fenced reads must reject.
Writes must reject in read-only, and outside writes must reject in workspace-write, without
leaking denied paths/content or changing files. Verify authority changes and cancellation stop or
invalidate owned work, and unloading removes only this plugin's registrations.

Runtime management must first show a plan, then require explicit execution; cancellation after
launch may have unknown effects. Do not claim installation success from opening a page or losing a
transport connection.

Record TUI acceptance separately when a compatible dsh-TUI host is available (see
[tui-panel.md](tui-panel.md)). Optional host suites must be reported as skipped when absent;
synthetic registry tests do not replace terminal UI acceptance.

# Release notes

Two workflows share the `v*` tag namespace, so one tag can trigger both. Each builds the
GitHub Release body from a different source:

| Workflow | Release body source |
| --- | --- |
| `release.yml` (`Release`) | `docs/release-notes/$GITHUB_REF_NAME.md` when that file exists; otherwise GitHub's generated notes (`--generate-notes`). |
| `pure-publish.yml` (`Pure publish`) | The `[<version>]` section of `docs/CHANGELOG.md`, extracted by `node scripts/release-notes.mjs <version>`; it never reads `docs/release-notes/`. |

Both workflows create or refresh the same GitHub Release. When it does not exist yet, the
first run to reach the step creates it with its own body; a later run only uploads missing
assets and leaves the body untouched. Whichever workflow creates the Release first therefore
decides its text.

## `docs/release-notes/v<version>.md`

Convention (see v0.5.2–v0.5.5): a bilingual body opened by
`[中文](#cn-vX) | [English](#en-vX)`, a one-line patch summary, `问题修复` / `Bug Fixes`
followed by `其他变更` / `Chores` when needed, author handles, and a
`**Full Changelog**` compare link. Commit the file before tagging so the tagged commit
carries the exact text.

## Pure line

The pure line's Release body is the changelog section, so write the
`## [<version>] - <date>` section in `docs/CHANGELOG.md` before tagging; `pure-publish.yml`
does not read `docs/release-notes/`.

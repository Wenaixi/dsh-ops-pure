#!/usr/bin/env node
/**
 * Print one version's section of docs/CHANGELOG.md, for a GitHub Release body.
 *
 * Keep a Changelog headings look like `## [<version>] - <date>`; a section ends
 * at the next `## ` heading or at the end of the file.
 *
 * The split on the heading marker is deliberate. The obvious one-regex form,
 * `^## \[v\]...[^\s\S]*?(?=^## \[|\z)`, is wrong in JavaScript: `\z` is a PCRE
 * anchor, not a JS one, and JS treats it as an identity escape for a literal
 * `z`. A lazy body then stops at the first `z` in the prose ("zero", "lazy") and
 * the last section, which has no following heading, never matches at all.
 * Splitting first has no such trap and needs no lookahead.
 *
 * Usage: node scripts/release-notes.mjs <version> [changelog]
 * The changelog defaults to the repository's docs/CHANGELOG.md. A version with
 * no section prints the same fallback line the release workflow used before, so
 * a release never fails only because the changelog lacks a heading.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const FALLBACK = '详细更新内容见 docs/CHANGELOG.md'
const version = process.argv[2]
if (version === undefined || version === '') {
  console.error('usage: node scripts/release-notes.mjs <version> [changelog]')
  process.exit(2)
}
const changelog = process.argv[3] ?? fileURLToPath(new URL('../docs/CHANGELOG.md', import.meta.url))
const text = readFileSync(changelog, 'utf8')
// `^## ` with the multiline flag cuts exactly on level-two headings. The exact
// `[<version>]` prefix keeps `0.1.0` from claiming the `0.1.0-rc.1` section.
const section = text.split(/^## /m).find((part) => part.startsWith(`[${version}]`))
if (section === undefined) {
  console.log(FALLBACK)
  process.exit(0)
}
process.stdout.write(`## ${section.trimEnd()}\n`)

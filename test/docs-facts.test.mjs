/** Current user-facing docs mirror catalogue facts; keep the current surface from drifting again. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { getEncoding } from 'js-tiktoken'
import { parse } from 'yaml'
import { CAPABILITIES, FILE_TOOLS, capability } from '../lib/capabilities/registry.js'
import { SDK_PARAMETERS } from '../lib/capabilities/sdk.js'
import { DISCOVERY_TERMS } from '../lib/capabilities/discovery.js'
import { publicToolName } from '../lib/policy.js'
import { assert, test, report, PACKAGE_ROOT } from './lib/harness.mjs'

const read = name => fs.readFileSync(path.join(PACKAGE_ROOT, name), 'utf8')
const docs = fs.readdirSync(path.join(PACKAGE_ROOT, 'docs'))
  .filter(name => name.endsWith('.md') && name !== 'CHANGELOG.md')
  .map(name => 'docs/' + name)
const CURRENT_DOCS = [...docs, 'README.md', 'README.en.md']
// Derived from the catalogue, never hand-copied: a renamed or added tool must move these numbers.
const PTC_MEMBERS = CAPABILITIES.filter(entry => 'parameters' in entry && entry.presentations.includes('ptc')).length
const DISCOVERABLE = Object.keys(DISCOVERY_TERMS).sort()
const STALE = /ops_(?:read_many|edit_many|table_read|doc_read|pdf_read|sdk|discover)\b|\b(?:read_many|edit_many|table_read|doc_read|pdf_read)\b/u

// The names the current surface publishes: the registry, plus the two directory
// APIs and the diagnostics tool that are registered outside it. Longest first so
// `discover_tools` is tried before `discover_tool`.
const OPS_PUBLIC_NAMES = [...CAPABILITIES.map(entry => entry.rawName), 'discover_tool', 'tool_info', 'status']
  .sort((a, b) => b.length - a.length)
// A document that records history keeps the names of its time; a present-tense
// guide must not. PROVENANCE, dated TASK records, design decisions, measurement
// cards, evidence reports and release notes are records.
const HISTORICAL_DOC = /^docs\/(?:PROVENANCE|TASK-|design-decisions-|设计决策-|Flash对照|flash-comparison|Native输出|native-output|benchmark-index-ab|索引AB基准|windows-verification|windows-runtime-evidence|release-0\.).*\.md$/u

await test('current docs never spell a pre-rename tool name, prefixed or bare', () => {
  for (const file of CURRENT_DOCS) {
    const match = read(file).match(STALE)
    assert.equal(match, null, `${file} still mentions ${String(match?.[0])}`)
  }
})

// #43: the ops_ prefix was dropped from every public tool name; only records may
// keep it. The sidecar, the DSH-home data directory and the `dsh-ops:` log source
// kind are not tool names and stay as they are.
await test('current docs never spell a current tool name with the retired ops_ prefix', () => {
  const prefixed = new RegExp(`\\bops_(?:${OPS_PUBLIC_NAMES.join('|')})\\b`, 'u')
  for (const file of CURRENT_DOCS) {
    if (HISTORICAL_DOC.test(file)) continue
    const text = read(file)
      .replace(/\.dsh-ops\b/gu, '')
      .replace(/<DSH_HOME>\/dsh-ops\b/gu, '')
      .replace(/\bdsh-ops:/gu, '')
    const match = text.match(prefixed)
    assert.equal(match, null, `${file} still mentions ${String(match?.[0])}`)
  }
})

await test('the catalogue counts in the current docs match the registry', () => {
  assert.match(read('docs/component-reference.md'), new RegExp(`has ${CAPABILITIES.length} entries`))
  assert.match(read('docs/component-reference.md'), new RegExp(`${PTC_MEMBERS} APIs: ${FILE_TOOLS.length} file/document tools`))
  assert.match(read('docs/组件参考.md'), new RegExp(`有 ${CAPABILITIES.length} 项`))
  assert.match(read('docs/组件参考.md'), new RegExp(`${PTC_MEMBERS} 个 API：${FILE_TOOLS.length} 个文件/文档工具`))
  assert.match(read('docs/ptc-sdk-loading.md'), new RegExp(`${PTC_MEMBERS} APIs`))
  assert.match(read('docs/PTC按需加载.md'), new RegExp(`${PTC_MEMBERS} 个 API`))
  assert.match(read('README.md'), new RegExp(`${FILE_TOOLS.length} 个文件/文档工具`))
  assert.match(read('README.en.md'), new RegExp(`${FILE_TOOLS.length} file/document tools`))
})

await test('the current token and byte budget matches the measured gate', () => {
  assert.match(read('docs/discovery.md'), /261 tokens \/ 1196 bytes/u)
  assert.match(read('docs/工具发现.md'), /261 tokens \/ 1196 字节/u)
  assert.match(read('docs/benchmark-gates.md'), /261 tokens \/ 1,196 bytes/u)
  assert.doesNotMatch(read('docs/discovery.md'), /241 tokens/u)
})

await test('the discovery allowedTools example is exactly the discoverable catalogue', () => {
  for (const file of ['docs/discovery.md', 'docs/工具发现.md']) {
    const line = read(file).split('\n').find(entry => entry.includes('allowedTools:'))
    assert.ok(line, `${file} has no allowedTools example`)
    const body = line.slice(line.indexOf('allowedTools:') + 'allowedTools:'.length)
    const names = body.replace(/^[^[]*\[/u, '').replace(/\].*$/u, '').split(',').map(name => name.trim()).filter(Boolean)
    assert.deepEqual([...new Set(names)].sort(), DISCOVERABLE, `${file} diverges from DISCOVERY_TERMS`)
  }
})

// #408: always-loaded document readers are the documented alternative to a discovery
// round, so the docs' cost figure is derived from the catalogue here instead of being
// hand-copied; a reader schema or an always-loaded switch changing re-opens both docs.
await test('the documented always-loaded document trio cost matches the catalogue', () => {
  const wire = JSON.stringify(['read_pdf', 'read_docx', 'read_table'].map(raw => {
    const entry = capability(raw)
    return { name: publicToolName(raw), description: entry.description, parameters: entry.parameters }
  }))
  const measured = `${getEncoding('cl100k_base').encode(wire).length} tokens / ${Buffer.byteLength(wire)}`
  for (const file of ['docs/discovery.md', 'docs/工具发现.md']) {
    assert.ok(read(file).includes(measured), `${file} no longer states the measured ${measured} for the trio`)
  }
})

// #300: a published checksum without its object is not a contract — the notes said
// `SHA-256` and meant the worker in one release, the archive in the next. The docs now
// have to name both objects, and the checker they recommend has to be a real script.
await test('docs name the object of each published checksum and keep the checker', () => {
  const releaseProcess = read('docs/release-process.md')
  // Both clauses are unique to the stated contract: `SHA256SUMS` already appears as a
  // build artifact elsewhere, so matching the word alone would stay green on a revert.
  assert.match(releaseProcess, /authoritative in `SHA256SUMS`/u)
  assert.match(releaseProcess, /never defines a checksum/u)
  assert.doesNotMatch(releaseProcess, /正文为准/u)
  for (const file of ['docs/troubleshooting.md', 'docs/常见问题.md']) {
    assert.match(read(file), /native-runtime\.mjs check --root package --platform/u, `${file} lost the in-package checker`)
  }
  assert.equal(fs.existsSync(path.join(PACKAGE_ROOT, 'bin/native-runtime.mjs')), true,
    'the checker the docs recommend no longer exists')
})

// #524: the two facts reported from a failing machine — an unmapped Windows `open`
// error, and the Git channel — are documented as a bilingual pair, because a reader
// who only finds the English section will re-file the same issue. The assertion is
// deliberately structural (the same command string in both files, each in its own
// language's words) rather than a wording check: it fails when one language loses the
// section, and stays green through any rewrite that keeps the diagnostic entry point.
await test('both languages document the unmapped pnpm-store error and the Git channel', () => {
  // Tokens no honest rewrite drops: the error code the report names, the libuv text it
  // quotes, the executable recovery step, and the reason the Git channel cannot work.
  const anchors = ['ERR_PNPM_UNKNOWN', 'unknown error, open', 'pnpm --store-dir', 'npm run build:ptc', 'prepare']
  for (const file of ['docs/upgrading.md', 'docs/升级与卸载.md']) {
    const text = read(file)
    for (const anchor of anchors) assert.ok(text.includes(anchor), `${file} lost "${anchor}"`)
  }
})

// The pure line restarts at 0.1.0, so a README announcing a 0.5.0 candidate contradicts
// package.json and the changelog; Keep a Changelog also allows exactly one Unreleased section,
// and a second empty one makes section-extracting tools return the wrong (empty) block.
await test('the readmes state the pure release line and the changelog has one Unreleased section', () => {
  for (const file of ['README.md', 'README.en.md']) {
    assert.doesNotMatch(read(file), /0\.5\.0 candidate/u, `${file} still announces a 0.5.0 candidate`)
  }
  assert.equal(read('docs/CHANGELOG.md').match(/^## \[Unreleased\]/gmu)?.length, 1,
    'docs/CHANGELOG.md must carry exactly one Unreleased section')
})

// #31: Keep a Changelog wants a link per heading. The newest release compares to its
// predecessor, never to HEAD, and the open Unreleased section starts at that release.
await test('the changelog links each heading to its own comparison range', () => {
  const text = read('docs/CHANGELOG.md')
  const released = text.match(/^## \[(\d+\.\d+\.\d+)\]/mu)?.[1]
  assert.ok(released, 'docs/CHANGELOG.md has no released heading')
  const lines = text.split('\n')
  assert.equal(lines.find(line => line.startsWith('[Unreleased]: ')),
    `[Unreleased]: https://github.com/Wenaixi/dsh-ops-pure/compare/v${released}...HEAD`)
  const link = lines.find(line => line.startsWith(`[${released}]: `))
  assert.ok(link, `docs/CHANGELOG.md has no [${released}] link`)
  // A compare base must be a commit on this fork. The pure line restarted at 0.1.0,
  // so anchoring on an upstream tag (441b095d is upstream v0.2.0) counts the whole
  // upstream history into the first pure release.
  const tag = `v${released.replaceAll('.', '\\.')}`
  assert.match(link, new RegExp(`^\\[${released.replaceAll('.', '\\.')}\\]: (?:https://github\\.com/Wenaixi/dsh-ops-pure/releases/tag/${tag}|https://github\\.com/Wenaixi/dsh-ops-pure/compare/[0-9a-f]{7,40}\\.\\.\\.${tag})$`, 'u'))
  assert.doesNotMatch(link, /HEAD$/u, `[${released}] still compares to HEAD`)
  assert.doesNotMatch(link, /441b095d/u, `[${released}] still anchors on the upstream v0.2.0 commit`)
})

// #26: Verified is local acceptance evidence, not a Keep a Changelog category; without
// the header note, release-notes tools present evidence as a change.
await test('the changelog declares its custom Verified section', () => {
  const text = read('docs/CHANGELOG.md')
  assert.match(text, /^### Verified$/mu, 'the evidence section disappeared; update this guard with the changelog')
  assert.match(text, /Verified[^\n]*(?:自定义|custom)/u, 'docs/CHANGELOG.md uses ### Verified without declaring it a custom category')
})

// #27: the shipped host-integration pair is published with the package, so it must
// describe the development tree package.json actually pins (never a hand-written rc
// number), and it must teach the current bare tool names, not retired ops_* ones or
// the upstream 0.5.9 adapter line.
await test('the host-integration docs state the package.json development tree and current tool names', () => {
  const { devDependencies } = JSON.parse(read('package.json'))
  const dshVersions = new Set(Object.entries(devDependencies)
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    .map(([, version]) => version))
  assert.equal(dshVersions.size, 1, `package.json pins several dsh versions: ${[...dshVersions]}`)
  const [dshVersion] = dshVersions
  const cordisVersion = devDependencies['@deepseek-ai/cordis']
  for (const file of ['docs/host-integration.md', 'docs/宿主集成.md']) {
    const text = read(file)
    assert.ok(text.includes(dshVersion), `${file} no longer states the pinned dsh family ${dshVersion}`)
    assert.ok(text.includes(`Cordis \`${cordisVersion}\``), `${file} no longer states Cordis ${cordisVersion}`)
    assert.doesNotMatch(text, /^## DSH 0\.3\.0-rc\.\d+/mu, `${file} titles the section with a hand-written rc number`)
    assert.doesNotMatch(text, /\bops_/u, `${file} still spells a retired ops_ tool name`)
    assert.doesNotMatch(text, /0\.5\.9/u, `${file} still carries the upstream 0.5.9 adapter label`)
  }
})

// #13: the contributing guides froze a 0.2.2-rc.1 host and React 18.3.1 baseline that
// contradicted the shipped 0.3-line engines range and the ^19.3.1 React peer. They must
// follow package.json instead of restating a stale development tree.
await test('the contributing guides follow package.json for the host and React baselines', () => {
  const { engines, peerDependencies } = JSON.parse(read('package.json'))
  for (const file of ['docs/CONTRIBUTING.md', 'docs/贡献指南.md']) {
    const text = read(file)
    assert.ok(text.includes('engines.dsh'), `${file} no longer points at the supported range engines.dsh (${engines.dsh})`)
    assert.ok(text.includes('devDependencies'), `${file} no longer names devDependencies as the development baseline`)
    assert.ok(text.includes(peerDependencies.react), `${file} no longer states the React peer ${peerDependencies.react}`)
    assert.doesNotMatch(text, /0\.2\.2-rc\.1/u, `${file} still pins the retired 0.2.2-rc.1 host baseline`)
    assert.doesNotMatch(text, /18\.3\.1/u, `${file} still pins React 18.3.1`)
  }
})

// #38/#39: the usage guides must state the range shipped in package.json, not an older host
// whitelist, and must not keep narrating the upstream 0.5.x candidate line.
await test('the usage guides declare the shipped host range and the pure release line', () => {
  const { version, engines } = JSON.parse(read('package.json'))
  for (const file of ['docs/usage.md', 'docs/使用指南.md']) {
    const text = read(file)
    assert.ok(text.includes(engines.dsh), `${file} no longer states engines.dsh ${engines.dsh}`)
    assert.doesNotMatch(text, /不接受其他版本|no other version/u, `${file} still declares a closed host whitelist`)
    assert.doesNotMatch(text, /0\.5\.9|0\.5\.0 (?:candidate|候选)/u, `${file} still narrates the upstream 0.5.x candidate`)
    assert.ok(text.includes(version), `${file} no longer names the shipped version ${version}`)
  }
})

// #40: the shipped executable is the bin name in package.json. Current docs must not teach the
// upstream `dsh-ops` command, which resolves a different package. Dated TASK records and the
// 0.2.1 release note keep their historical text.
await test('the CLI and current docs use the shipped executable name', () => {
  const bin = Object.keys(JSON.parse(read('package.json')).bin)
  assert.deepEqual(bin, ['dsh-ops-pure'])
  const help = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'bin/dsh-ops.mjs'), '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /^dsh-ops-pure — operator commands/mu)
  const current = fs.readdirSync(path.join(PACKAGE_ROOT, 'docs'))
    .filter(name => name.endsWith('.md') && !name.startsWith('TASK-') && name !== 'release-0.2.1.md')
    .map(name => 'docs/' + name)
  for (const file of ['README.md', 'README.en.md', ...current]) {
    assert.doesNotMatch(read(file), /npx (?:--yes )?dsh-ops(?!-pure)|dsh-ops (?:ladder|bash-runtime|provision-shells|cache|disk|result-cache|uninstall|upgrade-host-pwsh|review)|add '?dsh-ops(?!-pure)/u,
      `${file} still teaches the upstream dsh-ops executable`)
  }
})

// #41: the default release embeds Niubash; the separate platform package and PortableGit belong
// only to the legacy git-bash build.
await test('the payload docs match the default Niubash build', () => {
  for (const file of ['docs/usage.md', 'docs/使用指南.md', 'packages/README.md', 'README.en.md']) {
    const text = read(file)
    assert.match(text, /Niubash 1\.5\.0/u, `${file} no longer names the embedded Niubash 1.5.0 payload`)
    for (const match of text.matchAll(/PortableGit/gu)) {
      const context = text.slice(Math.max(0, match.index - 200), match.index + 200)
      assert.match(context, /legacy|git-bash/iu, `${file} mentions PortableGit outside the legacy git-bash context`)
    }
  }
})

// #42: the tool summary table in the component reference must list published names from the
// registry, not the retired ops_ prefix.
await test('the component reference tool summary uses published tool names', () => {
  const text = read('docs/component-reference.md')
  const block = text.slice(text.indexOf('## Tool summary'), text.indexOf('## Preset modes'))
  const names = [...block.matchAll(/\| \x60([a-z_]+)\x60(?: \/ \x60([a-z_]+)\x60)?/gu)]
    .flatMap(match => [match[1], match[2]].filter(Boolean))
  const published = new Set(CAPABILITIES.map(entry => publicToolName(entry.rawName)))
  assert.ok(names.length >= 15, `parsed only ${names.length} tool names from the summary table`)
  for (const name of names) assert.ok(published.has(name), `docs/component-reference.md lists ${name}, which is not a published tool name`)
  for (const file of ['AGENTS.md', 'docs/plugin-detail.en.md', 'docs/plugin-detail.zh.md']) {
    assert.doesNotMatch(read(file), /\bops_[a-z]+/u, `${file} still teaches an ops_* tool name`)
  }
})

// #44: the host-target rule the docs state must be the one isHostToolName enforces:
// `run_code` is refused, OPS's own public names are refused, and the official tools
// OPS replaces under the same name (grep/glob) are allowed.
await test('the host-target rule in the docs matches isHostToolName', () => {
  for (const file of ['docs/dynamic-tool-directory.md', 'docs/动态工具目录.md', 'docs/configuration-reference.md', 'docs/配置参考.md']) {
    const text = read(file)
    assert.doesNotMatch(text, /`ops_`[^。\n]*(?:前缀|prefixed|开头)/u, `${file} still claims the ops_ prefix is reserved`)
    assert.match(text, /run_code/u, `${file} no longer names the transport it refuses`)
    assert.match(text, /read_files/u, `${file} no longer names an OPS public name it refuses`)
    assert.match(text, /grep/u, `${file} no longer names the official same-name replacement it allows`)
  }
})

// #45: an import specifier in the docs must resolve in this package's own exports,
// and a node_modules path must name this package, not the upstream one.
await test('docs import this package by its own name', () => {
  const { name, exports } = JSON.parse(read('package.json'))
  for (const file of CURRENT_DOCS) {
    if (HISTORICAL_DOC.test(file)) continue
    const text = read(file)
    assert.doesNotMatch(text, /(?<![\w@/-])dsh-ops\/(?:integration|ptc-sdk)\b/u, `${file} imports from the upstream dsh-ops package`)
    assert.doesNotMatch(text, /node_modules\/dsh-ops(?![-/\w])/u, `${file} points at the upstream node_modules path`)
    for (const match of text.matchAll(/from ['"]([^'"]+)['"]/gu)) {
      const specifier = match[1]
      if (!specifier.startsWith(name + '/')) continue
      assert.ok(exports['.' + specifier.slice(name.length)] !== undefined, `${file} imports ${specifier}, which package.json does not export`)
    }
  }
})

// #46: the preset description the docs quote is the one the shipped fragment
// carries; read it from the fragment so a hand-copied line cannot drift again.
await test('the documented ops-ptc preset description matches the shipped fragment', () => {
  const fragment = read('presets/ops-ptc.patch.yml')
  const description = /^\s*description: (.+)$/mu.exec(fragment)?.[1]?.trim()
  assert.ok(description, 'presets/ops-ptc.patch.yml has no description line')
  for (const file of ['docs/配置参考.md', 'docs/configuration-reference.md', 'docs/presets.md', 'docs/预设与默认模式.md']) {
    assert.ok(read(file).includes(description), `${file} does not quote the fragment's preset description ${JSON.stringify(description)}`)
  }
})

// #47: the macOS guide must configure the merged row's standard section, the same
// shape the usage guide gives; the legacy mode-standard row is not part of the
// single inserted bundle row, so following it changes nothing.
await test('the macOS guides configure the merged standard section', () => {
  for (const file of ['docs/macos.md', 'docs/macos.zh.md']) {
    const text = read(file)
    assert.match(text, /^standard:\n {2}bashPath: /mu, `${file} does not show the merged standard: bashPath: shape`)
    assert.doesNotMatch(text, /dsh-ops-mode-standard|dsh-ops\/mode-standard/u, `${file} still teaches the legacy mode-standard row`)
  }
})

// #48: a link inside docs/ is relative to docs/, never to the repository root.
await test('the provenance record links resolve from docs/', () => {
  const file = 'docs/PROVENANCE.md'
  const targets = [...read(file).matchAll(/\]\(([^)\s]+)\)/gu)]
    .map(match => match[1])
    .filter(target => !/^[a-z]+:/iu.test(target) && !target.startsWith('#'))
  // A record rewritten without links would make the loop below pass by running zero times.
  assert.ok(targets.length > 0, `${file} carries no local markdown links, so nothing was checked`)
  for (const target of targets) {
    const resolved = path.resolve(PACKAGE_ROOT, 'docs', target.split('#')[0])
    assert.equal(fs.existsSync(resolved), true, `${file} links ${target}, which does not exist`)
  }
})

// #43/#45/#46: the readmes point at the merged row's switch, attribute the FastCtx history to
// upstream, and AGENTS.md no longer claims that every document is bilingual.
await test('the readmes and AGENTS.md describe the pure line accurately', () => {
  const readme = read('README.md')
  assert.doesNotMatch(readme, /dsh-ops\/tui/u, 'README.md still teaches the retired dsh-ops/tui row')
  assert.match(readme, /tui\.enabled: true/u)
  for (const file of ['README.md', 'README.en.md']) {
    const text = read(file)
    for (const match of text.matchAll(/0\.3\.2/gu)) {
      const context = text.slice(Math.max(0, match.index - 100), match.index + 100)
      assert.match(context, /上游|upstream/iu, `${file} mentions 0.3.2 outside an upstream context`)
    }
    assert.match(text, /0\.1\.0/u, `${file} does not state the pure line's 0.1.0 start`)
  }
  assert.match(read('AGENTS.md'), /TASK records and internal evidence docs may be single-language/u)
})

// #32: the same plugin ships under two npm names. A reader arriving from the bare
// package's page must learn it is the same content and that installing both
// would register the same plugin row twice.
await test('both readmes name the bare variant package and warn against installing both', () => {
  for (const file of ['README.md', 'README.en.md']) {
    const text = read(file)
    // A standalone bare name, not the tail of `@wenaixi/dsh-ops-pure`.
    assert.match(text, /(?<![/\w-])dsh-ops-pure(?![-\w])/u, `${file} never names the bare dsh-ops-pure package`)
    assert.match(text, /(?:不要同时安装|never both)/u, `${file} does not warn against installing both packages`)
    assert.match(text, /@wenaixi\/dsh-ops-pure/u, `${file} lost the scoped package name`)
  }
})

// The two readmes describe one package: a badge shown on one page only makes them
// look like two projects, and the English license section must name what a reader installs.
await test('both readmes show the same badges and the English license names this package', () => {
  const badges = file => [...read(file).matchAll(/<a href="([^"]+)"[^>]*><img [^>]*src="https:\/\/(?:img\.shields\.io|upstar\.dev)\//gu)]
    .map(match => match[1]).sort()
  assert.deepEqual(badges('README.en.md'), badges('README.md'), 'the two readmes show different badges')
  assert.match(read('README.en.md'), /The current `?@wenaixi\/dsh-ops-pure`? source/u,
    'README.en.md no longer names the scoped package in its license section')
  assert.doesNotMatch(read('README.en.md'), /The current dsh-ops source/u,
    'README.en.md still attributes the license to the upstream dsh-ops')
})

// #22: the Trendshift badge pointed at the upstream repository's entry; this fork has
// no entry of its own, so the badge advertised another project's popularity.
await test('the readmes show no badge for another repository', () => {
  for (const file of ['README.md', 'README.en.md']) {
    assert.doesNotMatch(read(file), /trendshift\.io\/repositories\/296103/u, `${file} still shows the upstream Trendshift entry`)
  }
})

// #29: pure-publish.yml really publishes npm and creates a Release on a v* tag, so the
// release process doc must name it, and what it documents must be the workflow's own
// `on:` block. A reader chasing a half-published version needs that entry point.
await test('the release process documents the pure publish line and its triggers', () => {
  const doc = read('docs/release-process.md')
  assert.match(doc, /pure-publish\.yml/u, 'docs/release-process.md never names pure-publish.yml')
  const triggers = parse(read('.github/workflows/pure-publish.yml')).on
  assert.deepEqual(triggers?.push?.tags, ['v*'], 'pure-publish.yml no longer triggers on v* tags')
  assert.ok(triggers && 'workflow_dispatch' in triggers, 'pure-publish.yml no longer allows a manual dispatch')
  for (const trigger of ['`v*`', '`workflow_dispatch`'])
    assert.ok(doc.includes(trigger), `the doc no longer states the pure trigger ${trigger}`)
  assert.match(doc, /@wenaixi\/dsh-ops-pure/u, 'the doc no longer names the scoped package')
  assert.match(doc, /(?<![/\w@-])dsh-ops-pure(?![\w-])/u, 'the doc no longer names the bare package')
  // The local `origin` is the upstream dsh-ops repository; the pure tag belongs to the fork.
  assert.match(doc, /git push fork v<version>/u, 'the doc no longer sends the pure tag to the fork remote')
  assert.match(doc, /origin` 指上游/u, 'the doc no longer says origin is the upstream line')
  assert.match(doc, /Wenaixi\/dsh-ops-pure/u, 'the doc no longer names the fork repository')
})

// #27: the CI map is the page a maintainer trusts to know what runs; a workflow
// missing from it sends them to the wrong file when a run is red.
await test('the CI map lists every workflow in .github/workflows', () => {
  const map = read('docs/ci.md')
  const workflows = fs.readdirSync(path.join(PACKAGE_ROOT, '.github/workflows'))
    .filter(name => name.endsWith('.yml')).sort()
  assert.ok(workflows.length > 1)
  for (const name of workflows) assert.ok(map.includes(name), `docs/ci.md does not mention ${name}`)
})

// #35: the CI map is the page trusted to answer "did a push run CI", so its ci.yml row
// must state exactly the branches the workflow declares instead of a hand-kept subset.
await test('the CI map states exactly the ci.yml push branches', () => {
  const triggers = parse(read('.github/workflows/ci.yml')).on
  const row = read('docs/ci.md').split('\n').find(line => line.startsWith('| `ci.yml`'))
  assert.ok(row, 'docs/ci.md has no ci.yml row')
  const stated = /`push: ([^`]+)`/u.exec(row)?.[1].split(',').map(name => name.trim())
  assert.deepEqual(stated, triggers.push.branches, 'docs/ci.md and ci.yml disagree on the push branches')
  for (const trigger of ['`pull_request`', '`merge_group`', 'manual dispatch'])
    assert.ok(row.includes(trigger), `docs/ci.md ci.yml row lost ${trigger}`)
})

// #24: release.yml's publish job is skipped in this repository by its
// `github.repository` condition, so the docs must attribute publishing to the pure
// line instead of presenting the upstream Release workflow as active here.
await test('the release docs attribute publishing to the pure line, not release.yml', () => {
  assert.match(read('.github/workflows/release.yml'), /github\.repository != 'Wenaixi\/dsh-ops-pure'/u,
    'release.yml no longer skips publish in the pure repository')
  const row = read('docs/ci.md').split('\n').find(line => line.startsWith('| `release.yml`'))
  assert.ok(row, 'docs/ci.md has no release.yml row')
  assert.doesNotMatch(row, /is \*\*active\*\*|v0\.5\.0 was published by it/iu, 'docs/ci.md still presents release.yml as the active publisher')
  assert.match(row, /pure-publish\.yml/u, 'docs/ci.md does not name the pure publisher')
  const process = read('docs/release-process.md')
  assert.doesNotMatch(process, /`Release` 是 \*\*active\*\*/u, 'docs/release-process.md still calls Release active')
})

await test('verify-locally facts match the gate contract and shared runner exclusions', () => {
  const doc = read('docs/verify-locally.md')
  const pkg = JSON.parse(read('package.json'))
  const gate = read('scripts/verify-gate.mjs')
  const ci = read('.github/workflows/ci.yml')
  const runner = read('test/run.mjs')
  const row = name => doc.split('\n').find(line => line.startsWith(`| ${name} |`)) ?? ''

  assert.equal(pkg.optionalDependencies, undefined, 'payload dependencies must not return as optionalDependencies')
  assert.doesNotMatch(doc, /currently\s+`?\d+|at the time of writing|optional dependency/iu,
    'verify-locally must not hard-code moving counts or describe payloads as optional dependencies')
  assert.match(row('install'), /runtime tree/u)
  assert.doesNotMatch(row('install'), /os.*filter/iu)
  assert.match(row('Bash fixture'), /provision-shells --bash --pin/u)
  assert.doesNotMatch(row('Bash fixture'), /bash-runtime install/u)
  assert.match(row('manifest'), /floor of `59`/u)
  assert.match(row('suites'), /scripts\/verify-gate\.mjs/u)
  assert.match(row('suites'), /DSH_OPS_EXCLUDE_SUITES=/u)
  assert.match(doc, /on every platform, including Windows/u)
  assert.doesNotMatch(doc, /set on the POSIX hosts only/iu)
  assert.match(gate, /env\.DSH_OPS_REQUIRE_RUNTIME = '1'/u)
  assert.match(gate, /env\.DSH_OPS_ALLOW_SKIPS =/u)
  assert.match(runner, /REGISTERED_EXCLUDED_SUITES/u)
  assert.doesNotMatch(ci, /Check shell payload platform filtering/u)
  assert.doesNotMatch(ci, /DSH_OPS_REQUIRE_RUNTIME=1`\s*\n?\s*#?\s*on POSIX/u)
  assert.match(ci, /optionalDependencies must stay absent/u)
})

// #46: the roadmap speaks for this package's pure line. Any version it names must be
// one this package actually released; the upstream 0.3.x/0.4.0 narrative must not
// read as our release history.
await test('the roadmap only names versions this package released', () => {
  const { version } = JSON.parse(read('package.json'))
  const released = new Set([version, ...[...read('docs/CHANGELOG.md').matchAll(/^## \[(\d+\.\d+\.\d+)\]/gmu)].map(match => match[1])])
  for (const file of ['docs/路线图.md', 'docs/roadmap.md']) {
    for (const match of read(file).matchAll(/\b\d+\.\d+\.\d+\b/gu)) {
      assert.ok(released.has(match[0]), `${file} names ${match[0]}, which this package never released`)
    }
  }
})

// #47: the loader takes bare public names; there is no prefix to strip.
await test('the loader docs and schema ask for bare public names', () => {
  const description = SDK_PARAMETERS.properties.tools.description
  assert.match(description, /bare public names/u)
  assert.doesNotMatch(description, /without the public prefix/u)
  assert.match(read('docs/ptc-sdk-loading.md'), /exact bare public names/u)
  assert.match(read('docs/PTC按需加载.md'), /准确的裸公开名/u)
})

// #49: the merged row's id is the installed package name, so a reader searching
// --dump-config for `dsh-ops` finds nothing. The short name is the card title only.
await test('the merged row is documented by its installed package name', () => {
  const { name } = JSON.parse(read('package.json'))
  for (const file of ['docs/使用指南.md', 'docs/usage.md', 'docs/配置参考.md', 'docs/configuration-reference.md', 'docs/组件参考.md', 'docs/component-reference.md']) {
    const text = read(file)
    assert.ok(text.includes(name), `${file} never names the installed row ${name}`)
    assert.doesNotMatch(text, /(?:单个|single) `dsh-ops`(?: 行| row)/u, `${file} still calls the row by the short display name only`)
  }
})

// #50: a local tarball example must name a file npm pack can actually produce.
await test('the local tarball examples use the packed file name', () => {
  const { name } = JSON.parse(read('package.json'))
  const stem = name.replace(/^@/u, '').replace('/', '-')
  for (const file of ['docs/linux-build.md', 'docs/linux构建.md']) {
    const text = read(file)
    assert.doesNotMatch(text, /dsh-ops-0\.3\.1\.tgz/u, `${file} still names the retired tarball`)
    assert.match(text, /npm pack/u, `${file} no longer tells the reader to run npm pack`)
    assert.ok(text.includes('./' + stem + '-'), `${file} does not name a ./${stem}-*.tgz tarball`)
  }
})

// The repository kept only the upstream AGENTS.md, whose 0.4.0 staging narrative says
// nothing about the pure line. CLAUDE.md must point at it and carry the pure facts.
await test('the pure line has a CLAUDE.md that points at AGENTS.md', () => {
  const text = read('CLAUDE.md')
  assert.match(text, /\(AGENTS\.md\)/u, 'CLAUDE.md does not point at AGENTS.md')
  assert.match(text, /@wenaixi\/dsh-ops-pure/u, 'CLAUDE.md lost the scoped package name')
  assert.match(text, /(?<![/\w@-])dsh-ops-pure(?![\w-])/u, 'CLAUDE.md lost the bare package name')
  assert.match(text, /pure-publish\.yml/u, 'CLAUDE.md lost the pure publish workflow')
  assert.match(text, /fork/u, 'CLAUDE.md lost the fork remote')
})

// The merged row is the installed package name; a YAML example with `id: dsh-ops`
// configures no row in a pure profile, because the short name is only the card title.
await test('the sidebar enable example targets the installed row id', () => {
  const { name } = JSON.parse(read('package.json'))
  const bare = name.replace(/^@[^/]+\//u, '')
  for (const file of ['docs/tui-panel.md', 'docs/tui-panel.zh.md']) {
    const text = read(file)
    assert.ok(text.includes(`id: '${name}'`), `${file} does not show id: '${name}'`)
    assert.ok(text.includes(bare), `${file} never names the bare variant ${bare}`)
    assert.doesNotMatch(text, /^id: dsh-ops$/mu, `${file} still shows the display title as a row id`)
  }
})

// The executor has no session-header fallback: a missing workingDirectory service
// stops the call with EXECUTOR_UNAVAILABLE (src/adapter/dsh/working-directory.ts).
await test('the usage guides never promise a session-header cwd fallback', () => {
  for (const file of ['docs/usage.md', 'docs/使用指南.md']) {
    assert.doesNotMatch(read(file), /fall(?:s|ing)? back to (?:the )?`?session\.header\.cwd|回退 `session\.header\.cwd`/iu,
      `${file} claims a fallback the executor does not implement`)
  }
  assert.match(read('docs/使用指南.md'), /EXECUTOR_UNAVAILABLE/u, 'docs/使用指南.md no longer names the refusal code')
})

// The 0.1.0 bundle is one row; a checklist that still validates the 0.4.0 rows
// would accept the wrong profile shape and miss the real settings page.
await test('the manual acceptance checklist follows the single-row architecture', () => {
  for (const file of ['docs/manual-validation.md', 'docs/手动验收.md']) {
    const text = read(file)
    for (const stale of [/six-row/iu, /seven (?:unique )?(?:OPS )?IDs/iu, /七个唯一 OPS ID/u, /discovery row/iu, /discovery 行/iu]) {
      assert.doesNotMatch(text, stale, `${file} still validates the 0.4.0 row layout: ${stale}`)
    }
    for (const topic of ['ops-ptc', 'panel', 'tui']) assert.ok(text.includes(topic), `${file} never checks ${topic}`)
  }
  assert.equal(fs.existsSync(path.join(PACKAGE_ROOT, 'docs/history/manual-validation-0.4.0.md')), true,
    'the 0.4.0 checklist was not archived')
})

// ops-ptc is a PTC row: PTC_POLICY_MODES and DISCLOSURE_SECTIONS both include it,
// so only non-PTC rows reject disclosurePolicy.
await test('the preset docs do not deny ops-ptc the PTC disclosure policy', () => {
  for (const file of ['docs/presets.md', 'docs/预设与默认模式.md']) {
    const text = read(file)
    assert.doesNotMatch(text, /no `bashPath` or `disclosurePolicy`|无 `bashPath`\/`disclosurePolicy`/u,
      `${file} still says ops-ptc rejects disclosurePolicy`)
    assert.match(text, /disclosurePolicy`[^。\n]*(?:YAML-only|仅 YAML)/u, `${file} no longer explains the YAML-only disclosure policy`)
  }
})

// #23: the issue templates are this repository's front door; sending a pure-line
// reporter to the upstream tracker loses the report in another project.
await test('the issue templates point at this repository', () => {
  const templates = fs.readdirSync(path.join(PACKAGE_ROOT, '.github/ISSUE_TEMPLATE'))
  assert.ok(templates.length > 0, 'no issue templates to check')
  for (const name of templates) {
    assert.doesNotMatch(read('.github/ISSUE_TEMPLATE/' + name), /github\.com\/T-Auto\/dsh-ops(?!-pure)/u,
      `.github/ISSUE_TEMPLATE/${name} sends readers to the upstream repository`)
  }
})

report('docs-facts')

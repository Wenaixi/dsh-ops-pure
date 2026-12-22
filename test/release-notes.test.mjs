/** The release-notes extractor: the last section and bodies containing `z` must survive intact. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { assert, test, report, withTempDir, PACKAGE_ROOT } from './lib/harness.mjs'

const SCRIPT = path.join(PACKAGE_ROOT, 'scripts/release-notes.mjs')
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: PACKAGE_ROOT, encoding: 'utf8' })
const FALLBACK = '详细更新内容见 docs/CHANGELOG.md'

await test('the last section (0.1.0) is returned whole instead of falling back', () => {
  const child = run('0.1.0')
  assert.equal(child.status, 0, child.stderr)
  const changelog = fs.readFileSync(path.join(PACKAGE_ROOT, 'docs/CHANGELOG.md'), 'utf8')
  const start = changelog.indexOf('## [0.1.0]')
  assert.ok(start >= 0, 'docs/CHANGELOG.md lost its 0.1.0 heading')
  const next = changelog.indexOf('\n## ', start + 1)
  // Independent reference: slice from the heading to the next heading (or EOF).
  const expected = changelog.slice(start, next === -1 ? undefined : next + 1).trimEnd()
  assert.equal(child.stdout.trimEnd(), expected)
  // The tail is the part the broken lookahead lost; naming it keeps the check honest.
  assert.match(child.stdout, /隔离实例已删除。/u, 'the end of the 0.1.0 section is missing')
})

await test('a body containing z is not truncated at the first z', async () => {
  await withTempDir('release-notes', (dir) => {
    const file = path.join(dir, 'CHANGELOG.md')
    const section = '## [7.7.7] - 2026-01-01\n\n- zero-cost path stays lazy about zebra crossings\n'
    fs.writeFileSync(file, `# Changelog\n\n## [Unreleased]\n\n- next\n\n${section}`)
    const child = run('7.7.7', file)
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, section)
  })
})

await test('a version without a section prints the changelog pointer', async () => {
  await withTempDir('release-notes', (dir) => {
    const file = path.join(dir, 'CHANGELOG.md')
    fs.writeFileSync(file, '## [1.0.0] - 2026-01-01\n\n- only\n')
    const child = run('2.0.0', file)
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout.trim(), FALLBACK)
  })
})

await test('a version prefix does not claim a longer prerelease section', async () => {
  await withTempDir('release-notes', (dir) => {
    const file = path.join(dir, 'CHANGELOG.md')
    fs.writeFileSync(file, '## [1.0.0-rc.1] - 2026-01-01\n\n- prerelease only\n')
    const child = run('1.0.0', file)
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout.trim(), FALLBACK)
  })
})

await test('the release-notes README attributes each workflow to its real note source', () => {
  const readme = fs.readFileSync(path.join(PACKAGE_ROOT, 'docs/release-notes/README.md'), 'utf8')
  const release = fs.readFileSync(path.join(PACKAGE_ROOT, '.github/workflows/release.yml'), 'utf8')
  const pure = fs.readFileSync(path.join(PACKAGE_ROOT, '.github/workflows/pure-publish.yml'), 'utf8')
  // The doc's claims are checked against the workflows, not against a hand-copied story.
  assert.ok(release.includes('docs/release-notes/${GITHUB_REF_NAME}.md'), 'release.yml no longer reads the per-tag notes file')
  assert.ok(pure.includes('scripts/release-notes.mjs'), 'pure-publish.yml no longer uses the changelog extractor')
  for (const anchor of ['release.yml', 'pure-publish.yml', 'docs/release-notes/$GITHUB_REF_NAME.md', 'scripts/release-notes.mjs'])
    assert.ok(readme.includes(anchor), `docs/release-notes/README.md no longer names ${anchor}`)
  assert.match(readme, /creates the Release first/iu,
    'docs/release-notes/README.md no longer says which pipeline decides the Release body')
})

report('release-notes')

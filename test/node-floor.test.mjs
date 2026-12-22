/** Node support is stated once in package.json: every lane and guide must agree with it. */
import fs from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { parse } from 'yaml'
import { assert, test, report, PACKAGE_ROOT } from './lib/harness.mjs'

const read = name => fs.readFileSync(path.join(PACKAGE_ROOT, name), 'utf8')
const pkg = JSON.parse(read('package.json'))
const floor = semver.minVersion(pkg.engines.node)
// A markdown table needs `\|` for a literal pipe, even inside a code span.
const unescaped = text => text.replaceAll('\\|', '|')

await test('the contributing guides state the engines.node range verbatim', () => {
  for (const file of ['docs/CONTRIBUTING.md', 'docs/贡献指南.md']) {
    assert.ok(unescaped(read(file)).includes(pkg.engines.node),
      `${file} does not state the declared range ${pkg.engines.node}`)
  }
})

await test('no CI lane pins a Node version below the declared floor', () => {
  const ci = parse(read('.github/workflows/ci.yml'))
  const pinned = Object.values(ci.jobs ?? {})
    .flatMap(job => job?.steps ?? [])
    .filter(step => step.uses === './.github/actions/setup')
    .map(step => step.with?.['node-version'])
    .filter(version => version !== undefined)
  assert.ok(pinned.length > 0, 'ci.yml has no Node lane left at all')
  for (const version of pinned) {
    // A floor lane below engines.node promises support package.json denies.
    assert.ok(semver.satisfies(String(version), pkg.engines.node),
      `ci.yml pins Node ${version}, outside ${pkg.engines.node}`)
  }
  assert.ok(pinned.some(version => semver.eq(String(version), floor)),
    `no lane exercises the declared floor ${floor}`)
})

await test('the Node type declarations track the engines.node floor major', () => {
  // Types two majors behind the runtime hide the Node 24 API from typecheck.
  const declared = pkg.devDependencies['@types/node']
  assert.equal(semver.major(semver.minVersion(declared)), semver.major(floor),
    `@types/node ${declared} does not match the engines floor ${floor}`)
  for (const file of ['docs/CONTRIBUTING.md', 'docs/贡献指南.md']) {
    assert.doesNotMatch(read(file), /@types\/node@22|Node 22 API/u,
      `${file} still claims a Node 22 type baseline`)
  }
})

await test('no current doc or workflow still advertises the retired Node 22.19 floor', () => {
  // Dated records keep their history: the changelog and the per-release notes
  // describe what shipped then and are not rewritten.
  const historical = new Set(['docs/CHANGELOG.md'])
  const docs = fs.readdirSync(path.join(PACKAGE_ROOT, 'docs'))
    .filter(name => name.endsWith('.md') && !historical.has(`docs/${name}`))
    .map(name => `docs/${name}`)
  const notes = fs.readdirSync(path.join(PACKAGE_ROOT, 'docs/release-notes'))
    .map(name => `docs/release-notes/${name}`)
  const workflows = fs.readdirSync(path.join(PACKAGE_ROOT, '.github/workflows'))
    .map(name => `.github/workflows/${name}`)
  for (const file of [...docs, ...workflows]) {
    assert.doesNotMatch(read(file), /22\.19/u, `${file} still advertises Node 22.19`)
  }
  // The exclusion is explicit, not a silent hole: the dated notes do carry it.
  assert.ok(notes.some(file => /22\.19/u.test(read(file))),
    'the historical exclusion is stale: no dated release note mentions 22.19')
})

report('node-floor')

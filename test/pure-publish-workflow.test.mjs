/** The pure publish workflow keeps its immutability guards: tag identity, asset set, no clobber. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { assert, test, report, skipCheck, withTempDir, PACKAGE_ROOT } from './lib/harness.mjs'
import { verifyReleaseAssets } from '../scripts/publish-release-guard.mjs'

const workflow = parse(fs.readFileSync(path.join(PACKAGE_ROOT, '.github/workflows/pure-publish.yml'), 'utf8'))
const steps = name => workflow.jobs?.[name]?.steps ?? []
const runOf = step => String(step.run ?? '')
const stepNamed = (job, name) => steps(job).find(step => step.name === name)

/** The gate step that refuses a force-moved tag. */
const movedTag = runOf(stepNamed('gate', 'Refuse a moved tag') ?? {})
/** The publish step that creates or refreshes the GitHub Release. */
const release = runOf(stepNamed('publish', 'Create or refresh GitHub Release') ?? {})
// Judge commands, not prose: the step's comment explains why `--clobber` and
// `find dist-release` are gone, and a wording check would read that explanation back.
const commandsOf = text => text.split(/\r?\n/).map(line => line.trim())
  .filter(line => line !== '' && !line.startsWith('#')).join('\n')
const releaseCommands = commandsOf(release)

await test('a lightweight tag resolves to its commit instead of being called moved', () => {
  // `git ls-remote refs/tags/<tag>^{}` is empty for a lightweight tag; without a
  // fallback the guard compares "" with HEAD and always fails.
  assert.match(movedTag, /peeled=\$\(git ls-remote origin "refs\/tags\/\$GITHUB_REF_NAME\^\{\}" \| cut -f1\)/u,
    'the moved-tag guard no longer peels the tag first')
  assert.match(movedTag,
    /if \[ -z "\$peeled" \]; then\s*\n\s*peeled=\$\(git ls-remote origin "refs\/tags\/\$GITHUB_REF_NAME" \| cut -f1\)/u,
    'the moved-tag guard has no lightweight-tag fallback')
})

await test('release assets are the tarballs and the checksum manifest only', () => {
  assert.match(releaseCommands, /assets=\(dist-release\/\*\.tgz\)/u, 'the release no longer starts from the tarballs')
  assert.match(releaseCommands, /assets\+=\(dist-release\/SHA256SUMS\)/u, 'the release no longer attaches SHA256SUMS')
  assert.doesNotMatch(releaseCommands, /find dist-release/u, 'the release is back to uploading every file under dist-release')
  assert.match(releaseCommands, /missing release asset/u, 'a missing asset no longer fails the release')
})

await test('an existing release is appended to, never overwritten', () => {
  assert.doesNotMatch(releaseCommands, /--clobber/u, 'the release upload may overwrite published bytes again')
  assert.match(releaseCommands, /scripts\/publish-release-guard\.mjs release dist-release/u, 'existing release assets are no longer verified byte-for-byte')
  assert.match(releaseCommands, /gh release download "\$TAG"/u, 'the existing release is no longer downloaded for comparison')
  assert.match(releaseCommands, /gh release upload "\$TAG" "\$\{missing_files\[@\]\}"/u, 'only the verified missing assets are uploaded')
})

await test('published bytes are preflighted before either npm publish or any Release write', () => {
  const preflight = stepNamed('publish', 'Preflight published bytes')
  assert.ok(preflight, 'the publish job has no Preflight published bytes step')
  const commands = runOf(preflight)
  assert.match(commands, /publish-release-guard\.mjs dist dist-release/u)
  assert.match(commands, /npm view "\$pkg@\$VERSION" version/u)
  assert.match(commands, /npm pack "\$pkg@\$VERSION" --ignore-scripts --pack-destination "\$tmp"/u)
  assert.match(commands, /publish-release-guard\.mjs match-npm dist-release "\$tarball" "\$tmp\/\$tarball"/u)
  assert.match(commands, /publish-release-guard\.mjs release dist-release/u)
  assert.match(commands, /gh release download/u)
  const publishSteps = steps('publish')
  const index = name => publishSteps.findIndex(step => step.name === name)
  assert.ok(index('Preflight published bytes') < index('Publish scoped package to npm (idempotent)'), 'preflight must precede the scoped publish')
  assert.ok(index('Preflight published bytes') < index('Publish bare package to npm (idempotent)'), 'preflight must precede the bare publish')
  assert.ok(index('Preflight published bytes') < index('Create or refresh GitHub Release'), 'preflight must precede the Release write')
})

await test('the shared release workflow is disabled on the pure repository and verifies existing assets', () => {
  const shared = parse(fs.readFileSync(path.join(PACKAGE_ROOT, '.github/workflows/release.yml'), 'utf8'))
  const publish = shared.jobs?.publish
  assert.match(String(publish?.if ?? ''), /github\.repository\s*!=\s*'Wenaixi\/dsh-ops-pure'/u,
    'release.yml must not be a second publish entry for the pure repository')
  const sharedRelease = commandsOf((publish?.steps ?? []).map(step => String(step.run ?? '')).join('\n'))
  assert.doesNotMatch(sharedRelease, /--clobber/u)
  assert.match(sharedRelease, /publish-release-guard\.mjs dist dist-release/u)
  assert.match(sharedRelease, /publish-release-guard\.mjs release dist-release/u)
})

await test('release notes come from the extractor, not an inline \\z lookahead', () => {
  assert.match(release, /node scripts\/release-notes\.mjs/u, 'the release no longer calls scripts/release-notes.mjs')
  assert.doesNotMatch(release, /--input-type=module -e/u, 'the inline JS extraction is back')
})

await test('npm publish receives an explicit ./ tarball path', () => {
  // npm reads a bare two-segment relative path (dist-release/x.tgz) as the
  // github:owner/repo shorthand and tries to clone it over SSH; ./ pins it local.
  const text = fs.readFileSync(path.join(PACKAGE_ROOT, '.github/workflows/pure-publish.yml'), 'utf8')
  assert.doesNotMatch(text, /npm publish "\$TGZ"/u, 'a bare dist-release tarball path is read as an owner/repo shorthand')
  assert.match(text, /npm publish "\.\/\$TGZ"/u, 'the publish step no longer names the local tarball explicitly')
})

await test('the gate refuses a tag without a green CI required check', () => {
  const step = stepNamed('gate', 'Require a green CI required check on the tagged commit')
  assert.ok(step, 'the gate no longer requires a green CI required check')
  // A branch dispatch is a rehearsal: only a tag run has a tagged commit to judge.
  assert.equal(step.if, "github.ref_type == 'tag'", 'the CI required check no longer limits itself to tags')
  const script = runOf(step)
  assert.match(script, /commits\/\$GITHUB_SHA\/check-runs/u, 'the step no longer asks for the tagged commit\'s check runs')
  assert.match(script, /select\(\.name == "CI required" and \.conclusion != null\)/u,
    'the step no longer selects the last completed CI required check')
  // Drive the step's real script with a stubbed `gh`: only `success` may pass.
  if (spawnSync('bash', ['--version'], { encoding: 'utf8' }).status !== 0) {
    skipCheck('the CI required gate script', 'bash is not available')
    return
  }
  const outcome = conclusion => spawnSync('bash', ['-c', `gh() { printf '%s' "\${STUB_CONCLUSION:-}"; }\n${script}`], {
    env: { ...process.env, STUB_CONCLUSION: conclusion, GITHUB_REPOSITORY: 'Wenaixi/dsh-ops-pure', GITHUB_SHA: 'deadbeef' },
    encoding: 'utf8',
  })
  assert.equal(outcome('success').status, 0, 'a green CI required must let the gate continue')
  assert.equal(outcome('failure').status, 1, 'a red CI required must stop the gate')
  assert.equal(outcome('').status, 1, 'a missing CI required must stop the gate')
})

const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

await test('the bare variant is mode-checked and checksummed before it becomes a release asset', async () => {
  const step = stepNamed('gate', 'Pack the bare variant and record its checksum')
  assert.ok(step, 'the bare variant step is missing or still claims to pack the scoped package')
  const script = runOf(step)
  const packAt = script.indexOf('pack-variant.mjs dsh-ops-pure')
  const modeAt = script.indexOf('checkUnixWorkerModes')
  const sumsAt = script.indexOf('SHA256SUMS')
  assert.ok(packAt >= 0, 'the step no longer packs the bare variant')
  assert.ok(modeAt > packAt, 'the packed variant is not checked for Unix worker modes')
  assert.ok(sumsAt > packAt, 'the checksum is recorded before the variant exists')
  const checksum = [...script.matchAll(/node -e "([^"]+)"/gu)].map(match => match[1])
    .find(code => code.includes('SHA256SUMS'))
  assert.ok(checksum, 'the step no longer appends the variant digest to SHA256SUMS')
  await withTempDir('pure-variant-sums', async root => {
    const dist = path.join(root, 'dist-release')
    fs.mkdirSync(dist)
    const variant = path.join(dist, 'dsh-ops-pure-9.9.9.tgz')
    const scoped = path.join(dist, 'wenaixi-dsh-ops-pure-9.9.9.tgz')
    fs.writeFileSync(variant, 'variant bytes')
    fs.writeFileSync(scoped, 'scoped bytes')
    const sums = path.join(dist, 'SHA256SUMS')
    fs.writeFileSync(sums, `${digest(scoped)}  ${path.basename(scoped)}\n`)
    const run = spawnSync(process.execPath, ['-e', checksum, variant], { cwd: root, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    // Recompute every listed digest and report the packed assets no line covers.
    const unlisted = () => {
      const lines = fs.readFileSync(sums, 'utf8').trim().split('\n').filter(Boolean)
      const listed = new Map(lines.map(line => {
        const match = line.match(/^([0-9a-f]{64})  (.+)$/u)
        assert.ok(match, `not a sha256sum line: ${line}`)
        return [match[2], match[1]]
      }))
      for (const [name, value] of listed) {
        assert.equal(value, digest(path.join(dist, name)), `checksum does not describe ${name}`)
      }
      return fs.readdirSync(dist).filter(name => name.endsWith('.tgz') && !listed.has(name))
    }
    assert.deepEqual(unlisted(), [], 'the variant tarball has no checksum after the step')
    // Dropping the appended line makes the variant an asset with no recorded digest.
    const lines = fs.readFileSync(sums, 'utf8').trim().split('\n')
    assert.match(lines.pop(), new RegExp(`  ${path.basename(variant).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u'))
    fs.writeFileSync(sums, lines.join('\n') + '\n')
    assert.deepEqual(unlisted(), [path.basename(variant)])
  })
})

const VERSION = '1.2.3', TAG = 'v1.2.3'
const SCOPED = `wenaixi-dsh-ops-pure-${VERSION}.tgz`, BARE = `dsh-ops-pure-${VERSION}.tgz`
const workflowText = runOf(stepNamed('publish', 'Preflight published bytes') ?? {})
  .replaceAll('${{ steps.ver.outputs.version }}', VERSION)
  .replaceAll('${{ steps.ver.outputs.tag }}', TAG)
  .replaceAll('${{ github.repository }}', 'Wenaixi/dsh-ops-pure')
const releaseText = runOf(stepNamed('publish', 'Create or refresh GitHub Release') ?? {})
  .replaceAll('${{ steps.ver.outputs.version }}', VERSION)
  .replaceAll('${{ steps.ver.outputs.tag }}', TAG)
  .replaceAll('${{ github.repository }}', 'Wenaixi/dsh-ops-pure')

function distFixture(dist, files) {
  fs.mkdirSync(dist, { recursive: true })
  const lines = []
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dist, name), content)
    lines.push(`${createHash('sha256').update(content).digest('hex')}  ${name}`)
  }
  fs.writeFileSync(path.join(dist, 'SHA256SUMS'), `${lines.join('\n')}\n`)
}

function stubBinaries(root) {
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'npm'), [
    '#!/bin/bash',
    'printf "npm %s\\n" "$*" >> "$STUB_LOG"',
    'if [ "$1" = "view" ]; then',
    '  case "$2" in',
    `    "@wenaixi/dsh-ops-pure@${VERSION}") [ "${'$'}{STUB_SCOPED_PUBLISHED:-0}" = 1 ] && { echo ${VERSION}; exit 0; } || { echo "npm error code E404" >&2; exit 1; };;`,
    `    "dsh-ops-pure@${VERSION}") [ "${'$'}{STUB_BARE_PUBLISHED:-0}" = 1 ] && { echo ${VERSION}; exit 0; } || { echo "npm error code E404" >&2; exit 1; };;`,
    '    *) echo "npm error code E404" >&2; exit 1;;',
    '  esac',
    'fi',
    'if [ "$1" = "pack" ]; then',
    '  dest=""',
    '  for arg in "$@"; do',
    '    if [ "${prev:-}" = "--pack-destination" ]; then dest="$arg"; fi',
    '    prev="$arg"',
    '  done',
    '  if [ "${2#@}" != "$2" ]; then name="$STUB_SCOPED_TGZ"; else name="$STUB_BARE_TGZ"; fi',
    '  cp "$STUB_REGISTRY/$name" "$dest/$name"',
    '  echo "$name"',
    '  exit 0',
    'fi',
    'if [ "$1" = "publish" ]; then exit 0; fi',
    'exit 0',
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/bash',
    'printf "gh %s\\n" "$*" >> "$STUB_LOG"',
    'if [ "$1 $2" = "release view" ]; then [ "${STUB_RELEASE:-0}" = 1 ] && exit 0 || exit 1; fi',
    'if [ "$1 $2" = "release download" ]; then',
    '  dir=""',
    '  shift 2',
    '  while [ $# -gt 0 ]; do',
    '    if [ "$1" = "--dir" ]; then dir="$2"; shift 2; else shift; fi',
    '  done',
    '  if [ -n "${STUB_EXISTING:-}" ] && [ -d "$STUB_EXISTING" ]; then cp "$STUB_EXISTING"/* "$dir/"; fi',
    '  exit 0',
    'fi',
    'if [ "$1 $2" = "release upload" ] || [ "$1 $2" = "release create" ]; then exit 0; fi',
    'exit 0',
  ].join('\n') + '\n')
  for (const name of ['npm', 'gh']) fs.chmodSync(path.join(bin, name), 0o755)
  return bin
}

function shell(cwd, script, bin, env) {
  return spawnSync('bash', ['-c', script], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, String(value).replaceAll('\\', '/')])) },
  })
}

await test('stubbed npm and gh: a rebuilt tarball cannot publish over existing bytes', async () => {
  await withTempDir('pure-publish-stub-mismatch', async root => {
    const scripts = path.join(root, 'scripts')
    fs.mkdirSync(scripts)
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'scripts/publish-release-guard.mjs'), path.join(scripts, 'publish-release-guard.mjs'))
    const dist = path.join(root, 'dist-release')
    distFixture(dist, { [SCOPED]: 'rebuilt B scoped', [BARE]: 'rebuilt B bare' })
    const registry = path.join(root, 'registry')
    fs.mkdirSync(registry)
    fs.writeFileSync(path.join(registry, SCOPED), 'published A scoped')
    fs.writeFileSync(path.join(registry, BARE), 'published A bare')
    const bin = stubBinaries(root), log = path.join(root, 'calls.log')
    const result = shell(root, workflowText, bin, {
      STUB_LOG: log, STUB_REGISTRY: registry, STUB_SCOPED_TGZ: SCOPED, STUB_BARE_TGZ: BARE,
      STUB_SCOPED_PUBLISHED: '1', STUB_RELEASE: '0',
    })
    assert.notEqual(result.status, 0, `preflight must reject rebuilt B when A is published: ${result.stdout}\n${result.stderr}`)
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
    assert.match(calls, /^npm view @wenaixi\/dsh-ops-pure@1\.2\.3 version$/mu)
    assert.doesNotMatch(calls, /^npm publish/mu, 'a mismatch must stop before npm publish')
    assert.doesNotMatch(calls, /^gh release (upload|create)/mu, 'a mismatch must stop before any Release write')
  })
})

await test('stubbed npm and gh: matching bytes allow a verified missing asset upload and reject a stale one', async () => {
  await withTempDir('pure-publish-stub-match', async root => {
    const scripts = path.join(root, 'scripts')
    fs.mkdirSync(scripts)
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'scripts/publish-release-guard.mjs'), path.join(scripts, 'publish-release-guard.mjs'))
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'scripts/release-notes.mjs'), path.join(scripts, 'release-notes.mjs'))
    fs.mkdirSync(path.join(root, 'docs'))
    fs.writeFileSync(path.join(root, 'docs/CHANGELOG.md'), `## [${VERSION}] - 2026-12-21\n\nfixture notes\n`)
    const dist = path.join(root, 'dist-release')
    const files = { [SCOPED]: 'matching scoped A', [BARE]: 'matching bare A' }
    distFixture(dist, files)
    const registry = path.join(root, 'registry')
    fs.mkdirSync(registry)
    fs.writeFileSync(path.join(registry, SCOPED), files[SCOPED])
    const existing = path.join(root, 'existing')
    fs.mkdirSync(existing)
    fs.writeFileSync(path.join(existing, SCOPED), files[SCOPED])
    fs.copyFileSync(path.join(dist, 'SHA256SUMS'), path.join(existing, 'SHA256SUMS'))
    const bin = stubBinaries(root), log = path.join(root, 'calls.log')
    const env = {
      STUB_LOG: log, STUB_REGISTRY: registry, STUB_SCOPED_TGZ: SCOPED, STUB_BARE_TGZ: BARE,
      STUB_SCOPED_PUBLISHED: '1', STUB_BARE_PUBLISHED: '0', STUB_RELEASE: '1', STUB_EXISTING: existing,
    }
    const preflight = shell(root, workflowText, bin, env)
    assert.equal(preflight.status, 0, `matching existing bytes must pass preflight: ${preflight.stdout}\n${preflight.stderr}`)
    const releaseRun = shell(root, releaseText, bin, env)
    assert.equal(releaseRun.status, 0, `existing Release append must succeed: ${releaseRun.stdout}\n${releaseRun.stderr}`)
    const calls = fs.readFileSync(log, 'utf8')
    assert.match(calls, new RegExp(`^gh release upload ${TAG} dist-release/${BARE.replaceAll('.', '\\.')} -R Wenaixi/dsh-ops-pure$`, 'mu'),
      `only the missing verified asset may be uploaded, got:\n${calls}`)
    assert.doesNotMatch(calls, /^gh release create/mu)
    assert.doesNotMatch(calls, /--clobber/u)
    assert.ok(!calls.split('\n').some(line => line.startsWith(`gh release upload ${TAG}`) && line.includes(SCOPED)),
      'an existing matching asset must not be uploaded again')
    fs.copyFileSync(path.join(dist, BARE), path.join(existing, BARE))
    // 上传后已有 Release 资产与本地清单逐字节一致。
    assert.deepEqual(verifyReleaseAssets(dist, existing), [])
    // 旧资产摘要不一致时必须在预检失败，零 npm publish、零 Release 写入。
    fs.writeFileSync(path.join(existing, SCOPED), 'stale different bytes')
    const staleLog = path.join(root, 'stale.log')
    const stale = shell(root, workflowText, bin, { ...env, STUB_LOG: staleLog })
    assert.notEqual(stale.status, 0, 'a stale existing Release asset must fail preflight')
    const staleCalls = fs.existsSync(staleLog) ? fs.readFileSync(staleLog, 'utf8') : ''
    assert.doesNotMatch(staleCalls, /^npm publish/mu)
    assert.doesNotMatch(staleCalls, /^gh release (upload|create)/mu)
  })
})

await test('stubbed npm and gh: partial existing asset mismatch and bare-package published mismatch fail before upload', async () => {
  await withTempDir('pure-publish-stub-more', async root => {
    const scripts = path.join(root, 'scripts')
    fs.mkdirSync(scripts)
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'scripts/publish-release-guard.mjs'), path.join(scripts, 'publish-release-guard.mjs'))
    const dist = path.join(root, 'dist-release')
    distFixture(dist, { [SCOPED]: 'local scoped B', [BARE]: 'local bare B' })
    const bin = stubBinaries(root)

    // 已有 Release 只带一个旧摘要不一致的资产，且另一资产缺失：必须在预检失败且不补传。
    const existing = path.join(root, 'existing-partial')
    fs.mkdirSync(existing)
    fs.writeFileSync(path.join(existing, SCOPED), 'old scoped A')
    fs.copyFileSync(path.join(dist, 'SHA256SUMS'), path.join(existing, 'SHA256SUMS'))
    const partialLog = path.join(root, 'partial.log')
    const partial = shell(root, workflowText, bin, {
      STUB_LOG: partialLog, STUB_SCOPED_PUBLISHED: '0', STUB_BARE_PUBLISHED: '0',
      STUB_RELEASE: '1', STUB_EXISTING: existing,
    })
    assert.notEqual(partial.status, 0, 'a mismatched existing asset with another missing must fail preflight')
    const partialCalls = fs.existsSync(partialLog) ? fs.readFileSync(partialLog, 'utf8') : ''
    assert.doesNotMatch(partialCalls, /^npm publish/mu)
    assert.doesNotMatch(partialCalls, /^gh release (upload|create)/mu)

    // bare 包已发布字节与本地不同：即使 scoped 包一致也必须失败，且零发布/零上传。
    const registry = path.join(root, 'registry-bare-mismatch')
    fs.mkdirSync(registry)
    fs.writeFileSync(path.join(registry, SCOPED), 'local scoped B')
    fs.writeFileSync(path.join(registry, BARE), 'published bare A')
    const bareLog = path.join(root, 'bare.log')
    const bare = shell(root, workflowText, bin, {
      STUB_LOG: bareLog, STUB_REGISTRY: registry, STUB_SCOPED_TGZ: SCOPED, STUB_BARE_TGZ: BARE,
      STUB_SCOPED_PUBLISHED: '1', STUB_BARE_PUBLISHED: '1', STUB_RELEASE: '0',
    })
    assert.notEqual(bare.status, 0, 'a published bare tarball with different bytes must fail preflight')
    const bareCalls = fs.existsSync(bareLog) ? fs.readFileSync(bareLog, 'utf8') : ''
    assert.doesNotMatch(bareCalls, /^npm publish/mu)
    assert.doesNotMatch(bareCalls, /^gh release (upload|create)/mu)
  })
})

report('pure-publish-workflow')

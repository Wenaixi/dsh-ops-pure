/**
 * 双包名变体打包：以同一份源码生成另一个包名的 npm tarball。
 * 用法：node scripts/pack-variant.mjs <目标包名>
 * 产物：<临时目录>/<包名>-<版本>.tgz，脚本末行打印绝对路径。
 * 关键约束：cordis.patch.yml 的行 id/name 与客户端产物 id 必须等于安装后的包名，
 * 否则宿主拒绝注册或配置页静默消失。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const targetName = process.argv[2]
if (!targetName) { console.error('[pack-variant] 用法：node scripts/pack-variant.mjs <目标包名>'); process.exit(2) }
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const sourceName = manifest.name
const version = manifest.version
if (targetName === sourceName) { console.error('[pack-variant] 目标与当前包名相同，变体打包无意义'); process.exit(2) }

const staged = mkdtempSync(join(tmpdir(), 'dsh-ops-variant-'))
process.on('exit', () => rmSync(staged, { recursive: true, force: true }))
function stagePath(rel) {
  const src = join(root, rel)
  if (!existsSync(src)) return
  const dst = join(staged, rel)
  mkdirSync(dirname(dst), { recursive: true })
  cpSync(src, dst, { recursive: true, dereference: true })
}
for (const entry of [...(manifest.files ?? [])]) stagePath(entry.replace(/\/$/, ''))
for (const extra of ['package.json', 'cordis.patch.yml', 'dsh-plugin.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json']) stagePath(extra)
stagePath('scripts'); stagePath('src'); stagePath('bin')
const modules = join(root, 'node_modules')
if (existsSync(modules)) symlinkSync(modules, join(staged, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')

function rewriteJson(rel, fn) {
  const p = join(staged, rel)
  const j = JSON.parse(readFileSync(p, 'utf8')); fn(j)
  writeFileSync(p, JSON.stringify(j, null, 2) + '\n')
}
// 1) package.json name + lockfile mirror
// 源包标记 private 以防误发；变体是正式发布物，必须清掉，否则 npm 报 EPRIVATE。
rewriteJson('package.json', j => { j.name = targetName; delete j.private })
// 插件清单的 name 也必须等于包名：validate-manifest 会断言二者一致，
// 只改 package.json 会让变体包的清单身份停在源包名上。
if (existsSync(join(staged, 'dsh-plugin.json'))) rewriteJson('dsh-plugin.json', j => { j.name = targetName })
if (existsSync(join(staged, 'package-lock.json')))
  rewriteJson('package-lock.json', j => { j.name = targetName; if (j.packages?.['']) j.packages[''].name = targetName })
// 2) cordis.patch.yml row id/name
const patchPath = join(staged, 'cordis.patch.yml')
let patch = readFileSync(patchPath, 'utf8')
patch = patch.split(`id: '${sourceName}'`).join(`id: '${targetName}'`).split(`id: "${sourceName}"`).join(`id: "${targetName}"`)
patch = patch.split(`name: '${sourceName}'`).join(`name: '${targetName}'`).split(`name: "${sourceName}"`).join(`name: "${targetName}"`)
if (patch.includes(sourceName) && !patch.includes('dsh-ops.native')) { /* row strings replaced; native id intentionally kept */ }
writeFileSync(patchPath, patch)
// 3) client sources PACKAGE/ROW_ID + loader id via build inputs
for (const rel of ['src/index.ts', 'src/client/detail.tsx', 'src/client/row-schema.ts', 'scripts/lib/build/client.mjs']) {
  const p = join(staged, rel)
  if (!existsSync(p)) continue
  let s = readFileSync(p, 'utf8')
  s = s.split(sourceName).join(targetName)
  writeFileSync(p, s)
}
// 4) rebuild client + host artifacts in staged dir
execFileSync(process.execPath, [join(staged, 'scripts', 'build.mjs')], { cwd: staged, stdio: 'inherit' })
// 4b) self-check: the staged manifest must pass the same gate the source package runs,
//     which asserts dsh-plugin.json name/version/license against package.json
execFileSync(process.execPath, [join(staged, 'scripts', 'validate-manifest.mjs')], { cwd: staged, stdio: 'inherit' })
// 5) self-check: patch row + client loader id must equal target
const stagedPatch = readFileSync(patchPath, 'utf8')
if (!stagedPatch.includes(`id: '${targetName}'`) && !stagedPatch.includes(`id: "${targetName}"`)) { console.error('[pack-variant] FAIL: patch row id not rewritten'); process.exit(1) }
const clientJs = readFileSync(join(staged, 'lib', 'client.js'), 'utf8')
const loaderId = clientJs.match(/__ModuleLoader__\.load\(\{id:\s*(['"])(.*?)\1/)?.[2]
if (loaderId !== targetName) { console.error(`[pack-variant] FAIL: client loader id=${loaderId} expected ${targetName}`); process.exit(1) }
const outDir = join(staged, '..', `dsh-ops-variant-out-${version}`)
mkdirSync(outDir, { recursive: true })
const packed = execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', outDir], { cwd: staged, encoding: 'utf8', shell: true }).trim().split('\n').pop()
const tarball = join(outDir, packed)
if (!existsSync(tarball)) { console.error('[pack-variant] FAIL: tarball missing'); process.exit(1) }
// npm records 0644 for every file it packs on Windows, and a POSIX install of a
// variant would then refuse to spawn the native worker (src/execution/runtime.ts
// rejects a non-executable worker). CI stages all four runtimes before packing,
// so repair and verify the Unix worker modes exactly as the main package's pack
// step does. A local checkout may carry no Unix runtime; then there is nothing
// to repair and the release gate never sees such a tarball.
const unixWorkers = ['linux-x64', 'darwin-arm64', 'darwin-x64']
  .map(platform => join(staged, 'runtime', platform, 'dsh-ops-worker'))
if (unixWorkers.every(file => existsSync(file))) {
  const { fixUnixWorkerModes, checkUnixWorkerModes } = await import('./lib/build/tar-modes.js')
  await fixUnixWorkerModes(tarball)
  await checkUnixWorkerModes(tarball)
} else {
  console.log('[pack-variant] Unix runtimes not staged; skipping Unix worker mode repair')
}
console.log(tarball)

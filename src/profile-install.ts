/** Profile operations delegate to the official CLI instead of reimplementing its locks and rollback. */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { dshHome } from './paths.js'
import { packageIdentity } from './package-manifest.js'
import { CLI_NAME } from './cli-name.js'
import { PLATFORMS } from './execution/runtime.js'

/**
 * Architectures this fork will run its profile commands on.
 *
 * Upstream refused anything but `win32-x64`. The commands below only drive the
 * official DSH CLI and a package manager, both of which are platform neutral;
 * the native payloads are a separate question with their own gate in
 * `lib/execution/runtime.js`.
 */
const SUPPORTED_TARGETS: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = Object.freeze({ win32: ['x64'], linux: ['x64'], darwin: ['arm64', 'x64'] })

/**
 * Where each platform's desktop application keeps its own CLI.
 *
 * The desktop profile is Electron-owned: an ordinary `dsh` refuses to manage it,
 * so the carrier's bundled launcher is the only supported entry point.
 */
function desktopCliCandidates(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(home, 'AppData/Local')
    return [path.join(local, 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd')]
  }
  if (platform === 'darwin') {
    return [
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      path.join(home, 'Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'),
    ]
  }
  return []
}

export type ProfileOperation = 'install' | 'uninstall' | 'status'
export interface ProfileCommandOptions { profile?: string; dshCli?: string; dryRun?: boolean }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function readManifest(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!record(value)) throw new Error(`Invalid package manifest: ${file}`)
  return value
}

/** Static checks only: probing a candidate by running it would make dry-run execute user code. */
function cliFileAvailable(file: string, script = false): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false
    fs.accessSync(file, script ? fs.constants.R_OK : process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
    return true
  } catch { return false }
}

function preflightCli(command: string, entry?: string): string {
  const windows = process.platform === 'win32'
  // 只接受绝对路径：裸名、相对路径与 PATH 搜索会被当前目录同名的 dsh.cmd 劫持。
  if (!path.isAbsolute(command)) {
    throw new Error(`Official CLI must be an absolute path: ${command}. Pass --dsh-cli <absolute path> to an available DSH CLI.`)
  }
  const extensions = windows && !path.extname(command)
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : ['']
  const candidates = windows && extensions[0] !== ''
    ? [...extensions.map(extension => command + extension), command]
    : [command]
  const resolved = candidates.find(file => cliFileAvailable(file))
  if (!resolved) throw new Error(`Official CLI not found or not executable: ${command}. Pass --dsh-cli <path> to an available DSH CLI.`)
  if (windows && /\.(cmd|bat)$/i.test(resolved) && /["\r\n&|<>^%!]/.test(resolved)) {
    throw new Error('Unsafe CLI path; use a path without cmd metacharacters.')
  }
  // A CLI found through @deepseek-ai/dsh runs under Node, so its bin needs read access, not +x.
  if (entry !== undefined && !cliFileAvailable(entry, true)) throw new Error(`Official CLI entry point is missing or unreadable: ${entry}. Repair the DSH installation or pass --dsh-cli <path>.`)
  return resolved
}

/**
 * Quote one argument for the `cmd.exe /s /c` line a `.cmd` launcher needs.
 *
 * `windowsVerbatimArguments` hands the line to `cmd` untouched, so nothing else escapes it: an
 * argument carrying `&` or `|` becomes a second command, and one carrying a space splits in two.
 * Quoting fixes the first parse. It cannot reach the second one — a `.cmd` launcher expands `%*`
 * onto its own command line — where `&`, `|`, `<`, `>` and `!` separate again, and `%` expands even
 * inside quotes. So this refuses everything `preflightCli` refuses for a launcher path, minus `^`:
 * that one is a version-range character (`dsh-ops@^1.0.0`) and stays literal inside quotes, which
 * the profile-temp suite pins on both sides.
 * @param value - one argv element for the official CLI.
 * @returns the value wrapped in quotes.
 */
function quoteCliArg(value: string): string {
  if (/["\r\n&|<>%!]/.test(value)) throw new Error(`The official CLI cannot receive an argument containing a quote, a newline, % or a cmd metacharacter: ${JSON.stringify(value)}`)
  // cmd preserves these slashes; the Node CLI's Windows argv parser pairs them before the
  // closing quote. Double only the trailing run so the launcher delivers the original bytes.
  return `"${value.replace(/\\+$/, slashes => slashes + slashes)}"`
}

export function profileCommand(operation: ProfileOperation, { profile, dshCli, dryRun = false }: ProfileCommandOptions): number {
  if (!(SUPPORTED_TARGETS[process.platform] ?? []).includes(process.arch)) throw new Error(`Supported targets: ${PLATFORMS.join(', ')}; unsupported host ${process.platform}-${process.arch}.`)
  const aliases = { desktop: 'desktop', web: 'web', tui: 'dsh-tui', 'dsh-tui': 'dsh-tui' }
  if (profile !== 'desktop' && profile !== 'web' && profile !== 'tui' && profile !== 'dsh-tui') throw new Error('Explicit --profile desktop|web|tui is required (tui maps to dsh-tui).')
  const target = aliases[profile]
  const directory = path.join(dshHome(), 'profiles', target)
  if (!fs.existsSync(path.join(directory, 'package.json'))) throw new Error(`Initialize the target DSH application/profile first: ${directory}`)
  // The profile keys its dependency and bundle entry by this package's installed
  // name, so the manifest - not a pre-rename literal - decides what is queried,
  // installed and removed. DSH_OPS_INSTALL_SPEC still overrides the add spec.
  const { name: packageName, version } = packageIdentity()
  if (operation === 'status') {
    const manifest = readManifest(path.join(directory, 'package.json'))
    const dependencies = record(manifest.dependencies) ? manifest.dependencies : undefined
    const dsh = record(manifest.dsh) ? manifest.dsh : undefined
    const profileManifest = record(dsh?.profile) ? dsh.profile : undefined
    const bundles = profileManifest?.bundles ?? []
    if (!Array.isArray(bundles) && typeof bundles !== 'string') throw new Error('Invalid profile bundles: expected an array.')
    console.log(JSON.stringify({ profile: target, directory, dependency: dependencies?.[packageName] ?? null, enabled: bundles.includes(packageName) }, null, 2))
    return 0
  }
  const args = ['plugin', '--profile', target, operation === 'install' ? 'add' : 'remove',
    operation === 'install' ? (process.env.DSH_OPS_INSTALL_SPEC ?? `${packageName}@${version}`) : packageName]
  let command = dshCli ?? process.env.DSH_OPS_DSH_CLI
  let prefix: string[] = []
  if (!command && target === 'desktop') {
    command = desktopCliCandidates().find(file => fs.existsSync(file))
    if (!command) throw new Error('Desktop requires its own CLI. Pass --dsh-cli <installation>/resources/runtime/cli/bin/dsh; ordinary dsh cannot manage desktop.')
  }
  if (!command) {
    const globalNpm = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm/node_modules/_anchor.json') : undefined
    for (const anchor of [path.join(directory, 'package.json'), path.join(dshHome(), 'package.json'), globalNpm].filter((anchor): anchor is string => typeof anchor === 'string')) {
      try {
        const require = createRequire(anchor)
        const file = require.resolve('@deepseek-ai/dsh/package.json')
        const manifest = readManifest(file)
        const bin = typeof manifest.bin === 'string' ? manifest.bin : record(manifest.bin) ? manifest.bin.dsh : undefined
        if (typeof bin === 'string' && bin) { command = process.execPath; prefix = [path.resolve(path.dirname(file), bin)]; break }
      } catch {}
    }
    if (!command) {
      if (process.platform === 'win32') {
        command = desktopCliCandidates().find(file => fs.existsSync(file))
      } else {
        // POSIX 上没有 dsh.cmd/cmd.exe：未显式传 --dsh-cli 时从 PATH 找到可执行的 dsh，
        // 转为绝对路径后再交给 preflightCli；显式裸名仍拒绝，避免当前目录劫持。
        const searchPath = (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter).filter(Boolean)
        command = searchPath.map(directory => path.resolve(directory, 'dsh')).find(file => cliFileAvailable(file))
      }
      if (!command) throw new Error('Official CLI not found. Pass --dsh-cli <absolute path> to an available DSH CLI.')
    }
  }
  command = preflightCli(command, prefix[0])
  // Built before the dry-run return so a preview refuses exactly what a run refuses. `command` is
  // already checked by `preflightCli`; only its quotes are added here. `prefix` travels with `args`
  // so the line and the printed command cannot disagree: a launcher reached through a Node entry
  // point would otherwise drop the entry silently.
  const launcherLine = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    ? `"${quoteCliArg(command)} ${[...prefix, ...args].map(quoteCliArg).join(' ')}"`
    : undefined
  console.log(`Target: ${target} (${directory})`)
  console.log(`Official CLI: ${command}; ${[...prefix, ...args].join(' ')}`)
  if (dryRun) return 0
  let result
  if (launcherLine !== undefined) {
    // `verbatim` means this line reaches `cmd` exactly as written: every argument is quoted here
    // or not at all, and `quoteCliArg` has already refused what quoting cannot carry.
    result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', launcherLine], { stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: true,
      env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } })
  } else result = spawnSync(command, [...prefix, ...args], { stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) return result.status ?? 1
  console.log(operation === 'install'
    ? `Installed through the official profile manager. Reload/restart the target application if needed. On Windows the pinned Bash payload ships as an optional dependency; run ${CLI_NAME} bash-runtime install to repair a missing payload. No postinstall downloads.`
    : 'Removed through the official profile manager, including its runtime dependency references. Package-manager shared caches are not deleted.')
  return 0
}

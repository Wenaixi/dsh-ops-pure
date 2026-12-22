/**
 * Credential locations the file tools refuse to touch.
 *
 * DSH's own filesystem layer does not fence these paths, so a tool that can
 * access any OS-readable file could hand a model the operator's API tokens and
 * private keys. The plugin's file surface is narrower than a general reader on
 * purpose: it is a repository tool, and none of its jobs need a credential file.
 *
 * The fence is on the PATH, not on one direction of access. A credential
 * location is refused as a read (a single path, a batch operation root, and every
 * child of a recursion), a write/edit/replace/remove target, or a copy/move
 * destination, including under danger-full-access. The key remains named
 * `denyCredentialReads` for compatibility: only its name is read-only.
 *
 * @module dsh-ops/credential-policy
 */
import fs from 'node:fs'
import path from 'node:path'

/** Environment variable naming extra denied paths, separated by the platform delimiter. */
export const DENY_ENV = 'DSH_OPS_DENY_READ'

export interface CredentialOptions { home?: string; env?: NodeJS.ProcessEnv }
export type CredentialVerdict = { denied: true; matched: string } | { denied: false }

/**
 * Credential files and directories, as path suffixes below the user's home.
 *
 * A suffix is matched on whole path components, case-insensitively, so
 * `~/.ssh/id_ed25519` is denied by `~/.ssh` and a file merely named
 * `ssh-notes.txt` is not.
 * @type {readonly string[]}
 */
export const CREDENTIAL_SUFFIXES = Object.freeze([
  '.ssh',
  '.aws',
  '.azure',
  '.config/gcloud',
  '.kube',
  '.docker/config.json',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.dsh/.credentials.yaml',
  '.dsh/.credentials.yml',
  '.gnupg',
  '.password-store',
  '.config/gh',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.vault-token',
  '.pgpass',
  '.local/share/keyrings',
  '.config/op',
])

/** The subset of the list that names a directory, used to skip traversals. */
const CREDENTIAL_DIR_SUFFIXES = Object.freeze([
  '.ssh',
  '.aws',
  '.azure',
  '.config/gcloud',
  '.kube',
  '.gnupg',
  '.password-store',
  '.config/gh',
  '.local/share/keyrings',
  '.config/op',
])

/** Components that name a private key or a credential store wherever they live. */
const CREDENTIAL_NAMES = Object.freeze([
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
  /(^|\/)[^/]*credentials[^/]*\.(json|ya?ml|ini|toml)$/i,
  /(^|\/)service-account[^/]*\.json$/i,
  /(^|\/)\.env(\.|$)/i,
])

/**
 * The home directory credential suffixes are resolved against.
 *
 * On Windows the native variable is `USERPROFILE`: an MSYS-style `HOME`
 * (`/c/Users/name`) is not a native path, and `path.resolve` anchors it to the
 * current drive, which silently disables every suffix root. `HOME` stays first
 * on POSIX, and remains the fallback on Windows.
 * @param {NodeJS.ProcessEnv} env - the environment to read.
 * @param {NodeJS.Platform} platform - the host platform.
 * @returns {string|undefined} the home directory, when either variable is usable.
 */
export function resolveHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const usable = (value: string | undefined): value is string => typeof value === 'string' && value !== ''
  const { HOME, USERPROFILE } = env ?? {}
  if (platform === 'win32') return usable(USERPROFILE) ? USERPROFILE : usable(HOME) ? HOME : undefined
  return usable(HOME) ? HOME : usable(USERPROFILE) ? USERPROFILE : undefined
}

/** Extra suffixes from the environment, resolved once per call so a deployment can add its own. */
function configuredSuffixes(env: NodeJS.ProcessEnv): string[] {
  const raw = env?.[DENY_ENV]
  if (typeof raw !== 'string' || raw.trim() === '') return []
  return raw.split(path.delimiter).map(entry => entry.trim()).filter(entry => entry !== '')
}

/**
 * The extra denied locations from the environment, as `[comparisonForm, label]` pairs.
 *
 * An absolute entry is used as written; a relative one is resolved below the home.
 * Absolute entries work without a home. Labels stay internal and are never included in refusals.
 * @param {NodeJS.ProcessEnv} env - the environment to read.
 * @param {string|undefined} resolvedHome - the home directory for relative entries.
 * @returns {Array<[string, string]>} the comparison form and the entry as written.
 */
function configuredRoots(env: NodeJS.ProcessEnv, resolvedHome: string | undefined): Array<[string, string]> {
  const roots: Array<[string, string]> = []
  for (const entry of configuredSuffixes(env)) {
    if (path.isAbsolute(entry)) { roots.push([canonical(entry), entry]); continue }
    if (typeof resolvedHome === 'string' && resolvedHome !== '') roots.push([canonical(path.join(resolvedHome, entry)), entry])
  }
  return roots
}

/**
 * Canonicalize a path for comparison: absolute, symlink-resolved where it
 * exists, and separator-normalized. A path that cannot be resolved is compared
 * as written, so a missing target is still matched by suffix.
 * @param {string} value - the path.
 * @returns {string} the comparison form.
 */
function canonical(value: string): string {
  let resolved = path.resolve(value)
  try { resolved = fs.realpathSync.native(resolved) } catch {
    // Resolve the nearest existing parent too: a missing leaf below an 8.3
    // spelling must still compare against the canonical long credential root.
    const parent = path.dirname(resolved)
    if (parent !== resolved) resolved = path.join(canonical(parent), path.basename(resolved))
  }
  return resolved.split(path.sep).join('/')
}

/** 归一化 POSIX 绝对路径，消去空段、点段与可回退的上级段。 */
function normalizePosix(value: string): string {
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/**
 * 提取 WSL UNC 重定向器或 Linux 绝对路径对应的 Linux 路径。
 *
 * 大小写、正反斜杠、`\\?\UNC\` 前缀和重复分隔符都在这里归一；普通 UNC 共享
 * 返回 undefined，不进入 Linux home 凭据判断。
 */
function linuxPathOf(value: string): string | undefined {
  let text = value.replaceAll('\\', '/')
  if (/^\/\/\?\/UNC\//i.test(text)) text = `//${text.slice(8)}`
  else if (text.startsWith('//?/')) text = text.slice(4)
  if (text.startsWith('/') && !text.startsWith('//')) return normalizePosix(text)
  const unc = /^\/\/(?:wsl\.localhost|wsl\$)\/(.*)$/i.exec(text)
  if (unc === null) return undefined
  const parts = unc[1].split('/').filter(part => part !== '')
  if (parts.length === 0) return undefined
  parts.shift()
  return normalizePosix(`/${parts.join('/')}`)
}

/** Linux home 下的凭据后缀判定，沿用与 Windows home 相同的后缀表。 */
function linuxHomeCredential(linux: string): string | undefined {
  const lower = linux.toLowerCase()
  let relative: string | undefined
  if (lower.startsWith('/root/')) relative = lower.slice('/root/'.length)
  else if (lower.startsWith('/home/')) {
    const rest = lower.slice('/home/'.length)
    const slash = rest.indexOf('/')
    if (slash <= 0) return undefined
    const user = rest.slice(0, slash)
    if (user === '.' || user === '..') return undefined
    relative = rest.slice(slash + 1)
  }
  if (relative === undefined) return undefined
  for (const suffix of CREDENTIAL_SUFFIXES) {
    const root = suffix.toLowerCase()
    if (relative === root || relative.startsWith(`${root}/`)) return suffix
  }
  return undefined
}

/**
 * 从已知 Linux/WSL UNC 路径推导可确认用户的 Linux home 凭据根。
 *
 * 只识别 `/home/<user>/...` 与 `/root/...`；不猜测 `/home/*` 全体，也不冻结
 * 整个 Linux home。供 WSL 委托在传给 Linux worker 前追加 deny_roots。
 */
export function linuxCredentialRoots(candidates: readonly string[]): string[] {
  const homes = new Set<string>()
  for (const candidate of candidates) {
    const linux = linuxPathOf(candidate)
    if (linux === undefined) continue
    if (linux === '/root' || linux.startsWith('/root/')) homes.add('/root')
    else if (linux.startsWith('/home/')) {
      const rest = linux.slice('/home/'.length)
      const slash = rest.indexOf('/')
      const user = slash === -1 ? rest : rest.slice(0, slash)
      if (user !== '' && user !== '.' && user !== '..') homes.add(`/home/${user}`)
    }
  }
  const roots = new Set<string>()
  for (const home of homes) {
    for (const suffix of CREDENTIAL_SUFFIXES) roots.add(`${home}/${suffix}`)
  }
  return [...roots]
}

/**
 * Whether one absolute path is inside a denied credential location.
 *
 * @param {string} candidate - the absolute path to test.
 * @param {object} [options] - comparison inputs.
 * @param {string} [options.home] - the home directory to resolve suffixes against.
 * @param {NodeJS.ProcessEnv} [options.env] - the environment to read extra entries from.
 * @returns {{denied: true, matched: string}|{denied: false}} the verdict and the suffix that matched.
 */
export function credentialPath(candidate: unknown, { home, env = process.env }: CredentialOptions = {}): CredentialVerdict {
  if (typeof candidate !== 'string' || candidate === '') return { denied: false }
  const target = canonical(candidate)
  const roots: Array<[string, string]> = []
  const resolvedHome = home ?? resolveHome(env)
  if (typeof resolvedHome === 'string' && resolvedHome !== '') {
    for (const suffix of CREDENTIAL_SUFFIXES) roots.push([canonical(path.join(resolvedHome, suffix)), suffix])
  }
  roots.push(...configuredRoots(env, resolvedHome))
  for (const [root, suffix] of roots) {
    const comparableTarget = target.toLowerCase()
    const comparableRoot = root.toLowerCase()
    if (comparableTarget === comparableRoot || comparableTarget.startsWith(`${comparableRoot}/`)) return { denied: true, matched: suffix }
  }
  const linux = linuxPathOf(candidate)
  if (linux !== undefined) {
    const matched = linuxHomeCredential(linux)
    if (matched !== undefined) return { denied: true, matched }
    for (const pattern of CREDENTIAL_NAMES) {
      if (pattern.test(linux)) return { denied: true, matched: String(pattern) }
    }
  }
  for (const pattern of CREDENTIAL_NAMES) {
    if (pattern.test(target)) return { denied: true, matched: String(pattern) }
  }
  return { denied: false }
}

export type CredentialDestinationVerdict = { denied: false } | { denied: true; target: string; matched: string }

/** 将 copy/move 目标规范成绝对路径；非法/缺失值留给原有参数校验报错。 */
function destinationTarget(raw: unknown, root: string): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) return undefined
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw)
}

/**
 * 共享的 copy/move 目标列表。单文件工具以 cwd 解析 `to`；batch 以所选
 * operationRoot 解析每个 copy/move 的 `to`（不依赖 native worker 或 spawn）。
 */
export function credentialDestinationTargets(tool: string, args: unknown, cwd: string, root: string = cwd): string[] {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return []
  const value = args as Record<string, unknown>
  if (tool === 'copy' || tool === 'move') {
    const target = destinationTarget(value.to, cwd)
    return target === undefined ? [] : [target]
  }
  if (tool !== 'batch' || !Array.isArray(value.operations)) return []
  const targets: string[] = []
  for (const entry of value.operations) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const operation = entry as Record<string, unknown>
    if (operation.op !== 'copy' && operation.op !== 'move') continue
    const target = destinationTarget(operation.to, root)
    if (target !== undefined) targets.push(target)
  }
  return targets
}

/**
 * files/jobs 共用的目标凭据判定出口。遇到任一敏感目标即 fail-closed 返回拒绝，
 * 普通目标返回 `{denied:false}`；不修改策略表、不放宽围栏。
 */
export function credentialDestinationVerdict(tool: string, args: unknown, cwd: string, root: string = cwd): CredentialDestinationVerdict {
  for (const target of credentialDestinationTargets(tool, args, cwd, root)) {
    const verdict = credentialPath(target)
    if (verdict.denied) return { denied: true, target, matched: verdict.matched }
  }
  return { denied: false }
}

/**
 * The credential locations as absolute directories, for a caller that wants to
 * skip them during a traversal rather than refuse one path.
 *
 * Only the directory-shaped suffixes are returned: a file such as `.npmrc` is
 * not a root to walk around, and skipping its parent would hide the whole home
 * directory.
 * @param {object} [options] - the same inputs as {@link credentialPath}.
 * @returns {string[]} the absolute directories, deduplicated.
 */
export function credentialRoots({ home, env = process.env }: CredentialOptions = {}): string[] {
  const resolvedHome = home ?? resolveHome(env)
  const roots = new Set<string>()
  if (typeof resolvedHome === 'string' && resolvedHome !== '') {
    for (const suffix of CREDENTIAL_SUFFIXES) roots.add(canonical(path.join(resolvedHome, suffix)))
  }
  for (const [root] of configuredRoots(env, resolvedHome)) roots.add(root)
  return [...roots]
}

/**
 * The refusal a denied operation reports. The wording names the fence and the way
 * out, because "denied" without either invites a retry loop, and it names both
 * directions: a caller stopped from writing must not read the message as "reads
 * are fenced" (#204 P4).
 * Denied paths and matching rules are intentionally absent: either can reveal a real parent path.
 * @param {string} _candidate - ignored; retained for internal call compatibility.
 * @param {string} _matched - ignored; the refusal does not disclose the matching rule.
 * @returns {{code: string, message: string, nextAction: string}} the refusal.
 */
export function credentialRefusal(_candidate: string, _matched: string) {
  return {
    code: 'POLICY_DENIED',
    message: 'The requested path is inside a credential location; the dsh-ops file tools neither read nor write credentials: reads, writes, copy/move destinations, replace targets and removal are refused.',
    nextAction: 'Use a path inside the workspace. An operator who really needs this path can add it to '
      + `${DENY_ENV} (which only widens the list) or disable the fence with denyCredentialReads: false.`,
  }
}

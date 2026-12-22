/** Resolve and confine every invocation using the current session authority. */
import path from 'node:path'
import fs from 'node:fs'
import { sameAuthority } from '../authority-paths.js'
import type { ConfinedArgv } from '../adapter/dsh/types.js'
import type { ShellContext, ShellCall, ShellPolicy, ExecutionOptions, ShellExecution, ShellResult } from './types.js'
import { bashToolDefinition, withBashStatus } from './tool.js'
import { confinedBash } from '../bash-ipc.js'
import { executorUnavailableMessage } from '../bash-runtime-failure.js'
import { prepareWorkspace } from '../workspace-preparation.js'
import { executionRestriction } from '../permissions.js'
import { isNiubashExecutable, prepareNiubash } from '../niubash/runtime.js'

/** 截断 stderr 时合并 spill 有界头部与可见尾部，统一得出 sandbox 判定。 */
export function projectSessionBashResult(value: ShellResult, confinement: ConfinedArgv | undefined, policy: ShellPolicy): ShellResult {
  // 截断时内存里只有尾部；判定签名仍需有界读取 spill 头部（仅常规文件、首 64 KiB，失败降级）。
  const stderrField = value.stderr as { text?: string; truncated?: boolean; spillPath?: string } | undefined
  let head = ''
  if (stderrField?.truncated === true && typeof stderrField.spillPath === 'string') {
    let fd: number | undefined
    try {
      const link = fs.lstatSync(stderrField.spillPath)
      if (link.isFile() && !link.isSymbolicLink()) {
        fd = fs.openSync(stderrField.spillPath, fs.constants.O_RDONLY | ((fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0))
        const info = fs.fstatSync(fd)
        if (info.isFile()) {
          const buffer = Buffer.alloc(Math.min(64 * 1024, info.size))
          let offset = 0
          while (offset < buffer.length) {
            const read = fs.readSync(fd, buffer, offset, buffer.length - offset, offset)
            if (read <= 0) break
            offset += read
          }
          head = buffer.subarray(0, offset).toString('utf8')
        }
      }
    } catch { /* spill 缺失或不可读时只匹配可见尾部 */ } finally {
      if (fd !== undefined) try { fs.closeSync(fd) } catch { /* 关闭失败不得影响结果判定 */ }
    }
  }
  const stderr = `${head ? head + '\n' : ''}${stderrField?.text ?? ''}\n${value.error ?? ''}`
  const runnerFailed = value.exitCode !== 0 && confinement?.runnerFailureRules?.some(rule =>
    (!rule.allowedExitCodes || (value.exitCode != null && rule.allowedExitCodes.includes(value.exitCode))) &&
    stderr.split(/\r?\n/).filter(line => !rule.informationalLines?.some(info => info.toLowerCase() === line.toLowerCase()))
      .some(line => rule.fatalSignatures?.some(signature => line.toLowerCase().includes(signature.toLowerCase()))))
  // msys-2.0.dll reports a shared-section conflict as "CreateFileMapping %W, %E."
  // without any "fatal error" prefix: an unrestricted MSYS process created the per-user
  // section first with no restricted-logon ACE, so the restricted token cannot reopen it (#409).
  const unavailable = runnerFailed || /couldn't create signal pipe|createfilemapping\b.*win32 error|fatal error.*win32 error|sandbox_unavailable/i.test(stderr)
  const denied = !unavailable && value.exitCode !== 0 && confinement?.denialSignatures?.some(signature => stderr.toLowerCase().includes(signature.toLowerCase()))
  return withBashStatus({ ...value,
    ...(unavailable ? { error: 'EXECUTOR_UNAVAILABLE: the sandbox runtime failed before the command ran; this is not a user authorization denial. Restore the runtime or confinement provider; changing the DSH selector is not a repair. Do not bypass confinement.' } : {}),
    ...(denied ? { restriction: executionRestriction('command file effects') } : {}),
    sandbox: { mode: policy.mode, denied: denied === true,
      ...(confinement ? { enforcement: confinement.enforcement } : {}), ...(unavailable ? { runnerFailed: true } : {}) },
  })
}

export function startSessionBash({ ctx, bash, active }: { ctx: ShellContext; bash: { file: string; source: string }; active(): boolean },
  args: Record<string, unknown>, exec: ShellCall, standing: ShellPolicy, policy: ShellPolicy, dshEnv: NodeJS.ProcessEnv, options: ExecutionOptions): ShellExecution {
  if (!exec.agent?.session) throw new Error('EXECUTOR_UNAVAILABLE: an authoritative session is required.')
  const session = exec.agent.session
  const assertAuthority = () => {
    const current = ctx.get('sandboxPolicy')?.resolve({ session })
    if (!active() || !current || !sameAuthority(current, standing)) {
      throw new Error('AUTHORITY_CHANGED: session authority changed before execution; no command executed. Read the current policy before another call.')
    }
  }
  assertAuthority()
  if (!path.isAbsolute(bash.file)) throw new Error('EXECUTOR_UNAVAILABLE: Bash requires a resolved absolute executable path; configure an absolute bashPath. No command executed.')
  const native = process.platform === 'win32' && isNiubashExecutable(bash.file)
  const env = { ...dshEnv }
  let confinement: ConfinedArgv | undefined
  const definition = bashToolDefinition({ file: bash.file, source: bash.source,
    env, subprocess: ctx.get('subprocess'),
    prepareArgv: async (argv: string[], signal: AbortSignal) => {
      signal.throwIfAborted()
      assertAuthority()
      try {
        const runtime = native ? await prepareNiubash(bash.file, dshEnv.PATH ?? dshEnv.Path ?? process.env.PATH, signal,
          { workspaceRoot: typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : undefined, mode: policy.mode })
          : policy.mode === 'danger-full-access' ? { file: bash.file } : confinedBash(bash.file, { source: bash.source, workspaceRoot: typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : undefined })
        if (native) for (const key of Object.keys(env)) if (['PATH', 'NIU_ROOT', 'WINUXCMD_PATH', 'NIU_SKIP_WINUXCMD_ACTIVATION'].includes(key.toUpperCase())) delete env[key]
        Object.assign(env, native ? runtime.env : { ...runtime.env, ...dshEnv })
        argv[0] = runtime.file
      } catch (error) { throw new Error(executorUnavailableMessage(error)) }
      signal.throwIfAborted()
      await prepareWorkspace(policy)
      signal.throwIfAborted()
      if (policy.mode !== 'danger-full-access') {
        const sandbox = ctx.get('sandbox')
        if (!sandbox?.confine) throw new Error('SANDBOX_UNAVAILABLE: confinement is unavailable; no command executed.')
        confinement = await sandbox.confine(argv, { ...policy, mode: policy.mode }, signal)
        if (!['full', 'partial'].includes(confinement?.enforcement) || !confinement.argv?.length) throw new Error('SANDBOX_UNAVAILABLE: invalid confinement result; no command executed.')
      }
      signal.throwIfAborted()
      assertAuthority()
      return confinement?.argv ?? argv
    },
    projectResult: (value: ShellResult) => projectSessionBashResult(value, confinement, policy),
  })
  return definition.start(args, exec, options)
}

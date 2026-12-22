import fs from 'node:fs'
import path from 'node:path'
import { bashToolDefinition } from '../lib/shells.js'
import { projectSessionBashResult } from '../lib/shells/session-execution.js'
import { assert, report, test, withTempDir } from './lib/harness.mjs'

const empty = { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }

await test('one execution handle shares settlement and independent output observers', async () => {
  const finished = Promise.withResolvers()
  let spawned = 0
  const definition = bashToolDefinition({ file: process.execPath, source: 'config', subprocess: {
    spawn() {
      spawned++
      return { done: finished.promise, collected: {
        stdout: { readFrom: offset => ({ text: 'hello'.slice(offset), nextOffset: 5, lossy: false }) }, stderr: empty,
      } }
    },
  } })
  const execution = definition.start({ command: 'echo hello' })
  assert.equal(execution.observed.stdout.readFrom(0).text, 'hello')
  assert.equal(execution.observed.stdout.readFrom(2).text, 'llo')
  assert.equal(execution.observed.stdout.readFrom(0).text, 'hello')
  assert.equal(execution.result(), execution.result())
  finished.resolve({ exitCode: 0, signal: null })
  await execution.done
  assert.equal(execution.status, 'completed')
  assert.equal((await execution.result()).stdout.text, 'hello')
  assert.equal(spawned, 1)
})

await test('cancellation settles pending preparation and a late provider never spawns', async () => {
  const preparation = Promise.withResolvers()
  let spawned = 0
  const definition = bashToolDefinition({ file: process.execPath, source: 'config',
    prepareArgv: () => preparation.promise, subprocess: { spawn() { spawned++; throw new Error('unexpected spawn') } },
  })
  const execution = definition.start({ command: 'true' }, {}, { onExpiry: 'none' })
  execution.kill('job cancelled during preparation')
  const value = await execution.result()
  assert.equal(value.cancelled, true)
  assert.equal(value.timedOut, false)
  preparation.resolve([process.execPath, '-c', 'true'])
  await Promise.resolve()
  assert.equal(spawned, 0)
  assert.equal(execution.status, 'killed')
})

await test('job-owned execution has no deadline and retains its cancellation signal', async () => {
  const finished = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  const definition = bashToolDefinition({ file: process.execPath, source: 'config', subprocess: {
    spawn(spec) {
      spec.signal.addEventListener('abort', () => { aborted.resolve(); finished.resolve({ exitCode: null, signal: 'SIGTERM' }) })
      return { done: finished.promise, collected: { stdout: empty, stderr: empty } }
    },
  } })
  const execution = definition.start({ command: 'true', timeoutMs: 1 }, {}, { onExpiry: 'none' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(execution.status, 'running')
  execution.kill('stop job')
  await aborted.promise
  const value = await execution.result()
  assert.equal(value.timedOut, false)
  assert.equal(value.cancelled, true)
})

await test('the first stop cause wins when timeout and caller cancellation race', async () => {
  const timeout = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const caller = new AbortController()
  const definition = bashToolDefinition({ file: process.execPath, source: 'config', subprocess: {
    spawn(spec) {
      spec.signal.addEventListener('abort', () => timeout.resolve())
      return { done: finished.promise, collected: { stdout: empty, stderr: empty } }
    },
  } })
  const execution = definition.start({ command: 'true', timeoutMs: 1 }, { signal: caller.signal })
  const keepAlive = setTimeout(() => {}, 1000)
  // 并发负载下 1ms 计时器与 abort 的先后不可假设；有上限地等待，挂起要变成明确失败。
  // 兜底计时器必须在竞速结束后清掉，否则它会成为泄漏句柄让套件跑完也不退出。
  let guard
  try {
    await Promise.race([timeout.promise,
      new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('the timeout abort signal never fired')), 5000) })])
  } finally { clearTimeout(guard) }
  caller.abort(new Error('later cancellation'))
  finished.resolve({ exitCode: null, signal: 'SIGTERM' })
  const value = await execution.result()
  clearTimeout(keepAlive)
  assert.equal(value.timedOut, true)
  assert.equal(value.cancelled, undefined)
})

await test('an unavailable subprocess service settles without starting a command', async () => {
  const definition = bashToolDefinition({ file: process.execPath, source: 'config' })
  const execution = definition.start({ command: 'true' })
  const value = await execution.result()
  assert.equal(execution.started, false)
  assert.equal(value.status, 'failed')
  assert.match(value.error, /Host subprocess service is unavailable/)
})

const governed = {
  argv: ['bash', '-c', 'true'], enforcement: 'partial',
  denialSignatures: ['permission denied'],
  runnerFailureRules: [{ fatalSignatures: ['runner failed'], allowedExitCodes: [1] }],
}
const policy = { mode: 'workspace-write', workspaceRoot: process.cwd() }
const truncated = (spillPath, tail = 'ordinary visible tail without a signature\n') => ({
  exitCode: 1, timedOut: false, timeoutMs: 1000,
  stdout: { text: '', truncated: false },
  stderr: { text: tail, truncated: true, ...(spillPath === undefined ? {} : { spillPath }) },
})

await test('truncated stderr matches denial and fatal signatures in the bounded spill head', async () => {
  await withTempDir('shells-stderr-head', async root => {
    const denial = path.join(root, 'denial.spill')
    fs.writeFileSync(denial, 'permission denied\n' + 'A'.repeat(100_000))
    const denied = projectSessionBashResult(truncated(denial), governed, policy)
    assert.equal(denied.sandbox.denied, true, JSON.stringify(denied.sandbox))
    assert.equal(denied.sandbox.runnerFailed, undefined)
    assert.equal(denied.error, undefined)
    assert.match(denied.restriction?.message ?? '', /command file effects/u)

    const fatal = path.join(root, 'fatal.spill')
    fs.writeFileSync(fatal, 'runner failed before command\n' + 'B'.repeat(100_000))
    const failed = projectSessionBashResult(truncated(fatal), governed, policy)
    assert.equal(failed.sandbox.runnerFailed, true, JSON.stringify(failed.sandbox))
    assert.equal(failed.sandbox.denied, false)
    assert.match(failed.error ?? '', /EXECUTOR_UNAVAILABLE/u)

    // 可见尾部签名仍按原逻辑命中，作为对照。
    const visible = projectSessionBashResult(truncated(undefined, 'permission denied\n'), governed, policy)
    assert.equal(visible.sandbox.denied, true)

    // 缺失或不可读的 spill 必须降级为只匹配可见尾部，不能抛错或谎报命中。
    const missing = projectSessionBashResult(truncated(path.join(root, 'missing.spill')), governed, policy)
    assert.equal(missing.sandbox.denied, false)
    assert.equal(missing.sandbox.runnerFailed, undefined)

    // 头部只读 64 KiB：更靠后的签名不得影响判定。
    const late = path.join(root, 'late.spill')
    fs.writeFileSync(late, 'C'.repeat(70_000) + '\npermission denied\n')
    const bounded = projectSessionBashResult(truncated(late), governed, policy)
    assert.equal(bounded.sandbox.denied, false, 'signatures beyond the 64 KiB head budget are not read')
  })
})

report('shells-execution')

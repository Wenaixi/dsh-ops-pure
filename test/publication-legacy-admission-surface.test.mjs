/** The retained file row must advertise admitted tools, not registered-but-unadmitted ones (#934). */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createScope } from '@deepseek-ai/dsh-scope'
import { applyComponent } from '../lib/legacy/host.js'
import { publicToolName } from '../lib/policy.js'
import { visibleNames } from '../lib/publication/surface.js'
import { assert, test, report, waitFor } from './lib/harness.mjs'
import { bootHost, shutdown } from './lib/host.mjs'
import { prepareStep } from './lib/executor.mjs'
import { registerConditional } from '../lib/adapter/dsh/tools-compat.js'

const SECTION = 'dsh-ops:repository-tooling:file'
const tick = () => new Promise(resolve => setImmediate(resolve))

await test('a registered-but-unadmitted tool stays out of the legacy tooling table until admission', async () => {
  const { ctx } = await bootHost()
  // 仅发布面的影子 worker：只让文件行注册 read_files，不启动进程；本套件不执行任何真实 worker。
  const previousWorker = process.env.DSH_OPS_WORKER_BIN
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ops-legacy-admission-'))
  const fakeWorker = path.join(fixtureDir, 'publish-only-worker.exe')
  fs.writeFileSync(fakeWorker, 'publish-only fixture')
  // POSIX 的 worker 解析会拒绝没有执行位的文件；该夹具从不执行 worker，只模拟发布面。
  if (process.platform !== 'win32') fs.chmodSync(fakeWorker, 0o755)
  process.env.DSH_OPS_WORKER_BIN = fakeWorker
  try {
    ctx.provide('agents', { list: () => [] })
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd() }) })
    ctx.provide('subprocess', { spawn() { throw new Error('legacy surface fixture never spawns') } })
    applyComponent(ctx, { promptPolicy: true }, 'file')
    const agent = { id: 'legacy-surface', session: { id: 'legacy-surface', header: { cwd: process.cwd() }, append() {}, read() { return [] } } }
    agent.ctx = createScope(ctx, agent).ctx
    // The host-bug shape from #934: a same-scope registration whose `when` fails. A host that
    // ignores `when` in definitions() reads it as declared while the step excludes it.
    let admitted = false
    await agent.ctx.plugin({ inject: ['tools'], apply(inner) {
      // One conditional registration expressed in each host dialect: `when`
      // on 0.2, the adapter's inclusion condition (`whenSync`) on 0.3. Both keep
      // the same step admission the fixture's assertions describe.
      registerConditional(inner.tools, { name: 'read_image', description: 'fixture image reader', parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({ ran: 'read_image' }) },
      { when: () => admitted, whenSync: () => admitted })
    } })
    await tick(); await tick()
    await waitFor(() => visibleNames(ctx.get('tools'), agent).includes(publicToolName('read_files')), { what: 'legacy file row publication' })
    const text = step => step.assembly.sections.find(section => section.name === SECTION)?.text ?? ''
    const hidden = await prepareStep(ctx, agent)
    try {
      assert.doesNotMatch(text(hidden), new RegExp(publicToolName('read_image')), 'a registered-but-unadmitted tool must not be advertised')
      assert.match(text(hidden), new RegExp(publicToolName('read_files')), "the row's own admitted tools stay advertised")
    } finally { hidden.dispose() }
    admitted = true
    const shown = await prepareStep(ctx, agent)
    try { assert.match(text(shown), new RegExp(`${publicToolName('read_image')} \\(host\\)`), 'admitting the tool brings the row back') } finally { shown.dispose() }
  } finally {
    if (previousWorker === undefined) delete process.env.DSH_OPS_WORKER_BIN
    else process.env.DSH_OPS_WORKER_BIN = previousWorker
    fs.rmSync(fixtureDir, { recursive: true, force: true })
    await shutdown(ctx)
  }
})

report('publication-legacy-admission-surface')

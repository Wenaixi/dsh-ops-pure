/** Measure each real provider surface separately; SDK membership is not a direct tool declaration. */
import fs from 'node:fs'
import path from 'node:path'
import { createScope } from '@deepseek-ai/dsh-scope'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import FileSystem from '@deepseek-ai/dsh-fs-local'
import NodePtc from '@deepseek-ai/dsh-ptc-runtime-node'
import * as Ptc from '../lib/components/mode-ptc/index.js'
import * as Standard from '../lib/components/mode-standard/index.js'
import { publicToolName } from '../lib/policy.js'
import { bootHost, shutdown } from './lib/host.mjs'
import { selectExecutor, executeCall, prepareStep } from './lib/executor.mjs'
import { WORKER, requireWorker } from './lib/boundary.mjs'
import { assert, test, report, withTempDir, waitFor } from './lib/harness.mjs'
import { definitionsOf, isOwnedDefinition, lookupOf } from './lib/tools-service.mjs'
process.env.DSH_OPS_LEGACY_ROWS = '1'
requireWorker('mode-contract-audit')
const official = ['read', 'glob', 'grep', 'edit', 'read_image']
const definition = name => ({ name, description: `fixture ${name}`, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => name })
const samples = []
// Every provider surface this plugin can publish is audited. A row that is
// missing from the matrix cannot regress visibly.
for (const [mode, component] of [['ptc-control', undefined], ['ptc', Ptc], ['standard', Standard]]) {
  await test(`${mode} provider request and nested SDK agree with its declared replacement policy`, () => withTempDir('mode-contract', async cwd => {
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'fixture\n')
    const { ctx } = await bootHost()
    try {
      await ctx.plugin(Subprocess); await ctx.plugin(Sandbox); await ctx.plugin(FileSystem); await ctx.plugin(NodePtc)
      ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: cwd }) })
      ctx.provide('agentPresets', { composedPreset: () => undefined })
      for (const name of official) ctx.tools.register(definition(name))
      const agents = []; ctx.provide('agents', { list: () => agents })
      const row = component && await ctx.plugin(component, { required: true, binaryPath: WORKER, bash: false, batchingGuidance: false })
      const agent = { id: `audit-${mode}`, session: { id: `audit-${mode}`, mode: 'danger-full-access',
        header: { cwd, agentPreset: mode }, append() {}, read() { return [] } } }
      agent.ctx = createScope(ctx, agent).ctx
      await agent.ctx.plugin({ inject: ['tools', 'systemPrompt'], apply(inner) {
        selectExecutor(inner, mode === 'standard' ? 'native' : 'ptc')
      } })
      agents.push(agent); await ctx.serial('agent/created', { agent })
      // Each row publishes a different anchor: native files, the typed loader, the
      // typed directory. Waiting for the wrong one would assert on a half-built surface.
      // standard 的 glob/grep 裸名后与官方同名，不能用它们等待发布完成；用唯一的 OPS 名。
      const anchor = mode === 'standard' ? 'inspect_local_file' : 'load_sdk'
      if (component) await waitFor(() => lookupOf(ctx.tools, anchor, agent))
      const capture = async stage => {
        const step = await prepareStep(ctx, agent)
        try {
          const text = step.assembly.sections.map(section => section.text).join('\n\n')
          const sdk = step.assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
          const direct = step.assembly.tools.map(tool => tool.name)
          const admitted = definitionsOf(ctx.tools, agent, step.toolSet).map(tool => tool.name)
          samples.push({ mode, stage, promptBytes: Buffer.byteLength(text), sdkBytes: Buffer.byteLength(sdk),
            schemaBytes: Buffer.byteLength(JSON.stringify(step.assembly.tools)), direct, admitted })
          assert.doesNotMatch(text, /runtimeVersion|OPS batch-call guidance/u, 'unqueried version and disabled teaching add no text')
          if (mode === 'standard') {
            assert.equal(direct.includes('read'), false, 'official read is replaced by inspect_local_file')
            for (const name of ['inspect_local_file', publicToolName('glob'), publicToolName('grep'), 'edit', 'read_image']) assert.ok(direct.includes(name), name)
          } else {
            assert.deepEqual(direct, ['run_code'])
            if (!component) {
              // The plain PTC control has no OPS row, so every official tool stays.
              for (const name of official) { assert.ok(admitted.includes(name), name); assert.ok(sdk.includes(`${name}:`), name) }
              assert.doesNotMatch(text, /ops_/u)
            } else {
              // hideOfficialTools defaults on: the replaced file tools leave the
              // admission set and the SDK; mutation and image tools stay.
            for (const name of ['read']) {
              assert.equal(admitted.includes(name), false, `${name} must be hidden`)
              assert.doesNotMatch(sdk, new RegExp('(?:^|\\n)\\s*' + name + ':', 'u'), `${name} must leave the SDK`)
            }
              for (const name of ['edit', 'read_image']) assert.ok(admitted.includes(name), `${name} stays`)
              assert.ok(sdk.includes('inspect_local_file:'))
            }
          }
          return { direct, admitted, sdk }
        } finally { step.dispose() }
      }
      await capture('initial')
      if (component && mode !== 'standard') {
        const run = async code => {
          const result = await executeCall(ctx, { agent, name: 'run_code', arguments: { description: 'Verify SDK admission', code } })
          assert.equal(result.isError, false, JSON.stringify(result)); return result.value.result
        }
        const loaded = await run("return await tools.load_sdk({tools:['glob','grep','read_files']});")
        assert.equal(loaded.status, 'completed')
        await ctx.serial('session/event', agent.session, { type: 'step/end' })
        const next = await capture('loaded')
        assert.ok(next.admitted.includes(publicToolName('glob'))); assert.ok(next.sdk.includes(publicToolName('glob') + ':'))
        assert.match(next.sdk, /paths \(default\): string\[\]/u)
        assert.match(next.sdk, /files_with_matches: \{path\}\[\]/u)
        const value = await run(`const kind = typeof tools.${publicToolName('glob')}; return {kind, ops: await tools.${publicToolName('glob')}({pattern:['*.txt'],outputMode:'paths'})};`)
        assert.equal(value.kind, 'function', 'the identity replacement publishes the OPS glob binding')
        assert.equal(value.ops.status, 'completed')
        assert.ok(value.ops.data.items.some(file => file.endsWith('note.txt')))
        // The kept names stay present in the program bindings, not only in the
        // admission set: presence is compared per name across all three views.
        const kept = await run("return {edit: typeof tools.edit, image: typeof tools.read_image}")
        assert.equal(kept.edit, 'function', 'the official edit binding stays callable')
        assert.equal(kept.image, 'function', 'the official read_image binding stays callable')
      }
      if (row) {
        await row.dispose()
        const step = await prepareStep(ctx, agent)
        try {
          const admitted = definitionsOf(ctx.tools, agent, step.toolSet).map(tool => tool.name)
          const admittedDefinitions = definitionsOf(ctx.tools, agent, step.toolSet)
          assert.equal(admittedDefinitions.some(isOwnedDefinition), false, 'no OPS publication survives the row')
          for (const name of official) assert.ok(admitted.includes(name))
        } finally { step.dispose() }
      }
    } finally { await shutdown(ctx) }
  }))
}
console.log(JSON.stringify({ modeContractBytes: samples }))
if (process.env.DSH_OPS_MODE_CONTRACT_REPORT) fs.writeFileSync(process.env.DSH_OPS_MODE_CONTRACT_REPORT, JSON.stringify(samples, null, 2) + '\n')
report('mode-contract-audit')

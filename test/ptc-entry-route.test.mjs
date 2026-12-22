/** The PTC entry predicate must recognize the current host SDK, not a retired prefix. */
import { assert, test, report } from './lib/harness.mjs'
import { isPtcRoute } from './lib/ptc-entry.mjs'

const hostSdk = JSON.stringify([{ role: 'system', content: [{ type: 'text',
  text: 'interface ToolArgsMap {\n  "inspect_local_file": { path: string };\n}\n\ndeclare const tools: {\n  [K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;\n}' }] }])

await test('PTC entry requires run_code and the host-rendered tools:sdk declaration', () => {
  assert.equal(isPtcRoute({ topLevel: ['run_code'], text: hostSdk }), true)
  assert.equal(isPtcRoute({ topLevel: ['run_code'], text: 'tools.ops_inspect_local_file: legacy prefix only' }), false,
    'a retired ops_ prefix is not current SDK evidence')
  assert.equal(isPtcRoute({ topLevel: ['run_code'], text: 'inspect_local_file: bare name without an SDK declaration' }), false)
  assert.equal(isPtcRoute({ topLevel: ['run_code', 'read'], text: hostSdk }), false)
})
report('ptc-entry-route')

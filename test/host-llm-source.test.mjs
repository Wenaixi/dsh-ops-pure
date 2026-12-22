/**
 * The message constructor comes from the host's dsh-llm copy (#13).
 *
 * A plugin installed in a profile tree may have no `dsh-llm` of its own: pnpm's
 * isolated layout does not hoist it, and the bare import would then fail even
 * though the running host loaded it. The adapter resolves the package from the
 * host entry first, and reports a named failure when neither copy exists.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, test, report, PACKAGE_ROOT, withTempDir } from './lib/harness.mjs'

const adapter = path.join(PACKAGE_ROOT, 'lib', 'adapter', 'dsh', 'host.js')

function write(root, name, content) {
  const file = path.join(root, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

/** A minimal dsh-llm copy whose constructor reports which copy loaded. */
function llmCopy(root, marker) {
  write(root, 'node_modules/@deepseek-ai/dsh-llm/package.json', JSON.stringify({
    name: '@deepseek-ai/dsh-llm', version: '0.0.0', type: 'module', exports: './index.js',
  }))
  write(root, 'node_modules/@deepseek-ai/dsh-llm/index.js',
    `export function createUserMessage() { return { marker: ${JSON.stringify(marker)} } }\n`)
}

/** The plugin installed in a profile tree, away from this checkout's node_modules. */
function installedAdapter(root) {
  const tree = path.join(root, 'profiles', 'web', 'node_modules', 'dsh-ops', 'lib')
  const installed = path.join(tree, 'adapter', 'dsh', 'host.js')
  fs.mkdirSync(path.dirname(installed), { recursive: true })
  fs.copyFileSync(adapter, installed)
  // A real install ships the whole lib tree; the adapter imports the package-wide
  // paths module, so the fixture must carry it too or it fails on a missing sibling.
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'lib', 'paths.js'), path.join(tree, 'paths.js'))
  return installed
}

await test('the host entry copy of dsh-llm is loaded when the plugin tree has none', () =>
  withTempDir('host-llm-entry', async root => {
    const installed = installedAdapter(root)
    // Only the host entry's tree can resolve dsh-llm, exactly like a strict install.
    llmCopy(path.join(root, 'host'), 'host-copy')
    write(root, 'host/entry.mjs', [
      `import { loadUserMessage } from ${JSON.stringify(pathToFileURL(installed).href)}`,
      'const createUserMessage = await loadUserMessage()',
      'console.log(createUserMessage().marker)',
      '',
    ].join('\n'))
    const result = spawnSync(process.execPath, [path.join(root, 'host', 'entry.mjs')],
      { cwd: path.join(root, 'host'), encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'host-copy')
  }))

await test('without any resolvable dsh-llm the failure is named and explains itself', () =>
  withTempDir('host-llm-missing', async root => {
    const installed = installedAdapter(root)
    write(root, 'host/entry.mjs', [
      `import { loadUserMessage } from ${JSON.stringify(pathToFileURL(installed).href)}`,
      "try { await loadUserMessage() } catch (error) { console.log(error.name); console.log(error.message) }",
      '',
    ].join('\n'))
    const result = spawnSync(process.execPath, [path.join(root, 'host', 'entry.mjs')],
      { cwd: path.join(root, 'host'), encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^Error$/mu, 'the thrown error is a plain named Error, never a bare resolution crash')
    assert.match(result.stdout, /@deepseek-ai\/dsh-llm could not be loaded/u)
    assert.match(result.stdout, /devDependencies/u)
  }))

report('host-llm-source')

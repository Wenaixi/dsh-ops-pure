/**
 * The proxy a failed download reports: its host, never its credentials.
 *
 * A proxy URL commonly carries `user:password@`, and the failure line is
 * written to the terminal and to CI logs. The assertions are the leak itself:
 * neither the password nor the userinfo may appear in the report, while the
 * host must, so the mask cannot regress into deleting the whole value.
 *
 * The child-process runner is injected (the repository's own seam pattern, as
 * in `sweepPendingScratch`'s `remove`): ESM named imports cannot be
 * monkey-patched, and a real `spawnSync` would depend on curl and a network
 * stack to produce a failure.
 *
 * @module dsh-ops/test/provision-proxy
 */

import { assert, report, test, withTempDir } from './lib/harness.mjs'
import { curlAsset, maskedProxy } from '../lib/cli/provision-shells.js'

const PROXY = 'http://user:secret@proxy.example:8080'

await test('a proxy URL is reported without its credentials', () => {
  assert.equal(maskedProxy(PROXY), 'http://proxy.example:8080')
  assert.equal(maskedProxy('https://user:secret@proxy.example:8080/'), 'https://proxy.example:8080')
  assert.equal(maskedProxy('socks5://user:secret@[::1]:1080'), 'socks5://[::1]:1080')
  // A value URL cannot parse is masked textually rather than echoed.
  assert.equal(maskedProxy('user:secret@proxy.example:8080'), 'proxy.example:8080')
  assert.equal(maskedProxy('socks5://user:p@ss@proxy.example:1080'), 'socks5://proxy.example:1080')
  // A proxy without credentials is already safe and is not mangled.
  assert.equal(maskedProxy('http://proxy.example:8080'), 'http://proxy.example:8080')
})

await test('a failed download reports the proxy host, never its credentials', async () => {
  await withTempDir('provision-proxy', dir => {
    const calls = []
    const result = curlAsset({
      pin: { url: 'https://example.invalid/asset.zip', assetFile: 'asset.zip' },
      into: dir,
      env: { HTTPS_PROXY: PROXY },
      spawn: (file, args) => {
        calls.push({ file, args })
        return { status: 7, stderr: 'Failed to connect to proxy' }
      },
    })
    assert.ok(!('file' in result), 'a non-zero exit is not a download')
    assert.match(result.error, /curl exited with code 7/u)
    assert.match(result.detail, /proxy\.example:8080/u, `the host stays so the failure is actionable: ${result.detail}`)
    assert.equal(result.detail.includes('secret'), false, `the password must not be reported: ${result.detail}`)
    assert.equal(result.detail.includes('user:secret@'), false, `the userinfo must not be reported: ${result.detail}`)
    assert.deepEqual(result.stderr, ['Failed to connect to proxy'])
    // The real proxy, credentials included, is still what curl is told to use:
    // only the report is masked.
    assert.deepEqual(calls[0].args.slice(-3), ['--proxy', PROXY, 'https://example.invalid/asset.zip'])
  })
})

report('provision-proxy')

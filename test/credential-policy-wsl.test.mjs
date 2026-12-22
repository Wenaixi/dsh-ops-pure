/**
 * WSL/UNC credential policy without a native worker.
 *
 * The Windows host can see a WSL distribution's Linux home through the
 * `\\wsl.localhost\<distro>` and `\\wsl$\<distro>` redirectors. Credential
 * suffixes must follow the same Linux-home shape there, while ordinary UNC
 * shares and project paths inside the same home stay readable.
 */
import { assert, report, test, withTempDir } from './lib/harness.mjs'
import { credentialPath } from '../lib/credential-policy.js'

await test('WSL UNC credential stores below Linux home are denied without freezing project paths', async () => {
  await withTempDir('credential-policy-wsl', async home => {
    const deny = candidate => credentialPath(candidate, { home, env: {} })
    const denied = [
      '\\\\wsl.localhost\\Temp\\home\\u\\.aws\\credentials',
      '\\\\wsl$\\Temp\\home\\u\\.ssh\\config',
      '\\\\wsl.localhost\\Temp\\home\\u\\.npmrc',
      '\\\\wsl.localhost\\Temp\\home\\u\\.netrc',
      '\\\\wsl.localhost\\Temp\\home\\u\\.vault-token',
      '\\\\wsl.localhost\\Temp\\home\\u\\.gnupg\\private-keys-v1.d\\key',
      '\\\\wsl.localhost\\Temp\\home\\u\\.config\\gh\\hosts.yml',
      '\\\\wsl.localhost\\Temp\\home\\u\\.cargo\\credentials',
      '\\\\wsl.localhost\\Temp\\home\\u\\.cargo\\credentials.toml',
      '\\\\wsl.localhost\\Temp\\root\\.ssh\\config',
      '\\\\?\\UNC\\wsl.localhost\\Temp\\home\\u\\.aws\\credentials',
      '//wsl.localhost/Temp/home/u/.kube/config',
      '\\\\WSL.LOCALHOST\\Temp\\HOME\\U\\.AWS\\CREDENTIALS',
      '\\\\wsl.localhost\\Temp\\home\\u\\project\\..\\.ssh\\config',
      '/home/u/.aws/credentials',
      '/root/.ssh/config',
      '/home/u/.cargo/credentials.toml',
    ]
    for (const candidate of denied) assert.equal(deny(candidate).denied, true, `${candidate} must be denied`)

    const allowed = [
      '\\\\server\\share\\project\\plain.txt',
      '\\\\wsl.localhost\\Temp\\home\\u\\project\\plain.txt',
      '\\\\wsl$\\Temp\\home\\u\\project\\src\\main.rs',
      '\\\\wsl.localhost\\Temp\\root\\project\\plain.txt',
      '\\\\wsl.localhost\\Temp\\home\\u\\.github\\workflows\\ci.yml',
      '\\\\wsl.localhost\\Temp\\home\\u\\.ssh-notes.txt',
      '/home/u/project/plain.txt',
      '/root/project/plain.txt',
    ]
    for (const candidate of allowed) assert.equal(deny(candidate).denied, false, `${candidate} must stay readable`)
  })
})

report('credential-policy-wsl')

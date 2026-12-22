/** Reviewed replacement policy independent of consumer identity. */
import { OFFICIAL_REPLACEMENTS } from '../official-tool-catalog.js'
import { SHELL_OFFICIAL_NAMES } from '../capabilities/profiles.js'
import { BASH_TOOL } from '../policy.js'
export function replacementTargets(files: boolean, hidePwsh: boolean, platform = process.platform): ReadonlyMap<string, string> {
  const targets = new Map<string, string>()
  if (files) for (const [name, replacement] of Object.entries(OFFICIAL_REPLACEMENTS)) {
    // 恒等替换（glob→glob、grep→grep）不进入替换目标：同名遮蔽由 agent 作用域注册完成，
    // 若把它当目标去隐藏官方，会连自家同名工具一起隐藏（就绪与泄漏判定自指）。
    if (name === replacement) continue
    targets.set(name, replacement)
  }
  // PowerShell hiding is an explicit visibility choice, never a Bash publication default.
  if (hidePwsh && platform === 'win32') for (const name of SHELL_OFFICIAL_NAMES) targets.set(name, BASH_TOOL)
  return targets
}

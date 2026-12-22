/** Row draft and status lifetimes under host revision and language changes. */
import fs from 'node:fs'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { assert, test, report, PACKAGE_ROOT } from './lib/harness.mjs'
import { RowForm } from '../lib/client/row-form.js'
import { en, zh } from '../lib/client/locales.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'MouseEvent']) globalThis[name] = dom.window[name]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createElement: h, act } = await import('react')
const { createRoot } = await import('react-dom/client')
const translate = dictionary => (key, params) => String(dictionary[key]).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? `{${name}}`))
const Switch = ({ checked, label, disabled, onChange }) => h('button', {
  type: 'button', role: 'switch', 'aria-label': label, 'aria-checked': String(checked), disabled,
  onClick: () => onChange(!checked),
})
const ready = (value, revision = 1) => ({ status: 'ready', writable: true, value, base: {}, user: {}, revision })
const selectedPath = 'C:/draft/bash.exe'
const modes = ['minimal', 'standard', 'ptc', 'cordis']
const pathOps = file => modes.map(mode => ({ op: 'set', path: [mode, 'bashPath'], value: file }))
const pathRow = file => Object.fromEntries(modes.map(mode => [mode, { bashPath: file }]))
const switchOp = { op: 'set', path: ['global', 'hideOfficialTools'], value: false }
async function mount(form, select = async request => ({ ok: true, value: {
  clear: request.source === 'niubash', file: request.path, detail: 'Validated.', restriction: '',
} })) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const executor = { api: { select }, snapshot: { git: ['C:/candidate/bash.exe'] }, busy: false, message: '', refresh() {} }
  const render = (dictionary = en, pwsh7Installed) => act(async () => {
    root.render(h(RowForm, { form, t: translate(dictionary), Switch, executor, pwsh7Installed }))
  })
  await render()
  return { container, render, save: () => container.querySelector('button[type=submit]'),
    reset: () => container.querySelector('.ops-reset'), input: () => container.querySelector('input[type=text]'),
    radio: engine => container.querySelectorAll('input[type=radio]')[engine === 'niubash' ? 0 : 1],
    switch: () => container.querySelector(`[role=switch][aria-label="${en.hideOfficialTools}"]`),
    status: () => container.querySelector('.ops-note')?.textContent,
    async close() { await act(async () => root.unmount()); container.remove() } }
}
async function click(node) { assert.ok(node, 'DOM target exists'); await act(async () => node.click()) }
async function type(view, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(view.input(), value)
    view.input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

await test('executor-only drafts retain the original revision and write set through a conflict, then reset to the host', async () => {
  const calls = [], selections = []
  const form = { state: ready({}), mutate: async (...args) => { calls.push(args); return false } }
  const view = await mount(form, async request => {
    selections.push(request)
    return { ok: true, value: { clear: false, file: request.path, detail: 'Validated.', restriction: '' } }
  })
  try {
    await click(view.radio('git')); await type(view, selectedPath)
    assert.equal(view.input().value, selectedPath)
    assert.equal(view.save().disabled, false)
    form.state = ready({ ptc: { bashPath: 'C:/other/bash.exe' }, presets: { later: { bashPath: 'C:/later/bash.exe' } } }, 2)
    await view.render()
    assert.equal(view.input().value, selectedPath, 'host refresh must not discard an executor-only draft')
    assert.equal(view.save().disabled, false)
    assert.deepEqual(calls, [], 'refresh does not write')
    await click(view.save())
    assert.deepEqual(selections, [{ source: 'git', path: selectedPath }])
    assert.deepEqual(calls, [[pathOps(selectedPath), 1]], 'new host paths are not silently adopted into the draft write set')
    assert.equal(view.status(), en.rejected)
    assert.equal(view.input().value, selectedPath)
    assert.equal(view.save().disabled, false)
    await click(view.reset())
    assert.equal(view.input(), null, 'reset adopts the mixed executor from the latest host row')
    assert.equal(view.status(), undefined)
    assert.equal(view.save().disabled, true)
    await click(view.switch()); await click(view.save())
    assert.deepEqual(calls[1], [[switchOp], 2], 'reset adopts the latest revision without rewriting executor paths')
  } finally { await view.close() }
})

await test('combined drafts keep both fields and clear only executor paths from their original baseline', async () => {
  const calls = []
  const form = { state: ready({ ptc: { bashPath: 'C:/saved/bash.exe' } }), mutate: async (...args) => { calls.push(args); return false } }
  const view = await mount(form)
  try {
    await click(view.switch()); await click(view.radio('niubash'))
    form.state = ready({ ptc: { bashPath: 'C:/other/bash.exe' }, standard: { bashPath: 'C:/new/bash.exe' } }, 2)
    await view.render()
    assert.equal(view.radio('niubash').checked, true)
    assert.equal(view.switch().getAttribute('aria-checked'), 'false')
    await click(view.save())
    assert.deepEqual(calls, [[[switchOp, { op: 'unset', path: ['ptc', 'bashPath'] }], 1]])
    assert.equal(view.status(), en.rejected)
  } finally { await view.close() }
})

await test('switch-only drafts never adopt or write an executor changed by another editor', async () => {
  const calls = [], selections = []
  const form = { state: ready({ ptc: { bashPath: 'C:/saved/bash.exe' } }), mutate: async (...args) => { calls.push(args); return false } }
  const view = await mount(form, async request => { selections.push(request); throw new Error('Unexpected executor validation') })
  try {
    await click(view.switch())
    form.state = ready({ ptc: { bashPath: 'C:/other/bash.exe' } }, 2)
    await view.render(); await click(view.save())
    assert.equal(view.input().value, 'C:/saved/bash.exe')
    assert.deepEqual(calls, [[[switchOp], 1]])
    assert.deepEqual(selections, [])
  } finally { await view.close() }
})

await test('successful executor-only saves adopt the host-normalized path and next revision', async () => {
  const calls = [], canonicalPath = 'C:/canonical/bash.exe'
  const form = { state: ready({}), mutate: async (...args) => {
    calls.push(args); form.state = ready(pathRow(canonicalPath), 2); return true
  } }
  const view = await mount(form, async () => ({ ok: true, value: { clear: false, file: canonicalPath, detail: 'Validated.', restriction: '' } }))
  try {
    await click(view.radio('git')); await type(view, selectedPath); await click(view.save())
    assert.deepEqual(calls, [[pathOps(canonicalPath), 1]])
    assert.equal(view.input().value, canonicalPath)
    assert.equal(view.save().disabled, true)
    assert.equal(view.status(), en.saved)
    await click(view.switch()); await click(view.save())
    assert.deepEqual(calls[1], [[switchOp], 2])
  } finally { await view.close() }
})

await test('clean forms follow host revisions and candidate edits keep their revision after refresh', async () => {
  const calls = []
  const form = { state: ready({}), mutate: async (...args) => { calls.push(args); return false } }
  const view = await mount(form)
  try {
    form.state = ready({ ptc: { bashPath: 'C:/host/bash.exe' } }, 2)
    await view.render()
    assert.equal(view.input().value, 'C:/host/bash.exe')
    assert.equal(view.save().disabled, true)
    await click(view.container.querySelector('.ops-candidate'))
    form.state = ready({}, 3); await view.render()
    assert.equal(view.input().value, 'C:/candidate/bash.exe')
    await click(view.save())
    assert.deepEqual(calls, [[pathOps('C:/candidate/bash.exe'), 2]])
  } finally { await view.close() }
})

for (const accepted of [true, false]) await test(`${accepted ? 'saved' : 'refused'} status retranslates on the mounted form without another write`, async () => {
  let writes = 0
  const form = { state: ready({}), mutate: async () => { writes++; return accepted } }
  const view = await mount(form)
  try {
    await click(view.switch()); await click(view.save())
    const key = accepted ? 'saved' : 'rejected'
    assert.equal(view.status(), en[key])
    await view.render(zh)
    assert.equal(view.save().textContent, zh.save)
    assert.equal(view.status(), zh[key])
    await view.render(en)
    assert.equal(view.status(), en[key])
    assert.equal(writes, 1)
  } finally { await view.close() }
})

await test('in-flight save completion uses the current language while raw host errors stay literal', async () => {
  let finish, writes = 0
  const form = { state: ready({}), mutate: () => { writes++; return new Promise(resolve => { finish = resolve }) } }
  const view = await mount(form)
  try {
    await click(view.switch()); await click(view.save()); await view.render(zh)
    assert.equal(view.save().textContent, zh.saving)
    await act(async () => finish(false))
    assert.equal(view.status(), zh.rejected)
    form.mutate = async () => { writes++; throw new Error('saved') }
    await click(view.save())
    assert.equal(view.status(), 'saved', 'raw errors are not interpreted as translation keys')
    await view.render(en)
    assert.equal(view.status(), 'saved')
    assert.equal(writes, 2)
    await click(view.reset())
    assert.equal(view.status(), undefined)
  } finally { await view.close() }
})

await test('returning the executor to its original value lets the clean form follow the host', async () => {
  const form = { state: ready({}), mutate: async () => { throw new Error('Unexpected write') } }
  const view = await mount(form)
  try {
    await click(view.radio('git'))
    await type(view, selectedPath)
    await click(view.radio('niubash'))
    assert.equal(view.save().disabled, true)
    form.state = ready(pathRow('C:/new/bash.exe'), 2)
    await view.render()
    assert.equal(view.input().value, 'C:/new/bash.exe')
  } finally { await view.close() }
})

await test('a late companion detection never writes an untouched switch in an executor draft', async () => {
  const writes = []
  const form = { state: ready({}), mutate: async (...args) => { writes.push(args); return false } }
  const view = await mount(form)
  try {
    await click(view.radio('git'))
    await type(view, selectedPath)
    await view.render(en, true)
    await click(view.save())
    assert.deepEqual(writes, [[pathOps(selectedPath), 1]])
  } finally { await view.close() }
})

await test('disclosure-only drafts keep their revision across host refresh and reset to the latest tier', async () => {
  const calls = []
  const form = { state: ready({}), mutate: async (...args) => { calls.push(args); return false } }
  const view = await mount(form)
  const full = () => view.container.querySelectorAll('input[name=ops-disclosure]')[1]
  try {
    await click(full())
    form.state = ready({ ptc: { disclosurePolicy: 'full' }, 'ops-ptc': { disclosurePolicy: 'full' } }, 2)
    await view.render(zh)
    assert.equal(full().checked, true, 'host refresh retains the chosen tier')
    await click(view.save())
    assert.deepEqual(calls, [[[
      { op: 'set', path: ['ptc', 'disclosurePolicy'], value: 'full' },
      { op: 'set', path: ['ops-ptc', 'disclosurePolicy'], value: 'full' },
    ], 1]])
    assert.equal(view.status(), zh.rejected)
    await click(view.reset())
    assert.equal(full().checked, true, 'reset adopts the latest tier')
    assert.equal(view.save().disabled, true)
    await view.render(en)
    await click(view.switch()); await click(view.save())
    assert.deepEqual(calls[1], [[switchOp], 2])
  } finally { await view.close() }
})

await test('executor drafts do not adopt or overwrite a concurrently changed disclosure tier', async () => {
  const calls = []
  const form = { state: ready({}), mutate: async (...args) => { calls.push(args); return false } }
  const view = await mount(form)
  try {
    await click(view.radio('git')); await type(view, selectedPath)
    form.state = ready({ ptc: { disclosurePolicy: 'full' }, 'ops-ptc': { disclosurePolicy: 'full' } }, 2)
    await view.render()
    assert.equal(view.container.querySelector('input[name=ops-disclosure]').checked, true)
    await click(view.save())
    assert.deepEqual(calls, [[pathOps(selectedPath), 1]], 'executor-only save must not write disclosure')
    await click(view.reset())
    assert.equal(view.container.querySelectorAll('input[name=ops-disclosure]')[1].checked, true)
    assert.equal(view.save().disabled, true)
  } finally { await view.close() }
})

await test('executor validation locks every draft control until the reviewed values are saved', async () => {
  let finish
  const writes = []
  const form = { state: ready({}), mutate: async (...args) => { writes.push(args); return true } }
  const view = await mount(form, () => new Promise(resolve => { finish = resolve }))
  try {
    await click(view.radio('git'))
    await type(view, selectedPath)
    await click(view.save())
    assert.equal(view.switch().disabled, true)
    assert.ok([...view.container.querySelectorAll('[role=switch]')].every(button => button.disabled))
    await click(view.switch())
    await act(async () => finish({ ok: true, value: { clear: false, file: selectedPath, detail: 'Valid', restriction: '' } }))
    assert.deepEqual(writes, [[pathOps(selectedPath), 1]])
    assert.equal(view.switch().disabled, false)
  } finally { await view.close() }
})

await test('the executor path input is labelled by its label alone, not by the controls beside it', async () => {
  const form = { state: ready({ ptc: { bashPath: 'C:/saved/bash.exe' } }), mutate: async () => true }
  const view = await mount(form, async () => ({ ok: true, value: { clear: false, file: 'C:/saved/bash.exe', detail: 'Validated.', restriction: '' } }))
  try {
    const input = view.input()
    assert.ok(input, 'the saved Git Bash path renders the text input')
    // The check button and the status paragraph are siblings of the labelled
    // input: neither their text nor an error may become part of its name.
    assert.deepEqual([...input.labels].map(label => label.textContent), [en.executorPath])
    assert.equal(input.closest('label'), null, 'the input is not wrapped together with other controls')
    await click([...view.container.querySelectorAll('button')].find(node => node.textContent === en.executorCheck))
    assert.deepEqual([...view.input().labels].map(label => label.textContent), [en.executorPath], 'the status does not leak into the name')
    assert.ok(view.container.querySelector('[role=status]'), 'the check result is still announced')
  } finally { await view.close() }
})

await test('a preset toggle is a chevron-only button tied to its title and body', async () => {
  const form = { state: ready({}), mutate: async () => true }
  const view = await mount(form)
  try {
    const section = [...view.container.querySelectorAll('section.ops-group')]
      .find(node => node.querySelector('h4')?.textContent === en.featureStandard)
    const toggle = section.querySelector('button[aria-expanded]')
    assert.ok(toggle, 'the preset has a disclosure button')
    // A button may not contain a heading or a paragraph: the content model is
    // phrasing content, and nesting h4 flattens the heading semantics.
    assert.equal(toggle.querySelector('h4, p'), null, 'the button carries no heading or paragraph')
    const title = section.querySelector('h4')
    assert.ok(title.id, 'the heading is addressable')
    assert.equal(toggle.getAttribute('aria-labelledby'), title.id)
    assert.equal(title.textContent, en.featureStandard)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    // A collapsed card renders no body, so the button must not reference one:
    // aria-controls may only name an element that exists in the document.
    assert.equal(toggle.getAttribute('aria-controls'), null)
    await click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    const bodyId = toggle.getAttribute('aria-controls')
    assert.ok(bodyId)
    assert.ok(view.container.querySelector(`[id="${bodyId}"]`), 'the expanded body is the element the button controls')
    assert.equal(document.getElementById(title.id)?.textContent, en.featureStandard, 'the heading stays in the document')
  } finally { await view.close() }
})

// #48: the TUI link hint names a package users can actually install. `dsh-ops` is the
// card title, not an installable name of this plugin; the shipped package is dsh-ops-pure.
await test('the TUI link hint names the installed package, not the card title', () => {
  const bare = /(?<![/\w-])dsh-ops(?![-/\w])/u
  for (const [language, dictionary] of [['en', en], ['zh', zh]]) {
    assert.doesNotMatch(dictionary.featureTuiHint, bare, `${language} featureTuiHint still names dsh-ops as the install`)
    assert.match(dictionary.featureTuiHint, /dsh-ops-pure/u, `${language} featureTuiHint does not name dsh-ops-pure`)
  }
  for (const language of ['en', 'zh']) {
    const file = path.join(PACKAGE_ROOT, 'lib/components/tui/locale', `${language}.json`)
    const { meta } = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.doesNotMatch(meta.description, bare, `${file} still names dsh-ops as the install`)
    assert.match(meta.description, /dsh-ops-pure/u, `${file} does not name dsh-ops-pure`)
  }
})

dom.window.close()
report('settings-editor')

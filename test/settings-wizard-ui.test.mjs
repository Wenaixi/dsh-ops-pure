/** The wizard card's browser half: one dropdown, one button, one reported outcome. */
import { JSDOM } from 'jsdom'
import { assert, test, report } from './lib/harness.mjs'
import { en } from '../lib/client/locales.js'
import { WizardCard } from '../lib/client/wizard.js'
const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/' })
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'MouseEvent']) globalThis[name] = dom.window[name]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createElement: h, act, StrictMode } = await import('react')
const { createRoot } = await import('react-dom/client')
const t = (key, params) => String(en[key]).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? `{${name}}`))
const ok = value => ({ ok: true, value })
const catalog = { status: 'completed', target: 'ops-tools.user.json', selected: 'prov\u0000model-a',
  models: [{ key: 'prov\u0000model-a', provider: 'prov', model: 'model-a', label: 'prov · Model A' },
           { key: 'prov\u0000model-b', provider: 'prov', model: 'model-b', label: 'prov · model-b' }] }
async function mount(api, strict = false) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const card = h(WizardCard, { api, t })
  await act(async () => { root.render(strict ? h(StrictMode, null, card) : card) })
  return { container, close: async () => { await act(async () => root.unmount()); container.remove() } }
}
const flush = () => act(async () => { await Promise.resolve() })

await test('the card preselects the remembered route and runs only the chosen one', async () => {
  const calls = []
  const api = {
    wizardModels: async () => ok(catalog),
    wizardRun: async choice => { calls.push(choice); return ok({ status: 'written', message: 'wrote 2 entries', file: 'ops-tools.user.json', kept: 2, discarded: [{ id: 'x', reason: 'no' }] }) },
    wizardRemember: async () => ok(catalog),
  }
  const card = await mount(api)
  await flush()
  const select = card.container.querySelector('select')
  assert.ok(select, 'the route picker is a real select')
  assert.equal(select.value, 'prov\u0000model-a', 'the remembered route is preselected')
  assert.deepEqual([...select.options].map(option => option.textContent), ['prov · Model A', 'prov · model-b'])
  const run = [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  assert.ok(run, 'the run button is labelled from the dictionary')
  await act(async () => { select.value = 'prov\u0000model-b'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
  await act(async () => { run.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.deepEqual(calls, [{ provider: 'prov', model: 'model-b' }], 'the button sends exactly the picked route')
  const status = card.container.querySelector('[role=status]')
  assert.match(status.textContent, /ops-tools\.user\.json/u)
  assert.match(status.textContent, new RegExp(t('wizardDiscarded').replace('{count}', '1'), 'u'))
  await card.close()
})

await test('a failed run reports the host text and an empty catalog disables the button', async () => {
  const failing = {
    wizardModels: async () => ok({ status: 'unavailable', models: [], note: 'the host model service is unavailable' }),
    wizardRun: async () => ok({ status: 'failed', message: 'the model call failed: timeout' }),
    wizardRemember: async () => ok(catalog),
  }
  const card = await mount(failing)
  await flush()
  const run = [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  assert.equal(run.disabled, true, 'nothing is callable without a route')
  assert.match(card.container.textContent, new RegExp(t('wizardNoModels'), 'u'))
  assert.match(card.container.textContent, new RegExp(t('wizardTargetUnset'), 'u'))
  const conveyed = {
    wizardModels: async () => ok(catalog),
    wizardRun: async () => ok({ status: 'failed', message: 'the model call failed: timeout' }),
    wizardRemember: async () => ok(catalog),
  }
  const second = await mount(conveyed)
  await flush()
  const button = [...second.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  await act(async () => { button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  const status = second.container.querySelector('[role=status]')
  assert.match(status.textContent, /timeout/u, 'the host sentence reaches the operator')
  await second.close()
  await card.close()
})

await test('a second click while the first run is pending does not spend the quota twice', async () => {
  const calls = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const api = {
    wizardModels: async () => ok(catalog),
    wizardRun: async choice => { calls.push(choice); await gate; return ok({ status: 'written', message: 'wrote 1 entry', file: 'ops-tools.user.json', kept: 1 }) },
    wizardRemember: async () => ok(catalog),
  }
  const card = await mount(api)
  await flush()
  const run = [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  await act(async () => { run.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  // A double click lands before the first await resolves, so the guard is the busy flag
  // the card sets synchronously rather than the host-side single-run lock.
  await act(async () => { run.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.equal(calls.length, 1, JSON.stringify(calls))
  const busy = [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardBusy'))
  assert.equal(busy?.disabled, true, 'the button reports the pending run and cannot be pressed again')
  await act(async () => { release(); await Promise.resolve() })
  assert.match(card.container.querySelector('[role=status]').textContent, /ops-tools\.user\.json/u)
  await card.close()
})

await test('a StrictMode effect replay still resets busy when a run settles', async () => {
  // StrictMode runs setup -> cleanup -> setup on mount. The cleanup marks the card
  // unmounted, so the second setup has to claim it again; otherwise the finally block
  // never clears busy and the run button stays disabled for the life of the page.
  let release
  const gate = new Promise(resolve => { release = resolve })
  const api = {
    wizardModels: async () => ok(catalog),
    wizardRun: async () => { await gate; return ok({ status: 'written', message: 'wrote 1 entry', file: 'ops-tools.user.json', kept: 1 }) },
    wizardRemember: async () => ok(catalog),
  }
  const card = await mount(api, true)
  await flush()
  const run = [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  assert.ok(run, 'the run button is not already busy')
  await act(async () => { run.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await act(async () => { release(); await Promise.resolve() })
  await flush()
  const settled = [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  assert.ok(settled, 'the button leaves the busy state after the run settles')
  assert.equal(settled.disabled, false)
  await card.close()
})

await test('a re-read model list drops a choice the dropdown no longer offers', async () => {
  let reads = 0
  const runs = []
  const api = {
    // The post-run read only offers the first route; the second has vanished.
    wizardModels: async () => {
      reads += 1
      return ok(reads === 1 ? catalog : { status: 'completed', target: 'ops-tools.user.json',
        models: [catalog.models[0]], selected: catalog.models[0].key })
    },
    wizardRun: async choice => { runs.push(choice); return ok({ status: 'unchanged', message: 'the catalog already matches this answer' }) },
  }
  const card = await mount(api)
  await flush()
  const select = () => card.container.querySelector('select')
  const run = () => [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  await act(async () => { select().value = 'prov\u0000model-b'; select().dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
  await act(async () => { run().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.equal(reads, 2, 'the card re-read the host after the run')
  assert.equal(select().value, 'prov\u0000model-a', 'the vanished route is no longer offered')
  // A select whose option disappeared still displays the first entry, so the real
  // defect was a button that looked usable and did nothing. Clicking must run the
  // route the dropdown now shows.
  await act(async () => { run().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.deepEqual(runs, [{ provider: 'prov', model: 'model-b' }, { provider: 'prov', model: 'model-a' }],
    'the second click runs the fallback route instead of silently returning')
  await card.close()
})

await test('every wizard string the card needs exists in both dictionaries', async () => {
  // Comparing en and zh key sets cannot catch a key both sides are missing; the card's
  // own keys are asserted literal so a rename shows up here rather than on the page.
  const { zh } = await import('../lib/client/locales.js')
  for (const key of ['wizardTitle', 'wizardHint', 'wizardModel', 'wizardNoModels', 'wizardRun', 'wizardBusy',
    'wizardWritten', 'wizardUnchanged', 'wizardFailed', 'wizardTargetUnset', 'wizardDiscarded']) {
    for (const [language, dictionary] of [['en', en], ['zh', zh]]) {
      const value = dictionary[key]
      assert.equal(typeof value, 'string', language + '.' + key + ' is missing')
      assert.ok(String(value).trim().length > 0, language + '.' + key + ' is empty')
    }
  }
})
await test('a failed run that also refused entries stays a failure, and a finished run re-reads the row', async () => {
  const seen = []
  const api = {
    // The first read says the row names no catalog; after the run the host reports one,
    // which is what the card has to show instead of its own stale hint.
    wizardModels: async () => { seen.push('models'); return ok(seen.length === 1
      ? { status: 'completed', models: catalog.models, selected: catalog.selected }
      : { ...catalog, status: 'completed' }) },
    wizardRun: async () => ok({ status: 'failed', message: 'wrote 1 entry, but the row still reads the bundled catalog',
      file: 'ops-tools.user.json', kept: 1, discarded: [{ id: 'x', reason: 'refused' }] }),
    wizardRemember: async () => ok(catalog),
  }
  const card = await mount(api)
  await flush()
  assert.match(card.container.textContent, new RegExp(t('wizardTargetUnset'), 'u'), 'the unset hint is shown while the row names nothing')
  const run = [...card.container.querySelectorAll('button')].find(node => node.textContent === t('wizardRun'))
  await act(async () => { run.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await flush()
  const status = card.container.querySelector('[role=status]')
  assert.match(status.textContent, /still reads the bundled catalog/u)
  assert.match(status.textContent, new RegExp(t('wizardDiscarded').replace('{count}', '1'), 'u'), 'the refusal count rides the same sentence')
  assert.equal(status.className, 'ops-field-error', 'a failure keeps the failure styling')
  // The host may have written the document and then failed to make the row read it, so
  // the card must not wrap that in a claim that nothing was written.
  assert.ok(status.textContent.startsWith(t('wizardFailed')), status.textContent)
  assert.equal(/nothing was written/iu.test(status.textContent), false, status.textContent)
  assert.equal(seen.length, 2, 'the card re-read the host after the run')
  assert.equal(card.container.textContent.includes(t('wizardTargetUnset')), false, 'the row now names a catalog')
  await card.close()
})
report('settings-wizard-ui')

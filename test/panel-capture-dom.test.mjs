import { assert, test, report } from './lib/harness.mjs'
import { documentFor, flush, panelDom, response } from './lib/panel-dom.mjs'
import { foldRecords, projectEvent } from '../lib/panel/collect.js'

await test('real product trace rendering keeps PR700 text inert while scripts and event handlers are enabled', async () => {
  const view = panelDom('?data=trace.json')
  try {
    view.window.pwn = 0
    const payload = '<img src=x onerror="pwn++"><svg onload="pwn++"></svg><script>pwn++</script>'
    const events = [
      ['tool/ptc-dispatch-start', { subCallId: 'sub', name: payload, arguments: payload }],
      ['tool/ptc-dispatch', { subCallId: 'sub', name: payload, content: [{ type: 'text', text: payload }] }],
      ['job/registered', { jobId: 'job', kind: 'bash', label: payload, toolCall: { callId: 'sub' } }],
      ['job/settled', { jobId: 'job', kind: 'bash', status: 'completed', detail: payload, toolCall: { callId: 'sub' } }],
      ['agent/inbox/spliced', { target: 'next-turn', inserted: [{ content: [{ type: 'text', text: payload }] }] }],
      ['todo/write', { todos: [{ content: payload, status: 'pending' }] }],
    ]
    const value = foldRecords(events.map(([type, data], seq) => ({
      record: 'event', ...projectEvent({ type, data, seq: seq + 1, time: 0 }),
    })))
    const kinds = ['ptc_dispatch_start', 'ptc_dispatch', 'job_registered', 'job_settled', 'inbox_spliced', 'todo_write']
    assert.deepEqual(value.trace.map(row => row.kind), kinds)
    for (const row of value.trace) assert.ok(row.text.includes(payload), row.kind)
    view.requests[1].resolve(response(value))
    await flush()
    view.window.document.querySelector('button[data-tab=trace]').click()
    assert.equal(view.node('tab-trace').hidden, false)
    const bodies = [...view.node('tab-trace').querySelectorAll('.body')]
    assert.equal(bodies.length, kinds.length)
    for (const [index, body] of bodies.entries()) assert.equal(body.textContent, value.trace[index].text)
    assert.equal(view.node('tab-trace').querySelectorAll('img,svg,script,[onerror],[onload]').length, 0)
    assert.equal(view.window.pwn, 0)
    assert.deepEqual(view.errors, [])
    // Positive control: this DOM actually executes event attributes if markup is inserted.
    const control = view.window.document.createElement('div')
    control.innerHTML = payload
    control.querySelector('img').dispatchEvent(new view.window.Event('error'))
    assert.equal(view.window.pwn, 1)
  } finally { view.close() }
})

await test('the viewer tabs are a real tablist: selected state, panel wiring and arrow-key focus', async () => {
  const view = panelDom('?data=overview.json')
  try {
    view.requests[1].resolve(response(documentFor('s1')))
    await flush()
    const tablist = view.node('tabs')
    assert.equal(tablist.getAttribute('role'), 'tablist')
    const tabs = [...tablist.querySelectorAll('button')]
    assert.equal(tabs.length, 5)
    for (const tab of tabs) {
      assert.equal(tab.getAttribute('role'), 'tab')
      const panel = tab.getAttribute('aria-controls')
      assert.equal(panel, tab.id.replace(/-button$/u, ''))
      assert.ok(view.node(panel), 'the controlled panel exists')
      assert.equal(view.node(panel).getAttribute('aria-labelledby'), tab.id)
      assert.equal(view.node(panel).getAttribute('role'), 'tabpanel')
    }
    assert.deepEqual(tabs.map(tab => tab.getAttribute('aria-selected')), ['true', 'false', 'false', 'false', 'false'])
    assert.equal(view.node('tab-overview').hidden, false)
    assert.equal(view.node('tab-conversation').hidden, true)
    tabs[0].dispatchEvent(new view.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    assert.equal(view.node('tab-conversation').hidden, false)
    assert.equal(view.node('tab-overview').hidden, true)
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true')
    assert.equal(tabs[0].getAttribute('aria-selected'), 'false')
    assert.equal(view.window.document.activeElement, tabs[1], 'focus follows the arrow key')
    tabs[1].dispatchEvent(new view.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    assert.equal(view.node('tab-raw').hidden, false)
    assert.equal(view.window.document.activeElement, tabs[4])
    tabs[4].dispatchEvent(new view.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    assert.equal(view.window.document.activeElement, tabs[0], 'ArrowRight wraps to the first tab')
    assert.deepEqual(view.errors, [])
  } finally { view.close() }
})

await test('a late answer for an older selection never replaces the newer one, and success clears stale errors', async () => {
  const view = panelDom('?data=a.json')
  try {
    view.requests[1].resolve(response(documentFor('A')))
    await flush()
    assert.equal(view.node('source').dataset.file, 'a.json')
    view.select('b.json')
    view.select('c.json')
    // The newer selection answers first; the older one answers late.
    view.requests[3].resolve(response(documentFor('C')))
    await flush()
    assert.equal(view.node('source').dataset.file, 'c.json')
    view.requests[2].resolve(response(documentFor('B')))
    await flush()
    assert.equal(view.node('source').dataset.file, 'c.json', 'the older answer is ignored')
    assert.match(view.node('source').textContent, /C/u)
    // A failed read warns; the next successful load must clear it.
    view.select('d.json')
    view.requests[4].reject(new Error('boom'))
    await flush()
    assert.match(view.node('note').textContent, /无法读取 d\.json/u)
    view.select('e.json')
    view.requests[5].resolve(response(documentFor('E')))
    await flush()
    assert.doesNotMatch(view.node('note').textContent, /无法读取 d\.json/u, 'a successful load clears the stale error')
    assert.equal(view.node('source').dataset.file, 'e.json')
  } finally { view.close() }
})

report('panel-capture-dom')

/** The shipped viewer must refuse foreign documents and survive malformed fields. */
import fs from 'node:fs'
import { PANEL_FORMAT } from '../lib/panel/collect.js'
import { documentFor, flush, panelDom, response } from './lib/panel-dom.mjs'
import { assert, report, test } from './lib/harness.mjs'

const html = fs.readFileSync(new URL('../lib/panel/panel.html', import.meta.url), 'utf8')
const warn = (view, message) => [...view.node('note').querySelectorAll('.warn')].some(node => node.textContent.includes(message))

await test('the viewer inlines the same document format tag the collector writes', () => {
  const inlined = /var PANEL_FORMAT = '([^']+)'/u.exec(html)
  assert.ok(inlined, 'panel.html declares the format tag once')
  assert.equal(inlined[1], PANEL_FORMAT, 'the static page and src/panel/config.ts must agree')
})

await test('the file picker has an accessible name', () => {
  const view = panelDom('?data=accessibility.json')
  try {
    const input = view.node('file')
    assert.ok(input, 'the file input exists')
    const labels = [...input.labels].map(label => label.textContent.trim()).filter(Boolean)
    const ariaLabel = input.getAttribute('aria-label')?.trim()
    const ariaLabelledBy = input.getAttribute('aria-labelledby')
    const referenced = ariaLabelledBy ? view.window.document.getElementById(ariaLabelledBy)?.textContent.trim() : ''
    const accessibleName = labels[0] || ariaLabel || referenced
    assert.ok(accessibleName && accessibleName.length > 0, 'input#file must have a non-empty accessible name')
    assert.ok([...input.labels].some(label => label.htmlFor === 'file'), 'the visible label is associated with the file input')
  } finally { view.close() }
})

await test('a JSON file that is not a panel document is named as such and never half-rendered', async () => {
  const view = panelDom('?data=foreign.json')
  try {
    view.requests[1].resolve(response({ verify: { notes: 'oops' } }))
    await flush()
    assert.equal(view.node('view').hidden, true, 'nothing is rendered for a foreign document')
    assert.equal(view.node('picker').hidden, false, 'the picker stays usable')
    assert.ok(warn(view, '不是 dsh-ops panel 文档'), view.node('note').textContent)
    // Right shape, wrong version: a reader must not guess at a future schema.
    view.select('future.json')
    view.requests[2].resolve(response({ format: PANEL_FORMAT, schemaVersion: 2 }))
    await flush()
    assert.equal(view.node('view').hidden, true, 'a future schema version is refused too')
    assert.ok(warn(view, '格式/版本不匹配'))
    // A valid document still opens after the refusals.
    view.select('good.json')
    view.requests[3].resolve(response(documentFor('s1')))
    await flush()
    assert.equal(view.node('view').hidden, false)
    assert.equal(view.node('picker').hidden, true)
  } finally { view.close() }
})

await test('malformed rows degrade to placeholders instead of aborting the render', async () => {
  const view = panelDom('?data=odd.json')
  try {
    view.requests[1].resolve(response({
      format: PANEL_FORMAT, schemaVersion: 1,
      // notes is a string, toolCalls is a string, and the timestamp cannot be a Date.
      conversation: [{ seq: 1, role: 'assistant', time: 1e20, toolCalls: 'not-an-array' }],
      verify: { notes: 'oops' },
    }))
    await flush()
    assert.equal(view.node('view').hidden, false, 'the page still renders')
    assert.equal(warn(view, '渲染失败'), false, 'no render aborted')
    assert.match(view.node('tab-conversation').textContent, /#1 · assistant/u)
    assert.match(view.node('tab-conversation').textContent, /· —/u, 'an unrepresentable timestamp reads as unknown')
    assert.deepEqual(view.errors, [])
  } finally { view.close() }
})

/** WCAG 2.x relative luminance of one sRGB hex colour. */
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map(value => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((left, right) => right - left)
  return (high + 0.05) / (low + 0.05)
}

await test('the error colour keeps WCAG AA contrast in both colour schemes', () => {
  const rule = /\.err\s*\{[^}]*color:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)/u.exec(html)
  assert.ok(rule, '.err must pick one colour per scheme')
  const [, light, dark] = rule
  assert.ok(contrast(light, '#ffffff') >= 4.5, `${light} on white is ${contrast(light, '#ffffff').toFixed(2)}`)
  for (const surface of ['#121212', '#1f1f1f']) {
    assert.ok(contrast(dark, surface) >= 4.5, `${dark} on ${surface} is ${contrast(dark, surface).toFixed(2)}`)
  }
  // The old single colour is the fail-able control: it cannot serve the dark scheme.
  assert.ok(contrast('#c62828', '#121212') < 4.5, 'the hard-coded light colour really is the defect')
})

await test('the overview shows the host totalTokens the document kept', async () => {
  const view = panelDom('?data=usage.json')
  try {
    view.requests[1].resolve(response({ ...documentFor('s1'),
      metrics: { usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 44, grandTotal: 3 } } }))
    await flush()
    const rows = [...view.node('tab-overview').querySelectorAll('tr')].map(row => [...row.children].map(cell => cell.textContent))
    assert.deepEqual(rows.find(cells => cells[0] === '宿主 totalTokens'), ['宿主 totalTokens', '44'])
  } finally { view.close() }
})

report('panel-viewer')

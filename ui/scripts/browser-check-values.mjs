/**
 * Payload and schema checks of scripts/browser-check.mjs: the expandable
 * value tree, the schema outline, Raw and Copy, and a bundle whose payload is
 * nested 12,000 levels deep, holds 5,000 entries and a 300,000-character
 * string. Called with the page and helpers in `ctx`.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DEEP = 12_000

async function stubClipboard(page) {
  await page.evaluate(() => {
    window.__copied = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => void window.__copied.push(text) },
    })
  })
}

async function waitForReplayEnd(page) {
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      return el && Number(el.getAttribute('data-total')) > 0 && el.getAttribute('data-cursor') === el.getAttribute('data-total')
    },
    { timeout: 30000, polling: 120 },
  )
}

/** Opens an input port of a node in the inspector. */
async function openInput(page, node, port) {
  for (const row of await page.$$(`.node-card[data-node-id="${node}"] .ports.inputs .port-row`)) {
    if ((await row.$eval('.port-name', (el) => el.textContent)) === port) {
      await row.click()
      break
    }
  }
  await page.waitForSelector('.inspector .transfer-list .value-view, .inspector .empty-note')
}

/** Clicks Copy in `scope` and returns what was copied. */
async function copyIn(page, scope) {
  const before = await page.evaluate(() => window.__copied.length)
  await page.click(`${scope} .vv-bar .copy-button`)
  await page.waitForFunction((n) => window.__copied.length > n, { timeout: 15000 }, before)
  return page.evaluate(() => window.__copied.at(-1))
}

const PAYLOAD = '.inspector .transfer-list li:first-child .value-view'
const SCHEMA = '.inspector .schema-view'

export async function checkValueViews(ctx) {
  const { page, base, check, shot, example, shotsDir } = ctx
  const bundle = example('parallel-run.bundle.json')
  const payload = bundle.events.find((e) => e.type === 'edge.transferred' && e.edge === 'gather.square').data
  const schema = bundle.schemas[bundle.nodes.gather.interface.inputs.square.schema]

  // ----------------------------------------------------- an ordinary payload
  await page.goto(`${base}/?bundle=examples/parallel-run.bundle.json`, { waitUntil: 'networkidle0' })
  await waitForReplayEnd(page)
  await stubClipboard(page)
  await openInput(page, 'gather', 'square')
  const tree = await page.$eval(PAYLOAD, (el) => ({
    caption: el.querySelector('.vv-caption')?.textContent,
    keys: [...el.querySelectorAll('.vv-body > .vv-rows > *')].map(
      (row) => row.querySelector(':scope > .vv-key, :scope > summary > .vv-key')?.textContent,
    ),
    text: el.innerText,
    raw: el.querySelectorAll('.vv-raw').length,
  }))
  check(
    'a payload shows as a tree of fields, nested ones open one level, with no raw JSON made yet',
    tree.caption === '{ 3 fields }' &&
      JSON.stringify(tree.keys) === '["value","metadata","history"]' &&
      tree.text.includes('289') &&
      tree.text.includes('"demo"') &&
      tree.text.includes('{ 2 fields }') &&
      tree.raw === 0,
    JSON.stringify(tree),
  )
  const outline = await page.$eval(SCHEMA, (el) => ({ text: el.innerText, raw: el.querySelectorAll('.vv-raw').length }))
  check(
    'the port schema shows as a readable outline, not JSON',
    outline.text.includes('urn:rhysis:number-record:v1') &&
      outline.text.includes('no other fields') &&
      outline.text.includes('at least -1,000,000 and at most 1,000,000') &&
      outline.text.includes('each item') &&
      outline.text.includes('1 to 128 items') &&
      !outline.text.includes('$defs') &&
      outline.raw === 0,
    outline.text.slice(0, 400),
  )
  await shot(page, '30-value-tree.png')

  await page.click(`${PAYLOAD} .vv-raw-toggle`)
  const raw = await page.$eval(`${PAYLOAD} .vv-raw`, (el) => el.textContent)
  check('Raw shows the payload’s complete JSON', raw === JSON.stringify(payload, null, 2), raw.slice(0, 200))
  const copied = await copyIn(page, PAYLOAD)
  check('Copy gives the payload’s complete JSON', copied === JSON.stringify(payload, null, 2), copied.slice(0, 200))
  await page.click(`${PAYLOAD} .vv-raw-toggle`)
  check('Raw toggles back to the tree', Boolean(await page.$(`${PAYLOAD} .vv-body`)) && !(await page.$(`${PAYLOAD} .vv-raw`)))

  await page.click(`${SCHEMA} .vv-raw-toggle`)
  const schemaRaw = await page.$eval(`${SCHEMA} .vv-raw`, (el) => el.textContent)
  const schemaCopy = await copyIn(page, SCHEMA)
  check(
    'Raw and Copy give the schema’s complete JSON',
    schemaRaw === JSON.stringify(schema, null, 2) && schemaCopy === schemaRaw,
    schemaCopy.slice(0, 200),
  )

  // ------------------------------------------- a deep, wide and long payload
  const big = { deep: '__DEEP__', wide: Array.from({ length: 5000 }, (_, i) => ({ i })), long: `${'x'.repeat(300_000)}\u202e` }
  const deepText = `${'['.repeat(DEEP)}1${']'.repeat(DEEP)}`
  const expected = JSON.stringify(big).replace('"__DEEP__"', deepText)
  const heavy = structuredClone(bundle)
  heavy.events.find((e) => e.type === 'edge.transferred' && e.edge === 'gather.square').data = big
  const file = join(shotsDir, 'deep-payload.bundle.json')
  writeFileSync(file, JSON.stringify(heavy).replace('"__DEEP__"', deepText))
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  const [input] = await page.$$('.drop-zone input[type=file]')
  await input.uploadFile(file)
  await page.waitForSelector('.node-card')
  await waitForReplayEnd(page)
  await stubClipboard(page)
  await openInput(page, 'gather', 'square')
  const bounded = await page.$eval(PAYLOAD, (el) => ({
    rows: el.querySelectorAll('.vv-row, .vv-nest').length,
    raw: el.querySelectorAll('.vv-raw').length,
    text: el.innerText,
  }))
  check(
    'a deep, wide and long payload renders a bounded first view and says what is left out',
    bounded.rows < 120 &&
      bounded.raw === 0 &&
      bounded.text.includes('4,950 more not shown') &&
      bounded.text.includes('+299,501 characters'),
    JSON.stringify({ ...bounded, text: bounded.text.slice(0, 300) }),
  )
  await page.click(`${PAYLOAD} .vv-more-button`)
  const more = await page.$eval(PAYLOAD, (el) => el.innerText.includes('4,900 more not shown'))
  // Each click on a closed level renders that level only.
  const closed = PAYLOAD + ' .vv-body > .vv-rows > .vv-nest:first-child .vv-nest:not([open]) > summary'
  for (let i = 0; i < 5; i++) {
    await page.waitForSelector(closed)
    await page.click(closed)
  }
  await page.waitForFunction(
    (sel) => document.querySelector(sel).querySelectorAll('.vv-nest[open]').length === 7,
    {},
    PAYLOAD,
  )
  check('show more pages in the next entries, and deep levels open one at a time', more)

  const started = Date.now()
  const deepCopy = await copyIn(page, PAYLOAD)
  check(
    `Copy gives the complete, valid JSON of a value ${DEEP.toLocaleString('en-US')} levels deep`,
    deepCopy === expected,
    `got ${deepCopy.length} chars, want ${expected.length}, ${Date.now() - started} ms`,
  )
  await page.click(`${PAYLOAD} .vv-raw-toggle`)
  const clipped = await page.$eval(PAYLOAD, (el) => ({
    text: el.querySelector('.vv-raw').textContent,
    note: el.querySelector('.vv-clipped')?.textContent ?? '',
  }))
  check(
    'Raw shows the start of a huge value and says it is cut',
    clipped.text === expected.slice(0, 100_000) &&
      clipped.note.includes(`showing 100,000 of ${expected.length.toLocaleString('en-US')} characters`),
    JSON.stringify({ length: clipped.text.length, note: clipped.note }),
  )
  await page.click(`${PAYLOAD} .vv-clipped .vv-more-button`)
  const full = await page.$eval(`${PAYLOAD} .vv-raw`, (el) => el.textContent)
  check(
    'show all gives the whole raw text, a bidi control shown as an escape',
    full === expected.replace('\u202e', '\\u202E') && !(await page.$(`${PAYLOAD} .vv-clipped`)),
    `got ${full.length} chars`,
  )
  await shot(page, '31-deep-payload.png')
}

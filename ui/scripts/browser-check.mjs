/**
 * Browser verification of the rhysis viewer against the built app and a mock
 * rhysis-server (scripts/mock-server.mjs). Uses the system Chromium through
 * puppeteer-core; screenshots land in /tmp/rhysis-viewer-task/shots.
 *
 *   nix run path:.#ui-browser-check  # from the repository root
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { startMockServer } from './mock-server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const uiRoot = resolve(here, '..')
const shotsDir = process.env.SHOTS_DIR ?? '/tmp/rhysis-viewer-task/shots'
const skipBuild = process.argv.includes('--no-build')
const example = (name) =>
  JSON.parse(readFileSync(join(uiRoot, 'public', 'examples', name), 'utf8'))

const results = []
let failures = 0

function check(name, condition, detail = '') {
  if (condition) {
    results.push(`PASS  ${name}`)
    console.log(`PASS  ${name}`)
  } else {
    failures++
    results.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function findChromium() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH
  for (const name of ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim()
    } catch {
      /* try the next */
    }
  }
  throw new Error('no chromium on PATH; set CHROMIUM_PATH')
}

async function state(page) {
  return page.$eval('#rhysis-state', (el) => ({
    status: el.getAttribute('data-run-status'),
    cursor: Number(el.getAttribute('data-cursor')),
    total: Number(el.getAttribute('data-total')),
    waveIndex: Number(el.getAttribute('data-wave-index')),
    nodes: JSON.parse(el.getAttribute('data-nodes') ?? '{}'),
    positions: JSON.parse(el.getAttribute('data-positions') ?? '{}'),
  }))
}

async function shot(page, name) {
  mkdirSync(shotsDir, { recursive: true })
  const path = join(shotsDir, name)
  await page.screenshot({ path })
  console.log(`shot  ${path}`)
}

async function setInputValue(page, selector, value) {
  await page.$eval(
    selector,
    (el, next) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      ).set
      setter.call(el, next)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    },
    value,
  )
}

/**
 * Card geometry in canvas units (the screen size divided by the zoom): the
 * rendered card must have exactly its modelled height, the last content row
 * must end on the inner bottom edge, the header must not overflow, and each
 * port row must have a handle of the same name sitting on it. Port names are
 * also returned, for checking against the bundle (checkGeometry).
 */
async function cardGeometry(page) {
  return page.$$eval('.node-card', (cards) =>
    cards.map((card) => {
      const rect = card.getBoundingClientRect()
      const scale = rect.height / card.offsetHeight
      const border = parseFloat(getComputedStyle(card).borderBottomWidth)
      const innerBottom = rect.bottom - border * scale
      const footer = card.querySelector('.node-vm')
      const last = footer ?? card.querySelector('.node-body')
      const head = card.querySelector('.node-head')
      const name = (el) => el.querySelector('.port-name')?.textContent ?? ''
      const handleId = (el) => el.getAttribute('data-handleid') ?? ''
      const drift = (rows, handles) =>
        rows.map((row) => {
          const handle = handles.find((candidate) => handleId(candidate) === name(row))
          if (!handle) return Infinity
          const r = row.getBoundingClientRect()
          const h = handle.getBoundingClientRect()
          return Math.abs((r.top + r.bottom) / 2 - (h.top + h.bottom) / 2) / scale
        })
      const inputs = [...card.querySelectorAll('.ports.inputs .port-row')]
      const outputs = [...card.querySelectorAll('.ports.outputs .port-row')]
      const left = [...card.querySelectorAll('.react-flow__handle-left')]
      const right = [...card.querySelectorAll('.react-flow__handle-right')]
      const chip = footer?.querySelector('.privileged-chip')
      const chipRect = chip?.getBoundingClientRect()
      const footerRect = footer?.getBoundingClientRect()
      return {
        id: card.getAttribute('data-node-id'),
        height: card.offsetHeight,
        modelled: Number(card.getAttribute('data-height')),
        bottomGap: (innerBottom - last.getBoundingClientRect().bottom) / scale,
        headOverflow: head.scrollHeight - head.clientHeight,
        ports: {
          inputs: inputs.map(name),
          outputs: outputs.map(name),
          inputHandles: left.map(handleId),
          outputHandles: right.map(handleId),
        },
        maxHandleDrift: Math.max(0, ...drift(inputs, left), ...drift(outputs, right)),
        chipInside: chipRect
          ? chipRect.left >= footerRect.left - 0.5 &&
            chipRect.right <= footerRect.right + 0.5 &&
            chipRect.top >= footerRect.top - 0.5 &&
            chipRect.bottom <= footerRect.bottom + 0.5 &&
            chip.scrollWidth <= chip.clientWidth
          : null,
      }
    }),
  )
}

/** Ports per node as the bundle declares them, the reference for checkGeometry. */
function declaredPorts(bundle) {
  return Object.fromEntries(
    Object.entries(bundle.nodes).map(([id, node]) => [
      id,
      { inputs: Object.keys(node.interface.inputs), outputs: Object.keys(node.interface.outputs) },
    ]),
  )
}

function checkGeometry(label, cards, expected) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const portsMatch = (card) => {
    const want = expected[card.id]
    return (
      want !== undefined &&
      same(card.ports.inputs, want.inputs) &&
      same(card.ports.inputHandles, want.inputs) &&
      same(card.ports.outputs, want.outputs) &&
      same(card.ports.outputHandles, want.outputs)
    )
  }
  const expectedCards = Object.keys(expected).length
  const bad = cards.filter(
    (card) =>
      card.height !== card.modelled ||
      // Never clipped; at most 1 px of slack, from the 1.5 px border snapping
      // to whole device pixels.
      card.bottomGap < -0.5 ||
      card.bottomGap > 1.5 ||
      card.headOverflow > 0 ||
      !portsMatch(card) ||
      card.maxHandleDrift > 1 ||
      card.chipInside === false,
  )
  check(
    `${label}: ${expectedCards} cards render at their modelled size, content and handles in place`,
    cards.length === expectedCards && bad.length === 0,
    JSON.stringify(cards.length === expectedCards ? bad : cards),
  )
}

/**
 * Whether every element matching the selector is fully visible: inside its
 * container on both axes, not clipped, and inside the viewport once scrolled
 * into view. Fails when nothing matches fewer than `atLeast` elements.
 */
async function checkVisible(page, label, selector, containerSelector, atLeast) {
  const result = await page.$$eval(
    selector,
    (els, containerSelector) => {
      const problems = []
      for (const el of els) {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const container = el.closest(containerSelector)
        const r = el.getBoundingClientRect()
        const c = container.getBoundingClientRect()
        const style = getComputedStyle(el)
        if (
          r.width === 0 ||
          r.height === 0 ||
          style.visibility === 'hidden' ||
          r.left < c.left - 0.5 ||
          r.right > c.right + 0.5 ||
          r.top < c.top - 0.5 ||
          r.bottom > c.bottom + 0.5 ||
          r.top < -0.5 ||
          r.bottom > window.innerHeight + 0.5 ||
          r.right > window.innerWidth + 0.5 ||
          el.scrollWidth > el.clientWidth ||
          el.scrollHeight > el.clientHeight + 1
        ) {
          problems.push(`${el.textContent} in ${containerSelector}`)
        }
      }
      return { count: els.length, problems }
    },
    containerSelector,
  )
  check(
    label,
    result.count >= atLeast && result.problems.length === 0,
    JSON.stringify(result),
  )
}

/** Opens the right-hand panel through the header button (it is closed by default). */
async function openPanel(page) {
  if (!(await page.$('.inspector'))) await page.click('.top-actions .tool-button')
  await page.waitForSelector('.inspector')
}

/** Selects a node and opens one of its inspector tabs (Overview by default). */
async function openNode(page, id, tab = 'Overview') {
  await page.click(`.node-card[data-node-id="${id}"] .node-head`)
  await page.waitForSelector('.inspector [role="tab"]')
  await openTab(page, tab)
}

async function openTab(page, tab) {
  await page.waitForFunction(
    (label) => [...document.querySelectorAll('.inspector [role="tab"]')].some((el) => el.textContent === label),
    {},
    tab,
  )
  await page.evaluate((label) => {
    const el = [...document.querySelectorAll('.inspector [role="tab"]')].find((e) => e.textContent === label)
    if (el.getAttribute('aria-selected') !== 'true') el.click()
  }, tab)
  await page.waitForFunction(
    (label) => document.querySelector('.inspector [role="tab"][aria-selected="true"]')?.textContent === label,
    {},
    tab,
  )
}

const tabLabels = (page) =>
  page.$$eval('.inspector [role="tab"]', (els) => els.map((el) => el.textContent))

/** Opens every collapsed <details> matching the selector, so innerText sees its content. */
async function openDetails(page, selector) {
  await page.$$eval(selector, (els) => els.forEach((el) => (el.open = true)))
}

/** Product of the opacities from an element up to the document. */
async function effectiveOpacity(page, selector) {
  return page.$eval(selector, (el) => {
    let opacity = 1
    for (let node = el; node; node = node.parentElement) {
      opacity *= Number(getComputedStyle(node).opacity)
    }
    return opacity
  })
}

/** Records whether the app swallowed the next keys (a window listener added last runs last). */
async function recordKeyDefaults(page) {
  await page.evaluate(() => {
    window.__keys = []
    window.addEventListener('keydown', (event) => {
      window.__keys.push({ key: event.key, prevented: event.defaultPrevented })
    })
  })
}

if (!skipBuild) {
  console.log('building…')
  const build = spawnSync(process.execPath,
    [join(uiRoot, 'node_modules/vite/bin/vite.js'), 'build', '--configLoader', 'runner'],
    { cwd: uiRoot, stdio: 'inherit' })
  if (build.status !== 0) {
    console.error('build failed')
    process.exit(1)
  }
}

const server = await startMockServer({
  root: join(uiRoot, 'dist'),
  eventDelayMs: 35,
})
const base = `http://127.0.0.1:${server.port}`
console.log(`mock server on ${base}`)

const browser = await puppeteer.launch({
  executablePath: findChromium(),
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars'],
})

const pageErrors = []
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1680, height: 1000 })
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    // Nodes the mock server has no package info for (vm-demo) answer 404 on /catalog/<name> by design.
    const missingPackage = message.text().includes('404') && message.location()?.url?.includes('/catalog/')
    if (message.type() === 'error' && !message.text().includes('favicon') && !missingPackage) {
      pageErrors.push(`console: ${message.text()}`)
    }
  })

  // ---------------------------------------------------------------- landing
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.drop-zone h2')
  const landingText = await page.evaluate(() => document.body.innerText)
  check('landing shows the bundle picker', landingText.includes('open a bundle file'))
  // The server routes sit in the collapsed "More ways to open" details.
  const landingMore = await page.$eval('.landing-more', (el) => ({
    open: el.open,
    text: el.textContent ?? '',
  }))
  check(
    'landing links the server routes under "More ways to open"',
    landingMore.text.includes('/runs/') && landingMore.text.includes('load from a URL'),
    JSON.stringify(landingMore),
  )
  check('landing keeps the extra ways collapsed by default', landingMore.open === false)
  await shot(page, '01-landing.png')

  // ------------------------------------------- bundle + replay (?bundle=url)
  await page.goto(`${base}/?bundle=examples/parallel-run.bundle.json`, {
    waitUntil: 'networkidle0',
  })
  await page.waitForSelector('.node-card')
  const labels = await page.$$eval('.node-card .node-title', (nodes) =>
    nodes.map((node) => node.textContent?.trim()),
  )
  check(
    'renders the parallel demo as generator → square/double → gather → condition → figlet/cowsay',
    ['Generator', 'Square', 'Double', 'Gather', 'Condition', 'Figlet', 'Cowsay'].every((label) =>
      labels.includes(label),
    ),
    `got ${JSON.stringify(labels)}`,
  )
  check(
    'gather is marked as a join',
    await page.$eval('.node-card[data-node-id="gather"]', (el) =>
      Boolean(el.querySelector('.topo-chip.join')),
    ),
  )
  check(
    'condition is marked as a branch',
    await page.$eval('.node-card[data-node-id="condition"]', (el) =>
      Boolean(el.querySelector('.topo-chip.branch')),
    ),
  )
  // Optional ports are drawn with a dashed handle (no "optional" tag any more).
  const optionalHandles = await page.$$eval(
    '.node-card[data-node-id="generator"] .react-flow__handle.optional',
    (els) => els.length,
  )
  const optionalRows = await page.$$eval(
    '.node-card[data-node-id="generator"] .port-row.optional',
    (els) => els.length,
  )
  check(
    'generator optional ports have dashed optional handles',
    optionalHandles === 2 && optionalRows === 2,
    `handles ${optionalHandles}, rows ${optionalRows}`,
  )
  check(
    'the details panel is closed by default and there is no node sidebar',
    (await page.$('.inspector')) === null && (await page.$('.node-list')) === null,
  )
  const vmMarks = await page.$$eval(
    '.node-vm, .graph-vm-chip, .is-privileged, .has-vm, .vm-badge, .privileged-chip, .privileged-edge, .invalid-vm-chip, .node-row-vm',
    (els) => els.length,
  )
  check('a document without vm shows no VM marks', vmMarks === 0, `got ${vmMarks}`)
  checkGeometry('parallel demo', await cardGeometry(page), declaredPorts(example('parallel.bundle.json')))

  // auto-play through the recorded log
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      if (!el) return false
      return (
        Number(el.getAttribute('data-cursor')) > 0 &&
        Number(el.getAttribute('data-cursor')) === Number(el.getAttribute('data-total')) &&
        el.getAttribute('data-run-status') === 'ok'
      )
    },
    { timeout: 30000, polling: 120 },
  )
  const afterPlay = await state(page)
  check('replay reaches run.finished', afterPlay.status === 'ok', JSON.stringify(afterPlay))
  check(
    'unselected branch is skipped, the selected one is ok',
    afterPlay.nodes.cowsay === 'skipped' && afterPlay.nodes.figlet === 'ok',
    JSON.stringify(afterPlay.nodes),
  )
  check('transfers route in four waves', afterPlay.waveIndex === 4, `got ${afterPlay.waveIndex}`)
  check(
    'transferred edges keep their payloads',
    await page.$$eval('.react-flow__edge.edge-transferred', (els) => els.length) >= 5,
  )
  const marks = await page.$$eval('.node-card', (cards) =>
    Object.fromEntries(
      cards.map((card) => {
        const mark = card.querySelector('.status-mark')
        return [card.getAttribute('data-node-id'), mark ? mark.getAttribute('aria-label') : null]
      }),
    ),
  )
  check(
    'finished cards carry a status mark: ok and skipped',
    marks.gather === 'ok' && marks.figlet === 'ok' && marks.cowsay === 'skipped',
    JSON.stringify(marks),
  )
  check(
    'the header names the finished run "Succeeded"',
    (await page.$eval('.top-title .status-chip', (el) => el.textContent?.trim())) === 'Succeeded',
  )
  const resultButton = await page.$eval('.top-actions .tool-button', (el) => el.textContent?.trim())
  check('the header button reads "Result" when the run has outputs', resultButton === 'Result', resultButton)
  await page.click('.top-actions .tool-button')
  await page.waitForSelector('.inspector')
  const resultPanel = await page.$eval('.inspector', (el) => ({
    head: el.querySelector('.panel-head strong')?.textContent,
    text: el.textContent ?? '',
  }))
  check(
    'the header button opens the panel with the run result',
    resultPanel.head === 'Result' && resultPanel.text.includes('Outputs'),
    JSON.stringify(resultPanel),
  )
  await page.click('.inspector [aria-label="Close details"]')
  await page.waitForFunction(() => !document.querySelector('.inspector'))
  check('the close button closes the panel', true)
  await page.click('.legend-wrap .icon-button')
  check('the legend opens behind the "?" button', (await page.$('.legend-pop')) !== null)
  await page.click('.legend-wrap .icon-button')
  await shot(page, '03-replay-end.png')

  // scrub back to the start and step
  await page.waitForSelector('input.replay-range')
  await setInputValue(page, 'input.replay-range', '0')
  await page.waitForFunction(
    () => Number(document.getElementById('rhysis-state')?.getAttribute('data-cursor')) === 0,
  )
  const scrubbed = await state(page)
  check(
    'scrubbing to event 0 leaves every node pending',
    Object.values(scrubbed.nodes).every((status) => status === 'pending'),
    JSON.stringify(scrubbed.nodes),
  )
  check(
    'pending cards show no status mark',
    (await page.$$eval('.node-card .status-mark', (els) => els.length)) === 0,
  )
  check(
    'the replay counter reads "step 0 / N"',
    /^step 0 \/ \d+$/.test(await page.$eval('.replay-counter', (el) => el.textContent?.trim() ?? '')),
  )
  await shot(page, '04-scrub-start.png')
  await page.click('.replay-controls button[title="Step one event"]')
  await page.waitForFunction(
    () => Number(document.getElementById('rhysis-state')?.getAttribute('data-cursor')) === 1,
  )
  check('step advances exactly one event', (await state(page)).cursor === 1)
  // Back to the end, so the port below has received its payloads.
  const total = Number(await page.$eval('input.replay-range', (el) => el.max))
  await setInputValue(page, 'input.replay-range', String(total))
  await page.waitForFunction(
    (n) => Number(document.getElementById('rhysis-state')?.getAttribute('data-cursor')) === n,
    {},
    total,
  )

  // ------------------------------------------------------------- inspector
  await openNode(page, 'gather')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('3d4e5f607182'),
  )
  const nodeInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check('node inspection shows package, hash and interface', nodeInspector.includes('gather')
    && nodeInspector.includes('Gather')
    && nodeInspector.includes('Joins two number records'))
  await page.click('.node-card[data-node-id="gather"] .ports.inputs .port-row')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('received payloads'),
  )
  const portInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'port inspection shows the payload schema',
    portInspector.includes('schemas/number-record.schema.json') &&
      portInspector.includes('urn:rhysis:number-record'),
  )
  const payloads = await page.$$eval('.inspector .value-view', (els) => els.map((el) => el.textContent ?? ''))
  check(
    'port inspection shows the transferred payload, parsed',
    portInspector.includes('received payloads') && payloads.some((text) => text.includes('history')),
    JSON.stringify(payloads).slice(0, 300),
  )
  await shot(page, '05-inspector.png')
  await page.click('.top-actions .tool-button')
  await page.waitForFunction(
    () => document.querySelector('.inspector .panel-head strong')?.textContent === 'Result',
    { timeout: 3000 },
  ).catch(() => undefined)
  check(
    'Result, pressed while a port is inspected, shows the run result',
    (await page.$eval('.inspector .panel-head strong', (el) => el.textContent).catch(() => null)) === 'Result',
  )

  // --------------------------------------------------- sidecar vs auto-layout
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.drop-zone input[type=file]')
  const [bundleInput] = await page.$$('.drop-zone input[type=file]')
  await bundleInput.uploadFile(join(uiRoot, 'public', 'examples', 'parallel.bundle.json'))
  await page.waitForSelector('.node-card')
  await page.waitForFunction(() => {
    const el = document.getElementById('rhysis-state')
    return Boolean(el && el.getAttribute('data-positions') !== '{}')
  })
  const autoPositions = (await state(page)).positions
  check(
    'auto-layout (ELK) spreads the demo left to right',
    autoPositions.generator.x < autoPositions.square.x &&
      autoPositions.square.x < autoPositions.gather.x &&
      autoPositions.gather.x < autoPositions.condition.x,
    JSON.stringify(autoPositions),
  )
  await shot(page, '02-auto-layout.png')
  await page.waitForSelector('.top-actions input[type=file]')
  const [layoutInput] = await page.$$('.top-actions input[type=file]')
  await layoutInput.uploadFile(join(uiRoot, 'public', 'examples', 'parallel.layout.json'))
  await page.waitForFunction(() => {
    const el = document.getElementById('rhysis-state')
    const positions = JSON.parse(el?.getAttribute('data-positions') ?? '{}')
    return positions.generator?.x === 0 && positions.figlet?.x === 1120
  })
  check('layout sidecar overrides auto-layout exactly', true)
  await shot(page, '06-sidecar.png')

  // -------------------------------------------------------------- graph page
  await page.goto(`${base}/graphs/demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card')
  check('the graph page opens with the panel closed', (await page.$('.inspector')) === null)
  await openPanel(page)
  await page.waitForSelector('.run-form')
  const formText = await page.$eval('.run-form', (el) => el.textContent ?? '')
  check(
    'graph page generates a run-input form for unconnected inputs',
    formText.includes('generator.value') &&
      formText.includes('generator.record') &&
      formText.includes('Run graph') &&
      formText.includes('optional'),
  )
  // invalid JSON in an optional field still blocks the run
  await page.type('[id="run-input-generator.record"]', '{bad')
  await page.click('.run-form .tool-button.primary')
  await page.waitForSelector('.form-field.has-error .field-error')
  check(
    'run form validates JSON fields before running',
    (await page.$eval('.form-field.has-error .field-error', (el) => el.textContent))?.includes(
      'invalid JSON',
    ),
  )
  await page.$eval('[id="run-input-generator.record"]', (el) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(el, '')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await page.type('[id="run-input-generator.value"]', '17')
  // The draft survives inspecting a node and closing the panel.
  await openNode(page, 'square')
  await page.click('.inspector [aria-label="Close details"]')
  await openPanel(page)
  await page.waitForSelector('.run-form')
  const kept = await page.$eval('[id="run-input-generator.value"]', (el) => el.value)
  check('typed run inputs survive inspecting a node and closing the panel', kept === '17', kept)
  await shot(page, '07-graph-page.png')
  await page.click('.run-form .tool-button.primary')
  await page.waitForFunction(() => window.location.pathname.startsWith('/runs/'), {
    timeout: 10000,
  })
  check('run button posts the run and opens its view', true)

  // ---------------------------------------------------------------- run page
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      return (
        el &&
        Number(el.getAttribute('data-cursor')) === Number(el.getAttribute('data-total')) &&
        el.getAttribute('data-run-status') === 'ok' &&
        Number(el.getAttribute('data-total')) > 0
      )
    },
    { timeout: 30000, polling: 120 },
  )
  const runState = await state(page)
  await openPanel(page)
  const sideText = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check('run page streams the run and folds it with the same reducer', runState.status === 'ok')
  check(
    'run page shows run inputs and outputs in the panel',
    sideText.includes('Inputs') && sideText.includes('generator.value') && sideText.includes('Outputs') && sideText.includes('figlet.text'),
  )
  check(
    'run page names the finished run "Succeeded"',
    (await page.$eval('.top-title .status-chip', (el) => el.textContent?.trim())) === 'Succeeded',
  )
  const outputBlocks = await page.$$eval('.inspector .io-row .vv-raw', (els) =>
    els.map((el) => el.textContent ?? ''),
  )
  check(
    'string payloads render raw rather than JSON-escaped',
    outputBlocks.some((text) => text.includes('\n')),
  )
  check(
    'run page marks the skipped node',
    runState.nodes.cowsay === 'skipped',
    JSON.stringify(runState.nodes),
  )
  await shot(page, '08-run-page.png')

  const liveButton = await page.$('.replay-controls .icon-button.active')
  check('run page offers the live tail while streaming', Boolean(liveButton) || runState.cursor > 0)

  // graph page form rejects missing required values on a required port graph
  // (demo has none required: the Run button must work without values)
  await page.goto(`${base}/graphs/demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card')
  await openPanel(page)
  await page.waitForSelector('.run-form')
  await page.click('.run-form .tool-button.primary')
  await page.waitForFunction(() => window.location.pathname.startsWith('/runs/'), {
    timeout: 10000,
  })
  check('run button works with every run input optional', true)

  // ---------------------------------------------------------------- VM specs
  await page.goto(`${base}/graphs/vm-demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card[data-node-id="agent"]')
  const cards = await page.$$eval('.node-card', (els) =>
    Object.fromEntries(
      els.map((el) => [
        el.getAttribute('data-node-id'),
        {
          vm: el.querySelector('.node-vm')?.textContent ?? null,
          privileged: el.classList.contains('is-privileged'),
          hatched: el.classList.contains('privileged-edge'),
          labelled: Boolean(el.querySelector('.node-vm .privileged-chip')),
        },
      ]),
    ),
  )
  check(
    'a plain worker shows a VM badge with vCPU and memory, unmarked',
    Boolean(cards.check?.vm?.includes('2 vCPU') && cards.check.vm.includes('1536 MiB')) &&
      !cards.check.privileged &&
      !cards.check.labelled,
    JSON.stringify(cards.check),
  )
  check(
    'a node privileged by role is labelled and hatched, with one quiet size row (grants are in the inspector)',
    Boolean(cards.agent?.privileged && cards.agent.labelled && cards.agent.hatched) &&
      cards.agent.vm.includes('vCPU') &&
      !cards.agent.vm.includes('majtek'),
    JSON.stringify(cards.agent),
  )
  check(
    'a node privileged by network only is labelled',
    Boolean(cards.checkout?.privileged && cards.checkout.labelled),
    JSON.stringify(cards.checkout),
  )
  check(
    'every VM footer is a single row',
    (await page.$$eval('.node-vm', (els) => els.map((el) => el.querySelectorAll('.node-vm-row').length))).every(
      (rows) => rows === 1,
    ),
  )
  check(
    'a node without vm in the same graph has no VM badge',
    cards.report?.vm === null && !cards.report.privileged,
    JSON.stringify(cards.report),
  )
  checkGeometry('VM demo', await cardGeometry(page), declaredPorts(example('vm.bundle.json')))
  await page.click('.legend-wrap .icon-button')
  await page.waitForSelector('.legend-pop')
  await checkVisible(page, 'legend VM labels are fully visible', '.legend-pop .topo-chip', '.legend-pop', 4)
  await page.click('.legend-wrap .icon-button')
  check('the legend closes on a second click', (await page.$('.legend-pop')) === null)
  const ariaLabels = await page.$$eval('.react-flow__node', (els) =>
    Object.fromEntries(els.map((el) => [el.getAttribute('data-id'), el.getAttribute('aria-label')])),
  )
  check(
    'canvas nodes are named with their VM and privileged state',
    ariaLabels.agent === 'Agent, VM, privileged' && ariaLabels.check === 'Check, VM',
    JSON.stringify(ariaLabels),
  )

  // The VM demo is view-only in the mock: its graph route redirects to the
  // standalone bundle viewer (no run form), and the API refuses runs.
  const demoPage = await page.evaluate(() => ({
    url: window.location.pathname + window.location.search,
    form: Boolean(document.querySelector('.run-form')),
  }))
  check(
    'the VM demo opens in the bundle viewer, with no run form',
    demoPage.url === '/?bundle=examples/vm.bundle.json' && !demoPage.form,
    JSON.stringify(demoPage),
  )
  const vmDemoHash = example('vm.bundle.json').hash
  const refusals = []
  for (const id of ['vm-demo', vmDemoHash]) {
    const response = await fetch(`${base}/graphs/${id}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: {} }),
    })
    refusals.push({ id, status: response.status, body: await response.text() })
  }
  check(
    'the mock refuses VM demo runs with 409, by alias and by hash',
    refusals.every((refusal) => refusal.status === 409 && refusal.body.includes('view-only')),
    JSON.stringify(refusals),
  )
  const redirects = []
  for (const id of ['vm-demo', vmDemoHash]) {
    for (const tail of ['', '/', '//']) {
      const response = await fetch(`${base}/graphs/${id}/view${tail}`, { redirect: 'manual' })
      redirects.push({ id, tail, status: response.status, location: response.headers.get('location') })
    }
  }
  check(
    'the VM demo view redirects to the bundle viewer by alias and hash, with any trailing slashes',
    redirects.every(
      (r) => r.status === 302 && r.location === '/?bundle=examples/vm.bundle.json',
    ),
    JSON.stringify(redirects),
  )

  const graphChip = await page.$eval('.graph-vm-chip', (el) => ({
    text: el.textContent ?? '',
    name: el.getAttribute('aria-label') ?? '',
    hatched: el.classList.contains('privileged-edge'),
  }))
  check(
    'the graph VM shows in the header, labelled privileged and hatched, named by its visible text and what it does',
    graphChip.text.includes('graph VM') &&
      graphChip.text.includes('privileged') &&
      graphChip.hatched &&
      graphChip.name.startsWith('privileged graph VM ') &&
      graphChip.name.endsWith(': show the spec in the inspector'),
    JSON.stringify(graphChip),
  )
  check('the VM demo opens with the panel closed', (await page.$('.inspector')) === null)
  await page.click('.graph-vm-chip')
  await page.waitForSelector('.inspector')
  const graphInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  // The args row: the dd after the dt whose text starts with "args".
  const graphArgs = await page.$$eval('.inspector .vm-facts dt', (dts) => {
    const dt = dts.find((el) => (el.textContent ?? '').startsWith('args'))
    const items = dt?.nextElementSibling?.querySelectorAll('li') ?? []
    return [...items].map((li) => li.textContent)
  })
  check(
    'the inspector with nothing selected shows the graph VM spec',
    graphInspector.includes('graph VM') &&
      graphInspector.includes('orchestrator') &&
      graphInspector.includes('rhysis/bin/rhysis') &&
      JSON.stringify(graphArgs) ===
        JSON.stringify(['"run"', '"graph.json"', '"--catalog"', '"catalog.json"']) &&
      Boolean(await page.$('.inspector .vm-section.privileged-edge')),
  )
  await shot(page, '09-vm-graph.png')

  // The header chip opens the graph VM by click, Space and Enter, and moves
  // focus to the inspector's graph VM heading.
  const selected = () =>
    page.$eval('#rhysis-state', (el) => el.getAttribute('data-selected') ?? '')
  for (const how of ['click', 'Space', 'Enter']) {
    await page.click('.node-card[data-node-id="check"] .node-head')
    await page.waitForFunction(() =>
      document.getElementById('rhysis-state')?.getAttribute('data-selected'),
    )
    if (how === 'click') {
      await page.click('.graph-vm-chip')
    } else {
      await page.focus('.graph-vm-chip')
      await page.keyboard.press(how)
    }
    await page
      .waitForFunction(
        () =>
          document.getElementById('rhysis-state')?.getAttribute('data-selected') === '' &&
          document.activeElement?.id === 'graph-vm-heading',
        { timeout: 3000 },
      )
      .catch(() => {})
    check(
      `the graph VM chip opens the graph VM spec on ${how} and focuses it`,
      (await selected()) === '' &&
        (await page.evaluate(() => document.activeElement?.id)) === 'graph-vm-heading',
      `selected=${await selected()}`,
    )
  }

  // With no replay, and with focus in the inspector, Space/Home/End are left
  // to the browser: the inspector scrolls.
  await page.setViewport({ width: 1680, height: 420 })
  await page.click('.graph-vm-chip')
  await page.waitForFunction(() => document.activeElement?.id === 'graph-vm-heading')
  // The VM table is collapsed ("All fields"); open it so the panel has to scroll.
  await openDetails(page, '.inspector details.vm-more')
  await recordKeyDefaults(page)
  const scrollable = await page.$eval('.inspector .panel-body', (el) => el.scrollHeight > el.clientHeight)
  await page.$eval('.inspector .panel-body', (el) => {
    el.scrollTop = 0
  })
  await page.keyboard.press('End')
  await new Promise((resolve) => setTimeout(resolve, 300))
  const scrolledTo = await page.$eval('.inspector .panel-body', (el) => el.scrollTop)
  await page.keyboard.press('Home')
  await page.keyboard.press('Space')
  const keys = await page.evaluate(() => window.__keys)
  check(
    'Space, Home and End are not swallowed without a replay; End scrolls the inspector',
    scrollable && scrolledTo > 0 && keys.length === 3 && keys.every((key) => !key.prevented),
    JSON.stringify({ scrollable, scrolledTo, keys }),
  )
  // Outside the inspector too: with no replay, Home and End on the page are
  // not taken as replay shortcuts.
  await page.evaluate(() => {
    document.activeElement?.blur()
    window.__keys = []
  })
  await page.keyboard.press('Home')
  await page.keyboard.press('End')
  const pageKeys = await page.evaluate(() => ({
    keys: window.__keys,
    focus: document.activeElement?.tagName,
  }))
  check(
    'Home and End on the page are not swallowed without a replay',
    pageKeys.focus === 'BODY' &&
      pageKeys.keys.length === 2 &&
      pageKeys.keys.every((key) => !key.prevented),
    JSON.stringify(pageKeys),
  )
  await page.setViewport({ width: 1680, height: 1000 })

  await openNode(page, 'check')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('VM spec'),
  )
  check(
    'the inspector shows a node VM as a one-line summary, with the fields collapsed',
    (await page.$eval('.inspector .vm-summary', (el) => el.textContent ?? '')).includes('2 vCPU') &&
      (await page.$eval('.inspector details.vm-more', (el) => el.open)) === false,
  )
  const checkInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector shows diskMiB 0 as the read-only store, with converted labels',
    checkInspector.includes('Disk') &&
      checkInspector.includes('diskMiB') &&
      checkInspector.includes('read-only store') &&
      checkInspector.includes('Memory'),
  )
  await openNode(page, 'agent')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('majtek'),
  )
  const agentInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector shows the full privileged spec, store paths and quoted args',
    ['entrypoint', 'packages', 'memMiB', 'deadlineS', 'network', 'roles', 'workspace'].every(
      (field) => agentInspector.includes(field),
    ) &&
      agentInspector.includes('/nix/store/') &&
      agentInspector.includes('"--max-turns"') &&
      agentInspector.includes('privileged'),
  )
  await openNode(page, 'checkout')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('forgejo'),
  )
  check(
    'the inspector shows the network grant of a node privileged by network only',
    (await page.$eval('.inspector .vm-summary', (el) => el.textContent ?? '')).includes('network forgejo'),
  )
  await openNode(page, 'agent')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('majtek'),
  )
  await shot(page, '10-vm-inspector.png')

  // Narrow breakpoint, with a layout sidecar loaded: labels stay visible, and
  // both the graph VM chip and the sidecar action stay visible and focusable.
  await page.setViewport({ width: 1000, height: 900 })
  await page.goto(`${base}/graphs/vm-demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card[data-node-id="agent"]')
  await page.click('.legend-wrap .icon-button')
  await page.waitForSelector('.legend-pop')
  await checkVisible(page, 'at the narrow breakpoint, legend VM labels stay fully visible', '.legend-pop .topo-chip', '.legend-pop', 4)
  await page.click('.legend-wrap .icon-button')
  mkdirSync(shotsDir, { recursive: true })
  const sidecarFile = join(shotsDir, 'vm-demo.layout.json')
  writeFileSync(sidecarFile, JSON.stringify({ checkout: { x: 0, y: 0 } }))
  const [vmLayoutInput] = await page.$$('.top-actions input[type=file]')
  await vmLayoutInput.uploadFile(sidecarFile)
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.top-actions button')].some((el) => el.textContent?.includes('×')),
  )
  const headerControls = await page.evaluate(() => {
    const bar = document.querySelector('.top-bar').getBoundingClientRect()
    const sidecar = [...document.querySelectorAll('.top-actions button')].find((el) =>
      el.textContent?.includes('×'),
    )
    const result = {}
    for (const [name, el] of [
      ['graphVm', document.querySelector('.graph-vm-chip')],
      ['sidecar', sidecar],
    ]) {
      const r = el.getBoundingClientRect()
      el.focus()
      result[name] = {
        visible:
          r.width > 0 &&
          r.left >= bar.left - 0.5 &&
          r.right <= Math.min(bar.right, window.innerWidth) + 0.5 &&
          r.top >= bar.top - 0.5 &&
          r.bottom <= bar.bottom + 0.5,
        focusable: document.activeElement === el,
      }
    }
    const title = document.querySelector('.top-title strong')
    result.title = {
      text: title.textContent,
      visible: title.scrollWidth <= title.clientWidth && title.getBoundingClientRect().width > 0,
      focusable: true,
    }
    return result
  })
  check(
    'at 1000 px with a sidecar loaded, the full title, the graph VM chip and the sidecar action stay visible',
    Object.values(headerControls).every((control) => control.visible && control.focusable),
    JSON.stringify(headerControls),
  )
  await shot(page, '11-vm-narrow.png')
  await page.setViewport({ width: 1680, height: 1000 })

  // Replay pages keep their shortcuts, except while focus is in the inspector.
  await page.goto(`${base}/?bundle=examples/parallel-run.bundle.json`, { waitUntil: 'networkidle0' })
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      return el && Number(el.getAttribute('data-cursor')) === Number(el.getAttribute('data-total'))
        && Number(el.getAttribute('data-total')) > 0
    },
    { timeout: 30000, polling: 120 },
  )
  await page.evaluate(() => document.activeElement?.blur())
  await page.keyboard.press('Home')
  const afterHome = (await state(page)).cursor
  await openNode(page, 'gather')
  await page.waitForSelector('.inspector .panel-head .icon-button')
  await page.focus('.inspector .panel-head .icon-button')
  await page.keyboard.press('End')
  const afterEndInInspector = (await state(page)).cursor
  check(
    'replay shortcuts work on the page but not while focus is in the inspector',
    afterHome === 0 && afterEndInInspector === 0,
    `after Home ${afterHome}, after End in the inspector ${afterEndInInspector}`,
  )

  // Space on an active replay: in the background it plays and pauses; on a
  // focused port it selects that item and leaves the replay alone; in the
  // inspector it scrolls and leaves the replay alone.
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const selection = () =>
    page.$eval('#rhysis-state', (el) => el.getAttribute('data-selected') ?? '')
  await page.evaluate(() => document.activeElement?.blur())
  await page.keyboard.press('Home')
  await page.keyboard.press('Space')
  await sleep(700)
  const playedTo = (await state(page)).cursor
  await page.keyboard.press('Space')
  await sleep(150)
  const pausedAt = (await state(page)).cursor
  await sleep(500)
  const stillAt = (await state(page)).cursor
  check(
    'Space in the background plays and pauses the replay',
    playedTo > 0 && pausedAt === stillAt,
    `played to ${playedTo}, paused at ${pausedAt}, still at ${stillAt}`,
  )
  await page.keyboard.press('Home')
  await page.focus('.node-card[data-node-id="square"] .ports.inputs .port-row')
  await page.keyboard.press('Space')
  await sleep(500)
  const portSpace = { selected: await selection(), cursor: (await state(page)).cursor }
  check(
    'Space on a focused port selects it without advancing the replay',
    portSpace.selected.includes('"input"') &&
      portSpace.selected.includes('square') &&
      portSpace.cursor === 0,
    JSON.stringify({ portSpace }),
  )
  // React Flow's own node and edge wrappers handle Space as selection.
  await page.keyboard.press('Home')
  const wrapperSpace = {}
  for (const selector of ['.react-flow__node[tabindex]', '.react-flow__edge[tabindex]']) {
    const found = await page.$(selector)
    if (!found) {
      wrapperSpace[selector] = 'missing'
      continue
    }
    const focusedId = await page.$eval(selector, (el) => {
      el.focus()
      return document.activeElement === el ? el.getAttribute('data-id') : null
    })
    const focused = focusedId !== null
    if (!focused) {
      wrapperSpace[selector] = 'not focused'
      continue
    }
    await page.keyboard.press('Space')
    await sleep(500)
    wrapperSpace[selector] = {
      cursor: (await state(page)).cursor,
      selected: await selection(),
      // A selected edge moves to another layer, so match by id, not position.
      stillFocused: await page.evaluate(
        (sel, id) => document.activeElement?.matches(sel) === true && document.activeElement.getAttribute('data-id') === id,
        selector,
        focusedId,
      ),
    }
  }
  check(
    'Space on a focused React Flow node or edge wrapper opens it in the details, keeps focus and leaves the replay alone',
    Object.values(wrapperSpace).every((entry) => entry.cursor === 0 && entry.stillFocused) &&
      wrapperSpace['.react-flow__node[tabindex]'].selected.includes('"node"') &&
      wrapperSpace['.react-flow__edge[tabindex]'].selected.includes('"edge"'),
    JSON.stringify(wrapperSpace),
  )
  // Enter does the same, from a closed panel.
  await page.click('.inspector [aria-label="Close details"]')
  await page.waitForFunction(() => !document.querySelector('.inspector'))
  await page.$eval('.react-flow__node[data-id="gather"]', (el) => el.focus())
  await page.keyboard.press('Enter')
  await page.waitForSelector('.inspector [role="tab"]')
  const enterOpen = {
    selected: await selection(),
    heading: await page.$eval('.inspector .panel-head strong', (el) => el.textContent),
    cursor: (await state(page)).cursor,
  }
  check(
    'Enter on a focused node opens it in a closed details panel',
    enterOpen.selected.includes('"gather"') && enterOpen.cursor === 0 && Boolean(enterOpen.heading),
    JSON.stringify(enterOpen),
  )
  // gather stays selected from Enter. Shrink only now: after a resize the
  // canvas re-lays out and a coordinate click can land where the node head
  // used to be.
  await page.waitForSelector('.inspector .panel-body')
  await page.setViewport({ width: 1680, height: 420 })
  // Open the collapsed "Details" so the short panel has something to scroll.
  await openDetails(page, '.inspector details')
  const inspectorFocus = await page.$eval('.inspector .panel-body', (el) => {
    el.scrollTop = 0
    // The shipped inspector is in the tab order; no tabindex added here.
    el.focus()
    return {
      focused: document.activeElement === el && el.tabIndex === 0,
      scrollable: el.scrollHeight > el.clientHeight,
    }
  })
  await page.keyboard.press('Space')
  await sleep(500)
  const inspectorSpace = {
    ...inspectorFocus,
    scrollTop: await page.$eval('.inspector .panel-body', (el) => el.scrollTop),
    cursor: (await state(page)).cursor,
  }
  check(
    'Space in the inspector scrolls it without advancing the replay',
    inspectorSpace.focused &&
      inspectorSpace.scrollable &&
      inspectorSpace.scrollTop > 0 &&
      inspectorSpace.cursor === 0,
    JSON.stringify(inspectorSpace),
  )
  await page.setViewport({ width: 1680, height: 1000 })

  // Stress: a 16-port privileged VM node with a long label and a long id, a
  // skipped privileged node, an invalid spec, and a VM-free node with a long
  // title and package name.
  const stressSpec = {
    version: 1,
    kind: 'worker',
    entrypoint: {
      path: '/nix/store/0000000000000000000000000000000a-wide/bin/wide',
      args: ['a  b', ''],
    },
    packages: [],
    vcpu: 16,
    memMiB: 1536,
    diskMiB: 0,
    deadlineS: 90,
    network: 'a-very-long-network-profile-nm',
    roles: ['a-rather-long-role-name-here', 'deploy', 'audit'],
    workspace: false,
  }
  const wide = 'wide_node_with_a_very_long_unbroken_identifier_0123456789'
  const textSchema = 'schemas/text.schema.json'
  const ports = (count) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`in${index}`, { schema: textSchema }]),
    )
  const iface = (label, inputs) => ({
    protocol: 1,
    execution: 'one-shot',
    label,
    inputs,
    outputs: { out: { schema: textSchema } },
  })
  const longLabel = 'A very long node label that would wrap onto a second line of the header'
  const plainLabel = 'A VM-free node whose title is long enough to need two lines and more'
  const plainPackage = 'a-package-name-that-is-far-too-long-for-the-card-header'
  const stress = {
    version: 1,
    hash: 'stress',
    graph: {
      version: 1,
      nodes: {
        [wide]: { package: 'wide', vm: stressSpec },
        skipper: { package: 'skipper', vm: { ...stressSpec, roles: [], network: 'forgejo' } },
        broken: {
          package: 'broken',
          vm: { ...stressSpec, version: 2, vcpu: undefined, roles: ['X'.repeat(300)], network: 'none' },
        },
        plain: { package: plainPackage },
      },
      edges: [
        { from: [wide, 'out'], to: ['skipper', 'in0'] },
        { from: ['skipper', 'out'], to: ['plain', 'in0'] },
      ],
      // A privileged graph VM next to a long title (the file name).
      vm: stressSpec,
    },
    nodes: {
      [wide]: {
        package: 'wide',
        hash: 'h1',
        interface: {
          ...iface(longLabel, ports(16)),
          outputs: { out: { schema: textSchema }, out2: { schema: textSchema } },
        },
      },
      skipper: { package: 'skipper', hash: 'h2', interface: iface('Skipper', ports(1)) },
      broken: {
        package: 'broken',
        hash: 'h3',
        interface: { protocol: 1, execution: 'one-shot', label: 'Broken', inputs: {}, outputs: {} },
      },
      plain: { package: plainPackage, hash: 'h4', interface: iface(plainLabel, ports(2)) },
    },
    schemas: { [textSchema]: { type: 'string' } },
    events: [
      { type: 'run.started', run: 's', timestamp: 1, protocol: 1, graph: 'stress', inputs: {} },
      { type: 'node.started', run: 's', timestamp: 2, node: wide },
      { type: 'node.log', run: 's', timestamp: 2, node: wide, line: 'working' },
      { type: 'node.finished', run: 's', timestamp: 3, node: wide, status: 'ok', exit_code: 0 },
      { type: 'node.skipped', run: 's', timestamp: 4, node: 'skipper', reason: 'test' },
      { type: 'node.skipped', run: 's', timestamp: 5, node: 'plain', reason: 'test' },
      { type: 'run.finished', run: 's', timestamp: 6, status: 'ok', outputs: [] },
    ],
  }
  const stressFile = join(
    shotsDir,
    `stress-bundle-with-a-deliberately-long-file-name-${'0123456789'.repeat(18)}.bundle.json`,
  )
  writeFileSync(stressFile, JSON.stringify(stress))
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  const [stressInput] = await page.$$('.drop-zone input[type=file]')
  await stressInput.uploadFile(stressFile)
  await page.waitForSelector(`.node-card[data-node-id="${wide}"]`)
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      return el && JSON.parse(el.getAttribute('data-nodes') ?? '{}').skipper === 'skipped'
    },
    { timeout: 15000 },
  )
  // With a replay loaded, Space on the graph VM chip opens the spec and leaves
  // the replay alone.
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      return el && el.getAttribute('data-cursor') === el.getAttribute('data-total')
    },
    { timeout: 15000 },
  )
  const beforeChipSpace = (await state(page)).cursor
  await page.focus('.graph-vm-chip')
  await page.keyboard.press('Space')
  await new Promise((resolve) => setTimeout(resolve, 300))
  const afterChipSpace = {
    cursor: (await state(page)).cursor,
    focus: await page.evaluate(() => document.activeElement?.id),
  }
  check(
    'Space on the graph VM chip during a replay opens the spec without touching the replay',
    afterChipSpace.cursor === beforeChipSpace && afterChipSpace.focus === 'graph-vm-heading',
    JSON.stringify({ beforeChipSpace, afterChipSpace }),
  )
  const stressCards = await cardGeometry(page)
  checkGeometry('stress bundle (16 ports, long labels, invalid spec, no vm)', stressCards, declaredPorts(stress))
  check(
    'the 16-port VM card is modelled with every port and its one VM row',
    // HEADER_HEIGHT 60 + 16 rows of 26 + 10 footer + VM row (1 border + 2*2 padding + 22).
    stressCards.find((card) => card.id === wide)?.modelled === 60 + 16 * 26 + 10 + 27,
    JSON.stringify(stressCards),
  )
  const wideFooter = await page.$eval(`.node-card[data-node-id="${wide}"] .node-vm`, (footer) => {
    const size = footer.querySelector('.vm-size')
    const r = size?.getBoundingClientRect()
    const f = footer.getBoundingClientRect()
    return {
      text: footer.textContent,
      rows: footer.querySelectorAll('.node-vm-row').length,
      size: size?.textContent,
      sizeVisible: Boolean(
        r && r.width > 0 && r.left >= f.left && r.right <= f.right && size.scrollWidth <= size.clientWidth,
      ),
    }
  })
  check(
    'the privileged label and the full size text survive big values in the single VM row',
    wideFooter.text.includes('privileged') &&
      wideFooter.rows === 1 &&
      wideFooter.size.includes('16 vCPU') &&
      wideFooter.sizeVisible,
    JSON.stringify(wideFooter),
  )
  const plainHead = await page.$eval('.node-card[data-node-id="plain"]', (card) => {
    const title = card.querySelector('.node-title')
    const titleRect = title.getBoundingClientRect()
    const headRect = card.querySelector('.node-head').getBoundingClientRect()
    const pkg = card.querySelector('.node-package')
    const lineHeight = parseFloat(getComputedStyle(title).lineHeight)
    return {
      lines: Math.round(title.clientHeight / lineHeight),
      truncated: title.scrollWidth > title.clientWidth,
      inHead: titleRect.right <= headRect.right + 0.5,
      titleAttr: title.getAttribute('title'),
      packageAttr: pkg.getAttribute('title'),
      packageOneLine: pkg.clientHeight <= parseFloat(getComputedStyle(pkg).lineHeight) + 1,
    }
  })
  check(
    'a VM-free card truncates a long title to one line inside the header and keeps the full title and package in tooltips',
    plainHead.lines === 1 &&
      plainHead.truncated &&
      plainHead.inHead &&
      plainHead.titleAttr === plainLabel &&
      plainHead.packageAttr === `${plainPackage} · h4` &&
      plainHead.packageOneLine,
    JSON.stringify(plainHead),
  )
  const skippedVm = await effectiveOpacity(page, '.node-card[data-node-id="skipper"] .node-vm .privileged-chip')
  const skippedHead = await effectiveOpacity(page, '.node-card[data-node-id="skipper"] .node-title')
  const okHead = await effectiveOpacity(page, `.node-card[data-node-id="${wide}"] .node-title`)
  check(
    'a skipped card is dimmed as a whole (privileged label included, still dimmed only to a readable level) while an ok card is not',
    skippedVm === skippedHead && skippedHead < 1 && skippedHead >= 0.5 && okHead === 1,
    `vm=${skippedVm} head=${skippedHead} ok=${okHead}`,
  )
  // The node list is gone; the cards must stay intact at the narrow breakpoint too.
  await page.setViewport({ width: 1000, height: 900 })
  await new Promise((resolve) => setTimeout(resolve, 300))
  checkGeometry('stress bundle at 1000 px', await cardGeometry(page), declaredPorts(stress))
  // A long title (the file name) truncates; the graph VM chip next to it keeps
  // its privileged label and badge whole.
  const headerFit = () =>
    page.evaluate(() => {
      const chip = document.querySelector('.graph-vm-chip').getBoundingClientRect()
      const bar = document.querySelector('.top-bar').getBoundingClientRect()
      const chipInside =
        chip.width > 0 &&
        chip.left >= Math.max(bar.left, 0) - 0.5 &&
        chip.right <= Math.min(bar.right, window.innerWidth) + 0.5 &&
        chip.top >= bar.top - 0.5 &&
        chip.bottom <= bar.bottom + 0.5
      const title = document.querySelector('.top-title strong')
      const badges = [...document.querySelectorAll('.graph-vm-chip > .topo-chip, .graph-vm-chip > .vm-size')].map((el) => {
        const r = el.getBoundingClientRect()
        return {
          text: el.textContent,
          inside: r.width > 0 && r.left >= chip.left - 0.5 && r.right <= chip.right + 0.5,
          whole: el.scrollWidth <= el.clientWidth,
        }
      })
      return { titleTruncated: title.scrollWidth > title.clientWidth, chipInside, badges }
    })
  const narrowHeader = await headerFit()
  await page.setViewport({ width: 1680, height: 1000 })
  const wideHeader = await headerFit()
  check(
    'at 1000 px a long title truncates, and at both widths the graph VM chip stays inside the header with its privileged label and badge whole',
    narrowHeader.titleTruncated &&
      [wideHeader, narrowHeader].every(
        (header) =>
          header.chipInside &&
          header.badges.length === 2 &&
          header.badges.every((badge) => badge.inside && badge.whole),
      ),
    JSON.stringify({ wideHeader, narrowHeader }),
  )
  // Below 900 px the chip drops the size but keeps "graph VM" (a plain one has nothing else).
  await page.setViewport({ width: 860, height: 900 })
  await new Promise((resolve) => setTimeout(resolve, 300))
  const tinyChip = await page.$eval('.graph-vm-chip .vm-size', (el) => ({
    shown: el.getBoundingClientRect().width > 0 ? el.innerText.trim() : '',
  }))
  await page.setViewport({ width: 1680, height: 1000 })
  await new Promise((resolve) => setTimeout(resolve, 300))
  check(
    'at 860 px the graph VM chip still reads "graph VM", without its size',
    tinyChip.shown === 'graph VM',
    JSON.stringify(tinyChip),
  )
  const brokenFooter = await page.$eval('.node-card[data-node-id="broken"] .node-vm', (el) => el.textContent)
  check(
    'an invalid spec shows as invalid and privileged on its card, with no made-up values',
    brokenFooter.includes('invalid VM spec') && brokenFooter.includes('privileged') && !brokenFooter.includes('vCPU'),
    brokenFooter,
  )
  await openNode(page, 'broken')
  await page.waitForFunction(() => document.querySelector('.inspector')?.textContent?.includes('invalid VM spec'))
  const brokenInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector says why an invalid spec is privileged and lists what is wrong',
    brokenInspector.includes('Marked privileged because the VM spec is invalid') &&
      brokenInspector.includes('vcpu is missing') &&
      brokenInspector.includes('version 2 is not supported'),
    brokenInspector,
  )
  await page.setViewport({ width: 1000, height: 900 })
  await new Promise((resolve) => setTimeout(resolve, 200))
  await checkVisible(
    page,
    'at the narrow breakpoint, a long invalid value wraps inside the inspector',
    '.inspector .invalid-vm-problems li',
    '.inspector',
    3,
  )
  await page.setViewport({ width: 1680, height: 1000 })
  await openNode(page, wide)
  await page.waitForFunction(
    (id) =>
      document.getElementById('rhysis-state')?.getAttribute('data-selected')?.includes(id) &&
      !document.querySelector('.inspector')?.textContent?.includes('invalid VM spec'),
    {},
    wide,
  )
  await page.waitForFunction(() => document.querySelector('.inspector')?.textContent?.includes('VM spec'))
  await openDetails(page, '.inspector details.vm-more')
  const argsText = await page.$eval('.inspector', (el) => el.innerText)
  check(
    'args keep doubled spaces and empty values visible in the inspector',
    argsText.includes('"a  b"') && argsText.includes('""'),
    argsText,
  )
  await shot(page, '12-vm-stress.png')

  // ------------------------------------------------------- node inspector tabs
  await page.setViewport({ width: 1680, height: 1000 })
  await page.goto(`${base}/graphs/demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card[data-node-id="condition"]')
  await page.click('.node-card[data-node-id="condition"] .node-head')
  await page.waitForSelector('.inspector [role="tab"]')
  await page.waitForFunction(() => document.querySelectorAll('.inspector [role="tab"]').length >= 5)
  const tabsNow = await tabLabels(page)
  check(
    'a selected node offers Overview, Interface, Source, Definition and Run tabs',
    JSON.stringify(tabsNow) === JSON.stringify(['Overview', 'Interface', 'Source', 'Definition', 'Run']),
    JSON.stringify(tabsNow),
  )
  check(
    'the tabs are a tablist with a labelled tabpanel',
    await page.evaluate(() => {
      const panel = document.querySelector('.inspector .tab-body[role="tabpanel"]')
      const active = document.querySelector('.inspector [role="tab"][aria-selected="true"]')
      return (
        Boolean(document.querySelector('.inspector .tabs[role="tablist"]')) &&
        Boolean(panel) && Boolean(active) &&
        panel.getAttribute('aria-labelledby') === active.id
      )
    }),
  )
  check(
    'Overview opens first, without widening the panel',
    (await page.$eval('.inspector [role="tab"][aria-selected="true"]', (el) => el.textContent)) === 'Overview' &&
      (await page.$eval('.inspector', (el) => !el.classList.contains('wide'))),
  )
  const overviewText = await page.$eval('.inspector .tab-body', (el) => el.innerText)
  check(
    'Overview shows the executable path with a Copy button, and the Permissions section',
    (await page.$('.inspector .tab-body .copy-line')) !== null &&
      (await page.$eval('.inspector .tab-body .copy-line code', (el) => el.textContent ?? '')).startsWith('/nix/store/') &&
      (await page.$eval('.inspector .tab-body .copy-line code', (el) => el.textContent ?? '')).endsWith('/bin/condition') &&
      (await page.$('.inspector .tab-body .copy-line button')) !== null &&
      overviewText.toLowerCase().includes('permissions') &&
      overviewText.toLowerCase().includes('isolation') &&
      (await page.$('.inspector .tab-body dd.warn')) !== null,
    overviewText.slice(0, 400),
  )
  // Keyboard: ArrowRight/ArrowLeft move between tabs, Home-less wraparound included.
  await page.focus('.inspector [role="tab"][aria-selected="true"]')
  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(
    () => document.querySelector('.inspector [role="tab"][aria-selected="true"]')?.textContent === 'Interface',
  )
  await page.waitForFunction(() => document.activeElement?.textContent === 'Interface', { timeout: 3000 }).catch(() => undefined)
  const afterRight = await page.evaluate(() => document.activeElement?.textContent)
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(
    () => document.querySelector('.inspector [role="tab"][aria-selected="true"]')?.textContent === 'Overview',
  )
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(
    () => document.querySelector('.inspector [role="tab"][aria-selected="true"]')?.textContent === 'Run',
  )
  check(
    'ArrowRight and ArrowLeft move between the tabs and wrap around',
    afterRight === 'Interface',
    `focus after ArrowRight: ${afterRight}`,
  )
  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(
    () => document.querySelector('.inspector [role="tab"][aria-selected="true"]')?.textContent === 'Overview',
  )

  // Interface: parsed fields, raw JSON only on request.
  await openTab(page, 'Interface')
  const ifaceText = await page.$eval('.inspector .tab-body', (el) => el.innerText)
  check(
    'Interface lists each port as a card with parsed fields (a "value" row and its range)',
    (await page.$$('.inspector .port-card')).length >= 2 &&
      (await page.$$('.inspector .port-card .schema-row')).length > 0 &&
      ifaceText.includes('value') &&
      ifaceText.includes('between -1,000,000 and 1,000,000'),
    ifaceText.slice(0, 500),
  )
  check(
    'raw JSON is hidden until the Raw JSON button is pressed',
    (await page.$('.inspector .port-card .json-block')) === null &&
      !ifaceText.includes('"properties"') &&
      !ifaceText.includes('"$schema"'),
  )
  await page.click('.inspector .port-card .schema-raw-toggle')
  await page.waitForSelector('.inspector .port-card .json-block')
  const rawText = await page.$eval('.inspector .port-card .json-block', (el) => el.textContent ?? '')
  check(
    'the Raw JSON button shows the schema JSON, and the button turns into Hide raw',
    rawText.includes('"type"') &&
      (await page.$eval('.inspector .port-card .schema-raw-toggle', (el) => el.textContent)) === 'Hide raw',
    rawText.slice(0, 200),
  )
  await page.click('.inspector .port-card .schema-raw-toggle')
  check(
    'Hide JSON hides the raw JSON again',
    (await page.$('.inspector .port-card .json-block')) === null,
  )

  // Source: the script with line numbers, in a widened panel.
  await openTab(page, 'Source')
  await page.waitForSelector('.inspector .code-block')
  const source = await page.$eval('.inspector .code-block', (el) => ({
    text: el.querySelector('.code-text')?.parentElement?.parentElement?.textContent ?? '',
    lines: el.querySelectorAll('.code-line').length,
    gutters: [...el.querySelectorAll('.code-gutter')].map((g) => ({
      width: g.getBoundingClientRect().width,
      content: getComputedStyle(g, '::before').content,
    })),
    title: el.querySelector('.code-title')?.textContent ?? '',
    buttons: [...el.querySelectorAll('.code-header button')].map((b) => b.textContent),
  }))
  check(
    'Source shows the executable script, with a shebang line, a line gutter and Copy and Wrap buttons',
    source.lines > 5 &&
      source.text.includes('#!/nix/store/') &&
      source.gutters.length === source.lines &&
      source.gutters.every((g) => g.width > 0 && g.content !== 'none' && g.content !== 'normal') &&
      source.buttons.includes('Copy') &&
      source.buttons.includes('Wrap') &&
      source.title === 'condition · 7 lines',
    JSON.stringify({ ...source, text: source.text.slice(0, 80), gutters: source.gutters.slice(0, 2) }),
  )
  check(
    'opening Source widens the panel (.inspector.wide) and the header toggle says Narrow',
    (await page.$eval('.inspector', (el) => el.classList.contains('wide'))) &&
      (await page.$eval('.inspector .panel-head [aria-label="Narrow the panel"]', (el) => el.textContent)) === 'Narrow',
  )
  const overflow = await page.$eval('.inspector .code-block', (block) => {
    const scroll = block.querySelector('.code-scroll')
    const panel = block.closest('.inspector')
    const body = block.closest('.panel-body')
    return {
      blockRight: Math.round(block.getBoundingClientRect().right),
      panelRight: Math.round(panel.getBoundingClientRect().right),
      scrollOverflows: scroll.scrollWidth > scroll.clientWidth,
      scrollOverflowX: getComputedStyle(scroll).overflowX,
      bodyOverflows: body ? body.scrollWidth > body.clientWidth + 1 : false,
      panelOverflows: panel.scrollWidth > panel.clientWidth + 1,
    }
  })
  check(
    'the code block stays inside the panel: its own scroll container scrolls, the panel does not',
    overflow.blockRight <= overflow.panelRight &&
      !overflow.bodyOverflows &&
      !overflow.panelOverflows &&
      (overflow.scrollOverflowX === 'auto' || overflow.scrollOverflowX === 'scroll'),
    JSON.stringify(overflow),
  )
  await page.click('.inspector .code-header button[aria-pressed]')
  check(
    'the Wrap button wraps long lines',
    (await page.$('.inspector .code-pre.code-wrap')) !== null,
  )
  await page.click('.inspector .code-header button[aria-pressed]')
  await shot(page, '13-node-source.png')

  // Source on condition, then generator, then condition again: each item
  // starts narrow on Overview, also the one that had widened the panel.
  const backAndForth = []
  for (const id of ['generator', 'condition']) {
    await page.$eval(`.react-flow__node[data-id="${id}"]`, (el) => el.focus())
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      (nodeId) =>
        document.getElementById('rhysis-state')?.getAttribute('data-selected')?.includes(`"${nodeId}"`) &&
        document.querySelector('.inspector [role="tab"][aria-selected="true"]'),
      {},
      id,
    )
    backAndForth.push(
      await page.$eval('.inspector', (el) => ({
        tab: el.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
        wide: el.classList.contains('wide'),
        toggle: el.querySelector('.panel-head [aria-label$="the panel"]')?.textContent,
      })),
    )
  }
  check(
    'going from a widened Source to another node and back starts narrow on Overview each time',
    backAndForth.every((s) => s.tab === 'Overview' && !s.wide && s.toggle === 'Widen'),
    JSON.stringify(backAndForth),
  )

  // Definition: the Nix file and its imported builder.
  await openTab(page, 'Definition')
  await page.waitForSelector('.inspector .code-block')
  const definitionText = await page.$eval('.inspector .tab-body', (el) => el.textContent ?? '')
  check(
    'Definition shows the node Nix file (name = "condition") in a code block',
    definitionText.includes('name = "condition"') &&
      (await page.$eval('.inspector .code-block .code-title', (el) => el.textContent)) .startsWith('default.nix · '),
  )
  const builder = await page.$eval('.inspector details.recipe', (el) => ({
    open: el.open,
    summary: el.querySelector('summary')?.textContent ?? '',
    hasCode: Boolean(el.querySelector('.code-block')),
  }))
  check(
    'Definition has the imported builder as a collapsed disclosure',
    builder.summary.includes('Imported builder: nodes/package.nix') && builder.open === false && builder.hasCode,
    JSON.stringify(builder),
  )
  check(
    'Definition has a Derivation section',
    (await page.$$eval('.inspector .tab-body h4', (els) => els.map((el) => el.textContent))).includes('Derivation'),
  )
  await shot(page, '14-node-definition.png')

  // Run tab: the log section exists, also for a node without log lines.
  await openTab(page, 'Run')
  const runTabText = await page.$eval('.inspector .tab-body', (el) => el.innerText)
  check('the Run tab of a node that has not run says so', runTabText.includes('has not run'), runTabText)
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  await page.goto(`${base}/?bundle=examples/parallel-run.bundle.json`, { waitUntil: 'networkidle0' })
  await page.waitForFunction(() => {
    const el = document.getElementById('rhysis-state')
    return el && Number(el.getAttribute('data-cursor')) === Number(el.getAttribute('data-total')) && Number(el.getAttribute('data-total')) > 0
  }, { timeout: 30000, polling: 120 })
  await openNode(page, 'gather', 'Run')
  const finishedRun = (await page.$eval('.inspector .tab-body', (el) => el.innerText)).toLowerCase()
  check(
    'the Run tab of a finished node shows status, "Log (stderr)" and values',
    finishedRun.includes('status') &&
      finishedRun.includes('log (stderr)') &&
      finishedRun.includes('values') &&
      (await page.$$('.inspector .tab-body .io-row')).length > 0,
    finishedRun.slice(0, 400),
  )
  // The tabs depend on the package fetch; wait for it before reading them.
  await page.waitForFunction(
    () => [...document.querySelectorAll('.inspector [role="tab"]')].some((el) => el.textContent === 'Source'),
    { timeout: 5000 },
  ).catch(() => undefined)
  const bundleTabs = await tabLabels(page)
  check(
    'a standalone bundle page also offers the Source and Definition tabs through /catalog/<name>',
    bundleTabs.includes('Source') && bundleTabs.includes('Definition'),
    JSON.stringify(bundleTabs),
  )

  // vm-demo nodes have no package info on the mock server.
  await page.goto(`${base}/graphs/vm-demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card[data-node-id="agent"]')
  await openNode(page, 'agent')
  await new Promise((resolve) => setTimeout(resolve, 300))
  const vmTabs = await tabLabels(page)
  const vmOverview = await page.$eval('.inspector .tab-body', (el) => el.innerText)
  check(
    'a node whose package the server does not know has no Source or Definition tab, and Overview says why',
    JSON.stringify(vmTabs) === JSON.stringify(['Overview', 'Interface', 'Run']) &&
      vmOverview.includes('Command, source and definition need the rhysis server') &&
      !(await page.$eval('.inspector', (el) => el.classList.contains('wide'))),
    `${JSON.stringify(vmTabs)} ${vmOverview.slice(0, 200)}`,
  )

  // A server build whose hash differs from the graph's, or has no hash, is
  // not shown: the package answer is rewritten on its way to the page.
  const mismatch = {}
  const rewrites = [
    ['other', (body) => ({ ...body, hash: 'f'.repeat(64) })],
    ['empty', (body) => ({ ...body, hash: '' })],
    ['missing', ({ hash: _hash, ...body }) => body],
    ['another name', (body) => ({ ...body, name: 'not-this-package' })],
  ]
  for (const [label, rewriteBody] of rewrites) {
    await page.setRequestInterception(true)
    const rewrite = async (request) => {
      if (!/^\/catalog\/[^/]+$/.test(new URL(request.url()).pathname)) return request.continue()
      const original = await (await fetch(request.url())).json()
      return request.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(rewriteBody(original)),
      })
    }
    page.on('request', rewrite)
    try {
      await page.goto(`${base}/graphs/demo/view`, { waitUntil: 'networkidle0' })
      await page.waitForSelector('.node-card[data-node-id="condition"]')
      await openNode(page, 'condition')
      // Wait for the rewritten answer to be read: Overview stops saying "Loading".
      await page.waitForFunction(
        () => !document.querySelector('.inspector .tab-body')?.textContent?.includes('Loading the package'),
      )
      mismatch[label] = {
        tabs: await tabLabels(page),
        text: await page.$eval('.inspector .tab-body', (el) => el.innerText),
      }
    } finally {
      page.off('request', rewrite)
      await page.setRequestInterception(false)
    }
  }
  check(
    'a server build with another, an empty or no hash, or another name, shows no Source or Definition, and Overview says why',
    Object.values(mismatch).every(
      ({ tabs, text }) =>
        JSON.stringify(tabs) === JSON.stringify(['Overview', 'Interface', 'Run']) &&
        text.includes('different build'),
    ),
    JSON.stringify(mismatch).slice(0, 600),
  )

  // Wide panel at 820 px stays inside the viewport.
  await page.setViewport({ width: 820, height: 900 })
  await page.goto(`${base}/graphs/demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card[data-node-id="condition"]')
  await openNode(page, 'condition', 'Source')
  await new Promise((resolve) => setTimeout(resolve, 300))
  const narrow = await page.evaluate(() => {
    const panel = document.querySelector('.inspector').getBoundingClientRect()
    const block = document.querySelector('.inspector .code-block').getBoundingClientRect()
    return {
      wide: document.querySelector('.inspector').classList.contains('wide'),
      left: Math.round(panel.left),
      right: Math.round(panel.right),
      blockRight: Math.round(block.right),
      viewport: window.innerWidth,
      pageScroll: document.documentElement.scrollWidth > window.innerWidth,
    }
  })
  check(
    'at 820 px the wide panel and its code block stay within the viewport',
    narrow.wide && narrow.left >= 0 && narrow.right <= narrow.viewport && narrow.blockRight <= narrow.right && !narrow.pageScroll,
    JSON.stringify(narrow),
  )
  await page.setViewport({ width: 1680, height: 1000 })

  // ---------------------------------------------------------------- value viewer
  {
    const schemaPath = (name) => `schemas/${name}.schema.json`
    const numberRecord = {
      type: 'object',
      required: ['value', 'metadata', 'history'],
      additionalProperties: false,
      properties: {
        value: { type: 'integer', minimum: -1000000, maximum: 1000000, description: 'the number' },
        metadata: { $ref: '#/$defs/metadata' },
        history: { type: 'array', minItems: 1, items: { type: 'object' } },
      },
      $defs: {
        metadata: {
          type: 'object',
          required: ['label', 'tags'],
          properties: { label: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
        },
      },
    }
    const port = (name) => ({ schema: schemaPath(name) })
    const art = ' _   _ \n| | | |\n|_| |_|\n'
    const valuesBundle = {
      version: 1,
      hash: 'values',
      graph: { version: 1, nodes: { gen: { package: 'gen' } }, edges: [] },
      nodes: {
        gen: {
          package: 'gen',
          hash: 'v1',
          interface: {
            protocol: 1,
            execution: 'one-shot',
            label: 'Gen',
            inputs: {},
            outputs: {
              good: port('record'),
              bad: port('record'),
              art: port('text'),
              inner: port('any'),
              broken: port('object'),
            },
          },
        },
      },
      schemas: {
        [schemaPath('record')]: numberRecord,
        [schemaPath('text')]: { type: 'string' },
        [schemaPath('any')]: {},
        [schemaPath('object')]: { type: 'object' },
      },
      events: [
        { type: 'run.started', run: 'v', timestamp: 1, protocol: 1, graph: 'values', inputs: {} },
        { type: 'node.started', run: 'v', timestamp: 2, node: 'gen' },
        { type: 'node.finished', run: 'v', timestamp: 3, node: 'gen', status: 'ok', exit_code: 0 },
        {
          type: 'run.finished',
          run: 'v',
          timestamp: 4,
          status: 'ok',
          outputs: [
            { port: 'gen.good', data: { value: 7, metadata: { label: 'seven', tags: ['a', 'b'] }, history: [{ op: 'seed' }] } },
            { port: 'gen.bad', data: { value: 2000000, metadata: { label: 'x' }, extra: true } },
            { port: 'gen.art', data: art },
            { port: 'gen.inner', data: '{"a": 1, "b": [1, 2]}' },
            { port: 'gen.broken', data: '{"a": 1,' },
          ],
        },
      ],
    }
    const valuesFile = join(shotsDir, 'values.bundle.json')
    writeFileSync(valuesFile, JSON.stringify(valuesBundle))
    await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
    const [valuesInput] = await page.$$('.drop-zone input[type=file]')
    await valuesInput.uploadFile(valuesFile)
    await page.waitForSelector('.node-card[data-node-id="gen"]')
    await page.waitForFunction(
      () => {
        const el = document.getElementById('rhysis-state')
        return el && Number(el.getAttribute('data-total')) > 0 && el.getAttribute('data-cursor') === el.getAttribute('data-total')
      },
      { timeout: 15000 },
    )
    await openPanel(page)
    await page.waitForSelector('.inspector .io-row .value-view')
    const rowOf = (key) =>
      page.evaluateHandle((k) => [...document.querySelectorAll('.inspector .io-row')].find((r) => r.querySelector('code')?.textContent === k), key)
    const goodRow = await rowOf('gen.good')
    const good = await goodRow.evaluate((el) => ({
      valid: el.querySelector('.vv-valid')?.textContent ?? '',
      keys: [...el.querySelectorAll('.vv-body > .vv-rows > *')].map((r) => r.querySelector('.vv-key')?.textContent),
      rawShown: Boolean(el.querySelector('.vv-raw')),
      desc: el.querySelector('.vv-desc')?.textContent ?? '',
      text: el.innerText,
    }))
    check(
      'an object payload is shown parsed as key rows, ordered by the schema, with the field description',
      good.keys.slice(0, 3).join() === 'value,metadata,history' && !good.rawShown && good.desc === 'the number' && !good.text.includes('"value"'),
      JSON.stringify(good),
    )
    check('a valid payload says it matches the schema', good.valid === '✓ matches the schema', good.valid)
    await goodRow.evaluate((el) => el.querySelector('.vv-raw-toggle').click())
    const goodRaw = await goodRow.evaluate((el) => el.querySelector('.vv-raw')?.textContent ?? '')
    check('the Raw toggle reveals the JSON of the object', goodRaw.includes('"value": 7') && goodRaw.includes('"tags"'), goodRaw)
    await goodRow.evaluate((el) => el.querySelector('.vv-raw-toggle').click())
    await goodRow.evaluate((el) => el.querySelector('.vv-schema > summary').click())
    const outline = await goodRow.evaluate((el) => el.querySelector('.vv-schema')?.innerText ?? '')
    check('the Schema disclosure opens the schema outline next to the value', outline.includes('history') && outline.includes('metadata'), outline)

    const badRow = await rowOf('gen.bad')
    await badRow.evaluate((el) => el.querySelector('.vv-bad > summary')?.click())
    const bad = await badRow.evaluate((el) => ({
      line: el.querySelector('.vv-valid')?.innerText ?? '',
      flags: [...el.querySelectorAll('.vv-flag')].map((f) => f.textContent),
      dots: el.querySelectorAll('.vv-dot').length,
    }))
    check(
      'an invalid value says it does not match, lists the problems and marks the fields',
      bad.line.includes('does not match the schema') &&
        bad.line.includes('value.value must be at most 1,000,000') &&
        bad.line.includes('value.history is required') &&
        bad.flags.includes('missing') &&
        bad.flags.includes('not in schema') &&
        bad.dots >= 1,
      JSON.stringify(bad),
    )

    const artRow = await rowOf('gen.art')
    const artInfo = await artRow.evaluate((el) => ({
      pre: el.querySelector('pre.vv-raw')?.textContent ?? null,
      valid: el.querySelector('.vv-valid')?.textContent ?? '',
    }))
    check(
      'a text output is a preformatted block without surrounding quotes, with the same verdict line as every value',
      artInfo.pre === art && artInfo.valid === '✓ matches the schema',
      JSON.stringify(artInfo),
    )

    const innerRow = await rowOf('gen.inner')
    const inner = await innerRow.evaluate((el) => ({
      caption: el.querySelector('.vv-caption')?.textContent ?? '',
      keys: [...el.querySelectorAll('.vv-body .vv-key')].map((k) => k.textContent),
    }))
    check(
      'a string containing valid JSON is parsed and labelled',
      inner.caption === 'JSON inside a string' && inner.keys.join() === 'a,b',
      JSON.stringify(inner),
    )

    const brokenRow = await rowOf('gen.broken')
    await brokenRow.evaluate((el) => el.querySelector('.vv-bad > summary')?.click())
    const broken = await brokenRow.evaluate((el) => ({
      pre: el.querySelector('pre.vv-raw')?.textContent ?? null,
      caption: el.querySelector('.vv-caption')?.textContent ?? '',
      line: el.querySelector('.vv-valid')?.innerText ?? '',
    }))
    check(
      'a string with broken JSON falls back to raw, says "not valid JSON" and why the schema fails',
      broken.pre === '{"a": 1,' && broken.caption === 'not valid JSON' && broken.line.includes('expected object, got text'),
      JSON.stringify(broken),
    )
    await shot(page, '30-value-viewer.png')
    await page.setViewport({ width: 400, height: 900 })
    const narrowValues = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth > window.innerWidth,
    }))
    check('the value viewer causes no page scroll at 400 px', !narrowValues.scroll, JSON.stringify(narrowValues))
    await page.setViewport({ width: 1680, height: 1000 })
  }

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  await server.close()
}

console.log(`\n${results.filter((line) => line.startsWith('PASS')).length} passed, ${failures} failed`)
if (failures > 0) process.exit(1)

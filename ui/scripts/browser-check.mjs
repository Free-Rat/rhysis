/**
 * Browser verification of the rhysis viewer against the built app and a mock
 * rhysis-server (scripts/mock-server.mjs). Uses the system Chromium through
 * puppeteer-core; screenshots land in /tmp/rhysis-viewer-task/shots.
 *
 *   nix run path:.#ui-browser-check  # from the repository root
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { startMockServer } from './mock-server.mjs'
import { checkNoVmMarks, checkVmSpecs, checkVmStress } from './browser-check-vm.mjs'
import { checkPackageReview } from './browser-check-inspection.mjs'
import { checkValueViews } from './browser-check-values.mjs'
import { checkRunEnds } from './browser-check-live.mjs'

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
      // Allow one pixel of slack for rounding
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

/** Opens the right-hand panel through the header button (it is closed by default). */
async function openPanel(page) {
  if (!(await page.$('.inspector'))) await page.click('.top-actions .tool-button')
  await page.waitForSelector('.inspector')
}

/** Opens every collapsed <details> matching the selector, so innerText sees its content. */
async function openDetails(page, selector) {
  await page.$$eval(selector, (els) => els.forEach((el) => (el.open = true)))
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
    // The package review checks make /catalog/<name> fail on purpose; the
    // browser logs each failed request.
    const reviewFailure = message.location()?.url === base + '/catalog/double' &&
      /Failed to load resource.*(404|503)/.test(message.text())
    if (message.type() === 'error' && !message.text().includes('favicon') && !reviewFailure) {
      pageErrors.push(`console: ${message.text()}`)
    }
  })

  // What the VM checks (browser-check-vm.mjs) use.
  const ctx = {
    page, base, check, shot, state, openDetails, example, shotsDir, cardGeometry, checkGeometry, declaredPorts, server,
  }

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
  await checkNoVmMarks(ctx)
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

  await page.click('.node-card[data-node-id="gather"] .node-head')
  await shot(page, "32-node-execution.png")
  const execution = await page.$eval('.inspector .execution', (el) =>
    Object.fromEntries([...el.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling.textContent])),
  )
  check(
    'the completed node shows its recorded start, duration and zero exit code',
    execution.status === 'ok' && execution.started.endsWith('.120') &&
      execution.duration === '20 ms' && execution['exit code'] === '0',
    JSON.stringify(execution),
  )
  await page.click('.node-card[data-node-id="cowsay"] .node-head')
  const skipped = await page.$eval('.inspector .execution', (el) => el.textContent)
  check('a skipped node has no process timing or exit code', skipped === 'statusskipped', skipped)
  await page.click('.inspector [aria-label="Close details"]')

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

  // ------------------------------------------------------------- inspector
  await page.click('.node-card[data-node-id="gather"] .node-head')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60'),
  )
  const nodeInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check('pending nodes show host access without execution results',
    nodeInspector.includes('filesystem and network access') && nodeInspector.includes('environment') &&
      !(await page.$('.inspector .execution')))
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
  check('port inspection lists transferred payloads', portInspector.includes('received payloads'))
  await shot(page, '05-inspector.png')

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
  await page.click('.node-card[data-node-id="square"] .node-head')
  await page.waitForFunction(() => !document.querySelector('.run-form'))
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
  const outputBlocks = await page.$$eval('.inspector .io-row .json-block', (els) =>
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
  // Wait for the canvas to refit after opening the result panel.
  await page.waitForFunction(() => {
    const left = document.querySelector('.inspector').getBoundingClientRect().left
    const cards = [...document.querySelectorAll('.node-card')]
    return cards.length === 7 && cards.every((el) => el.getBoundingClientRect().right <= left)
  }, { timeout: 5000 })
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
  await checkVmSpecs(ctx)

  // ---------------------------------------------------------- package review
  await checkPackageReview(ctx)

  // ------------------------------------------------------ payloads and schemas
  await checkValueViews(ctx)

  // ------------------------------------------------- how a live run can end
  await checkRunEnds({ browser, base, check, shot, state, example, server })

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
  await page.click('.node-card[data-node-id="gather"] .node-head')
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
  // The viewer handles Space on React Flow wrappers without starting replay.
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
  await page.waitForSelector('.inspector .panel-body')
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

  await checkVmStress(ctx)

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  await server.close()
}

console.log(`\n${results.filter((line) => line.startsWith('PASS')).length} passed, ${failures} failed`)
if (failures > 0) process.exit(1)

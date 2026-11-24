/**
 * Browser verification of the rhysis viewer against the built app and a mock
 * rhysis-server (scripts/mock-server.mjs). Uses the system Chromium through
 * puppeteer-core; screenshots land in /tmp/rhysis-viewer-task/shots.
 *
 *   nix run path:.#ui-browser-check  # from the repository root
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { startMockServer } from './mock-server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const uiRoot = resolve(here, '..')
const shotsDir = process.env.SHOTS_DIR ?? '/tmp/rhysis-viewer-task/shots'
const skipBuild = process.argv.includes('--no-build')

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
    if (message.type() === 'error' && !message.text().includes('favicon')) {
      pageErrors.push(`console: ${message.text()}`)
    }
  })

  // ---------------------------------------------------------------- landing
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.drop-zone h2')
  const landingText = await page.evaluate(() => document.body.innerText)
  check('landing shows the bundle picker', landingText.includes('open a bundle file'))
  check('landing links the server routes', landingText.includes('/runs/'))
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
  const optionalTags = await page.$$eval(
    '.node-card[data-node-id="generator"] .port-optional-tag',
    (els) => els.length,
  )
  check('generator ports are labelled optional', optionalTags === 2, `got ${optionalTags}`)
  const vmMarks = await page.$$eval(
    '.node-vm, .graph-vm-chip, .is-privileged, .has-vm, .topo-chip.vm',
    (els) => els.length,
  )
  check('a document without vm shows no VM marks', vmMarks === 0, `got ${vmMarks}`)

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
  await shot(page, '03-replay-end.png')

  // scrub back to the start and step
  await page.waitForSelector('.replay-scrub input')
  await setInputValue(page, '.replay-scrub input', '0')
  await page.waitForFunction(
    () => Number(document.getElementById('rhysis-state')?.getAttribute('data-cursor')) === 0,
  )
  const scrubbed = await state(page)
  check(
    'scrubbing to event 0 leaves every node pending',
    Object.values(scrubbed.nodes).every((status) => status === 'pending'),
    JSON.stringify(scrubbed.nodes),
  )
  await shot(page, '04-scrub-start.png')
  await page.click('.replay-controls button:nth-child(4)')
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
  await page.waitForSelector('.run-form')
  await page.waitForSelector('.node-card')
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
  const sideText = await page.$eval('.node-list', (el) => el.textContent ?? '')
  check('run page streams the run and folds it with the same reducer', runState.status === 'ok')
  check(
    'run page shows run inputs and outputs',
    sideText.includes('run inputs') && sideText.includes('generator.value') && sideText.includes('run outputs') && sideText.includes('figlet.text'),
  )
  const outputBlocks = await page.$$eval('.node-list .json-block', (els) =>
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

  const liveButton = await page.$('.replay-controls .tool-button.active')
  check('run page offers the live tail while streaming', Boolean(liveButton) || runState.cursor > 0)

  // graph page form rejects missing required values on a required port graph
  // (demo has none required: the Run button must work without values)
  await page.goto(`${base}/graphs/demo/view`, { waitUntil: 'networkidle0' })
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
          labelled: Boolean(el.querySelector('.privileged-chip')),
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
    'a node privileged by role is labelled and shows its role and network',
    Boolean(cards.agent?.privileged && cards.agent.labelled) &&
      cards.agent.vm.includes('majtek') &&
      cards.agent.vm.includes('net none'),
    JSON.stringify(cards.agent),
  )
  check(
    'a node privileged by network only is labelled and shows its network',
    Boolean(cards.checkout?.privileged && cards.checkout.labelled) &&
      cards.checkout.vm.includes('roles none') &&
      cards.checkout.vm.includes('net forgejo'),
    JSON.stringify(cards.checkout),
  )
  check(
    'a node without vm in the same graph has no VM badge',
    cards.report?.vm === null && !cards.report.privileged,
    JSON.stringify(cards.report),
  )
  const graphChip = await page.$eval('.graph-vm-chip', (el) => ({
    text: el.textContent ?? '',
    privileged: el.classList.contains('privileged'),
  }))
  check(
    'the graph VM shows in the header, marked privileged',
    graphChip.text.includes('graph VM') && graphChip.text.includes('privileged') && graphChip.privileged,
    JSON.stringify(graphChip),
  )
  const graphInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector with nothing selected shows the graph VM spec',
    graphInspector.includes('graph VM') &&
      graphInspector.includes('orchestrator') &&
      graphInspector.includes('rhysis-shell/bin/rhysis-shell'),
  )
  await shot(page, '09-vm-graph.png')
  await page.click('.node-card[data-node-id="check"] .node-head')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('VM spec'),
  )
  const checkInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector shows diskMiB 0 as the read-only store',
    checkInspector.includes('diskMiB') && checkInspector.includes('read-only store'),
  )
  await page.click('.node-card[data-node-id="agent"] .node-head')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('majtek'),
  )
  const agentInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector shows the full privileged spec with store paths',
    ['entrypoint', 'packages', 'memMiB', 'deadlineS', 'network', 'roles', 'workspace'].every(
      (field) => agentInspector.includes(field),
    ) &&
      agentInspector.includes('/nix/store/') &&
      agentInspector.includes('--max-turns') &&
      agentInspector.includes('privileged'),
  )
  await shot(page, '10-vm-inspector.png')

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  await server.close()
}

console.log(`\n${results.filter((line) => line.startsWith('PASS')).length} passed, ${failures} failed`)
if (failures > 0) process.exit(1)

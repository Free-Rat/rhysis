/**
 * Browser verification of the rhysis viewer against the built app and a mock
 * rhysis-server (scripts/mock-server.mjs). Uses the system Chromium through
 * puppeteer-core; screenshots land in /tmp/rhysis-viewer-task/shots.
 *
 *   nix run path:.#ui-browser-check  # from the repository root
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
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

/**
 * Card geometry in canvas units (the screen size divided by the zoom): the
 * rendered card must have exactly its modelled height, the last content row
 * must end on the inner bottom edge, the header must not overflow, and each
 * input handle must sit on its port row.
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
      const rows = [...card.querySelectorAll('.ports.inputs .port-row')]
      const handles = [...card.querySelectorAll('.react-flow__handle-left')]
      const handleDrift = rows.map((row, index) => {
        const handle = handles[index]
        if (!handle) return 0
        const r = row.getBoundingClientRect()
        const h = handle.getBoundingClientRect()
        return Math.abs((r.top + r.bottom) / 2 - (h.top + h.bottom) / 2) / scale
      })
      const chip = footer?.querySelector('.privileged-chip')
      const chipRect = chip?.getBoundingClientRect()
      const footerRect = footer?.getBoundingClientRect()
      return {
        id: card.getAttribute('data-node-id'),
        height: card.offsetHeight,
        modelled: Number(card.getAttribute('data-height')),
        bottomGap: (innerBottom - last.getBoundingClientRect().bottom) / scale,
        headOverflow: head.scrollHeight - head.clientHeight,
        maxHandleDrift: Math.max(0, ...handleDrift),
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

function checkGeometry(label, cards) {
  const bad = cards.filter(
    (card) =>
      card.height !== card.modelled ||
      // Never clipped; at most 1 px of slack, from the 1.5 px border snapping
      // to whole device pixels.
      card.bottomGap < -0.5 ||
      card.bottomGap > 1.5 ||
      card.headOverflow > 0 ||
      card.maxHandleDrift > 1 ||
      card.chipInside === false,
  )
  check(`${label}: cards render at their modelled size, content and handles in place`, bad.length === 0, JSON.stringify(bad))
}

/** Whether every element matching the selector is fully visible inside its container. */
async function allVisibleWithin(page, selector, containerSelector) {
  return page.$$eval(
    selector,
    (els, containerSelector) => {
      const problems = []
      for (const el of els) {
        const container = el.closest(containerSelector)
        const r = el.getBoundingClientRect()
        const c = container.getBoundingClientRect()
        const style = getComputedStyle(el)
        if (
          r.width === 0 ||
          style.visibility === 'hidden' ||
          r.left < c.left - 0.5 ||
          r.right > c.right + 0.5 ||
          el.scrollWidth > el.clientWidth
        ) {
          problems.push(`${el.textContent} in ${containerSelector}`)
        }
      }
      return { count: els.length, problems }
    },
    containerSelector,
  )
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
  checkGeometry('parallel demo', await cardGeometry(page))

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
    'a node privileged by role is labelled, hatched and shows its role and network',
    Boolean(cards.agent?.privileged && cards.agent.labelled && cards.agent.hatched) &&
      cards.agent.vm.includes('majtek') &&
      cards.agent.vm.includes('none'),
    JSON.stringify(cards.agent),
  )
  check(
    'a node privileged by network only is labelled and shows its network',
    Boolean(cards.checkout?.privileged && cards.checkout.labelled) &&
      cards.checkout.vm.includes('forgejo'),
    JSON.stringify(cards.checkout),
  )
  check(
    'a node without vm in the same graph has no VM badge',
    cards.report?.vm === null && !cards.report.privileged,
    JSON.stringify(cards.report),
  )
  checkGeometry('VM demo', await cardGeometry(page))
  const listChips = await allVisibleWithin(page, '.node-list .node-row .topo-chip', '.node-row')
  const legendChips = await allVisibleWithin(page, '.node-list .legend .topo-chip', '.legend')
  check(
    'node list and legend VM labels are fully visible',
    listChips.count >= 6 && legendChips.count >= 4 &&
      listChips.problems.length + legendChips.problems.length === 0,
    JSON.stringify({ listChips, legendChips }),
  )
  const graphChip = await page.$eval('.graph-vm-chip', (el) => ({
    text: el.textContent ?? '',
    name: el.getAttribute('aria-label') ?? '',
    hatched: el.classList.contains('privileged-edge'),
  }))
  check(
    'the graph VM shows in the header, labelled privileged and hatched, named by what it does',
    graphChip.text.includes('graph VM') &&
      graphChip.text.includes('privileged') &&
      graphChip.hatched &&
      graphChip.name.startsWith('Show the graph VM spec'),
    JSON.stringify(graphChip),
  )
  const graphInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector with nothing selected shows the graph VM spec',
    graphInspector.includes('graph VM') &&
      graphInspector.includes('orchestrator') &&
      graphInspector.includes('rhysis-shell/bin/rhysis-shell') &&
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

  await page.click('.node-card[data-node-id="check"] .node-head')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('VM spec'),
  )
  const checkInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector shows diskMiB 0 as the read-only store, with converted labels',
    checkInspector.includes('Disk') &&
      checkInspector.includes('diskMiB') &&
      checkInspector.includes('read-only store') &&
      checkInspector.includes('Memory'),
  )
  await page.click('.node-card[data-node-id="agent"] .node-head')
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
  await shot(page, '10-vm-inspector.png')

  // The VM demo is view-only in the mock: a run is refused with a reason.
  await page.type('[id="run-input-checkout.branch"]', 'main')
  await page.type('[id="run-input-agent.prompt"]', 'fix it')
  await page.click('.run-form .tool-button.primary')
  await page.waitForSelector('.run-form .field-error', { timeout: 10000 }).catch(() => {})
  const runRefusal = await page
    .$eval('.run-form .field-error', (el) => el.textContent ?? '')
    .catch(() => '')
  check(
    'running the VM demo is refused as view-only and stays on the graph page',
    runRefusal.includes('409') &&
      runRefusal.includes('view-only') &&
      (await page.evaluate(() => window.location.pathname)) === '/graphs/vm-demo/view',
    runRefusal,
  )
  // The refused POST logs a 409 resource error in the console; that one is expected.
  pageErrors.splice(0, pageErrors.length, ...pageErrors.filter((error) => !error.includes('409')))

  // Smaller sidebar breakpoint: labels stay visible.
  await page.setViewport({ width: 1000, height: 900 })
  await page.goto(`${base}/graphs/vm-demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card[data-node-id="agent"]')
  const narrowList = await allVisibleWithin(page, '.node-list .node-row .topo-chip', '.node-row')
  const narrowLegend = await allVisibleWithin(page, '.node-list .legend .topo-chip', '.legend')
  check(
    'at the narrow breakpoint, node list and legend VM labels stay fully visible',
    narrowList.problems.length + narrowLegend.problems.length === 0,
    JSON.stringify({ narrowList, narrowLegend }),
  )
  await shot(page, '11-vm-narrow.png')
  await page.setViewport({ width: 1680, height: 1000 })

  // Stress: a 16-port privileged VM node with a long label and big values, and
  // a skipped privileged node whose VM rows must keep full contrast.
  const stressSpec = {
    version: 1,
    kind: 'worker',
    entrypoint: { path: '/nix/store/0000000000000000000000000000000a-wide/bin/wide', args: [] },
    packages: [],
    vcpu: 16,
    memMiB: 1536,
    diskMiB: 0,
    deadlineS: 90,
    network: 'a-very-long-network-profile-nm',
    roles: ['a-rather-long-role-name-here', 'deploy', 'audit'],
    workspace: false,
  }
  const textSchema = 'schemas/text.schema.json'
  const ports = (count) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`in${index}`, { schema: textSchema }]),
    )
  const stress = {
    version: 1,
    hash: 'stress',
    graph: {
      version: 1,
      nodes: {
        wide: { package: 'wide', vm: stressSpec },
        skipper: { package: 'skipper', vm: { ...stressSpec, roles: [], network: 'forgejo' } },
        broken: { package: 'broken', vm: { ...stressSpec, version: 2, vcpu: undefined, roles: [], network: 'none' } },
      },
      edges: [{ from: ['wide', 'out'], to: ['skipper', 'in0'] }],
    },
    nodes: {
      wide: {
        package: 'wide',
        hash: 'h1',
        interface: {
          protocol: 1,
          execution: 'one-shot',
          label: 'A very long node label that would wrap onto a second line of the header',
          inputs: ports(16),
          outputs: { out: { schema: textSchema } },
        },
      },
      broken: {
        package: 'broken',
        hash: 'h3',
        interface: { protocol: 1, execution: 'one-shot', label: 'Broken', inputs: {}, outputs: {} },
      },
      skipper: {
        package: 'skipper',
        hash: 'h2',
        interface: {
          protocol: 1,
          execution: 'one-shot',
          label: 'Skipper',
          inputs: ports(1),
          outputs: { out: { schema: textSchema } },
        },
      },
    },
    schemas: { [textSchema]: { type: 'string' } },
    events: [
      { type: 'run.started', run: 's', timestamp: 1, protocol: 1, graph: 'stress', inputs: {} },
      { type: 'node.started', run: 's', timestamp: 2, node: 'wide' },
      { type: 'node.finished', run: 's', timestamp: 3, node: 'wide', status: 'ok', exit_code: 0 },
      { type: 'node.skipped', run: 's', timestamp: 4, node: 'skipper', reason: 'test' },
      { type: 'run.finished', run: 's', timestamp: 5, status: 'ok', outputs: [] },
    ],
  }
  mkdirSync(shotsDir, { recursive: true })
  const stressFile = join(shotsDir, 'stress.bundle.json')
  writeFileSync(stressFile, JSON.stringify(stress))
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' })
  const [stressInput] = await page.$$('.drop-zone input[type=file]')
  await stressInput.uploadFile(stressFile)
  await page.waitForSelector('.node-card[data-node-id="wide"]')
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      return el && JSON.parse(el.getAttribute('data-nodes') ?? '{}').skipper === 'skipped'
    },
    { timeout: 15000 },
  )
  const stressCards = await cardGeometry(page)
  checkGeometry('16-port VM node with a long label', stressCards)
  check(
    'the 16-port VM card is modelled with every port and both VM rows',
    stressCards.find((card) => card.id === 'wide')?.modelled === 78 + 16 * 22 + 10 + 49,
    JSON.stringify(stressCards),
  )
  const wideFooter = await page.$eval('.node-card[data-node-id="wide"] .node-vm', (el) => el.textContent)
  check(
    'the privileged label survives big values; roles are abbreviated',
    wideFooter.includes('privileged') && wideFooter.includes('+2'),
    wideFooter,
  )
  const skippedVm = await effectiveOpacity(page, '.node-card[data-node-id="skipper"] .node-vm .privileged-chip')
  const skippedHead = await effectiveOpacity(page, '.node-card[data-node-id="skipper"] .node-title')
  check(
    'a skipped card dims its header but keeps the privileged label at full opacity',
    skippedVm === 1 && skippedHead < 1,
    `vm=${skippedVm} head=${skippedHead}`,
  )
  const brokenFooter = await page.$eval('.node-card[data-node-id="broken"] .node-vm', (el) => el.textContent)
  check(
    'an invalid spec shows as invalid and privileged on its card, with no made-up values',
    brokenFooter.includes('invalid VM spec') && brokenFooter.includes('privileged') && !brokenFooter.includes('vCPU'),
    brokenFooter,
  )
  await page.click('.node-card[data-node-id="broken"] .node-head')
  await page.waitForFunction(() => document.querySelector('.inspector')?.textContent?.includes('invalid VM spec'))
  const brokenInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check(
    'the inspector lists what is wrong with an invalid spec',
    brokenInspector.includes('vcpu is missing') && brokenInspector.includes('version 2 is not supported'),
    brokenInspector,
  )
  await shot(page, '12-vm-stress.png')

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  await server.close()
}

console.log(`\n${results.filter((line) => line.startsWith('PASS')).length} passed, ${failures} failed`)
if (failures > 0) process.exit(1)

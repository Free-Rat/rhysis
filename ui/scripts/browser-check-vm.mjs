/**
 * The VM spec checks of scripts/browser-check.mjs, which calls them in its
 * own order with the page and its helpers in `ctx`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Whether every element matching the selector is fully visible: inside its
 * container on both axes, not clipped, and inside the viewport once scrolled
 * into view. Fails when the selector matches fewer than `atLeast` elements.
 */
async function checkVisible({ page, check }, label, selector, containerSelector, atLeast) {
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

/** On a page showing a document without vm. */
export async function checkNoVmMarks({ page, check }) {
  const vmMarks = await page.$$eval(
    '.node-vm, .graph-vm-chip, .is-privileged, .has-vm, .vm-badge, .privileged-chip, .privileged-edge, .invalid-vm-chip, .node-row-vm',
    (els) => els.length,
  )
  check('a document without vm shows no VM marks', vmMarks === 0, `got ${vmMarks}`)
}

/** The VM demo: cards, graph VM chip, inspector, narrow breakpoint. */
export async function checkVmSpecs(ctx) {
  const { page, base, check, shot, openDetails, example, shotsDir, cardGeometry, checkGeometry, declaredPorts } =
    ctx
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
  await checkVisible(ctx, 'legend VM labels are fully visible', '.legend-pop .topo-chip', '.legend-pop', 4)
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

  await page.click('.node-card[data-node-id="check"] .node-head')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('VM spec'),
  )
  check(
    'the inspector shows a node VM as a one-line summary, with the fields collapsed',
    (await page.$eval('.inspector .vm-summary', (el) => el.textContent ?? '')).includes('2 vCPU') &&
      (await page.$eval('.inspector details.vm-more', (el) => el.open)) === false,
  )
  const checkInspector = await page.$eval('.inspector', (el) => el.textContent ?? '')
  check('the inspector distinguishes requested isolation from current host access',
    checkInspector.includes('Requested VM spec') && checkInspector.includes('does not enforce VM settings'))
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
  await page.click('.node-card[data-node-id="checkout"] .node-head')
  await page.waitForFunction(() =>
    document.querySelector('.inspector')?.textContent?.includes('forgejo'),
  )
  check(
    'the inspector shows the network grant of a node privileged by network only',
    (await page.$eval('.inspector .vm-summary', (el) => el.textContent ?? '')).includes('network forgejo'),
  )
  await page.click('.node-card[data-node-id="agent"] .node-head')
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
  await checkVisible(ctx, 'at the narrow breakpoint, legend VM labels stay fully visible', '.legend-pop .topo-chip', '.legend-pop', 4)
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
}

/**
 * Stress: a 16-port privileged VM node with a long label and a long id, a
 * skipped privileged node, an invalid spec, and a VM-free node with a long
 * title and package name.
 */
export async function checkVmStress(ctx) {
  const { page, base, check, shot, openDetails, state, shotsDir, cardGeometry, checkGeometry, declaredPorts } = ctx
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
  await page.setViewport({ width: 390, height: 844 })
  await page.click('.graph-vm-chip')
  await page.waitForSelector('.inspector')
  const sheet = await page.evaluate(() => {
    const panel = document.querySelector('.inspector').getBoundingClientRect()
    const replay = document.querySelector('.replay-bar').getBoundingClientRect()
    const header = document.querySelector('.top-bar')
    return panel.left >= 0 && panel.right <= innerWidth && panel.bottom <= replay.top &&
      panel.top > innerHeight / 3 && header.scrollWidth <= innerWidth
  })
  check('on a phone the details sheet clears replay and the header fits', sheet)
  await shot(page, '13-bottom-sheet.png')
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
  await page.click('.node-card[data-node-id="broken"] .node-head')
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
    ctx,
    'at the narrow breakpoint, a long invalid value wraps inside the inspector',
    '.inspector .invalid-vm-problems li',
    '.inspector',
    3,
  )
  await page.setViewport({ width: 1680, height: 1000 })
  await page.click(`.node-card[data-node-id="${wide}"] .node-head`)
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
}

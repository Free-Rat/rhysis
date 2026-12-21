/**
 * The package review checks of scripts/browser-check.mjs (GET /catalog/{name}
 * against the mock server, whose answers `server.setPackage` rewrites per
 * check). Called with the page and helpers in `ctx`.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Selects a node and waits until the inspector shows it. */
async function openNode(page, id) {
  await page.click(`.node-card[data-node-id="${id}"] .node-head`)
  await page.waitForFunction(
    (id) =>
      (document.getElementById('rhysis-state')?.getAttribute('data-selected') ?? '').includes(`"${id}"`) &&
      document.querySelector('.inspector .package-review'),
    {},
    id,
  )
}

/** Asks for the review and waits for its answer (details or an alert). */
async function loadReview(page) {
  await page.click('.package-review .review-load')
  await page.waitForSelector('.package-review .review-body, .package-review [role="alert"]', { timeout: 10000 })
}

const reviewText = (page) => page.$eval('.package-review', (el) => el.textContent ?? '')

async function openParts(page) {
  await page.$$eval('.package-review details', (els) => els.forEach((el) => (el.open = true)))
}

/** Loads the review of `id` with its answer changed by `override`, then restores the default. */
async function reviewWith({ page, server }, id, override) {
  server.setPackage(id, override)
  try {
    // Another node first, so this one's review starts afresh.
    await openNode(page, id === 'square' ? 'double' : 'square')
    await openNode(page, id)
    await loadReview(page)
    await openParts(page)
    return {
      text: await reviewText(page),
      alert: await page.$eval('.package-review', (el) => el.querySelector('[role="alert"]')?.textContent ?? ''),
      body: Boolean(await page.$('.package-review .review-body')),
    }
  } finally {
    server.setPackage(id, null)
  }
}

export async function checkPackageReview(ctx) {
  const { page, base, check, shot, server, state } = ctx

  await page.goto(`${base}/graphs/demo/view`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card')
  // Copying goes to a stub, so the check reads exactly what was copied.
  await page.evaluate(() => {
    window.__copied = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => void window.__copied.push(text) },
    })
  })

  // ------------------------------------------------------------ on demand
  await openNode(page, 'gather')
  const before = {
    calls: server.calls.filter((call) => call.startsWith('GET /catalog/')).length,
    button: await page.$eval('.package-review .review-load', (el) => el.textContent),
    ports: await page.$$eval('.inspector .port-list .port-chip', (els) => els.length),
  }
  check(
    'the node inspector keeps its ports and offers the package review without fetching it',
    before.calls === 0 && before.button === 'Inspect package' && before.ports >= 3,
    JSON.stringify(before),
  )

  await loadReview(page)
  await openParts(page)
  const text = await reviewText(page)
  check(
    'the review shows identity, executable source, interpreter, definition, builder, dependencies, derivation and signatures',
    text.includes('(same as this graph)') &&
      text.includes('/bin/gather') &&
      text.includes('interpreter') &&
      text.includes('import json, sys') &&
      text.includes('nodes/gather/default.nix') &&
      text.includes('imported builder') &&
      text.includes('nodes/package.nix') &&
      text.includes('python3-3.13') &&
      text.includes('x86_64-linux') &&
      text.includes('builder arguments') &&
      text.includes('signature keys: cache.example.org-1') &&
      !(await page.$('.package-review .review-warnings')),
    text.slice(0, 600),
  )
  check(
    'the review says it reads the current catalog and the live checkout',
    text.includes('current catalog') && text.includes('may have used an') && text.includes('current checkout'),
  )
  const source = await page.$eval('.package-review .code-view pre', (el) => ({
    text: el.textContent ?? '',
    elements: el.children.length,
    focusable: el.tabIndex === 0,
  }))
  check(
    'source is plain escaped text: markup stays text and a bidi control shows as an escape',
    source.text.includes('<b>not markup</b>') &&
      source.elements === 0 &&
      source.text.includes('\\u202E') &&
      !source.text.includes('\u202E') &&
      source.focusable,
    JSON.stringify(source).slice(0, 300),
  )
  await page.click('.package-review .code-view .copy-button')
  await page.waitForFunction(() => document.querySelector('.package-review .code-view .copy-button')?.textContent === 'Copied')
  const copied = await page.evaluate(() => window.__copied)
  check(
    'Copy gives the original source, bidi control included',
    copied.length === 1 && copied[0].includes('\u202Eevil') && copied[0].startsWith('#!/nix/store/'),
    JSON.stringify(copied).slice(0, 200),
  )
  await shot(page, '20-package-review.png')

  // ------------------------------------------------------ stale responses
  await openNode(page, 'double')
  server.setPackage('gather', { delayMs: 900 })
  await openNode(page, 'gather')
  await page.waitForSelector('.package-review .review-load')
  await page.click('.package-review .review-load')
  await openNode(page, 'square')
  await loadReview(page)
  await sleep(1200)
  const stale = {
    identity: await page.$eval('.package-review .review-identity', (el) => el.textContent ?? ''),
    selected: await page.$eval('#rhysis-state', (el) => el.getAttribute('data-selected')),
  }
  check(
    'a slow answer for the previous node never replaces the current node’s review',
    stale.identity.includes('/bin/square') && !stale.identity.includes('gather') && stale.selected.includes('square'),
    JSON.stringify(stale),
  )
  server.setPackage('gather', null)
  await openNode(page, 'gather')
  check(
    'returning to a node starts its review afresh',
    Boolean(await page.$('.package-review .review-load')) && !(await page.$('.package-review .review-body')),
  )

  // ---------------------------------------------------- guards and gaps
  const renamed = await reviewWith(ctx, 'double', { rewrite: (body) => ({ ...body, name: 'gather' }) })
  check(
    'an answer for another package name is refused',
    !renamed.body && renamed.alert.includes('answered for package "gather", not "double"'),
    JSON.stringify(renamed).slice(0, 300),
  )
  const otherBuild = await reviewWith(ctx, 'double', { rewrite: (body) => ({ ...body, hash: 'f'.repeat(64) }) })
  check(
    'a catalog build other than the graph’s is shown under a warning',
    otherBuild.body && otherBuild.text.includes('not the one this graph uses') && otherBuild.text.includes('(hash match unconfirmed)'),
    otherBuild.text.slice(0, 300),
  )
  const moved = await reviewWith(ctx, 'double', {
    rewrite: (body) => ({
      ...body,
      store_path: '/nix/store/00000000000000000000000000000000-other',
      definition: { ...body.definition, path: 'nodes/gather/default.nix' },
    }),
  })
  check(
    'a definition from another path and a store path not holding the executable are not shown',
    moved.text.includes('so it is not shown') &&
      moved.text.includes('does not contain the executable') &&
      !moved.text.includes('Dependencies') &&
      !moved.text.includes('import ../package.nix'),
    moved.text.slice(0, 500),
  )
  const partial = await reviewWith(ctx, 'double', {
    rewrite: (body) => ({
      ...body,
      interpreter: null,
      source: { kind: 'binary', bytes: 2048 },
      definition: null,
      derivation: null,
      path_info: null,
      references: [],
      references_note: 'nix-store timed out',
    }),
  })
  check(
    'partial answers show what is there and say what is missing',
    partial.body &&
      partial.text.includes('Non-UTF-8 executable (2.0 KiB)') &&
      partial.text.includes('No checkout definition available for nodes/double/default.nix') &&
      partial.text.includes('found no derivation') &&
      partial.text.includes('could not read the store path') &&
      partial.text.includes('nix-store timed out'),
    partial.text.slice(0, 600),
  )
  const missing = await reviewWith(ctx, 'double', { status: 404 })
  check(
    'a package the catalog no longer has is reported, with a retry',
    !missing.body && missing.alert.includes('no package "double" now') && (await page.$eval('.package-review .review-load', (el) => el.textContent)) === 'Try again',
    JSON.stringify(missing),
  )
  await loadReview(page)
  check('Try again loads the review once the server has it', Boolean(await page.$('.package-review .review-body')))
  const failing = await reviewWith(ctx, 'double', { status: 503 })
  check('a server failure is reported', failing.alert.includes('could not describe the package'), failing.alert)

  // ----------------------------------------------- keyboard and replay
  await page.goto(`${base}/?bundle=examples/parallel-run.bundle.json`, { waitUntil: 'networkidle0' })
  await page.waitForFunction(
    () => {
      const el = document.getElementById('rhysis-state')
      return el && Number(el.getAttribute('data-total')) > 0 && Number(el.getAttribute('data-cursor')) === Number(el.getAttribute('data-total'))
    },
    { timeout: 30000, polling: 120 },
  )
  await page.evaluate(() => document.activeElement?.blur())
  await page.keyboard.press('Home')
  await openNode(page, 'gather')
  await page.focus('.package-review .review-load')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.package-review .review-body, .package-review [role="alert"]', { timeout: 10000 })
  await openParts(page)
  await page.focus('.package-review .code-view pre')
  for (const key of ['End', 'ArrowRight', 'Space']) await page.keyboard.press(key)
  await sleep(400)
  const keys = {
    cursor: (await state(page)).cursor,
    focusInPre: await page.evaluate(() => document.activeElement?.matches('.package-review .code-view pre') === true),
    review: Boolean(await page.$('.package-review .review-body')),
  }
  check(
    'the review opens from the keyboard, and keys in its code do not move the replay',
    keys.review && keys.focusInPre && keys.cursor === 0,
    JSON.stringify(keys),
  )
}

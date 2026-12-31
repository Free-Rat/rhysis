/**
 * How a live run can end, for scripts/browser-check.mjs: its log may lack
 * `run.finished` (killed engine), and its stream may drop or be refused.
 */
export async function checkRunEnds({ browser, base, check, shot, state, example, server }) {
  const recorded = example('parallel-run.bundle.json').events
  const cut = recorded.findIndex((event) => event.type === 'node.started' && event.node === 'gather') + 1
  const retryMs = 350
  const crashed = { status: 'failed', error: 'engine killed', events: recorded.slice(0, cut), retryMs }
  const page = await browser.newPage()
  await page.setViewport({ width: 1680, height: 1000 })

  const open = async (id, run) => {
    server.addRun(id, { retryMs, ...run })
    await page.goto(`${base}/runs/${id}/view`)
    await page.waitForSelector('#rhysis-state')
  }
  const banner = () => page.$eval('.viewer > .banner', (el) => el.textContent).catch(() => null)
  // Watch for several retry periods after the viewer settles.
  const settled = async (id, condition) => {
    await page.waitForFunction(condition, { timeout: 20000 }).catch(() => {})
    const streams = () => server.calls.filter((call) => call === `GET /runs/${id}/events`).length
    const before = streams()
    await new Promise((resolve) => setTimeout(resolve, 4 * retryMs))
    const { status, total, nodes } = await state(page)
    return { status, total, nodes, looping: streams() !== before, banner: await banner() }
  }
  const failed = () => document.querySelector('#rhysis-state[data-run-status="failed"]') !== null
  const ok = () => document.querySelector('#rhysis-state[data-run-status="ok"]') !== null
  const crashShown = (text) => text?.startsWith('engine killed · Event history may be incomplete')

  // The engine has finished, but the server has yet to commit the outputs.
  await open('deep', { status: 'running' })
  const reads = () => server.calls.filter((call) => call === 'GET /runs/deep').length
  await page.waitForFunction(() => document.querySelector('#rhysis-state')?.dataset.runStatus === 'running')
  for (let i = 0; i < 100 && reads() < 3; i++) await new Promise(resolve => setTimeout(resolve, 25))
  const pending = await state(page)
  check('engine success waits for the server record', reads() >= 3 && pending.status === 'running')
  server.addRun('deep', { status: 'failed', outputs: [], error: 'cannot record outputs' })
  const deep = await settled('deep', failed)
  check(
    'a recording failure preserves successful nodes and reports the server error',
    deep.status === 'failed' && deep.nodes.gather === 'ok' && deep.total === recorded.length &&
      deep.banner === 'cannot record outputs' && !deep.looping,
    JSON.stringify(deep),
  )

  await open('crashed', crashed)
  const late = await settled('crashed', failed)
  check(
    'a crashed run opened later shows its error and stops asking for events',
    late.status === 'failed' && !late.looping && crashShown(late.banner) &&
      late.nodes.gather === 'unknown' && late.nodes.generator === 'ok' && late.nodes.figlet === 'unknown',
    JSON.stringify(late),
  )
  await shot(page, '40-crashed-run.png')

  await open('cut', { ...crashed, status: 'running', connections: [{ dropAt: 5 }] })
  await page.waitForSelector('.viewer > .banner', { timeout: 10000 }).catch(() => {})
  const during = { status: (await state(page)).status, banner: await banner() }
  server.addRun('cut', crashed)
  const cutRun = await settled('cut', failed)
  check(
    'a stream that stops before the run has ended reconnects, then shows the crash',
    during.status === 'running' && /reconnecting/.test(during.banner ?? '') && cutRun.status === 'failed' &&
      !cutRun.looping && cutRun.total === cut && crashShown(cutRun.banner),
    JSON.stringify({ during, cutRun }),
  )

  // The repeated offset drops the connection before its first new event.
  const drops = (...offsets) => offsets.map((dropAt) => ({ dropAt }))
  await open('dropped', { connections: drops(cut, cut, cut + 2, cut + 2) })
  const dropped = await settled('dropped', ok)
  check(
    'a run that finishes while the connection keeps dropping loses no events',
    dropped.status === 'ok' && dropped.total === recorded.length && !dropped.looping && dropped.banner === null,
    JSON.stringify(dropped),
  )

  await open('partial', {
    outputs: [{ port: 'result', data: 'confirmed-output' }],
    connections: drops(cut, cut, cut, cut),
  })
  const partial = await settled('partial', ok)
  check(
    'repeated empty reconnects show the confirmed outcome and flag missing results',
    partial.status === 'ok' && partial.total === cut && !partial.looping &&
      partial.nodes.gather === 'unknown' && partial.nodes.generator === 'ok' &&
      partial.banner?.includes('incomplete'),
    JSON.stringify(partial),
  )
  await page.click('.top-actions .tool-button')
  await page.waitForSelector('.inspector')
  check('partial history keeps the recorded output', await page.$eval('.inspector', (el) =>
    el.textContent.includes('confirmed-output')))
  server.addRun('partial', { status: 'ok' })
  await Promise.all([page.waitForNavigation(), page.click('.viewer > .banner .link-button')])
  await page.waitForFunction(ok)
  check('reload recovers the missing events', (await state(page)).total === recorded.length && !(await banner()))

  await open('away', { connections: [...drops(cut, cut), { awayMs: 1000 }] })
  const back = await settled('away', ok)
  check(
    'a run that finishes while the server is unreachable loses no events',
    back.status === 'ok' && back.total === recorded.length && !back.looping && back.banner === null,
    JSON.stringify(back),
  )

  await open('refused', { status: 'running', connections: [{ dropAt: 5 }, { status: 401 }] })
  const refused = await settled('refused', () => /refused/.test(document.querySelector('.viewer > .banner')?.textContent ?? ''))
  check(
    'a refused stream (expired login) says so and does not loop',
    !refused.looping && /refused/.test(refused.banner ?? ''),
    JSON.stringify(refused),
  )
  await page.close()
}

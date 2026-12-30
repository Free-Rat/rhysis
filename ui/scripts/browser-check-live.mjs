/**
 * How a live run can end, for scripts/browser-check.mjs: its log may lack
 * `run.finished` (killed engine), and its stream may drop or be refused.
 */
export async function checkRunEnds({ browser, base, check, shot, state, example, server }) {
  const recorded = example('parallel-run.bundle.json').events
  const cut = recorded.findIndex((event) => event.type === 'node.started' && event.node === 'gather') + 1
  const crashed = { status: 'failed', error: 'engine killed', events: recorded.slice(0, cut) }
  const page = await browser.newPage()
  await page.setViewport({ width: 1680, height: 1000 })

  const open = async (id, run) => {
    server.addRun(id, run)
    await page.goto(`${base}/runs/${id}/view`)
    await page.waitForSelector('#rhysis-state')
  }
  const banner = () => page.$eval('.viewer > .banner', (el) => el.textContent).catch(() => null)
  // Chromium reconnects after 3 s: allow a last connection, then expect none.
  const settled = async (id, condition) => {
    await page.waitForFunction(condition, { timeout: 20000 }).catch(() => {})
    const streams = () => server.calls.filter((call) => call === `GET /runs/${id}/events`).length
    await new Promise((resolve) => setTimeout(resolve, 5000))
    const before = streams()
    await new Promise((resolve) => setTimeout(resolve, 5000))
    const { status, total, nodes } = await state(page)
    return { status, total, nodes, looping: streams() !== before, banner: await banner() }
  }
  const failed = () => document.querySelector('#rhysis-state[data-run-status="failed"]') !== null

  await open('crashed', crashed)
  const late = await settled('crashed', failed)
  check(
    'a crashed run opened later shows its error and stops asking for events',
    late.status === 'failed' && !late.looping && late.banner === 'engine killed' &&
      late.nodes.gather === 'failed' && late.nodes.generator === 'ok' && late.nodes.figlet === 'pending',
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
      !cutRun.looping && cutRun.total === cut && cutRun.banner === 'engine killed',
    JSON.stringify({ during, cutRun }),
  )

  await open('dropped', { connections: [{ dropAt: 5 }, { dropAt: 12 }] })
  const dropped = await settled('dropped', () => document.querySelector('#rhysis-state[data-run-status="ok"]') !== null)
  check(
    'a run that finishes while the connection keeps dropping loses no events',
    dropped.status === 'ok' && dropped.total === recorded.length && !dropped.looping && dropped.banner === null,
    JSON.stringify(dropped),
  )

  await open('away', { connections: [{ dropAt: 5 }, { awayMs: 1000 }] })
  const back = await settled('away', () => document.querySelector('#rhysis-state[data-run-status="ok"]') !== null)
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

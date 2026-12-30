/**
 * A stand-in for rhysis-server: serves the built UI from a directory plus the
 * documented /catalog, /graphs, /runs and SSE endpoints, backed by the demo
 * bundles. Used by scripts/browser-check.mjs; also runnable for manual poking:
 *
 *   nix run path:.#ui-mock          # then open http://127.0.0.1:8787/
 *
 * The VM spec demo (ADR 0010) is view-only: /graphs/vm-demo/view (or its
 * hash) redirects to the standalone bundle viewer, /?bundle=examples/vm.bundle.json,
 * which has no run form, and a run request for it gets 409, since the mock
 * only replays the parallel demo's recorded run. Every other graph id serves
 * the parallel demo.
 */
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const examplesDir = join(here, '..', 'public', 'examples')

/** Why the VM spec demo cannot run here. */
const VM_DEMO_VIEW_ONLY =
  "it is a demo of VM specs, and the mock API only replays the parallel demo's recorded run."
const VM_DEMO_BUNDLE_VIEW = '/?bundle=examples/vm.bundle.json'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

async function loadExamples() {
  const withRun = JSON.parse(
    await readFile(join(examplesDir, 'parallel-run.bundle.json'), 'utf8'),
  )
  const graphOnly = JSON.parse(await readFile(join(examplesDir, 'parallel.bundle.json'), 'utf8'))
  const vmDemo = JSON.parse(await readFile(join(examplesDir, 'vm.bundle.json'), 'utf8'))
  return { withRun, graphOnly, vmDemo }
}

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

/** A stand-in store path, one per label. */
const fakeStore = (label) => `/nix/store/${label.replace(/[^a-z0-9]/g, '').padEnd(32, '0').slice(0, 32)}-${label}`

/**
 * What GET /catalog/{name} answers for a package of the demo (the shape of
 * engine/crates/server/src/inspection.rs). The source carries markup and a
 * bidirectional control, which the viewer must show as text and as an escape.
 */
function packageReview(name, hash) {
  const root = fakeStore(name)
  const python = fakeStore('python3-3.13')
  const text = [
    `#!${python}/bin/python3`,
    `# ${name}: <b>not markup</b> \u202Eevil\u202C`,
    'import json, sys',
    'for line in sys.stdin:',
    '    print(json.dumps(json.loads(line)))',
    '',
  ].join('\n')
  return {
    name,
    hash,
    executable: `${root}/bin/${name}`,
    interface_file: `${root}/share/rhysis/interface.json`,
    store_path: root,
    interpreter: `${python}/bin/python3`,
    source: { kind: 'text', bytes: Buffer.byteLength(text), lines: text.split('\n').length - 1, text },
    references: [python],
    references_note: null,
    definition: {
      kind: 'nix',
      origin: 'checkout',
      note: "Read from the server's current checkout. The build may have used a different revision.",
      path: `nodes/${name}/default.nix`,
      text: `{ pkgs }:\nimport ../package.nix { inherit pkgs; name = "${name}"; }\n`,
      related: [{ path: 'nodes/package.nix', text: '{ pkgs, name }:\npkgs.writeShellApplication { inherit name; }\n' }],
    },
    derivation: {
      drv: `${fakeStore(name)}.drv`,
      system: 'x86_64-linux',
      builder: `${fakeStore('bash-5.3')}/bin/bash`,
      args: ['-e', fakeStore('default-builder.sh')],
      inputs: [`${python}.drv`],
      sources: [fakeStore(`${name}-src`)],
      env: ['builder', 'name', 'out', 'system'],
    },
    path_info: { nar_size: 4096, signatures: ['cache.example.org-1:c2lnbmF0dXJl'], ca: null, ultimate: false },
  }
}

export async function startMockServer({ root, port = 0, eventDelayMs = 40 } = {}) {
  const { withRun, graphOnly, vmDemo } = await loadExamples()
  const runs = new Map()
  const calls = []
  let nextRun = 1
  /**
   * Per-package overrides of /catalog/{name}, set by browser checks:
   * `{ status?, delayMs?, rewrite?: (body) => body }`.
   */
  const packageOverrides = new Map()

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = decodeURIComponent(url.pathname)
    calls.push(`${req.method} ${path}`)

    if (path === '/favicon.ico') {
      res.writeHead(204)
      return res.end()
    }

    if (path === '/catalog') {
      const catalog = {}
      for (const node of Object.values(graphOnly.nodes)) {
        catalog[node.package] = { hash: node.hash, interface: node.interface }
      }
      return json(res, 200, catalog)
    }

    const packageMatch = path.match(/^\/catalog\/([^/]+)$/)
    if (packageMatch && req.method === 'GET') {
      const name = packageMatch[1]
      const override = packageOverrides.get(name) ?? {}
      if (override.delayMs) await new Promise((resolve) => setTimeout(resolve, override.delayMs))
      const node = Object.values(graphOnly.nodes).find((entry) => entry.package === name)
      if (override.status && override.status !== 200) {
        return json(res, override.status, { errors: [{ error: 'mock', message: `mock status ${override.status}` }] })
      }
      if (!node) return json(res, 404, { errors: [{ error: 'not-found', message: 'unknown package' }] })
      const body = packageReview(name, node.hash)
      return json(res, 200, override.rewrite ? override.rewrite(body) : body)
    }

    if (path === '/graphs' && req.method === 'POST') {
      await readBody(req)
      return json(res, 200, { id: graphOnly.hash, link: `/graphs/${graphOnly.hash}/view` })
    }

    const graphMatch = path.match(/^\/graphs\/([^/]+)$/)
    if (graphMatch && req.method === 'GET') {
      // /graphs/vm-demo (or its hash) is the demo whose nodes declare VM specs.
      const id = graphMatch[1]
      return json(res, 200, id === 'vm-demo' || id === vmDemo.hash ? vmDemo : graphOnly)
    }

    const vmDemoView = path.match(/^\/graphs\/([^/]+)\/view\/*$/)
    if (vmDemoView && (vmDemoView[1] === 'vm-demo' || vmDemoView[1] === vmDemo.hash)) {
      res.writeHead(302, { Location: VM_DEMO_BUNDLE_VIEW })
      return res.end()
    }

    const runsMatch = path.match(/^\/graphs\/([^/]+)\/runs$/)
    if (runsMatch && req.method === 'POST') {
      if (runsMatch[1] === 'vm-demo' || runsMatch[1] === vmDemo.hash) {
        await readBody(req)
        return json(res, 409, {
          error:
            `the VM spec demo is view-only: ${VM_DEMO_VIEW_ONLY}`,
        })
      }
      const raw = await readBody(req)
      let inputs = {}
      try {
        inputs = JSON.parse(raw).inputs ?? {}
      } catch {
        /* empty body: no inputs */
      }
      const id = `run-${nextRun++}`
      runs.set(id, {
        id,
        graph: runsMatch[1],
        inputs,
        status: 'ok',
        outputs: withRun.events[withRun.events.length - 1].outputs,
        link: `/runs/${id}/view`,
      })
      return json(res, 200, { id, link: `/runs/${id}/view` })
    }

    const runMatch = path.match(/^\/runs\/([^/]+)$/)
    if (runMatch && req.method === 'GET') {
      const run = runs.get(runMatch[1])
      if (!run) return json(res, 404, { error: 'unknown run' })
      return json(res, 200, run)
    }

    const eventsMatch = path.match(/^\/runs\/([^/]+)\/events$/)
    if (eventsMatch && req.method === 'GET') {
      const run = runs.get(eventsMatch[1])
      if (!run) return json(res, 404, { error: 'unknown run' })
      // Browser checks script a run's connections: `{ status }` refuses one,
      // `{ dropAt }` cuts it before that event, `{ awayMs }` answers none for
      // that long, as Chromium repeats a failed request at once. Later ones run
      // to the end.
      if (Date.now() < run.awayUntil) return req.socket.destroy()
      const { status, dropAt, awayMs } = run.connections?.shift() ?? {}
      if (awayMs) {
        run.awayUntil = Date.now() + awayMs
        return req.socket.destroy()
      }
      if (status) return json(res, status, { error: `mock status ${status}` })
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      if (run.retryMs) res.write(`retry: ${run.retryMs}\n\n`)
      const events = run.events ?? withRun.events
      let stopped = false
      req.on('close', () => {
        stopped = true
      })
      // Replay the recorded log with its line offset as SSE id, like the real
      // server does for both live and finished runs.
      const first = Number(req.headers['last-event-id'] ?? -1) + 1
      for (let index = first; index < events.length; index++) {
        if (stopped) return
        if (index === dropAt) return res.end()
        res.write(`id: ${index}\ndata: ${JSON.stringify(events[index])}\n\n`)
        await new Promise((resolve) => setTimeout(resolve, eventDelayMs))
      }
      res.end()
      return
    }

    // Static assets (the built UI), with SPA fallback for the viewer routes.
    let filePath = normalize(join(root, path))
    if (!filePath.startsWith(root + sep) && filePath !== root) {
      return json(res, 403, { error: 'forbidden' })
    }
    try {
      const info = await stat(filePath)
      if (info.isDirectory()) filePath = join(filePath, 'index.html')
    } catch {
      if (extname(path) === '' || /\/(view)$/.test(path)) {
        filePath = join(root, 'index.html')
      } else {
        return json(res, 404, { error: 'not found' })
      }
    }
    try {
      const info = await stat(filePath)
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream',
        'Content-Length': info.size,
      })
      createReadStream(filePath).pipe(res)
    } catch {
      json(res, 404, { error: 'not found' })
    }
  })

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  const address = server.address()
  return {
    port: address.port,
    calls,
    /** Adds a run of the parallel demo; `run` overrides its record, `events` and `connections`. */
    addRun: (id, run) =>
      runs.set(id, { id, graph: graphOnly.hash, inputs: {}, status: 'ok', link: `/runs/${id}/view`, ...run }),
    /** Changes what /catalog/{name} answers; `null` restores the default. */
    setPackage: (name, override) => {
      if (override) packageOverrides.set(name, override)
      else packageOverrides.delete(name)
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = join(here, '..', 'dist')
  const { port } = await startMockServer({ root, port: Number(process.env.PORT ?? 8787) })
  console.log(`mock rhysis-server on http://127.0.0.1:${port}/ (serving ${root})`)
  console.log(`VM spec demo: http://127.0.0.1:${port}/graphs/vm-demo/view`)
}

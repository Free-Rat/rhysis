import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { startMockServer } from './mock-server.mjs'
const uiRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const [out, realBase, realRun] = process.argv.slice(2)
await mkdir(out, { recursive: true })
const server = await startMockServer({ root: join(uiRoot, 'dist'), eventDelayMs: 20 })
const base = `http://127.0.0.1:${server.port}`
const browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars'] })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shot = (page, name) => page.screenshot({ path: join(out, name) })
const tab = async (page, label) => { await page.$$eval('[role=tab]', (t, l) => t.find((x) => x.textContent.trim() === l)?.click(), label); await sleep(600) }
const settle = (page) => page.waitForFunction(() => { const el = document.getElementById('rhysis-state'); return el && el.dataset.cursor === el.dataset.total }, { timeout: 30000 })
try {
  const page = await browser.newPage()
  page.on('pageerror', (e) => console.log('PAGEERROR', String(e)))
  await page.setViewport({ width: 1440, height: 900 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
  await page.goto(`${base}/?bundle=examples/parallel-run.bundle.json`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card'); await settle(page); await sleep(900)
  await shot(page, 'm01-run.png')
  await page.$$eval('.top-actions .tool-button', (b) => b[0].click()); await sleep(800); await shot(page, 'm02-result.png')
  await page.click('.node-card[data-node-id="condition"] .node-title'); await sleep(1000)
  for (const [i, t] of ['Overview', 'Interface', 'Source', 'Definition', 'Run'].entries()) { await tab(page, t); await shot(page, `m0${3 + i}-condition-${t.toLowerCase()}.png`) }
  await page.click('.node-card[data-node-id="generator"] .node-title'); await sleep(900)
  await tab(page, 'Run'); await shot(page, 'm08-generator-run.png')
  await page.setViewport({ width: 820, height: 800 }); await sleep(600)
  await page.goto(`${base}/?bundle=examples/parallel-run.bundle.json`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('.node-card'); await settle(page); await sleep(600)
  await page.click('.node-card[data-node-id="condition"] .node-title'); await sleep(900); await tab(page, 'Interface'); await shot(page, 'm09-narrow-interface.png')
  await tab(page, 'Source'); await shot(page, 'm10-narrow-source.png')
  await page.goto(`${base}/graphs/vm-demo/view`, { waitUntil: 'networkidle0' }); await page.waitForSelector('.node-card'); await sleep(600)
  await page.setViewport({ width: 1440, height: 900 }); await sleep(400)
  await page.click('.node-card[data-node-id="agent"] .node-title'); await sleep(900); await shot(page, 'm11-vm-agent-overview.png')
  if (realBase && realRun) {
    await page.goto(`${realBase}/runs/${realRun}/view`, { waitUntil: 'networkidle0' }); await page.waitForSelector('.node-card'); await sleep(1500)
    await page.$$eval('.top-actions .tool-button', (b) => b[0].click()); await sleep(800); await shot(page, 'r01-result.png')
    await page.click('.node-card[data-node-id="ask"] .node-title'); await sleep(1000)
    for (const [i, t] of ['Overview', 'Interface', 'Source', 'Definition', 'Run'].entries()) { await tab(page, t); await shot(page, `r0${2 + i}-harness-${t.toLowerCase()}.png`) }
  }
} finally { await browser.close(); server.close?.() }
process.exit(0)

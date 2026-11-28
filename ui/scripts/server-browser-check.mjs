/** Real-server browser smoke test.
 * nix run path:.#ui-server-browser-check (from the repository root)
 */
import puppeteer from 'puppeteer-core'
import {spawn,execFileSync} from 'node:child_process'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

const [serverPath,enginePath,catalogPath,graphPath]=process.argv.slice(2).map(p=>resolve(p))
assert(graphPath,'expected SERVER ENGINE CATALOG GRAPH')
const uiRoot=fileURLToPath(new URL('..',import.meta.url))
const state=await mkdtemp(join(tmpdir(),'rhysis-browser-'))
const server=spawn(serverPath,['--engine',enginePath,'--catalog',catalogPath,'--ui',join(uiRoot,'dist'),'--state-dir',state,'--listen','127.0.0.1:0'],{stdio:['ignore','ignore','pipe'],env:{...process.env,RHYSIS_ROOT:join(uiRoot,'..')}})
let browser
let log=''
try {
  const base=await new Promise((resolve,reject)=>{
    server.stderr.on('data',chunk=>{log+=chunk; const match=log.match(/http:\/\/127\.0\.0\.1:\d+/);if(match) resolve(match[0])})
    server.on('exit',code=>reject(new Error(`server exited ${code}: ${log}`)))
    setTimeout(()=>reject(new Error('server failed to start')),10000).unref()
  })
  const graph=JSON.parse(await readFile(graphPath,'utf8'))
  const pushed=await fetch(base+'/graphs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(graph)})
  assert.equal(pushed.status,200)
  const {id,link}=await pushed.json()
  browser=await puppeteer.launch({executablePath:process.env.CHROMIUM_PATH||execFileSync('which',['chromium'],{encoding:'utf8'}).trim(),headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
  const page=await browser.newPage()
  await page.setViewport({width:1680,height:1000})
  const errors=[]
  page.on('pageerror',e=>errors.push(String(e)))
  await page.goto(base+link)
  await page.waitForSelector('.node-card')
  assert.equal(await page.$$eval('.node-card',els=>els.length),7)
  const positions=await page.$eval('#rhysis-state',el=>JSON.parse(el.dataset.positions))
  assert(positions.generator.x<positions.square.x && positions.square.x<positions.gather.x)
  await page.click('.top-actions .tool-button') // Details: the panel with the run form
  await page.waitForSelector('.run-form')
  await page.type('[id="run-input-generator.value"]','2')
  await page.click('.run-form .tool-button.primary')
  await page.waitForFunction(()=>location.pathname.startsWith('/runs/'))
  await page.waitForFunction(()=>document.querySelector('#rhysis-state')?.dataset.runStatus==='ok')
  const nodes=await page.$eval('#rhysis-state',el=>JSON.parse(el.dataset.nodes))
  assert.equal(nodes.figlet,'skipped');assert.equal(nodes.cowsay,'ok');assert.equal(nodes.gather,'ok')
  if(!(await page.$('.inspector'))) await page.click('.top-actions .tool-button') // Result
  await page.waitForFunction(()=>/< 8 >/.test(document.querySelector('.inspector')?.textContent??''),{timeout:10000})
  const run=await page.evaluate(()=>location.pathname.split('/')[2])
  // run.json is finalised just after the last event; poll briefly for it.
  let summary
  for(let i=0;i<50;i++){summary=await (await fetch(`${base}/runs/${run}`)).json();if(summary.outputs)break;await new Promise(r=>setTimeout(r,100))}
  assert.equal(summary.graph,id);assert.equal(summary.outputs[0].port,'cowsay.text')
  await page.click('.node-card[data-node-id="gather"] .ports.inputs .port-row')
  assert.match(await page.$eval('.inspector',el=>el.textContent),/received payloads/)
  await page.screenshot({path:'/tmp/rhysis-real-server.png'})
  // Node inspection through GET /catalog/{name}: the real source and Nix definition.
  await page.click('.node-card[data-node-id="gather"] .node-head')
  const tabs=()=>page.$$eval('.inspector [role="tab"]',els=>els.map(el=>el.textContent))
  await page.waitForFunction(()=>[...document.querySelectorAll('.inspector [role="tab"]')].some(el=>el.textContent==='Definition'),{timeout:15000})
  assert.deepEqual(await tabs(),['Overview','Interface','Source','Definition','Run'])
  await page.evaluate(()=>[...document.querySelectorAll('.inspector [role="tab"]')].find(el=>el.textContent==='Source').click())
  await page.waitForSelector('.inspector .tab-body pre')
  assert.match(await page.$eval('.inspector .tab-body',el=>el.textContent),/gather/)
  await page.evaluate(()=>[...document.querySelectorAll('.inspector [role="tab"]')].find(el=>el.textContent==='Definition').click())
  await page.waitForFunction(()=>document.querySelector('.inspector .tab-body')?.textContent?.includes('default.nix ·'),{timeout:5000})
  // File-picker uses an actual CLI-produced bundle, with store schemas inlined.
  const bundlePath=join(state,'parallel.bundle.json')
  const bundle=execFileSync(enginePath,['bundle',graphPath,'--catalog',catalogPath,'--events',join(state,'runs',run,'events.jsonl')],{encoding:'utf8'})
  const {writeFile}=await import('node:fs/promises'); await writeFile(bundlePath,bundle)
  await page.goto(base+'/')
  await page.waitForSelector('.drop-zone input[type=file]')
  await (await page.$('.drop-zone input[type=file]')).uploadFile(bundlePath)
  await page.waitForFunction(()=>document.querySelector('#rhysis-state')?.dataset.runStatus==='ok',{timeout:30000})
  assert.equal(await page.$$eval('.node-card',els=>els.length),7)
  assert.deepEqual(errors,[])
  console.log('PASS: real-server graph form, run, SSE statuses/payloads, ELK layout, port inspector, node source and definition, CLI bundle replay; no browser errors')
} finally {
  if(browser) await browser.close()
  server.kill('SIGTERM')
  await new Promise(resolve=>server.once('exit',resolve))
  await rm(state,{recursive:true,force:true})
}

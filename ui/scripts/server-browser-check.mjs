/** Real-server browser smoke test.
 * nix run path:.#ui-server-browser-check (from the repository root)
 */
import puppeteer from 'puppeteer-core'
import {spawn,execFileSync} from 'node:child_process'
import {chmod,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

const [serverPath,enginePath,shellPath,catalogPath,graphPath]=process.argv.slice(2).map(p=>resolve(p))
assert(graphPath,'expected SERVER ENGINE SHELL CATALOG GRAPH')
const uiRoot=fileURLToPath(new URL('..',import.meta.url))
const state=await mkdtemp(join(tmpdir(),'rhysis-browser-'))
// While `hold` exists, double waits; when it goes, double kills its engine.
const hold=join(state,'hold'),double=join(state,'double'),catalog=JSON.parse(await readFile(catalogPath,'utf8'))
await writeFile(double,`#!/bin/sh
if [ -e '${hold}' ]; then
  while [ -e '${hold}' ]; do sleep 0.1; done
  kill -KILL "$PPID"
fi
exec '${catalog.double.executable}'
`)
await chmod(double,0o755)
catalog.double.executable=double
const testCatalog=join(state,'test-catalog.json')
await writeFile(testCatalog,JSON.stringify(catalog))
const server=spawn(serverPath,['--engine',enginePath,'--shell',shellPath,'--catalog',testCatalog,'--ui',join(uiRoot,'dist'),'--state-dir',state,'--listen','127.0.0.1:0'],{env:{...process.env,RHYSIS_ROOT:resolve(uiRoot,'..')},stdio:['ignore','ignore','pipe']})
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
  for(let i=0;i<50;i++){summary=await (await fetch(`${base}/runs/${run}`)).json();if(summary.status!=='running')break;await new Promise(r=>setTimeout(r,100))}
  assert.equal(summary.graph,id);assert.equal(summary.outputs[0].port,'cowsay.text')
  await page.click('.node-card[data-node-id="gather"] .ports.inputs .port-row')
  assert.match(await page.$eval('.inspector',el=>el.textContent),/received payloads/)
  await page.screenshot({path:'/tmp/rhysis-real-server.png'})
  // Inspect a real catalog executable and both files from this checkout.
  await page.click('.node-card[data-node-id="square"] .node-head')
  await page.click('.package-review .review-load')
  await page.waitForSelector('.review-body')
  assert.equal(await page.$('.review-warnings'),null)
  const openPart=async title=>{
    const summary=await page.waitForSelector('summary::-p-text('+title+')')
    await summary.click()
  }
  await openPart('Executable source')
  const source=await page.$eval('.review-part[open] pre',el=>el.textContent)
  assert.match(source,/^#!\/nix\/store\//)
  assert(source.endsWith(await readFile(join(uiRoot,'../nodes/square/main.py'),'utf8')))
  await openPart('Nix definition')
  assert.match(await page.$eval('.review-part .review-warning',el=>el.textContent),/checkout/)
  for(const path of ['nodes/square/default.nix','nodes/package.nix']){
    const text=await page.$eval('pre[aria-label="'+path+'"]',el=>el.textContent)
    assert.equal(text,await readFile(join(uiRoot,'..',path),'utf8'))
  }
  // File-picker uses an actual CLI-produced bundle, with store schemas inlined.
  const bundlePath=join(state,'parallel.bundle.json')
  const bundle=execFileSync(enginePath,['bundle',graphPath,'--catalog',catalogPath,'--events',join(state,'runs',run,'events.jsonl')],{encoding:'utf8'})
  await writeFile(bundlePath,bundle)
  await page.goto(base+'/')
  await page.waitForSelector('.drop-zone input[type=file]')
  await (await page.$('.drop-zone input[type=file]')).uploadFile(bundlePath)
  await page.waitForFunction(()=>document.querySelector('#rhysis-state')?.dataset.runStatus==='ok',{timeout:30000})
  assert.equal(await page.$$eval('.node-card',els=>els.length),7)
  // Square accepts 1001, but its square exceeds the output schema maximum.
  // First reject a nested input beyond the tree's first page.
  const single={version:1,nodes:{square:{package:'square'}},edges:[]}
  const response=await fetch(base+'/graphs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(single)})
  assert.equal(response.status,200)
  await page.goto(base+(await response.json()).link)
  await page.waitForSelector('.node-card')
  await page.click('.top-actions .tool-button')
  const editor=await page.waitForSelector('[id="run-input-square.value"]')
  const record={value:1001,metadata:{label:'test',tags:[...Array.from({length:500},(_,i)=>String(i)),false]},history:[{operation:'seed',inputs:[1001]}]}
  await editor.focus()
  await page.keyboard.sendCharacter(JSON.stringify(record))
  await page.click('.run-form .tool-button.primary')
  await page.waitForSelector('.form-field .vv-marked')
  assert.equal(await page.$eval('.vv-marked .vv-key',el=>el.textContent),'500')
  assert.equal(await page.$eval('.payload-error-pointer',el=>el.textContent),'/metadata/tags/500')
  assert((await page.$$('.vv-row')).length<70)
  record.metadata.tags.pop()
  await editor.focus()
  await page.keyboard.down('Control')
  await page.keyboard.press('a')
  await page.keyboard.up('Control')
  await page.keyboard.sendCharacter(JSON.stringify(record))
  await page.waitForSelector('.payload-errors',{hidden:true})
  await page.click('.run-form .tool-button.primary')
  await page.waitForSelector('#rhysis-state[data-run-status="failed"]')
  await page.click('.node-card .ports.outputs .port-row')
  await page.waitForSelector('.inspector .payload-error-pointer')
  assert.equal(await page.$eval('.payload-error-pointer',el=>el.textContent),'/value')
  assert.equal(await page.$('.transfer-list'),null)
  // A killed engine logs no run.finished: the viewer must still show the end,
  // live and when opened later, and must not ask for the events again.
  await writeFile(hold,'')
  const started=await fetch(`${base}/graphs/${id}/runs`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({inputs:{'generator.value':2}})})
  assert.equal(started.status,200)
  const crashed=await started.json()
  let streams=0
  page.on('request',request=>{if(request.url().endsWith('/events')) streams++})
  await page.goto(base+crashed.link)
  await page.waitForFunction(()=>JSON.parse(document.querySelector('#rhysis-state')?.dataset.nodes??'{}').double==='running')
  await rm(hold)
  for(const when of ['live','late']) {
    if(when==='late') await page.goto(base+crashed.link)
    await page.waitForSelector('#rhysis-state[data-run-status="failed"]',{timeout:20000})
    // Settling takes up to three reconnects of 3 s; after it, expect none.
    await new Promise(r=>setTimeout(r,5000))
    const before=streams
    await new Promise(r=>setTimeout(r,5000))
    const shown=await page.evaluate(()=>({chip:document.querySelector('.top-title .status-chip').textContent,banner:document.querySelector('.viewer > .banner')?.textContent,double:JSON.parse(document.querySelector('#rhysis-state').dataset.nodes).double}))
    assert.equal(shown.chip,'Failed',when);assert.equal(shown.double,'unknown',when)
    assert.match(shown.banner??'',/^run exited with/,when);assert.match(shown.banner??'',/Event history may be incomplete/,when);assert.equal(streams,before,when)
    await page.screenshot({path:`/tmp/rhysis-crashed-${when}.png`})
  }
  assert.deepEqual(errors,[])
  console.log('PASS: real-server graph form, run, SSE statuses/payloads, ELK layout, port inspector, package source and definition, CLI bundle replay, killed engine; no browser errors')
} finally {
  if(browser) await browser.close()
  server.kill('SIGTERM')
  await new Promise(resolve=>server.once('exit',resolve))
  await rm(state,{recursive:true,force:true})
}

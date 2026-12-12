// Run from repo root after electron-vite build and go build -o relayd-next.exe ./cmd/relayd.
// Real relay, renderer, desktop bridge, login middleware and WS credential check.
// Isolate config, unrelated business APIs and Electron-only dependencies.
const { chromium } = require('playwright')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const assert = require('node:assert/strict')
const express = require('express'), { WebSocketServer } = require('ws')
const wait = ms => new Promise(r => setTimeout(r, ms))
async function until(fn) {
  for (let i=0; i<200; i++) {if(await fn()) return; await wait(150)}
  throw Error('condition timed out')
}
async function checkMobileCards(browser, url) {
  const p = await browser.newPage({ locale: 'zh-CN' })
  try {
    await p.context().addCookies([{ name: 'dev_user', value: 'fixture', url }])
    const sample = { id: 'sample', hostname: 'desktopLAB01', productName: 'Halo Desktop · Dev', online: true, selected: true }
    await p.route('**/api/relay/devices', route => route.fulfill({ json: { devices: [
      sample, { ...sample, id: 'long', hostname: 'W'.repeat(80), online: false }
    ] } }))
    // Hold the selection in flight until the isolated page is closed.
    await p.route('**/api/relay/select', () => {})
    await p.goto(url + 'relay/manage')
    const cards = p.locator('.card')
    await cards.nth(1).waitFor()
    for (const width of [320, 360, 390, 414]) {
      await p.setViewportSize({ width, height: 780 })
      const rows = await cards.evaluateAll(items => items.map(card => {
        const rect = selector => card.querySelector(selector).getBoundingClientRect()
        const fits = selector => {
          const el = card.querySelector(selector)
          return el.scrollWidth <= el.clientWidth
        }
        return {
          name: fits('.hostname'), product: fits('.product'),
          aligned: rect('.cur').right <= rect('.st').left && rect('.st').right <= rect('.del').left &&
            rect('.del').right <= card.getBoundingClientRect().right
        }
      }))
      assert.deepEqual(rows[0], { name: true, product: true, aligned: true }, `mobile card at ${width}px`)
      assert(!rows[1].name && rows[1].aligned)
    }
    const info = cards.first().locator('.info')
    const before = await info.boundingBox()
    await cards.first().click()
    await cards.first().locator('.spin').waitFor()
    assert.deepEqual(await info.boundingBox(), before)
  } finally {
    await p.close()
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'halo-session-'))
  const port = 21000+Math.floor(Math.random()*8000)*2
  const url = `http://127.0.0.1:${port}/`
  const instances = []
  const bundle = await require('esbuild').build({stdin:{contents:`
    export * from './src/main/services/remote/relay-client'
    export * from './src/main/http/auth/middleware'
    export * from './src/main/http/auth/token-store'
    export * from './src/main/http/ui-manifest'`,resolveDir:process.cwd()},platform:'node',format:'cjs',packages:'external',bundle:true,write:false,
    plugins:[{name:'fixture',setup(b){
      b.onResolve({filter:/\/(config\.service|crypto-envelope|audit|alert|office-credential|route-scope)$/},a=>({path:a.path,namespace:'fixture'}))
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`export const isConfigUnreadable=()=>false,getConfig=()=>config, saveConfig=p=>Object.assign(config.relay,p.relay),logAuthEvent=()=>{},notifyLockout=()=>{},parseCredentialType=()=> 'remote-control',verifyOfficeCredential=()=>null,matchOfficeScope=()=>false,decodeFromStorage=()=>''`}))
    }}]})
  async function instance(product) {
  const config={relay:{serverUrl:`http://127.0.0.1:${port+1}`},remoteAccess:{port:3456}}
  const mod={exports:{}}
  new Function('module','require','config','console',bundle.outputFiles[0].text)(mod,require,config,{...console,log:()=>{}})
  const d=mod.exports, password=d.generateAccessToken(), app=express(), dist=path.resolve('out/renderer')
  app.use(express.json());app.use('/api',d.authMiddleware);app.post('/api/remote/login',d.handleLogin)
  app.get('/api/remote/ui/manifest',d.serveUiManifest(dist)); app.get('/api/remote/ui/asset',d.serveUiAsset(dist))
  app.get('/api/instance',(_,r)=>r.json({product}))
  app.get('/api/late',(_,r)=>{item.releaseLate=()=>r.sendStatus(401)})
  app.get('/api/config',(_,r)=>r.json({success:true,data:{modelConfigSkipped:true,aiSources:{sources:[],currentId:null}}}))
  app.use('/api',(_,r)=>r.json({success:true,data:[]})); app.use(express.static(dist))
  const server=app.listen(0,'127.0.0.1');await once(server,'listening')
  const ws=new WebSocketServer({server});let accepted=0
  ws.on('connection',s=>s.on('message',raw=>{const m=JSON.parse(raw); if(m.type==='auth' && d.authenticateWebSocket(m.payload.token,'fixture',true)){accepted++;s.send(JSON.stringify({type:'auth:success'}))}}))
  const item={d,product,config,password,ws,server,count:()=>accepted}
  instances.push(item)
  d.startRelayClient(server.address().port,product)
  return item
  }
  let child,edge,chrome,d,ws,primary
  async function start(){
    child=spawn(path.resolve('relay/relayd-next.exe'),['dev'],{cwd:root,stdio:'ignore',env:{...process.env,RELAY_ADDR:`127.0.0.1:${port}`,RELAY_DESKTOP_ADDR:`127.0.0.1:${port+1}`,RELAY_STATE_FILE:'bindings.json',RELAY_UI_CACHE:'ui',RELAY_AUDIT_DIR:'audit',RELAY_TELEMETRY_ENDPOINT:'',RELAY_TELEMETRY_API_KEY:''}})
    await until(async()=>{assert.equal(child.exitCode,null);return fetch(url+'relay/manage').then(r=>r.ok).catch(()=>false)})
  }
  async function page(browser,state){const c=await browser.newContext({storageState:state,locale:'zh-CN'});await c.addCookies([{name:'dev_user',value:'fixture',url}]);const p=await c.newPage();p.setDefaultTimeout(45000);p.on('response',r=>{if(r.status()===401||r.request().resourceType()==='document')console.log(r.status(),new URL(r.url()).pathname)});p.on('pageerror',e=>console.log(e.name));p.on('console',m=>{if(m.text().includes('[Store] Failed to initialize'))console.log(m.text().slice(0,120))});await p.goto(url);return p}
  async function pair(p){await until(()=>d.getRelayPairingState());await p.click('#addBtn');await p.fill('#code',d.getRelayPairingState().code);await p.click('#pairGo');await p.waitForSelector('.card:not(.dis)')}
  async function gate(p){await p.click('.card:not(.dis) .name');await p.waitForSelector('input[type=password]')}
  async function login(p,item=primary){const n=item.count(),password=item.password;const ok=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/config'&&r.status()===200);await p.fill('input[type=password]',password);await p.press('input[type=password]','Enter');await ok;await until(()=>item.count()>n);await p.waitForLoadState('load');await p.waitForSelector('meta[name=halo-session]:not([content=""])',{state:'attached',timeout:5000});assert(await p.evaluate(()=>!localStorage.getItem('halo_remote_token')&& !document.cookie.includes('halo_rb_')))}
  const marker=p=>p.locator('meta[name=halo-session]').getAttribute('content')
  const access=(p,m)=>p.request.get(url+'api/config',{headers:{Authorization:'Bearer '+m}}).then(r=>r.status())
  try {
    await start(); primary=await instance('Halo Enterprise Preview');({d,ws}=primary);edge=await chromium.launch({channel:'msedge'});chrome=await chromium.launch({channel:'chrome'})
    await checkMobileCards(edge, url)
    const a=await page(edge);await pair(a);await gate(a);await login(a);console.log('Edge HTTP + WS OK')
    const previous=await marker(a)
    const late=a.request.get(url+'api/late',{headers:{Authorization:'Bearer '+previous}})
    await until(()=>primary.releaseLate)
    const enrollment=await a.locator('meta[name=halo-binding]').getAttribute('content')
    const fresh=await a.request.post(url+'api/remote/login',{headers:{'X-Halo-Binding':enrollment},data:{token:primary.password}})
    assert.equal(fresh.status(),200)
    primary.releaseLate();assert.equal((await late).status(),401)
    await a.reload();const renewed=await marker(a);assert(renewed&&renewed!==previous);assert.equal(await access(a,renewed),200)
    console.log('Delayed 401 preserved newer login')
    const b=await page(chrome);await gate(b);await login(b);const old=await marker(b);assert(old && old!==await marker(a));console.log('Chrome independent HTTP + WS OK')
    const closed=await page(chrome);await gate(closed);await login(closed);const saved=await closed.context().storageState();await closed.context().close()
    await b.reload();assert.equal(await marker(b),old);assert.equal(await access(b,old),200)
    child.kill();await once(child,'exit');await start();await until(async()=>await access(b,old)===200);console.log('restart + reconnect OK')
    await Promise.all([a.reload(),b.reload()]);await until(()=>ws.clients.size>=2);console.log('two active sockets before removal')
    const directory=async()=> (await (await a.request.get(url+'api/relay/devices')).json()).devices
    const [before]=await directory()
    primary.password=d.generateAccessToken()
    d.revokeRelayBrowsers()
    for (const socket of ws.clients) socket.close(4001,'Access code changed')
    await Promise.all([a,b].map(p=>p.waitForSelector('#addBtn')))
    assert.equal(await access(b,old),401)
    for (let i=0;i<12;i++) assert.equal(d.authenticateWebSocket('expired','fixture',true),false)
    for (const p of [a,b]) {await gate(p);await login(p)}
    console.log('Access code change: two browsers re-entered; expired sessions did not lock login')
    const currentMarker=await marker(b);assert.equal(await access(b,currentMarker),200)
    const stale=await a.context().newPage();await stale.goto(url+'relay/manage');await stale.click('.del')
    const manage=await a.context().newPage();await manage.goto(url+'relay/manage');await manage.click('.del');await manage.click('#delGo');await manage.waitForSelector('#empty')
    await Promise.all([a,b].map(p=>p.waitForSelector('#addBtn')));assert.equal(await access(b,currentMarker),401);console.log('unbind both returned to management; HTTP denied')
    await pair(manage);await gate(manage);await login(manage);await b.reload();await b.waitForSelector('#addBtn');assert.equal(await access(b,old),401);await gate(b);assert.equal(await access(b,currentMarker),401);console.log('Chrome refresh + reselect requires code')
    const reopened=await page(chrome,saved);await gate(reopened);assert.equal(await access(reopened,old),401);console.log('closed profile requires code');await login(b);console.log('fresh authorization OK')
    const [after]=await directory()
    assert.equal(before.id,after.id);assert.notEqual(before.bindingId,after.bindingId)
    const refreshed=stale.waitForResponse(r=>r.url().endsWith('/api/relay/devices'))
    await stale.click('#delGo');await refreshed
    await stale.waitForSelector('#delOv',{state:'hidden'});await stale.waitForSelector('#err:not([hidden])')
    assert.equal((await directory())[0].bindingId,after.bindingId)
    await stale.close();console.log('Stale delete dialog closed; list refreshed; new binding preserved')
    const remove=row=>a.request.post(url+'api/relay/unbind',{form:{deviceId:row.id,bindingId:row.bindingId}})
    assert.equal((await remove(before)).status(),409)
    assert.equal((await remove(after)).status(),200)
    const siblings=await Promise.all(['Halo','Halo Enterprise'].map(instance))
    await until(()=>instances.every(i=>i.d.getRelayPairingState()))
    await Promise.all(instances.map(async i=>{
      const r=await a.request.post(url+'pairing',{form:{code:i.d.getRelayPairingState().code}})
      assert.equal(r.status(),200)
    }))
    await until(async()=> (await directory()).filter(row=>row.online).length===3)
    const rows=await directory()
    assert.equal(new Set(rows.map(r=>r.id)).size,3)
    for(const item of instances){
      const row=rows.find(r=>r.id===item.config.relay.deviceId)
      assert.equal(row.hostname,os.hostname());assert.equal(row.productName,item.product)
      const p=item.page=await page(chrome)
      const card=p.locator('.card').filter({has:p.getByText(item.product,{exact:true})})
      await card.locator('.name').click();await p.waitForSelector('input[type=password]')
      await p.getByText(row.name,{exact:true}).first().waitFor()
      if(item!==primary){
        const denied=p.waitForResponse(r=>r.url().endsWith('/api/remote/login'))
        await p.fill('input[type=password]',primary.password);await p.press('input[type=password]','Enter')
        assert.equal((await denied).status(),401)
        await p.locator('[aria-live="polite"]').filter({hasText:/无效的访问码|Invalid access code/}).first().waitFor({timeout:5000})
      }
      await login(p,item)
      item.verify=async()=>{
        const r=await p.request.get(url+'api/instance',{headers:{Authorization:'Bearer '+await marker(p)}})
        assert.equal(r.status(),200);assert.equal((await r.json()).product,item.product)
      }
      await item.verify()
    }
    assert.equal((await remove(rows.find(r=>r.id===after.id))).status(),200)
    for(const item of siblings)await item.verify()
    console.log('Three concurrent enrollments: labels, isolated HTTP/WS, cross-password rejection, stale deletion and sibling sessions OK')
    const orphan=siblings[0]
    orphan.d.stopRelayClient();orphan.config.relay.deviceToken=''
    orphan.d.startRelayClient(orphan.server.address().port,orphan.product)
    await until(()=>!!orphan.d.getRelayError())
    assert.match(orphan.d.getRelayError(),/Remove the incomplete pairing/)
    assert.equal(orphan.d.isRelayClientRunning(),false)
    console.log('Missing desktop credential: recovery guidance available, no automatic replacement')
  } finally {
    await edge?.close();await chrome?.close()
    for(const item of instances){
      item.d.stopRelayClient()
      for(const c of item.ws.clients)c.terminate()
      await new Promise(resolve=>item.ws.close(resolve))
      await new Promise(resolve=>item.server.close(resolve))
    }
    if(child?.exitCode===null){child.kill();await once(child,'exit')}
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5})
  }
}
main().then(()=>process.exit(0),e=>{console.error(e.name,e.message.split('\n')[0],e.stack.split('\n').filter(s=>s.includes('relay-browser-session.cjs:')).slice(-3));process.exit(1)})

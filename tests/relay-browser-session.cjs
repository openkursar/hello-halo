// Loopback only. Set RELAYD, TEST_KEY, TEST_CERT and TEST_CA (native TLS) or NODE_EXTRA_CA_CERTS=TEST_CERT (proxy).
// Uses real Desktop enrollment, reverse transport, login and WebSocket authentication.
const { chromium } = require('playwright')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const assert = require('node:assert/strict')
const express = require('express'), { WebSocketServer } = require('ws')
const http = require('node:http'), https = require('node:https')
const wait = ms => new Promise(r => setTimeout(r, ms))
async function until(fn) {
  for (let i=0; i<240; i++) { if(await fn()) return; await wait(125) }
  throw Error('condition timed out')
}
async function main() {
  const { RELAYD, TEST_KEY, TEST_CERT } = process.env
  const tls = {key:fs.readFileSync(TEST_KEY),cert:fs.readFileSync(TEST_CERT)}
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'halo-session-'))
  const port = 21000+Math.floor(Math.random()*8000)*3
  const url = `http://127.0.0.1:${port}/`
  const instances = []
  const bundle = await require('esbuild').build({stdin:{contents:`
    export * from './src/main/services/remote/relay-client'
    export * from './src/main/foundation/relay-viewer'
    export * from './src/main/http/auth/middleware'
    export * from './src/main/http/auth/token-store'`,resolveDir:process.cwd()},platform:'node',format:'cjs',packages:'external',bundle:true,write:false,
    plugins:[{name:'fixture',setup(b){
      b.onResolve({filter:/\/(config\.service|crypto-envelope|audit|alert|office-credential|route-scope)$/},a=>({path:a.path,namespace:'fixture'}))
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`export const isConfigUnreadable=()=>false,getConfig=()=>config, saveConfig=p=>Object.assign(config.relay,p.relay),logAuthEvent=()=>{},notifyLockout=()=>{},parseCredentialType=()=> 'remote-control',verifyOfficeCredential=()=>null,matchOfficeScope=()=>false,decodeFromStorage=()=>''`}))
    }}]})
  const control=https.createServer(tls,(req,res)=>{
    const remote=http.request({host:'127.0.0.1',port:port+1,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)})
    remote.on('error',()=>{res.writeHead(503);res.end()});req.pipe(remote)
  })
  const trust = process.env.TEST_CA ? { serverUrl:`https://127.0.0.1:${port+1}`, caPem:fs.readFileSync(process.env.TEST_CA,'utf8') } : undefined
  if(!trust){control.listen(0,'127.0.0.1');await once(control,'listening')}
  async function instance(product) {
    const config={relay:trust?{}:{serverUrl:`https://127.0.0.1:${control.address().port}`},remoteAccess:{port:3456}}
    const mod={exports:{}}
    new Function('module','require','config','console',bundle.outputFiles[0].text)(mod,require,config,{...console,log:()=>{}})
    const d=mod.exports, password=d.generateAccessToken(), app=express()
    app.use(express.json());app.use('/api',d.authMiddleware);app.post('/api/remote/login',(req,res,next)=>{
      if(!item.retryAfter)return next()
      res.status(429).set('Retry-After',item.retryAfter).cookie('private','test').send('private upstream detail')
    },d.handleLogin)
    app.get('/api/instance',(req,r)=>r.json({product,leaked:!!req.headers.cookie||!!req.headers['x-remote-user']}))
    app.put('/api/echo',(req,res)=>req.pipe(res))
    app.get('/api/artifacts/file/'+'x'.repeat(43),(_,r)=>r.status(401).send('expired ticket'))
    app.get('/api/late',(_,r)=>{item.releaseLate=()=>r.sendStatus(401)})
    app.get('/api/config',(_,r)=>r.json({success:true,data:{modelConfigSkipped:true,aiSources:{sources:[],currentId:null}}}))
    app.use('/api',(_,r)=>r.json({success:true,data:[]}))
    const server=app.listen(0,'127.0.0.1');await once(server,'listening')
    const ws=new WebSocketServer({server});let accepted=0
    ws.on('connection',(s,req)=>{
      const viewer=d.takeRelayViewer(req.headers['x-halo-viewer-ref'])
      assert.equal(viewer?.account,'fixture');assert.match(viewer.agent,/Chrome/)
      assert.equal(req.headers['x-halo-viewer'],undefined)
      s.on('message',raw=>{const m=JSON.parse(raw); if(m.type==='auth' && d.authenticateWebSocket(m.payload.token,'fixture',true)){accepted++;s.send(JSON.stringify({type:'auth:success'}))}})
    })
    const item={d,product,config,password,ws,server,count:()=>accepted}
    instances.push(item)
    if(trust){
      assert.throws(()=>d.startRelayClient(server.address().port,product,{serverUrl:'https://other.invalid'},undefined,trust))
      assert.throws(()=>d.startRelayClient(server.address().port,product,{},undefined,{...trust,caPem:tls.cert.toString()}))
      assert.deepEqual(config.relay,{})
    }
    d.startRelayClient(server.address().port,product,undefined,undefined,trust);return item
  }
  let child,edge,chrome
  async function start(){
    child=spawn(RELAYD,['dev'],{cwd:root,stdio:['ignore','ignore','inherit'],env:{...process.env,RELAY_ADDR:`127.0.0.1:${port}`,RELAY_DESKTOP_TLS:trust?'true':'false',RELAY_DESKTOP_ADDR:`127.0.0.1:${port+1}`,RELAY_TUNNEL_ADDR:`127.0.0.1:${port+2}`,RELAY_TUNNEL_PORT:String(port+2),RELAY_TUNNEL_CERT:TEST_CERT,RELAY_TUNNEL_KEY:TEST_KEY,RELAY_STATE_FILE:'bindings.json',RELAY_WEB_DIR:path.resolve(process.env.HALO_TEST_WEB || 'dist-web'),RELAY_AUDIT_DIR:'audit',RELAY_TELEMETRY_ENDPOINT:'',RELAY_TELEMETRY_API_KEY:''}})
    await until(async()=>{assert.equal(child.exitCode,null);return fetch(url+'relay/manage').then(r=>r.ok).catch(()=>false)})
  }
  async function page(browser,state){
    const c=await browser.newContext({storageState:state,locale:'zh-CN',viewport:{width:390,height:844}})
    await c.addCookies([{name:'dev_user',value:'fixture',url}]);const p=await c.newPage();p.setDefaultTimeout(18000)
    p.on('pageerror',e=>console.log(e.name,e.message.slice(0,65)));p.on('response',r=>{if(r.status()>=400)console.log(r.status(),new URL(r.url()).pathname)})
    const premature=[]
    const record=req=>{const route=new URL(req.url()).pathname;if(route.startsWith('/api/')&&!route.startsWith('/api/relay/'))premature.push(route)}
    p.on('request',record);await p.goto(url);await p.waitForSelector('#add-device');await p.evaluate(()=>window.dispatchEvent(new Event('pagehide')));await wait(500)
    p.off('request',record);assert.deepEqual(premature,[]);return p
  }
  const rows=async p=>(await (await p.request.get(url+'api/relay/devices')).json()).devices
  const marker=p=>p.locator('meta[name=halo-session]').getAttribute('content')
  const access=async(p,m)=> (await p.request.get(url+'api/instance',{headers:{Authorization:'Bearer '+m}})).status()
  async function pair(p,item){
    await until(()=>item.d.getRelayPairingState());await p.click('#add-device');await p.fill('#pair-code',item.d.getRelayPairingState().code);await p.press('#pair-code','Enter')
    await until(async()=> (await rows(p)).some(row=>row.id===item.config.relay.deviceId&&row.online));await p.reload()
  }
  async function gate(p,item){
    await p.locator('li button:enabled').filter({hasText:item.product}).first().click();await p.waitForSelector('input[type=password]')
  }
  async function login(p,item){
    const n=item.count();await p.fill('input[type=password]',item.password);await p.press('input[type=password]','Enter');await until(()=>item.count()>n)
    await p.waitForSelector('meta[name=halo-session]:not([content=""])',{state:'attached'})
    assert(await p.evaluate(()=>!localStorage.getItem('halo_remote_token')&&!document.cookie.includes('halo_rb_')))
    const r=await p.request.get(url+'api/instance',{headers:{Authorization:'Bearer '+await marker(p)}});assert.equal(r.status(),200);assert.deepEqual(await r.json(),{product:item.product,leaked:false})
  }
  try {
    await start();edge=await chromium.launch({channel:'msedge'});chrome=await chromium.launch({channel:'chrome'})
    const a=await page(edge);await a.waitForSelector('#add-device');assert(await a.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));console.log('offline mobile Web OK')
    const preview=await page(edge)
    const devices=['72ab311','72ab312'].map(id=>{
      const hostname='WORKSTATION-021'.repeat(8),productName='Halo Preview'.repeat(5),suffix=' · '+id
      return {id,hostname,productName,suffix,name:hostname+' · '+productName+suffix,bindingId:id,online:true}
    })
    await preview.route('**/api/relay/devices',r=>r.fulfill({json:{currentDeviceId:'',devices}}))
    await preview.reload()
    for(const width of [390,320]){
      await preview.setViewportSize({width,height:844})
      for(const device of devices){
        const label=preview.getByText(device.suffix.trim(),{exact:true})
        await label.waitFor()
        assert(await label.evaluate(e=>e.scrollWidth<=e.clientWidth && e.getBoundingClientRect().right<=innerWidth && e.closest('main').scrollWidth<=innerWidth))
      }
    }
    await preview.click('#add-device')
    assert(await preview.locator('#pair-code').evaluate(e=>document.activeElement===e))
    await preview.fill('#pair-code','a12345')
    assert(await preview.locator('dialog button').last().isDisabled())
    await preview.fill('#pair-code','1234567')
    assert.equal(await preview.inputValue('#pair-code'),'123456')
    await preview.keyboard.press('Escape')
    await preview.waitForSelector('dialog',{state:'detached'})
    await preview.locator('li').filter({hasText:devices[1].id}).locator('button').last().click()
    assert((await preview.locator('dialog').innerText()).includes(devices[1].name))
    await preview.locator('dialog button').first().click()
    assert.equal(await preview.locator('dialog').count(),0)
    for (const official of [true, false]) {
      if (!official) {
        // Exercise the directory-only manager without bootstrapping a separate app.
        await preview.evaluate(()=>{
          document.querySelector('meta[name="halo-binding"]').remove()
          document.dispatchEvent(new Event('visibilitychange'))
        })
        await preview.waitForSelector('#add-device',{state:'detached'})
        assert.equal(await preview.locator('#add-device').count(),0)
      }
      let posts=0, reads=0, release
      const blocked=new Promise(resolve=>{release=resolve})
      await preview.route('**/api/relay/select',r=>{
        assert.equal(r.request().headers()['content-type'].startsWith('application/json'),!official)
        return ++posts===1 ? r.fulfill({status:409}) : r.abort('timedout')
      })
      await preview.route('**/api/relay/devices',async r=>{
        if(posts===2 && ++reads===1){await blocked;return r.fulfill({status:503})}
        return r.fulfill({json:{currentDeviceId:devices[posts===2?1:0].id,devices}})
      })
      const target=preview.locator('li').last().locator('button').first()
      await target.click();await preview.waitForSelector('[role=alert]')
      await target.click();await until(()=>reads===1)
      assert.equal(await preview.locator('li button:enabled, #add-device:enabled').count(),0)
      release();await preview.waitForSelector('main ul',{state:'detached'})
      await preview.waitForSelector('main [role=alert] button')
      if(official) assert(await preview.isDisabled('#add-device'))
      await preview.click('main [role=alert] button');await preview.waitForSelector('li button:enabled')
      assert.equal(posts,2)
      assert.equal(await preview.locator('li').last().locator('.font-medium .text-primary').count(),1)
      await preview.unroute('**/api/relay/select')
    }
    await preview.context().close();console.log('duplicate names, unbind and selection recovery OK')
    const first=await instance('Alpha');await pair(a,first);await gate(a,first)
    for(const retry of ['120','invalid']){
      first.retryAfter=retry
      const response=a.waitForResponse(r=>r.url()===url+'api/remote/login')
      await a.fill('input[type=password]','fixture-lockout');await a.press('input[type=password]','Enter')
      const blocked=await response
      assert.equal(blocked.status(),429)
      assert.deepEqual(await blocked.json(),{success:false,error:'Too many failed attempts. Try again later.',code:'LOCKED'})
      assert.equal(await blocked.headerValue('retry-after'),retry==='120'?'120':null)
      assert.equal(await blocked.headerValue('set-cookie'),null)
      await a.getByText(/Try again later|稍后再试|稍後再試/).first().waitFor()
    }
    first.retryAfter=null;console.log('safe login lockout feedback OK')
    await login(a,first);console.log('pair, claim, ticket, H2, login, HTTP and WS OK')
    const download=url+'api/artifacts/file/'+'x'.repeat(43), current=await marker(a)
    for(const query of ['', '?document=wrong']){
      const denied=await a.request.get(download+query)
      assert.equal(denied.status(),401);assert.notEqual(await denied.text(),'expired ticket')
    }
    const expired=await a.request.get(download+'?document='+encodeURIComponent(current))
    assert.equal(expired.status(),401);assert.equal(await expired.text(),'expired ticket')
    assert.equal(await access(a,current),200);console.log('expired download preserves login OK')
    const previous=await marker(a), late=a.request.get(url+'api/late',{headers:{Authorization:'Bearer '+previous}});await until(()=>first.releaseLate)
    const enrollment=await a.locator('meta[name=halo-binding]').getAttribute('content')
    const fresh=await a.request.post(url+'api/remote/login',{headers:{'X-Halo-Binding':enrollment},data:{token:first.password}})
    assert.equal(fresh.status(),200);first.releaseLate();assert.equal((await late).status(),401);await a.reload();const renewed=await marker(a);assert(renewed&&renewed!==previous);assert.equal(await access(a,renewed),200)
    const data=Buffer.alloc(12<<20,65);const echo=await a.request.put(url+'api/echo',{headers:{Authorization:'Bearer '+renewed},data});assert((await echo.body()).equals(data));console.log('late 401 and 12 MiB echo OK')
    const b=await page(chrome);await gate(b,first);await login(b,first);const old=await marker(b);assert(old&&old!==renewed)
    const saved=await b.context().storageState();child.kill();await once(child,'exit');await start();await until(async()=>await access(b,old)===200);console.log('restart and reconnect OK')
    const [before]=await rows(a);first.password=first.d.generateAccessToken();first.config.relay.grantEpoch=require('node:crypto').randomBytes(32).toString('hex');first.d.revokeRelayBrowsers()
    await until(async()=>await access(b,old)===401);assert.equal(await access(a,renewed),401);console.log('two browser grants revoked')
    await b.goto(url+'relay/manage');await gate(b,first);await login(b,first)
    const remove=row=>a.request.post(url+'api/relay/unbind',{form:{deviceId:row.id,bindingId:row.bindingId}})
    assert.equal((await remove(before)).status(),200);await a.goto(url+'relay/manage');await pair(a,first);const [after]=await rows(a);assert.notEqual(before.bindingId,after.bindingId);assert.equal((await remove(before)).status(),409)
    const reopened=await page(chrome,saved);await reopened.waitForSelector('#add-device');assert.notEqual(await access(reopened,old),200)
    const second=await instance('Beta');await pair(a,second);await gate(a,second)
    const denied=a.waitForResponse(r=>r.url().endsWith('/api/remote/login'));await a.fill('input[type=password]',first.password);await a.press('input[type=password]','Enter');assert.equal((await denied).status(),401);await login(a,second)
    const last=await marker(a);const select=async id=>assert.equal((await a.request.post(url+'api/relay/select',{data:{deviceId:id}})).status(),204)
    await select(before.id);await select(second.config.relay.deviceId);assert.equal(await access(a,last),401)
    console.log('rebind, stale removal, separate devices, cross-password and stale document rejection OK')
  } finally {
    await edge?.close();await chrome?.close();if(!trust){control.closeAllConnections();control.close()}
    for(const item of instances){item.d.stopRelayClient();for(const c of item.ws.clients)c.terminate();item.ws.close();item.server.closeAllConnections();item.server.close()}
    if(child?.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit')}
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5})
  }
}
main().then(()=>process.exit(0),e=>{console.error(e.name,e.message.split('\n')[0],e.stack.split('\n').filter(s=>s.includes('relay-browser-session.cjs:')).slice(-3));process.exit(1)})

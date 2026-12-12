// Full-page module wiring against a disposable local Hub; no VPS is contacted.
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
const require=createRequire(process.env.PLAYWRIGHT_PACKAGE??import.meta.url)
const {chromium}=require('playwright')
const binary=process.argv[2]
if(!binary)throw new Error('Usage: node admin.browser.mjs /path/to/monitor-hub')
const directory=await mkdtemp(path.join(os.tmpdir(),'nm-admin-browser-')),base='http://127.0.0.1:19918'
const hub=spawn(binary,['--listen','127.0.0.1:19918','--db',directory+'/hub.db','--themes',directory+'/themes','--site','https://panel.example.com'])
let logs='',browser
hub.stdout.on('data',data=>logs+=data);hub.stderr.on('data',data=>logs+=data)
try {
  let password
  for(let i=0;i<100;i++){password=logs.match(/Emergency password: ([^\r\n]+)/)?.[1].trim();if(password)break;if(hub.exitCode!==null)throw new Error('Test Hub exited');await new Promise(resolve=>setTimeout(resolve,100))}
  assert(password)
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BINARY?{executablePath:process.env.CHROME_BINARY}:{})})
  const context=await browser.newContext({viewport:{width:1280,height:900}}),page=await context.newPage(),errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  page.on('console',message=>{if(/Content Security Policy/.test(message.text()))errors.push(message.text())})
  // Version discovery is external to page wiring; all CRUD below uses real APIs.
  await context.route('**/api/version',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({hub:'1.1.1',hub_latest:'',agent_latest:'',notice:false})}))
  // Existing admin Field labels are display labels; scope the input to that field.
  function field(scope,label){return scope.locator('label').filter({hasText:new RegExp('^'+label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'$')}).locator('..').locator('input').first()}
  async function api(route){const response=await context.request.get(base+route);assert(response.ok(),route);return response.json()}
  async function section(label,route){await page.locator('main nav').getByRole('button',{name:label,exact:true}).click();await page.waitForURL(base+route);await page.locator('main nav').getByRole('button',{name:label,exact:true}).getAttribute('aria-current').then(value=>assert.equal(value,'page'))}
  await page.goto(base+'/admin/nodes');await page.getByLabel('应急密码').fill(password)
  await page.getByRole('button',{name:'登录',exact:true}).click();await page.waitForURL(base+'/admin/nodes')
  await page.getByRole('button',{name:'添加节点',exact:true}).click()
  let dialog=page.getByRole('dialog');await field(dialog,'名称').fill('模块迁移节点')
  await dialog.getByRole('button',{name:'添加',exact:true}).click()
  await dialog.waitFor({state:'detached'})
  const createdRow=page.getByRole('row').filter({hasText:'模块迁移节点'})
  await createdRow.waitFor();await createdRow.getByRole('button',{name:'安装 Agent',exact:true}).click()
  await page.getByRole('dialog').getByRole('heading',{name:'模块迁移节点',exact:true}).waitFor()
  await page.keyboard.press('Escape')
  // Older hubs allowed billing values that the current write API rejects.
  const created=(await api('/api/nodes')).nodes[0]
  const db=new DatabaseSync(directory+'/hub.db')
  try {
    db.exec('PRAGMA busy_timeout=5000')
    db.prepare('UPDATE node SET currency=?, billing_cycle=?, expires_at=? WHERE id=?').run('US$', 'legacy-quarter', '', created.id)
  } finally {
    db.close()
  }
  await page.waitForFunction(async id=>{
    const {nodes}=await (await fetch('/api/nodes')).json()
    return nodes.some(node=>node.id===id&&node.currency==='US$'&&node.billing_cycle==='legacy-quarter')
  },created.id,{polling:100})
  await page.reload()
  await createdRow.getByRole('button',{name:'编辑节点',exact:true}).click()
  dialog=page.getByRole('dialog');await field(dialog,'名称').fill('编辑后的节点')
  await dialog.getByRole('button',{name:'保存',exact:true}).click();await dialog.waitFor({state:'detached'})
  const nodes=(await api('/api/nodes')).nodes;assert.equal(nodes.length,1);assert.equal(nodes[0].name,'编辑后的节点')
  assert.deepEqual([nodes[0].currency,nodes[0].billing_cycle,nodes[0].expires_at],['US$','legacy-quarter',''])
  await page.getByLabel('搜索节点',{exact:true}).fill('不存在的名称')
  assert.equal(await page.getByRole('row').filter({hasText:'编辑后的节点'}).count(),0)
  await page.getByLabel('搜索节点',{exact:true}).fill('')
  await page.getByRole('row').filter({hasText:'编辑后的节点'}).getByRole('button',{name:'续费设置',exact:true}).click()
  dialog=page.getByRole('dialog')
  await field(dialog,'价格').waitFor()
  assert.equal(await dialog.getByRole('tab',{name:'计费',exact:true}).getAttribute('aria-selected'),'true')
  await dialog.getByLabel('到期时间',{exact:true}).fill('2027-01-31')
  await field(dialog,'价格').fill('12.50')
  await dialog.getByPlaceholder('USD',{exact:true}).fill('usd')
  await dialog.getByRole('combobox').click()
  await page.getByRole('option',{name:'月',exact:true}).click()
  await dialog.getByLabel('周期长度',{exact:true}).fill('1')
  await dialog.getByRole('button',{name:'续期',exact:true}).click()
  assert.equal(await dialog.getByLabel('到期时间',{exact:true}).inputValue(),'2027-02-28')
  await dialog.getByRole('tab',{name:'流量',exact:true}).click()
  await dialog.getByLabel('每月额度 (GB)',{exact:true}).fill('2.5')
  await dialog.getByRole('combobox',{name:'商家计量',exact:true}).click()
  await page.getByRole('option',{name:'1 GB = 1000 MB',exact:true}).click()
  await dialog.getByLabel('商家时区',{exact:true}).fill('Asia/Singapore')
  await dialog.getByLabel('重置时刻',{exact:true}).fill('05:30:17')
  await dialog.getByText('流量校正',{exact:true}).click()
  await dialog.getByLabel('本月下行 (GB)',{exact:true}).fill('1.25')
  await dialog.getByRole('button',{name:'保存',exact:true}).click()
  await dialog.waitFor({state:'detached'})
  const billing=(await api('/api/nodes')).nodes[0]
  assert.deepEqual(
    [billing.price,billing.currency,billing.billing_cycle,billing.expires_at,billing.traffic_base,billing.traffic_limit,billing.traffic_reset_time,billing.billing_timezone,billing.month_rx],
    [12.5,'USD','monthly','2027-02-28',1000,2500000000,19817,'Asia/Singapore',1250000000],
  )
  const publicNodes=await (await fetch(base+'/api/nodes')).json()
  assert.equal(publicNodes.nodes[0].traffic_base,1000)
  assert(!Object.hasOwn(publicNodes.nodes[0],'billing_timezone'))
  assert(!Object.hasOwn(publicNodes.nodes[0],'traffic_reset_time'))

  // Seed two days in the disposable Hub and use its real history API.
  const historyPath = `/api/nodes/${billing.id}/traffic/periods`
  const {today} = await api(historyPath)
  const older = new Date(Date.parse(today) - 8 * 86_400_000).toISOString().slice(0, 10)
  function writeHistory(day, rx, tx) {
    const historyDb = new DatabaseSync(directory+'/hub.db')
    try {
      historyDb.exec('PRAGMA busy_timeout=5000')
      historyDb.prepare(`INSERT INTO fork_traffic_period (node_id,day,slot,rx,tx) VALUES (?,?,0,?,?)
        ON CONFLICT(node_id,day,slot) DO UPDATE SET rx=excluded.rx,tx=excluded.tx`).run(billing.id,day,rx,tx)
    } finally {
      historyDb.close()
    }
  }
  writeHistory(today,100,0)
  writeHistory(older,300,400)
  const historyPage = await context.newPage()
  try {
    await historyPage.clock.install()
    await historyPage.goto(base+'/admin/nodes')
    await historyPage.getByRole('row').filter({hasText:billing.name}).getByRole('button',{name:'历史',exact:true}).click()
    const history = historyPage.getByRole('dialog',{name:`${billing.name} · 流量历史`})
    await history.getByText(/已记录合计（双向合计）：100 B/).waitFor()
    assert.equal(await history.getByRole('cell',{name:older,exact:true}).count(),0)
    await history.getByRole('combobox',{name:'历史范围'}).click()
    await historyPage.getByRole('option',{name:'最近 30 天',exact:true}).click()
    await history.getByText(/已记录合计（双向合计）：800 B/).waitFor()
    await history.getByRole('cell',{name:older,exact:true}).waitFor()
    writeHistory(today,200,0)
    await historyPage.clock.fastForward(60_001)
    await history.getByText(/已记录合计（双向合计）：900 B/).waitFor()
    await history.getByRole('cell',{name:older,exact:true}).waitFor()
    writeHistory(today,1_000_000_000,250_000_000)
    await history.getByRole('combobox',{name:'历史范围'}).click()
    await historyPage.getByRole('option',{name:'最近 7 天',exact:true}).click()
    const todayRow = history.getByRole('row').filter({hasText:today})
    for(const [label,amount] of [['双向合计','1.25 GB'],['下载','1.00 GB'],['上传','250 MB']]){
      if(label!=='双向合计'){
        await history.getByRole('combobox',{name:'流量类型'}).click()
        await historyPage.getByRole('option',{name:label,exact:true}).click()
      }
      await history.getByText(`已记录合计（${label}）：${amount}`).waitFor()
      assert.equal(await todayRow.getByRole('cell',{name:amount}).count(),2)
    }
    await historyPage.setViewportSize({width:320,height:720})
    await todayRow.waitFor()
    assert(await history.evaluate(el=>el.scrollWidth<=el.clientWidth),'mobile traffic dialog fits')
    await historyPage.keyboard.press('Escape')
    await history.waitFor({state:'detached'})
    const mobileRow=historyPage.getByRole('row').filter({hasText:billing.name})
    await mobileRow.getByRole('button',{name:'历史',exact:true}).click()
    await history.getByText('已记录合计（双向合计）：1.25 GB').waitFor()
  } finally {
    await historyPage.close()
  }

  await section('延迟','/admin/ping');await page.getByRole('button',{name:'添加监控',exact:true}).click()
  dialog=page.getByRole('dialog');await field(dialog,'名称').fill('模块探测')
  await field(dialog,'目标地址').fill('example.com:443')
  await dialog.getByRole('button',{name:'保存',exact:true}).click();await dialog.waitFor({state:'detached'})
  const probes=(await api('/api/ping-tasks')).tasks;assert.equal(probes.length,1);assert.equal(probes[0].name,'模块探测');assert(probes[0].nodes.includes(nodes[0].id))
  await page.getByRole('button',{name:'按节点',exact:true}).click();await page.getByRole('row').filter({hasText:'编辑后的节点'}).waitFor()
  // Start with a monitored node, no realm rules, and an empty topology.
  await section('链路','/admin/links')
  assert.deepEqual((await api('/api/links')).nodes, [])
  await page.setViewportSize({width:390,height:844})
  await page.getByRole('button', {name: '添加连线'}).click()
  assert.ok((await page.getByRole('combobox', {name:'起点', exact:true}).innerText()).includes(nodes[0].name))
  await page.getByRole('textbox', {name:'名称', exact:true}).fill('测试落地')
  await page.getByRole('textbox', {name:'IP 或域名', exact:true}).fill('192.0.2.90')
  const port = page.getByRole('spinbutton', {name:'目标 TCP 端口', exact:true})
  const connect = page.getByRole('button', {name:'连接', exact:true})
  assert.equal(await port.inputValue(), '')
  assert.equal(await connect.isDisabled(), true)
  await port.fill('65536')
  assert.equal(await connect.isDisabled(), true)
  assert.equal(await port.getAttribute('aria-invalid'), 'true')
  await page.getByRole('alert').filter({hasText:'65535'}).waitFor()
  await port.fill('2222')
  await connect.click()
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), true, 'the editor fits a narrow viewport')
  const saveTopology = page.getByRole('button', {name:'保存拓扑'})
  await page.route('**/api/links/layout', route => route.fulfill({status:503, contentType:'text/plain; charset=utf-8', body:'模拟保存失败'}), {times:1})
  await saveTopology.click()
  await page.getByRole('alert').filter({hasText:'模拟保存失败'}).waitFor()
  assert.equal((await api('/api/links')).edges.length, 0)
  await page.route('**/api/links/layout', async route => {
    assert.ok((await route.fetch()).ok(), 'the write committed before its reply was lost')
    await route.fulfill({status:503, contentType:'text/plain; charset=utf-8', body:'模拟保存响应丢失'})
  }, {times:1})
  await saveTopology.click()
  await page.getByRole('alert').filter({hasText:'模拟保存响应丢失'}).waitFor()
  const committed = await api('/api/links')
  assert.equal(committed.edges.length, 1)
  await page.getByRole('button', {name: '保存拓扑'}).click()
  await page.getByRole('button', {name: '保存拓扑'}).waitFor({state:'hidden'})
  const snapshot = await context.request.get(base+'/api/links')
  assert.ok(snapshot.ok())
  assert.match(snapshot.headers()['cache-control'], /no-store/)
  const links = await snapshot.json()
  assert.equal(links.edges.length, 1)
  assert.equal(links.rev, committed.rev, 'retrying an already committed write preserves the layout revision')
  const [edge] = links.edges
  assert.deepEqual([edge.auto, edge.from, edge.measurer, edge.target], [false, `n:${nodes[0].id}`, nodes[0].id, '192.0.2.90:2222'])
  assert.ok(edge.probe > 0)
  assert.equal(edge.measurer_online, false)
  await page.getByRole('region', {name:'拓扑详情'}).getByText('等待测量节点上线', {exact:true}).waitFor()
  assert.equal(await page.getByText('TCP 延迟历史').count(), 0, 'hop details carry no history chart')
  await page.reload()
  await page.getByRole('region', {name:'链路拓扑'}).getByText(nodes[0].name, {exact: true}).waitFor()
  await page.getByRole('region', {name:'链路拓扑'}).getByText('测试落地', {exact: true}).waitFor()
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), true, 'the topology scrolls inside its canvas')
  await page.setViewportSize({width:1280,height:900})
  await page.getByRole('button', {name:'编辑拓扑'}).click()
  const sourceCard = page.locator('[data-card]').filter({hasText:nodes[0].name})
  const targetCard = page.locator('[data-card]').filter({hasText:'测试落地'})
  await sourceCard.getByTitle('拖到另一张卡片以连线').dragTo(targetCard)
  const connectionForm = page.getByRole('form', {name:'添加连线'})
  assert.ok((await connectionForm.getByRole('combobox', {name:'终点'}).innerText()).includes('测试落地'))
  assert.equal(await connectionForm.getByRole('spinbutton', {name:'目标 TCP 端口'}).inputValue(), '')
  await connectionForm.getByRole('button', {name:'关闭', exact:true}).click()
  await page.getByRole('button', {name:'取消', exact:true}).click()
  // With a second possible source, the default follows the start node until explicitly overridden.
  const headers = {'Origin':'https://panel.example.com','Sec-Fetch-Site':'same-origin'}
  const second = await context.request.post(base+'/api/nodes', {headers,data:{name:'备用测量节点'}})
  assert.ok(second.ok())
  const backup = (await api('/api/nodes')).nodes.find(n => n.name === '备用测量节点')
  await page.reload()
  await page.getByRole('button', {name:'添加连线',exact:true}).click()
  const form = page.getByRole('form', {name:'添加连线'})
  const start = form.getByRole('combobox', {name:'起点',exact:true})
  const measurer = form.getByRole('combobox', {name:'测量节点',exact:true})
  async function choose(field, value) {
    await field.click()
    await page.getByRole('option', {name:value,exact:true}).click()
  }
  await choose(start, nodes[0].name)
  assert.ok((await measurer.innerText()).includes(nodes[0].name))
  await choose(start, backup.name)
  assert.ok((await measurer.innerText()).includes(backup.name))
  await choose(measurer, nodes[0].name)
  await form.getByRole('button', {name:'跟随起点'}).click()
  assert.ok((await measurer.innerText()).includes(backup.name))
  await form.getByRole('button', {name:'关闭',exact:true}).click()
  const originCard = page.getByRole('region', {name:'链路拓扑'}).getByRole('button', {name:nodes[0].name,exact:true})
  await originCard.focus()
  await page.keyboard.press('Enter')
  await page.getByRole('button', {name:'从此节点连线'}).click()
  assert.ok((await start.innerText()).includes(nodes[0].name))
  assert.ok((await measurer.innerText()).includes(nodes[0].name))
  await form.getByRole('button', {name:'关闭',exact:true}).click()
  await page.getByRole('button', {name:'取消',exact:true}).click()
  const topology = page.getByRole('region', {name:'链路拓扑'})
  const savedEdge = topology.getByRole('button', {name:/手动测量 · 目标端口 2222/})
  const applyMerge = page.getByRole('button', {name:'应用合并',exact:true})
  async function writeLayout(layout) {
    const response = await context.request.put(base+'/api/links/layout', {headers, data:layout})
    assert.ok(response.ok(), await response.text())
    return response.json()
  }
  await page.getByRole('button', {name:'编辑拓扑'}).click()
  await savedEdge.click()
  await page.getByRole('spinbutton', {name:'目标 TCP 端口'}).fill('2223')
  await writeLayout({...links.layout, externals:[...links.layout.externals,
    {id:'parallel', name:'并发添加节点', host:'192.0.2.93', label:'', country:''},
  ]})
  await saveTopology.click()
  await page.getByText('两边的修改可以合并。', {exact:false}).waitFor()
  await applyMerge.click()
  await saveTopology.click()
  await saveTopology.waitFor({state:'hidden'})
  let concurrent = await api('/api/links')
  assert.ok(concurrent.layout.externals.some(n => n.id === 'parallel'))
  assert.equal(concurrent.layout.edges[0].port, 2223)

  await page.getByRole('button', {name:'编辑拓扑'}).click()
  await topology.getByRole('button', {name:/手动测量 · 目标端口 2223/}).click()
  await page.getByRole('spinbutton', {name:'目标 TCP 端口'}).fill('2222')
  await writeLayout({...concurrent.layout, edges:concurrent.layout.edges.map(e => ({...e, port:2224}))})
  await saveTopology.click()
  const comparison = page.getByRole('region', {name:'核对拓扑修改'})
  await comparison.getByText(/:2222/).waitFor()
  await comparison.getByText(/:2224/).waitFor()
  assert.ok(await applyMerge.isDisabled())
  assert.equal((await api('/api/links')).layout.edges[0].port, 2224, 'saving a stale draft leaves a competing update intact')
  await comparison.getByRole('radio', {name:/最新版本/}).check()
  await applyMerge.click()
  assert.ok(await saveTopology.isDisabled(), 'using the latest value needs no write')
  await page.getByRole('button', {name:'取消',exact:true}).click()
  concurrent = await api('/api/links')
  await writeLayout({...links.layout, rev:concurrent.rev})

  await page.reload()
  await page.getByRole('button', {name:'添加连线',exact:true}).click()
  const end = form.getByRole('combobox', {name:'终点',exact:true})
  await choose(start, nodes[0].name)
  await choose(end, '测试落地')
  await form.getByRole('spinbutton', {name:'目标 TCP 端口'}).fill('2544')
  await form.getByRole('button', {name:'连接',exact:true}).click()
  concurrent = await api('/api/links')
  await writeLayout({...concurrent.layout, externals:[], edges:[]})
  await saveTopology.click()
  await comparison.getByText('外部节点 测试落地 已删除，仍有连线引用该节点').waitFor()
  assert.ok(await applyMerge.isDisabled())
  await comparison.getByRole('radio', {name:/恢复外部节点并保留连线/}).check()
  await applyMerge.click()
  await saveTopology.click()
  await saveTopology.waitFor({state:'hidden'})
  concurrent = await api('/api/links')
  assert.equal(concurrent.layout.externals[0].name, '测试落地')
  assert.deepEqual(concurrent.layout.edges.map(e => e.port), [2544], 'restoring the needed endpoint preserves the new edge only')
  const restored = await writeLayout({...links.layout, rev:concurrent.rev})

  await page.reload()
  await page.getByRole('button', {name:'添加连线',exact:true}).click()
  await choose(start, nodes[0].name)
  await choose(end, backup.name)
  await form.getByRole('spinbutton', {name:'目标 TCP 端口'}).fill('8443')
  await form.getByRole('button', {name:'连接',exact:true}).click()
  assert.ok((await context.request.delete(base+'/api/nodes/'+backup.id, {headers})).ok())
  await saveTopology.click()
  await page.getByRole('alert').filter({hasText:'连线的起点或终点已不存在'}).waitFor()
  const withoutBackup = await api('/api/links')
  assert.equal(withoutBackup.rev, restored.rev)
  assert.deepEqual(withoutBackup.layout.edges, restored.layout.edges)
  await page.getByRole('button', {name:'核对最新拓扑',exact:true}).click()
  const invalid = page.getByRole('region', {name:'失效连线'})
  await invalid.getByText(/备用测量节点:8443/).waitFor()
  assert.ok(await saveTopology.isDisabled())
  await invalid.getByRole('button', {name:'移除此连线',exact:true}).click()
  await invalid.waitFor({state:'hidden'})
  await page.getByRole('button', {name:'取消',exact:true}).click()
  // A realm rule still points to its configured host when a named target is edited in the draft.
  const rawHost = 'relay.example.test'
  const rawKey = 'h:' + rawHost
  const rawTarget = {...links.nodes.find(n => n.kind === 'external'), key:rawKey, kind:'target', name:rawHost, address:rawHost}
  const relay = {...links.nodes.find(n => n.kind === 'node'), key:`n:${backup.id}`, id:backup.id, name:'测试中转', address:'192.0.2.92', online:true}
  const entry = {
    ...edge, key:'a:entry', auto:true, listen:8000, to:relay.key, port:8080, target:relay.address+':8080',
    probe:edge.probe+1, state:'ok', last:23, latency:23, loss:0, measurer_online:true,
  }
  const realm = {
    ...edge, key:'a:test', auto:true, listen:8080, from:relay.key, to:rawKey, port:443, target:rawHost+':443',
    measurer:relay.id, measurer_online:true, probe:edge.probe+2, state:'down', last:-1, latency:null, loss:100,
  }
  const reverse = {
    ...edge, key:'m:return', from:edge.to, to:edge.from, port:2200, target:'192.0.2.91:2200',
    probe:edge.probe+3, state:'down', last:25, latency:25, loss:60, measurer_online:true,
  }
  const region = {key:'l:7', kind:'origin', name:'地区起点', country:'', label:'', address:'', services:[]}
  const firstHop = {
    ...edge, key:'p:7:'+relay.id, from:region.key, to:relay.key, name:region.name, port:0,
    probe:null, ping:{task:7, interval:120, linked:true}, measurer_online:false,
  }
  await page.route('**/api/links', route => route.fulfill({
    json:{...links, nodes:[...links.nodes, relay, rawTarget, region], edges:[...links.edges, reverse, entry, realm, firstHop]},
  }))
  const details = page.getByRole('region', {name:'拓扑详情'})
  async function checkRegionHop() {
    const label = page.getByRole('region', {name:'链路拓扑'}).getByRole('button', {name:/地区起点 → 测试中转 · 延迟监控/})
    await label.click()
    await details.getByText(`${nodes[0].name}（代测）`, {exact:true}).waitFor()
    await details.getByText('等待测量节点上线', {exact:true}).waitFor()
    await details.getByText('测量信息', {exact:true}).click()
    await details.getByText('120 秒', {exact:true}).waitFor()
    await details.getByText('10 分钟', {exact:true}).waitFor()
    assert.equal(await details.getByText('实际起点的 TCP 可达性待确认。').count(), 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  async function pickFailedHop() {
    // The topology is the overview; a hop on it opens its own details.
    const failed = page.getByRole('region', {name:'链路拓扑'}).getByRole('button', {name:/realm 转发 · 监听 8080 · 目标端口 443 ·/})
    await failed.click()
    assert.equal(await failed.getAttribute('aria-pressed'), 'true')
    await page.getByRole('heading', {name:`${relay.name} → ${rawHost}`,exact:true}).waitFor()
    await details.getByText('TCP 握手全部失败').first().waitFor()
    await details.getByText('测量信息', {exact:true}).click()
    await details.getByText('20 秒', {exact:true}).waitFor()
    await details.getByText('5 分钟', {exact:true}).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'details fit a narrow viewport')
  }
  async function checkDelegatedHop() {
    const label = page.getByRole('region', {name:'链路拓扑'}).getByRole('button', {name:/手动测量 · 目标端口 2200 ·/})
    const description = await label.getAttribute('aria-label')
    assert.ok(description.includes(`${nodes[0].name} 代测`))
    assert.ok(description.includes('实际链路待确认'))
    assert.match(await label.innerText(), /代测/)
    assert.doesNotMatch(await label.innerText(), /25 ms|不通/)
    await label.click()
    await details.getByText(`${nodes[0].name}（代测）`, {exact:true}).waitFor()
    await details.getByText('TCP 握手失败率偏高', {exact:true}).waitFor()
    await details.getByText('25 ms', {exact:true}).waitFor()
    await details.getByText('60%', {exact:true}).waitFor()
  }
  await page.setViewportSize({width:390,height:844})
  await page.reload()
  await page.getByRole('combobox', {name:'选择线路'}).waitFor()
  await checkRegionHop()
  await pickFailedHop()
  await page.getByRole('combobox', {name:'选择线路'}).selectOption({index:1})
  await details.waitFor({state:'hidden'})
  await page.getByRole('button', {name:'完整拓扑',exact:true}).click()
  await topology.locator('[data-card]').first().waitFor()
  await page.getByRole('button', {name:'按线路查看'}).click()
  await page.getByRole('button', {name:'1 段异常',exact:true}).click()
  await details.getByText('TCP 握手全部失败').first().waitFor()
  await page.setViewportSize({width:1280,height:900})
  await topology.getByRole('button', {name:'地区起点',exact:true}).click()
  const routeButton = page.getByRole('region', {name:'关联线路'}).getByRole('button', {name:/第 2 跳异常/})
  await routeButton.click()
  assert.equal(await routeButton.getAttribute('aria-pressed'), 'true')
  for (const port of [2222, 2200]) {
    const label = page.getByRole('region', {name:'链路拓扑'}).getByRole('button', {name:new RegExp('手动测量 · 目标端口 ' + port + ' ·')})
    await label.click()
    assert.equal(await label.getAttribute('aria-pressed'), 'true')
  }
  await checkDelegatedHop()
  await page.getByRole('button', {name:'关闭',exact:true}).click()
  await details.waitFor({state:'hidden'})
  await page.getByRole('button', {name:'编辑拓扑'}).click()
  const rawCard = page.locator('[data-card]').getByRole('button', {name:rawHost,exact:true})
  await rawCard.click()
  await page.getByRole('button', {name:'命名为外部节点'}).click()
  await page.getByRole('textbox', {name:'名称',exact:true}).fill('已命名的转发目标')
  assert.equal(await rawCard.count(), 0)
  const realmLabel = page.getByRole('button', {name:/realm 转发.*目标端口 443/})
  assert.ok((await realmLabel.getAttribute('aria-label')).includes('已命名的转发目标'))
  await page.getByRole('textbox', {name:'IP 或域名',exact:true}).fill('next.example.test')
  await rawCard.waitFor()
  assert.ok((await realmLabel.getAttribute('aria-label')).includes(rawHost))
  await page.getByRole('button', {name:'取消',exact:true}).click()
  await page.setViewportSize({width:390,height:844})
  await page.goto(base + '/links')
  await checkRegionHop()
  await pickFailedHop()
  await page.setViewportSize({width:1280,height:900})
  const landingCard = page.getByRole('region', {name:'链路拓扑'}).getByRole('button', {name:'测试落地', exact:true})
  await landingCard.focus()
  await page.keyboard.press('Enter')
  await details.getByRole('heading', {name:'测试落地'}).waitFor()
  await checkDelegatedHop()
  // A shared relay can carry four ports to different destinations.
  await page.unroute('**/api/links')
  const sites = ['Orange-新加坡','Po0-广州','RFC-香港','Halo-新加坡','Legend-新加坡','Datawave','澳门']
    .map((name,i) => ({...relay, id:101+i, key:`n:${101+i}`, name, country:['SG','CN','HK','SG','SG','SG','MO'][i]}))
  const forward = (from,to,listen,port,latency) => ({
    ...entry, key:`a:${from}:${listen}`, from:sites[from].key, to:sites[to].key, measurer:sites[from].id,
    listen, port, latency, last:latency, target:`192.0.2.${to+1}:${port}`, service:null, issue:null,
  })
  const branches = [0,1,2,3].flatMap(i => [
    forward(1,2,10001+i,20001+i,7), forward(2,3+i,20001+i,443,[31,31,32,0][i]),
  ])
  const starts = [0,1].map(i => ({...firstHop, key:`p:7:${sites[i].id}`, to:sites[i].key, measurer:101,
    measurer_online:true, state:'ok', latency:i ? 25 : 125, loss:0}))
  await page.route('**/api/links', route => route.fulfill({json:{
    ...links, layout:{...links.layout,positions:{}}, nodes:[region,...sites], edges:[...starts,forward(0,3,8080,443,1),...branches],
  }}))
  for (const url of ['/links','/admin/links']) {
    await page.goto(base+url)
    await topology.getByRole('button',{name:region.name,exact:true}).click()
    const routes = page.getByRole('region',{name:'关联线路'})
    assert.equal(await routes.getByRole('button').count(),5)
    const branch = routes.getByRole('button',{name:/Legend-新加坡/})
    assert.match(await branch.innerText(), /代测.*63 ms/s)
    assert.doesNotMatch(await branch.innerText(), /端口/)
    await branch.click()
    assert.match(await branch.innerText(), /10002 → 20002/)
    for (const name of ['Orange-新加坡','Legend-新加坡']) {
      const lines = await topology.getByText(name,{exact:true}).evaluate(el => el.offsetHeight/parseFloat(getComputedStyle(el).lineHeight))
      assert.equal(lines,1, name)
    }
    await topology.getByRole('button',{name:/Po0-广州 → RFC-香港/}).click()
    const table = details.getByRole('table',{name:'端口测量'})
    assert.equal(await table.getByRole('button').count(),4)
    await table.getByRole('button',{name:/监听 10003 · 目标端口 20003/}).click()
    await table.getByText('测量信息',{exact:true}).waitFor()
    await table.getByRole('button',{name:/监听 10004 · 目标端口 20004/}).click()
    assert.equal(await table.getByText('测量信息',{exact:true}).count(),1)
    await page.setViewportSize({width:320,height:720})
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth))
    await page.setViewportSize({width:1280,height:900})
  }
  await page.unroute('**/api/links')
  await page.goto(base + '/admin/links')
  await section('通知','/admin/notify');await page.getByRole('heading',{name:'通知渠道',exact:true}).waitFor()
  assert.equal(await field(page,'端口流量阈值（%）').inputValue(),'50,80,100')
  await field(page,'离线宽限期（分钟）').fill('5');await field(page,'端口流量阈值（%）').fill('90, 60')
  await page.getByRole('button',{name:'保存事件设置',exact:true}).click()
  await page.waitForFunction(async()=>{const s=await(await fetch('/api/settings')).json();return Number(s.notify_grace)===5&&s.notify_pm_thresholds==='60,90,100'})
  const latencyCard=page.locator('div[data-slot="card"]').filter({has:page.getByRole('heading',{name:'延迟通知',exact:true})})
  await latencyCard.getByLabel('编辑后的节点').check();await latencyCard.getByRole('button',{name:'保存',exact:true}).click()
  await page.waitForFunction(async(id)=>(await(await fetch('/api/settings')).json()).notify_latency_nodes===String(id),nodes[0].id)
  assert(!(await api('/api/nodes')).nodes[0].notify,'latency choice leaves offline alerts alone')
  await section('设置','/admin/settings');await field(page,'站点名称').fill('模块化后台')
  await page.getByLabel('Hub 时区',{exact:true}).fill('Asia/Kathmandu')
  await page.getByRole('button',{name:'保存站点设置',exact:true}).click()
  await page.waitForFunction(async()=>{const s=await(await fetch('/api/settings')).json();return s.site_name==='模块化后台'&&s.timezone==='Asia/Kathmandu'&&s.timezone_offset===20700})
  await section('安全','/admin/security');await page.getByRole('heading',{name:'GitHub 单点登录',exact:true}).waitFor()
  await page.getByRole('heading',{name:'登录会话',exact:true}).waitFor();await page.getByText('当前设备',{exact:true}).waitFor()
  await section('数据','/admin/data');await page.getByRole('heading',{name:'数据库',exact:true}).waitFor()
  await page.getByRole('heading',{name:'备份',exact:true}).waitFor()
  await section('主题','/admin/themes');await page.getByRole('heading',{name:'安装主题',exact:true}).waitFor()
  // A bound node on an older component is listed with the command to run on it.
  const managementRoute=route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({enabled:true,site:'https://panel.example.com',bound:1,outdated:[nodes[0].id],offline:[nodes[0].id]})})
  await page.route('**/api/management',managementRoute)
  await section('更新','/admin/update');await page.getByRole('heading',{name:'后台',exact:true}).waitFor()
  // A development hub carries no agent, and says so instead of offering a command that would fail.
  await page.getByText('此后台构建不含 agent',{exact:true}).waitFor()
  await page.getByRole('heading',{name:'管理组件',exact:true}).waitFor();await page.getByText('1 台待升级',{exact:true}).waitFor();await page.locator('[title="管理组件未连接"]').waitFor()
  await page.getByText('sudo python3 /opt/node-manager/install.py upgrade',{exact:true}).waitFor();await page.getByText(nodes[0].name,{exact:true}).waitFor()
  await page.unroute('**/api/management',managementRoute)
  await section('服务管理','/admin/manage');await page.getByRole('heading',{name:'节点服务管理',exact:true}).waitFor()
  await page.getByTestId(`node-card-${nodes[0].id}`).waitFor()
  await section('节点','/admin/nodes');await page.reload()
  await page.getByRole('row').filter({hasText:'编辑后的节点'}).waitFor()
  await page.getByRole('row').filter({hasText:'编辑后的节点'}).getByRole('button',{name:'删除节点',exact:true}).click()
  await page.getByRole('dialog').getByRole('button',{name:'删除节点',exact:true}).click()
  await page.waitForFunction(async()=>(await(await fetch('/api/nodes')).json()).nodes.length===0)
  await section('链路','/admin/links')
  await page.getByRole('link', {name:'前往节点页'}).click()
  await page.waitForURL(base + '/admin/nodes')
  const privateTab = await context.newPage()
  await privateTab.clock.install()
  await privateTab.goto(base + '/links')
  const privateCanvas = privateTab.getByRole('region', {name:'链路拓扑'})
  await privateCanvas.waitFor()
  await page.getByTitle('退出登录',{exact:true}).click();await page.waitForURL(base+'/')
  assert.equal((await api('/api/me')).authed,false)
  await privateTab.clock.fastForward(30_001)
  await privateTab.getByText('登录后可查看链路。', {exact:false}).waitFor()
  assert.equal(await privateCanvas.count(), 0, 'session expiry clears the previously loaded topology')
  await privateTab.close()
  await page.goto(base+'/admin/nodes');await page.getByLabel('应急密码').waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS admin modules: real login/logout, node create/edit/search/billing/delete, traffic history scope and refresh, probe creation/node view, TCP link validation/save retry, source selection, external-target drafts, two-hop diagnosis on admin and theme, notification and general settings saves, security/session/data/themes/update/service routes and node-page reload; no browser errors')
} finally {
  if(browser)await browser.close()
  hub.kill('SIGTERM');if(hub.exitCode===null)await new Promise(resolve=>hub.once('exit',resolve))
  await rm(directory,{recursive:true,force:true})
}

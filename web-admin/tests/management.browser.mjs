// Opt-in browser acceptance against a disposable real hub. No test data enters live VPS databases.
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const require = createRequire(process.env.PLAYWRIGHT_PACKAGE ?? import.meta.url)
const { chromium } = require('playwright')
const binary=process.argv[2]
if (!binary) throw new Error('Usage: node management.browser.mjs /path/to/host-native/monitor-hub')
const directory=await mkdtemp(path.join(os.tmpdir(),'nm-browser-'))
const base='http://127.0.0.1:19917'
const hub=spawn(binary,['--listen','127.0.0.1:19917','--db',directory+'/hub.db','--themes',directory+'/themes','--site','https://panel.example.com'])
let logs='';hub.stdout.on('data',d=>logs+=d);hub.stderr.on('data',d=>logs+=d)
let browser
try {
  let password
  for(let i=0;i<100;i++) {password=logs.match(/Emergency password: ([^\r\n]+)/)?.[1].trim();if(password)break;if(hub.exitCode!==null)throw new Error('Test hub exited');await new Promise(r=>setTimeout(r,100))}
  assert(password)
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BINARY?{executablePath:process.env.CHROME_BINARY}:{})})
  const context=await browser.newContext({viewport:{width:1280,height:900}})
  const page=await context.newPage();const downloads=[];page.on('download',download=>downloads.push(download.suggestedFilename()));const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',message=>{if(/invalid form control.*not focusable|Content Security Policy/i.test(message.text()))errors.push(message.text())})
  await page.goto(base+'/admin/manage')
  await page.getByLabel('应急密码').fill(password)
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await page.waitForURL('**/admin/nodes')
  await page.goto(base+'/admin/manage')
  await page.getByRole('heading',{name:'节点服务管理'}).waitFor()
  async function api(route,data,method=data===undefined?'GET':'POST') {
    const response=await context.request.fetch(base+route,{method,data,headers:{Origin:base,'Sec-Fetch-Site':'same-origin'}})
    assert(response.ok(),`${route}: HTTP ${response.status()}`)
    return response.json()
  }
  const {id}=await api('/api/nodes',{name:'表单验收',public:false})
  await api(`/api/nodes/${id}`,{ipv4_pin:'203.0.113.42'},'PUT')
  await api('/api/management',{enabled:true})
  await page.reload()
  const unboundCard=page.getByTestId(`node-card-${id}`)
  // The selected unbound node offers 接入管理 in place of its modules.
  const enrollEntry=page.getByTestId(`node-manage-${id}`)
  await unboundCard.waitFor();await enrollEntry.waitFor()
  assert(!await page.getByTestId('node-detail').isVisible(),'unbound nodes must not show a default Snell panel')
  await enrollEntry.click()
  const enrollmentPanel=page.getByTestId('node-management-panel')
  await enrollmentPanel.getByRole('button',{name:'安装并接入此节点',exact:true}).waitFor()
  await enrollmentPanel.getByRole('button',{name:'安装并接入此节点',exact:true}).click()
  const enrollCommand=await enrollmentPanel.locator('pre').textContent()
  assert.match(enrollCommand,new RegExp(`^curl -fsS 'https://panel\\.example\\.com/management-files/enroll\\.sh' \\| sh -s -- [0-9a-f]{64}$`),enrollCommand)
  // The entry toggles: a second click closes node management.
  await enrollEntry.click()
  await enrollmentPanel.waitFor({state:'detached'})
  await enrollEntry.click();await enrollmentPanel.waitFor()
  await enrollmentPanel.getByRole('button',{name:'收起',exact:true}).click()
  await enrollmentPanel.waitFor({state:'detached'})
  assert(!await page.getByTestId('node-detail').isVisible(),'closing enrollment must not reveal Snell for an unbound node')
  // With the command shown, the binding is picked up without a manual refresh.
  const statusFilter=name=>page.getByRole('group',{name:'按接入状态筛选'}).getByRole('button',{name:new RegExp('^'+name)})
  await statusFilter('未接入').click()
  await enrollEntry.click()
  await enrollmentPanel.getByRole('button',{name:'安装并接入此节点',exact:true}).click();await enrollmentPanel.locator('pre').waitFor()
  // A command waiting to be run keeps its panel, and the watch for the report, across lists.
  await statusFilter('已接入').click();await page.waitForTimeout(300);assert.equal(await enrollmentPanel.locator('pre').count(),1);await statusFilter('未接入').click()
  const enrollment=await api(`/api/management/${id}/enrollment`,{})
  const credential='c'.repeat(64)
  await api('/api/management-agent/v1/enroll',{enrollment:enrollment.enrollment,credential,boot_id:''})
  const empty={installed:true,resources:[],revision:'a'.repeat(64),blocked:false,runtime:{},core:{version:'6.0.0',sha256:'a'.repeat(64),previous_version:'5.0.0',candidates:['6.1.0']}}
  const snapshot={...empty,modules:{sb:{...empty},fw:{...empty},pm:{...empty,core:{candidates:[]}}}}
  async function poll(result=null,identity=credential) {
    const response=await context.request.post(base+'/api/management-agent/v1/poll',{data:{snapshot,result},headers:{Authorization:'Bearer '+identity,'X-Node-Manager-Protocol':'1','X-Node-Manager-Linked-Delete':'1'}})
    assert(response.ok(),`poll: HTTP ${response.status()} ${await response.text()}`);return response.json()
  }
  await page.evaluate(()=>{const scroll=Element.prototype.scrollIntoView;Element.prototype.scrollIntoView=function(...options){window.followedNode={row:this.id,filter:document.querySelector('[aria-label="按接入状态筛选"] button[aria-pressed="true"]')?.textContent};return scroll.apply(this,options)}})
  await poll()
  await page.getByTestId(`node-module-${id}-snell`).waitFor({timeout:12000});await enrollmentPanel.locator('pre').waitFor({state:'detached'})
  // Enrolling moves the list to 已接入 once; choosing 未接入 afterwards is left alone.
  await page.waitForFunction(()=>document.querySelector('[aria-label="按接入状态筛选"] button[aria-pressed="true"]')?.textContent.startsWith('已接入'))
  await page.waitForFunction(row=>window.followedNode?.row===row&&window.followedNode.filter.startsWith('已接入'),`node-row-${id}`,{timeout:3000})
  await statusFilter('未接入').click();await page.waitForTimeout(2500);assert.equal(await statusFilter('未接入').getAttribute('aria-pressed'),'true')
  await page.reload()
  const instances=page.getByTestId('instance-config'),detail=page.getByTestId('node-detail')
  const editor=page.getByTestId('service-instance-editor'),pmEditor=page.getByTestId('pm-policy-editor')
  const nodePanel=page.getByTestId('node-management-panel')
  let expectedBeforeUnload=false,unloadPrompts=0
  page.on('dialog',async dialog=>{if(dialog.type()==='beforeunload'&&expectedBeforeUnload)unloadPrompts++;else errors.push('unexpected native dialog: '+dialog.type());await dialog.dismiss()})
  await context.grantPermissions(['clipboard-read','clipboard-write'])
  let reads=0
  page.on('request',request=>{if(request.method()==='GET'&&/^\/api\/management(?:\/\d+)?$/.test(new URL(request.url()).pathname))reads++})
  async function refresh(){
    // A read the test aborts ends in requestfailed rather than a response.
    const nodeRead=request=>request.method()==='GET'&&/\/api\/management\/\d+$/.test(new URL(request.url()).pathname)
    const read=Promise.race([page.waitForEvent('requestfinished',nodeRead),page.waitForEvent('requestfailed',nodeRead)])
    await page.getByRole('button',{name:'刷新此节点',exact:true}).click();await read
  }
  async function select(module,node=id){
    // Only a module that is not selected yet is clicked.
    const entry=page.getByTestId(`node-module-${node}-${module}`)
    if(await entry.getAttribute('aria-pressed')!=='true')await entry.click()
    await page.waitForFunction(({node,module})=>document.querySelector(`[data-testid="node-module-${node}-${module}"]`)?.getAttribute('aria-pressed')==='true',{node,module})
  }
  const decision=()=>page.getByTestId('service-confirmation')
  async function accept(label){await (label?decision().getByRole('button',{name:label,exact:true}):decision().getByRole('button').filter({hasNotText:'取消操作'})).click()}
  async function submit(button){
    const posted=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/operations'))
    await button.click();await accept();const response=await posted;assert(response.ok(),await response.text());return (await poll()).task
  }
  async function finish(task){await poll({id:task.request.id,status:'succeeded',message:'fixture applied'});await refresh()}
  async function fits(){assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'page has horizontal overflow')}
  // The workspace opens on the selected node's Snell.
  await instances.getByRole('button',{name:'新增实例',exact:true}).waitFor()
  assert.equal(await page.getByTestId(`node-module-${id}-snell`).getAttribute('aria-pressed'),'true')
  // The card shows the address the node page shows, here the pinned one, and search finds it.
  await page.getByTestId(`node-card-${id}`).getByText('203.0.113.42').waitFor()
  await page.getByLabel('搜索服务器').fill('203.0.113.42');await page.getByTestId(`node-card-${id}`).waitFor()
  await page.getByLabel('搜索服务器').fill('不存在的节点');await page.getByTestId(`node-card-${id}`).waitFor()
  assert(await detail.isVisible(),'a search must not hide the expanded node');await page.getByLabel('搜索服务器').fill('')
  assert.equal(await page.getByRole('dialog').count(),0)
  await page.getByTestId(`node-manage-${id}`).click()
  await nodePanel.waitFor();assert.equal(await nodePanel.getByTestId('core-maintenance').count(),0)
  await nodePanel.locator('summary').filter({hasText:'紧急撤销授权'}).click()
  await nodePanel.getByRole('button',{name:'撤销管理绑定',exact:true}).waitFor()
  await nodePanel.getByRole('button',{name:'收起',exact:true}).click();await nodePanel.waitFor({state:'detached'})

  const add=instances.getByRole('button',{name:'新增实例',exact:true})
  await add.click();await editor.getByLabel('监听端口',{exact:true}).fill('12345')
  assert.equal(await editor.locator('input:visible:not([type=checkbox])').count(),2,'Snell must only expose name and port; the client port stays folded')
  assert(!await editor.getByLabel(/同时启用流量统计/).isChecked(),'adding PM is off by default')
  await editor.getByLabel('监听端口',{exact:true}).fill('443');assert(await editor.getByLabel(/同时启用流量统计/).isDisabled());await editor.getByText('（只统计 1024 以上的端口）').waitFor()
  await editor.getByLabel('监听端口',{exact:true}).fill('12345')
  assert.equal(await editor.getByText('高级配置',{exact:true}).count(),0)
  await editor.getByRole('button',{name:'取消',exact:true}).click();await decision().getByRole('button',{name:'取消操作',exact:true}).click()
  assert.equal(await editor.getByLabel('监听端口',{exact:true}).inputValue(),'12345')
  await editor.getByRole('button',{name:'取消',exact:true}).click();await accept('放弃修改');await editor.waitFor({state:'detached'})
  await add.click();await editor.getByLabel('监听端口',{exact:true}).fill('12345')
  let task=await submit(editor.getByRole('button',{name:'保存并应用',exact:true}))
  assert.equal(task.request.intent,'create');assert.equal(task.request.payload.name,'12345');assert.equal(task.request.payload.public_port,12345);assert.equal(task.request.payload.psk,'')
  const savedSnell={...task.request.payload,psk:'s'.repeat(32)}
  // While it runs, its module entry says 执行中, the node name gets no extra tag and the configuration has one line about it.
  await page.getByTestId(`node-module-${id}-snell`).getByText('执行中',{exact:true}).waitFor()
  assert.equal(await page.getByTestId(`node-card-${id}`).getByText('操作待确认').count(),0)
  await editor.getByText('操作已提交，正在确认结果。',{exact:true}).waitFor()
  assert.equal(await instances.getByText(/节点有待完成操作/).count(),0)
  snapshot.resources=[savedSnell];snapshot.runtime={'12345':'active'};snapshot.revision='b'.repeat(64);await finish(task)
  snapshot.resources.push({...savedSnell,name:'Other Snell',port:12346,public_port:12346,host:'other-snell.example.com',psk:'o'.repeat(32)})
  snapshot.runtime['12346']='active';snapshot.revision='c'.repeat(64);await poll();await refresh()
  const first=instances.getByTestId('instance-12345'),secondSnell=instances.getByTestId('instance-12346')
  assert(await instances.getByTestId('core-maintenance').evaluate(element=>!!(element.compareDocumentPosition(document.querySelector('[data-testid="instance-12345"]'))&Node.DOCUMENT_POSITION_FOLLOWING)),'core maintenance must precede instance rows')
  await first.getByRole('button',{name:'删除',exact:true}).click()
  assert((await decision().textContent()).includes('12345'),'delete confirmation names its instance')
  await decision().getByRole('button',{name:'取消操作',exact:true}).click()
  await page.waitForFunction(()=>document.activeElement?.textContent==='删除')
  await first.getByRole('button',{name:'编辑',exact:true}).click()
  await editor.getByLabel('名称（可选）',{exact:true}).fill('Confirmed edit')
  let uncertainId,uncertainPosts=0
  const operationRoute=`**/api/management/${id}/operations`
  await page.route(operationRoute,async route=>{
    uncertainPosts++;uncertainId=route.request().postDataJSON().id
    const response=await route.fetch();assert(response.ok())
    await route.abort('connectionreset')
  })
  await editor.getByRole('button',{name:'保存并应用',exact:true}).click();await accept('确认应用')
  await page.getByTestId(`node-module-${id}-snell`).getByText('执行中',{exact:true}).waitFor()
  assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'Confirmed edit')
  assert(await editor.getByRole('button',{name:'保存并应用',exact:true}).isDisabled())
  assert.equal(await editor.getByText(/^操作失败/).count(),0)
  task=(await poll()).task;assert.equal(task.request.id,uncertainId)
  snapshot.resources[0]={...savedSnell,...task.request.payload,psk:savedSnell.psk}
  snapshot.revision='d'.repeat(64);await finish(task)
  assert.equal(uncertainPosts,1,'uncertain requests must never be resubmitted automatically')
  await page.unroute(operationRoute)
  await editor.waitFor({state:'detached'})
  assert(await add.isEnabled(),'confirmed success must release the uncertain-operation lock')
  // A request lost before reaching the Hub remains recoverable with its original id.
  await first.getByRole('button',{name:'编辑',exact:true}).click()
  await editor.getByLabel('名称（可选）',{exact:true}).fill('Recovered request')
  let missingRequest
  await page.route(operationRoute,async route=>{missingRequest=route.request().postDataJSON();await route.abort('connectionreset')})
  await editor.getByRole('button',{name:'保存并应用',exact:true}).click();await accept('确认应用')
  await page.getByText('请求结果未确认。',{exact:true}).waitFor()
  assert(await editor.getByRole('button',{name:'保存并应用',exact:true}).isDisabled())
  await page.unroute(operationRoute)
  // Leaving the module asks to discard the draft.
  await page.getByTestId(`node-module-${id}-sb`).click();await accept('放弃修改');await select('sb')
  await instances.getByRole('button',{name:'新增实例',exact:true}).waitFor()
  assert(await instances.getByRole('button',{name:'新增实例',exact:true}).isDisabled(),'uncertain request locks all modules on its node')
  await page.getByTestId(`node-manage-${id}`).click()
  assert(await nodePanel.getByRole('button',{name:'全部卸载此节点',exact:true}).isDisabled())
  const retried=page.waitForRequest(request=>request.method()==='POST'&&request.url().endsWith('/operations'))
  await page.getByRole('button',{name:'按原请求重试',exact:true}).click()
  assert.deepEqual((await retried).postDataJSON(),missingRequest,'manual recovery must reuse the complete original request')
  await page.getByText('请求结果未确认。',{exact:true}).waitFor({state:'detached'})
  task=(await poll()).task;assert.equal(task.request.id,missingRequest.id)
  snapshot.resources[0]={...savedSnell,...task.request.payload,psk:savedSnell.psk};snapshot.revision='e'.repeat(64);await finish(task)
  await nodePanel.getByRole('button',{name:'收起',exact:true}).click();await select('snell')
  await first.getByRole('button',{name:'编辑',exact:true}).click()
  await editor.getByLabel('名称（可选）',{exact:true}).fill('Rejected retry draft')
  await page.route(operationRoute,route=>route.abort('connectionreset'))
  await editor.getByRole('button',{name:'保存并应用',exact:true}).click();await accept('确认应用')
  await page.getByText('请求结果未确认。',{exact:true}).waitFor()
  await page.unroute(operationRoute)
  snapshot.revision='f'.repeat(64);await poll()
  await page.getByRole('button',{name:'按原请求重试',exact:true}).click()
  await instances.getByText(/本次重试被拒绝，未查到原请求/).waitFor()
  await page.getByText('请求结果未确认。',{exact:true}).waitFor({state:'detached'})
  assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'Rejected retry draft')
  await editor.getByRole('button',{name:'取消',exact:true}).click();await accept('放弃修改')
  assert(await add.isEnabled(),'rejected retry plus a successful lookup must not permanently lock the node')
  assert.equal(await instances.getByText(/操作已提交/).count(),0,'a rejected retry without a stored task must not be described as submitted')
  await first.getByRole('button',{name:'编辑',exact:true}).click();assert.equal(await editor.getByLabel('监听端口',{exact:true}).inputValue(),'12345')
  // An untouched draft gives way to another row's without asking.
  await secondSnell.getByRole('button',{name:'编辑',exact:true}).click();assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'Other Snell')
  assert.equal(await first.getByTestId('service-instance-editor').count(),0)
  await secondSnell.getByRole('button',{name:'收起编辑',exact:true}).click();await editor.waitFor({state:'detached'})
  // 更换密钥 sends only a flag on an update: the node draws the key, and the confirmation warns about old clients.
  await secondSnell.getByRole('button',{name:'编辑',exact:true}).click();const rotate=editor.getByLabel(/更换密钥/);assert.equal(await rotate.isChecked(),false)
  await rotate.check();await editor.getByRole('button',{name:'保存并应用',exact:true}).click();assert.match(await decision().textContent(),/将更换密钥，旧的客户端配置随即失效/);await accept('取消操作')
  task=await submit(editor.getByRole('button',{name:'保存并应用',exact:true}))
  assert.equal(task.request.intent,'update');assert.equal(task.request.payload.rotate,true);assert.equal(task.request.payload.psk,'')
  snapshot.resources[1]={...snapshot.resources[1],psk:'r'.repeat(32)};snapshot.revision='9'.repeat(64);await finish(task);await editor.waitFor({state:'detached'})
  await first.getByRole('button',{name:'详情',exact:true}).click()
  const configuration=page.getByTestId('client-configuration')
  await configuration.waitFor();assert.equal(await configuration.getByRole('button').count(),1);assert.equal(await configuration.locator('p,h3').count(),0);await configuration.getByText('客户端配置 / 分享链接',{exact:true}).waitFor()
  assert.match(await configuration.getByLabel('客户端配置内容').textContent(),/203\.0\.113\.42/)
  assert.equal((await configuration.textContent()).includes('other-snell.example.com'),false)
  await configuration.getByRole('button',{name:'复制',exact:true}).click();await configuration.getByRole('button',{name:'已复制',exact:true}).waitFor()
  assert.equal(await first.getByTestId('client-configuration').count(),1,'the configuration opens under its own row')
  await first.getByRole('button',{name:'收起详情',exact:true}).click();await configuration.waitFor({state:'detached'})

  let releaseExport,exportStarted
  const exportGate=new Promise(resolve=>releaseExport=resolve),started=new Promise(resolve=>exportStarted=resolve)
  const exportRoute=`**/api/management/${id}/export?*`
  await page.route(exportRoute,async route=>{const response=await route.fetch();exportStarted();await exportGate;await route.fulfill({response})})
  await first.getByRole('button',{name:'详情',exact:true}).click();await started;await select('sb');releaseExport();await page.unroute(exportRoute,{behavior:'wait'})
  assert.equal(await page.getByTestId('client-configuration').count(),0,'late export leaked across modules')
  await instances.getByRole('button',{name:'新增实例',exact:true}).click()
  await editor.getByLabel('监听端口',{exact:true}).fill('34567');await editor.getByLabel('SNI 地址',{exact:true}).fill('www.microsoft.com')
  task=await submit(editor.getByRole('button',{name:'保存并应用',exact:true}));assert.equal(task.request.payload.name,'34567')
  const reality={...task.request.payload,uuid:'11111111-1111-4111-8111-111111111111',private_key:Buffer.alloc(32,2).toString('base64url'),public_key:Buffer.alloc(32,1).toString('base64url'),short_id:'1234abcd'}
  snapshot.modules.sb.resources=[reality];snapshot.modules.sb.runtime={'34567':'active'};snapshot.modules.sb.revision='b'.repeat(64);await finish(task)
  const realityRow=instances.getByTestId('instance-34567')
  await realityRow.getByText('运行中',{exact:true}).waitFor();assert.equal(await realityRow.getByText('www.microsoft.com',{exact:true}).count(),0)
  await realityRow.getByRole('button',{name:'详情',exact:true}).click();assert.match(await configuration.getByLabel('客户端配置内容').textContent(),/^vless:\/\//)
  assert(!(await configuration.getByLabel('客户端配置内容').textContent()).includes(reality.private_key))
  await realityRow.getByRole('button',{name:'收起详情',exact:true}).click();await configuration.waitFor({state:'detached'})
  await instances.getByRole('button',{name:'新增实例',exact:true}).click()
  await editor.getByLabel('协议',{exact:true}).selectOption('ss2022');assert.equal(await editor.getByLabel('SNI 地址',{exact:true}).count(),0)
  await editor.getByLabel('监听端口',{exact:true}).fill('34568')
  // A NAT-mapped client port is folded away by default and follows the listen port until changed.
  await editor.getByText('客户端地址与端口',{exact:true}).click();assert.equal(await editor.getByLabel('客户端访问端口',{exact:true}).inputValue(),'34568')
  await editor.getByLabel('客户端访问端口',{exact:true}).fill('44568')
  task=await submit(editor.getByRole('button',{name:'保存并应用',exact:true}));assert.equal(task.request.payload.sni,'');assert.equal(task.request.payload.public_port,44568)
  snapshot.modules.sb.resources.push({...task.request.payload,psk:'AQEBAQEBAQEBAQEBAQEBAQ=='});snapshot.modules.sb.runtime['34568']='active';snapshot.modules.sb.revision='c'.repeat(64);await finish(task)
  const ssRow=instances.getByTestId('instance-34568')
  // Named by its port; the port badge shows the NAT mapping.
  await ssRow.getByText('34568',{exact:true}).waitFor();await ssRow.getByText('公网 44568 → 34568',{exact:true}).waitFor()
  await realityRow.getByRole('button',{name:'编辑',exact:true}).click();assert.equal(await editor.getByLabel('SNI 地址',{exact:true}).inputValue(),'www.microsoft.com')
  await realityRow.getByRole('button',{name:'收起编辑',exact:true}).click();await editor.waitFor({state:'detached'})
  await ssRow.getByRole('button',{name:'编辑',exact:true}).click();assert.equal(await editor.getByLabel('SNI 地址',{exact:true}).count(),0)
  await ssRow.getByRole('button',{name:'收起编辑',exact:true}).click();await editor.waitFor({state:'detached'});await ssRow.getByRole('button',{name:'详情',exact:true}).click()
  assert.match(await configuration.getByLabel('客户端配置内容').textContent(),/^ss:\/\/2022-blake3-aes-128-gcm:/)
  await ssRow.getByRole('button',{name:'收起详情',exact:true}).click();await configuration.waitFor({state:'detached'})

  await select('fw');await instances.getByRole('button',{name:'新增转发规则',exact:true}).click()
  await editor.getByLabel('监听端口',{exact:true}).fill('23456')
  const forwardTarget=editor.getByLabel('目标地址（域名或 IPv4）',{exact:true})
  const fillTarget=editor.getByLabel('从受管实例填入目标')
  const localTarget=fillTarget.locator('option').filter({hasText:'127.0.0.1:12346'})
  await fillTarget.selectOption({label:await localTarget.textContent()})
  assert.equal(await forwardTarget.inputValue(),'127.0.0.1')
  assert.equal(await editor.getByLabel('目标端口',{exact:true}).inputValue(),'12346')
  await editor.getByLabel('目标端口',{exact:true}).fill('23456')
  await forwardTarget.fill('https://relay.example.com')
  const rejected=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/operations'))
  await editor.getByRole('button',{name:'保存并应用',exact:true}).click();await accept();assert.equal((await rejected).status(),400)
  assert.equal(await forwardTarget.inputValue(),'https://relay.example.com')
  await forwardTarget.fill('relay.example.com');task=await submit(editor.getByRole('button',{name:'保存并应用',exact:true}))
  assert.equal(task.request.payload.target_host,'relay.example.com')
  snapshot.modules.fw.resources=[task.request.payload];snapshot.modules.fw.runtime={'23456':'active'};await finish(task)
  await instances.getByTestId('instance-23456').getByText(/relay\.example\.com:/).waitFor()

  const savedPolicies=snapshot.modules.pm.resources
  snapshot.modules.pm.resources=[snapshot,...Object.values(snapshot.modules).filter(view=>view!==snapshot.modules.pm)].flatMap(view=>view.resources.filter(resource=>resource.port>=1024&&view.runtime[resource.port]==='active').map(resource=>({name:resource.name,port:resource.port,quota_gb:0,quota_mode:'in_out',reset_day:0,expiry_date:'',egress_mbps:0})))
  await poll();await select('pm');await refresh()
  await instances.getByText('所有可用端口均已添加流量统计规则。',{exact:true}).waitFor()
  assert(await instances.getByRole('button',{name:'新增流量统计规则',exact:true}).isDisabled())
  snapshot.modules.pm.resources=savedPolicies
  snapshot.modules.pm.installed=false;await poll();await select('pm');await refresh()
  task=await submit(instances.getByRole('button',{name:'启用流量统计',exact:true}));assert.equal(task.request.action,'install')
  snapshot.modules.pm.installed=true;await finish(task)
  // The node-level whitelist is offered only when its management component supports it.
  const provinceWhitelist=instances.getByTestId('pm-province-whitelist')
  const provinceEditor=provinceWhitelist.getByTestId('pm-province-editor')
  const configureProvinces=provinceWhitelist.getByRole('button',{name:'设置省级白名单',exact:true})
  await provinceWhitelist.getByText('升级节点管理组件后可设置。',{exact:true}).waitFor()
  assert.equal(await configureProvinces.count(),0)
  snapshot.modules.pm.provinces=['广东省'];snapshot.modules.pm.access_provinces=[]
  await poll();await refresh()
  await provinceWhitelist.getByText('连接限制未启用',{exact:true}).waitFor()
  await provinceWhitelist.getByText('旧版省份选择（待确认启用） · 广东省',{exact:true}).waitFor()
  await configureProvinces.click()
  const saveProvinces=provinceEditor.getByRole('button',{name:'保存白名单',exact:true})
  assert(await provinceEditor.getByRole('checkbox',{name:'广东省',exact:true}).isChecked(),'saved settings can be reused only after a decision')
  await saveProvinces.click()
  assert.match(await decision().textContent(),/归属未知的外部来源将被拒绝/)
  await accept('取消操作')
  assert.equal((await poll()).task,null,'cancelling the confirmation does not enable access control')
  await provinceEditor.getByRole('button',{name:'清空选择',exact:true}).click()
  task=await submit(provinceEditor.getByRole('button',{name:'清除旧版选择',exact:true}))
  assert.deepEqual(task.request.payload,{access_provinces:[]},'the saved suggestion can be removed without enabling access control')
  delete snapshot.modules.pm.provinces
  snapshot.modules.pm.revision='aa'.repeat(32)
  await finish(task);await provinceEditor.waitFor({state:'detached'})
  await provinceWhitelist.getByText('连接限制未启用',{exact:true}).waitFor()

  await configureProvinces.click()
  assert(await saveProvinces.isDisabled(),'an empty, unchanged allowlist cannot be submitted')
  await provinceEditor.getByRole('checkbox',{name:'北京市',exact:true}).check()
  await provinceEditor.getByRole('checkbox',{name:'广东省',exact:true}).check()
  task=await submit(saveProvinces)
  assert.equal(task.request.module,'pm');assert.equal(task.request.action,'configure')
  assert.equal(task.request.revision,snapshot.modules.pm.revision)
  assert.deepEqual(task.request.payload,{access_provinces:['北京市','广东省']})
  snapshot.modules.pm.access_provinces=['北京市','广东省'];snapshot.modules.pm.revision='ab'.repeat(32)
  snapshot.modules.pm.access_ready=false
  snapshot.blocked=true;snapshot.modules.pm.blocked=true
  await finish(task);await provinceEditor.waitFor({state:'detached'})
  await provinceWhitelist.getByText('北京市、广东省',{exact:true}).waitFor()
  await provinceWhitelist.getByText('连接限制生效状态待确认，请刷新此节点。',{exact:true}).waitFor()
  assert(await configureProvinces.isDisabled(),'a generic blocked state locks the access editor too')
  snapshot.modules.pm.access_only=true
  await poll();await refresh()
  await provinceWhitelist.getByText('连接限制未通过检查，可按当前设置重试。',{exact:true}).waitFor()
  assert(await instances.getByRole('button',{name:'新增流量统计规则',exact:true}).isDisabled(),'metering writes stay locked during the configure-only exception')
  await configureProvinces.click()
  task=await submit(provinceEditor.getByRole('button',{name:'重试应用',exact:true}))
  assert.deepEqual(task.request.payload,{access_provinces:['北京市','广东省']},'the current configuration can be applied again unchanged')
  snapshot.modules.pm.access_ready=true;await finish(task);await provinceEditor.waitFor({state:'detached'})
  delete snapshot.modules.pm.access_only
  snapshot.blocked=false;snapshot.modules.pm.blocked=false
  await poll();await refresh()
  await provinceWhitelist.getByText('连接限制生效状态待确认，请刷新此节点。',{exact:true}).waitFor({state:'detached'})
  await configureProvinces.click()
  assert(await saveProvinces.isDisabled(),'an unchanged whitelist cannot be submitted')
  await provinceEditor.getByRole('button',{name:'清空选择',exact:true}).click()
  task=await submit(provinceEditor.getByRole('button',{name:'关闭白名单',exact:true}))
  assert.deepEqual(task.request.payload,{access_provinces:[]})
  snapshot.modules.pm.access_provinces=[];snapshot.modules.pm.revision='ac'.repeat(32)
  delete snapshot.modules.pm.access_ready
  await finish(task);await provinceEditor.waitFor({state:'detached'})
  await provinceWhitelist.getByText('连接限制未启用',{exact:true}).waitFor()

  await instances.getByRole('button',{name:'新增流量统计规则',exact:true}).click();await pmEditor.getByLabel('业务端口',{exact:true}).selectOption('23456');assert.equal(await page.locator('[data-testid^="pm-rule-"] [data-testid="pm-policy-editor"]').count(),0,'a new rule opens under its button')
  // A new rule warns at 3, alarms at 5 and blocks from the 6th.
  const warnAt=pmEditor.getByLabel('告警：在线 IP 超过（0 关闭）',{exact:true});assert.equal(await warnAt.inputValue(),'3')
  assert(await pmEditor.getByLabel('超过阈值时阻断新增 IP',{exact:true}).isChecked())
  await pmEditor.getByText('>3 告警 · >5 报警 · >6 阻断新增 IP',{exact:true}).waitFor()
  await pmEditor.getByText(/提醒推送未启用/).waitFor()
  await warnAt.fill('0');assert(await warnAt.isVisible(),'clearing the warning count keeps the group open')
  assert(!await pmEditor.getByLabel('超过阈值时阻断新增 IP',{exact:true}).isChecked());assert(await pmEditor.getByLabel('超过阈值时阻断新增 IP',{exact:true}).isDisabled())
  assert.equal(await pmEditor.getByText(/提醒推送未启用/).count(),0,'metering only needs no warning')
  await pmEditor.getByLabel('配额（GiB，0 关闭）',{exact:true}).fill('10');await pmEditor.getByLabel('每月重置日（0 关闭）',{exact:true}).fill('31')
  await pmEditor.getByText(/提醒推送未启用/).waitFor()
  task=await submit(pmEditor.getByRole('button',{name:'保存并应用',exact:true}));assert(!('ip_limit' in task.request.payload),'an IP limit left at 0 is not sent')
  snapshot.modules.pm.resources=[task.request.payload];snapshot.modules.pm.revision='b'.repeat(64);await finish(task)
  await instances.getByRole('button',{name:'编辑',exact:true}).click();await pmEditor.waitFor();await pmEditor.getByLabel('配额（GiB，0 关闭）',{exact:true}).fill('20')
  snapshot.modules.pm.revision='c'.repeat(64);snapshot.modules.pm.resources[0]={...snapshot.modules.pm.resources[0],quota_gb:30}
  await poll();await refresh();await pmEditor.getByRole('button',{name:'重新载入最新配置',exact:true}).waitFor();assert.equal(await pmEditor.getByLabel('配额（GiB，0 关闭）',{exact:true}).inputValue(),'20')
  assert(await pmEditor.getByRole('button',{name:'保存并应用',exact:true}).isDisabled())
  await pmEditor.getByRole('button',{name:'重新载入最新配置',exact:true}).click();await accept()
  assert.equal(await pmEditor.getByLabel('配额（GiB，0 关闭）',{exact:true}).inputValue(),'30')
  await pmEditor.getByRole('button',{name:'取消',exact:true}).click();await pmEditor.waitFor({state:'detached'})
  await instances.getByRole('button',{name:'重置用量',exact:true}).click();assert(await decision().isVisible());await accept('取消操作')
  task=await submit(instances.getByRole('button',{name:'重置用量',exact:true}));assert.equal(task.request.action,'reset');await finish(task)
  // A pre-existing port whitelist stays visible and survives an edit.
  const legacyWhitelist=['203.0.113.9','2001:db8::/64']
  snapshot.modules.pm.resources[0].ip_limit={max_ips:3,cooldown_min:30,whitelist:legacyWhitelist}
  snapshot.modules.pm.revision='cd'.repeat(32);await poll();await refresh()
  await instances.getByText('旧版端口统计白名单',{exact:true}).waitFor()
  await instances.getByText(legacyWhitelist.join(', '),{exact:true}).waitFor()
  await instances.getByRole('button',{name:'编辑',exact:true}).click()
  await pmEditor.getByLabel('告警：在线 IP 超过（0 关闭）',{exact:true}).fill('2')
  assert.equal(await pmEditor.getByLabel(/白名单 IP/).count(),0)
  // The alarm and block counts are the operator's; the block count appears with blocking on.
  const blockAt=pmEditor.getByLabel('阻断：在线 IP 超过',{exact:true});assert.equal(await blockAt.count(),0);assert.equal(await pmEditor.getByLabel('报警：在线 IP 超过',{exact:true}).inputValue(),'5')
  await pmEditor.getByLabel('报警：在线 IP 超过',{exact:true}).fill('7');await pmEditor.getByLabel('超过阈值时阻断新增 IP',{exact:true}).check();assert.equal(await blockAt.inputValue(),'8');await blockAt.fill('9')
  await pmEditor.getByText('>2 告警 · >7 报警 · >9 阻断新增 IP',{exact:true}).waitFor()
  await pmEditor.getByLabel('超过阈值时阻断新增 IP',{exact:true}).uncheck()
  task=await submit(pmEditor.getByRole('button',{name:'保存并应用',exact:true}))
  assert.deepEqual(task.request.payload.ip_limit,{max_ips:2,alarm_ips:7,cooldown_min:30,whitelist:legacyWhitelist})
  snapshot.modules.pm.resources=[task.request.payload];snapshot.modules.pm.revision='d'.repeat(64)
  snapshot.modules.pm.usage={'23456':{rx:0,tx:0,sampled_at:Math.floor(Date.now()/1000),period_start:'',alert:'normal',ip_count:4,ip_level:1,ip_alert:1,ip_list:['198.51.100.1','198.51.100.2','198.51.100.3','2001:db8::4'],
    ip_info:{'198.51.100.1':['CN','广东省','深圳市','电信'],'198.51.100.2':['CN','北京市','北京市','联通'],'2001:db8::4':['SG','','','Singtel']}}}
  await finish(task);await pmEditor.waitFor({state:'detached'});await instances.getByText(/>2 告警 · >7 报警/).waitFor()
  const online=instances.locator('details').filter({hasText:'TCP 在线 IP 4 个 · 告警'})
  assert.match(await online.getAttribute('class'),/text-amber/)
  await online.locator('summary').click()
  const rows=online.getByRole('listitem')
  assert.deepEqual(await rows.allTextContents(),['198.51.100.1广东 · 深圳电信','198.51.100.2北京联通','198.51.100.3未知未知运营商','2001:db8::4新加坡Singtel'])
  delete snapshot.modules.pm.usage['23456'].ip_info
  // The week's chart is the Hub's difference between two reports.
  snapshot.modules.pm.usage['23456']={...snapshot.modules.pm.usage['23456'],rx:3*1048576,tx:1048576};await poll();await refresh()
  await rows.first().getByText('未知',{exact:true}).waitFor()
  await instances.getByRole('button',{name:'用量详情（近 7 天）'}).click()
  await instances.getByText(/^近 7 天已记录 入站 3\.00 MB · 出站 1\.00 MB/).waitFor()
  const today=new Date();await instances.getByRole('button',{name:new RegExp(`^${today.getUTCMonth()+1}/${today.getUTCDate()} 入站 3\\.00 MB`)}).click()
  await instances.getByText(/小时用量 UTC/).waitFor()
  // The pointer left on the day button rests over a bar of the new chart; hovering a bar selects it.
  await page.mouse.move(0,0)
  const hourly = instances.getByRole('group',{name:'24 小时入站与出站用量',exact:true})
  assert.equal(await hourly.getByRole('button').count(),24)
  await instances.getByLabel('查看小时用量',{exact:true}).selectOption('0')
  await instances.locator('[aria-live="polite"]').filter({hasText:'00:00–01:00'}).waitFor()
  await page.setViewportSize({width:390,height:844});await fits()
  await instances.getByLabel('查看小时用量',{exact:true}).selectOption('23')
  await instances.locator('[aria-live="polite"]').filter({hasText:'23:00–24:00'}).waitFor()
  await page.setViewportSize({width:1280,height:900})
  await instances.getByRole('button',{name:'返回近 7 天',exact:true}).click()
  const trafficRead=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/traffic'));await refresh();assert((await trafficRead).ok())

  // A new instance with PM: the hub queues the rule once the instance succeeds, and writes stay locked in between.
  await select('snell');const progress=page.getByTestId('chain-progress')
  const posted=()=>page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/operations'))
  const snellRow=port=>({...savedSnell,name:String(port),port,public_port:port,psk:'p'.repeat(32)})
  const addSnell=row=>{snapshot.resources.push(row);snapshot.runtime[String(row.port)]='active';snapshot.revision=row.port.toString(16).padStart(64,'0')}
  let posts=0;const countPosts=request=>{if(request.method()==='POST'&&request.url().endsWith('/operations'))posts++};page.on('request',countPosts)
  await add.click();await editor.getByLabel('监听端口',{exact:true}).fill('40001');await editor.getByLabel(/同时启用流量统计/).check()
  await editor.getByLabel('配额（GiB，0 关闭）',{exact:true}).fill('100')
  await editor.getByLabel('告警：在线 IP 超过（0 关闭）',{exact:true}).fill('3')
  assert.equal(await editor.getByLabel(/白名单 IP/).count(),0)
  await editor.getByRole('button',{name:'保存并应用',exact:true}).click();assert.match(await decision().textContent(),/实例运行后应用流量统计规则（配额 100 GiB／IP >3 告警 · >5 报警 · >6 阻断新增 IP）/)
  let response=posted();await accept();await response;task=(await poll()).task
  assert.equal(task.request.module,undefined);assert.equal(task.request.payload.port,40001);assert.equal(task.request.then,undefined,'the node never sees the follow-up')
  await progress.filter({hasText:'1/2 创建实例'}).waitFor();assert(await add.isDisabled(),'writes stay locked between the two steps')
  await refresh();await page.getByText('配置已刷新',{exact:true}).waitFor();assert(await progress.filter({hasText:'1/2 创建实例'}).isVisible(),'a refresh keeps a running step')
  addSnell(snellRow(40001));task=(await poll({id:task.request.id,status:'succeeded',message:'fixture applied'})).task
  assert.equal(task.request.module,'pm');assert.equal(task.request.intent,'create');assert.equal(task.request.revision,snapshot.modules.pm.revision)
  assert.deepEqual(task.request.payload,{port:40001,name:'40001',quota_gb:100,quota_mode:'in_out',reset_day:0,expiry_date:'',egress_mbps:0,ip_limit:{max_ips:3,cooldown_min:30,whitelist:[],block:true}})
  await progress.filter({hasText:'2/2 应用流量统计规则'}).waitFor();assert(await add.isDisabled())
  snapshot.modules.pm.resources.push(task.request.payload);snapshot.modules.pm.revision='e'.repeat(64);await poll({id:task.request.id,status:'succeeded',message:'fixture applied'})
  await progress.filter({hasText:'实例和流量统计规则已完成。'}).waitFor();assert(!await add.isDisabled())
  assert.equal(posts,1,'the page submits only the first step')
  await instances.getByTestId('instance-40001').getByRole('button',{name:'已统计流量',exact:true}).click()
  await page.getByTestId('pm-rule-40001').waitFor();assert.equal(await pmEditor.count(),0,'an existing rule is shown, not opened for editing')

  // A failed instance queues no PM rule.
  await select('snell');await add.click();await editor.getByLabel('监听端口',{exact:true}).fill('40002');await editor.getByLabel(/同时启用流量统计/).check()
  task=await submit(editor.getByRole('button',{name:'保存并应用',exact:true}))
  assert.equal((await poll({id:task.request.id,status:'rolled_back',message:'fixture failed'})).task,null)
  await progress.filter({hasText:'创建实例未成功，未应用流量统计规则。'}).waitFor()

  // A rejected PM step keeps what was filled in for "添加流量统计".
  assert.equal(await editor.getByLabel('监听端口',{exact:true}).inputValue(),'40002','failed first step retains the instance draft')
  await editor.getByLabel('监听端口',{exact:true}).fill('40003');await editor.getByLabel(/同时启用流量统计/).check();await editor.getByLabel('配额（GiB，0 关闭）',{exact:true}).fill('7')
  task=await submit(editor.getByRole('button',{name:'保存并应用',exact:true}));addSnell(snellRow(40003))
  task=(await poll({id:task.request.id,status:'succeeded',message:'fixture applied'})).task;assert.equal(task.request.module,'pm')
  await poll({id:task.request.id,status:'rejected',message:'流量统计状态需要核实'});await progress.filter({hasText:/^应用流量统计规则未成功：请求被拒绝[^。]*。可在实例行点击“添加流量统计”继续，已保留填写的参数。$/}).waitFor()
  // A failed read leaves the result; a successful refresh, 刷新全部 included, clears the one on screen.
  const statusRoute=`**/api/management/${id}`,failRead=route=>route.request().method()==='GET'?route.abort():route.continue()
  await page.route(statusRoute,failRead);await refresh();await page.getByRole('alert').filter({hasText:'配置读取失败'}).first().waitFor()
  assert(await progress.filter({hasText:'应用流量统计规则未成功'}).isVisible(),'a failed read keeps the result');await page.unroute(statusRoute,failRead)
  const allRead=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/management/nodes');await page.getByRole('button',{name:'刷新全部',exact:true}).click();await allRead
  await progress.waitFor({state:'detached'})
  await instances.getByTestId('instance-40003').getByRole('button',{name:'添加流量统计',exact:true}).click()
  await pmEditor.getByText('新增流量统计规则',{exact:false}).waitFor();assert.equal(await pmEditor.getByLabel('配额（GiB，0 关闭）',{exact:true}).inputValue(),'7')
  await pmEditor.getByRole('button',{name:'取消',exact:true}).click();await accept('放弃修改');await pmEditor.waitFor({state:'detached'})

  // Deleting an instance with PM removes the instance first, then the rule.
  await select('snell');await instances.getByTestId('instance-40001').getByRole('button',{name:'删除',exact:true}).click()
  assert.match(await decision().textContent(),/确认实例删除后，再删除该端口的流量统计规则及计数/)
  posts=0;response=posted();await accept();await response;task=(await poll()).task
  assert.equal(task.request.module,undefined);assert.equal(task.request.action,'delete');assert.equal(task.request.payload.port,40001)
  assert.equal(task.request.payload.pm_revision,snapshot.modules.pm.revision)
  snapshot.resources=snapshot.resources.filter(row=>row.port!==40001);delete snapshot.runtime['40001'];snapshot.revision='9'.repeat(64)
  task=(await poll({id:task.request.id,status:'succeeded',message:'fixture applied'})).task
  assert.equal(task.request.module,'pm');assert.equal(task.request.action,'delete');assert.equal(task.request.payload.port,40001)
  assert.equal(task.request.revision,snapshot.modules.pm.revision)
  snapshot.modules.pm.resources=snapshot.modules.pm.resources.filter(rule=>rule.port!==40001);snapshot.modules.pm.revision='f'.repeat(64)
  await poll({id:task.request.id,status:'succeeded',message:'fixture applied'});await progress.filter({hasText:'流量统计规则和实例已删除。'}).waitFor()
  assert.equal(posts,1);page.off('request',countPosts)

  await select('snell');task=await submit(instances.getByRole('button',{name:'升级核心',exact:true}));assert.equal(task.request.action,'core_upgrade')
  await poll({id:task.request.id,status:'rolled_back',message:'private binary path',code:'core_runtime'});await refresh()
  await instances.getByRole('alert').filter({hasText:/核心或业务实例健康检查失败/}).waitFor();assert.equal(await page.getByText(/private binary path/).count(),0)
  const second=await api('/api/nodes',{name:'东京服务节点',public:false}),enrollment2=await api(`/api/management/${second.id}/enrollment`,{}),credential2='d'.repeat(64)
  await api('/api/management-agent/v1/enroll',{enrollment:enrollment2.enrollment,credential:credential2,boot_id:''})
  await poll(null,credential2)
  const third=await api('/api/nodes',{name:'未接入节点',public:false})
  await api(`/api/nodes/${second.id}`,{group:'日本'},'PUT')
  await api(`/api/nodes/${third.id}`,{group:'日本'},'PUT')
  await page.reload()
  // Bound nodes by default; unbound ones under 未接入 and 全部.
  const filterButton=name=>page.getByRole('group',{name:'按接入状态筛选'}).getByRole('button',{name:new RegExp('^'+name)})
  await page.getByTestId(`node-card-${second.id}`).waitFor();assert.equal(await filterButton('已接入').getAttribute('aria-pressed'),'true')
  assert.equal(await page.getByTestId(`node-card-${third.id}`).count(),0,'unbound nodes are hidden by default')
  const groupPicker=page.getByRole('combobox',{name:'按分组筛选'})
  async function pickGroup(name){
    await groupPicker.click()
    await page.getByRole('option',{name,exact:true}).click()
  }
  await pickGroup('日本')
  await page.getByTestId(`node-card-${id}`).waitFor({state:'detached'})
  assert.match(await filterButton('已接入').innerText(),/已接入\s*1/)
  assert.match(await filterButton('全部').innerText(),/全部\s*2/)
  assert.equal(await detail.getAttribute('data-node-id'),String(second.id))
  await page.getByTitle('收起节点栏').click()
  const switcher=page.getByLabel('切换节点',{exact:true})
  assert.deepEqual(await switcher.locator('option').evaluateAll(opts=>opts.map(o=>Number(o.value)).sort()),[second.id,third.id].sort())
  await page.getByRole('button',{name:'节点栏',exact:true}).click()
  await pickGroup('未分组')
  await page.getByTestId(`node-card-${id}`).waitFor()
  assert.match(await filterButton('未接入').innerText(),/未接入\s*0/)
  await pickGroup('全部分组')
  await filterButton('未接入').click();await page.getByTestId(`node-card-${third.id}`).waitFor();assert.equal(await page.getByTestId(`node-card-${id}`).count(),0)
  await filterButton('全部').click();await page.getByTestId(`node-card-${id}`).waitFor();await page.getByTestId(`node-card-${third.id}`).waitFor()
  await filterButton('已接入').click();await page.getByTestId(`node-card-${third.id}`).waitFor({state:'detached'})
  // A list that leaves the selected node out moves to that list, asking first about a kept draft; 全部 keeps it.
  await select('snell');await filterButton('全部').click();await instances.waitFor();await add.click();await editor.getByLabel('名称（可选）',{exact:true}).fill('筛选草稿')
  await pickGroup('日本');await accept('取消操作')
  assert.equal(await groupPicker.innerText(),'全部分组')
  assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'筛选草稿')
  await filterButton('未接入').click();await accept('取消操作');assert.equal(await filterButton('全部').getAttribute('aria-pressed'),'true')
  assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'筛选草稿')
  await filterButton('未接入').click();await accept();await page.getByTestId(`node-card-${id}`).waitFor({state:'detached'});await page.getByTestId(`node-card-${third.id}`).waitFor()
  assert(!await instances.isVisible(),'an unbound node has no module workspace');await filterButton('已接入').click();await page.getByTestId(`node-card-${id}`).waitFor()
  await instances.waitFor();assert.equal(await editor.count(),0,'the discarded draft does not return')
  await page.getByTestId(`node-manage-${id}`).click();await nodePanel.waitFor();await filterButton('未接入').click();await nodePanel.waitFor({state:'detached'});await filterButton('已接入').click()
  await select('snell');await instances.getByTestId('instance-12345').waitFor()
  await page.getByTestId(`node-card-${second.id}`).click();await page.getByTestId(`node-manage-${second.id}`).click()
  assert.equal(await nodePanel.getByTestId('node-maintenance').getAttribute('data-node-id'),String(second.id))
  await nodePanel.locator('summary').filter({hasText:'紧急撤销授权'}).click();await nodePanel.getByRole('button',{name:'撤销管理绑定',exact:true}).click()
  assert((await decision().textContent()).includes('东京服务节点'))
  const revoked=page.waitForResponse(response=>response.request().method()==='DELETE'&&new URL(response.url()).pathname===`/api/management/${second.id}`)
  await accept();assert((await revoked).ok());assert.equal((await api(`/api/management/${id}`)).bound,true)
  // Unbound, the node leaves 已接入 without its panel holding it in place.
  await nodePanel.waitFor({state:'detached'});await page.getByTestId(`node-card-${second.id}`).waitFor({state:'detached'})
  await page.getByRole('navigation').getByRole('button',{name:'节点',exact:true}).click()
  await page.waitForURL('**/admin/nodes')
  await page.getByRole('navigation').getByRole('button',{name:'服务管理',exact:true}).click()
  await select('snell');await add.click();await editor.getByLabel('名称（可选）',{exact:true}).fill('导航草稿')
  await page.getByRole('navigation').getByRole('button',{name:'通知',exact:true}).click()
  await accept('取消操作');assert(page.url().endsWith('/admin/manage'))
  assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'导航草稿')
  await page.getByRole('navigation').getByRole('button',{name:'通知',exact:true}).click();await decision().waitFor()
  await page.evaluate(()=>history.back());await page.waitForURL('**/admin/manage')
  await accept('取消操作');assert(page.url().endsWith('/admin/manage'))
  assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'导航草稿')
  await page.evaluate(()=>history.back());await decision().waitFor();await accept('放弃修改')
  await page.waitForURL('**/admin/nodes')
  await page.evaluate(()=>history.forward());await page.waitForURL('**/admin/manage')
  await select('snell');await add.click();await editor.getByLabel('名称（可选）',{exact:true}).fill('刷新草稿')
  expectedBeforeUnload=true
  const reloadDialog=page.waitForEvent('dialog',{predicate:dialog=>dialog.type()==='beforeunload'})
  await page.evaluate(()=>{setTimeout(()=>location.reload(),0)})
  await reloadDialog
  expectedBeforeUnload=false
  assert.equal(unloadPrompts,1);assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'刷新草稿')
  let logoutPosts=0
  const countLogout=request=>{if(request.url().endsWith('/auth/logout'))logoutPosts++}
  page.on('request',countLogout)
  await page.getByTitle('退出登录',{exact:true}).click();await accept('取消操作');assert.equal(logoutPosts,0)
  page.off('request',countLogout)
  await page.getByRole('link',{name:'状态面板',exact:true}).click();await accept('取消操作')
  assert.equal(await editor.getByLabel('名称（可选）',{exact:true}).inputValue(),'刷新草稿')
  await page.getByRole('navigation').getByRole('button',{name:'通知',exact:true}).click();await accept('放弃修改');await page.waitForURL('**/admin/notify')
  await page.evaluate(()=>history.back());await page.waitForURL('**/admin/manage');await select('snell')
  await page.setViewportSize({width:375,height:812});await fits()
  // A phone shows the node list first; choosing the node opens its workspace.
  await page.getByTestId(`node-card-${id}`).click();await fits();await add.click();await fits();await page.screenshot({path:'/tmp/node-manager-service-form-mobile.png'})
  await editor.getByRole('button',{name:'取消',exact:true}).click();await page.getByTitle('切换主题',{exact:true}).click()
  await fits();await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));await page.screenshot({path:'/tmp/node-manager-service-overview-mobile-dark.png',fullPage:true})
  await page.waitForTimeout(300);const idleReads=reads;await page.waitForTimeout(6200);assert.equal(reads,idleReads)
  assert.equal(await page.getByRole('dialog').count(),0);assert.deepEqual(errors,[]);assert.deepEqual(downloads,[])
  console.log('PASS service browser: inline forms, kept drafts and modal confirmations; instance with PM and business-first deletion; optional names; compact SB rows and share links; inline instance detail with copy; stale draft guards; independent node management; protocol tasks; core controls above instances; mobile layouts and idle reads')
} finally {
  if(browser)await browser.close()
  hub.kill('SIGTERM');if(hub.exitCode===null)await new Promise(resolve=>hub.once('exit',resolve))
  await rm(directory,{recursive:true,force:true})
}

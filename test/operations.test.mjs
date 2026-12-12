import test from 'node:test';import assert from 'node:assert/strict';import{mkdtempSync,rmSync,writeFileSync}from'node:fs';import{join}from'node:path';import{tmpdir}from'node:os';
import {Operations,reportWindow,billSummary,reportEmail} from '../src/operations.mjs';import {TokenUsageService} from '../src/token-usage.mjs';import{defaultConfig,publicConfig,validatePatch,openStore}from'../src/config.mjs';import{fallbackConfig,modelConfig}from'../src/model-provider.mjs';import{Bot}from'../src/bot.mjs';
const folder=t=>{const dir=mkdtempSync(join(tmpdir(),'ops-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;};
const result={choices:[{message:{content:'回复成功'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}};
const profile=(id,provider,extra={})=>({id,name:id,provider,baseUrl:`https://${provider}.example/v1`,apiKey:'TEST_ONLY',model:id,protocol:'chat',vision:true,tools:true,effort:'low',maxTokens:4096,...extra});
test('群聊、私聊、工具与系统任务归属，筛选和重启持久化，旧数据只回填一次',t=>{
 const dir=folder(t),m=new TokenUsageService(dir);const scope={kind:'group',groupId:'10001',userId:'20001',userName:'小鱼'};
 m.record({provider:'deepseek',model:'deepseek-flash',timestamp:'2026-11-03T10:00:00+08:00',scope,usage:{prompt_tokens:1000,completion_tokens:1000,total_tokens:2000}});m.recordTool('search','2026-11-03T10:00:00+08:00',scope);
 m.record({provider:'kimi',model:'kimi-k3.1-pro',timestamp:'2026-11-04T10:00:00+08:00',scope:{kind:'private',userId:'20002'},totalTokens:30});
 const s=m.scopeStatus({start:'2026-11-03',end:'2026-11-03'});assert.equal(s.totals.tokens,2000);assert.equal(s.totals.totalCost,.015);assert.equal(s.users[0].name,'小鱼');assert.equal(s.scopes[0].kind,'group');assert.deepEqual(new TokenUsageService(dir).scopeStatus(),m.scopeStatus());
 m.importScopeHistory([{day:'2026-10-01',groupId:'private',userId:'20003',model:'missing',calls:1,tokens:100}]);assert.equal(m.scopeStatus().totals.tokens,2130);assert.equal(m.scopeStatus({end:'2026-10-01'}).totals.totalCost,0);
 m.importScopeHistory([{day:'2026-10-01',groupId:'private',userId:'20003',model:'missing',calls:1,tokens:100}]);assert.equal(m.scopeStatus().totals.tokens,2130);
});
test('每周邮件北京时间窗口、账单内容及发送去重，不调用 QQ 私聊',async t=>{
 let now=Date.parse('2026-11-09T08:00:00+08:00');const c={...defaultConfig(),billReportEnabled:true,smtpHost:'smtp.example.com',smtpUser:'TEST_USER',smtpPassword:'TEST_PASSWORD',emailAlertRecipient:'admin@example.com',billReportFrequency:'weekly'};assert.deepEqual(reportWindow(now,c),{key:'weekly:2026-11-09',start:'2026-11-02',end:'2026-11-08'});assert.equal(reportWindow(now+16*60000,c),null);
 const dir=folder(t),m=new TokenUsageService(dir);m.record({model:'deepseek-flash',timestamp:'2026-11-08T10:00:00+08:00',totalTokens:100});assert.equal(billSummary(m,reportWindow(now,c)).tokens,100);
 let sent=0;const bot={log(){},onebot:async()=>{assert.fail('不能再发送 QQ 私聊');}};const opts={now:()=>now,sendMail:async(config,subject,text,html)=>{assert.equal(config.emailAlertRecipient,'admin@example.com');assert.ok(subject.includes('账单'));assert.ok(text.includes('100'));assert.ok(html.includes('上')||html.includes('Tokens'));sent++;}};const ops=new Operations(dir,{config:c},bot,{},m,opts);await ops.tick();await ops.tick();assert.equal(sent,1);await new Operations(dir,{config:c},bot,{},m,opts).tick();assert.equal(sent,1);ops.close();
});
 test('QQ 离线连续三次才通知、去重、恢复后可再次告警；失败延迟重试',async t=>{
  let now=Date.parse('2026-11-04T10:00:00+08:00'),online=false,sessionExpired=false,sessionReason='auth',stalled=false,sent=0,lastText='',recovered=0,fail=false;
  const c={...defaultConfig(),emailAlertsEnabled:true,consolePublicUrl:'https://bot.example'};const dir=folder(t);
  const ops=new Operations(dir,{config:c},{log(){}},{status:async()=>({qq:{state:online?'online':stalled?'initializing':'offline',confirmedOffline:!online&&!stalled,...(stalled?{stalled:true,label:'登录服务未就绪（已超时）'}:{}),...(!online&&sessionExpired?{sessionExpired:true,sessionReason,label:sessionReason==='network'?'QQ 网络连接异常':'QQ 登录凭据已失效'}:{})},onebot:{reachable:online,online},account:{fromOnebot:online,userId:online?'123456789':''}})},new TokenUsageService(dir),{now:()=>now,onOnline:()=>{recovered++;},sendMail:async(config,subject,text)=>{assert.ok(text.includes('https://bot.example/#connection'));if(fail)throw Error('TEST');lastText=text;sent++;}});
  const confirmRecovery=async()=>{online=true;await ops.tick();await ops.notifySessionVerified({kind:'send_success',at:now,accountId:'123456789'});};
  await ops.tick();await ops.tick();assert.equal(sent,0);await ops.tick();await ops.tick();assert.equal(sent,1);await confirmRecovery();assert.equal(recovered,1);
  assert.equal(new Operations(dir,{config:c},{log(){}},{},new TokenUsageService(dir),{now:()=>now}).status().recovery.restoredAt,now);
  now+=360000;online=false;sessionExpired=true;fail=true;await ops.tick();await ops.tick();await ops.tick();assert.equal(sent,1);fail=false;await ops.tick();assert.equal(sent,1);now+=360000;await ops.tick();assert.equal(sent,2);assert.match(lastText,/w21/);assert.match(lastText,/退出 QQ 登录/);
  await confirmRecovery();now+=360000;online=false;sessionReason='network';await ops.tick();await ops.tick();await ops.tick();assert.equal(sent,3);assert.match(lastText,/1006514/);
  await confirmRecovery();now+=360000;online=false;sessionExpired=false;stalled=true;await ops.tick();await ops.tick();await ops.tick();assert.equal(sent,4);assert.match(lastText,/登录核心长时间未就绪/);assert.match(lastText,/重启 NapCat 服务/);ops.close();
});
test('故障只切换一次，权限错误及取消不切换，能力不匹配不选用',async t=>{
 const config={...defaultConfig(),deepseekKey:'TEST',webSearchEnabled:false,modelProfiles:[profile('backup','kimi')],modelFallbackProfileId:'backup'};const bot=new Bot({config});t.after(()=>bot.close());let n=0;
 bot.request=async()=>{if(++n===1)throw Error('上游 HTTP 429');return result;};const trace={};assert.equal((await bot.completion('你好',config,trace)).text,'回复成功');assert.equal(n,2);assert.equal(trace.fallbackTo,'backup');
 bot.request=async()=>{n++;throw Error('上游 HTTP 503');};n=0;await assert.rejects(bot.completion('你好',config));assert.equal(n,2);
 bot.request=async()=>{n++;throw Error('上游 HTTP 401');};n=0;await assert.rejects(bot.completion('你好',config));assert.equal(n,1);
 assert.equal(fallbackConfig(modelConfig({...config,modelProfiles:[profile('backup','kimi',{vision:false})]}),{images:true}),null);
 n=0;await assert.rejects(bot.completion('你好',config,{},[],[],()=>{throw Object.assign(Error('取消'),{cancelled:true});}));assert.equal(n,0);
});
test('SMTP 密钥不回显，设置校验及备用模型校验',()=>{
 const base=defaultConfig();assert.throws(()=>validatePatch(base,{emailAlertsEnabled:true}));assert.throws(()=>validatePatch(base,{modelFallbackProfileId:'missing'}));assert.throws(()=>validatePatch(base,{billReportTime:'99:00'}));const c=validatePatch(base,{smtpHost:'smtp.example.com',smtpUser:'test@example.com',smtpPassword:'TEST_ONLY',emailAlertRecipient:'admin@example.com',emailAlertsEnabled:true});assert.equal(publicConfig(c).smtpPassword,undefined);assert.equal(publicConfig(c).smtpPasswordConfigured,true);
});


test('只在周一发送；邮件 HTML 转义模型名；SMTP 未配置不消耗发送机会',async t=>{
 const now=Date.parse('2026-11-10T08:00:00+08:00');assert.equal(reportWindow(now,defaultConfig()),null);
 const mail=reportEmail({start:'2026-11-02',end:'2026-11-08',cost:1,tokens:10,calls:2,channels:[{provider:'<script>bad</script>',cost:1,tokens:10,calls:2}]});assert.ok(!mail.html.includes('<script>'));assert.ok(mail.html.includes('&lt;script&gt;'));assert.ok(mail.text.includes('¥1.0000'));
 const dir=folder(t),c={...defaultConfig(),billReportEnabled:true},ops=new Operations(dir,{config:c},{log(){}},{},new TokenUsageService(dir),{now:()=>Date.parse('2026-11-09T08:00:00+08:00'),sendMail:async()=>assert.fail('SMTP 未配置')});
 await ops.tick();assert.equal(Object.keys(ops.status().reports).length,0);ops.close();
 assert.throws(()=>validatePatch(defaultConfig(),{billReportEnabled:true}),/SMTP/);
});

test('旧每日私聊设置迁移为每周邮件，移除 QQ 收件人，连接凭据保持不变',async t=>{
 const dir=folder(t);writeFileSync(join(dir,'config.json'),JSON.stringify({...defaultConfig(),billReportFrequency:'daily',billReportRecipient:'20001',onebotToken:'TEST_CONNECTION_TOKEN'}));
 const store=await openStore(dir);assert.equal(store.config.billReportFrequency,'weekly');assert.equal(store.config.billReportRecipient,undefined);assert.equal(store.config.onebotToken,'TEST_CONNECTION_TOKEN');
 const next=validatePatch(store.config,{smtpHost:'smtp.example.com',smtpUser:'sender@example.com',smtpPassword:'TEST_ONLY',emailAlertRecipient:'admin@example.com',billReportEnabled:true,emailAlertsEnabled:false});assert.equal(next.billReportEnabled,true);
});

test('每周账单失败后按退避间隔自动重试（含跨过 15 分钟窗口与重启后），成功后继续去重', async t => {
 let now = Date.parse('2026-11-09T08:00:00+08:00'), fail = true, sent = 0;
 const warnings = [];
 const c = { ...defaultConfig(), billReportEnabled: true, smtpHost: 'smtp.example.com', smtpUser: 'TEST_USER', smtpPassword: 'TEST_SECRET_PASSWORD', emailAlertRecipient: 'admin@example.com' };
 const dir = folder(t), m = new TokenUsageService(dir), bot = { log: (lvl, msg) => warnings.push(`${lvl}:${msg}`) };
 const makeOps = () => new Operations(dir, { config: c }, bot, {}, m, {
   now: () => now,
   sendMail: async () => { if (fail) throw new Error(c.smtpPassword); sent++; }
 });

 const ops1 = makeOps();
 await ops1.tick();
 assert.equal(sent, 0);
 assert.equal(ops1.status().reports['weekly:2026-11-09'].status, 'failed');
 assert.equal(ops1.status().reports['weekly:2026-11-09'].attempts, 1);

 // 4 分钟后尚未到达 5 分钟退避窗口，不重试
 now += 4 * 60000;
 await ops1.tick();
 assert.equal(ops1.status().reports['weekly:2026-11-09'].attempts, 1);

 // 第 5 分钟同进程内触发第 2 次尝试，仍失败则进入 10 分钟退避（推迟到 08:15 之后）
 now += 60000;
 await ops1.tick();
 assert.equal(ops1.status().reports['weekly:2026-11-09'].attempts, 2);

 // 第 08:14（仅过去 9 分钟）重启也不提前重试
 now += 9 * 60000;
 ops1.close();
 const ops2 = makeOps();
 await ops2.tick();
 assert.equal(ops2.status().reports['weekly:2026-11-09'].attempts, 2);
 assert.equal(sent, 0);

 // 08:20 已超出 08:00~08:15 触发窗口，恢复正常并在重启实例中完成补发
 now += 6 * 60000;
 assert.equal(reportWindow(now, c), null);
 fail = false;
 await ops2.tick();
 assert.equal(sent, 1);
 assert.equal(ops2.status().reports['weekly:2026-11-09'].status, 'sent');

 // 成功后同进程与再次重启均去重
 await ops2.tick();
 ops2.close();
 await makeOps().tick();
 assert.equal(sent, 1);
 assert.ok(warnings.every(w => !w.includes(c.smtpPassword)));
});

test('每周账单兼容恢复重启中断的 sending 与旧版 failed 记录，超出重试上限或停机后正常收敛', async t => {
 let now = Date.parse('2026-11-09T08:00:00+08:00'), sent = 0;
 const c = { ...defaultConfig(), billReportEnabled: true, smtpHost: 'smtp.example.com', smtpUser: 'TEST_USER', smtpPassword: 'TEST_SECRET_PASSWORD', emailAlertRecipient: 'admin@example.com' };
 const dir = folder(t), m = new TokenUsageService(dir);
 const bot = { log() {} };

 // 1. 磁盘残留旧进程中断的 sending 状态
 writeFileSync(join(dir, 'operations.json'), JSON.stringify({ reports: { 'weekly:2026-11-09': { at: now, status: 'sending' } } }));
 now += 6 * 60000;
 const opsSending = new Operations(dir, { config: c }, bot, {}, m, { now: () => now, sendMail: async () => { sent++; } });
 await opsSending.tick();
 assert.equal(sent, 1);
 assert.equal(opsSending.status().reports['weekly:2026-11-09'].status, 'sent');
 opsSending.close();

 // 2. 磁盘残留旧版仅含 at/status=failed 的记录
 const dirLegacy = folder(t);
 let legacyNow = Date.parse('2026-11-09T08:00:00+08:00'), legacySent = 0;
 writeFileSync(join(dirLegacy, 'operations.json'), JSON.stringify({ reports: { 'weekly:2026-11-09': { at: legacyNow, status: 'failed' } } }));
 legacyNow += 5 * 60000;
 const opsLegacy = new Operations(dirLegacy, { config: c }, bot, {}, new TokenUsageService(dirLegacy), { now: () => legacyNow, sendMail: async () => { legacySent++; } });
 await opsLegacy.tick();
 assert.equal(legacySent, 1);
 assert.equal(opsLegacy.status().reports['weekly:2026-11-09'].status, 'sent');
 opsLegacy.close();

 // 3. 重试达到上限后不再重试
 const dirCap = folder(t);
 let capNow = Date.parse('2026-11-09T08:00:00+08:00'), attempts = 0;
 const opsCap = new Operations(dirCap, { config: c }, bot, {}, new TokenUsageService(dirCap), {
   now: () => capNow,
   sendMail: async () => { attempts++; throw new Error('SMTP down'); }
 });
 await opsCap.tick();
 for (let i = 0; i < 15; i++) {
   const next = opsCap.status().reports['weekly:2026-11-09'].nextRetryAt;
   if (!next) { capNow += 2 * 3600000; await opsCap.tick(); continue; }
   capNow = next;
   await opsCap.tick();
 }
 assert.equal(attempts, 12);
 assert.equal(opsCap.status().reports['weekly:2026-11-09'].status, 'failed');
 assert.equal(opsCap.status().reports['weekly:2026-11-09'].nextRetryAt, undefined);
 opsCap.close();
});

test('Operations 覆盖 OneBot 失联与 Webhook 鉴权异常离线告警', async t => {
 const dir = folder(t), sent = [];
 const config = { ...defaultConfig(), emailAlertsEnabled: true, smtpHost: 'smtp.example.com', smtpUser: 'TEST_USER', smtpPassword: 'TEST_SECRET_PASSWORD', emailAlertRecipient: 'admin@example.com' };
 const probeStates = [
   { online: true, qq: { state: 'online', label: 'QQ 在线' }, onebot: { reachable: false, errorKind: 'timeout' }, webhook: { unhealthy: false } },
   { online: true, qq: { state: 'online', label: 'QQ 在线' }, onebot: { reachable: true }, webhook: { unhealthy: true } }
 ];
 for (const [idx, napcatProbe] of probeStates.entries()) {
   const clock = Date.parse('2026-11-10T10:00:00+08:00');
   const caseDir = join(dir, `case-${idx}`), meterDir = join(dir, `m-${idx}`);
   const { mkdirSync } = await import('node:fs');
   mkdirSync(caseDir, { recursive: true });
   mkdirSync(meterDir, { recursive: true });
   const ops = new Operations(caseDir, { config }, { log() {} }, { status: async () => napcatProbe }, new TokenUsageService(meterDir), {
     now: () => clock,
     sendMail: async (_c, subject, text) => sent.push({ subject, text })
   });
   await ops.checkOffline(config);
   await ops.checkOffline(config);
   await ops.checkOffline(config);
   ops.close();
 }
 assert.equal(sent.length, 2);
 assert.match(sent[0].text, /OneBot/);
 assert.match(sent[1].text, /Webhook/);
});

test('明确掉线和发送故障持久熔断，邮件开关不影响决策，严格恢复后解锁', async t => {
 const dir=folder(t), mails=[]; let now=Date.parse('2026-11-20T10:00:00+08:00'), mode='unknown', recoveries=0, onlineCallbacks=0;
 const config={...defaultConfig(),emailAlertsEnabled:false};
 const status=async()=>mode==='strict' ? {qq:{state:'online'},onebot:{reachable:true,online:true},account:{fromOnebot:true,userId:'123456789'}}
   : {qq:{state:mode==='offline'?'offline':'unknown',confirmedOffline:mode==='offline'},onebot:{reachable:false,online:false},account:{fromOnebot:false,userId:''}};
 const napcat={status,attemptAutoRecovery:async()=>{recoveries++;return {attempted:false,recovered:false,circuitOpen:false};}};
 const opts={now:()=>now,sendMail:async(...args)=>mails.push(args),onOnline:()=>onlineCallbacks++};
 const ops=new Operations(dir,{config},{log(){}},napcat,new TokenUsageService(dir),opts);
 await ops.notifyImmediateOffline({kind:'ws_closed'}); assert.equal(recoveries,0);
 mode='offline'; await ops.tick(); assert.equal(recoveries,0); await ops.tick(); assert.equal(recoveries,0); await ops.tick(); assert.equal(recoveries,1);
 ops.close();
 const restarted=new Operations(dir,{config},{log(){}},napcat,new TokenUsageService(dir),opts);
 await restarted.notifyImmediateOffline({kind:'kicked',accountId:'123456789',reason:'登录失效'});
 assert.equal(restarted.status().recovery.circuitKind,'manual'); assert.equal(restarted.status().recovery.circuitOpen,true);
 for(let i=0;i<5;i++) await restarted.tick(); assert.equal(recoveries,1); assert.equal(mails.length,0);
 mode='strict'; await restarted.tick(); assert.equal(restarted.status().recovery.circuitOpen,true);
 assert.equal(restarted.describeConnection(await status()).qq.state,'offline');
 await restarted.notifySessionVerified({kind:'send_success',at:now+1,accountId:'123456789'});
 assert.equal(restarted.status().recovery.circuitOpen,false); assert.equal(onlineCallbacks,1);
 mode='unknown'; await restarted.notifyImmediateOffline({kind:'send_link',accountId:'123456789'});
 assert.ok(restarted.status().recovery.sendFaultAt); assert.equal(restarted.describeConnection(await status()).qq.state,'unknown');
 mode='strict'; await restarted.tick(); assert.ok(restarted.status().recovery.sendFaultAt,'只读在线不能解除发送故障');
 mode='offline'; await restarted.tick();
 mode='strict'; await restarted.tick();
 assert.ok(restarted.status().recovery.sendFaultAt,'离线再在线不能伪造已成功发送');
 restarted.close();
 const resumed=new Operations(dir,{config},{log(){}},napcat,new TokenUsageService(dir),opts);
 assert.ok(resumed.status().recovery.sendFaultAt,'重启后仍需等待真实发送确认');
 await resumed.notifySessionVerified({kind:'send_success',at:now+1,accountId:'999999999'}); assert.ok(resumed.status().recovery.sendFaultAt);
 await resumed.notifySessionVerified({kind:'send_success',at:now-1,accountId:'123456789'}); assert.ok(resumed.status().recovery.sendFaultAt);
 await resumed.notifySessionVerified({kind:'send_success',at:now+1});
 assert.equal(resumed.status().recovery.sendFaultAt,null); assert.equal(resumed.status().recovery.restoredAt,now);
 assert.equal(onlineCallbacks,2);
 resumed.close();
});

test('OneBot 全局暂停跨重启保留，同号只读在线唤醒验证投递，切换新 QQ 账号登录直接解除旧号锁定', async t => {
 const dir=folder(t);
 const config={...defaultConfig(),emailAlertsEnabled:false};
 const meter=new TokenUsageService(dir);
 let status={qq:{state:'online'},onebot:{reachable:true,online:true},account:{fromOnebot:true,userId:'123456789'}};
 let verifies=0, resumes=0, interrupted=false;
 const options={onQqOffline:()=>{interrupted=true;},onQqAvailable:()=>{interrupted=false;},
   onDeliveryVerify:()=>{assert.equal(interrupted,false);verifies++;},onOnline:()=>{resumes++;}};
 const makeOps=()=>new Operations(dir,{config},{log(){}},{status:async()=>status},meter,options);
 const ops=makeOps();
 t.after(()=>ops.close());
 await ops.tick();
 assert.equal(ops.qqDeliveryState(),'ready');
 status={qq:{state:'unknown'},onebot:{reachable:false,errorKind:'timeout'}};
 await ops.tick();
 assert.equal(ops.qqDeliveryState(),'ready','未知超时不证明全局不可用');
 assert.equal(interrupted,false);
 status={qq:{state:'unknown'},onebot:{reachable:false,errorKind:'unreachable'}};
 await ops.tick();
 assert.equal(ops.qqDeliveryState(),'blocked');
 assert.equal(ops.status().recovery.faultAccountId,'123456789');
 assert.equal(interrupted,true);
 ops.close();
 const restarted=makeOps();
 t.after(()=>restarted.close());
 assert.equal(restarted.qqDeliveryState(),'blocked');
 status={qq:{state:'online'},onebot:{reachable:true,online:true},account:{fromOnebot:true,userId:'123456789'}};
 await restarted.tick();
 assert.equal(restarted.qqDeliveryState(),'verify');
 assert.equal(verifies,1);
 assert.equal(resumes,0);
 await restarted.notifySessionVerified({kind:'send_success',at:Date.now(),accountId:'123456789'});
 assert.equal(restarted.qqDeliveryState(),'ready');
 assert.equal(resumes,1);
 // 旧账号再次被踢下线进入人工熔断，切换为新 QQ 账号在线后应直接解锁。
 status={qq:{state:'offline',confirmedOffline:true},onebot:{reachable:true,online:false},account:{fromOnebot:false,userId:''}};
 await restarted.notifyImmediateOffline({kind:'kicked',accountId:'123456789'});
 assert.equal(restarted.status().recovery.circuitOpen,true);
 assert.equal(restarted.qqDeliveryState(),'blocked');
 status={qq:{state:'online'},onebot:{reachable:true,online:true},account:{fromOnebot:true,userId:'987654321'}};
 await restarted.tick();
 assert.equal(restarted.status().recovery.circuitOpen,false);
 assert.equal(restarted.qqDeliveryState(),'ready');
 assert.equal(resumes,2);
});

test('同号恢复需严格核验时间与在线账号，切换新 QQ 账号后可直接恢复', async t => {
 const dir=folder(t), config={...defaultConfig(),emailAlertsEnabled:false};
 let now=Date.parse('2026-11-20T10:00:00+08:00'), currentAccount='123456789';
 const napcat={status:async()=>({qq:{state:'online'},onebot:{reachable:true,online:true},
   account:{fromOnebot:true,userId:currentAccount}})};
 const makeOps=()=>new Operations(dir,{config},{log(){}},napcat,new TokenUsageService(dir),{now:()=>now});
 const ops=makeOps();
 await ops.notifyImmediateOffline({kind:'kicked',accountId:'123456789'});
 now += 1000;
 await ops.notifyImmediateOffline({kind:'send_link',accountId:'123456789'});
 assert.equal(ops.status().recovery.faultAccountId,'123456789');
 ops.close();
 const resumed=makeOps();
 await resumed.notifySessionVerified({kind:'send_success',at:now-1,accountId:'123456789'});
 assert.ok(resumed.status().recovery.sendFaultAt,'旧故障后的成功发送不能确认后续发送故障已恢复');
 await resumed.notifySessionVerified({kind:'send_success',at:now+1,accountId:'987654321'});
 assert.ok(resumed.status().recovery.sendFaultAt,'上报账号与当前 OneBot 实际在线账号不一致不能解除故障');
 currentAccount='987654321';
 await resumed.notifySessionVerified({kind:'send_success',at:now+1,accountId:currentAccount});
 assert.equal(resumed.status().recovery.sendFaultAt,null,'切换新 QQ 账号实际发送成功后应解除旧号故障');
 resumed.close();

 const legacyDir=folder(t);
 writeFileSync(join(legacyDir,'operations.json'),JSON.stringify({reports:{},recovery:{sendFaultAt:now,faultAt:now,faultKind:'send_link'}}));
 const legacy=new Operations(legacyDir,{config},{log(){}},napcat,new TokenUsageService(legacyDir),{now:()=>now});
 assert.equal(legacy.status().recovery.faultAccountId,null);
 await legacy.notifySessionVerified({kind:'send_success',at:now+1,accountId:currentAccount});
 assert.equal(legacy.status().recovery.sendFaultAt,null);
 legacy.close();
});

test('取登录二维码失败只发后台链接告警，不自动重启 QQ', async t => {
 const dir=folder(t); let now=Date.parse('2026-11-20T10:00:00+08:00'), qrCalls=0, restartCalls=0;
 const sent=[];
 const config={...defaultConfig(),emailAlertsEnabled:true,consolePublicUrl:'https://bot.example'};
 const bot={log(){},logs:[{time:new Date(now-1000).toISOString(),level:'warn',message:'OneBot 反向 WebSocket 心跳超时，主动断开死链'}]};
 const napcat={
   status:async()=>({qq:{state:'offline',label:'QQ 离线',confirmedOffline:true},onebot:{reachable:true,online:false},webui:{authenticated:true}}),
   qrcode:async()=>{qrCalls++;throw Error('二维码接口暂不可用');},
   restart:async()=>{restartCalls++;}
 };
 const opts={now:()=>now,autoRecovery:false,qrRetryAttempts:2,qrRetryDelayMs:0,
   sendMail:async(_config,_subject,text,html,attachments)=>sent.push({text,html,attachments})};
 const ops=new Operations(dir,{config},bot,napcat,new TokenUsageService(dir),opts);
 await ops.tick(); await ops.tick(); await ops.tick();
 assert.equal(qrCalls,2);
 assert.equal(restartCalls,0);
 assert.equal(sent.length,1);
 assert.match(sent[0].text,/https:\/\/bot\.example\/#connection/);
 assert.match(sent[0].text,/最近两分钟 Bot 运行日志\n2026-11-20 09:58:00 至 2026-11-20 10:00:00（北京时间）\n09:59:59 OneBot 消息链路心跳超时/);
 assert.match(sent[0].html,/<h1[^>]*>QQ 连接异常<\/h1>/);
 assert.match(sent[0].html,/href="https:\/\/bot\.example\/#connection"/);
 assert.match(sent[0].html,/09:59:59<\/td>\s*<td[^>]+>OneBot 消息链路心跳超时/);
 assert.doesNotMatch(sent[0].html,/cid:qq-login-qr/);
 assert.equal(sent[0].attachments,undefined);
 ops.close();
 const resumed=new Operations(dir,{config},{log(){}},napcat,new TokenUsageService(dir),opts);
 await resumed.tick();
 assert.equal(sent.length,1,'邮件去重状态在重启后仍有效');
 assert.equal(restartCalls,0);
 resumed.close();

 const successDir=folder(t), sentWithQr=[];
 const qrNapcat={...napcat,qrcode:async()=>({url:'https://bot.example/qr'})};
 const withQr=new Operations(successDir,{config},bot,qrNapcat,new TokenUsageService(successDir),{
   ...opts,renderQr:async()=>Buffer.from('test-image'),
   sendMail:async(_config,_subject,text,html,attachments)=>sentWithQr.push({text,html,attachments})
 });
 await withQr.tick(); await withQr.tick(); await withQr.tick();
 assert.equal(sentWithQr.length,1);
 assert.equal(sentWithQr[0].attachments?.[0].filename,'qq-login-qrcode.png');
 assert.match(sentWithQr[0].html,/cid:qq-login-qr/);
 assert.match(sentWithQr[0].html,/最近两分钟 Bot 运行日志/);
 assert.match(sentWithQr[0].html,/09:59:59<\/td>\s*<td[^>]+>OneBot 消息链路心跳超时/);
 withQr.close();
});

test('排队的实时掉线保留收到事件时的日志窗口', async t => {
 const dir=folder(t);
 let now=Date.parse('2026-11-21T10:00:00+08:00');
 const config={...defaultConfig(),emailAlertsEnabled:true};
 const bot={log(){},logs:[{time:new Date(now).toISOString(),source:'napcat_offline',level:'warn',
  message:'收到 NapCat 实时离线事件：你的账号当前登录已失效，请重新登录。'}]};
 let sent;
 const delivered=new Promise(resolve=>{sent=resolve;});
 const ops=new Operations(dir,{config},bot,{status:async()=>({qq:{state:'offline'},onebot:{reachable:false}})},
  new TokenUsageService(dir),{now:()=>now,sendMail:async(_config,_subject,text,html)=>sent({text,html})});
 t.after(()=>ops.close());
 ops.busy=true;
 await ops.notifyImmediateOffline({kind:'kicked',reason:'<script>TEST</script>'});
 now+=180000;
 bot.logs.length=0;
 ops.busy=false;
 ops.drainPendingImmediateOffline();
 const {text,html}=await delivered;
 assert.match(text,/09:58:00 至 2026-11-21 10:00:00/);
 assert.match(text,/10:00:00 NapCat 上报 QQ 登录会话已失效/);
 assert.match(html,/&lt;script&gt;TEST&lt;\/script&gt;/);
 assert.doesNotMatch(html,/<script>/);
});

test('busy 时明确失效立即持久化；旧无类型熔断迁移为 manual；三次确认离线才允许恢复', async t => {
 const dir=folder(t); let now=Date.parse('2026-11-20T10:00:00+08:00'), mode='unknown', attempts=0;
 const config={...defaultConfig(),emailAlertsEnabled:false};
 const napcat={status:async()=>({qq:{state:mode==='offline'?'offline':'unknown',confirmedOffline:mode==='offline'},onebot:{reachable:false,online:false}}),
   attemptAutoRecovery:async()=>{attempts++;return {attempted:false,recovered:false,circuitOpen:false};}};
 const ops=new Operations(dir,{config},{log(){}},napcat,new TokenUsageService(dir),{now:()=>now,sendMail:async()=>assert.fail('disabled')});
 ops.busy=true; await ops.notifyImmediateOffline({kind:'session_invalid'});
 assert.equal(new Operations(dir,{config},{log(){}},napcat,new TokenUsageService(dir),{now:()=>now}).status().recovery.circuitKind,'manual');
 ops.busy=false; ops.close();
 const dir2=folder(t); const fresh=new Operations(dir2,{config},{log(){}},napcat,new TokenUsageService(dir2),{now:()=>now});
 for(let i=0;i<4;i++) await fresh.tick(); assert.equal(attempts,0);
 mode='offline'; await fresh.tick(); await fresh.tick(); assert.equal(attempts,0); await fresh.tick(); assert.equal(attempts,1);
 fresh.close();
 const dir3=folder(t); writeFileSync(join(dir3,'operations.json'),JSON.stringify({reports:{},recovery:{circuitOpen:true,attempts:[]}}));
 const legacy=new Operations(dir3,{config},{log(){}},napcat,new TokenUsageService(dir3),{now:()=>now});
 assert.equal(legacy.status().recovery.circuitKind,'manual'); await legacy.tick(); assert.equal(attempts,1); legacy.close();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '../src/views.js';
import { Screen } from '../src/screen.js';
import { Popup } from '../src/widgets.js';
import { T } from '../src/theme.js';
import { CachePanel } from '../src/cache-panel.js';
import { savePrivacySettings, clearHistory, loadLocalState, saveTuiConfig } from '../src/config.js';
import { listNamedLayouts } from '../src/state/windows.js';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(),'neotui-workbench-'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const type = (app,s) => { for (const text of s) app.onEvent({type:'text', text}); };
const key = (app,name) => app.onEvent({type:'key',name});
const paint = app => { app.renderFrame(); return app.screen.prev.map(r=>r.map(c=>c.ch).join('')).join('\n'); };
const messages = session => Array.from({length:45},(_,i)=>({event:{type:i%2?'assistant/message':'user/message',seq:i+1,
  data:{ message:{id:`${session}:${i}`,content:[{type:'text',text:`${session}-message-${i}`}]}}}}));
async function fixture(create = () => ({sessionId:'B'})) {
  const sessions=['A','B','C'].map(sessionId=>({sessionId,cwd:'/project',projections:{values:{title:`Session ${sessionId}`}}}));
  const api={current:true,modern:true,base:'http://localhost:1111',call:async(method,payload)=>{
    if(method==='session.list')return {items:sessions};
    if(method==='session.history')return {events:messages(payload.sessionId)};
    if(method==='session.create')return create();
    if(method==='session.prompt')throw Error('unexpected prompt');
    return {items:[]};
  }};
  const app=new App({api,screen:new Screen(160,38),term:{output:{write(){}}},log(){}});
  app.sessions=sessions; await app.openSession('A'); await tick(); return app;
}

test('App paints two distinct transcripts and drafts; click, independent scroll, swap, zoom and saved layout agree', async()=>{
  const app=await fixture();
  app.chat.input.insert('draft-A'); app.chat.view.follow=false; app.chat.view.scrollY=6;
  type(app,'pr'); await tick(); assert.equal(app.currentSession,'B');
  app.chat.input.insert('draft-B');
  const both=paint(app);
  for(const s of ['A-message-43','B-message-44','draft-A','draft-B','W1','W2']) assert.ok(both.includes(s),s);
  const bottom=app.chat.view.scrollY;
  app.onEvent({type:'mouse',kind:'wheel-up',x:36,y:6});
  assert.equal(paint(app).includes('A-message-44'),false);
  assert.equal(app.chat.view.scrollY,bottom);
  app.onEvent({type:'mouse',kind:'press',button:0,x:36,y:6}); await tick();
  assert.equal(app.currentSession,'A'); assert.equal(app.chat.input.value,'draft-A'); assert.equal(app.chat.view.scrollY,6);
  type(app,'px'); assert.ok(app.chat.x>80); type(app,'pz'); assert.equal(app.chat.x,app.sidebarWidth);
  assert.ok(!paint(app).includes('draft-B')); type(app,'pzps');
  const next=await fixture(); assert.equal(await next.restoreLayout(),true); await tick();
  assert.equal(next.currentSession,'A'); assert.equal(next.mainLeafCount(),2); assert.ok(next.chat.x>80);
  assert.equal(next.chat.view.scrollY,6); assert.ok(paint(next).includes('B-message-43'));
  next.resize(30,12); paint(next); next.resize(160,38); assert.ok(paint(next).includes('B-message-43'));
});

test('new windows and sessions do not reuse unrelated workspace drafts',async()=>{
  for (const split of [false,true]) {
    const app=await fixture();
    Object.assign(app.sessions.find(s=>s.sessionId==='C'),{blank:true,cwd:'/unrelated'});
    if(split) type(app,'pr'); else await app.newSession();
    await tick(); assert.equal(app.currentSession,'B');
  }
});

test('a pending split never edits the old draft, takes focus after closing or duplicates its prompt',async()=>{
  let resolve;const created=new Promise(r=>resolve=r);
  const app=await fixture(()=>created);app.chat.input.insert('stay here');type(app,'pr');
  type(app,' '); assert.ok(!app.overlay); app.onEvent({type:'key',name:'char',ctrl:true,key:'o'}); assert.ok(!app.overlay);
  type(app,'i');app.onEvent({type:'paste',text:'different'});key(app,'enter');
  assert.equal(app.chat.input.value,'stay here');assert.equal(app.outbox.jobs.size,0);
  type(app,'pc'); resolve({sessionId:'B'}); await tick();assert.equal(app.currentSession,'A');
  assert.equal(app.mainLeafCount(),1);assert.equal(app.chat.input.value,'stay here');
});

test('late new-session response cannot take over an explicit session switch',async()=>{
  let resolve;const created=new Promise(r=>resolve=r);const app=await fixture(()=>created);
  const pending=app.newSession();await app.openSession('C');resolve({sessionId:'B'});await pending;
  assert.equal(app.currentSession,'C'); assert.equal(app.chat.sessionId,'C');
});

test('leader, palette and Vim actions route both text and key events without hijacking INSERT', async()=>{
  const app=await fixture();type(app,' ');assert.match(paint(app),/快捷导航/);type(app,'ss');
  assert.equal(app.overlay.constructor.name,'SessionLibrary');key(app,'escape');
  type(app,':');assert.ok(app.overlay.items.some(it=>it.hint==='/monitor'));key(app,'escape');
  type(app,'i');type(app,' :z/');assert.equal(app.chat.input.value,' :z/');key(app,'escape');
  type(app,'zM');assert.equal(app.chat.thinkMode,'collapsed');type(app,'zR');assert.equal(app.chat.thinkMode,'expanded');
  const y=app.chat.view.scrollY;app.onEvent({type:'key',name:'char',ctrl:true,key:'u'});assert.ok(app.chat.view.scrollY<y);
  type(app,'/');type(app,'message');key(app,'enter');const first=app.findIndex;type(app,'n');assert.notEqual(first,app.findIndex);type(app,'N');assert.equal(first,app.findIndex);
  assert.equal(app.outbox.jobs.size,0);
});

test('cache diagnostics open locally, keep the draft and dispose on session change', async () => {
  const app = await fixture();
  const usage = { uncachedInputTokens: 25, cacheReadTokens: 75, cacheWriteTokens: 0, outputTokens: 10 };
  app.projections.tokenUsage = usage;
  app.projections.contextPressure = { pressureTokens: 35000, contextWindow: 128000 };
  app.projections.sessionStats = { steps: 12, turns: 3, decodeTokens: 50, decodeMs: 900 };
  app.sessions[0].cwd = '/long/'.repeat(50);
  for (const width of [160, 80, 36]) {
    app.resize(width, 28);
    assert.match(paint(app), /命中75%/);
  }
  app.resize(160, 38); paint(app);
  app.chat.input.setValue('preserved');
  const original = app.api.call;
  const requests = [];
  app.api.call = async (method, payload, options) => {
    if (method === 'session.history' && payload.sessionId === 'A') {
      requests.push({ payload, signal: options.signal });
      return { events: [{ event: { type: 'assistant/message', seq: 45, data: {
        message: { source: { provider: 'demo', model: 'test-m' } }, usage: { inputTokens: 25, cacheReadTokens: 75, totalTokens: 110, outputTokens: 10 },
      } } }] };
    }
    return original(method, payload, options);
  };
  app.onEvent({ type: 'mouse', kind: 'press', button: 0, x: app.screen.w - 4, y: app.status.y + 1 });
  await tick();
  assert.ok(app.fullBuffer instanceof CachePanel);
  assert.match(paint(app), /缓存诊断/);
  assert.equal(requests[0].payload.throughSeq, 45);
  assert.equal(app.fullBuffer.summary.all.hit, .75);
  key(app, 'tab'); assert.match(paint(app), /test-m/); key(app, 'escape');
  type(app, ' sc'); assert.ok(app.fullBuffer instanceof CachePanel); type(app, 'q');
  app.onEvent({ type: 'text', text: ' sc' }); assert.ok(app.fullBuffer instanceof CachePanel); type(app, 'q');
  type(app, ' '); app.onEvent({ type: 'text', text: 'sc' }); assert.ok(app.fullBuffer instanceof CachePanel); type(app, 'q');
  assert.equal(app.chat.input.value, 'preserved');
  app.chat.input.setValue('/cache'); app.chat.input.onKey({ type: 'key', name: 'enter' });
  assert.ok(app.fullBuffer instanceof CachePanel);
  assert.equal(app.outbox.jobs.size, 0);
  const last = requests.at(-1);
  await app.openSession('C');
  assert.equal(app.fullBuffer, null); assert.equal(last.signal.aborted, true);
  assert.equal(app.currentSession, 'C');
});

test('slash candidates scroll with selection and click completes without submission', async () => {
  const app = await fixture(); type(app, 'i/');
  const input = app.chat.input;
  for (let n = 0; n < 9; n++) key(app, 'down');
  paint(app);
  const { first, n, y0, w } = app.chat.commandMenu;
  assert.ok(first > 0);
  const chosen = input.cmds[input.cmdIdx].name;
  const row = app.screen.prev[y0 + n - 1].slice(app.chat.x, app.chat.x + w);
  assert.ok(row.every(cell => cell.bg === T.MENUSEL));
  assert.ok(row.map(cell => cell.ch).join('').includes(chosen));
  app.onEvent({ type: 'mouse', kind: 'press', button: 0, x: app.chat.x + w - 1, y: y0 + n - 1 });
  assert.equal(input.value, chosen + ' ');
  assert.equal(app.outbox.jobs.size, 0);
});

test('failed file placeholders block send, not local commands; privacy clear does not resurrect saved text', async()=>{
  const app=await fixture();const {input}=app.chat;app.chat.attachments.push({binary:true});
  input.setValue('do not send');input.onKey({type:'key',name:'enter'});assert.equal(input.value,'do not send');
  assert.equal(app.outbox.jobs.size,0);input.setValue('/privacy');input.onKey({type:'key',name:'enter'});assert.equal(app.overlay.constructor.name,'PrivacyPanel');
  app.closeOverlay();savePrivacySettings({persistDrafts:true});input.insert('memory only after clear');await app.openSession('B');
  assert.equal(loadLocalState('drafts',app.drafts.key('A')),'memory only after clear');
  clearHistory('drafts');app.onPrivacyChange();await app.openSession('A');await app.openSession('C');
  assert.equal(loadLocalState('drafts',app.drafts.key('A')),null);savePrivacySettings({persistDrafts:false});
});

test('popup accelerators treat regex punctuation literally',()=>{
  let count=0;const p=new Popup({buttons:[{label:'(y)'}],onAction:()=>count++});
  for(const text of '[.*+?\\')p.onKey({type:'text',text});assert.equal(count,0);
  p.onKey({type:'text',text:'Y'});assert.equal(count,1);
});

test('restart does not drop unsaved drafts or attachments in background windows',async()=>{
  const app=await fixture();app.chat.input.insert('protected draft');await app.openSession('B');
  await app.restartApp();assert.match(app.toastMsg,/未保存的草稿/);
  app.drafts.get('A').attachments.push({receiptId:'pending'});
  await app.restartApp();assert.match(app.toastMsg,/附件/);
});

test('combined terminal reads accept full chords, but not in paste or INSERT',async()=>{
  const app=await fixture();app.onEvent({type:'text',text:' ss'});assert.equal(app.overlay.constructor.name,'SessionLibrary');key(app,'escape');
  app.onEvent({type:'text',text:'pr'});await tick();assert.equal(app.currentSession,'B');
  type(app,'i');app.onEvent({type:'text',text:'pr'});app.onEvent({type:'paste',text:' ss'});
  assert.equal(app.chat.input.value,'pr ss');assert.equal(app.mainLeafCount(),2);
});

test('welcome hints reflect the active mode; literal ? opens help only in NORMAL',async()=>{
  const app=await fixture(); app.chat.nodes=[]; app.sessions[0].blank=true;
  const normal=paint(app);
  assert.match(normal,/i 输入.*Space 导航.*: 命令.*\? 帮助/);
  assert.doesNotMatch(normal,/模式: 标准模式|未选会话|Shift\+Enter/);
  type(app,'?'); assert.match(app.overlay.title,/对话帮助/); key(app,'escape');
  type(app,'i'); const editing=paint(app);
  assert.match(editing,/Enter 发送.*Ctrl\+J 换行.*Esc 返回正文/);
  assert.doesNotMatch(editing,/Space 导航|F9 切换|Ctrl\+Space|Shift\+Tab 切标签/);
  type(app,'?'); assert.equal(app.chat.input.value,'?'); assert.equal(app.overlay,null);
  key(app,'escape'); app.focus(app.sidebar); type(app,'?'); assert.match(app.overlay.title,/侧栏帮助/);
});

test('welcome follows remapped keys on narrow screens and clicks use the rendered labels',async t=>{
  t.after(()=>saveTuiConfig({leaderKey:null,keyBindings:{}}));
  saveTuiConfig({leaderKey:';',keyBindings:{insert:{key:'a',mode:'normal'},modePicker:{key:'F8',mode:'normal'}}});
  const app=await fixture(); app.chat.nodes=[]; Object.assign(app.sessions[0],{blank:true,agentPreset:'standard'});
  app.resize(80,26); const normal=paint(app);
  assert.match(normal,/a 输入.*; 导航/); assert.match(normal,/F8 切换.*Ctrl\+R Logo/);
  for(const [label,title] of [['F8',/Agent 预设/],['Ctrl\+R',/欢迎页 logo/]]) {
    const y=app.screen.prev.findIndex(r=>r.map(c=>c.ch).join('').includes('F8 切换'));
    const x=app.screen.prev[y].findIndex((c,i,r)=>r.slice(i,i+label.length).map(cc=>cc.ch).join('')===label);
    assert.ok(x>=0);app.onEvent({type:'mouse',kind:'press',button:0,x,y});assert.match(app.overlay.title,title);
    app.onEvent({type:'mouse',kind:'release',button:0,x,y});key(app,'escape');paint(app);
  }
  type(app,';');assert.equal(app.overlay.constructor.name,'Leader');key(app,'escape');
  type(app,'a');assert.equal(app.focused,app.chat.input);
});

test('global help renders outside the transcript and dismissed dialogs return keyboard focus',async()=>{
  const app=await fixture();app.showHelp({});assert.match(paint(app),/全局帮助/);key(app,'escape');
  app.focus(app.chat);app.showGoal();app.closeOverlay();assert.equal(app.focused,app.chat);
  for(const cmd of ['/connect','/outbox','/privacy','/sessions','/export','/tools','/notifications','/agents','/diff','/search']) {
    app.chat.send(cmd);await tick();assert.ok(app.overlay || app.fullBuffer,cmd);paint(app);
    for(let i=0;i<3 && (app.overlay || app.fullBuffer);i++)key(app,'escape');
    assert.ok(!app.overlay && !app.fullBuffer,cmd);assert.equal(app.focused,app.chat,cmd);
  }
});

test('long transcript render cache stays bounded and retains newest rows', async () => {
  const app = await fixture();
  const nodes = Array.from({ length: 1500 }, (_, i) => ({
    kind: "system", id: `perf-${i}`, text: `cached diagnostic row ${i}`,
  }));
  app.chat.nodes = nodes;
  app.chat.cache.clear();
  app.chat.queueRebuild();
  app.renderFrame();
  assert.ok(app.chat.cache.size <= 1200, `cache has ${app.chat.cache.size} entries`);
  assert.ok([...app.chat.cache.keys()].some(key => key.startsWith("1499|")), "newest transcript node remains cached");
  assert.ok(![...app.chat.cache.keys()].some(key => key.startsWith("0|")), "oldest node was evicted first");
});

test('named layouts save, list, restore and delete without replacing the default layout', async () => {
  const app = await fixture();
  assert.equal(app.saveCurrentLayout(), true);
  assert.equal(app.saveNamedLayout('review'), true);
  assert.ok(listNamedLayouts(app).some(layout => layout.name === 'review'));
  assert.equal(app.saveNamedLayout('bad\nname'), false);
  assert.equal(await app.restoreLayout('review'), true);
  assert.equal(app.currentSession, 'A');
  assert.equal(app.deleteNamedLayout('review'), true);
  assert.ok(!listNamedLayouts(app).some(layout => layout.name === 'review'));
  assert.ok(await app.restoreLayout(), 'unnamed layout remains available after the named layout is deleted');
});

test('Host text and malformed hyperlinks cannot inject OSC or CSI sequences',()=>{
  const s=new Screen(40,8);
  s.text(0,0,'hi\x1b]52;c;YWJj\x07\x9b31m');
  s.text(0,1,'link',{link:'https://example.org/\x1b\\\x1b[9J'});
  assert.doesNotMatch(s.render(),/\x1b\]52|\x07|\x9b|\x1b\[9J|example.org/);
});

test('approval remains visible above modal panels, and reload cannot dismiss it',async()=>{
  const app=await fixture();app.chat.send('/tools');
  app.injectFrame({type:'approval/requested',sessionId:'A',approvalId:'a',reason:'confirm-action'});
  const pending=app.popup;assert.match(paint(app),/confirm-action/);
  await app.softReload();assert.equal(app.popup,pending);assert.ok(app.fullBuffer);
  app.finishPrompt();key(app,'escape');assert.equal(app.fullBuffer,null);
});

test('search jumps to a tool result by call id and - returns to the same results',async()=>{
  const app=await fixture(); const orig=app.api.call;
  app.api.call=async(m,p)=>m==='session.history'?{events:[...messages('C'),{event:{type:'tool/call',seq:46,data:{callId:'t1',name:'read',arguments:'{}'}}},{event:{type:'tool/result',seq:47,data:{message:{source:{callId:'t1'},content:[{type:'text',text:'needle'}]}}}}]}:orig(m,p);
  app.showAdvancedSearch(); const panel=app.fullBuffer; paint(app);
  await app.jumpToSearchResult({sessionId:'C',callId:'t1',kind:'tool',match:'needle'},panel);paint(app);
  assert.equal(app.currentSession,'C');assert.equal(app.searchQuery,'needle');
  const item=app.chat.blockItems[app.chat.blockSel];
  assert.equal(app.searchQueryTarget.nodeKey,item.nodeKey);
  assert.equal(app.chat.nodes[item.nodeIdx].blocks[app.searchQueryTarget.blockIdx].callId,'t1');
  type(app,'-'); assert.equal(app.fullBuffer,panel);
});

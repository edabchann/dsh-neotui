import test from 'node:test';
import assert from 'node:assert/strict';
import { Screen } from '../src/screen.js';
import { T, setThemePreview, clearThemePreview } from '../src/theme.js';
import { SidebarTree } from '../src/sidebar.js';
import { OutboxPanel } from '../src/outbox-panel.js';
import { Leader } from '../src/leader.js';
import { ConnectionPanel } from '../src/connection-panel.js';
import { UploadPicker } from '../src/file-picker.js';
import { AdvancedSearchPanel } from '../src/search-panel.js';

const press = (x, y) => ({ type:'mouse', kind:'press', x, y, button:0 });
const row = (screen, y, x, width, bg) => assert.ok(screen.cells[y].slice(x,x+width).every(cell => cell.bg === bg), `expected solid ${bg} at ${x},${y} for ${width} cells`);
const text = screen => screen.cells.map(r => r.map(c => c.ch).join('')).join('\n');
const mock = () => ({ screen:new Screen(106, 28), redraw(){}, focus(){}, closeOverlay(){}, api:{} });

for (const theme of ['dark','light']) test(`sidebar ${theme}: whole-row focus stays inside panel; scrolled header is not a session`, t => {
  setThemePreview(theme); t.after(clearThemePreview);
  const app = mock(), s = app.screen, opens = [];
  app.openSession = id => opens.push(id);
  const panel = new SidebarTree(app);
  Object.assign(panel, { x:3, y:2, h:7, w:23, focused:true });
  panel.setData([], Array.from({length:10}, (_, i) => ({ sessionId:`s${i}`, projections:{values:{title:'短'}} })));
  s.clear(-1, 123); panel.render(s);
  row(s,2,3,22,T.ACCENT); row(s,4,3,22,T.MENUSEL); row(s,5,3,22,T.BG2);
  assert.equal(s.cells[4][26].bg,123);
  panel.move(1); panel.render(s);
  row(s,4,3,22,T.BG2); row(s,5,3,22,T.MENUSEL);
  panel.scroll(4); panel.render(s);
  panel.onMouse(press(5,2)); panel.onMouse(press(5,3)); panel.onMouse(press(25,4));
  assert.deepEqual(opens,[]);
  panel.onMouse(press(5,4)); assert.deepEqual(opens,['s3']);
  panel.focused=false; panel.render(s);
  row(s,2,3,22,T.PANEL); row(s,4,3,22,T.BG2);
  panel.h=1; s.clear(-1,123); panel.render(s); row(s,3,3,23,123);
});

test('outbox: click and wheel share keyboard selection; mouse cancels pending confirmation', () => {
  const app=mock(), s=app.screen;
  const jobs=new Map(['a','b','c'].map(id => [id,{sessionId:id,requestId:id,text:'待发送',state:'failed'}]));
  app.chat={outbox:{jobs}};
  const panel=new OutboxPanel(app); panel.render(s);
  const {x,y,w}=panel;
  row(s,y+1,x+1,w-2,T.MENUSEL);
  panel.onKey({type:'text',text:'d'}); assert.ok(panel.armed);
  panel.onMouse(press(x+2,y+2)); assert.equal(panel.armed,null);
  panel.render(s); row(s,y+2,x+1,w-2,T.MENUSEL);
  panel.onMouse({kind:'wheel-down',x:x+2,y:y+2}); assert.equal(panel.sel,2);
  panel.onKey({type:'key',name:'up'}); assert.equal(panel.sel,1);
  jobs.delete('a'); panel.onMouse(press(x+2,y+2)); assert.equal(panel.sel,0);
  s.resize(22,4); panel.render(s); row(s,1,panel.x+1,panel.w-2,T.MENUSEL);
  assert.equal(s.cells[0][panel.x+panel.w-1].ch,'╮');
});

test('connection: masked input survives narrow resize without drawing outside the frame', () => {
  const app=mock(),s=app.screen,panel=new ConnectionPanel(app);
  panel.onKey({type:'paste',text:'sample-value'});
  for (const [w,h] of [[106,28],[22,6],[6,3],[60,10]]) {
    s.resize(w,h); panel.render(s);
    assert.doesNotMatch(text(s),/sample|value/);
    assert.ok(panel.x>=0 && panel.y>=0 && panel.x+panel.w<=w && panel.y+panel.h<=h);
    if (w>=14) {
      row(s,panel.input.y,panel.input.x,panel.input.w,T.PANEL);
      assert.equal(s.cells[panel.y][panel.x+panel.w-1].ch,'╮');
    }
  }
  panel.onMouse(press(panel.input.x+1,panel.input.y)); assert.equal(panel.input.cursor,0);
  panel.dispose(); assert.equal(panel.input.value,'');
});

test('leader: s c and clicks open the same cache diagnostic on a resized single column', () => {
  const app=mock(),s=app.screen; let count=0; app.showCache=()=>count++;
  const panel=new Leader(app);
  panel.onKey({type:'text',text:'s'}); panel.onKey({type:'text',text:'c'}); assert.equal(count,1);
  const second=new Leader(app); second.render(s);
  second.onMouse(press(second.x+36,second.y+1)); assert.equal(second.group,'s');
  s.resize(19,13); second.render(s);
  assert.match(text(s),/缓存诊断/); assert.equal(s.cells[second.y][18].ch,'╮');
  second.onMouse(press(second.x+5,second.y+7)); assert.equal(count,2);
});

test('picker: current column focus, click, compact fallback and filter use the resized bounds', () => {
  const app=mock(), s=app.screen;
  const panel=new UploadPicker(app,{startPath:'/mock',source:'host'});
  panel.rowsFor=()=>[{name:'mock',path:'/mock',kind:'dir'}];
  panel.all=['一个文件','另一个文件'].map(name=>({path:`/mock/${name}`,name,kind:'text'}));
  panel.preview=()=>['preview'];
  panel.render(s);
  const {x,y,w}=panel.listRect;
  row(s,y,x,w,T.MENUSEL); row(s,y+1,x,w,T.BG); row(s,y,panel.x+1,x-panel.x-2,T.PANEL);
  panel.onMouse(press(x+w-1,y+1)); assert.equal(panel.sel,1);
  panel.onMouse(press(x+w,y)); assert.equal(panel.sel,1,'separator is inert');
  panel.startFilter(); s.resize(29,9); panel.render(s);
  assert.doesNotMatch(text(s),/preview/); assert.match(text(s),/另一个文件/);
  row(s,2,1,27,T.MENUSEL); assert.equal(panel.filterInput.y,7);
  assert.equal(s.cells[0][28].ch,'╮'); assert.equal(s.cells[7][28].ch,'│');
  panel.onMouse({kind:'wheel-up',x:5,y:2}); assert.equal(panel.sel,0);
});

test('search: results lose active highlight while editing; tiny layout discards stale mouse targets', () => {
  const app=mock(), s=app.screen, panel=new AdvancedSearchPanel(app);
  panel.scan={hits:[1,2].map(seq=>({seq,role:'user',kind:'text',text:'demo',title:'示例',match:'demo',offset:0}))};
  panel.relayout(0,0,s.w,s.h); panel.render(s);
  row(s,panel.listY,panel.listX,panel.listWidth,T.PANEL);
  panel.onMouse(press(panel.listX,panel.listY+1)); panel.render(s);
  row(s,panel.listY+1,panel.listX,panel.listWidth,T.SELBG);
  assert.equal(panel.selected,1); assert.equal(s.cells[panel.preview.y+2][panel.preview.x].bg,T.BG);
  s.resize(24,9); panel.relayout(0,0,24,9); panel.render(s);
  panel.onMouse(press(2,panel.listY)); assert.equal(panel.selected,1);
});

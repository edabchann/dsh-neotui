import test from 'node:test';
import assert from 'node:assert/strict';
import { T, THEMES, setThemePreview, clearThemePreview } from '../src/theme.js';
import { Screen } from '../src/screen.js';
import { ScrollView, List, Menu, Popup } from '../src/widgets.js';
import { ArchivePanel, ControlPanel, ModelPickerBuffer, Picker, SettingsPanel, TasksPage } from '../src/panels.js';

const key = name => ({ type: 'key', name });
const press = (x, y) => ({ type: 'mouse', kind: 'press', x, y, button: 0 });
const fakeApp = (w = 46, h = 14) => ({
  screen: new Screen(w, h), focus() {}, toast() {}, redraw() {}, closeOverlay() {},
  api: { async call() { return {}; }, async rpcCall() { return {}; } },
});
function row(screen, x, y, width, bg) {
  for (let i = x; i < x + width; i++) assert.equal(screen.cells[y][i].bg, bg, `background at ${i},${y}`);
}
function confined(screen, panel) {
  screen.cells.forEach((cells, y) => cells.forEach(({ ch, bg }, x) => {
    if (panel.inside(x, y)) return;
    assert.equal(ch, ' ', `text outside panel (${x},${y})`);
    assert.equal(bg, -1, `fill outside panel (${x},${y})`);
  }));
}

test('whole-row surfaces are opt-in and preserve explicit inline code and links', () => {
  const screen = new Screen(24, 6);
  const view = new ScrollView({ x: 2, y: 1, w: 18, h: 3, bg: () => T.BG2, rowBg: i => i === 2 ? T.MENUSEL : undefined });
  view.setLines([[{ t: 'skip' }], [{ t: 'a' }, { t: '代码', bg: T.CODEBG, link: 'demo' }], [{ t: '选中' }], []]);
  view.reveal(3); view.render(screen);
  assert.equal(screen.cells[2][3].ch, ''); // continuation cell of a wide glyph
  assert.equal(screen.cells[1][3].link, 'demo');
  row(screen, 3, 1, 4, T.CODEBG);
  row(screen, 7, 1, 13, T.BG2);
  row(screen, 2, 2, 18, T.MENUSEL);
  row(screen, 2, 3, 18, T.BG2);
  const prose = new ScrollView({ x: 2, y: 4, w: 18, h: 1 });
  prose.setLines([[{ t: 'a', bg: T.MENUSEL }, { t: 'b' }]]);
  prose.render(screen);
  row(screen, 3, 4, 17, -1);
});

test('all palettes: list, menu and picker use live selection contrast, no bleed with long CJK hints', () => {
  const items = [{ label: '搜索命令', hint: '很长的快捷键说明'.repeat(10) }, { label: '普通行' }];
  const rect = { x: 3, y: 2, w: 22, h: 7 };
  const picker = new Picker({ ...rect, title: '标题'.repeat(20), items });
  const menu = new Menu({ ...rect, items });
  const list = new List({ ...rect, bg: () => T.BG2 });
  list.setItems([{ text: '第一项' }]);
  try {
    for (const palette of Object.keys(THEMES)) {
      setThemePreview(palette);
      for (const [widget, y] of [[picker, 4], [menu, 3], [list, 2]]) {
        const screen = new Screen(30, 12);
        widget.render(screen);
        confined(screen, widget);
        row(screen, 4, y, 20, T.MENUSEL);
        assert.equal(screen.cells[y][widget === list ? 3 : 5].fg, T.SELFG);
        if (widget !== list) assert.equal(screen.cells[2][24].ch, '╮');
      }
    }
  } finally { clearThemePreview(); }
});

test('popup clips body and buttons to its border and uses visible hit targets', () => {
  const screen = new Screen(40, 10);
  const buttons = [{ label: '返回上一页' }, { label: '继续当前操作' }];
  let clicked;
  const popup = new Popup({ x: 5, y: 1, w: 16, h: 5, buttons, lines: ['一', '二', '三', '四', '五', '六'],
    title: '过长标题'.repeat(8), rowBg: i => i === 1 ? T.MENUSEL : undefined, onAction: (_, i) => { clicked = i; } });
  popup.render(screen); confined(screen, popup);
  row(screen, 6, 3, 14, T.MENUSEL);
  assert.equal(screen.cells[5][20].ch, '╯');
  assert.equal(popup.onMouse(press(14, 4)), true);
  assert.equal(clicked, 1);
  popup.scrollable = true;
  popup.onKey(key('down')); popup.render(screen);
  row(screen, 6, 2, 14, T.MENUSEL);
  confined(screen, popup);
});

test('model picker and archived sessions follow focus with narrow viewports', async () => {
  const app = fakeApp(34, 11);
  app.api.call = async () => ({ groups: [{ id: 'test', models: [{ id: 'model' }] }] });
  const model = new ModelPickerBuffer(app);
  await new Promise(resolve => setImmediate(resolve));
  model.render(app.screen); confined(app.screen, model);
  row(app.screen, model.x + 1, model.y + 2 + model.sel - model.scroll, model.w - 2, T.MENUSEL);
  model.onMouse(press(model.x + 3, model.y + 1)); model.render(app.screen);
  row(app.screen, model.x + 1, model.y + 1, model.w - 2, T.PANEL);
  app.sessions = Array.from({ length: 20 }, (_, i) => ({ sessionId: `历史记录 ${i}` }));
  app.archivedSessionIds = app.sessions.map(s => s.sessionId);
  const archive = new ArchivePanel(app);
  archive.onKey(key('up')); archive.render(app.screen);
  assert.equal(archive.sel, 19);
  row(app.screen, archive.x + 1, archive.y + archive.h - 2, archive.w - 2, T.MENUSEL);
});

test('settings paints distinct regions; keyboard and mouse edit the highlighted row only', async () => {
  const app = fakeApp(48, 12);
  app.api.call = async () => ({ writable: true, namespaces: [{ ns: '测试空间', value: { enabled: true, n: 2 } }] });
  const panel = new SettingsPanel(app);
  panel.relayout(3, 1, 38, 9);
  await panel.load();
  const { nsList, tree } = panel;
  panel.onKey(key('tab')); panel.onKey(key('end')); panel.render(app.screen);
  row(app.screen, nsList.x, nsList.y + 3, nsList.w, T.MENUSEL);
  row(app.screen, tree.x, tree.y, tree.w, T.BG);
  panel.onKey(key('enter')); panel.onKey(key('enter')); panel.render(app.screen);
  assert.deepEqual(panel.pendingOps, [{ op: 'set', path: ['enabled'], value: false }]);
  row(app.screen, tree.x, tree.y, tree.w, T.MENUSEL);
  panel.onMouse(press(tree.x + 2, tree.y + 1)); panel.render(app.screen);
  assert.deepEqual(panel.editPath, ['n']);
  row(app.screen, tree.x, tree.y + 1, tree.w, T.MENUSEL);
  row(app.screen, tree.x, panel.input.y, tree.w, T.PANEL);
  confined(app.screen, panel);
  panel.onKey(key('escape')); panel.onKey(key('tab')); panel.onKey(key('up')); panel.onKey(key('tab'));
  assert.equal(panel.pendingOps.length, 1, 'browsing the list did not activate a namespace');
});

test('control panel keeps long columns within a narrow box and routes actions to their own tabs', () => {
  const app = fakeApp(33, 13);
  app.prefixRowsData = () => [['a', '长动作'.repeat(30), '/example', () => {}]];
  const panel = new ControlPanel(app);
  panel.plugins = [{ moduleName: 'alpha' }, { moduleName: 'beta' }];
  for (let i = 0; i < panel.pages.length; i++) {
    panel.page = i;
    panel.render(app.screen);
    confined(app.screen, panel);
    row(app.screen, panel.x + 1, panel.y + 2, panel.w - 2, T.MENUSEL);
  }
  panel.onKey({ type: 'text', text: '/' }); panel.onKey({ type: 'text', text: 'beta' });
  assert.equal(panel.items().length, 1);
  panel.page = 1;
  let edited;
  panel.editShortcut = id => { edited = id; };
  panel.onKey(key('enter'));
  assert.equal(edited, panel.shortcutItems()[0][3]);
});

test('task selection remains visible above the footer on the first frame after moving', () => {
  const app = fakeApp(52, 12);
  const tasks = new TasksPage(app);
  tasks.relayout(3, 2, 34, 6);
  tasks.groups = Array.from({ length: 15 }, (_, index) => ({ kind: 'item', index, text: `任务 ${index}` }));
  tasks.selector = tasks.groups.map(r => r.index);
  tasks.sel = 14;
  tasks.render(app.screen);
  row(app.screen, tasks.x, tasks.y + tasks.h - 2, tasks.w, T.MENUSEL);
  row(app.screen, tasks.x, tasks.y + tasks.h - 1, tasks.w, T.BG);
  confined(app.screen, tasks);
});

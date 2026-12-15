// Run `node scripts/demo.mjs` with Python 3, Pillow, fc-match and Sarasa Term SC.
// No terminal capture, Host, credentials, local sessions or model are involved.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

// A regular file can't contain a profile. Set this before the TUI imports its
// theme/config modules. Incognito also keeps pin/star changes memory-only.
for (const key of Object.keys(process.env)) if (key.startsWith('DSH_')) delete process.env[key];
Object.assign(process.env, {
  DSH_HOME: import.meta.filename, DSH_TUI_INCOGNITO: '1', DSH_TUI_USER_PREFIX: '你',
  DSH_VERSION: 'demo', TZ: 'UTC',
});
const now = Date.UTC(2026, 5, 18, 10, 24);
let elapsed = 0;
Date.now = () => now + elapsed;
const { App, Screen } = await import('../src/index.js');
const { setThemePreview, T } = await import('../src/theme.js');
setThemePreview('catppuccin-mocha');

const sessions = [];
const workspaces = [];
function workspace(id, title, names) {
  const path = `/demo/${id}`;
  const sessionIds = names.map((name, i) => {
    const sessionId = `${id}-${i}`;
    sessions.push({ sessionId, cwd: path, agentPreset: 'standard', updatedAt: now - sessions.length * 750000,
      projections: { values: { title: name } } });
    return sessionId;
  });
  workspaces.push({ workspaceId: id, title, path, sessionIds });
}
workspace('atlas', 'Atlas · 地图', ['轨迹抽稀', '边界测试', '离线瓦片', '步道海拔图', '导入 GPX']);
workspace('studio', 'Studio · 设计', ['夜间配色', '地图图例', '导出卡片', '图标对齐']);
workspace('guide', 'Guide · 文档', ['快速上手', '路线分享', '示例数据', '更新日志']);
sessions[2].running = true;

function dialogue(question, answer) {
  const content = text => [{ type: 'text', text }];
  return [
    ['turn/start', { turn: 1 }],
    ['user/message', { id: 'q', content: content(question) }],
    ['assistant/message', { message: { id: 'a', content: content(answer) } }],
    ['turn/end', { turn: 1, reason: { kind: 'stop' } }],
  ].map(([type, data], seq) => ({ event: { type, data, seq: seq + 1, time: now - 5000 + seq * 800 } }));
}
const history = {
  'atlas-0': dialogue('轨迹点太密，怎样精简又保留转弯？', [
    '## 保留转弯，合并直线',
    '用 **Douglas–Peucker** 算法。',
    '',
    '1. 连起首尾两点，找出离线段最远的点。',
    '2. 超过 `5 m`，保留该点，分两段继续。',
    '3. 否则只保留首尾。',
    '',
    '```js',
    'const points = project(track)',
    'const route = simplify(points, 5)',
    '```',
    '先把经纬度投影到以米为单位的平面坐标。',
  ].join('\n')),
  'atlas-1': dialogue('哪些情况需要单独测试？', [
    '## 轨迹抽稀 · 边界测试',
    '阈值设为 `5 m`，测三种情况：',
    '',
    '- **直线**：只保留起点和终点。',
    '- **急转弯**：偏离八米，保留。',
    '- **临界值**：偏离五米，移除。',
    '',
    '空数组和单点应原样返回。',
  ].join('\n')),
};

const api = {
  async call(method, { sessionId } = {}) {
    switch (method) {
      case 'workspace.list': return { items: workspaces };
      case 'session.list': return { items: sessions };
      case 'session.create': {
        const blank = { sessionId: 'blank', cwd: '/demo/atlas', agentPreset: 'standard',
          blank: true, projections: { values: { title: '新会话' } } };
        sessions.push(blank);
        workspaces[0].sessionIds.push(blank.sessionId);
        return blank;
      }
      case 'session.history':
        if (sessionId === 'blank') return { events: [] };
        return { events: history[sessionId], projections: { values: {
        permissions: { currentValue: 'workspace-write' },
        contextPressure: { contextWindow: 128000, pressureTokens: 24000 },
        tokenUsage: { uncachedInputTokens: 3500, cacheReadTokens: 18500, cacheWriteTokens: 0, outputTokens: 2000 },
      } } };
      case 'session.models': return { current: { provider: 'demo', model: 'deepseek' } };
      case 'subagent.list': return { items: [] };
      case 'settings.describe': return {};
      default: throw new Error(`Unexpected offline request: ${method}`);
    }
  },
};
const screen = new Screen(114, 25);
const app = new App({ screen, term: { output: { write() {} } }, api });
app.connState = 'connected';
app.sidebarWidth = 24;
app.layout();
await app.refreshSessions();
await app.openSession('atlas-0');
app.chat.input.setValue('再看看转弯处的误差。');
app.sessionLibrary.togglePin('atlas-0');
app.sessionLibrary.toggleStar('studio-0');
app.sessionLibrary.setTags('atlas-0', '算法');
app.sessionLibrary.setTags('atlas-1', '测试');
app.sessionLibrary.setTags('studio-0', '主题');

// App.renderFrame() calls Screen.render(), moving the just-painted grid to prev.
const frames = [];
function frame(ms, scene, keys, expected) {
  app.renderFrame();
  const plain = screen.prev.map(row => row.map(c => c.ch).join('').trimEnd()).join('\n');
  if (process.argv.includes('--inspect')) console.log(scene, keys, '\n' + plain);
  assert(plain.includes(expected), `Missing ${expected} in ${scene}:\n${plain}`);
  const cells = screen.prev.map(row => row.map(({ ch, fg, bg, attrs, wide }) =>
    [ch, fg < 0 ? T.TXT : fg, bg < 0 ? T.BG : bg, attrs, wide]));
  frames.push({ ms, scene, keys, cells, cursor: app.focused?.cursorCell });
  elapsed += ms;
}
const type = text => app.onEvent({ type: 'text', text });
const key = name => app.onEvent({ type: 'key', name });
frame(2600, '中文对话', '', 'Douglas');
// 18.5k of 22k input tokens, not 18.5k of 24k total tokens.
const footer = screen.prev.map(row => row.map(c => c.ch).join('')).join('\n');
assert.match(footer, /入 22\.0k .*缓存读 18\.5k .*缓存写 0 .*共 24\.0k .*命中84%/);
type(':');
frame(1250, '命令面板', ':', '切换模型');
type('会话');
frame(750, '筛选命令', ': 会话', '会话库');
type('库');
frame(850, '筛选命令', ': 会话库', '/sessions');
key('enter');
frame(1500, '会话库', 'Enter', '所有工作区');
type('j');
frame(450, '移动选择', 'j', '2/13');
type('f');
frame(1200, '收藏会话', 'f', '★ 边界测试');
key('escape');
frame(450, '返回对话', 'Esc', 'Douglas');
type(' ');
frame(1050, '快捷导航', 'Space', 'Leader');
type('w');
frame(1200, '窗口操作', 'Space w', '向右分屏');
type('l');
await setImmediate(); // drain the fake Host's session.create / history promises
frame(1000, '向右分屏', 'Space w l', 'W2 新会话');
type(' ');
type('s');
type('s');
frame(650, '打开会话库', 'Space s s', '所有工作区');
type('F');
frame(1250, '仅看收藏', 'F', '★ 收藏');
key('enter');
await setImmediate();
frame(2100, '并排查阅', 'Enter', 'W2 边界测试');
type('i');
for (const part of ['补上', '这三组', '测试。']) {
  type(part);
  frame(part.endsWith('。') ? 1800 : 230, '继续输入', 'i', part);
}

if (process.argv.includes('--inspect')) process.exit(0);
const output = join(import.meta.dirname, '../docs/assets/workbench.gif');
mkdirSync(dirname(output), { recursive: true });
execFileSync('python3', [join(import.meta.dirname, 'demo.py'), output], {
  input: JSON.stringify(frames), stdio: ['pipe', 'inherit', 'inherit'],
});

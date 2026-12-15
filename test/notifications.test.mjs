import test from 'node:test';
import assert from 'node:assert/strict';
import { NotificationCenter } from '../src/notifications.js';

function fixture() {
  const actions = [];
  const screen = { w: 110, h: 14, fillRect() {}, text() {}, hline() {} };
  const app = {
    screen, currentSession: 'a', promptQueue: [],
    openFullBuffer(panel) { this.fullBuffer = panel; },
    closeFullBuffer() { this.fullBuffer = null; },
    async openSession(id) { actions.push(['open', id]); this.currentSession = id; },
    setTab(tab) { actions.push(['tab', tab]); },
    toast(message) { actions.push(['toast', message]); },
  };
  const center = new NotificationCenter(app);
  const frame = (type, sessionId, payload = {}) => center.onFrame({ type, sessionId, ...payload });
  return { app, actions, center, frame, screen };
}

test('pending prompts mirror the live queue without retaining answers or resolving approvals', async () => {
  const { app, actions, center } = fixture();
  const approval = { type: 'approval/requested', key: 'approval:1', frame: { sessionId: 'a', toolName: 'write', reason: 'private' } };
  const question = { type: 'question/requested', key: 'question:1', frame: { sessionId: 'b', questions: [{ question: 'private' }] } };
  app.activePrompt = approval;
  app.promptQueue.push(question);
  const rows = center.rows();
  assert.deepEqual(rows.map(r => r.title), ['待审批 · write', '等待回答']);
  assert.ok(rows.every(r => r.group === 1 && r.kind === 'prompt'));
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  await center.jump(rows[1]);
  assert.deepEqual(actions, [['open', 'b'], ['tab', 'chat']]);
  assert.equal(app.activePrompt, approval);
  assert.deepEqual(app.promptQueue, [question]);
  app.activePrompt = app.promptQueue.shift();
  assert.deepEqual(center.rows(), [rows[1]]);
  app.activePrompt = null;
  assert.deepEqual(center.rows(), []);
});

test('message queue snapshots expose only the latest count per session and activate tasks', async () => {
  const { frame, center, actions } = fixture();
  frame('session/queue', 'a', { items: ['private'] });
  frame('session/queue', 'b', { items: ['private', 'private'] });
  frame('session/queue', 'a', { items: [] });
  center.clear();
  const rows = center.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, '排队消息 · 2 条');
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  await center.jump(rows[0]);
  assert.deepEqual(actions, [['open', 'b'], ['tab', 'tasks']]);
  frame('session/queue', 'b', { items: [] });
  assert.deepEqual(center.rows(), []);
});

test('session and agent snapshots establish baselines, report transitions once and route nested agents to their root', async () => {
  const { frame, center, actions } = fixture();
  center.onSessions([{ sessionId: 'b', running: false, projections: { values: {
    title: 'Root', tokenUsage: { inputTokens: 7, outputTokens: 5 }, subagentCatalog: [{ id: 'c' }],
  } } }]);
  center.onAgents('c', [{ id: 'd', label: 'worker', activity: 'running' },
    { id: 'x', mode: 'external', activity: 'running' }, { id: 'y', kind: 'diagnostic', activity: 'running' }]);
  assert.equal(center.unread, 0);
  assert.deepEqual(center.rows().map(r => r.id), ['active:d', 'tokens:b']);
  assert.equal(center.rows()[1].title, 'Token 12');
  frame('host/session-status', 'b', { running: true });
  center.onSessions([{ sessionId: 'b', running: true }]);
  center.onAgents('c', [{ id: 'd', activity: 'inactive' }]);
  frame('session/projection', 'd', { key: 'tokenUsage', value: { totalTokens: 0 } });
  assert.equal(center.unread, 2);
  assert.deepEqual(center.recent.map(r => r.title), ['子代理 · 转为空闲', '会话 · 开始运行']);
  const child = center.rows().find(r => r.id === 'tokens:d');
  assert.equal(child.title, 'Token 0');
  assert.equal(child.session, 'worker');
  await center.jump(child);
  assert.deepEqual(actions, [['open', 'b'], ['tab', 'subagent']]);
});

test('job history is silent on first snapshot; progress, repeated frames and removal do not create false alerts', async () => {
  const { center, frame, actions } = fixture();
  const jobs = (id, ...jobs) => frame('session/jobs', id, { jobs });
  const running = { id: '1', status: 'running', label: 'build' };
  const failed = { ...running, status: 'failed', finishedAt: 123 };
  jobs('a', running, { id: 'old', status: 'completed' });
  jobs('b', running);
  jobs('a', { ...running, progress: '50%' });
  assert.equal(center.unread, 0);
  const rows = center.rows();
  assert.deepEqual(rows.map(r => r.sessionId), ['a', 'b']);
  assert.notEqual(rows[0].id, rows[1].id);
  assert.match(rows[0].title, /50%/);
  jobs('a', failed);
  jobs('a', failed);
  jobs('b');
  assert.equal(center.rows().length, 1);
  const [row] = center.rows();
  assert.equal(row.failed, true);
  assert.equal(row.time, 123);
  await center.jump(row);
  assert.deepEqual(actions, [['tab', 'tasks']]);
});

test('snapshot replay is silent, turn sequences are session-local and clearing retains cursors', () => {
  const { center, frame } = fixture();
  const end = (id, seq, reason) => frame('session/event', id, { event: { type: 'turn/end', seq, data: { reason } } });
  frame('session/subscribed', 'a', { lastSeq: 3 });
  end('a', 2, 'completed');
  end('a', 3, 'error');
  frame('session/event', 'a', { event: { type: 'assistant/chunk', data: { text: 'private' } } });
  assert.equal(center.unread, 0);
  end('a', 4, { kind: 'error' });
  end('a', 4, 'completed');
  end('b', 4, 'completed');
  assert.deepEqual(center.rows().map(r => [r.target, r.title, r.failed]), [['b', '本轮完成', false], ['a', '本轮失败', true]]);
  center.clear();
  end('a', 4, 'completed');
  assert.deepEqual(center.rows(), []);
  end('a', 5, 'aborted');
  assert.equal(center.rows()[0].title, '本轮中断');
});

test('panel marks alerts read, preserves the selected row on insert and clears recent only', () => {
  const { center, frame, app, screen, actions } = fixture();
  center.onSessions([{ sessionId: 'a', running: true }]);
  for (let i = 0; i < 85; i++) frame('host/agent-error', 'a', { message: `fail-${i}\x1b\n` });
  assert.equal(center.unread, 80);
  assert.equal(center.recent.length, 80);
  assert.equal(center.recent.at(-1).title, '执行失败 · fail-5');
  const panel = center.open();
  assert.equal(center.unread, 0);
  const press = name => panel.onKey({ type: 'key', name });
  for (let i = 0; i < 3; i++) press('tab');
  panel.render(screen);
  assert.equal(panel.visible[0].title, '执行失败 · fail-84');
  press('down');
  const selected = panel.id;
  frame('stream/error', undefined, { error: { message: 'new' } });
  panel.render(screen);
  assert.equal(panel.id, selected);
  assert.equal(center.unread, 0);
  panel.onKey({ type: 'text', text: 'c' });
  panel.render(screen);
  assert.deepEqual(panel.visible, []);
  assert.deepEqual(center.rows().map(r => r.id), ['active:a']);
  assert.equal(press('escape'), false);
  press('tab'); press('tab');
  press('enter');
  assert.equal(app.fullBuffer, null);
  assert.deepEqual(actions, [['tab', 'chat']]);
});

test('removal drops descendants and only their unread alerts, without re-marking older events', () => {
  const { center, frame, app } = fixture();
  frame('host/agent-error', 'a', { message: 'read' });
  center.open(); app.closeFullBuffer();
  center.onAgents('b', [{ id: 'c', activity: 'running' }]);
  center.onAgents('c', [{ id: 'd', activity: 'running' }]);
  frame('session/jobs', 'b', { jobs: [{ id: 'job', owner: 'd', status: 'running' }] });
  frame('host/agent-error', 'd', { message: 'unread' });
  frame('host/session-removed', 'c');
  assert.deepEqual(center.rows().map(r => r.sessionId), ['a']);
  assert.equal(center.unread, 0);
  frame('session/queue', 'b', { items: ['one'] });
  center.dispose();
  assert.deepEqual(center.rows(), []);
});

test('host-only errors and cyclic agent ancestry never open an unrelated session', async () => {
  const { center, frame, actions } = fixture();
  frame('stream/error', undefined, { message: 'Host disconnected' });
  center.onAgents('a', [{ id: 'b', activity: 'running' }]);
  center.onAgents('b', [{ id: 'a' }]);
  for (const row of center.rows()) await center.jump(row);
  assert.deepEqual(actions.map(([type]) => type), ['toast', 'toast']);
});

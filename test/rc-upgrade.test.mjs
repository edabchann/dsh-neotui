import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { App } from '../src/views.js';
import { Screen } from '../src/screen.js';
import { loadLocalState, tuiConfigFile } from '../src/config.js';

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'neotui-upgrade-'));
  const { DSH_HOME, DSH_TUI_INCOGNITO } = process.env;
  process.env.DSH_HOME = home;
  delete process.env.DSH_TUI_INCOGNITO;
  t.after(() => {
    for (const [k, v] of Object.entries({ DSH_HOME, DSH_TUI_INCOGNITO })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(tuiConfigFile(), JSON.stringify({
    promptHistory: ['latest', 'first'], searchHistory: ['old', 'new'],
    privacy: { persistDrafts: true },
  }));
  const sessions = ['A', 'B'].map(sessionId => ({ sessionId, cwd: '/project', projections: { values: {} } }));
  const api = { base: 'http://localhost:1111', current: true, modern: true,
    call: async method => method === 'session.history' ? { events: [] } : { items: [] } };
  const app = new App({ api, screen: new Screen(100, 30), term: { output: { write() {} } }, log() {} });
  app.redraw = () => {};
  app.sessions = sessions;
  await app.openSession('A');
  t.after(() => app.drafts.release());
  return app;
}

test('changing search history preserves a pending text draft on session switch', async t => {
  const app = await fixture(t);
  const key = app.drafts.key('A');
  app.chat.input.setValue('version 1');
  app.drafts.save('A', app.chat);
  app.chat.input.setValue('version 2');
  app.showPrivacy();
  app.overlay.list.selected = 2; // searchHistory
  app.overlay.activate();
  app.closeOverlay();
  await app.openSession('B');
  assert.equal(loadLocalState('drafts', key), 'version 2');
});

test('explicit erasure cancels stale draft saves without clearing the editor', async t => {
  const app = await fixture(t);
  app.chat.input.setValue('memory only');
  app.showPrivacy();
  app.overlay.list.selected = 7; // clear drafts
  app.overlay.activate();
  app.overlay.onKey({ type: 'text', text: 'y' });
  app.closeOverlay();
  app.drafts.save('A', app.chat);
  assert.equal(loadLocalState('drafts', app.drafts.key('A')), null);
  assert.equal(app.chat.input.value, 'memory only');
});

test('Ctrl+K refreshes both legacy history caches when changing workspace scope or incognito', async t => {
  const app = await fixture(t);
  const input = app.chat.input;
  assert.deepEqual(input.history, ['first', 'latest']);
  app.searchInput = { history: ['old', 'new'], histIdx: 0 };
  input.histIdx = 0;
  const editPrivacy = async patch => {
    app.spawnEditor = file => {
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      Object.assign(cfg.privacy, patch);
      writeFileSync(file, JSON.stringify(cfg));
    };
    await app.editConfigFile();
  };
  await editPrivacy({ perWorkspace: true });
  assert.deepEqual(input.history, []);
  assert.deepEqual(app.searchInput.history, []);
  assert.equal(input.histIdx, -1);
  assert.equal(app.searchInput.histIdx, -1);
  await editPrivacy({ perWorkspace: false });
  assert.deepEqual(input.history, ['first', 'latest']);
  assert.deepEqual(app.searchInput.history, ['old', 'new']);
  await editPrivacy({ incognito: true });
  assert.deepEqual(input.history, []);
  assert.deepEqual(app.searchInput.history, []);
  app.showHistorySearch();
  assert.equal(app.overlay, null);
});

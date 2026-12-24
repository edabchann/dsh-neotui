import { loadLocalState, saveLocalState } from '../config.js';
import { localKey } from './drafts.js';
import { truncate } from '../text.js';
import { T } from '../theme.js';

// Geometry, painting and mouse hit-testing share one partition, including
// reversed splits. The sidebar owns its fixed slot, never half of mainArea.
export function partition(tree, area, zoom = null) {
  const panes = new Map(), borders = [];
  const visit = (node, rect) => {
    if (!node) return;
    if (node.type === 'leaf') { panes.set(node, rect); return; }
    const horizontal = ['right','left'].includes(node.dir);
    const reverse = ['left','up'].includes(node.dir);
    const axis = horizontal ? 'x' : 'y', size = horizontal ? 'w' : 'h';
    const length = Math.max(2, rect[size] - 1);
    const first = Math.max(1, Math.min(length-1, Math.round(length * (node.ratio ?? 0.5))));
    const before = reverse ? length-first : first;
    const pos = rect[axis]+before;
    borders.push({node,rect,axis,size,pos,reverse});
    visit(reverse ? node.b : node.a,{ ...rect,[size]:before });
    visit(reverse ? node.a : node.b,{ ...rect,[axis]:pos+1,[size]:length-before });
  };
  visit(zoom ?? (tree?.a?.kind === 'list' ? tree.b : tree),area);
  return { panes, borders };
}

export function dividerAt(layout, x, y) {
  return layout.borders.find(b => b.axis === 'x' ? Math.abs(x-b.pos)<=1 && y>=b.rect.y && y<b.rect.y+b.rect.h
    : Math.abs(y-b.pos)<=1 && x>=b.rect.x && x<b.rect.x+b.rect.w);
}

export function exchange(tree, a, b) {
  if (tree === a) return b;
  if (tree === b) return a;
  if (tree?.type === 'split') { tree.a = exchange(tree.a,a,b); tree.b = exchange(tree.b,a,b); }
  return tree;
}

export function layoutKey(app) {
  return localKey(app, app.launchCwd ?? process.cwd());
}

function layoutSnapshot(app) {
  const save = node => node?.type === 'split'
    ? { type:'split', dir:node.dir, ratio:node.ratio, a:save(node.a), b:save(node.b) }
    : { type:'leaf', kind:node.kind, id:node.id, sessionId:node.sessionId, mainTab:node.mainTab,
        scroll:node===app.lastMainLeaf ? app.chat.view.scrollY : node.scroll,
        follow:node===app.lastMainLeaf ? app.chat.view.follow : node.follow };
  return {
    version:1, current:app.currentSession, sidebar:app.sidebarWanted, width:app.sidebarWidth,
    tree:app.winTree ? save(app.winTree) : null, active:app.lastMainLeaf?.id,
    savedAt: Date.now(),
  };
}

function validLayoutName(name) {
  if (typeof name !== 'string') return null;
  const value = name.trim();
  return value.length > 0 && value.length <= 64 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : null;
}

function namedLayoutKey(app, name) {
  const value = validLayoutName(name);
  if (!value) return null;
  return `${layoutKey(app)}:named:${value}`;
}

export function storeLayout(app) {
  return saveLocalState('layout',layoutKey(app),layoutSnapshot(app));
}

/** Save a separately named layout; the legacy unnamed layout remains intact. */
export function storeNamedLayout(app, name) {
  const key = namedLayoutKey(app, name);
  return key ? saveLocalState('layout', key, layoutSnapshot(app)) : false;
}

/** Return named layouts visible to the current Host/path scope, newest first. */
export function listNamedLayouts(app) {
  const prefix = `${layoutKey(app)}:named:`;
  const values = loadLocalState('layout', null, {});
  return Object.entries(values ?? {})
    .filter(([key, value]) => key.startsWith(prefix) && value?.version === 1)
    .map(([key, value]) => ({ name: key.slice(prefix.length), savedAt: Number(value.savedAt) || 0, current: value.current }))
    .sort((a, b) => b.savedAt - a.savedAt || a.name.localeCompare(b.name));
}

export function deleteNamedLayout(app, name) {
  const key = namedLayoutKey(app, name);
  return key ? saveLocalState('layout', key, null) : false;
}

export function readLayout(app, name = undefined) {
  const key = name === undefined ? layoutKey(app) : namedLayoutKey(app, name);
  if (!key) return null;
  const data = loadLocalState('layout',key);
  if (data?.version !== 1) return null;
  const ids = new Set(app.sessions.map(s=>s.sessionId));
  const used = new Set();
  const validate = (node,depth = 1) => {
    if (!node || depth > 4 || used.size >= 7) return null;
    if (node.type === 'split' && ['left','right','up','down'].includes(node.dir)) {
      const a=validate(node.a,depth+1), b=validate(node.b,depth+1);
      if (!a || !b) return a ?? b;
      return { type:'split', dir:node.dir, a, b, ratio:Math.max(0.2,Math.min(0.8,Number(node.ratio)||0.5)) };
    }
    if (node.kind !== 'main' || !ids.has(node.sessionId) || used.has(node.sessionId)) return null;
    used.add(node.sessionId);
    return { type:'leaf', kind:'main', id:`m${used.size}`, sessionId:node.sessionId,
      mainTab:['trajectory','tasks','changes','subagent'].includes(node.mainTab) ? node.mainTab : 'chat',
      scroll:Math.max(0,Number(node.scroll)||0), follow:node.follow !== false };
  };
  const main = validate(data.tree?.b);
  const requestedCurrent = name === undefined ? data.current : data.current;
  if (!main && !ids.has(requestedCurrent)) return null;
  return { ...data, current:main && !used.has(requestedCurrent) ? used.values().next().value : requestedCurrent,
    tree:main ? {type:'split',dir:'right',a:{type:'leaf',kind:'list',id:'list'},b:main} : null };
}

// Inactive panes own a scrollable, read-only projection. They never call
// openSession/followSession or borrow the active draft while they refresh.
export class WindowViews {
  #cache = new WeakMap();
  constructor(app, decode) { this.app=app; this.decode=decode; }
  park(leaf) {
    const { chat } = this.app;
    if (!leaf?.sessionId || chat.sessionId !== leaf.sessionId) return;
    leaf.scroll = chat.view.scrollY; leaf.follow = chat.view.follow;
    this.#cache.set(leaf,{ id:leaf.sessionId, nodes:chat.nodes.slice(), at:Date.now() });
  }
  refresh(leaf, now) {
    const { app }=this;
    const id=leaf.sessionId;
    if (!id || leaf === app.lastMainLeaf || app.zoomWindow) return;
    const old=this.#cache.get(leaf);
    if (old?.id===id && (old.pending || now-old.at < (app.sessions.find(s=>s.sessionId===id)?.running ? 2500 : 15000))) return;
    const entry={ id,at:now,pending:true,nodes:old?.id===id ? old.nodes : [], offset:old?.id===id ? old.offset : 0 };
    this.#cache.set(leaf,entry);
    void app.api.call('session.history',{sessionId:id,maxMessages:80}).then(history=>{
      if (leaf.sessionId !== id || this.#cache.get(leaf)!==entry || leaf===app.lastMainLeaf) return;
      entry.nodes=this.decode(history.events ?? [],app.log); entry.lines=null;
      // A restored inactive pane can have a manual scroll saved before its
      // read-only snapshot is fetched. Apply that offset after lines exist.
      if (leaf.follow === false) entry.offset = Math.min(Math.max(0, leaf.scroll ?? 0), Math.max(0, entry.nodes.length));
    }).catch(()=>{ entry.stale=true; }).finally(()=>{ entry.pending=false; app.redraw(); });
  }
  scroll(leaf, delta) {
    const entry=this.#cache.get(leaf);
    if (!entry) return;
    entry.offset=Math.max(0,Math.min(entry.lines?.length ?? 0,(entry.offset??0)+delta));
    this.app.redraw();
  }
  paint(s,layout) {
    const { app }=this;
    for (const b of layout.borders) {
      const {rect:r,axis,pos} = b;
      if (axis==='x') for(let y=r.y; y<r.y+r.h; y++) s.put(pos,y,'│',{fg:T.BORDER});
      else s.hline(r.x,r.x+r.w-1,pos,'─',{fg:T.BORDER});
    }
    let i=0;
    for (const [leaf,{x,y,w,h}] of layout.panes) {
      i++;
      const session=app.sessions.find(s=>s.sessionId===leaf.sessionId);
      const entry=this.#cache.get(leaf);
      const active=leaf===app.lastMainLeaf;
      const label=` W${i} ${session?.running?'● ':''}${session?.projections?.values?.title || leaf.sessionId?.slice(0,8) || '等待会话'}${entry?.stale&&!active?' · 离线快照':''}`;
      const bg=active ? T.MENUSEL : T.PANEL;
      s.fillRect(x,y,x+w-1,y,' ',{bg});
      s.text(x,y,truncate(label,w),{fg:active?T.ACCENT:T.DIM,bg,bold:active});
      if (!leaf.sessionId) {
        s.fillRect(x,y+1,x+w-1,y+h-1,' ',{bg:T.BG});
        s.text(x+1,y+1,truncate('正在创建新会话…',w-2),{fg:T.DIM});
        continue;
      }
      if (active || h<3) continue;
      s.fillRect(x,y+1,x+w-1,y+h-1,' ',{bg:T.BG});
      if (entry?.id===leaf.sessionId && entry) {
        if (!entry.lines || entry.width!==w) {
          entry.width=w;
          entry.lines=entry.nodes.slice(-500).flatMap(n=>{
            const role = n.kind==='user' ? '你' : n.kind==='assistant' ? 'AI' : n.name ?? n.kind;
            const text = n.kind==='tool' ? `${n.name ?? ''} ${n.isError?'失败':n.endedAt?'完成':'执行中'}` : n.text ?? n.blocks?.filter(b=>b.kind==='text').map(b=>b.text).join('\n');
            if (!text) return [];
            return String(text).split('\n').slice(-60).map((line,k)=>({ t:truncate(`${k?'  ':role+' › '}${line}`,w-1), fg:n.kind==='user'?T.ACCENT:n.kind==='assistant'?T.TXT:T.FAINT }));
          });
        }
        const rows=h-2;
        const end=Math.min(entry.lines.length,Math.max(rows,entry.lines.length-(entry.offset??0)));
        entry.lines.slice(Math.max(0,end-rows),end).forEach(({t,fg},j)=>s.text(x+1,y+j+1,t,{fg}));
      }
      const draft=leaf.sessionId && app.drafts.get(leaf.sessionId);
      s.text(x,y+h-1,truncate(` ❯ ${draft?.value?.replace(/\s+/g,' ') || (leaf.sessionId ? '点击切换窗口' : '正在创建…')}`,w),{fg:T.DIM,bg:T.PANEL});
    }
  }
}

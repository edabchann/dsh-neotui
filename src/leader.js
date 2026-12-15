import { Widget } from './widgets.js';
import { T } from './theme.js';
import { strWidth, truncate } from './text.js';

// The transcript also exposes folding via za. Remapping the leader to ';'
// leaves Space available for users who prefer the original folding shortcut.
export function leaderGroups(app) {
  return {
    f: ['文件', {
      f:['浏览工作区',()=>app.showWorkspaceBuffer()], a:['添加附件',()=>app.showFilePicker()],
      c:['文件改动',()=>app.setTab('changes')], d:['Git / 会话 Diff',()=>app.showDiffBuffer()],
      t:['工具执行日志',()=>app.chat.send('/tools')],
    }],
    s: ['会话', {
      s:['会话库',()=>app.showLibrary()], n:['新建',()=>app.newSession()], p:['上一会话',()=>app.sessionLibrary.switchPrevious()],
      f:['高级搜索',()=>app.showAdvancedSearch()], h:['历史',()=>app.showHistorySearch()], e:['导出',()=>app.showExport()],
      c:['缓存诊断',()=>app.showCache()],
    }],
    a:['代理', {
      a:['代理树',()=>app.showAgentTree()], m:['并排监控',()=>app.showAgentTree(true)], t:['后台任务',()=>app.showJobs()],
      n:['通知中心',()=>app.notifications?.open()], o:['发件箱',()=>app.chat.send('/outbox')],
    }],
    w:['窗口', {
      h:['向左分屏',()=>app.splitWindow('left')], j:['向下分屏',()=>app.splitWindow('down')],
      k:['向上分屏',()=>app.splitWindow('up')], l:['向右分屏',()=>app.splitWindow('right')],
      x:['交换',()=>app.swapWindow()], z:['最大化 / 还原',()=>app.zoomPane()], c:['关闭',()=>app.closeWindow()],
      s:['保存布局',()=>app.saveLayout()], o:['恢复布局',()=>app.restoreLayout()],
    }],
    c:['设置', {
      p:['隐私与历史',()=>app.showPrivacy()], m:['切换模型',()=>app.chat.send('/model')],
      t:['主题',()=>app.showThemePicker()], r:['连接管理',()=>app.chat.send('/connect')], e:['配置文件',()=>app.editConfigFile()],
    }],
    ':':['命令面板',()=>app.showCommands()], '?':['快捷键',()=>app.showHelp()],
  };
}

export class Leader extends Widget {
  constructor(app) { super(); this.app=app; this.groups=leaderGroups(app); this.group=null; }
  render(s) {
    const items = Object.entries(this.group ? this.groups[this.group][1] : this.groups);
    const cols = s.w >= 64 ? 2 : 1;
    const w = Math.min(s.w,cols*31+3), h = Math.min(s.h,Math.ceil(items.length/cols)+3);
    const x=Math.floor((s.w-w)/2), y=s.h-h;
    Object.assign(this,{x,y,w,h});
    this.targets = [];
    s.fillRect(x,y,x+w-1,y+h-1,' ',{bg:T.BG2});
    s.box(x,y,x+w-1,y+h-1,{fg:T.ACCENT,bg:T.BG2},truncate(`快捷导航 · ${this.group ? this.groups[this.group][0] : 'Leader'}`,w-5));
    if (w < 4 || h < 3) return;
    items.slice(0,(h-2)*cols).forEach(([key,[label,action]],i)=>{
      const left=x+2+(i%cols)*31, top=y+1+Math.floor(i/cols);
      const text = truncate(label+(typeof action==='function'?'':' ›'),Math.min(w-6,26));
      s.text(left,top,key,{fg:T.ACCENT,attrs:1});
      s.text(left+3,top,text,{fg:T.TXT});
      this.targets.push({key, x:left, y:top, w:text ? 3 + strWidth(text) : 1});
    });
  }
  onMouse(ev) {
    if (ev.kind === 'press' && ev.button === 0) {
      const hit = this.targets?.find(t => t.y === ev.y && ev.x >= t.x && ev.x < t.x + t.w);
      if (hit) return this.onKey({type:'text', text:hit.key});
    }
    return true;
  }
  onKey(ev) {
    this.targets = [];
    const key=ev.type==='text'?ev.text:ev.key;
    // A terminal may deliver the prefix separately and coalesce the two
    // remaining keys. Only dispatch a complete, registered shortcut.
    if (!this.group && ev.type === 'text' && key.length === 2) {
      const action = this.groups[key[0]]?.[1]?.[key[1]]?.[1];
      if (typeof action === 'function') { this.app.closeOverlay(); void action(); }
      return true;
    }
    if (ev.name==='escape' || ev.name==='backspace') {
      if (this.group) this.group=null; else this.app.closeOverlay();
    } else {
      const action=(this.group?this.groups[this.group][1]:this.groups)[key]?.[1];
      if (typeof action==='function') { this.app.closeOverlay(); void action(); }
      else if (action) this.group=key;
    }
    this.app.redraw(); return true;
  }
}

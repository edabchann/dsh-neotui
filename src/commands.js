/** Slash commands offered by the input's candidate bar (Tab completes). */
const SLASH_COMMANDS = [
  { name: "/reload", desc: "重新载入界面（不重启进程）" },
  { name: "/rewind", desc: "回退到某条提问之前（分支会话 + 原消息回填入输入框）" },
  { name: "/btw", hint: "<问题>", desc: "无工具侧问（默认使用内嵌 Host，可选独立轻量模型）" },
  { name: "/connect", desc: "检查连接、手动重连或更换令牌" },
  { name: "/diff", desc: "Git / 会话文件改动对照" },
  { name: "/agents", desc: "子代理树、详情、监控、补充指令和中断" },
  { name: "/monitor", desc: "并排监控多个子代理" },
  { name: "/tools", desc: "工具执行日志和输出预览" },
  { name: "/cache", desc: "缓存诊断 · 请求、模型、命中率和配置预期" },
  { name: "/layout", desc: "恢复已保存的分屏布局" },
  { name: "/sessions", desc: "会话库 · 最近访问、收藏、标签与批量归档" },
  { name: "/previous", desc: "返回最近访问的会话" },
  { name: "/search", desc: "高级搜索 · 范围、日期、内容过滤、正则" },
  { name: "/commands", desc: "命令面板 · 模糊搜索" },
  { name: "/privacy", desc: "本机隐私、历史与无痕模式" },
  { name: "/leader", desc: "快捷导航 · 文件、会话、代理、窗口、设置" },
  { name: "/notifications", desc: "通知、待办与 Token 统计" },
  { name: "/restart", desc: "重启 TUI 加载新版本" },
  { name: "/outbox", desc: "查看发送任务、取回失败草稿或重试" },
  { name: "/model", desc: "切换模型" },
  { name: "/theme", desc: "切换配色主题" },
  { name: "/permission", desc: "修改权限模式" },
  { name: "/goal", desc: "查看当前目标" },
  { name: "/compact", desc: "压缩较早对话历史" },
  { name: "/export", desc: "导出当前会话日志" },
  { name: "/feedback", desc: "提交会话反馈" },
  { name: "/plan", desc: "进入或退出计划模式" },
];

const localCommands = new Set(SLASH_COMMANDS.map(c => c.name).filter(name => !['/plan','/feedback','/compact'].includes(name)));
const isLocalCommand = text => localCommands.has(text) || /^\/btw\s/.test(text);

export { SLASH_COMMANDS, isLocalCommand };

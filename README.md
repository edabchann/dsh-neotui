# dsh-neotui

`dsh-neotui` 是 DeepSeek Harness 的 keyboard-first 终端客户端：以 Vim/Nvim 风格的 NORMAL / INSERT / VISUAL 只读导航、tmux 风格 pane 焦点和 Yazi 风格文件选择器为主，鼠标作为辅助，访问与 WebUI 相同的 Host 会话、工具、审批、任务和设置能力。

本仓库发布两个 npm 包：

| 包 | 用途 |
|---|---|
| `dsh-neotui` | TUI 客户端、核心界面和 `dsh-neotui` 命令 |
| `dsh-neotui-app` | 将 TUI、API gateway 和 Host 服务装配成 DSH profile 的 bundle |

## 兼容性

**0.7.3 预发布版** · 已发布到 npm `pre` 频道与 GitHub pre-release；`latest` 仍为 0.6.0。已在隔离环境验证 DSH 0.2/0.3/0.4 attach 与 0.4 bundle。已有 Host 优先用[独立客户端连接](#连接已有-web-host)；要由 TUI 启动自己的 Host，请用[独立 profile](#独立-dsh-profile)。从旧版升级请先看[升级和回退](docs/workbench.md#升级和回退)。

已发布 0.6.0 的实测 Host 为 **DSH 0.3.0-rc.2** 和 **0.2.2-rc.5**；当前开发版已在隔离环境验证 **0.2.2-rc.5、0.3.0-rc.2、0.4.0-alpha.1** attach，并通过 0.4 自托管 bundle PTY。0.2.2-rc.5 走名为 `0.1.5` 的协议分支；自托管 bundle 需按匹配的 DSH 主版本安装，不要装进 0.2 Host。更老的 legacy 仅保留回退路径。见[兼容矩阵](docs/compatibility.md)。

首次进入：`i` 输入，`Esc` 回到正文，`Space` 看可选操作，`:` 搜命令，`?` 看当前区域帮助。尝试 `Space w l` 右分屏、`Space s s` 打开会话库，选中另一会话按 `Enter`，再用 `Space a m` 看 Agent。更多示例见[工作台指南：分屏、SSH、轻量模型和数据边界](docs/workbench.md)。

![工作台演示：命令、收藏、分屏与多会话输入（真实终端渲染，示例数据）](docs/assets/workbench.gif)

## 主要功能

- 多会话分屏、独立草稿、收藏和标签、代理树并排监控、通知中心、断线恢复和发件箱；
- `Space` 分组导航、`:` 模糊命令、`/` 正文查找、`/search` 分页检索、`/tools` 工具日志、`/diff` 改动审阅；
- `/model` 进入供应商管理，按 Host 能力编辑协议、缓存及高级设置；`/cache` 按请求和模型核对缓存读写与命中率，见[缓存诊断](docs/workbench.md#缓存诊断)；
- `/btw` 流式侧问，可单独选轻量模型；`/privacy` 本地隐私与历史；`/export` 六种导出格式；
- 三栏 Yazi 风格文件选择器：路径编辑、模糊筛选、隐藏项、Nerd Font 图标和 Kitty 图片预览；默认浏览 **Host**，添加附件时也能明确切到本机；
- 「文件/改动」主窗口标签：订阅 Host `workspaceFiles/changes`，按路径列出 `M/A/D`，`Enter` 读取内容（长文件分页、带 patch 时按 diff 配色），`r` 重新订阅；
- 图片附件栏、附件管理器、`dd` 删除和等比例 Kitty 预览；非图片文件经 `fileUploads/upload` 成为真正的 Host 附件（以 `receiptId` 随消息发送）；
- 全屏跨会话全文搜索：工作区→会话→匹配块树、附近内容预览和精确跳转；
- NORMAL / INSERT / VISUAL 只读模式、正文块选择与可编辑的快捷键目录；
- 独立的命令、设置和插件目录，插件支持即时筛选；
- Queue / Steering、Goal、TODO、Plan Review、后台任务和 Subagent 状态；
- grapheme-aware framebuffer、CJK/组合字符、Kitty keyboard、SGR mouse、OSC 8/52。

完整变化见 [`CHANGELOG.md`](CHANGELOG.md)。

## 安装与启动

独立客户端和自托管 bundle 均要求 **Node.js `^24.22.3 || >=26.13.1`**（Node 24.22.3 或 Node 26.13.1 以上），与 DSH 0.3/0.4 引擎范围一致。

### 独立 DSH profile

**从 npm 安装**（会修改指定 profile）：

```bash
dsh plugin --profile dsh-neotui add dsh-neotui-app@0.6.0
dsh --profile dsh-neotui
```

**先试用**（仓库根目录、已安装 DSH 0.3 或 0.4）：

```bash
DSH_TUI_TEST_CLI="$(command -v dsh)" npm run dev:profile -- --cwd "$PWD"
```

每次使用一个新的临时 `DSH_HOME`，不改日常 profile、不下载包。退出后目录保留，路径在启动时打印。原有会话和供应商配置不自动复制；环境变量仍会继承。这不是工具沙箱，`--cwd` 仍是真实工作区。

**改用本地源码**：在仓库根目录让 bundle 使用本地客户端，再安装到指定 profile（会修改该 profile）。已装同名版本时先检查是否已指向本地源码。

```bash
npm install --prefix app --no-save --package-lock=false --ignore-scripts "file:$PWD"
dsh plugin --profile dsh-neotui add ./app
dsh --profile dsh-neotui
```

常用参数：

```bash
dsh --profile dsh-neotui --session <session-id>
dsh --profile dsh-neotui --cwd ~/work
dsh --profile dsh-neotui --host 127.0.0.1 --port 3981
```

只允许回环地址，默认分配空闲端口。不要把能执行工具的 Host 暴露在不受信任的网络上。

### 连接已有 Web Host

无需安装 profile。已发布独立客户端可用 `npm install -g dsh-neotui@0.6.0` 安装；0.7.3 预发布版使用 `npm install -g dsh-neotui@pre`（`latest` 仍为 0.6.0）。已安全设置 `DSH_TUI_TOKEN` 时运行 `dsh-neotui --attach 3080`，端口换成你的 Web Host 端口。

也可从源码连接。下例适用于 Bash 和 Zsh。先把 `cd` 后的路径换成你的仓库根目录，再整段执行。看到提示后只在本机终端粘贴 `dsh web` 启动 URL 中 `token=` 对应的值，按回车。输入不回显，令牌只在子 shell 中设置。

```bash
(
  cd /path/to/dsh-neotui || exit 1
  printf 'Host token: ' >&2
  IFS= read -rs DSH_TUI_TOKEN || exit 1
  printf '\n' >&2
  [ -n "$DSH_TUI_TOKEN" ] || exit 1
  DSH_TUI_TOKEN="$DSH_TUI_TOKEN" node bin/dsh-tui.js --attach 3080
)
```

已安装 profile 时也可以用 `dsh --profile dsh-neotui --attach 3080`。两种入口都支持 `--token`、带 `?token=` 的完整 URL 和 `DSH_TUI_TOKEN`（按此顺序取值）。自托管模式无需传令牌，由内嵌 Host 的认证服务提供。

独立 CLI 默认连接 `http://127.0.0.1:3080`，可用 `--base`、`--attach`、`DSH_URL` 或 `DSH_WEB_URL` 覆盖。profile 默认自托管，连接已有 Host 必须明确传 `--attach`。两种方式都不会替换 WebUI。用 `--session <id>` 直接恢复指定会话，不会先新建草稿。远端连接时 `--cwd` 应是 **Host 上的路径**。

## 从源码运行

```text
.
├── app/                 dsh-neotui-app bundle
├── bin/dsh-tui.js       客户端入口
├── src/                 TUI 核心
└── test/                单元、终端协议与 PTY 测试
```

客户端无需构建。通常不需要指定协议；调试定制 Host 时，可用 `DSH_TUI_PROTOCOL=0.3`、`0.1.5` 或 `legacy` 覆盖自动探测。

## 交互模型

### NORMAL / INSERT

- `NORMAL`：单字符用于导航和操作；
- `INSERT`：键盘输入交给消息编辑器；
- `i` 或点击输入框进入 INSERT；
- `Esc` 离开 INSERT；
- INSERT 中 `Esc` 不会中断当前回合；
- 正文 `Esc` 先退出高亮/只读选择，普通 NORMAL 下会中断正在运行的回合；
- NORMAL 中连续两次 `Ctrl+C` 退出，INSERT 中 `Ctrl+C` 清空输入。

底栏显示当前模式。在 INSERT 先按 `Esc` 退出输入；若有补全栏，第一次 `Esc` 只收起候选。NORMAL 下 `Ctrl+Space` 打开控制面板，`Ctrl+P` 打开 Host 命令目录，`:` 打开本地模糊命令面板。

### 输入与附件

| 模式 | 按键 | 功能 |
|---|---|---|
| INSERT | `Enter` | 发送 |
| INSERT | `Shift+Enter` / `Ctrl+J` | 换行 |
| INSERT | `Ctrl+L` | 展开/折叠输入栏 |
| INSERT | `↑` / `↓` | 在首尾行浏览输入历史 |
| INSERT | `Ctrl+Shift+C` | 复制输入框选区 |
| INSERT | `Ctrl+Z` / `Ctrl+Y` | 撤销 / 重做（发送后清空历史） |
| INSERT | `Ctrl+O` | 打开文件选择器 |
| INSERT | `Ctrl+Shift+V` | 粘贴剪贴板图片 |
| INSERT | `Esc` | 退出输入（可重映射；`Esc` 始终保留兜底） |
| NORMAL | `Ctrl+O` | 打开附件管理器 |

输入框草稿按会话镜像：切换到另一会话时保存当前未发送文本，切回时原样恢复（发送后清空）。

文件选择器支持：

| 按键 | 功能 |
|---|---|
| `↑` / `↓` | 移动光标 |
| `Ctrl+L` | 添加附件时切换 Host / 本机来源（先取消已有选择） |
| `←` / `→` | 返回上级 / 进入目录 |
| `Space` | 选择或取消文件 |
| `Enter` | 确认上传 |
| `/` | 筛选当前目录 |
| `Ctrl+/` | 清除筛选并退出筛选模式 |
| `Ctrl+F` | 编辑路径，支持 `~`、`$HOME` 和环境变量 |
| `Ctrl+.` | 显示/隐藏隐藏项 |
| `Esc` | 关闭 |

附件管理器支持 `Enter` 预览、`Shift+Enter` 用本机程序打开可信本机路径、`x` 取消、`r` 重试、`dd` 移除。图片以内联内容块发送；普通文件先上传，取得 `receiptId` 后随消息提交。尚未完成或失败的附件会阻止发送。0.3 Host 支持分段读取和流式上传，详见[传输限制](docs/workbench.md#文件和改动)。

Kitty graphics 可用时，图片在文件选择器和附件预览中等比例显示；否则回退到 MIME、尺寸和文件大小信息。

### Queue / Steering

模型运行时，Enter 的策略由 `busyEnter` 决定：

- `queue`：加入下一回合队列；
- `steer`：追加到当前回合。

NORMAL 下 `Ctrl+Y` 切换策略。`Space a t` 进入后台任务标签查看 Host 队列。还没收到 Host 回执的消息请到 `/outbox` 查看，两者不是同一队列。

## 快捷键

以下是默认绑定。控制面板的快捷键页可修改常用操作的主/备槽位，写入 `$DSH_HOME/tui-config.json`。结构键、各面板内部操作和前缀并不都属于这个目录。下表中的连续按键按顺序输入，不需要一起按。

| 模式 | 按键 | 功能 |
|---|---|---|
| NORMAL | `Ctrl+Space` / `F7` | 控制面板 |
| NORMAL | `Space` / `;`、`:` | 分组导航、模糊命令面板 |
| NORMAL | `/`、`n` / `N` | 查找已加载的正文、下一处 / 上一处 |
| NORMAL | `Space s f` / `Ctrl+Space s` | 高级分页搜索 / Host 索引树搜索 |
| NORMAL | `p r/l/u/n`、`p c/x/z`、`p s/o` | 右左上下分屏、关闭/交换/最大化、保存/恢复布局 |
| NORMAL | `Tab`、`Ctrl+H/L` | 列表与主窗切换、上一/下一标签 |
| NORMAL | `Ctrl+B` | 显示/隐藏侧栏 |
| NORMAL | `Space c m` | 模型与思考强度 |
| NORMAL | `Ctrl+Space a` | 权限选择 |
| NORMAL | `F9` | Agent 模式 |
| NORMAL | `Ctrl+W` / `Space f f` | 选择工作区（`Enter` 移动当前会话） / 浏览文件树 |
| NORMAL | `Ctrl+Shift+W` | 添加工作区 |
| NORMAL | `Shift+Tab` | 循环主窗口标签（包括轨迹） |
| NORMAL | `Ctrl+←` | pane 焦点移到上一窗格 |
| NORMAL | `Ctrl+→` | pane 焦点移到下一窗格（两个方向独立可重映射） |
| NORMAL | `Ctrl+E` | 按 step 快速跳转 |
| NORMAL | `Space a t` | 后台任务与排队命令 |
| NORMAL | `Space a a` / `Space a m` | 代理树 / 监控 |
| NORMAL | `Ctrl+Y` | 运行中 Enter 策略（追加 / 排队） |
| NORMAL | `Ctrl+O` | 附件管理 |
| NORMAL | `Ctrl+G` | Goal / TODO |
| NORMAL | `Ctrl+S` | Settings |
| NORMAL | `Ctrl+K` | 用默认编辑器（`$EDITOR` / `$VISUAL` / `vi`）打开 `tui-config.json`；编辑完成后快捷键立即重载 |
| NORMAL | `Ctrl+Shift+C` | 复制正文选区/当前块（与 `y` 等价） |
| NORMAL | `Ctrl+U` / `Ctrl+D` | 上 / 下半页 |
| NORMAL | `Space c t` | 配色主题选择器（`/theme` 同义） |
| NORMAL | `Ctrl+C` | 双击退出（第一次按仅提示） |
| NORMAL | `Ctrl+Q` | 退出；先核对草稿、附件和发件箱 |
| 正文块 | `↑` / `↓`、`j` / `k` | 上下选择正文块，两端停留不环绕；`Ctrl+↑/↓` 只滚动视口 |
| 正文块 | `za` / `zM` / `zR` | 切换当前块 / 全部折叠 / 全部展开 |
| 正文块 | `Enter` / `Ctrl+R` | 进入只读光标 / 上下文菜单（含消息分叉） |
| NORMAL 光标 | `h l w b e 0 $`、`v` / `V` | Vim 式只读移动与字符/整行 VISUAL（无 `x` / `d`） |
| NORMAL / VISUAL | `y` / `Ctrl+Shift+C` | 复制当前代码块/正文块或选区 |
| 正文块 | `t` / `b` | 全局展开/折叠思考块 / 工具块 |
| 正文块 | `g g` / `G` | 首个 / 最新正文块；`G` 选中最新块并让块头落在视口底部 |
| NORMAL | `[` / `]` | 上一个 / 下一个提问终点 |
| NORMAL | `PgUp` / `PgDn` | 翻页；到顶时加载更早历史 |

侧栏聚焦后，`↑/↓` 循环选择工作区或会话，`Space` 展开/折叠工作区，`Enter` 打开会话且保持侧栏焦点，`n` 新建会话，`i` 进入输入，`Ctrl+R` 打开当前项菜单。轨迹聚焦后，`↑/↓` 循环选择 step，`Space` 展开完整事件，`Enter` 跳回对话，`Ctrl+R` 打开 step 菜单。

搜索 buffer 顶栏只保留 `Shift+/ 帮助`；按 `Shift+/`（终端通常发送 `?`）打开完整快捷键与搜索范围说明，再按一次或按 `Esc` 返回。输入阶段 `↑/↓` 回溯最近 20 条持久化查询；Enter 执行查询或跳转结果，`/` 返回查询编辑，`s` 在相关度 / 最近更新 / 命中数排序间循环，`Space` 折叠工作区/会话，`t` / `b` 折叠思考/工具匹配，`PgUp` / `PgDn` / `Home` / `End` 翻页结果列表，`Ctrl+↑/↓` 与 `Ctrl+PgUp/PgDn` 滚动右侧预览。鼠标：点击结果行选中、双击跳转（工作区/会话双击切换折叠）、滚轮按位置滚动列表/预览/帮助页、点击查询行回到输入阶段；终端 resize 后预览重新锚定到命中块。解析期间显示逐会话进度（Host 候选显示已解析数，本地扫描显示已扫描与命中数；`Esc` 可随时取消），结果行与预览都会跟随选中项滚动并高亮查询词，命中词高亮按一次计算并跨换行边界着色（巨型工具结果不会拖慢渲染）；会话行显示命中数、会话内匹配最新优先；Host 命中但不在侧栏列表中的会话，用其历史尾页的最新事件时间参与“最近更新”排序。排序切换保留当前选中会话/匹配行。跳转后只高亮命中块内的查询词，`Esc` 清除高亮。若 Host 未挂载搜索索引（`session.search` 不可用），会自动降级为对最近 20 个会话近期历史的有界本地扫描，并在 buffer 顶部提示。

快捷键目录中：`Enter` 编辑当前 JSON 配置项（`{"mode":"normal|insert|all","key":"…","key2":"…"}`，`key2` 可为空），`Shift+Tab` 在 NORMAL / INSERT / ALL 间轮换，`Alt+Enter` 恢复默认。保存前会校验 JSON、模式和两个按键槽位；错误文本会保留以便继续修改。两按组合键（如 `g g`）以空格分隔书写。

## Slash 命令

按 `i` 进入输入框，输入 `/` 后使用 `Tab`、`↑`、`↓` 补全。NORMAL 的 `/` 是正文查找。候选栏会先列出 Host 命令目录（`commands/list`，显示 `input.hint` 参数提示），再补上 TUI 本地命令。TUI 本地命令包括：

| 命令 | 功能 |
|---|---|
| `/reload` | 重新绘制并载入界面状态 |
| `/restart` | 重启进程并恢复当前会话；更新源码后使用，`/reload` 不会载入新代码 |
| `/rewind` | 选择已加载的提问，确认后从该消息之前创建分支并回填提问，原会话不变 |
| `/model` | 模型选择 |
| `/theme` | 切换主题 |
| `/permission` | 权限选择 |
| `/goal` | Goal 面板 |
| `/leader`、`/commands` | 导航和模糊命令面板 |
| `/sessions`、`/previous`、`/layout` | 会话库、上次会话、恢复窗口 |
| `/search`、`/tools`、`/diff` | 高级检索、工具日志、只读改动审阅 |
| `/cache`、`Space s c` | 当前会话缓存诊断；也可点击状态栏右侧的命中率 |
| `/agents`、`/monitor`、`/notifications` | 代理树、监控、通知 |
| `/btw 问题` | 侧问，不创建主会话回合 |
| `/connect`、`/outbox` | 连接与重认证、未送达消息 |
| `/privacy`、`/export` | 本地隐私与历史、会话导出 |

Host 提供的 `/compact`、`/feedback`、`/plan` 等命令会动态出现在命令页；实际清单以当前 Host 的 `commands/list` 为准。无参数 `/export` 优先打开本地面板。

### 主窗口标签与「文件/改动」

主窗口标签为 `对话 | 轨迹 | 子代理 | 后台任务 | 文件/改动`，由 `Shift+Tab`（结构键）、`Ctrl+H` / `Ctrl+L` 循环，也可直接点击标签行。

「文件/改动」订阅 Host 的 `workspaceFiles/changes`。旧协议按文件事件更新，0.3 依据目录失效通知和有限快照比较生成 `M/A/D`。`↑/↓` 选择，`Enter` 分页读取，`PgDn` 加载下一页，`h`/`Backspace` 返回列表，`r` 重新订阅，`q`/`Esc` 返回对话。此页不是 Git 状态的替代品。

默认路径、`@` 补全、工作区树和远端溢出输出走 Host。选择本机附件、编辑配置和草稿、导出是客户端操作；本机 Git 仅用于自托管或明确指定 `--local-workspace` 的 attach。列表/预览带 TTL 异步缓存与请求去重。

## 面板与工具卡

TUI 支持：

- 工作区和分组会话树：新建、打开、重命名、移动、归档、删除和导出；
- terminal、read、search、web、diff 和 generic presentation；最小化的 JSON（如 workflow 结果）自动按 2 空格缩进排布为多行可读结构（正文代码块与思考内容不触碰）；
- 工具审批、AskUser 单选/多选、Plan Review；
- Goal、TODO、后台任务和 Subagent；
- 独立插件清单及 `/` 筛选；
- 空白会话欢迎页：**默认不显示吉祥物 logo**（`Ctrl+R` 打开 logo 面板：预设（40×19 象限块 80×38 真实色）/ 自定义 JSON / 关闭）；品牌行用 **`█▀▄` 半块像素字**绘制（`DEEPSEEK` / `DSH NEOTUI` 两行大字标），**每约 3.5 秒一道斜向高光扫过字标**（纯 TUI 渲染，随主题语义色）；**logo 三态**（`Ctrl+R` 打开 buffer）：预设（内置）/ 自定义（Yazi 风格文件选择器单选 JSON，格式 `{palette, grid}` 40×19）/ 关闭（仅标题），选择持久化到配置文件；版本更新提示收敛到底部（`DeepSeek Harness 可更新 v…` / `dsh-neotui 可更新 v…`，可点击检查，**最新时不显示**）；模式选择为底部提示（`F9 打开模式选择（支持自定义）`）；矮视口（<29 行或 <60 列）回退为普通文本品牌行；
- 11 套配色主题：dark、light、gruvbox、nord、solarized-dark、solarized-light、dracula、onedark、catppuccin-mocha、tokyonight、monokai；`Space c t`、`/theme` 或命令面板打开配色选择器。移动光标预览，`Enter` 或双击应用，`Esc` 恢复已提交主题并关闭；选择保存在 `$DSH_HOME/tui-theme.txt`。
- 启动动画（经典游戏启动器风格，**默认关闭的 meme**）：纯黑 → 白色从屏幕中心圆扩散到全屏（约 1s）→ 四行健康游戏忠告（"抵制不良游戏，拒绝盗版游戏。"等，逐句淡入，约 2s）→ 忠告淡出同时 `DEEPSEEK` 半块大字交叉淡入（约 2s）→ 底部闪烁「按任意键进入游戏」，**按任意键进入**。全程纯 ANSI（`█▀▄`）；`dsh-neotui --launcher-anime`（或 `DSH_TUI_LAUNCHER_ANIME=1`）显式启用，`DSH_TUI_NO_SPLASH=1` 强制关闭，`--script` 模式不播放。

工作区选择器（`Ctrl+W`，确认后移动会话）、文件树（`Space f f`）、设置（`Ctrl+S`）、模型供应商（模型选择器里的 `⚙ 管理供应商…`）、代理树（`/agents`）和技能等面板覆盖当前界面，`Esc` 逐级返回。轨迹、子代理和后台任务也有独立标签。

模型选择器（`Space c m` / `/model`）是供应商文件夹 → 具体模型的层级结构：`Space` 展开/折叠文件夹，`↑/↓` 移动，`Enter` 确认具体模型（带思考强度时再选一档），当前模型以 `●` 标记并默认展开、默认选中。`/` 进入筛选、`Ctrl+/` 退出筛选。

所有 Buffer 都是模态的：点击外部只会吞掉事件，不会关闭 Buffer。退出必须使用界面明确提示的按键或操作。

## 鼠标与终端能力

- 点击工作区、会话、标签、工具块和输入框；
- 拖动侧栏分隔线；
- 滚轮浏览对话、列表和弹窗；
- 输入框拖选并通过 OSC 52 复制；
- 右键消息、轨迹 step 和工作区树打开菜单；
- SGR mouse、bracketed paste、Kitty keyboard、OSC 8、OSC 52；
- ANSI truecolor 差量 framebuffer；
- CJK、组合字符和 ZWJ emoji 的 grapheme-aware 渲染。

不同终端、tmux 和 SSH 环境对 Kitty graphics、keyboard、OSC 52 的支持不同。WezTerm 和 Kitty 是图片预览的推荐终端。

当前会话名通过 OSC 2 同步到终端标题（默认启用，标题会过滤控制字符）。可用 `DSH_TUI_TITLE_MODE=none` 关闭，或设为 `tmux` 请求 tmux DCS passthrough（需 tmux 允许 passthrough）。断线恢复摘要显示中断时长与最大重试次数；连接管理和状态栏按往返时间标出低（≤100ms）、中（≤300ms）或高延迟。系统通知默认关闭；可用 `DSH_TUI_NOTIFY_MODE=osc9`、`osc777` 或 `bell` 显式启用对应终端通知协议。

## 实时更新

DSH 0.3 的 `/connect` 会签发与单个 WebSocket 绑定的凭据。工作区快照、历史记录、实时对话和审批共用一条 `remote.mux` 连接；重连时重新认证。只对当前会话的 `session/follow` 发送 `activate: true`，读取历史不激活会话。队列和运行状态来自 `session/observeState`，后台任务来自 `job/list`，切换会话时取消旧订阅。

两代实测 Host 均可通过 `session/follow` 接收快照、持久事件和回答增量。切换会话时重开订阅，断线后退避重连。流与轮询共用事件游标，防止重复追加。流正常时约每 15 秒轮询对账，不可用时加快轮询；若只有持久历史，可能要等回答完成才看得到。

工作区和归档优先使用 `workspace/follow`。会话列表聚焦时约每 2 秒刷新，其他时候约每 5 秒。**重连不自动重发回执未知的消息**，请先检查目标会话和 Host 队列，再操作[发件箱](docs/workbench.md#回执未知时怎么办)。

## 配置

`tui-config.json` 保存显示名、默认折叠状态、运行中 Enter 策略、快捷键及隐私选项等，`tui-theme.txt` 保存主题。目录依次取 `$DSH_HOME`、`$XDG_CONFIG_HOME`、`~/.config`。`Ctrl+K` 打开实际配置；未设 `userPrefix` 时可用 `DSH_TUI_USER_PREFIX` 覆盖默认用户名。历史和可选草稿是明文，见[升级和回退](docs/workbench.md#升级和回退)。

## 测试

```bash
npm test          # 单元与协议测试
npm run test:pty  # 真实 PTY 生命周期
npm run benchmark # 离线合成负载，不使用 API 密钥
npm run release:check # 离线校验版本、依赖和两个 tarball 内容
npm run test:install # 临时目录从 tarball 安装，bundle 依赖需访问 npm
npm run test:rc   # 完整发布候选验证
```

PTY 测试需要 Python 3、可执行的 DSH CLI 和真实终端支持；用 `DSH_TUI_TEST_CLI="$(command -v dsh)" npm run test:rc` 可显式指定版本。测试在临时目录启动独立 profile 和随机端口的 Web Host，无需连接现有 3080 服务。覆盖终端恢复、自托管认证、会话恢复、审批回传、实时增量、远端文件预览和改动页。模型响应使用本地 Messages API 模拟服务。没有 `bwrap` 时跳过远端文件隔离对照。

脚本化 smoke **不是离线测试**：会连接真实 API、切换会话并输出屏幕内容。仅在隔离的测试 Host 上使用，提前设置该实例的 `DSH_TUI_TOKEN`、测试端口和测试会话 ID，不要把输出当作脱敏日志。省略 `--session` 可能新建草稿。

```bash
node bin/dsh-tui.js --attach "${DSH_TUI_TEST_PORT:?}" --session "${DSH_TUI_TEST_SESSION:?}" \
  --incognito --script test/smoke.script --plain
```

### Remote mux replay（开发者 CLI）

默认关闭。`--replay-record FILE` 在正常 TUI 连接期间仅于退出时写出脱敏后的 Remote mux JSON；路径必须显式给出，目标必须不存在，文件以 `0600` 创建。路径中的 `..`（含 Windows 分隔符）会被拒绝，已有文件不会覆盖。录制仍使用内存 recorder 的脱敏规则，不保存 URL、Cookie、令牌或内容文本。

```bash
node bin/dsh-tui.js --replay-record ./tmp/remote-replay.json
node bin/dsh-tui.js --replay-file ./tmp/remote-replay.json
```

`--replay-file FILE` 是纯离线 transport replay：读取文件后使用 replay WebSocket 依序发送记录的出站帧，并将匹配的入站帧逐行打印为 JSON；不会创建 `Api`，也不会调用 HTTP、Host、DNS 或真实 WebSocket。此模式不与 `--replay-record` 同时使用。

## 当前限制

- TUI 与 Host 必须使用兼容的事件、RPC 和内容块契约；
- **0.3 预设面板只读**：可以查看预设文档，不调用已移除的复制、删除和打开目录接口。无索引时可用 `/search` 按页读取；
- **`session/follow` 的基线回放是进程内状态**：回合进行中接入会话时，已生成文本来自 Host 进程内的累积流；若此时 Host 进程重启，该回合剩余文本只能等 `assistant/message` 落地后才出现（Host 侧限制，TUI 无法补出已丢失的增量）；
- **附件依赖 Host 上传服务**：缺少 `fileUploads/upload` 时非图片文件无法发送，请重试或移除；
- **0.3 文件改动不是递归 diff**：仅采样有限目录；等长覆盖、未监听的子目录和被截断的条目可能漏报；
- Kitty 图片效果受终端实现、cell 尺寸和复用器支持影响；
- 超长工具输出由 Host 截断并给出恢复路径时，`Ctrl+R` 菜单可预览、打开或复制路径。远端文件不可用时不会读取本机同名路径；
- 可编辑快捷键覆盖配置已持久化并经过校验；输入/编辑/全局快捷键均已接入动态 dispatch，`Esc` 退出输入、`Ctrl+Q` 退出与审批弹窗 `y/n` 等安全键保持固定语义。

## 代码结构

```text
src/api.js          协议适配、WebSocket 和 respond；transport/ 处理 HTTP 与工作区流
src/state/          事件归并、草稿、发件箱、上传和窗口布局
src/files/          传输、图片与目录监听
src/leader.js       分组导航；commands.js 命令目录；sidebar.js 会话树
src/term.js         raw mode、鼠标、paste、Kitty keyboard
src/screen.js       cell framebuffer 与 ANSI diff
src/text.js         grapheme、显示宽度和截断
src/md.js           Markdown、代码块和 OSC 8
src/keybindings.js  可编辑快捷键注册表（每个功能主/备两个槽位）
src/widgets.js      Input、Popup、ScrollView、Menu、StatusBar
src/views.js        App、ChatView 和主路由
src/panels.js       Workspace、Trajectory、Queue、Jobs、Settings
src/file-picker.js  三栏文件/目录选择器与图片预览（列表/预览走 Host）
src/host-files.js   Host 文件访问（workspaceFiles/*、fileReferences/*、改动流、附件上传）与异步缓存
app/                DSH bundle 与 Cordis patch
```

## 许可证

MIT

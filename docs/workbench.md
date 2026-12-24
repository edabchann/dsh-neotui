# dsh-neotui 工作台指南

适用于已发布的 0.6.0 与预发布的 0.7.3（npm `pre` / GitHub pre-release）。先看[安装与启动](../README.md#安装与启动)和[Host 实测范围](compatibility.md)。以下按键默认从对话正文的 NORMAL 模式开始；`Space w l` 是依次按空格、w、小写 L。

## 升级和回退

从 0.5.0 升级不需要转换 Host 会话，也不需要重建 profile。先按下面的顺序检查：

1. **保留未发送内容。** 逐个会话检查草稿和附件，先另存或处理；旧版内存草稿不会跨进程恢复。若已有 `/outbox`，先到目标会话和 Host 队列核对未知回执，不要直接重发。普通退出会丢弃内存中的发件箱和附件。
2. **备份本机配置。** `Ctrl+K` 可确认实际文件。目录按 `$DSH_HOME`、`$XDG_CONFIG_HOME`、`~/.config` 取第一个已设置项，备份其中的 `tui-config.json` 和 `tui-theme.txt`（若存在）。保留原有普通 JSON 对象即可，双槽快捷键、`prefixKeys`、输入与搜索历史继续使用。Linux 下配置读写不跟随文件符号链接；使用 dotfiles 链接或损坏的 JSON 时可能回退默认值且无法保存。先备份，再修正为普通文件，不要删除原件。
3. **选择入口。** 已有 Web Host 继续用独立客户端 `--attach`。在 DSH 0.2.2-rc.5 上只升级客户端，不装新版 bundle。自托管按[兼容矩阵](compatibility.md)匹配 bundle 主版本，并先用临时 profile 验证。源码客户端换版后用 `/restart`，不支持原地重启时退出并沿用原启动命令；`/reload` 不重新加载程序代码。
4. **验证习惯和隐私。** 在原会话检查标题、主题、历史和自定义按键。`z`、`/`、`:`、`-`、`Space`、`;` 等结构键可能优先于旧映射；可把冲突操作移到备用槽。要保留正文空格折叠，合并 `"leaderKey": ";"` 到配置。启用按工作区分区不会导入或删除旧共享历史，关闭分区可再次看到。文字草稿默认不落盘，打开 `privacy.persistDrafts` 后以明文保存（新文件 `0600`，不是加密）。
5. **检查侧问。** `/btw` 不再自动读取旧的 DeepSeek 凭据。自托管默认走 Host；attach 需[显式配置直连模型](#给侧问单独选轻量模型)，不需要时可不配置。

**回退**：先处理本次未发送的内容，退出后换回原版本和启动入口。按需恢复备份的本机配置，恢复前另存新配置以免覆盖新增历史。回退客户端不会撤销已发送的消息、会话归档、供应商配置等 Host 变更。

## 第一次打开

已有本地源码 profile 时直接运行 `dsh --profile dsh-neotui`。不想改日常 profile，就在仓库根目录用 `DSH_TUI_TEST_CLI="$(command -v dsh)" npm run dev:profile`。这个开发入口使用已安装的 0.3.0-rc.2 的运行依赖，打印临时数据目录，不覆盖原配置。已有 Web 会话直接 attach，不要为了看同一份数据再开一个自托管 Host。

1. `i` 进入输入，`Ctrl+J` 换行，`Enter` 发送，`Esc` 从输入退回正文。此时再按 `Esc` **可能中断运行中的回合**。要查看任务请用 `Space a t`。
2. `Space s s` 打开会话库，选中会话按 `Enter` 打开。若用 `/` 筛选，先按 `Enter` 确认查询，再按 `Enter` 打开。按 `p` 置顶、`f` 收藏、`t` 设标签，`#` 按标签筛选。`w` 限当前工作区、`s` 切换状态、`r` 最近、`F` 仅收藏、`c` 重置筛选。`Space` 多选，`x` 清选择，`a` 后 `y` 确认归档。归档改变 Host，标记仅保存在本机。
3. `Space w l` 在右侧打开一个空会话，再 `Space s s` 选另一个会话。已在别处打开的会话会切回对应窗口。`Ctrl+←/→` 或点击切换焦点，`Tab` 切换侧栏与主窗口，拖分隔线分配空间。`-` 或 `/previous` 回到上一会话；从高级搜索跳过来时 `-` 先返回结果。
4. `Space a a` 查看子代理，`Space` 标记多个，`m` 并排监控。`Space a n` 打开通知，`Space a o` 核对未送达消息。
5. 不记得按键时停在 `Space` 或 `;` 看分组，按 `:` 输入中文或 `/` 命令名，`?` 看当前区域说明。`Ctrl+Space`（或 `F7`）是原控制面板。设置 `"leaderKey": ";"` 后仅用 `;` 导航，正文空格恢复折叠。

## 窗口与阅读

| 操作 | 快捷键 |
| --- | --- |
| 左、下、上、右分屏 | `Space w h/j/k/l`，或 `p l/n/u/r` |
| 关闭窗口但保留会话、交换位置、最大化/还原 | `p c`、`p x`、`p z` |
| 保存/恢复默认布局 | `p s`、`p o` 或 `/layout` |
| 循环对话、轨迹、子代理、后台任务、文件改动 | `Shift+Tab` 或 `Ctrl+H/L` |
| 侧栏移动、折叠/展开、首尾、预览卡 | `j/k`、`h/l`、`gg/G`、`p` |
| 选块、首尾、按提问跳转、半页 | `j/k`、`gg/G`、`[` / `]`、`Ctrl+U/D` |
| 折叠当前、全部折叠、全部展开 | `za`、`zM`、`zR` |
| 进入只读光标、字符/行选择、复制、块菜单 | `Enter`、`v/V`、`y`、`Ctrl+R` |
| 外部编辑器编辑草稿 | `Ctrl+Space G`，需 `$VISUAL` 或 `$EDITOR`，非零退出保留原文 |

每个会话有自己的文本、光标、撤销和附件。活动窗使用完整聊天视图和实时跟随；其余窗显示可滚动的紧凑快照和草稿摘要，不同时持有多套编辑器或逐 token 订阅。后台按需刷新最近 80 条，运行中约 2.5 秒、空闲约 15 秒；网络出错保留快照。放大后暂停其他窗口的预览刷新。紧凑视图滚轮与激活后的正文行数不一一对应，切回时恢复上次活动正文的滚动位置。

`/reload` 在当前进程内重载界面与会话。`/restart` 需 Node 和平台支持 `process.execve`；遇到待审批、发件箱未清、未保存草稿或附件时拒绝重启。普通退出不会保存仅在内存里的内容。

窗口树最多 8 个叶子（含侧栏），深度上限 4，分割时左右各至少 40 列或上下各至少 12 行。设置 `"restoreLayout": true` 可在正常退出时保存，下次用相同目标和启动目录恢复；明确的 `--session` 或重启交接优先。失效会话会被跳过。布局不是草稿备份。

命名布局保存在独立的本机状态中，按 Host 和启动路径隔离；布局只保存窗口树、会话 ID、标签和滚动位置，不保存消息正文或草稿。常用命令：

```text
/layout save review       保存当前命名布局
/layout list              浏览并恢复一个布局；从列表按 d 删除选中布局
/layout open review       恢复命名布局
/layout delete review     删除命名布局
/layout session review    只打开该布局当前会话，不恢复分屏
/layout status            查看布局数、草稿、附件和发件箱的恢复状态
```

恢复布局如果检测到附件或发件箱任务会停止，并提示先处理。草稿保存在独立文件，布局恢复不覆盖草稿；若有尚未持久化的草稿会给出提醒。命名布局受本机隐私与无痕策略约束。

## 搜索、工具和代理

- `/` 搜索已加载正文，`n/N` 跳转，`Esc` 先清高亮。`Ctrl+Space s` 是原跨会话索引树，适合快速查找；无索引时会提示降级。这里的 `/` 指 NORMAL 单键，输入 `/search` 等命令则先按 `i`。
- `/search` 或 `Space s f` 直接分页读取 Host 持久化历史。`Tab` 逐项选会话、同目录、全部或含归档范围、角色、正文/思考/工具调用/输出/路径、字面或正则、本地起止日期。左右键或空格切换；`Enter` 搜索，`j/k` 浏览，`Ctrl+↑/↓` 滚预览，`n` 继续、`r` 重扫、`/` 改查询、`Esc` 先取消再退出。每批最多 8 页，每页请求 50 条，最多保留 2000 个结果。正则在独立 worker 中执行，每页限时 1.5 秒。跳转优先匹配调用 ID、消息 ID 或事件序号，最多再加载 40 页，每页请求 80 条。预算内定位不到会提示，不等于没有命中。
- `/tools` 或 `Space f t` 按组查看已加载的工具调用。`Tab` 切列表与详情，`z` 折组，`f` 折内容，`p` 切 JSON 排版，`[` / `]` 翻页，`y` 复制命令，`c` 回正文，`d` 打开 Diff，`o` 读取 Host 提供的完整输出路径，不能恢复 Host 未保存的内容。
- `/agents` 查看后代树，`Enter` 详情，`m` 监控，`←/→` 切换，`i` 补充指令，`x` 后 `y` 确认中断。`/monitor` 直接进入监控。每轮最多读取 64 个后代、并发 4，面板约每 3 秒刷新，最多并排三列。旧 Host 或一次性代理不一定支持所有控制操作。
- `/notifications` 用 `Tab` 切分类，`j/k` 选择，`Enter` 跳转。依据本次连接观察到的事件和投影汇总运行、审批、任务、排队、未读和 Token 用量，不是完整的历史账单，也不替代审批弹窗。

## 连接与 SSH

两种方式任选其一。远端已安装 profile 时，可直接 `ssh -t user@server 'dsh --profile dsh-neotui'`；此时客户端、剪贴板程序、导出文件和配置都在服务器上。若希望文件选择器能选笔记本上的附件，请在笔记本运行客户端并将远端回环端口转发到本机：

```bash
# 终端一：远端已有 Web Host 监听 127.0.0.1:3080
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13080:127.0.0.1:3080 user@server

# 终端二（Bash / Zsh）：替换本机仓库路径和远端工作区路径后，整段执行。
# 在提示处输入远端 Host 的启动令牌，不是模型密钥。
(
  cd /path/to/dsh-neotui || exit 1
  printf 'Host token: ' >&2
  IFS= read -rs DSH_TUI_TOKEN || exit 1
  printf '\n' >&2
  [ -n "$DSH_TUI_TOKEN" ] || exit 1
  DSH_TUI_TOKEN="$DSH_TUI_TOKEN" node bin/dsh-tui.js --attach 13080 --cwd /srv/project
)
```

端口只是例子。可替换为 `--attach https://host.example`、添加 `--session ID`，或用 `dsh --profile dsh-neotui --attach 13080`。只连接可信 Host，避免在命令行、截图、shell 历史或日志中暴露令牌。SSH 转发后的 `127.0.0.1` 不代表 Host 工作区在本机。**不要在 SSH 转发场景设置 `--local-workspace`**，除非确实信任该 Host 且工作区在客户端也是同一目录。带该参数等于允许客户端对 Host 给出的路径做本机 Git / 打开操作。SSH、tmux 下 OSC 52 复制、图片显示和扩展键取决于终端与复用器配置。

`/connect` 查看延迟、重试和认证状态，输入新令牌或留空保留，回车重连。手动重连会取消在途请求。若启动时认证失败，重新认证后从会话库选择会话或用 `Space s n` 新建（侧栏聚焦时用 `n`）。支持的订阅会恢复，写请求不会因重连盲目重放。

### 回执未知时怎么办

同一会话的请求按提交顺序发送，不同会话互不阻塞。切换窗口不会改变正在准备的消息目标。超时或断线时，Host 可能已收到了消息。先看目标会话和 Host 队列，再打开 `/outbox`：`r` 复用请求 ID 重试，`e` 取回到没有草稿的输入框，`d` 丢弃。删除或回执未知的操作需再次按同键确认。**旧 Host 未必按 ID 去重**，取回编辑后再发是新请求。发件箱仅在当前进程内，退出前请处理；不要把它当离线持久队列。

## 文件和改动

`i` 后 `Ctrl+O` 打开附件选择器，默认从 Host 读取。清空选择后 `Ctrl+L` 切换本机/Host。`Space` 多选，`Enter` 确认。普通文件在确认时就开始上传，不是等发消息才传；移除引用不会撤回已经上传的字节。`@"含 空格.png"` 和 `@含\ 空格.png` 可引用路径；`@` 文本和目录引用是有限摘录，整份文件请作为附件上传。不要在提示中引用不想发送的内容。

NORMAL 下 `Ctrl+O` 看进度，`x` 取消、`r` 重试、`dd` 移除。0.3 流式上传按 512 KiB 分块，单文件上限 256 MiB，旧编码路径 8 MiB。图片完整读取上限 32 MiB，选择器预览 8 MiB，Host 或模型可能有更小限制。`Ctrl+Shift+V` 读取运行客户端那台机器的剪贴板，取决于系统工具及终端是否转交组合键。非空括号粘贴优先作为文本处理。

`Space f c` 的 0.3 目录监听最多 12 个目录、向下 4 层，跳过 `.git`、依赖和常见构建目录，会漏掉等长覆盖等变化。`/diff` 或 `Space f d` 可审阅已加载消息中的改动；可信本机工作区另外提供只读 Git 对照。面板有限制大文件、二进制内容和输出规模，不执行暂存、提交或回退。

## 供应商管理

输入 `/model` →「管理供应商」→ 选择供应商。可以添加 Host 内置目录项，或新建自定义路由。两代实测 Host 均支持 Chat Completions、Responses、Anthropic Messages、Google Generative AI。可选协议及字段以连接的 Host 为准，并非所有协议都支持相同的兼容开关。

- **编辑与保存**：`Enter` 编辑字段，`Tab` 切换候选值。选「本地校验」不请求网关，不能证明网络或密钥可用；「模型管理」中的模型发现会访问供应商。修改后选「保存配置」。校验会考虑继承的协议、地址和模型；无需为了只改一项缓存设置把继承的配置重填一遍。
- **切换协议**：不兼容的显式开关会暂存，保存前切回原协议可恢复。确认保存会移除不适配的开关。复制自定义供应商只复用模型和主要能力，请重新填写端点和密钥，不复制地址、请求头或凭据。
- **高级设置**：按 Host 能力显示传输方式、请求/连接/流式空闲超时（毫秒）、重试和退避、图片数量/尺寸/字节预算，以及协议专用的工具、推理或角色兼容选项。未确认网关能力时优先继承。选择持续重试可能产生额外请求。
- **公开请求头**：仅允许 `X-Title`、`X-OpenRouter-Title`、`HTTP-Referer`、`OpenAI-Organization`、`OpenAI-Project`、`Anthropic-Beta`、`OpenAI-Beta`。例如输入 `X-Title: Terminal`，输入 `X-Title:` 清除本层覆盖。编辑器不回显已保存的值，但这些设置以明文保存，不能用于密钥或认证头。请用专门的「API 密钥」入口管理凭据。

### 供应商的提示缓存

在供应商表单用 `Enter` 或 `Tab` 循环切换缓存选项。未修改时继承 Host 设置；切回「继承」只删除该字段的用户覆盖。进入「模型管理」展开一个显式配置的模型，可设置协议支持的模型级缓存兼容开关；模型自己的设置优先于供应商默认值。缓存保留策略为供应商级。

- **提示缓存保留**：`short`、`long`、`none`。长期保留需端点支持，可能有额外费用，实际时长由服务商决定。
- **提示缓存键**：`auto` 遵循协议默认值。第三方 Chat Completions 网关若支持 `prompt_cache_key`，可先试 `short` + `enabled`，不必同时开启长期保留。Responses 默认在缓存开启时发送该键；拒绝此参数的网关可选 `disabled`。发送缓存键不保证命中。
- **端点支持长期缓存**、**缓存标记格式**和**工具定义缓存标记**是兼容性开关。只在网关文档明确支持时覆盖；`anthropic` 格式用于接受该标记的 Chat Completions 网关。

## 缓存诊断

`/cache`、`Space s c` 或点击状态栏的「命中」打开当前会话的只读快照。它读取 Host 的持久化历史和当前设置，不会为了诊断再向模型发送提示。`Tab`、`Shift+Tab` 或数字键切换：

| 页签 | 怎么读 |
| --- | --- |
| `1` 概览 | 最近一次、最近 10/50 次、已加载或全会话；另列 Host 汇总、相邻请求突降和压缩前后变化。 |
| `2` 请求 | 从新到旧查看已结算的请求尝试，含重试；`#` 是事件序号，不是用户回合号。 |
| `3` 模型 | 按供应商与模型分组，未知来源不会归到当前模型。 |
| `4` 配置 | 比较当前模型的显式配置、模型覆盖和最近一次用量。历史用量不能证明实际发出了某个请求字段。 |

`j/k`、翻页键或滚轮浏览。首屏读取一页（最多 80 条消息），`m` 再取一页，`a` 继续扫描到开头或达到 30 页 / 20,000 个事件的上限。`s` 停止，`r` 重新取快照，`q` / `Esc` 返回。未读完时只统计已载入范围；不会后台遍历其他会话。

**命中率 = 缓存读取量 ÷（未缓存输入 + 缓存读取 + 缓存写入）**。按输入量加权，不把输出算入分母。状态栏「入」已含读写，不要重复相加。Host 全会话汇总可能把未上报值归零；逐请求历史保留未知值 `—`，仅有部分请求可计算时会标注「样本」和覆盖数。比如 100 个输入中读取 75、输出 10，命中率是 75%，总用量 110。

相邻同供应商、同模型且都有可计算用量的请求下降至少 25 个百分点才提示突降。压缩标记仅说明时间先后。比较设置时保持模型、供应商和长提示前缀一致，同时确认网关回传缓存用量。更改设置不会重算此前请求的实际费用。

## 给侧问单独选轻量模型

在输入框发送 `/btw 这次输出里的 cache read 是什么意思？`。侧问没有工具，不新建会话，不追加主对话历史，不改变主模型。答案在弹窗流式显示，`Esc` 取消/关闭。请求仍可能产生模型费用，供应商也可能记录请求。

自托管默认走内嵌 Host 的 `llm.stream`，跟随当前模型。`Ctrl+K` 编辑客户端配置，把以下字段合并到原 JSON；示例中的模型 ID 要换成你已配置的实际值。同一供应商时可只填 `model`，无需再给密钥。

```json
{
  "btw": {"mode": "host", "model": "your-small-model", "includeContext": false}
}
```

省略 `includeContext` 时，同一 Host 供应商默认携带最近 6 条用户/助手正文的末尾最多 6000 字符；指定其他 `provider` 或直连默认不带。设为 `true` 会把这段正文传给所选服务。`attach` 没有内嵌模型服务，默认提示不可用，不会自动变成外发请求。要在 attach 下使用，请明确选择自己的 OpenAI Chat Completions 兼容端点：

```json
{
  "btw": {
    "mode": "direct",
    "baseURL": "https://provider.example/v1",
    "model": "your-small-model",
    "apiKeyEnv": "DSH_TUI_BTW_API_KEY",
    "includeContext": false
  }
}
```

启动前提供独立的 `DSH_TUI_BTW_API_KEY`，不要复用 Host 访问令牌。也可以设置 `btw.credentialsFile` 为本机绝对路径，文件中单行 `DSH_TUI_BTW_API_KEY=...`，只给自己读取权限。独立子进程通过 IPC 取得所需参数，地址自动追加 `/chat/completions`，仅接受 HTTPS 或本机回环 HTTP，不接受 URL 中的凭据、查询或片段。默认超时 60 秒。

## 隐私、导出与配置

`Ctrl+K` 打开实际配置路径。优先 `$DSH_HOME/tui-config.json`，否则是 `$XDG_CONFIG_HOME/tui-config.json` 或 `~/.config/tui-config.json`。示例为默认历史策略，按需修改：

```json
{
  "restoreLayout": false,
  "privacy": {
    "promptHistory": true, "searchHistory": true, "perWorkspace": false,
    "incognito": false, "persistDrafts": false
  }
}
```

- `/privacy` 管理输入与搜索历史、按工作区分区和本机清除。普通输入最多 50 条、索引树搜索最多 20 条。默认跨工作区共用；使用多个 Host 或敏感仓库时建议分区或关闭。关闭记录不会自动删除历史。`persistDrafts` 仅存文本，不存附件、回执或撤销栈。
- `--incognito` 或 `DSH_TUI_INCOGNITO=1` 本次暂停历史、文本草稿、布局和会话标记的本地读写，跳过 TUI 自动更新查询及本地诊断文件。不是沙箱；不删除 Host 日志，不禁止显式修改配置、外部编辑器临时文件、导出、剪贴板或模型请求。
- 历史、`tui-drafts.json`、`tui-layout.json`、`tui-sessions.json` 和导出都是**明文**，新建本地状态与导出使用 `0600`，不是加密。不要将这些文件提交到仓库。
- `/export` 导出到客户端当前进程目录。ZIP 可包含子代理日志，原始 Markdown 与 ZIP 由 Host 生成。JSON / JSONL 是原始事件；TXT、HTML 和本地筛选 Markdown 可按面板条件选择内容。内容筛选不保证脱敏，分享前自行检查。

### Remote mux 调试录制与离线回放

开发者可从 `src/transport/replay.js` 引入 `createReplayRecorder()`、
`createRecordingWebSocket()` 和 `createReplaySocketFactory()`，为 `Api` 的
`webSocket` 注入录制器包装或离线 socket。
录制器默认 `enabled: false`，只在显式传入 `{ enabled: true }` 时在内存中收集
`{ direction, frame }`；它不创建文件、不连接 Host，也不保存 URL、WebSocket
选项、令牌、cookie 或正文。字符串 payload（路径、会话 ID、消息文本等）会被
替换为 `[REDACTED]`，只有 `type`、`endpoint`、错误代码和 stream ID 等路由字段
保留。使用 `recorder.snapshot()` 取得 JSON 后，是否写盘由调用方自行决定，并应
先做人工复核。`createReplaySocketFactory(recording)` 只消费已有 recording，按
`open` / `cancel` 顺序在内存中回放 inbound frames；它不会发起网络连接。回放
默认严格检查帧类型和 endpoint，测试不完整 fixture 时可传 `{ strict: false }`。

该功能是诊断适配器，不是历史备份或安全边界；不要把未脱敏导出、日志或 Host
响应提交到仓库。

### 导出文件预检与迁移报告

当前版本提供**本地只读预检**和默认 dry-run 的显式迁移执行器；预检本身不会连接 Host，也不会创建、修改或删除会话。执行器只回放源文件中的 `user/message` 为新会话提问；助手/工具事件会跳过并报告，因 prompt 会重新调用模型、可能产生费用，不声称无损导入。执行器只有在调用方明确传入确认标记、目标 ID/标题和 Host API 后才会写入。对已有 JSON / JSONL 导出文件运行：

```bash
node src/session-import.js ./session-123.json
node src/session-import.js ./session-123.jsonl --report ./migration-report.json
```

预检会检查 JSON 结构、事件 `seq` / `type`、重复序号、乱序与缺口、事件数量和文件大小上限，并报告导出中携带的源 `sessionId`。报告只包含元数据与冲突，不写入消息正文；`--report` 使用独占创建和 `0600` 权限，避免覆盖既有报告。预检通过时会打印一个**尚未写入 Host** 的新会话目标 ID，作为后续迁移适配器的输入；不会复用源 ID，也不会自动执行导入。`.jsonl` 也接受 `.ndjson` 扩展名。

另有 `src/deepseek-chat-import.js` 提供 `importDeepseekChatArchive(api, workspaceId, filePath, { signal, onProgress })`：通过现有已认证 `Api.request` 将本地 regular ZIP 流式 POST 到 `/api/deepseek-chat-import/archive?workspaceId=…`，校验 Host 的 NDJSON 进度和最终摘要。它拒绝符号链接/非普通文件、非 ZIP 签名和超过 5 GiB 的输入，不写入 ZIP 内容、令牌、Host URL 或响应正文日志。此 Host importer **只接受官方 DeepSeek chat export ZIP schema v3**（`manifest.json`、`chat_session_index.json` 与 `chat_sessions/<id>.json`），不是 dsh-neotui JSON/JSONL 事件日志转换器；需要先由调用方生成兼容的 v3 ZIP，输入事件不会被自动转换。Host 会为每条导入对话建立一个短命 Agent 并运行 Session/Agent 创建与销毁 lifecycle（含已挂载的 setup/listeners），但导入只写入 seed history，**不会发送 prompt，也不会发起模型推理请求**。该安全说明不代表“完全不启动 Agent”或“完全不加载工具注册”。

## 开发、验证和发布顺序

- `npm test` 运行离线测试。`npm run test:rc` 还会启动隔离的真实 Host 和 PTY，使用本机模型桩，最后从两个 tarball 验证安装。`npm run release:check` 离线检查清单、版本、精确依赖和文件白名单。跨代测试另见[兼容矩阵](compatibility.md)。
- `npm run benchmark` 用合成事件测试首次建模、首屏、重绘、输入、流式更新、空闲 CPU 和内存。记录 Node、终端尺寸和负载再比较；10 万事件一次性建模是压力场景，正常会话按页加载。结果不含远端网络、供应商延迟及实际终端绘制成本。
- `npm run demo` 用内存 API、固定时间和实际 framebuffer 生成[演示](assets/workbench.gif)。依赖 Python 3、Pillow、`fc-match` 与 Sarasa Term SC；`node scripts/demo.mjs --inspect` 可查看文本帧。
- 两个包版本保持一致。先由维护者单独授权发布 `dsh-neotui`，确认 registry 已能解析该版本后，再授权 `dsh-neotui-app`。各包 `prepublishOnly` 要求 `DSH_NEOTUI_PUBLISH` 精确匹配正在发布的 `包名@版本`，并重新运行候选检查。CI 仅验证，不自动发布。

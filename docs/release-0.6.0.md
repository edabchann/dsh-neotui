# dsh-neotui 0.6.0：多会话工作台、缓存诊断与 DSH 0.3 支持

这次更新让你可以在同一终端里并排看多个会话，分别保留输入和阅读位置。遇到回答变慢或缓存命中率下降时，可以从状态栏直接查看每次请求的用量，再回到供应商设置核对配置。

## 先试三个操作

- **并排看两个会话。** 在对话正文按 `Space w l` 右分屏，再按 `Space s s` 打开会话库，选中另一条会话按 `Enter`。用 `Ctrl+←/→` 切换焦点，`p z` 放大或还原。会话库还支持置顶、收藏和标签。
- **检查缓存用量。** 按 `Space s c` 或点击状态栏命中率。可以按请求、模型查看读写量、样本覆盖和压缩前后变化。命中率按输入量计算：输入 100、缓存读 75、输出 10，命中率是 75%，不是 75/110。缺失数据和部分样本会有标记。
- **找回上下文。** 按 `/` 在已加载的正文中查找，`n/N` 跳转；`Space s f` 按范围分页检索会话。`:` 可按名称搜索命令，`?` 查看当前区域帮助。

## 还有哪些变化

- **发送与恢复**：同一会话的消息按顺序发送。`/connect` 查看连接或重新认证，`/outbox` 处理未送达消息。回执未知时请先核对目标会话与 Host 队列，重连不会自动重发。
- **文件与代理**：附件可明确选择 Host 或本机来源，上传失败可重试。`/diff` 审阅改动，`/tools` 查阅工具日志，`/agents` 和 `/monitor` 查看代理树与并排监控。
- **供应商与侧问**：`/model` 中的供应商管理按 Host 支持的协议和字段提供高级设置。`/btw` 可使用独立轻量模型，不改变主对话模型。自托管默认使用内嵌 Host；attach 不再自动读取旧凭据，需要显式配置直连。
- **本机数据**：`/privacy` 管理历史、按工作区隔离和可选文字草稿。`/export` 支持 ZIP、Markdown、JSON、JSONL、TXT 和 HTML。导出不保证脱敏，无痕模式也不会删除 Host 日志。

上面的 `/命令` 都在按 `i` 进入输入框后执行。要使用 `Space` 等正文快捷键，先按 `Esc` 回到 NORMAL。

## 安装与升级

**已有 Web Host**：只需独立客户端（Node.js ≥ 22）。先在本机安全设置 `DSH_TUI_TOKEN`，将示例端口换为自己的 Host 端口。

```sh
npm install -g dsh-neotui@0.6.0
dsh-neotui --attach 3080
```

**需要自托管**：请使用兼容的独立 profile。推荐 DSH 0.3.0-rc.2，bundle 要求 DSH `^0.3.0-rc.2` 和 Node.js `^24.22.3 || >=26.13.1`。下面是新建专用 profile 的安装方式，会修改该 profile。

```sh
dsh plugin --profile dsh-neotui add dsh-neotui-app@0.6.0
dsh --profile dsh-neotui
```

从 0.5.0 升级前，请先处理未发送草稿、附件和发件箱，备份本机配置与主题。原有普通 JSON 配置可继续使用。若习惯用空格折叠正文，可设置 `"leaderKey": ";"`。源码更新后用 `/restart` 或退出重开，`/reload` 不会加载新代码。

## 兼容性与限制

- 独立客户端实测连接 DSH 0.2.2-rc.5 和 0.3.0-rc.2。旧 Host 请只升级客户端，**不要安装新版 bundle**。0.3 的预设面板为只读，文件改动页不能替代递归 Git Diff。
- 文字草稿默认不落盘，启用后以明文保存；附件和发件箱不跨进程恢复。非活动分屏显示定时更新的快照，只有当前会话实时跟随。
- 缓存诊断基于 Host 已记录的用量。配置生效不代表上游一定命中，也不能据此推断实际账单。

[工作台指南与回退步骤](https://github.com/edabchann/dsh-neotui/blob/v0.6.0/docs/workbench.md) · [兼容矩阵](https://github.com/edabchann/dsh-neotui/blob/v0.6.0/docs/compatibility.md) · [演示](https://github.com/edabchann/dsh-neotui/blob/v0.6.0/docs/assets/workbench.gif) · [完整变更](https://github.com/edabchann/dsh-neotui/blob/v0.6.0/CHANGELOG.md)

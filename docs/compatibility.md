# Web Host 兼容性

**已有 DSH 0.2 Web Host 时，使用独立客户端 `dsh-neotui --attach`，不要把新版 `dsh-neotui-app` 装到旧 Host。** 能远程读写会话，不代表旧版能加载新版 bundle。

## 实测矩阵

0.6.0 已发布行记录 npm 正式验收；0.7.2 是 GitHub pre-release，不发布到 npm。下表的 attach 测试使用独立客户端及自动协议识别，不更改 Host profile。

| Web Host（CLI 包版本） | 自动识别的协议 | `--attach --session` 恢复 | 发送、实时回答、历史分页 | 自托管 bundle |
| --- | --- | --- | --- | --- |
| 0.2.2-rc.5 | `0.1.5` | 通过 | 通过；旧 `session/page` | 不支持 |
| 0.3.0-rc.2 | `0.3` | 通过 | 通过；新端点 404 后回退 `session/page` | 本机隔离 bundle PTY 通过 |
| 0.4.0-alpha.1 | `0.3` | 通过 | 通过；使用 `session/events` | 本机隔离完整 PTY 通过 |

`0.1.5` 是[客户端协议分支名](../src/api.js)，不是 DSH 版本。0.2.2-rc.5 的 `models/catalog` 为 404，使用 `session/modelCatalog`。0.3.0-rc.3 起 `session/page` 改名为 `session/events`；客户端仅在新 endpoint 返回 404 时回退。DSH 0.4 的 Workspace baseline 带 `environments`，增量新增 `environment` / `environmentRemoved`；neotui 忽略不显示的环境元数据但保留流快照，后续 `upsert` 继续生效。

## 如何复现

在[源码仓库](https://github.com/edabchann/dsh-neotui)根目录运行（npm 客户端不包含测试脚本）。需要支持 PTY 的 POSIX 环境、Python 3 和已安装且可执行的 DSH CLI。实测环境为 Linux、Python 3.14.10、Node.js 26.15.0。单独客户端声明 Node.js `>=22`；启动上述两个 Host 时还要分别满足它们的 Node.js 要求 `>=24.9.0` 和 `^24.22.3 || >=26.13.1`。

```bash
# 必测旧版；把路径换成本机已有的 CLI，也可通过 DSH_TUI_PREVIOUS_CLI 指定。
python3 test/compat-previous.py --previous-cli /path/to/0.2/node_modules/@deepseek-ai/dsh/lib/bin.js

# 加入 0.3 对照。
python3 test/compat-previous.py \
  --previous-cli /path/to/0.2/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --current-cli /path/to/0.3/node_modules/@deepseek-ai/dsh/lib/bin.js

# 加入 DSH 0.4（使用 session/events）。
python3 test/compat-previous.py \
  --previous-cli /path/to/0.2/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --current-cli /path/to/0.3/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --next-cli /path/to/0.4/node_modules/@deepseek-ai/dsh/lib/bin.js
```

兼容性测试校验 CLI 包名和版本，不会自动使用 `PATH` 中的 `dsh`，也不安装包。每个版本使用独立临时 `HOME`、工作区与 Host/客户端 `DSH_HOME`；只连接本地随机端口，以临时令牌认证，模型为本机流式桩和假密钥。无需打开浏览器或操作日常 profile。

1. 通过真实 Host API 创建会话，用不同的随机值标记标题和历史消息。独立客户端恢复指定会话，验证两种标记、`$events` 就绪、`session/follow` 初始快照，以及没有多建草稿。
2. 在 PTY 中按 `i`，输入新消息并回车。回答头部出现时，尾部尚未出现且 Host 仍报告回合运行中；随后必须显示尾部。
3. 按 `Esc` 回正文，`Space s c` 打开缓存诊断，`2` 切换到请求页，`q` 返回。`Ctrl+Q` 退出后检查终端备用屏幕恢复。按每个 Host 支持的 `session/page` 或 `session/events` 回读会话，确认用户消息与助手回答各持久化一次。

这张表把已发布 0.6.0 的验收与当前 0.7.2 GitHub pre-release 候选验证分开。0.4 attach 已走完整对话和缓存诊断；0.3/0.4 bundle 均在本机隔离 profile 通过含审批、文件和实时流的完整 PTY。发布前仍须等待 GitHub main 和 tag CI。结果只覆盖表中具体版本，不代表整条 0.2/0.3/0.4 版本线；跨机网络与真实供应商不在覆盖范围。

## 供应商与缓存的隔离验证

另有独立的回环测试，使用同样的临时 Host 环境和本机 Chat Completions 模拟服务。它通过 TUI 表单保存并回读缓存与传输设置，检查已有 Google 路由不阻断保存，再由 Host 在新会话发送测试请求，验证 `/cache` 可读到结算记录。两个实测版本都还原出 100 输入、缓存读 75、输出 10、总计 110 和 75% 命中率；0.3 额外验证 `enabled` 时网关收到非空 `prompt_cache_key`，0.2 不提供这个开关。模拟用量仅用于验证统计，不代表真实上游的命中率。

```bash
python3 -B test/provider-cache-live.py --cli /path/to/0.3/node_modules/@deepseek-ai/dsh/lib/bin.js
python3 -B test/provider-cache-live.py --cli /path/to/0.4/node_modules/@deepseek-ai/dsh/lib/bin.js
python3 -B test/provider-cache-live.py --previous --cli /path/to/0.2/node_modules/@deepseek-ai/dsh/lib/bin.js
```

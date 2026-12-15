# Web Host 兼容性

**已有 DSH 0.2 Web Host 时，使用独立客户端 `dsh-neotui --attach`，不要把新版 `dsh-neotui-app` 装到旧 Host。** 能远程读写会话，不代表旧版能加载新版 bundle。

## 实测矩阵

客户端是本仓库 `dsh-neotui` 0.6.0 源码。下面两行使用同一个客户端、同一套真实 PTY 测试，未指定 `DSH_TUI_PROTOCOL`。

| Web Host（CLI 包版本） | 自动识别的协议 | `--attach --session` 恢复 | 发送、流式显示、回读 | `dsh-neotui-app` 自托管 |
| --- | --- | --- | --- | --- |
| 0.2.2-rc.5 | `0.1.5` | 通过 | 通过 | 不在支持范围 |
| 0.3.0-rc.2 | `0.3` | 通过 | 通过 | 通过自托管 PTY 验证 |

`0.1.5` 是[客户端协议分支名](../src/api.js)，不是本次运行的 DSH 版本。0.2.2-rc.5 上 `session/list` 正常，`models/catalog` 返回 404，旧的 `session/modelCatalog` 可用。不要仅凭 Host 支持 `/connect` 就认定它使用 `0.3` 协议。自托管 bundle 声明 `engines.dsh: ^0.3.0-rc.2`，即使用 profile 的 `--attach` 入口也要先满足本地加载条件。

## 如何复现

在[源码仓库](https://github.com/edabchann/dsh-neotui)根目录运行（npm 客户端不包含测试脚本）。需要支持 PTY 的 POSIX 环境、Python 3 和已安装且可执行的 DSH CLI。实测环境为 Linux、Python 3.14.10、Node.js 26.15.0。单独客户端声明 Node.js `>=22`；启动上述两个 Host 时还要分别满足它们的 Node.js 要求 `>=24.9.0` 和 `^24.22.3 || >=26.13.1`。

```bash
# 必测旧版；把路径换成本机已有的 CLI，也可通过 DSH_TUI_PREVIOUS_CLI 指定。
python3 test/compat-previous.py --previous-cli /path/to/0.2/node_modules/@deepseek-ai/dsh/lib/bin.js

# 加入新版对照。
python3 test/compat-previous.py \
  --previous-cli /path/to/0.2/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --current-cli /path/to/0.3/node_modules/@deepseek-ai/dsh/lib/bin.js
```

兼容性测试校验两代 CLI 的包名和版本，不会自动使用 `PATH` 中的 `dsh`，也不安装包。每个版本使用各自的临时 `HOME`、工作区和独立的 Host/客户端 `DSH_HOME`。测试仅连接自己启动的 `127.0.0.1` 随机端口，以临时启动令牌认证；模型由本机流式桩响应，使用假密钥。无需打开浏览器或操作日常 profile。

1. 通过真实 Host API 创建会话，用不同的随机值标记标题和历史消息。独立客户端恢复指定会话，验证两种标记、`$events` 就绪、`session/follow` 初始快照，以及没有多建草稿。
2. 在 PTY 中按 `i`，输入新消息并回车。回答头部出现时，尾部尚未出现且 Host 仍报告回合运行中；随后必须显示尾部。
3. 按 `Esc` 回正文，`Space s c` 打开缓存诊断，`2` 切换到请求页，`q` 返回。`Ctrl+Q` 退出后检查终端备用屏幕恢复。通过 `session/page` 回读原会话，确认这次的用户消息和助手回答各持久化一次，诊断没有新增用户消息。

这些结果只覆盖表中的两个具体版本和上述连接场景；不是对整个 0.2.x/0.3.x 系列的保证。未实测更早的 0.1.5 或 `legacy` Host，也未据此验证旧版的审批、文件传输、断线重连、跨机网络、真实模型服务或旧版 profile 加载。

## 供应商与缓存的隔离验证

另有独立的回环测试，使用同样的临时 Host 环境和本机 Chat Completions 模拟服务。它通过 TUI 表单保存并回读缓存与传输设置，检查已有 Google 路由不阻断保存，再由 Host 在新会话发送测试请求，验证 `/cache` 可读到结算记录。两个实测版本都还原出 100 输入、缓存读 75、输出 10、总计 110 和 75% 命中率；0.3 额外验证 `enabled` 时网关收到非空 `prompt_cache_key`，0.2 不提供这个开关。模拟用量仅用于验证统计，不代表真实上游的命中率。

```bash
python3 -B test/provider-cache-live.py --cli /path/to/0.3/node_modules/@deepseek-ai/dsh/lib/bin.js
python3 -B test/provider-cache-live.py --previous --cli /path/to/0.2/node_modules/@deepseek-ai/dsh/lib/bin.js
```

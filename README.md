# dsh-opencode-lite

三合一 DSH（DeepSeek Harness）插件：免费模型直连 + 慢请求自动换路提速 + 免费模型可用性面板。

仓库：<https://github.com/muxue-muxue/free-token>

## 功能

1. **免费模型**：模型列表多出一组免费模型，不填 key、不登录即可对话（匿名公共通道）。
2. **换路提速**：会话首请求若太慢（缓冲 2 秒速率 < 150 字/秒），自动换会话 id 重发取快的一次；你只看到最终成功的那条。第二句起不再换路（保护上下文缓存）。
3. **状态面板**：设置页可看哪些免费模型现在能用（可用性油表 + 五格统计 + 每模型徽标 + 重测）。
4. **徽标**：会话标题栏显示当前速率，悬浮看最近几次请求。
5. **`/route` 命令**：在会话里输入 `/route` 查看换路状态、计数和本会话速率；`/route stats` 看最近 6 轮。

## 环境要求

- DSH Web / 桌面端
- Node.js >= 20
- 本机有可执行的 Bun（`npm i -g bun`，或用环境变量 `OPENCODE_LITE_BUN` 指定路径）

## 安装

```bash
git clone https://github.com/muxue-muxue/free-token.git
dsh plugin --profile web add "$PWD/free-token"
```

装完重启一次 DSH。

也可以在 GitHub Releases 下载打包的 zip，解压后把解压目录传给 `dsh plugin --profile web add`。

## 使用

- 打开「设置 → opencode-lite」查看免费模型可用性；点「重新探测」会真实请求各模型（会消耗少量免费额度，可能触发限流，请勿频繁点）。
- 在**已有消息的会话**标题栏看速率徽标；空白新会话不显示标题栏。
- 在会话输入 `/route` 查看换路状态与最近几轮统计。
- 插件内置懒人配置，装完即启用；需要调整可编辑 `cordis.patch.yml`：

```yaml
config:
  enabled: true
  reroll:
    enabled: true
    dryRun: false          # true = 只观测不换路
    windowMs: 2000         # 缓冲判速窗口（毫秒）
    thresholdTps: 150      # 低于此速率换路（字/秒）
    maxRetries: 3          # 最多换几路
    maxPromptTokens: 60000 # 首条 prompt 超长不换路
  observe:
    logEnabled: true
  probe:
    enabled: true
    ttlMs: 300000          # 可用性缓存 5 分钟
```

## 接口

- `GET /opencode-lite/panel` — 状态面板页面（需登录）
- `GET /opencode-lite/status` — 可用性状态 JSON
- `POST /opencode-lite/reprobe` — 重新探测
- `POST /opencode-lite/clear` — 清空探测缓存
- `GET /opencode-lite/rate?session=<id>` — 徽标速率数据

## 说明与边界

- 免费模型由提供方按出口 IP 限流：用的人多时可能提示没额度，等待即可，不是插件故障。
- 面板状态来自真实探测，**会过期**、重测需等待，且探测本身消耗少量额度。面板只判断「能否使用」，不显示剩余额度数字。
- 只支持文本，不支持图片输入。
- 长回复期间若手机熄屏，系统可能冻结/回收后台进程导致流式中断；插件会在尚未输出任何内容时自动重发一次，并在报错里给出真实原因（上游断流或进程被信号终止）。
- 不含账号管理、代理设置、付费模型加速。

## 验证

```bash
node tests/unit.test.mjs          # 29 项离线单测
# 集成冒烟：先让 node_modules 指向 DSH 安装目录
ln -sfn /opt/dsh/node_modules node_modules
node tests/integration.mock.mjs
rm -f node_modules
```

## License

MIT

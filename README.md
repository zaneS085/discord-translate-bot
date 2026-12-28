# Discord 服务器翻译 Bot

Cloudflare Worker 接收服务器内的 Discord 交互。用户主动触发翻译，只有调用者可见。Bot 不监听全部消息，不需要常驻 Gateway。

- **首次使用强制选择偏好语言**。新用户第一次点击 **Translate** 或使用 **`/translate`**、**`/recent`**、**`/pick`** 时，会先弹出私密语言选择器（支持常见 16 种语言及自定义语言输入），保存到 D1 的 `user_prefs` 表。设置后，右键 **Translate** 会直接翻译成你的偏好语言；点击 **✍️ Translate a reply** 默认回复为原消息对应的语言；`/translate` 不填目标语言时默认翻为 English（英语用户默认翻为服务器主语言 Chinese）。随时可通过译文下的 **🌐 Language** 按钮或 **`/language`** 命令修改。
- **右键消息 → Apps → Translate**。直接将整条消息翻译为用户的偏好语言，支持纯文字、**图片/截图/梗图**（多模态 OCR 翻译，单图 ≤ 4 MB，最多 2 张）、**Discord 转发消息**及 Embed 文本。译文下方提供 **✍️ Translate a reply**、**💡 Explain**（按需解释黑话/缩写/语气）、**⬇️ Next 5**（顺着往下连翻 5 条）和 **🌐 Language** 四个私密按钮。
- **`/recent [count]`**。一键将频道最近 2～20 条（默认 10 条）短句打包为一次请求连贯翻译，自动过滤纯表情/纯链接，底部带 **⬆️ Earlier N** 按钮继续往上爬楼。
- **`/pick`**。弹出 Discord 原生多选菜单（列出最近 20 条消息），可任意勾选 1～10 条一次性打包翻译。
- **Translate a reply**。点击按钮后可以编辑或清空原文，填写回复草稿。目标语言留空时自动翻译为原消息对应的语言（混合语言时优先选择非回复方语言）。两者都为空时需指定语言。
- **`/translate text:… target:…`**。直接翻译草稿，未填 `target` 时默认译为 English（英语用户默认翻为服务器主语言）。不会附带频道历史。
- **`/language [lang:…]`**。查看或修改个人偏好语言。

超长结果用 TXT 附件发送。所有回写禁用提及通知。详情见[架构与验收标准](docs/context-routing.zh-CN.md)和[离线交互示例](docs/context-routing.html)。

## 本地验证

推荐 Node.js 22.20 或更高版本。以下命令使用本地 D1 与模拟的 Discord、Gemini API 响应，不会注册命令或部署。

```sh
npm ci
npm run typecheck
npm test
npm run eval
npm run db:local
npx wrangler deploy --dry-run --outdir dist
```

复制 [.dev.vars.example](.dev.vars.example) 为 `.dev.vars` 后可用 `npm run dev`。本地开发时由 Wrangler 模拟 D1，配置真实密钥后的模型请求可能产生费用。不要将密钥、用户消息或真实测试结果提交进仓库。

## 在测试服务器启用

### 1. Discord 应用与权限

在 [Discord Developer Portal](https://discord.com/developers/applications) 为应用启用 [Guild Install](https://docs.discord.com/developers/quick-start/getting-started)，选择 `bot` 与 `applications.commands`。填好本地 `.dev.vars`。

| 变量 | 来源和用途 |
|---|---|
| `DISCORD_APP_ID`、`DISCORD_PUBLIC_KEY` | General Information 下的 Application ID 和 Public Key |
| `DISCORD_BOT_TOKEN` | Bot 页面生成，用于命令注册和经过授权的历史读取 |
| `DISCORD_TEST_GUILD_ID` | 测试服务器 ID，仅供注册脚本使用 |
| `GEMINI_API_KEY` / `GEMINI_API_KEYS` | [Google AI Studio API 密钥](https://aistudio.google.com/apikey)（[官方 API 参考](https://aistudio.google.com/api-reference)）。可填单个或多个逗号分隔的密钥（来自不同 Google Cloud 项目）用于翻译负载均衡；也兼容旧变量名 `LLM_API_KEY` |
| `GEMINI_DECISION_API_KEY` | 可选，单独指定给 `gemini-decision-2` 的固定单密钥（不做负载均衡；未填时默认固定使用第一个密钥） |
| `REPLY_SECRET` | 独立随机值，建议至少 32 个随机字节。可通过密码管理器生成。轮换后旧按钮无法恢复原文 |

先运行 `npm run register -- --link-only` 获取安装链接。完成安装后执行 `npm run register`，向测试服务器逐条注册这五个命令（`Translate`、`/translate`、`/recent`、`/pick`、`/language`）。准备推广到所有安装服务器时才用 `npm run register -- --global`。脚本会更新同名同类型命令，保留其他命令。完成全局注册后可在开发者工具中移除测试服务器的同名覆盖项。

### 2. 配置上下文

[wrangler.jsonc](wrangler.jsonc) 的 `CONTEXT_CHANNELS` 初始为空，仅翻译点选的正文。管理员确认频道可用后，按 `服务器ID:频道ID` 列出允许的组合，用英文逗号分隔。每个线程需单独列出。例如两个频道可填 `111:222,111:333`。生产配置变更后重新部署。

开启历史需要 [Message Content Intent](https://docs.discord.com/developers/events/gateway#message-content-intent) 和 Discord 可能要求的批准。Bot 与调用者都要拥有 [View Channel 和 Read Message History](https://docs.discord.com/developers/topics/permissions)。私有线程还会核对双方成员身份。不会去其他频道补取历史。

- 每次只读取目标消息之前的 8 条和必要时的一条直接引用。普通候选限 10 分钟内。引用可更早。每条候选最多 240 个 Unicode 码点。
- 最多 6 条候选会连同正文发送到 Google 官方 [Decisions API](https://aistudio.google.com/docs/decisions-api)（`POST https://generativelanguage.googleapis.com/v1beta/decisions`，模型 `gemini-decision-2`）。当配置了 `LLM_HARD_MODEL` 时，同一次请求会顺带评估一个 `hard`（`noul`）两档难度问题；无候选上下文的翻译则发一次单问题 `hard` 请求（失败或超时自动降级常规档）。Worker 只接受预先生成的空集、单条或双条组合。
- 翻译调用 Google 官方 `generateContent` 接口，按**优先同 Key（吃满单 Key 两模型再切下一个 Key）**执行，遇 `429 / 503` 或单跳超时（存在备用目标时常规消息 `5.5s`、长消息 `8s`，超时后短冷却 `30s`）零等待切换（纯内存冷却，0 D1 写入）：
  - **常规档（Standard）**：`LLM_MODEL`（默认 `gemini-3.1-flash-lite`，显式附加 `thinkingLevel: "MINIMAL"` 压低长尾延迟），困难档为兜底。
  - **困难档（Hard，`hard.noul >= DECISION_HARD_THRESHOLD`，默认 `0.65`）**：`LLM_HARD_MODEL`（默认 `gemini-3.5-flash-lite`），常规档为兜底；将 `LLM_HARD_MODEL` 留空即可退回纯单模型。
  - **多 Key 顺序粘性切链（仅翻译模型）**：配置多个密钥（在 `GEMINI_API_KEY` 或 `GEMINI_API_KEYS` 中用英文逗号分隔）时，按顺序优先使用第 1 个 Key；当前模型撞 `429/503` 后先切**同 Key 的另一模型**，直到该 Key 的两个模型都冷却后才切到下一个 Key（平时只动一个项目，降低多项目并发风控风险）；某个 Key 返回 `401/403` 时自动隔离该 Key，不连累其余 Key。Decision 始终固定使用单个密钥（`GEMINI_DECISION_API_KEY` 或第一个 Key），不做负载均衡。
- 两个接口均通过 `x-goog-api-key` 请求头鉴权，默认指向 `https://generativelanguage.googleapis.com/v1beta`。运行日志只保留阶段、路由档位、命中模型、Key 序号（不记密钥本身）、尝试次数、用量、耗时、计数和错误状态。

`PRIMARY_LANG` 与 `SECONDARY_LANG` 用作默认兜底语言，以及 `/translate` 未指定目标语言时的默认目标（非英语用户默认 `SECONDARY_LANG`，英语用户默认 `PRIMARY_LANG`）。

### 3. 创建 D1 并部署

```sh
npx wrangler login
npx wrangler d1 create discord-translate
```

将返回的数据库 ID 填到 [wrangler.jsonc](wrangler.jsonc) 中已有的 `DB` 绑定，替换 `REPLACE_WITH_D1_DATABASE_ID`，避免重复添加绑定。更改 ID 后重新运行 `npm run db:local` 初始化对应的本地库。以下命令会修改远程 Cloudflare 资源。

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put DISCORD_APP_ID
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put REPLY_SECRET
npm run deploy
```

将 Worker 的 HTTPS 地址设为应用的 Interactions Endpoint URL，保存并通过 PING。用测试服务器验证右键翻译、回复表单和 `/translate`。应用从上游升级时不搬迁 KV，已有按钮可能显示空表单。未删除任何旧 KV 命名空间。

## 配额和故障行为

- 每人每 10 秒最多 3 次，使用 [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) 做区域级限流。若同一账户中已使用 `61734`，请为此绑定另选独立命名空间编号。
- `GUILD_DAILY_LIMIT` 默认每服务器每天 10,000 次，UTC 零点重置。按进入翻译流程的请求扣减，模型重试不重复扣减。并发请求通过 D1 原子语句计数。开启严格限额时，计数服务不可用会暂停新的翻译。设为 `0` 可关闭日限额及该项写入。
- 只有右键翻译成功后才另外保存原文和译文。写入失败仍发送译文，省略按钮。记录绑定调用者、服务器和频道，一小时后查询失效，每 15 分钟清理。点击时只读取一次，提交时以用户填入的内容为准。D1 有独立的 [Time Travel 备份窗口](https://developers.cloudflare.com/d1/reference/time-travel/)。
- [D1 额度](https://developers.cloudflare.com/d1/platform/pricing/) 按账户共享，插入、删除、索引维护和限额计数均可能产生写入。每服务器设置的日限额不保证账户可承载相同规模。

## 翻译质量评测

[评测脚本](eval/compare.ts) 内置 8 个合成场景，包括同句不同词义、跨话题、短句和提示注入。默认 `npm run eval` 仅离线验证样本。

配置 `GEMINI_API_KEY` 后，`npm run eval -- --live` 会向 Google Gemini 官方 API 发送上述样本并产生 API 费用。默认中英方向，预计 8 次判断与 32 次翻译，另计可能的重试。结果写入被 Git 忽略的 `dist/eval-时间戳/`。先盲评 `blind.json` 中打乱顺序的四份译文，再查看 `key.json`，核对 A 仅正文、B 全候选、C Decision 筛选和 D 人工筛选的对应关系、耗时和模型报告的用量。样本量较小，仅用于初轮检查。

## License

MIT · [LICENSE](LICENSE)

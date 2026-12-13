# ai — Gemini 网页版

## gemini.js

零依赖 Node CLI，直接走 `gemini.google.com` 网页版的 `batchexecute` / WebChannel 接口：
读会话、把某条回答复制到剪贴板、发新问题。协议细节见
[`gemini-web接口文档.md`](gemini-web接口文档.md)。

```bash
node gemini.js                             # 交互：给会话，逐个回答挑着复制
node gemini.js list <会话>                 # 列出轮次
node gemini.js read <会话> [--json]        # 打印全部轮次
node gemini.js copy <会话> [-n N]          # 复制第 N 条回答（默认最新）
node gemini.js config                      # 账号 / 地区 / Gem 目录
node gemini.js raw <rpcid> "<载荷>"        # 直接打任意 RPC
```

## 认证

| 参数 / 环境变量 | 说明 |
|---|---|
| `--cookies` / `GEMINI_COOKIES` | cookie 文件，默认脚本目录 `.gemini-cookie`；必须含 `__Secure-1PSID` |
| `--at` / `GEMINI_AT` | 页面加载下发的一次性 `at` 令牌，缺省时脚本自动从会话页取 |
| `--account` / `GEMINI_ACCOUNT` | URL 里的 `/u/<n>/` 账号序号 |
| `--proxy` | 覆盖 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（脚本自己实现传输，不依赖 Node fetch） |

cookie 获取：登录后在 Network 里对任意一条 `batchexecute` 请求 Copy as cURL，整段粘贴给脚本，
脚本只取其中的 cookie。`.gemini-cookie` 已在 .gitignore。

# scripts

本目录按用途分类收录自用脚本。所有脚本都是「本机工具」，只操作自己的账号 / 自己抓的包，
不依赖任何仓库内构建产物。

## 目录

| 目录 | 用途 | 依赖 |
|---|---|---|
| [`fork-sync.mjs`](fork-sync.mjs) + [`lib/fork-sync/`](lib/fork-sync/) | 批量处理 fork 的上游同步 PR，出 HTML 报告 | Node 20+、`@octokit/rest` |
| [`reenable-actions.mjs`](reenable-actions.mjs) | 批量重新启用仓库 Actions（配合 workflow） | Node 20+ |
| [`setup-android-signing.ps1`](setup-android-signing.ps1) | Android 发布签名环境准备（密钥、gradle 配置） | PowerShell、JDK |
| [`gdrive/`](gdrive/) | Google Drive 共享文件夹整体转存（服务端复制，不下载） | Node 18+、浏览器 cookies |
| [`media/`](media/) | B 站批量下载 / 下载后重命名 | Node 18+、yt-dlp、ffmpeg |
| [`pan/`](pan/) | 夸克网盘分批转存、登录态下载 | Node 18+、浏览器 cookies |
| [`edu/`](edu/) | 万唯教育公众号 H5 抓取（+ 组卷网接口笔记） | Node 18+、浏览器 cookies |
| [`text/`](text/) | Markdown 笔记整理、md→docx、重复文件归置 | Node 18+、pandoc |
| [`md2docx/`](md2docx/) | 带浏览器界面的 Markdown → Word 批量转换 | Node 18+、pandoc、本机浏览器 |
| [`ai/`](ai/) | Gemini 网页版会话读取 / 复制回答 | Node 18+、浏览器 cookies |
| [`vivo-rev/`](vivo-rev/) | vivo 录音转写（LASR）与文本翻译网关 | Node 18+、应用凭据 |

## 凭据约定

仓库里**不保存任何明文凭据**（cookie、appKey、源文件夹 ID、账号序号、本机路径都不写死）。
每个脚本要么读环境变量，要么支持命令行参数，要么在交互终端里逐项询问：

- 浏览器 cookie：按各脚本 README 导出 Netscape 格式文件，用环境变量 / 参数指向它；
  `.quark-cookie`、`.wanweiedu-cookie`、`.gemini-cookie` 等默认缓存文件已在 `.gitignore` 里忽略。
- 应用凭据（`APP_ID` / `APP_KEY`）：从 APK 资源里取（见 `vivo-rev/docs/`），运行时传入。
- 运行期状态（`manifest.json`、`ledger.json`、`*.log`、断点续传记录）同样不入库。

## 运行

```bash
# CommonJS 脚本
node scripts/media/bili-download.js --help

# ESM 脚本
node scripts/gdrive/gd-migrate.mjs plan
```

Node 的 `fetch` 默认不读代理环境变量。走代理访问境外站点时（如 `gdrive/`、`ai/`），
Node 24 可加 `NODE_USE_ENV_PROXY=1`；其余脚本大多自行处理了 `HTTPS_PROXY`。

## 说明

`vivo-rev/`、`pan/`、`ai/` 里的链路是对**自己设备、自己账号**的抓包还原，仅作个人自动化用途；
其中涉及的应用凭据一律不随仓库分发。

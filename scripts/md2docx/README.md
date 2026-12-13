# md2docx — 带浏览器界面的 Markdown → Word 批量转换

Markdown 批量转 `.docx`，默认在 `127.0.0.1` 起一个本地页面：点选文件夹、勾选文件、看进度。
需要原控制台流程时加 `--cli`。

```bash
node md2docx.mjs                          # 浏览器界面
node md2docx.mjs "<目录>"                 # 界面，预填该文件夹
node md2docx.mjs --cli "<目录>" -o <输出> -r -f -y   # 全自动
node md2docx.mjs --port 8790 --no-open    # 指定端口 / 不自动开浏览器
```

依赖：`pandoc`（`scoop install pandoc`）；`--reference <docx>` 可指定参考样式。

## 文件

| 文件 | 作用 |
|---|---|
| `md2docx.mjs` | 入口：参数解析、界面/CLI 两种流程、配置读写 |
| `md2docx-docx.mjs` | pandoc 调用与 docx 后处理（表格网格、页边距、字体、行距） |
| `md2docx-layout.mjs` | 笔记排版规则 |
| `md2docx-ui.mjs` | 本地 HTTP 服务与 API（带会话令牌，绑定 127.0.0.1） |
| `md2docx-ui.js` / `.css` / `.html` | 前端页面 |
| `verify-browser.mjs` | 端到端自检：起服务、用本机 Chrome/Edge 打开页面、校验接口与落盘结果 |
| `md2docx.config.example.json` | 配置样例 |

运行时配置写在同目录 `md2docx.config.json`（绝对路径、最近目录等个人状态），**不入库**；
需要时把 `md2docx.config.example.json` 复制过去即可。

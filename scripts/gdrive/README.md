# gdrive — Google Drive 共享文件夹整体转存

把别人分享给你的 Drive 文件夹**原样搬进自己的账号**：递归扫描后在自己的 My Drive 里重建同名
目录树，文件用 Drive 服务端复制（`files.copy`），本机不下载、不上传，也不占用本地带宽。

## 认证

走 Drive 网页版内部接口，用浏览器 cookies + `SAPISIDHASH`，**不需要 OAuth 客户端**：

```
Authorization: SAPISIDHASH <ts>_<sha1("<ts> <SAPISID> https://drive.google.com")>
x-goog-authuser: <账号序号>      # 单账号填 0；多账号时是 URL 里 /u/<n>/ 的 n
```

cookies 文件：Chrome 装 Cookie-Editor 之类的扩展，在 drive.google.com 上导出 **Netscape 格式**。
其中必须有 `SAPISID`（HttpOnly，`document.cookie` 拿不到，要导出 cookie 文件而不是复制文本）。

## 用法

```bash
# 1) 递归扫描源文件夹 → manifest.json
GD_COOKIE=./cookies.txt GD_SRC=<源文件夹ID> node gd-migrate.mjs scan

# 2) 看摘要（文件夹数 / 文件数 / 体积 / 按类型分布）
node gd-migrate.mjs plan

# 3) 执行：先在我的云端硬盘建根文件夹，再逐项复制（--dry-run 只演练）
GD_COOKIE=./cookies.txt GD_SRC=<源文件夹ID> node gd-migrate.mjs run

# 4) 复验：重新列举目标树，与 manifest 逐文件夹比对
node verify.mjs

# 5) 若出现过重复副本（同名多于源侧），清理多余项（移入回收站）
node cleanup.mjs [--dry-run]

# 6) 生成人读清单 文件清单.txt / 文件清单.csv
node report.mjs
```

## 配置项

| 变量 / 参数 | 说明 |
|---|---|
| `GD_COOKIE` / `--cookie <路径>` | **必填**，浏览器导出的 Netscape cookies 文件 |
| `GD_SRC` / `--src <folderId>` | **必填**，源文件夹 ID（分享链接 `folders/<ID>`） |
| `GD_AUTHUSER` / `--authuser <n>` | 多账号浏览器里的账号序号，默认 `0` |
| `GD_ROOT_NAME` | 目标根文件夹名，默认沿用源文件夹标题 |

## 状态文件

`manifest.json`（源树快照）、`ledger.json`（源 ID → 目标 ID 账本，幂等）、`failures.json` 都在
脚本目录生成，已在 `.gitignore` 里忽略。重复执行 `run` 会跳过已完成的项，可中断续跑。

## 注意

- v2internal 的字段名是 `fileSize`；写成 `size` 会返回 400 **但复制已经执行**，重跑就会多出副本，
  遇到字段类 400 先查目标侧再重跑。
- 源侧 `canCopy=false` 的条目（如 Google 地球地图）复制不了，会在 `failures.json` 里单列。
- Node 的 `fetch` 不读代理环境变量：从中国大陆访问时用 `NODE_USE_ENV_PROXY=1`（Node 24+），
  或先把 `HTTPS_PROXY` 配好。
- cookies 通常一两周过期，重新导出一份覆盖即可。

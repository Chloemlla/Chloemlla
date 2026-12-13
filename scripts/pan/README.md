# pan — 夸克网盘转存 / 下载

两个脚本共用一份 `pan.quark.cn` 的 cookie（默认缓存到脚本目录的 `.quark-cookie`，已在 .gitignore）。
cookie 必须含 `__puus`；获取方式：登录网页版 → F12 → Network → 刷新 → 点任意一条
`drive-pc.quark.cn` 请求 → 右键 Copy as cURL，整段粘贴给脚本即可（脚本自己解析 cookie）。

## quark-save.js — 分享链接分批转存

VIP 批量转存有条数上限，脚本按批发送、每批等完成再隔一会儿发下一批。

```bash
node quark-save.js <分享链接> <提取码>     # 链接里 #/list/share/<fid> 会自动拆出目标目录
node quark-save.js                         # 交互输入
node quark-save.js --dry-run               # 只列出分批，不转存
node quark-save.js --batch 5 --gap 4000    # 每批个数 / 批间隔(ms)
node quark-save.js --download              # 转存完交给 quark-download.js 接着下
```

## quark-download.js — 登录态浏览 / 下载

```bash
node quark-download.js                     # 交互：进目录、多选、下载
node quark-download.js <fid> [fid...]      # 直接下这些文件/目录
node quark-download.js --out <输出目录>
node quark-download.js --concurrency 5     # 1-5
```

配置项：`QUARK_COOKIES`（cookie 文件，`-` 表示只读剪贴板不落盘）、`QUARK_OUT` 等，具体见
`node quark-save.js --ask` 的逐项提示。断点续传状态写在 `<out>/.quark-*.json`，不入库。

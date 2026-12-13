# edu — 教育资源站点抓取

对**自己已登录/已购买的账号**做批量浏览与下载。站点鉴权全部靠浏览器里登录后拿到的 cookie，
脚本不含任何账号信息。

## wanweiedu.js — 万唯教育公众号 H5

```bash
node wanweiedu.js --app <appId> --all --out <输出目录>
node wanweiedu.js --scan-scenes      # 扫场景
node wanweiedu.js --scan-books       # 扫书目
```

| 参数 / 环境变量 | 说明 |
|---|---|
| `--cookies` / `WANWEI_COOKIES` | cookie 文件，默认脚本目录 `.wanweiedu-cookie`；`-` 表示不落盘 |
| `--base` / `WANWEI_BASE` | 站点根（学校/机构专属子域，自己从链接里取） |
| `--refresh-cookies` | cookie 过期后重新从剪贴板抓一份 |

身份靠 cookie `userInfo`（微信用户参数串）。请求签名 `signature=<md5hex>-<nonce>-<ts>` 的
md5 原文里**没有密钥**，可以完整复刻；协议细节见 [`wanweiedu-H5接口文档.md`](wanweiedu-H5接口文档.md)。

断点续传：已下完的文件按直链记在 `<out>/.wanweiedu.json`；扫描缓存 `<out>/.wanweiedu-index.json`；
两者都已在 .gitignore。直链是对象存储的公开链接，支持 Range 续传。

## wln100-组卷网接口文档.md

组卷在线（天星教育·未来脑）的接口与额度笔记，**目前没有配套脚本**，只作参考。

# vivo-rev — vivo 录音转写 / 文本翻译

对 vivo 自家 App 的接口还原。两个脚本共用同一套签名：
`Base64( HMAC-SHA256(appKey, 6 行 canonical) )`，头部走 `X-AI-GATEWAY-*`。

## 凭据（不入库）

应用凭据来自 APK 资源（提取方法见 [`docs/section-auth-signing.md`](docs/section-auth-signing.md)），
仓库里不保存明文，运行时通过环境变量或参数传入：

```bash
export APP_ID=<appid>
export APP_KEY=<appkey>
```

## transcribe.js — 录音转写（LASR）

复现 `com.android.bbksoundrecorder` 的大文件转写链路：
`create → upload(5MB 分片) → run → progress(轮询) → result`，批量并发、断点续传（`.transcribe.json`）。

```bash
APP_ID=<id> APP_KEY=<key> node transcribe.js "<音频文件或目录>"
APP_ID=<id> APP_KEY=<key> node transcribe.js --srt "<路径>"   # 额外输出 .srt
```

| 环境变量 | 说明 |
|---|---|
| `APP_ID` / `APP_KEY` | **必填**，客户端凭据 |
| `VIVO_TOKEN` / `VIVO_OPENID` / `VAID` / `DID` | 登录态，转写不强制 |
| `CONCURRENCY` / `UPLOAD_CONCURRENCY` / `UPLOAD_RETRIES` | 文件并发 / 分片并发 / 分片重试 |
| `LASR_SERVER_URL` / `LANG` / `SCENE` / `SAVE_SRT` | 服务地址、语言、场景、字幕输出 |

## translate.js — 文本翻译

复现 `com.vivo.translator` 的翻译链路：V2（无签名）默认走，401 或 `--sign` 时切 V3 云校验签名。
多条文本按 `\n` 合并成一个请求，响应再拆回。

```bash
APP_ID=<id> node translate.js "Hello world"
APP_ID=<id> APP_KEY=<key> node translate.js --sign --from zh-CHS --to en "你好"
node translate.js --file 文本.txt
```

`APP_ID` 必填；`APP_KEY` 只在签名路径需要。其他环境变量：`USER_ID` / `FROM` / `TO` /
`SERVER_URL` / `VERITY_URL` / `SIGN` / `VERBOSE`。

## docs/

| 文档 | 内容 |
|---|---|
| `录音转写API文档.md` | 总览：端点、参数、响应结构、调用链 |
| `section-auth-signing.md` | 签名原串与算法（凭据已脱敏） |
| `section-endpoints-hosts.md` | 域名与端点映射 |
| `section-asr-lasr-protocol.md` | LASR 协议逐字段说明 |
| `section-app-integration.md` | App 侧集成与配置键 |

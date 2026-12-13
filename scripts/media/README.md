# media — B 站批量下载 / 重命名

## bili-download.js

基于 `yt-dlp` 的批量下载器，接受一整段粘贴文本（链接、BV 号、带编号/标题的下载清单都能识别），
worker 池并发，默认只取音轨（m4a 只重封装不重编码）。

```bash
node bili-download.js                     # 交互：粘贴下载列表，逐项问缺失配置
node bili-download.js 列表.txt            # 从文件读下载列表
node bili-download.js --ask               # 把配置逐项问一遍（回车接受默认值）
node bili-download.js --transcribe        # 下载完成即调用 ../vivo-rev/transcribe.js 转写
node bili-download.js --simulate          # 只抓元数据不下载
```

配置三条通道（优先级：CLI > 环境变量 > 交互提问）：

| 参数 | 环境变量 | 默认 |
|---|---|---|
| `--yt-dlp` | `YT_DLP` | `yt-dlp`（PATH 里的命令） |
| `--cookies` | `COOKIES_FILE` | 无（`-` 表示不用 cookies） |
| `--douyin-cookies` | `DOUYIN_COOKIES` | 无，仅在站点要求时用 |
| `--download-dir` | `DOWNLOAD_DIR` | `~/Downloads/bilibili` |
| `--parallel` | `PARALLEL` | `3` |
| `--audio-format` | `AUDIO_FORMAT` | `m4a` |
| `--state` | `BILI_STATE` | `<下载目录>/.bili-download.json` |
| `--transcribe-js` | `TRANSCRIBE_JS` | `../vivo-rev/transcribe.js` |

断点续传写在下载目录的 `.bili-download.json`；失败项另存 `.bili-failed.txt`，可直接喂回脚本重跑。
依赖：`yt-dlp`（`scoop install yt-dlp`）、`ffmpeg`。

## bili-rename.js

把「序号-UP主标题｜｜《曲名》」形式的音频压成「序号-曲名」，默认只预览，`--apply` 才落盘；
冲突时整批中止，可反复跑（幂等）。

```bash
node bili-rename.js "<目录>"            # 预览
node bili-rename.js "<目录>" --apply    # 执行
```

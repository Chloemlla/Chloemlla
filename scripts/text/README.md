# text — Markdown / Word 文本处理

## md-tidy.js — 学习笔记整理与体检

按结构（条目行 / 义项行 / 小节标题）识别「单词 + 音标 + 词性 + 释义」「语义组 + 多个英文表达」
「熟词生义」这类笔记，统一音标反引号、列表符号、中文标点、空行与行尾空白。
整理会写盘，默认先备份；`--check` 只体检不写盘，可当 CI 用；行尾符与 BOM 原样保留。

```bash
node md-tidy.js "<笔记.md>"            # 整理并写回（先备份）
node md-tidy.js "<目录>" --check       # 只体检
node md-tidy.js "<目录>" --check --strict   # 有问题时退出码非 0
```

## md2docx-pandoc.mjs — 极简 md → docx

命令行版、依赖 pandoc 的批量转换，逐项询问参数。功能更全的版本见 [`../md2docx/`](../md2docx/)
（带浏览器界面、并发、排版），日常优先用那个。

```bash
node md2docx-pandoc.mjs "<目录>" -o <输出> -r -f -y
```

## move-dup-files.js — 归置重复副本

把文件名以 `(1)`、`(2)` 结尾的重复副本移到子文件夹，默认只预览。

```bash
node move-dup-files.js <目录> [--dest <子文件夹>] [--recursive] [--dry-run]
```

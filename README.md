<div align="center">

<img src="desktop/build/icon.png" alt="PaperBridge" width="80" height="80" />

# PaperBridge

**让论文从入库、翻译、精读到批注，在同一个工作台完成。**

源代码可用 · 本地优先 · 保版式双语翻译 · 原译双层批注 · 多端增量同步与设置加密

[![Release](https://img.shields.io/github/v/release/royhang/PaperBridge?style=flat-square&color=2563eb&label=Release)](https://github.com/royhang/PaperBridge/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/royhang/PaperBridge/ci.yml?style=flat-square&label=CI)](https://github.com/royhang/PaperBridge/actions/workflows/ci.yml)
[![Docker](https://img.shields.io/badge/Docker-Self--Hosted-0284c7?style=flat-square&logo=docker&logoColor=white)](#docker-自托管)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-dc2626?style=flat-square)](LICENSE)

**[在线体验](https://royhang.github.io/PaperBridge/) · [下载客户端](https://github.com/royhang/PaperBridge/releases/latest) · [完整使用指南](docs/USER_GUIDE.md)**

[近期亮点](#近期亮点) · [核心能力](#核心能力) · [界面预览](#界面预览) · [下载安装](#下载与安装) · [Docker 自托管](#docker-自托管) · [系统架构](#系统架构) · [安全与同步](#安全隐私与同步可靠性) · [本地开发](#技术栈与本地开发) · [常见问题](#常见问题)

</div>

<img src="docs/screenshots/hero-banner.png" alt="PaperBridge 双语论文阅读与跨设备批注工作台" width="100%" />

> [!TIP]
> **零门槛开始：** 无需注册账号、无需部署后端，打开网页或安装客户端即可在本地管理文献与阅读 PDF；需要全文翻译或 AI 问答时，再按需接入自己的模型或翻译服务。

---

## 为什么选择 PaperBridge

读一篇论文，工作流往往被拆得过于零碎：

在文献管理器里整理题录，用独立工具转换双语 PDF，导进平板做手写批注，再把段落复制给 AI 提问。最终，原文、译文、术语、笔迹、笔记与阅读进度散落在多个工具与文件夹中。

**PaperBridge 把整条科研阅读链路收进同一个本地优先（Local-First）的源代码可用工作台**：

```text
抓取与导入 → 文献整理 → 保版式翻译 → 诊断与校订 → 双语精读与批注 → AI 问答 → 带批注导出与多端同步
```

| 科研阅读任务 | 常见工具组合 | PaperBridge 的实现方式 |
| --- | --- | --- |
| **收集与整理文献** | Zotero 等文献管理器 + 浏览器插件 | Connector、DOI、arXiv、多种题录格式与整文件夹导入，统一进入多级文献库 |
| **阅读外文论文** | PDF 阅读器 + 翻译插件或独立转换工具（如 PDFMathTranslate） | 在同一阅读器中一键切换原文、双栏对照与保版式译文 |
| **修正翻译质量** | 手改外部译文文件或整篇重新转换 | 质量诊断中心定位异常段落，支持单段编辑锁定与按术语变化精准重译 |
| **手写与高亮批注** | 将 PDF 导出到 GoodNotes / MarginNote 等独立笔记应用 | 原文页与译文页各自独立保存高亮、手写笔迹与文字评论，互不串位 |
| **AI 辅助精读** | 在阅读器与网页端对话应用之间反复切换 | 原/译双层划词直接提问、框选图表多模态提问（VLM 看图看表）、双模式问答与长文档 BM25 检索 |
| **跨设备同步阅读** | 文件网盘与应用数据库各自维护 | 题录、笔记、笔迹与译文缓存增量合并，PDF 原文件独立队列去重传输 |
| **输出阅读成果** | 分别导出文档与纯文本笔记 | 导出原文或三种版式译文 PDF，按需烧录矢量高亮与手写笔迹，并写入标准 `/Text` 评论批注 |

> PaperBridge 专注于减少科研阅读过程中的工具切换，并不试图替代所有专业文献管理、出版排版或独立手写笔记软件。

---

## 近期亮点

**从多模态看图、上下文工程与丝滑流式输出，到全新七套主题与独立字体（v2.3 – v2.6.3）。**

| 版本方向 | 核心升级 |
| --- | --- |
| **🎨 全新主题系统、七套风格与独立字体（v2.6）** | 内置原版（默认）、留白、Material、浮岛、书卷、工作台、墨水屏七套风格（均含浅色 / 深色）；支持为每套主题独立设置界面字体（黑体 / 宋体 / 楷体 / 等宽 / 自定义本机字体名），以及主题色、底色、顶栏颜色、论文纸色、字号、行距、疏密、圆角与动效（仅存本机，不随云同步）。「书卷」主题阅读顶栏沿用原版多标签页与三段式图标排布，并保留竹纸暖色、宋体与线装书文武线；Electron 窗口背景色与 Android 系统栏随主题同步持久化；PDF 默认自动裁切页边距（启用手写时自动恢复），深色纸张反色时智能还原真实照片；全站界面文案全面规范化。 |
| **🖼️ 多模态框选图表与画框标注（v2.4）** | 在 PDF 上框选架构图、实验表格或公式区域即可发送给支持视觉的模型，支持「画框」重点标注（4 色、撤销 / 清空）与内置快捷分析；配套缩略图降采样 LRU 缓存与历史截图自动卸载，兼顾看图质量与 Token 预算。 |
| **🧠 上下文工程与 100 层递归子会话（v2.5）** | 引入双语 / LaTeX / 图片 Token 计量、三种正文上下文策略（智能 BM25 检索 / 附带全文 / 仅引用）、上下文溢出自动降级重试、`[user, assistant]` 检查点投影、双策略滚动记忆压缩（默认零额外调用本地极速压缩 / 可选后台智能摘要）与单行可观测账本；记忆预算 `1500` 字、自动置顶 `[长期要求]` 并支持可编辑「本会话固定要求」。划词支持「引用提问」与纯内存递归「临时子会话」（最多 **100 层**，有界嵌套摘要，退出恢复滚动位置与草稿并静默清空）。 |
| **⚡ 丝滑流式输出、公式与选区优化（v2.4 – v2.5）** | 新增帧率无关的自适应字符平滑器（60Hz / 120Hz 节奏一致，保护 UTF-16 代理对与 LaTeX 反斜杠）、单调不可变分块 `<StreamingMarkdown />` 与隔离实时气泡渲染（告别 `O(N²)` 重解析）；升级 KaTeX `0.16.47`、支持多行 `$$`、`<sub>`/`<sup>` 与行内公式标点防孤立换行；修复 PDF 双栏阅读顺序 DOM 重排与反向选择，提供连续平滑选区高亮层；零重渲染右侧栏拖拽配合 GPU `transform` 实时缩放预览。 |
| **📚 文献库与跨端可靠性增强（v2.3 – v2.6）** | 支持同文献关联多个分类（重复导入自动关联至当前分类并共享原文与批注）、导入时间与最近打开时间记录排序、并发修改与彻底删除事务保护；修复 iPadOS 17.5.1 主屏幕独立窗口 `IndexedDB` 游标异常（空库短路 + 内存排序 + 顶层错误边界与「重置本机数据库」）；优化 Android 界面与返回键栈；服务端支持每账号存储空间配额配置。 |

<details>
<summary><b>查看 v2.2.0 基础里程碑（质量诊断、智能缓存、导出与同步防丢）</b></summary>

- **译文质量诊断中心**：自动区分正常保留原文的参考文献/公式与异常段落（排版溢出、公式占位符异常、数字丢失、译文过短、空译、原译相同）；支持定位原位、查看完整译文、一键重译与手动精简。
- **智能缓存与人工锁定**：翻译缓存综合服务配置、语言、提示词与术语参数隔离复用；「对照」面板支持手动编辑并锁定（`manual`），批量与整页重译自动跳过已锁定段落。
- **术语精准重译**：增删改术语后自动统计受影响段落与涉及页码；使用大模型翻译时可点击「只重译这几段」，无需整篇重跑。
- **原生书签目录与原文搜索**：读取 PDF 内嵌书签生成可折叠目录树并高亮当前章节；支持 `Ctrl/Cmd + F` 原文全文搜索、大小写切换、跨行连字符还原与 CJK 空格容错。
- **带批注 PDF 导出**：支持导出原文与三种译文版式（仅译文 / 左右对照 / 双语交替），可选烧录矢量高亮、压感手写笔迹与标准 `/Text` 评论批注，支持后台静默下载与隐藏译文错位链接彩框。
- **附件队列与安全退出防护**：分离题录与 PDF 同步状态，持久化 `pendingUploads` 队列并支持重试；主动退出前检查未同步改动；客户端以 `dirtySeq` 防丢，服务端支持并发评论 `[同步冲突副本]`。

</details>

> [!TIP]
> **真实场景：遇到复杂公式推导，不必污染主对话。**
> 在任意问答回复中划选一段文字即可开启纯内存「临时子会话」深入追问（还可在子会话内继续递归嵌套），系统会在底层自动传入固定要求、有界上层摘要与焦点片段；结束后一键返回上一层，临时记录静默清空并恢复原滚动位置与草稿。

---

## 核心能力

<table>
<tr>
<td width="50%" valign="top">

<h3>📐 保版式双语翻译</h3>

基于自研 TypeScript PDF 版面引擎原位重排译文，针对 IEEE / ACM 双栏栏缝、`\IEEEPARstart` 首字下沉、跨栏标题、行内与独立公式、图表与参考文献专项优化。

<br/>
<strong>质量诊断 · 段落重译 · 人工锁定 · 三种导出版式</strong>

</td>
<td width="50%" valign="top">

<h3>✍️ 双层阅读与手写批注</h3>

原文页与译文页均支持划词翻译/解释/五色高亮/提问，各自拥有独立手写图层；支持自动裁切页边距（手写时自动恢复）、深色纸张照片原色还原、平滑连续文本选区与双栏阅读顺序重排；搭配多种论文纸色（白 / 羊皮纸 / 豆沙绿 / 柔光灰 / 夜间，也可自定义）、原生书签目录、`Ctrl/Cmd+F` 搜索与沉浸阅读。

<br/>
<strong>独立图层 · 触控笔防误触 · 批注定位 · 矢量导出</strong>

</td>
</tr>

<tr>
<td width="50%" valign="top">

<h3>📚 一体化文献管理</h3>

类 Zotero 7 三栏文献库：多级嵌套分类树、目录搜索、彩色标签、星标、重复条目检测、回收站，以及拖入整层文件夹自动过滤非 PDF 并还原多级目录、自动防撞名兜底。

<br/>
<strong>全文检索 · 单篇/ZIP 导出 · GB/T 7714 · APA · BibTeX</strong>

</td>
<td width="50%" valign="top">

<h3>🔗 学术文献快速入库</h3>

通过 Chrome / Edge Connector 在知网（CNKI）、arXiv、IEEE、Nature、ScienceDirect 等页面一键选分类与标签抓取入库；支持 DOI / arXiv / PDF 链接及多种题录批量解析。

<br/>
<strong>浏览器插件 · DOI / arXiv · RIS / NoteExpress · 桌面与云端直连</strong>

</td>
</tr>

<tr>
<td width="50%" valign="top">

<h3>🧠 AI 精读与术语管理</h3>

可选 **「原文 + 领域拓展（默认）」** 或 **「严格仅依据原文」**；支持 **框选图表与画框标注多模态提问**、智能 BM25 页检索、溢出自动降级重试、本地极速 / 智能摘要双策略记忆压缩、可编辑「本会话固定要求」、丝滑逐字流式渲染及 **最多 100 层递归临时子会话**，数学公式完整支持 KaTeX 渲染。

<br/>
<strong>看图提问 · 上下文工程 · 丝滑流式 · 递归子会话 · 术语精准重译</strong>

</td>
<td width="50%" valign="top">

<h3>🔄 本地优先与多端同步</h3>

数据默认存于本机，零账号即可单机阅读与管理；需要跨设备时可选桌面局域网共享或 Docker 单端口自托管，支持增量合并、Gzip 传输、SHA-256 附件去重、客户端设置加密与本地备份。

<br/>
<strong>增量合并 · 附件队列 · 设置加密 · 离线预缓存策略</strong>

</td>
</tr>

<tr>
<td colspan="2" valign="top">

<h3>🎨 七套界面风格与自定义外观</h3>

内置原版、留白、Material、浮岛、书卷、工作台、墨水屏七套风格（均含浅色 / 深色），切换后布局、图标、字体与圆角整体联动。主题色、底色、顶栏颜色、论文纸色、字体、字号、行距、界面大小、疏密、圆角和动画均可独立调整；外观仅保存在本机，不随云同步。阅读文献时自动隐藏顶部外观快捷图标，保持阅读界面简洁专注。

<br/>
<strong>浅色与深色 · 自定义配色 · 桌面窗口/安卓系统栏联动 · 手机与平板适配</strong>

</td>
</tr>
</table>

<details>
<summary><b>查看 PDF 排版、质量诊断与译文缓存细节</b></summary>

- **版面与公式保留**：通过自研内容流解析与版面分析引擎（`src/pdfout/engine.ts`、`layout.ts`、`typeset.ts`）识别公式（含分数线、根号）、图表与双栏边界，并以 [HarfBuzz](https://github.com/harfbuzz/harfbuzz) 子集化嵌入 Noto Serif SC 中文字体。
- **质量诊断分级（`src/pdfout/diagnostics.ts`）**：自动区分正常保留原文的参考文献/公式与真实问题（排版溢出、公式占位符不匹配、数字不一致、译文过短、空译、原译相同）；可修复异常支持一键重译，排版溢出支持定位原文并手动修改精简，同时修复旧版对未实际缩字号却提示“已缩小字号”的误报。
- **可控重译与缓存隔离（`src/services/translate.ts`）**：翻译缓存键综合服务配置、源/目标语言、原文及大模型相关提示词与术语生成；新缓存额外记录模型、服务类型、目标语言与术语摘要用于识别旧译文，手动锁定译文则按文献、目标语言与原文单独保存，在单页重译和批量重译时自动跳过。
- **三种译文导出与批注写入**：支持「仅译文」「左右对照」「双语交替」，可勾选烧录矢量高亮与矢量手写笔迹，并写入标准 PDF `/Text` 评论批注；支持后台静默生成与自动隐藏译文页错位超链接彩框。

</details>

<details>
<summary><b>查看文献导入、整理与数据备份细节</b></summary>

- **整文件夹与防撞名导入**：上传或拖入整个多层文件夹时自动跳过非 PDF 与系统隐藏文件，按原目录结构创建多级分类；若不同 PDF（如教材分章或课程讲义）提取出的标题与库内已有不同 PDF 撞名，则自动优先采用原文件名作为显示标题。
- **批量题录与原文下载**：支持知网 GB/T 7714、NoteExpress、EndNote、RIS、RefWorks 与 BibTeX 批量导入；文库支持单篇直接下载原始 `.pdf`，或批量勾选多篇后打包为 `.zip` 下载（尚未缓存的云端附件会自动按需拉取）。
- **整库备份与设置迁移**：在「设置 → 数据」可将本机文献库中的题录、分类、标签、笔记、手写、术语、对话、译文缓存及**已缓存到本机的 PDF 原文件**打包为 `.zip` 备份（不含 API Key），导入恢复采用安全合并模式；*注：仅保存在云端、尚未下载到本机的 PDF 不会自动补齐，完整迁移前请先确认附件已下载。* 包含 API Key 与提示词模板的明文配置文件 `paperbridge-settings.json` 需单独导出并妥善保管。

</details>

---

## 界面预览

### 双语精读，保留论文原有的阅读逻辑

在同一视图中对照原文与保版式中文译文，在**译文页**与**原文页**均可划词弹出翻译、解释、五色高亮、术语与提问工具栏；右侧 AI 问答支持**框选图表多模态提问**、直接渲染 KaTeX 数学公式并提示模型标注引用页码。

![PaperBridge 双栏论文阅读、框选图表多模态提问与 KaTeX AI 问答](docs/screenshots/reader-dual-formula.png)

### 七套风格与独立字体，随场景切换

原版、留白、Material、浮岛、书卷、工作台、墨水屏七套风格（均含浅色 / 深色），切换后布局、图标、配色与圆角整体联动；每套风格均可单独指定界面字体（含自定义本机字体名），外观仅存本机、不随云同步。

![PaperBridge 七套界面风格与每主题独立字体设置预览](docs/screenshots/themes-showcase.png)

### 从白天的手写批注，到夜晚的沉浸阅读

<table>
<tr>
<td width="50%" align="center" valign="top">
<img src="docs/screenshots/reader-parchment-ink.png" alt="书卷主题下的原版顶栏排布、双层手写批注与朱批笔记" width="100%" />
<br/>
<b>书卷主题 · 原版顶栏排布、双层手写批注与朱批笔记</b>
</td>
<td width="50%" align="center" valign="top">
<img src="docs/screenshots/reader-dark-dual.png" alt="暗夜模式下的双栏论文阅读与划词流式翻译" width="100%" />
<br/>
<b>暗夜模式 · 深色反色纸张与划词对照翻译</b>
</td>
</tr>
</table>

### 为日常科研整理设计的文献库

<table>
<tr>
<td width="50%" align="center" valign="top">
<img src="docs/screenshots/library-light.png" alt="浅色主题三栏文献库、嵌套分类树与右键快捷菜单" width="100%" />
<br/>
<b>浅色主题 · 多级嵌套分类与右键快捷操作</b>
</td>
<td width="50%" align="center" valign="top">
<img src="docs/screenshots/library-dark.png" alt="深色主题文献库与右侧题录详情面板" width="100%" />
<br/>
<b>深色主题 · 题录详情编辑与一键引用导出</b>
</td>
</tr>
</table>

### 把论文带到手机和平板上

同一套工作台自适应桌面、平板与手机屏幕：随时在移动端检索题录、单栏精读羊皮纸或暗夜译文，配合触控笔防误触在平板端流畅手写并多端同步。

![PaperBridge Android 与 iPadOS 移动端展示](docs/screenshots/mobile-showcase.png)

---

## 下载与安装

> [!TIP]
> **想先试试看？** 直接打开 [Web 在线体验版](https://royhang.github.io/PaperBridge/) 即可在浏览器中使用。需要内置跨域代理、双击关联 PDF 或电脑局域网共享平板，推荐使用桌面客户端。

| 平台 | 获取方式 | 形态 / 架构 | 适用场景 |
| --- | --- | --- | --- |
| **Web 网页版** | [在线体验](https://royhang.github.io/PaperBridge/) 或自托管 | 现代浏览器 | 零安装、快速体验 |
| **Windows 桌面端** | [GitHub Releases](https://github.com/royhang/PaperBridge/releases/latest) | `.exe` 安装版 / `.zip` 便携版（x64） | 桌面阅读、插件直连、局域网共享 |
| **macOS 桌面端** | [GitHub Releases](https://github.com/royhang/PaperBridge/releases/latest) | `.dmg`（Apple Silicon `arm64` / Intel `x64`） | Mac 原生桌面工作流 |
| **Android 手机 / 平板** | [GitHub Releases](https://github.com/royhang/PaperBridge/releases/latest) | `.apk`（Android 8.0+） | 内置代理、S-Pen / M-Pencil / 小米笔 |
| **iPadOS / iOS** | Safari 打开 HTTPS 或局域网地址 | Web / PWA（添加到主屏幕） | 全屏平板阅读与 Apple Pencil 手写 |
| **Chrome / Edge 扩展** | [GitHub Releases](https://github.com/royhang/PaperBridge/releases/latest) 或 `extension/` | Manifest V3 扩展 | 知网 / arXiv / IEEE / Nature 一键抓取 |
| **Linux 桌面端** | 从源码自行构建 | x64 `AppImage` | 自行执行 `pnpm desktop:linux` 打包 |
| **Docker 自托管** | `docker compose up -d --build` | 单端口 All-in-One 容器 | 私有云同步、课题组 / NAS 部署 |

### 开始阅读第一篇论文

1. **导入文献**：拖入 PDF 或整个多层文件夹，或者粘贴 DOI / arXiv 编号、知网 / BibTeX / RIS 题录。
2. **接入服务**：在右上角「设置 → API 服务」粘贴或填入自己的大模型 / 翻译引擎配置。
3. **开始精读**：打开文献切换「原文 / 双栏 / 译文」，进行全文翻译、质量诊断、划词提问或手写批注。

> 更多操作细节、快捷键与功能说明请参阅 **[《PaperBridge 完整使用指南》](docs/USER_GUIDE.md)**。

<details>
<summary><b>v2.6.3 发布产物清单与 SHA-256 校验方法</b></summary>

Windows、macOS 与 Android 自动化发布工作流在打包完成后均会生成对应的 `.sha256` 校验文件，供下载后验证安装包完整性（详见 [v2.6.3 Release 页面](https://github.com/royhang/PaperBridge/releases/tag/v2.6.3)）：

| 平台 | 发布文件 | 校验清单 |
| --- | --- | --- |
| Windows 安装版 | `PaperBridge-Setup-2.6.3-x64.exe` | `PaperBridge-2.6.3-windows.sha256` |
| Windows 便携版 | `PaperBridge-2.6.3-win-x64.zip` | `PaperBridge-2.6.3-windows.sha256` |
| macOS Apple Silicon | `PaperBridge-2.6.3-mac-arm64.dmg` | `PaperBridge-2.6.3-macos.sha256` |
| macOS Intel | `PaperBridge-2.6.3-mac-x64.dmg` | `PaperBridge-2.6.3-macos.sha256` |
| Android APK | `PaperBridge-2.6.3-android.apk` | `PaperBridge-2.6.3-android.apk.sha256` |
| 浏览器插件 | `PaperBridge-Connector-2.6.3.zip`（或仓库 `extension/` 目录） | — |

```powershell
# Windows (PowerShell)
Get-FileHash .\PaperBridge-Setup-2.6.3-x64.exe -Algorithm SHA256
```

```bash
# macOS
shasum -a 256 PaperBridge-2.6.3-mac-arm64.dmg

# Linux
sha256sum PaperBridge-2.6.3-android.apk
```

> 请将命令输出与对应 `.sha256` 清单中同名文件的哈希值逐字符比对。校验和仅用于验证文件传输完整性，不能替代代码签名或官方发布来源认证。

</details>

> [!IMPORTANT]
> **macOS 首次打开提示：** 当前 macOS DMG 未做付费 Apple 公证签名（`mac.identity: null`）。若下载后系统 Gatekeeper 提示 **「已损坏，无法打开」** 或「无法验证开发者」，请先核验 SHA-256 校验值，将 `PaperBridge.app` 拖入「应用程序」后在终端执行一次：
> ```bash
> xattr -cr /Applications/PaperBridge.app
> ```
> 即可正常打开。

<details>
<summary><b>各平台安装与局域网同步说明（Android / iPadOS / 浏览器插件 / 局域网共享）</b></summary>

- **Android 客户端**：支持 Android 8.0+，内置本地跨域代理、系统栏跟随主题变色，并支持系统「用 PaperBridge 打开」PDF，导出的文件默认保存至 `下载/PaperBridge`。*注：若某次构建未使用持久化签名 keystore（见 `.github/workflows/android.yml` 的临时签名回退分支），跨版本直接覆盖安装失败时可先导出备份、卸载旧版后再安装。*
- **iPadOS / iOS**：用 Safari 打开自托管 HTTPS 地址（或桌面端局域网共享地址），点击 **「分享 → 添加到主屏幕」** 即可全屏运行并支持 Apple Pencil 防误触手写（已专项修复 iPadOS 17.5.1 主屏幕独立窗口的 `IndexedDB` 游标兼容性）。
- **Chrome / Edge 浏览器抓取插件**：解压 `PaperBridge-Connector-2.6.3.zip`（或直接使用仓库 `extension/` 目录）到固定路径，在 `chrome://extensions`（或 `edge://extensions`）开启 **「开发者模式」→「加载已解压的扩展程序」**。支持桌面本地直连（`127.0.0.1:23129`）与云同步服务器直连两种模式。
- **免独立服务器的桌面局域网共享**：打开桌面端「设置 → 云同步 → 局域网共享」（监听 `0.0.0.0:8787`），同一 Wi-Fi 下用平板浏览器访问面板展示的局域网地址并登录同一账号，即可通过局域网同步文献与批注并复用桌面代理。*安全提示：局域网共享使用明文 HTTP 且开放注册，请仅在可信私人网络按需开启、用毕关闭；同时在非 HTTPS 局域网 HTTP 环境下无法使用 Web Crypto `AES-GCM` 设置加密同步，API Key 需在该平板设备上单独配置。*

</details>

---

## 模型与翻译服务

PaperBridge 支持**翻译**与**问答**分别指定不同服务（例如用高性价比模型或机器翻译负责全文翻译，再用旗舰大模型负责论文深度问答），并在设置页提供 `.env`、`curl`、URL + Key、配置 JSON **一键粘贴解析**：

| 服务类型 | 支持示例 | 主要用途 | 跨域代理需求 |
| --- | --- | --- | --- |
| **OpenAI 兼容接口** | OpenAI、DeepSeek、Kimi、通义千问、智谱 GLM、硅基流动、OpenRouter | 全文翻译、解释、论文问答 | 视服务商 CORS 策略而定 |
| **Anthropic** | Claude（较长系统提示词自动添加 Prompt Cache 标记，实际命中取决于服务商） | 翻译与 AI 精读 | 浏览器直连或代理 |
| **Google** | Gemini、Google Cloud Translation | 大模型问答与机器翻译 | 浏览器直连或代理 |
| **专用机器翻译** | DeepL、百度翻译（AppID）、有道智云（AppID） | 全文与划词翻译 | 需通过代理转发 |
| **本地与自定义接口** | Ollama、vLLM、LM Studio、高校内网与中转站 | 离线本地推理或内网接口 | 本地 Ollama 启用 CORS 可直连；其余按需走代理 |

> [!NOTE]
> PaperBridge 本身基于 MIT + NO CLAUDE (MITNC-1.0) 协议发布，不内置也不转售第三方模型额度；接口可用性、计费规则与数据处理政策由你自行接入的服务提供方决定。桌面端、Android APK 与 Docker 自托管版本均内置跨域代理，详见 [《代理配置说明》](proxy/README.md) 与 [《完整使用指南》](docs/USER_GUIDE.md)。

---

## Docker 自托管

**一个容器，一个端口（`8080`），零外部数据库依赖，整合 Web 前端 + 多端增量同步 + 跨域代理。**

> [!IMPORTANT]
> **公网部署前必读：** 默认 [docker-compose.yml](docker-compose.yml) 面向快速试用，并非安全的公网生产配置：`8080:8080` 默认映射在宿主机网络接口上，且开放注册（`ALLOW_REGISTER=1`）、允许代理任意公网主机（`ALLOWED_HOSTS=*`）且未设置 `PROXY_TOKEN`。仅本机试用建议先将端口映射改为 `127.0.0.1:8080:8080`；暴露到公网前，请务必前置 Caddy / Nginx / Cloudflare Tunnel 启用 **HTTPS**、限制直连后端端口、关闭开放注册（`ALLOW_REGISTER=0` 或设 `INVITE_CODE`）、配置随机 `PROXY_TOKEN` 并收紧 `ALLOWED_HOSTS`。

服务端基于 Node.js 原生内置模块运行，文献状态、用户数据与 SHA-256 去重 PDF 均持久化在宿主机 `./data`（容器内 `/data`）目录：

```bash
git clone https://github.com/royhang/PaperBridge.git
cd PaperBridge
docker compose up -d --build
```

| 路径 / 端口 | 用途 | 对应服务 |
| --- | --- | --- |
| `http://localhost:8080/` | Web SPA 前端工作台 | `docker/server.mjs` |
| `/api/*` 与 `/api/health` | 多端增量同步、浏览器插件云端入库、健康检查 | `sync/server.mjs` |
| `/proxy` 与 `/health` | 内置 CORS 跨域代理（支持 SSE 流式与目标主机校验）、代理健康检查 | `proxy/server.mjs` |
| `./data` → `/data` | 持久化目录（`users.json`、`users/`、`blobs/`） | Docker Bind Mount |

<details>
<summary><b>常用环境变量（docker-compose.yml 默认声明）</b></summary>

完整默认模板见 [docker-compose.yml](docker-compose.yml)：

| 环境变量 | Compose 默认值 | 说明 |
| --- | --- | --- |
| `ALLOW_REGISTER` | `1` | 是否开放新用户注册；个人建完账号后建议设为 `0` |
| `INVITE_CODE` | 空 | 可选，设置后注册时必须填写一致的邀请码 |
| `ALLOWED_HOSTS` | `*` | 内置跨域代理允许转发的目标主机范围（`*` 或逗号分隔允许域名，域名规则同时匹配其子域名） |
| `PROXY_TOKEN` | 空 | 可选，代理共享访问令牌；配置后同步服务会在注册/登录成功后自动返回给客户端 |
| `ALLOWED_ORIGINS` | 空 | 可选，允许指定来源免代理令牌访问（如 `https://paper.yourdomain.com`），不应作为独立身份认证 |
| `MAX_PDF_MB` | `150` | 单个 PDF 文件上传大小上限（MB） |

</details>

<details>
<summary><b>进阶环境变量（源码支持，按需在 Compose 或独立运行中添加）</b></summary>

*注：以下环境变量在 `docker/server.mjs`、`sync/server.mjs`、`proxy/server.mjs` 中已支持，但默认未全部写入 `docker-compose.yml`，需要时可在 `environment:` 中按需补充：*

| 环境变量 | 默认值 / 行为 | 说明 |
| --- | --- | --- |
| `HOST` | Docker 内 `0.0.0.0`（独立运行 `127.0.0.1`） | 监听网络地址 |
| `PORT` | Docker `8080` / 代理 `8787` / 同步 `8788` | 服务监听端口 |
| `WEB_DIR` | Docker 内 `/app/dist` | 静态前端资源目录 |
| `SYNC_DATA_DIR` | Docker 内 `/data`（独立运行 `./sync-data`） | 同步数据持久化路径 |
| `MAX_SYNC_MB` | `64` | 单次同步合并 JSON 请求体上限（MB） |
| `BLOB_GC_GRACE_MS` | `600000`（10 分钟） | 孤儿 PDF Blob 回收宽限期（按文件修改时间计算，毫秒） |
| `BLOB_GC_DELAY_MS` | `2000` | 触发清理后的延迟执行时间（毫秒） |
| `ALLOW_ANY_GET` | 关闭 | 仅对 `ALLOWED_HOSTS` 白名单之外的公网 `GET` / `HEAD` 请求启用开放下载（`ALLOWED_HOSTS=*` 时不会进入该分支） |
| `MAX_DOWNLOAD_MB` | `100` | 开放下载分支的响应体体积上限（MB），并非所有代理请求的统一上限 |
| `ALLOW_PRIVATE` | 关闭 | 设为 `1` 跳过内网 IP 拦截检查，仅限明确受控的本地开发 |

</details>

<details>
<summary><b>日常维护命令、独立运行与 Cloudflare Workers 部署</b></summary>

```bash
# 查看容器状态与实时日志
docker compose ps
docker compose logs -f paperbridge

# 升级前建议先备份 ./data 目录，再拉取代码并重新构建
git pull --ff-only
docker compose up -d --build

# 停止并移除容器（./data 目录保留）
docker compose down
```

如需将同步与代理拆分运行，或仅部署无服务器代理：

- **独立运行代理 / 同步**：`pnpm proxy`（默认 `127.0.0.1:8787`）与 `pnpm sync`（默认 `127.0.0.1:8788`），反向代理配置示例见 [sync/README.md](sync/README.md)。
- **Cloudflare Workers 代理**：可直接将 [`proxy/worker.js`](proxy/worker.js) 作为 ES module 入口部署到 Cloudflare Workers，配置步骤见 [proxy/README.md](proxy/README.md)。

</details>

---

## 系统架构

PaperBridge 采用 **Local-First（本地优先）+ 可选零依赖自托管服务端** 架构：PDF 解析、版面分析、译文排版、质量诊断与带批注导出均直接在客户端完成，不依赖云端算力或外部数据库。

```mermaid
flowchart TB
    subgraph CLIENT["Local-First · 多端客户端"]
        direction TB

        WEB["Web / PWA<br/>浏览器 · iPadOS · iOS"]
        DESK["Electron 桌面端<br/>Windows · macOS · Linux"]
        APK["Android APK<br/>手机 · 平板"]

        APP["统一科研工作台<br/>React · TypeScript · Zustand"]

        WEB --> APP
        DESK --> APP
        APK --> APP

        DB[("本地文献库<br/>Dexie · IndexedDB")]
        PDF["自研 PDF 排版引擎<br/>解析 · 重排 · 质量诊断"]
        AI["翻译与 AI 服务层<br/>术语 · 缓存 · BM25 检索"]
        EXPORT["PDF 导出引擎<br/>双语版式 · 矢量批注 · /Text 评论"]
        SYNC["增量同步客户端<br/>变更代次 · 附件队列"]
        CRYPTO["设置加密模块<br/>PBKDF2 · AES-256-GCM"]

        APP <--> DB
        APP <--> PDF
        PDF <--> AI
        PDF --> EXPORT
        APP <--> AI
        DB <--> SYNC
        APP --> CRYPTO
        CRYPTO --> SYNC
    end

    EXT["Chrome / Edge Connector<br/>学术网页一键入库"]

    subgraph SERVER["可选自托管 · Docker All-in-One · 8080"]
        direction TB

        HTTP["Node.js HTTP Server<br/>零第三方运行时包依赖"]
        SPA["Web SPA<br/>静态资源"]
        API["Sync API<br/>账号 · 增量合并 · 冲突副本"]
        PROXY["CORS Proxy<br/>目标校验 · 流式转发"]
        DATA[("持久化存储 /data<br/>用户状态 · PDF Blobs")]

        HTTP --> SPA
        HTTP --> API
        HTTP --> PROXY
        API <--> DATA
    end

    MODEL["外部或本地模型服务<br/>LLM · 机器翻译 · Ollama"]

    EXT -->|本机连接器| DESK
    EXT -->|云端入库| API
    WEB -.->|自托管静态页面| SPA
    SYNC <-->|文献增量 · PDF · 设置密文| API
    AI -.->|直接请求| MODEL
    AI -.->|按需代理| PROXY
    PROXY --> MODEL
```

- **① 计算留在客户端**：PDF 解析、版面重排、质量诊断、BM25 检索与批注绘制均在客户端完成；已缓存的文献与资源可离线使用，翻译推理、AI 问答、在线题录补全及云端附件拉取则按需访问对应服务。
- **② 后端按需启用**：单机阅读完全无需后端；跨设备协作时才按需开启桌面局域网共享或 All-in-One Docker 服务。
- **③ 数据按类型分级处理**：题录、笔记与批注按增量 Delta 合并；PDF 按 SHA-256 内容寻址后台去重传输；含 API Key 的同步设置先经客户端加密再上传。

---

## 安全、隐私与同步可靠性

> [!IMPORTANT]
> **清晰的数据边界说明：** 客户端使用 **PBKDF2 + AES-256-GCM** 加密的是**同步设置（包含模型配置、API Key 与提示词模板）**；文献 PDF 原文件、题录、分类、笔记、手写笔迹、术语、AI 对话与译文缓存**不属于该设置加密范围**。此外，**同步加密与代理转发是两条不同的安全边界**：启用跨域中转代理调用模型时，代理可能接触请求中的 API 凭据、目标 URL、提示词与论文文本——请仅在可信服务器上部署同步与代理、启用 HTTPS，并避免在反向代理访问日志中记录完整请求 URL（含查询参数）。

| 用户关心的问题 | PaperBridge 的工程实现 |
| --- | --- |
| **不注册账号可以用吗？** | 可以。本地优先设计，所有核心文献管理与阅读功能均不依赖账号或服务器。 |
| **同步服务器会持久化明文 API Key 吗？** | 启用设置同步且处于支持 Web Crypto 的安全上下文时，客户端在本地使用 PBKDF2 派生密钥并用 AES-256-GCM 加密后上传，服务端仅存设置密文。 |
| **同步账号密码如何保存？** | 服务端为每个账号生成 16 字节随机盐，使用 `scryptSync` 哈希存储并以 `timingSafeEqual` 校验。 |
| **同步过程中又编辑了笔记会丢吗？** | 客户端以递增 `dirtySeq` 标记本地变更，请求成功后仅确认发出快照时的变更，请求期间新产生的修改继续留在待同步队列。 |
| **两台设备同时编辑一条评论怎么办？** | 具备有效 `baseRevision` 且双方均修改为不同非空评论时，服务端保留另一份为 `[同步冲突副本]`，避免静默互相覆盖。 |
| **PDF 体积大或断网上传失败能发现吗？** | 独立 `pendingUploads` 队列将“题录同步”与“附件上传”状态分离，支持退避重试、错误展示与设置页一键重试。 |
| **还有未上传数据就退出账号怎么办？** | 主动退出前会校验未同步修改与待上传队列，支持再同步一次后退出、先备份到本机，或确认放弃；登录其他已有账号时请注意合并选项，未勾选合并会清空本地工作区。 |
| **Node 代理如何降低 SSRF 与 DNS 重绑定风险？** | Node 代理默认校验目标 URL 并在建连时检查 DNS 返回的全部候选 IP，拦截回环、私网、链路本地、`198.18.0.0/15` 等受限地址（IPv4-mapped IPv6 按其映射的 IPv4 规则检查），使用校验后的 IP 直连上游。 |
| **大量删文献后服务器磁盘会无限膨胀吗？** | 服务端周期性扫描全用户引用状态，按文件修改时间保留默认 10 分钟宽限期并确认所有用户状态均合法读取后，自动清理无引用的孤儿 PDF Blob。 |

<details>
<summary><b>设置加密参数、账号认证与数据隐私边界表</b></summary>

| 安全机制 | 实现细节 | 源码位置 |
| --- | --- | --- |
| 设置密钥派生 | `PBKDF2-HMAC-SHA-256`，`100,000` 次迭代，以 `paperbridge-sync-v1:` 加去除首尾空格并转小写的用户名作为确定性盐值，派生 `256-bit` 密钥 | [`src/services/sync.ts`](src/services/sync.ts) |
| 设置载荷加密 | `AES-256-GCM`，每次加密生成随机 `12` 字节 IV | [`src/services/sync.ts`](src/services/sync.ts) |
| 账号密码认证 | Node 原生 `scryptSync` + 16 字节随机盐 + `timingSafeEqual` 恒定时间比对 | [`sync/server.mjs`](sync/server.mjs) |

| 数据类型 | 默认本地保存 | 开启同步后上传 | 客户端设置加密覆盖 | 发送至所选模型 / 翻译商 |
| --- | :---: | :---: | :---: | --- |
| 模型配置、API Key 与提示词模板 | 是 | 可关闭（默认开启，需具备加密条件） | **是** | 调用所需的凭据、模型参数与实际提示词 |
| 文献题录、分类树与标签 | 是 | 是 | 否 | 文献标题可能作为请求上下文发送；分类与标签默认不发送 |
| PDF 原文件 | 是 | 是（SHA-256 去重） | 否 | 不直接发送原文件；按设置发送提取的全文或检索片段 |
| 高亮、笔记与手写笔迹 | 是 | 是 | 否 | 默认不发送 |
| 术语表 | 是 | 是 | 否 | 大模型翻译在预算内（≤120 条且 ≤4,000 字符）按固定顺序注入整篇术语表以稳定前缀缓存，超限时仅注入当前段落匹配的术语 |
| AI 对话与译文缓存 | 是 | 是 | 否 | 相应问题、对话历史、待翻译文本及上下文在请求时发送 |

*补充说明：由于设置加密密钥由用户账号密码在客户端本地派生，且登录认证阶段需要将密码提交给同步服务器校验，上述机制应准确理解为**客户端设置密文存储**（服务端不持久化明文 API Key），并非密码学意义上的“零知识不可知服务端”证明。此外，在普通 HTTP（非 HTTPS / 非 `localhost`）局域网环境中，客户端纯 JS 回退仅覆盖 SHA-256 计算；若浏览器不支持或禁止 Web Crypto `AES-GCM`，加密设置同步会被自动跳过，API Key 需在对应设备上单独配置，HTTP 传输本身也不提供加密。*

</details>

<details>
<summary><b>增量同步、变更代次确认与并发评论冲突副本</b></summary>

在多端同步中，如果同步请求仍在网络传输时用户又继续修改笔记，简单的布尔 `dirty = false` 清空逻辑会把新改动误擦除。PaperBridge 客户端以递增的 `dirtySeq` 标记本地变更，并记录设置对应的 `dirtySettingsSeq`（设置同步确认后重置为 `0`）：

```mermaid
sequenceDiagram
    participant U as 用户
    participant C as 本地客户端
    participant S as 同步服务器

    U->>C: 编辑笔记，dirtySeq = 41
    Note over C: 本地记录第 41 代变更快照
    C->>S: 发送变更记录与 baseRevision
    U->>C: 请求返回前继续编辑，dirtySeq = 42
    S-->>C: 返回合并结果与 revision
    Note over C: clearDirty() 仅确认快照时的已发送变更
    Note over C: 第 42 代继续留在待同步队列
    C->>S: 下一轮发送最新修改
    S-->>C: 同步成功
```

- **并发评论冲突副本**：当客户端提交带有有效 `baseRevision` 的增量同步、服务端对应笔记在基准版本之后已被另一端修改，且双方均保留了**互不相同的非空文字评论**时，[`sync/server.mjs`](sync/server.mjs) 会自动保留另一份内容为 `[同步冲突副本] ...`（该机制针对笔记文字评论的特定并发场景提供保护，而非全实体 CRDT 版本树）。
- **相关实现**：[`src/store/sync.ts`](src/store/sync.ts)、[`src/services/sync.ts`](src/services/sync.ts)、[`sync/server.mjs`](sync/server.mjs)。

</details>

<details>
<summary><b>PDF 附件上传队列、代理安全防护与孤儿 Blob 垃圾回收</b></summary>

- **PDF 附件队列、退出防护与账号切换（[`src/store/sync.ts`](src/store/sync.ts)、[`src/services/sync.ts`](src/services/sync.ts)）**：
  导入大型 PDF 后，题录元数据与二进制 PDF 上传分离跟踪；`pendingUploads` 持久记录待传与失败状态（进程恢复后可继续或手动重试）。主动退出账号前会检查未同步改动与队列，提供重试、导出备份或确认放弃选项（*这是针对主动退出账号的保护，并非系统断电或崩溃级事务保障*）；登录另一个已有账号时，如未勾选「将本机现有的……本地文献合并到此账号」，本地工作区将被清空，重要数据建议提前备份。
- **Node.js CORS 代理网络安全（[`proxy/server.mjs`](proxy/server.mjs)）**：
  Node 代理会校验目标 URL 字面量，并在建立新连接时检查 DNS 返回的全部候选 IP 地址，默认拦截回环、私网、链路本地、运营商共享（CGNAT）、组播、`198.18.0.0/15` 等受限地址（IPv4-mapped IPv6 按其映射的 IPv4 地址执行同等规则），随后使用校验通过的 IP 直接建立连接以降低 DNS 重绑定风险；开启 `ALLOW_ANY_GET=1` 开放下载时逐跳检查最多 5 次重定向，并剥离 `Authorization`、`x-api-key` 与 `Cookie` 请求头（Cloudflare Workers 入口 [`proxy/worker.js`](proxy/worker.js) 的 DNS 与跳转连接则由 Workers 平台与 Fetch 运行时管理）。
- **内容寻址与孤儿回收（[`sync/server.mjs`](sync/server.mjs)）**：
  PDF 以 SHA-256 存盘（上传核验 PDF 文件头与真实哈希，下载校验用户对对应文献的归属权）；周期性垃圾回收按文件修改时间默认保留 `10` 分钟宽限期，且只要任意用户状态文件解析异常立即中止本次清理，防止误删。

</details>

---

## 技术栈与本地开发

| 层级 | 技术选型 | 职责 |
| --- | --- | --- |
| **前端界面** | React 19 · TypeScript · Vite | 跨桌面、网页、平板统一工作台 UI |
| **状态与本地存储** | Zustand · Dexie · IndexedDB | 本地文献库持久化、状态与同步队列 |
| **PDF 阅读引擎** | PDF.js（`pdfjs-dist`） | 文档渲染、文本提取、书签目录、搜索高亮 |
| **PDF 排版与导出** | `pdf-lib` · 自研 TypeScript 引擎 | 内容流解析、双栏重排、质量诊断、矢量批注导出 |
| **字体与公式渲染** | `harfbuzzjs` · `@pdf-lib/fontkit` · Noto Serif SC · KaTeX | CJK 字体子集嵌入、AI 问答与译文数学公式渲染 |
| **AI 与压缩处理** | 自研 Provider 层 · Okapi BM25 · `fflate` | 多模型适配、长文档本地检索、整库/批量 ZIP 打包 |
| **自托管服务端** | Node.js 原生模块 | 零外部包依赖 HTTP、增量同步、CORS 代理、Scrypt 认证 |
| **桌面端 & 移动端** | Electron · electron-builder · Android WebView · Gradle | Windows / macOS / Linux 打包与 Android APK |
| **工程化与质量** | `oxlint` · Vitest · Node Test Runner · GitHub Actions | 静态检查、单元测试、服务集成测试与多端发布 |

### 快速启动本地开发

推荐使用与 GitHub Actions CI 一致的环境：**Node.js 22 + pnpm 10**：

```bash
pnpm install --frozen-lockfile
pnpm dev          # 启动本地开发服务器 http://localhost:5173
pnpm build        # TypeScript 检查并构建生产静态包到 dist/
```

*注：`predev` 与 `prebuild` 会自动复制 PDF.js 静态资源并检查构建所需的 Noto Serif SC 中文字体（本机无可用缓存时需联网下载，也可通过 `PB_FONT_DIR` 指定本地字体目录）。*

<details>
<summary><b>仓库结构与核心源码入口</b></summary>

```text
PaperBridge/
├── src/
│   ├── components/       阅读器、文献库、对比诊断、设置等 UI 组件
│   ├── theme/            主题系统：七套风格定义、配色计算与论文纸色（扩展说明见 src/theme/README.md）
│   ├── ui/               公共基础组件：菜单、弹窗、分段按钮、提示与图标
│   ├── styles/           模块化样式表，颜色与尺寸统一由 theme/ 变量驱动
│   ├── db/               Dexie 数据库结构、游标容错与持久化表定义
│   ├── library/          文献导入、标题防撞名、题录解析与管理逻辑
│   ├── pdf/              PDF 加载、页文本提取、段落提取与页边距自动裁切（margins.ts）
│   ├── pdfout/           自研保版式排版、质量诊断与带批注导出引擎
│   │   ├── engine.ts         PDF 内容流解析与字符/图形重组
│   │   ├── layout.ts         双栏/公式/图表版面分析
│   │   ├── typeset.ts        中文重排与行宽适配
│   │   ├── diagnostics.ts    译文异常诊断与修复分类
│   │   ├── annotations.ts    矢量高亮、手写笔迹与 /Text 评论烧录
│   │   └── assemble.ts       输出 PDF 组装与译文链接彩框隐藏
│   ├── providers/        LLM 与传统机器翻译适配层（含多模态视觉）
│   ├── services/         全文翻译、术语、导出、增量同步与加解密逻辑
│   ├── store/            Zustand 状态与同步队列（dirtySeq / pendingUploads）
│   └── lib/              chatContext、chatStream、chatImage、pdfTextSelection、pdfTextOrder、fitWidth、BM25 等
├── desktop/              Electron 桌面客户端、安装包配置与局域网共享服务
├── android/              Android WebView 原生工程与 APK 构建
├── extension/            Chrome / Edge Manifest V3 抓取插件
├── proxy/                Node.js（proxy/server.mjs）与 Cloudflare Workers（proxy/worker.js）代理
├── sync/                 零依赖多端增量同步服务（sync/server.mjs）
├── docker/               All-in-One 单端口生产服务端（docker/server.mjs）与集成测试
├── docs/                 完整使用指南（USER_GUIDE.md）与界面截图
└── .github/workflows/    CI、桌面端与 Android 自动化构建发布工作流
```

核心模块源码直达：
- 主题系统与外观运行时：[`src/theme/README.md`](src/theme/README.md) · [`src/theme/runtime.ts`](src/theme/runtime.ts)
- 上下文工程与递归子会话：[`src/lib/chatContext.ts`](src/lib/chatContext.ts) · [`src/lib/chatStream.ts`](src/lib/chatStream.ts) · [`src/lib/chatImage.ts`](src/lib/chatImage.ts)
- PDF 选区重排、平滑高亮与页边距裁切：[`src/lib/pdfTextSelection.ts`](src/lib/pdfTextSelection.ts) · [`src/lib/pdfTextOrder.ts`](src/lib/pdfTextOrder.ts) · [`src/pdf/margins.ts`](src/pdf/margins.ts) · [`src/lib/fitWidth.ts`](src/lib/fitWidth.ts)
- PDF 质量诊断：[`src/pdfout/diagnostics.ts`](src/pdfout/diagnostics.ts)
- 批注矢量烧录导出：[`src/pdfout/annotations.ts`](src/pdfout/annotations.ts)
- 翻译缓存与隔离：[`src/services/translate.ts`](src/services/translate.ts)
- 同步客户端与队列：[`src/store/sync.ts`](src/store/sync.ts) · [`src/services/sync.ts`](src/services/sync.ts)
- 增量同步服务端：[`sync/server.mjs`](sync/server.mjs) · All-in-One 入口：[`docker/server.mjs`](docker/server.mjs)

</details>

<details>
<summary><b>静态检查、单元测试与服务集成测试</b></summary>

```bash
pnpm lint          # oxlint 代码静态检查
pnpm test          # Vitest 前端、版面与诊断单元测试
pnpm test:proxy    # CORS 代理安全与流式转发测试
pnpm test:sync     # 多端增量同步、并发冲突与孤儿垃圾回收测试
pnpm test:docker   # All-in-One 服务集成测试（无需启动 Docker）
pnpm test:lan      # 桌面端局域网共享服务测试
pnpm build         # TypeScript 类型检查与生产产物构建
```

</details>

<details>
<summary><b>Electron 桌面端开发、多平台打包与 CI/CD 工作流</b></summary>

```bash
# 安装桌面端独立依赖
pnpm -C desktop install --frozen-lockfile

# 本地启动 Electron 桌面端
pnpm desktop

# 构建桌面发布包 → desktop/release/
pnpm desktop:win                 # Windows x64 便携版 (.zip)
pnpm build && pnpm -C desktop dist:win-setup  # Windows x64 安装版 (Setup .exe)
pnpm desktop:mac                 # macOS arm64 & x64 DMG
pnpm desktop:linux               # Linux x64 AppImage
```

| 工作流文件 | 职责 |
| --- | --- |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | 在 PR 与 `main` 推送时运行 `lint`、`test`、`test:proxy`、`test:sync`、`build`，并在 `main` 推送时部署 GitHub Pages |
| [`.github/workflows/desktop.yml`](.github/workflows/desktop.yml) | 版本号与 Tag 校验、桌面端发布测试门禁、Windows/macOS 打包、`.sha256` 生成，并在 Release 发布或开启 `attach_release` 手动触发时上传资产 |
| [`.github/workflows/android.yml`](.github/workflows/android.yml) | 版本校验、门禁测试、Android APK 构建、签名、`.sha256` 生成，并在 Release 发布或开启 `attach_release` 手动触发时上传资产 |

</details>

---

## 常见问题

<details>
<summary><b>必须注册账号或部署服务器才能使用吗？</b></summary>

不需要。PaperBridge 采用本地优先架构，文献管理、PDF 阅读与批注无需注册账号或部署后端即可在本地使用；翻译与 AI 问答需要自行配置可访问的模型或翻译服务，仅在需要跨设备同步数据时才按需启用桌面局域网共享或自托管 Docker 同步服务。

</details>

<details>
<summary><b>PaperBridge 免费吗？需要自己的 API Key 吗？</b></summary>

PaperBridge 软件本身基于 MIT + NO CLAUDE (MITNC-1.0) 协议免费提供源代码、无任何功能订阅墙。调用第三方大模型或机器翻译服务时，需要自行在设置中接入自己的 API Key 或本地 Ollama 服务，相关调用费用遵循你所选服务商的计费标准。

</details>

<details>
<summary><b>macOS 打开提示「PaperBridge.app 已损坏，无法打开」怎么办？</b></summary>

这是未做付费 Apple 公证签名的应用触发了 Gatekeeper 隔离标记，**并非文件真的损坏**。请先比对 `.sha256` 校验和确认文件完整，将 `PaperBridge.app` 拖入「应用程序」后在终端执行一次：

```bash
xattr -cr /Applications/PaperBridge.app
```

即可正常打开。

</details>

<details>
<summary><b>扫描版（纯图片）PDF 可以直接进行保版式全文翻译吗？</b></summary>

当前保版式翻译引擎依赖 PDF 内部可提取的文本流与版面坐标。对于纯图片扫描件，建议先使用 OCR 工具生成包含可搜索文本层的 PDF 后再导入翻译。

</details>

<details>
<summary><b>配置好 API 后遇到网络错误或 CORS 拦截怎么办？</b></summary>

部分高校内网接口、中转站以及 DeepL、百度、有道不允许浏览器直接跨域请求，请在编辑对应 API 时，在「更多选项」里打开「通过代理请求」。桌面客户端、Android APK 与 Docker 自托管版本均已内置代理；纯网页版可自建代理或登录已开启代理的云同步服务，详见 [《代理配置说明》](proxy/README.md)。

</details>

<details>
<summary><b>我的论文、批注和 API Key 会被上传到哪里？</b></summary>

未登录云同步时，文献库默认保存在本机，不会自动上传至同步服务器。开启在线题录补全时可能向 Crossref / arXiv 发送文献标识符；触发翻译或 AI 问答时会将对应文本、上下文或术语发送给所选模型服务商（若启用跨域代理则会经由代理转发）。开启云同步后，题录、PDF 与批注上传至你指定的同步服务器，同步设置中的 API Key 先在客户端加密再上传。

</details>

<details>
<summary><b>如何完整迁移文献库或在更换设备前备份？</b></summary>

在 **「设置 → 数据」** 点击导出整库备份，可将本机文献库中的题录、分类、标签、笔记、手写、术语、对话、译文缓存及**已缓存到本机的 PDF 原文件**打包为 `.zip`（恢复采用安全合并模式；尚未下载到本机的纯云端 PDF 不会自动补齐，迁移前请确认附件已缓存）。由于整库备份不含 API Key，含密钥与提示词模板的明文配置文件 `paperbridge-settings.json` 请在同一页面单独导出并妥善保管。

</details>

> 更多安装故障排查与快捷键速查，请阅读 **[《PaperBridge 完整使用指南》](docs/USER_GUIDE.md)**。

---

## 参与贡献、致谢与协议

欢迎通过 [Issues](https://github.com/royhang/PaperBridge/issues) 和 Pull Requests 提交 Bug 反馈、排版问题样例与功能改进！反馈 PDF 排版或翻译异常时，建议附上最小可公开分享的复现页、系统与客户端版本、以及预期与实际表现；**请勿在公开 Issue 中粘贴任何 API Key、账号凭据或受版权保护的全文。**

### 致谢

- [@JunieXD](https://github.com/JunieXD)：贡献 [PR #3](https://github.com/royhang/PaperBridge/pull/3)，重构了七套可选主题系统、公共组件层 `src/ui/` 与核心模块拆分。
- [PDFMathTranslate](https://github.com/PDFMathTranslate/PDFMathTranslate)（AGPL-3.0）：保版式论文翻译思路参考；PaperBridge 基于 TypeScript 与自研版面/内容流引擎完全独立实现。
- [PDF.js](https://mozilla.github.io/pdf.js/) & [pdf-lib](https://pdf-lib.js.org/)：PDF 渲染与底层 PDF 文档读写基础。
- [HarfBuzz](https://github.com/harfbuzz/harfbuzz) & [Noto Serif SC](https://fonts.google.com/noto/specimen/Noto+Serif+SC)（SIL OFL 1.1）：字形处理与中文字体子集嵌入支持。

### 许可协议

本项目基于 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`）发布——类 MIT 的源代码可用协议，明确排除 Anthropic, PBC 及其关联方与 Claude 相关系统的使用权限。

---

<div align="center">

<img src="desktop/build/icon.png" width="36" alt="PaperBridge" />

<br/>

<b>PaperBridge</b>

让研究者专注于论文，而不是工具之间的切换。

[返回顶部](#paperbridge) · [使用指南](docs/USER_GUIDE.md) · [Releases](https://github.com/royhang/PaperBridge/releases)

</div>

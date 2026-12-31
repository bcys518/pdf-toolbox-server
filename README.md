# pdf-toolbox-server

「PDF轻工具箱」微信小程序云端服务的对应源码（AGPL-3.0）。

本仓库只包含云托管服务端代码（`cloud/`），不包含小程序前端与独立部署的云函数（`adReward`、`secCheckImage`、`secCheckImageV2`）。小程序「开源许可」面板中给出的
服务端源码地址即本仓库；每次服务端部署后同步更新。

## 包含什么

| 路径 | 说明 |
|---|---|
| `cloud/server.js` | 云托管 HTTP 服务：转图 / 压缩 / 文档转PDF / PDF转Word 任务接口与执行 |
| `cloud/jobs.js` | 任务队列、额度退款、过期回收 |
| `cloud/pdf2word.py` | PDF → Word（文字型 pdf2docx；扫描件 RapidOCR 150dpi → 不可见文字层 → pdf2docx） |
| `cloud/pdf2word_remote.py` | PDF转Word 第三方高保真引擎（度慧 / 腾讯云市场 V2）适配层：提交、轮询、下载、错误归一；未配置 `DUIHU_AK/SK` 或远程失败时回退本地 |
| `cloud/pdf2word-quota.js` | PDF转Word 独立额度 / 广告解锁券 |
| `cloud/pdf2word-remote-store.js` | 远程额度 / 缓存 / 事件存储与远程路由判定辅助 |
| `cloud/compressor.js` / `renderer.js` / `converter.js` | 压缩、渲染、文档转换 |
| `cloud/Dockerfile` | office2pdf 镜像（LibreOffice + pdf2docx + RapidOCR + 楷体/仿宋字体） |
| `cloud/Dockerfile.render` | pdf2img 镜像（Ghostscript + qpdf） |
| `cloud/fonts/` | 别名表 + 楷体（霞鹜文楷 GB Lite，OFL 1.1）与仿宋（FandolFang，GPLv3+FE）源字体、许可原文、改名/度量脚本（构建期生成 PDFTools Kai / PDFTools Fang） |

## 构建

```bash
# office2pdf（文档转PDF + PDF转Word）—— 构建上下文是 cloud/
docker build -f cloud/Dockerfile -t office2pdf cloud

# pdf2img（转图 + 云端压缩）—— 构建上下文同样是 cloud/
docker build -f cloud/Dockerfile.render -t pdf2img cloud
```

环境变量见 `cloud/env.example`（占位符，不含任何真实凭据；生产环境在云托管控制台配置）。

## 许可

本仓库整体按 **GNU AGPL-3.0** 授权，见 `LICENSE`。

服务端使用的主要第三方组件：

| 组件 | 许可 |
|---|---|
| PyMuPDF | AGPL-3.0（或 Artifex 商业授权） |
| pdf2docx 0.5.13 | MIT |
| RapidOCR 3.10.1（PP-OCRv6 small） | Apache-2.0 |
| ONNX Runtime | MIT |
| Ghostscript | AGPL-3.0 |
| qpdf | Apache-2.0 |
| LibreOffice | MPL-2.0 |
| poppler-utils | GPL-2.0（独立进程调用） |
| 霞鹜文楷 GB Lite（LXGW WenKai GB Lite）1.530 | SIL OFL 1.1（见 `cloud/fonts/OFL-LXGW-WenKai-GB.txt`；修改版改名 PDFTools Kai） |
| Fandol 仿宋（FandolFang） | GPLv3+ 附 GPL font exception（见 `cloud/fonts/LICENSE-Fandol.txt`；修改版改名 PDFTools Fang 并沿用字体嵌入例外） |

> 许可范围说明：本仓库中服务端代码按 AGPL-3.0 授权；`cloud/fonts/` 下的字体文件仍按各自原许可授权
> （OFL 1.1 / GPLv3+FE），不是 AGPL-3.0。字体源文件与许可原文随仓库一同分发，构建期由
> `cloud/prepare-kai-font.py` / `cloud/prepare-fang-font.py` 生成镜像内使用的改名版本。

## 对应版本

- 来源提交（私有主仓库）：`1d8f628`
- 镜像版本标记：`office2pdf-20261230-v020`（office2pdf）/ `qpdf+preview-20261228-support`（pdf2img）
- 本快照生成时间：2026-12-31T12:35:48.909Z
- 覆盖范围：`cloud/`（云托管服务端）；不含独立部署的云函数与小程序前端

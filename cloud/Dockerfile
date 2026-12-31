# 文件转PDF —— 云托管容器镜像
# ==================================================================
# 构建：在 cloud/ 目录执行
#   docker build -t office2pdf:0.1 .
# 云托管控制台：选「Dockerfile 构建」，构建目录指向 cloud/
#
# 三个不能省的东西：
#   1. LibreOffice（writer/calc/impress 都要有）—— 缺一个就有一类格式转不了
#   2. fonts-noto-cjk —— 不装的话中文全是方框（最经典的翻车点）
#   3. unoserver —— 让 LibreOffice 常驻，省掉每次 3–5 秒的冷启动
#
# 2026-12-23 引擎升级：基础镜像换 node:22-bookworm-slim（Node 22 LTS），LibreOffice 换成
#   TDF 官方 26.8.4 deb 包（Debian 12 源只有 7.4.7，已 EOL；26.8 避开 26.8.0–3 的 PDF 字体
#   重复嵌入/缺字占位框回归）。升级后必须回归：cn-plain.docx 仍 4 页、仿宋/楷体样张页数
#   不膨胀、healthcheck-fonts.sh 全过。详见 README-部署.md §6.5。
# ==================================================================
FROM node:22.24.0-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    HOME=/tmp

# 系统依赖 + 中文字体 + Python 转 Word 依赖（LibreOffice 在下方单独装 TDF 26.8.4）
RUN apt-get update && apt-get install -y --no-install-recommends \
      fonts-noto-cjk \
      fonts-noto-cjk-extra \
      ghostscript \
      python3 \
      python3-pip \
      libglib2.0-0 \
      libgomp1 \
      ca-certificates \
    && pip3 install --no-cache-dir --break-system-packages \
      unoserver==3.7 fonttools==4.69.1 \
      pdf2docx==0.5.13 rapidocr==3.10.1 onnxruntime==1.32.0 \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

# LibreOffice 26.8.4（TDF 官方 deb 包）：Debian 12 源只有 7.4.7（已 EOL）。
# 解压 DEBS/*.deb 全装（含 writer/calc/impress 与 UNO 运行库），缺的系统库由 apt-get -f install 补齐。
# 装完把 soffice 链到 /usr/local/bin（converter.js 用 PATH 里的 `soffice` 调用）。
ARG LO_VERSION=26.8.4
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
      libxinerama1 libxrender1 libxext6 libx11-6 libsm6 libice6 libxrandr2 libxfixes3 libxi6 libxtst6 \
      libcups2 libdbus-1-3 libcairo2 libcairo-gobject2 libpango-1.0-0 libpangocairo-1.0-0 \
      libgdk-pixbuf-2.0-0 libgtk-3-0 libatk1.0-0 libatk-bridge2.0-0 libasound2 libnss3 libnspr4 \
      libxml2 libxslt1.1 libjpeg62-turbo libpng16-16 liblcms2-2 libharfbuzz0b libgraphite2-3 \
      libx11-xcb1 libxcb-icccm4 libxcb-image0 libxcb-keysyms1 libxcb-randr0 libxcb-render-util0 \
      libxcb-shape0 libxcb-util1 libxcb-xinerama0 libxcb-xkb1 libxkbcommon0 libxkbcommon-x11-0 \
      libxcomposite1 libxdamage1 libxcursor1 libxmu6 libxt6 libxpm4 libepoxy0 \
      libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 \
      libboost-filesystem1.74.0 libboost-iostreams1.74.0 libboost-locale1.74.0 \
      libicu72 libfontconfig1 libfreetype6 libcurl4 libldap-2.5-0 libexpat1 libxcb1; \
    curl -fsSL "https://download.documentfoundation.org/libreoffice/stable/${LO_VERSION}/deb/x86_64/LibreOffice_${LO_VERSION}_Linux_x86-64_deb.tar.gz" -o /tmp/lo.tar.gz; \
    mkdir -p /tmp/lo; \
    tar -xzf /tmp/lo.tar.gz -C /tmp/lo --strip-components=1; \
    dpkg -i /tmp/lo/DEBS/*.deb || true; \
    apt-get -f install -y --no-install-recommends; \
    dpkg --configure -a; \
    rm -rf /tmp/lo /tmp/lo.tar.gz /var/lib/apt/lists/* /tmp/* /var/tmp/*; \
    ln -sf "$(ls -d /opt/libreoffice*/program/soffice | head -1)" /usr/local/bin/soffice; \
    soffice --version

WORKDIR /app

COPY package.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .
# 字体别名：把宋体/黑体/方正/雅黑/华文确定性地映射到 Noto，楷体系映射到 PDFTools Kai，仿宋体系映射到 PDFTools Fang
# 2026-12-21 扩充：方正简体/GBK 全系、华文 ST*、思源、苹方；覆盖「方正宋体」等口语族名。
# 改完必须同步 cloud/healthcheck-fonts.sh 的抽检样例（test:pack 有静态守卫）。
COPY fonts/99-cjk-alias.conf /etc/fonts/conf.d/99-cjk-alias.conf
# 楷体（2026-12-21）：霞鹜文楷 GB Lite（OFL 1.1）不是直接装原文件——
#   · 许可要求：改了字体（打开 USE_TYPO_METRICS）须改名，不能沿用保留名「霞鹜/LXGW」；
#   · 行高：原字体 win=1.317em / typo=1.000em，不置位会撑高 31.7%、页数膨胀。
# prepare-kai-font.py 输出已改名的 PDFToolsKai-Regular.ttf（typo=1.000em = 宋体）。
# 源文件与 OFL 文本随仓库放在 cloud/fonts/，由上面的 COPY . . 带进镜像。
RUN mkdir -p /usr/share/fonts/truetype/pdftools-kai \
    && python3 /app/prepare-kai-font.py /app/fonts/LXGWWenKaiGBLite-Regular.ttf /usr/share/fonts/truetype/pdftools-kai/PDFToolsKai-Regular.ttf
# 仿宋（2026-12-21 晚）：Fandol 仿宋（GPLv3+ 附 GPL font exception；CTAN 虽标 obsolete 但保留副本）同样不直接装原文件——
#   · 原字体 typo=(880,-120,gap 200)=1.200em、hhea.gap=200、win=1.250em，不处理行高会比宋体大 20%–25%；
#   · prepare-fang-font.py 改名 PDFTools Fang，把 sTypoLineGap / hhea.lineGap 归零并打开 USE_TYPO_METRICS（typo=1.000em）。
# 许可原文与来源说明见 cloud/fonts/LICENSE-Fandol.txt / Fandol-README.txt（GPL 要求随分发提供）。
RUN mkdir -p /usr/share/fonts/truetype/pdftools-fang \
    && python3 /app/prepare-fang-font.py /app/fonts/FandolFang-Regular.otf /usr/share/fonts/truetype/pdftools-fang/PDFToolsFang-Regular.otf
# 字体度量对齐（2026-11-29）：Noto 的 win 行高 1.448em，宋体是 1.000em。
# 不处理的话每页少装 2-3 行，整份文档页数可能翻倍（实测 4 页 → 5 页）。
# 设 USE_TYPO_METRICS 后 Noto 改用 typo 度量，正好 1.000em = 宋体。
# **只影响行高计算，不改字形边界**（不是改 hhea/数值，不会裁字）。见 04 §3.6。
RUN python3 /app/fix-font-metrics.py /usr/share/fonts && fc-cache -fv
RUN chmod +x entrypoint.sh
# 2026-12-31：非 root 运行（node 镜像自带 uid 1000 的 node 用户）；/app 只读、临时文件写 /tmp（HOME=/tmp）
RUN chown -R node:node /app
USER node

# 云托管通过 PORT 环境变量注入监听端口（默认 8080）
#
# 能力开关与版本指纹（2026-12-19 固化）：
#   · server.js 的 ENABLE_RENDER 默认是「开」——只在控制台配了 ENABLE_RENDER=0
#     才不会抢 pdf2img 的 render/compress 任务；漏配时本镜像会跑没有 gs/qpdf 的
#     渲染任务。写进镜像作为安全默认值，控制台同名环境变量仍会覆盖这里。
#   · BUILD_MARK 会由 /healthz 原样返回，部署后用一眼确认跑的是不是新镜像；
#     **每次改镜像都要改这个值**（与 Dockerfile.render 同一约定）。
ENV PORT=8080 \
    ENABLE_CONVERT=1 \
    ENABLE_RENDER=0 \
    ENABLE_PDF2WORD=0 \
    CONVERT_MODE=soffice \
    BUILD_MARK=office2pdf-20261230-v020
# PDF转Word（2026-12-20）：镜像里设为 0（默认关）。开启方式：控制台加 ENABLE_PDF2WORD=1，
# 并把 worker 任务类型重选为「convert,pdf2word」（见 README-部署.md）。
# 关闭期间 Python 依赖只是装在镜像里，不占运行算力。
EXPOSE 8080

# 用 entrypoint.sh 而不是直接 node：unoconvert 模式需要先拉起 unoserver
CMD ["./entrypoint.sh"]

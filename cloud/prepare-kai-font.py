#!/usr/bin/env python3
"""
把霞鹜文楷 GB Lite 改成 office2pdf 用的「楷体」字体（PDFTools Kai）。

为什么不能直接装原字体
─────────────────────────────────────────────────────────────
1. 许可：霞鹜文楷 GB 是 SIL OFL 1.1，但保留了字体名
   「霞鹜 / 霞鶩 / 落霞孤鹜 / 落霞孤鶩 / LXGW」。我们对字体做了修改
   （打开 USE_TYPO_METRICS），属于 Modified Version，按 OFL 不能再
   沿用保留名——必须把字体名改成不含保留名的名字（这里用 PDFTools Kai）。
   Copyright / License 字段（nameID 0/13/14）原样保留。
2. 度量：原字体 win 行高 1.317em、typo 行高 1.000em（与宋体一致），
   但没打开 USE_TYPO_METRICS。LibreOffice 会取 win 度量，导致行高比
   宋体高 31.7%、页数膨胀。这里把 OS/2 升到 v4 并置 bit 7，让 LibreOffice
   改用 typo 度量（1.000em，和 Noto 在 fix-font-metrics.py 里的处理同一思路）。

用法
    python3 prepare-kai-font.py /app/fonts/LXGWWenKaiGBLite-Regular.ttf \\
        /usr/share/fonts/truetype/pdftools-kai/PDFToolsKai-Regular.ttf
─────────────────────────────────────────────────────────────
"""
import os
import sys

try:
    from fontTools.ttLib import TTFont
except ImportError:
    sys.stderr.write('[prepare-kai-font] 缺 fonttools：pip3 install fonttools\n')
    sys.exit(1)

USE_TYPO_METRICS = 0x80
FAMILY = 'PDFTools Kai'
FULL_NAME = 'PDFTools Kai'
PS_NAME = 'PDFToolsKai-Regular'
RESERVED = ('霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩', 'LXGW')

# 这些 nameID 属于字体名称：改名后不得再出现 OTF 保留名
NAME_IDS = {
    1: FAMILY,
    2: 'Regular',
    3: FULL_NAME + ' Regular 1.0',
    4: FULL_NAME,
    6: PS_NAME,
    16: FAMILY,
    17: 'Regular',
    18: FULL_NAME,
    21: FAMILY,
    22: 'Regular',
}


def main():
    if len(sys.argv) < 3:
        sys.stderr.write('用法：python3 prepare-kai-font.py <input.ttf> <output.ttf>\n')
        sys.exit(1)
    src, dst = sys.argv[1], sys.argv[2]
    if not os.path.isfile(src):
        sys.stderr.write('[prepare-kai-font] 找不到输入字体: %s\n' % src)
        sys.exit(1)

    font = TTFont(src, lazy=False)
    name = font['name']

    # 1) 改名（保留每个 name record 的 platform/encoding/language）
    existing_ids = set()
    for rec in list(name.names):
        nid = rec.nameID
        if nid in NAME_IDS:
            name.setName(NAME_IDS[nid], nid, rec.platformID, rec.platEncID, rec.langID)
            existing_ids.add(nid)
    # 补齐 Windows en-US 的 typographic family/subfamily（部分消费方读 16/17）
    if 16 not in existing_ids:
        name.setName(FAMILY, 16, 3, 1, 0x409)
    if 17 not in existing_ids:
        name.setName('Regular', 17, 3, 1, 0x409)
    # 说明这是修改版（便于排查与合规追溯）
    name.setName('PDFTools Kai: modified OFL font for server-side rendering (renamed, USE_TYPO_METRICS enabled)', 10, 3, 1, 0x409)

    # 2) 名称里不得残留保留名（版权/许可 nameID 0/5/13/14 不在此列）
    bad = []
    for rec in name.names:
        if rec.nameID not in NAME_IDS and rec.nameID not in (10,):
            continue
        try:
            text = rec.toUnicode()
        except Exception:
            continue
        low = text.lower()
        for mark in RESERVED:
            if mark.lower() in low:
                bad.append((rec.nameID, text))
    if bad:
        sys.stderr.write('[prepare-kai-font] 改名后仍残留保留字体名: %r\n' % (bad[:3],))
        sys.exit(1)

    # 3) 行高度量：OS/2 v4 + USE_TYPO_METRICS
    os2 = font['OS/2']
    if getattr(os2, 'version', 0) < 4:
        os2.version = 4
        if not hasattr(os2, 'usLowerOpticalPointSize'):
            os2.usLowerOpticalPointSize = 0
        if not hasattr(os2, 'usUpperOpticalPointSize'):
            os2.usUpperOpticalPointSize = 0xFFFF
    os2.fsSelection |= USE_TYPO_METRICS

    upm = font['head'].unitsPerEm
    typo = (os2.sTypoAscender - os2.sTypoDescender + os2.sTypoLineGap) / float(upm)
    win = (os2.usWinAscent + os2.usWinDescent) / float(upm)

    out_dir = os.path.dirname(dst)
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir)
    font.save(dst)

    print('[prepare-kai-font] %s -> %s | family=%s | glyphs=%d | typo=%.3fem win=%.3fem USE_TYPO=%s' % (
        os.path.basename(src), dst, FAMILY, len(font.getBestCmap() or {}), typo, win, bool(os2.fsSelection & USE_TYPO_METRICS)))


if __name__ == '__main__':
    main()

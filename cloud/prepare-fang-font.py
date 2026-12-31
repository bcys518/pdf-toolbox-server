#!/usr/bin/env python3
"""
把 FandolFang（Fandol 仿宋）改成 office2pdf 用的「仿宋」字体（PDFTools Fang）。

为什么不能直接装原字体
─────────────────────────────────────────────────────────────
1. 许可：Fandol 字体是 GPLv3+ 附 GPL font exception（CTAN 元数据 gpl3+fe）。
   GPL 不要求改名，但我们对字体做了修改（对齐行高度量），改名成 PDFTools Fang
   便于区分修改版，也让 fontconfig 别名目标更直观。原版权/来源/许可声明
   （nameID 0/14、CFF Notice 等）保留；许可原文与例外见 cloud/fonts/LICENSE-Fandol.txt。
   修改版同样以 GPLv3+ 发布，并沿用（extend）字体嵌入例外：用本字体排版的文档
   不会仅因嵌入字体而被 GPL 覆盖。
2. 度量：原字体 typo=(880, -120, gap 200)=1.200em、hhea gap 200、win=1.250em，
   行高会比宋体（1.000em）大 20%–25%，页数可能增加。这里把 OS/2 升到 v4、
   sTypoLineGap 归零、hhea.lineGap 归零并打开 USE_TYPO_METRICS，让 LibreOffice
   等消费方用 typo 度量 1.000em（与 Noto 在 fix-font-metrics.py 里的处理同一思路）。
   只动行高度量，不改字形轮廓。

用法
    python3 prepare-fang-font.py /app/fonts/FandolFang-Regular.otf \\
        /usr/share/fonts/truetype/pdftools-fang/PDFToolsFang-Regular.otf
─────────────────────────────────────────────────────────────
"""
import os
import sys

try:
    from fontTools.ttLib import TTFont
except ImportError:
    sys.stderr.write('[prepare-fang-font] 缺 fonttools：pip3 install fonttools\n')
    sys.exit(1)

USE_TYPO_METRICS = 0x80
FAMILY = 'PDFTools Fang'
FULL_NAME = 'PDFTools Fang'
PS_NAME = 'PDFToolsFang-Regular'
DESCRIPTION = (
    'PDFTools Fang: modified GPLv3+FE font (based on FandolFang) for server-side rendering '
    '(renamed, typoLineGap=0, hhea.lineGap=0, USE_TYPO_METRICS enabled)'
)
LICENSE_DESC = (
    'GNU GPL v3 or later with font embedding exception (extended to this modified version); '
    'see cloud/fonts/LICENSE-Fandol.txt'
)

# 这些 nameID 属于字体名称：改名后统一指向 PDFTools Fang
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
        sys.stderr.write('用法：python3 prepare-fang-font.py <input.otf> <output.otf>\n')
        sys.exit(1)
    src, dst = sys.argv[1], sys.argv[2]
    if not os.path.isfile(src):
        sys.stderr.write('[prepare-fang-font] 找不到输入字体: %s\n' % src)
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
    # 说明这是修改版（便于排查与合规追溯）；许可描述写入 nameID 13，nameID 14 保留原链接
    name.setName(DESCRIPTION, 10, 3, 1, 0x409)
    name.setName(LICENSE_DESC, 13, 3, 1, 0x409)

    # CFF 内部名称也同步（部分工具只读 CFF TopDict）
    cff = font['CFF '].cff
    cff.fontNames[0] = PS_NAME
    top = cff.topDictIndex[0]
    try:
        top.FullName = FULL_NAME + ' Regular'
    except Exception:
        pass
    try:
        top.FamilyName = FAMILY
    except Exception:
        pass

    # 2) 行高度量：OS/2 v4 + typoLineGap=0 + USE_TYPO_METRICS；hhea.lineGap 同步归零
    os2 = font['OS/2']
    if getattr(os2, 'version', 0) < 4:
        os2.version = 4
        if not hasattr(os2, 'usLowerOpticalPointSize'):
            os2.usLowerOpticalPointSize = 0
        if not hasattr(os2, 'usUpperOpticalPointSize'):
            os2.usUpperOpticalPointSize = 0xFFFF
    os2.fsSelection |= USE_TYPO_METRICS
    os2.sTypoLineGap = 0
    if 'hhea' in font:
        font['hhea'].lineGap = 0

    upm = font['head'].unitsPerEm
    typo = (os2.sTypoAscender - os2.sTypoDescender + os2.sTypoLineGap) / float(upm)
    win = (os2.usWinAscent + os2.usWinDescent) / float(upm)
    if abs(typo - 1.0) > 0.005:
        sys.stderr.write('[prepare-fang-font] 行高未对齐到 1.000em：typo=%.3f\n' % typo)
        sys.exit(1)

    out_dir = os.path.dirname(dst)
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir)
    font.save(dst)

    print('[prepare-fang-font] %s -> %s | family=%s | glyphs=%d | typo=%.3fem win=%.3fem USE_TYPO=%s' % (
        os.path.basename(src), dst, FAMILY, len(font.getBestCmap() or {}), typo, win, bool(os2.fsSelection & USE_TYPO_METRICS)))


if __name__ == '__main__':
    main()

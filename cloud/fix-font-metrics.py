#!/usr/bin/env python3
"""
给 Noto CJK 打开 USE_TYPO_METRICS，让行高回到 1em（与宋体一致）。

─────────────────────────────────────────────────────────────
问题（2026-11-29 实测数据）
    Noto CJK 的 OS/2 表里有两套垂直度量：
        usWinAscent/usWinDescent = 1160 / 288  →  1.448 em
        sTypoAscender/Descender  =  880 / -120 →  1.000 em
    LibreOffice 取 win 度量，于是行高 1.448 em；
    而宋体的 win 度量是 220 + 36 / 256 = 1.000 em。
    同一份文档换字体后行高被撑大 44.8% → 页数翻倍
    （实测：宋体 4 页的文档，用 Noto 变 5 页）。

解法
    设置 OS/2.fsSelection 的 bit 7（USE_TYPO_METRICS）。
    LibreOffice 认得这个标志，会改用 typo 度量：
        Noto typo = (880 + 120) / 1000 = 1.000 em
        宋体 win = (220 + 36) / 256    = 1.000 em
    两者**完全相等**——不是近似，是同一个值。

为什么不用改 hhea / 不用改数值
    改 hhea 或改 usWinAscent 会动到字形裁剪边界，可能把带附加符号的字母、
    中文全角标点裁掉。设标志位只影响"用哪套度量算行高"，不碰字形边界。

用法
    python3 fix-font-metrics.py /usr/share/fonts
    （只处理文件名含 noto 的字体，其他一概不碰）
─────────────────────────────────────────────────────────────
"""
import os
import sys

try:
    from fontTools.ttLib import TTFont, TTCollection
except ImportError:
    sys.stderr.write('[fix-font-metrics] 缺 fonttools：pip3 install fonttools\n')
    sys.exit(1)

USE_TYPO_METRICS = 0x80
TARGET_EXTS = ('.ttc', '.ttf', '.otf')


def ensure_os2_v4(os2):
    """
    fsSelection 的 bit 7/8/9 只在 OS/2 version >= 4 才被定义。
    很多中文字体（含 Noto Sans SC 的 Windows 版、宋体）还是 version 3，
    直接置位会得到 "bits 7,8,9 are only defined in OS/2 table version 4 and up" 警告，
    且**消费方可能直接忽略这一位**——那就白改了。

    所以先升 version，再置位。version 4 比 3 多两个字段（光学尺寸下限/上限），
    缺就补默认值（0 / 0xFFFF，表示不区分光学尺寸）。
    返回 True 表示做了升级。
    """
    if getattr(os2, 'version', 0) >= 4:
        return False
    os2.version = 4
    if not hasattr(os2, 'usLowerOpticalPointSize'):
        os2.usLowerOpticalPointSize = 0
    if not hasattr(os2, 'usUpperOpticalPointSize'):
        os2.usUpperOpticalPointSize = 0xFFFF
    return True


def ratio(win_asc, win_desc, typo_asc, typo_desc, typo_gap, upm):
    """返回 (win行高em, typo行高em)，便于改前改后对照"""
    if upm <= 0:
        return 0.0, 0.0
    return (win_asc + win_desc) / upm, (typo_asc - typo_desc + typo_gap) / upm


def describe(font):
    try:
        os2 = font['OS/2']
        upm = font['head'].unitsPerEm
        w, t = ratio(
            os2.usWinAscent, os2.usWinDescent,
            os2.sTypoAscender, os2.sTypoDescender, os2.sTypoLineGap,
            upm,
        )
        flag = bool(os2.fsSelection & USE_TYPO_METRICS)
        return w, t, flag
    except Exception:
        return None


def patch_ttc(path):
    coll = TTCollection(path, lazy=False)
    total = len(coll.fonts)
    changed = 0
    upgraded = 0
    before = []
    for font in coll.fonts:
        d = describe(font)
        if d:
            before.append(d)
        if 'OS/2' not in font:
            continue
        os2 = font['OS/2']
        if os2.fsSelection & USE_TYPO_METRICS:
            continue
        if ensure_os2_v4(os2):
            upgraded += 1
        os2.fsSelection |= USE_TYPO_METRICS
        changed += 1
    if changed:
        coll.save(path)
    return changed, total, before, upgraded


def patch_ttf(path):
    font = TTFont(path, lazy=False)
    d = describe(font)
    if 'OS/2' not in font:
        return 0, 1, [], 0
    os2 = font['OS/2']
    if os2.fsSelection & USE_TYPO_METRICS:
        return 0, 1, [d] if d else [], 0
    upgraded = 1 if ensure_os2_v4(os2) else 0
    os2.fsSelection |= USE_TYPO_METRICS
    font.save(path)
    return 1, 1, [d] if d else [], upgraded


def main():
    root = sys.argv[1] if len(sys.argv) > 1 else '/usr/share/fonts'
    if not os.path.isdir(root):
        sys.stderr.write('[fix-font-metrics] 目录不存在: %s\n' % root)
        sys.exit(1)

    targets = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            low = fn.lower()
            if not low.endswith(TARGET_EXTS):
                continue
            if 'noto' not in low:
                continue
            targets.append(os.path.join(dirpath, fn))

    if not targets:
        sys.stderr.write('[fix-font-metrics] 未找到 Noto 字体，跳过（检查 fonts-noto-cjk 是否装上）\n')
        return

    total_fonts = 0
    total_changed = 0
    total_upgraded = 0
    for path in sorted(targets):
        try:
            if path.lower().endswith('.ttc'):
                changed, n, stats, upgraded = patch_ttc(path)
            else:
                changed, n, stats, upgraded = patch_ttf(path)
        except Exception as e:
            sys.stderr.write('[fix-font-metrics] 跳过 %s：%s\n' % (path, e))
            continue
        total_fonts += n
        total_changed += changed
        total_upgraded += upgraded
        sample = stats[0] if stats else None
        detail = ''
        if sample:
            w, t, flag = sample
            detail = '  win=%.3fem typo=%.3fem 原已标记=%s' % (w, t, flag)
        if upgraded:
            detail += '  OS/2 版本升到 4'
        print('[fix-font-metrics] %-46s 改了 %d/%d%s' % (os.path.basename(path), changed, n, detail))

    print('[fix-font-metrics] 完成：%d 个字体，%d 个打开 USE_TYPO_METRICS，%d 个升级到 OS/2 v4' % (
        total_fonts, total_changed, total_upgraded))
    if total_changed == 0:
        print('[fix-font-metrics] 注意：一个都没改。若字体本来就有这个标志，属正常。')


if __name__ == '__main__':
    main()

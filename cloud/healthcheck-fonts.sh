#!/bin/sh
# 字体与引擎自检（容器启动时由 entrypoint.sh 调用）
# ==================================================================
# 为什么需要它：字体缺失/别名失效时，LibreOffice **不会报错**，它会静默换一个字体
# 继续转，产出一份"看起来正常、但其实排版全变了"的 PDF。这类错误只有用户投诉才会发现。
# 启动时花 0.2 秒断言一次，比事后排查便宜得多。
#
# 分级（刻意区分）：
#   FATAL  没有任何中文字体 → 中文必定变方框，**拒绝启动**
#   FATAL  设了 EXPECTED_LO_VERSION 且版本不符 → 说明镜像没按预期构建（比如回退到 7.4）
#   WARN   别名没解析到预期字体   → 仍能出 PDF（字体可能不对），默认只告警；
#                                  设 FONT_STRICT=1 可升级为拒绝启动
set -e

FAIL=0
WARN=0

# ---- 引擎版本（升级 LibreOffice 后用它兜底，见 README §6.5）----
LO_VER=$(soffice --version 2>/dev/null | head -1 | awk '{print $2}' || true)
echo "[fonts] LibreOffice ${LO_VER:-未知}"
if [ -n "$EXPECTED_LO_VERSION" ]; then
  case "$LO_VER" in
    "$EXPECTED_LO_VERSION"*)
      echo "[fonts] OK   引擎版本匹配 ${EXPECTED_LO_VERSION}"
      ;;
    *)
      echo "[fonts] FATAL 引擎版本不符：期望 ${EXPECTED_LO_VERSION}，实际 ${LO_VER:-未知}" >&2
      FAIL=1
      ;;
  esac
fi

ZH_COUNT=$(fc-list :lang=zh 2>/dev/null | wc -l | tr -d ' ')
if [ "${ZH_COUNT:-0}" -lt 1 ]; then
  echo "[fonts] FATAL 没有任何中文字体（fc-list :lang=zh 为空），中文会变成方框" >&2
  FAIL=1
else
  echo "[fonts] 中文字体 ${ZH_COUNT} 条"
fi

# 检查一个字体名最终解析到哪个族。fc-match 永远返回"最像的一个"，所以只能比对族名。
check_alias() {
  req="$1"
  want="$2"
  # fc-match 命令行把 `-` 当分隔符（FcNameParse）：族名里的 `-` 要转义成 `\-`，
  # 否则 "FZSSK--GBK1-0" 被拆开回落 DejaVu Sans，误报 WARN（2026-12-22 实测，排障 #69）。
  pat=$(printf '%s' "$req" | sed 's/-/\\-/g')
  got=$(fc-match -f '%{family}\n' "$pat" 2>/dev/null | head -1 || true)
  case "$got" in
    *"$want"*)
      echo "[fonts] OK   ${req} -> ${got}"
      ;;
    *)
      echo "[fonts] WARN ${req} -> ${got:-（无输出）}（期望含 ${want}）" >&2
      WARN=$((WARN + 1))
      ;;
  esac
}

check_alias SimSun "Noto Serif CJK SC"
check_alias 宋体 "Noto Serif CJK SC"
check_alias 仿宋 "PDFTools Fang"
check_alias 仿宋_GB2312 "PDFTools Fang"
check_alias SimHei "Noto Sans CJK SC"
check_alias 黑体 "Noto Sans CJK SC"
check_alias "Microsoft YaHei" "Noto Sans CJK SC"

# 方正 / WPS / 华文（2026-12-21 扩充 99-cjk-alias.conf 时补上：原来自检只查上面 6 个，
# 方正别名没生效启动时发现不了）。抽检代表性族名：书宋 / 小标宋 / 仿宋 / 楷体 / 黑体 / 华文。
# 2026-12-21 晚起仿宋体系指向 PDFTools Fang（Fandol 仿宋改名版），楷体系指向 PDFTools Kai。
check_alias 楷体 "PDFTools Kai"
check_alias "方正宋体" "Noto Serif CJK SC"
check_alias "方正书宋简体" "Noto Serif CJK SC"
check_alias "FZSSK--GBK1-0" "Noto Serif CJK SC"
check_alias "方正小标宋简体" "Noto Serif CJK SC"
check_alias "方正仿宋_GBK" "PDFTools Fang"
check_alias "华文仿宋" "PDFTools Fang"
check_alias "方正楷体_GBK" "PDFTools Kai"
check_alias "华文楷体" "PDFTools Kai"
check_alias "华文宋体" "Noto Serif CJK SC"
check_alias "方正黑体_GBK" "Noto Sans CJK SC"

# 族本身是否存在（比 fc-match 更硬：别名指过去，但目标字体没装）
for fam in "Noto Serif CJK SC" "Noto Sans CJK SC" "PDFTools Kai" "PDFTools Fang"; do
  if [ -z "$(fc-list "$fam" 2>/dev/null)" ]; then
    echo "[fonts] FATAL 缺少字体族：${fam}（镜像里的字体没装好/改名脚本没跑）" >&2
    FAIL=1
  fi
done

if [ "$FAIL" -ne 0 ]; then
  echo "[fonts] 自检失败：缺中文字体或引擎版本不符，拒绝启动" >&2
  exit 1
fi

if [ "$WARN" -ne 0 ]; then
  if [ "$FONT_STRICT" = "1" ]; then
    echo "[fonts] 自检失败：${WARN} 个别名未按预期映射（FONT_STRICT=1）" >&2
    exit 1
  fi
  echo "[fonts] 警告：${WARN} 个别名未按预期映射，排版可能与预期不同（FONT_STRICT=1 可拒绝启动）" >&2
fi

echo "[fonts] 自检通过"

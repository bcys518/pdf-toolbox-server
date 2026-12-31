# -*- coding: utf-8 -*-
"""
PDF 转 Word 服务端执行体（一期文字型 + 二期路线① 扫描件 OCR + 第三方高保真远程路由）
====================================================================================
用法：
    python3 pdf2word.py <src.pdf> <dst.docx> [--mode auto|text|ocr]
                        [--ocr local|off] [--ocr-max-pages 20] [--max-pages 100]
                        [--engine local|auto|remote] [--scope all|scan]
                        [--remote-allowed 0|1] [--remote-timeout-ms 180000]
                        [--remote-long-timeout-ms 300000]
                        [--budget-ms 0] [--on-local-fail 0|1]
                        [--report <json file>]

三条路径（不调用任何生成式模型）：
  ① 第三方高保真远程（pdf2word_remote.py；仅 --engine!=local 且 --remote-allowed 1）：
       扫描件/图片型 PDF 必须 forceocr=1（实测默认参数只嵌原图不出文字）；
       文字型用默认参数；混合型（既有文字页又有扫描页）一律 imagepdfocroption=1，
       扫描页为主的混合型再叠加 forceocr=1（第三方可能把带文字层的文件当非扫描版，
       只传 forceocr 时扫描页可能不被 OCR；2026-12-29 修正）；>10MB 由 Node 经环境变量
       PDF2WORD_SOURCE_URL 传临时链接走 URL 模式。远程失败/超时/结果无文字 → 自动回退本地。
  ② 文字型 PDF：直接 pdf2docx（默认参数，M0 基准测试通过的配置）
  ③ 扫描件 / 图片型 PDF（文字层不足或乱码）：
       PyMuPDF 150dpi 渲染 → RapidOCR（PP-OCRv6 small，随包）→ 识别文字框坐标
       → 按阅读顺序写回一页「不可见文字层」PDF（render_mode=3）
       → pdf2docx(ocr=2, parse_stream_table=False)
     为什么必须 ocr=2：pdf2docx 默认 ocr=0 会过滤隐藏文字，输出 0 段落；
     为什么必须 parse_stream_table=False：OCR 行会被误拼成错乱重复的 Word 表格。

名额（全局每日远程上限）由 Node 侧预留后通过 --remote-allowed 1 传入；若最终
remote_attempted=false（如 scope=scan 时文字型走了本地），Node 会释放名额。

退出码：0 成功；2 业务错误（JSON 里有 code/message）；1 未预期异常。
stdout 最后一行输出 `__PDF2WORD_JSON__{...}`；同时把同一份 JSON 写到 --report 文件
（pdf2docx / fitz 可能往 stdout 打日志，Node 侧优先读 report 文件）。
"""
import json
import os
import re
import sys
import time
import warnings

warnings.filterwarnings("ignore")

MARK = "__PDF2WORD_JSON__"
OCR_DPI = 150
# 判定口径（M0 的 classify 校准）：文字页占比与每页平均字符数
TEXT_PAGE_MIN_CHARS = 30
TEXT_RATIO_MIN = 0.5
TEXT_AVG_MIN = 20
GARBLED_RATIO_MAX = 0.35
# 对外只给一句有出路的文案：不暴露本地 OCR 的页数门槛这类内部口径
# （2026-12-28：用户实测记录页出现暴露内部门槛的旧提示，据此改为 OCR_UNAVAILABLE；
#  文案 ≤60 字，避免被客户端 humanizeError 兜底成「处理失败」）
OCR_UNAVAILABLE_MSG = "扫描件暂时无法识别，请稍后再试；也可先用「PDF分割」拆成几份后再转"


def remote_error_releasable(error):
    """远程失败是否「确定没被第三方受理/计费」——只有这类才回滚当日名额。

    保守边界（2026-12-28，2026-12-29 收紧）：
      · config / input：在提交前就失败（缺密钥、读不到文件、链接非法），肯定没扣次；
      · biz 且详情以「提交失败 code=」开头：网关明确回了业务失败码（code != 10000），
        说明没有成功建单；
      · 其余一律不释放（宁可少一个名额）——特别注意：
        - 「提交成功但缺少 token」：网关已回 code=10000（受理成功），只是响应缺 token，可能已计费；
        - 「提交返回非 JSON（HTTP 2xx/3xx）」：网关可能已收单，仅响应体异常；
        - 提交超时/网络错误、HTTP 错误、查询失败、转换 Failed、下载/校验失败同样可能已计费。
    """
    if not error:
        return False
    stage, _, detail = str(error).partition(": ")
    if stage in ("config", "input"):
        return True
    if stage == "biz" and detail.startswith("提交失败 code="):
        return True
    return False


def norm_text(s):
    return re.sub(r"\s+", "", s or "")


def garbled_ratio(text):
    """伪文字层检测：正常中文/英文/数字/常见标点之外的字符占比"""
    s = re.sub(r"\s+", "", text or "")
    if not s:
        return 0.0
    bad = 0
    for ch in s:
        o = ord(ch)
        if 0x4E00 <= o <= 0x9FFF or 0x3000 <= o <= 0x303F or 0xFF00 <= o <= 0xFFEF:
            continue
        if ch.isalnum() or ch in ".,;:!?()[]{}<>+-=/%&@#*_'\"、。，；：！？（）【】《》·…—":
            continue
        bad += 1
    return bad / len(s)


def write_report(path, obj):
    line = MARK + json.dumps(obj, ensure_ascii=False) + "\n"
    sys.stdout.write(line)
    sys.stdout.flush()
    if path:
        try:
            with open(path, "w", encoding="utf-8") as f:
                json.dump(obj, f, ensure_ascii=False)
        except Exception as e:  # 报告写不出来时仍以 stdout 为准
            sys.stderr.write(f"[pdf2word] write report failed: {e}\n")


def fail(path, code, message, started, extra=None):
    obj = {
        "ok": False, "code": code, "message": message,
        "ms": int((time.time() - started) * 1000),
    }
    if extra:
        obj.update(extra)
    write_report(path, obj)
    return 2


def probe_pdf(doc):
    pages = len(doc)
    total_chars = 0
    pages_with_text = 0
    bad_chars = 0
    for i in range(pages):
        try:
            txt = doc[i].get_text("text") or ""
        except Exception:
            txt = ""
        n = len(norm_text(txt))
        total_chars += n
        if n >= TEXT_PAGE_MIN_CHARS:
            pages_with_text += 1
        bad_chars += round(garbled_ratio(txt) * max(n, 1))
    return {
        "pages": pages,
        "text_chars": total_chars,
        "pages_with_text": pages_with_text,
        "garbled_ratio": round(bad_chars / max(total_chars, 1), 4),
    }


def build_ocr_pdf(src_path, ocr_pdf_path, max_pages):
    """每页渲染 150dpi → RapidOCR → 写不可见文字层 PDF（页面尺寸沿用原页）"""
    import numpy as np
    import pymupdf
    from rapidocr import RapidOCR

    engine = RapidOCR()
    # 预热一次，避免首帧耗时计入页面耗时
    engine(np.full((64, 160, 3), 255, dtype=np.uint8))

    src = pymupdf.open(src_path)
    out = pymupdf.open()
    n = min(len(src), max_pages)
    ocr_chars = 0
    conf_sum = 0.0
    conf_chars = 0
    try:
        for i in range(n):
            pg = src[i]
            W, H = pg.rect.width, pg.rect.height
            pix = pg.get_pixmap(dpi=OCR_DPI, colorspace=pymupdf.csRGB)
            rgb = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 3)
            bgr = rgb[:, :, ::-1].copy()
            ih, iw = bgr.shape[0], bgr.shape[1]
            sx, sy = W / iw, H / ih
            res = engine(bgr)
            _txts = getattr(res, "txts", None)
            txts = list(_txts) if _txts is not None else []
            _boxes = getattr(res, "boxes", None)
            boxes = list(_boxes) if _boxes is not None else []
            _scores = getattr(res, "scores", None)
            scores = [float(s) for s in _scores] if _scores is not None else []
            npg = out.new_page(width=W, height=H)
            items = []
            for t, b, s in zip(txts, boxes, scores):
                b = np.asarray(b, dtype=float)
                x0, y0 = float(b[:, 0].min()), float(b[:, 1].min())
                x1, y1 = float(b[:, 0].max()), float(b[:, 1].max())
                items.append((y0, x0, x1, y1, t, s))
            # 阅读顺序：先按行（纵坐标分桶）再按横坐标
            items.sort(key=lambda z: (round(z[0] / 12), z[1]))
            for y0, x0, x1, y1, t, s in items:
                t = (t or "").strip()
                if not t:
                    continue
                px0, py0, px1, py1 = x0 * sx, y0 * sy, x1 * sx, y1 * sy
                bw, bh = px1 - px0, py1 - py0
                # 字号受行高与文本长度约束，避免横向上溢到相邻栏
                fs = min(bh * 0.86, bw / max(len(t), 1) * 1.02)
                fs = max(fs, 3.0)
                base_y = py1 - bh * 0.12
                try:
                    npg.insert_text((px0, base_y), t, fontsize=fs, fontname="china-s", render_mode=3)
                except Exception as e:
                    sys.stderr.write(f"[pdf2word] insert_text warn: {type(e).__name__}: {e}\n")
                    continue
                ln = len(norm_text(t))
                ocr_chars += ln
                conf_sum += ln * max(0.0, min(1.0, s))
                conf_chars += ln
        out.save(ocr_pdf_path, deflate=True, garbage=3)
    finally:
        try:
            out.close()
        except Exception:
            pass
        try:
            src.close()
        except Exception:
            pass
    return {
        "ocr_pages": n,
        "ocr_chars": ocr_chars,
        "ocr_avg_conf": round(conf_sum / conf_chars, 4) if conf_chars else 0.0,
    }


def remaining_budget_ms(budget_deadline):
    """距 Node 给的总预算截止还剩多少毫秒；None 表示不限制（直接命令行运行/测试）"""
    if budget_deadline is None:
        return None
    return int((budget_deadline - time.monotonic()) * 1000)


def local_convert(src_path, dst_path, use_mode, pages):
    """
    本地引擎转换。
    成功返回 (ocr_info | None, None)；业务失败返回 (None, (code, message))；异常向上抛。
    """
    try:
        from pdf2docx import Converter
    except Exception as e:
        sys.stderr.write(f"[pdf2word] import pdf2docx failed: {e}\n")
        return None, ("PDF2WORD_FAILED", "转换服务暂不可用，请稍后再试")
    ocr_pdf = ""
    try:
        if use_mode == "text":
            cv = Converter(src_path)
            try:
                cv.convert(dst_path)
            finally:
                cv.close()
            return None, None
        ocr_pdf = dst_path + ".ocr.pdf"
        ocr_info = build_ocr_pdf(src_path, ocr_pdf, pages)
        # 一个字都没识别到（空白页/纯照片/极模糊）：不能交付空 Word 还扣额度
        if not ocr_info.get("ocr_chars"):
            return None, ("NO_TEXT_LAYER", "没有从扫描件里识别到文字，请确认页面清晰后再试")
        cv = Converter(ocr_pdf)
        try:
            # 关键两参数：ocr=2（不过滤隐藏文字层）；parse_stream_table=False（否则 OCR 行被拼成错乱表格）
            cv.convert(dst_path, ocr=2, parse_stream_table=False)
        finally:
            cv.close()
        return ocr_info, None
    finally:
        if ocr_pdf:
            try:
                os.remove(ocr_pdf)
            except Exception:
                pass


def run_remote_checked(src_path, dst_path, forceocr, remote_timeout_ms, budget_deadline, image_pdf_ocr=False):
    """
    调第三方远程适配层；任何失败都转成 {"ok": False, "ms", "error"}，不向上抛。
    error 形如 "stage: detail"（适配层已保证不含密钥/token）。
    超时取 min(remote_timeout_ms, 剩余预算 - 1s)，给回退/收尾留时间。
    PDF2WORD_SOURCE_URL 非空时走 URL 模式（Node 仅在 >10MB 时注入，不进命令行/日志）。
    """
    try:
        import importlib.util
        mod_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pdf2word_remote.py")
        spec = importlib.util.spec_from_file_location("pdf2word_remote", mod_path)
        remote_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(remote_mod)
    except Exception as e:
        return {"ok": False, "ms": 0, "error": f"config: 远程适配层加载失败 {type(e).__name__}"}
    timeout_s = max(0.5, float(remote_timeout_ms) / 1000.0)
    rem = remaining_budget_ms(budget_deadline)
    if rem is not None:
        timeout_s = min(timeout_s, max(0.5, rem / 1000.0 - 1.0))
    file_url = (os.environ.get("PDF2WORD_SOURCE_URL") or "").strip() or None
    t0 = time.monotonic()
    try:
        remote_mod.remote_pdf_to_word(
            src_path, dst_path, timeout_s=timeout_s, forceocr=bool(forceocr),
            image_pdf_ocr=bool(image_pdf_ocr), file_url=file_url,
        )
        return {"ok": True, "ms": int((time.monotonic() - t0) * 1000), "error": ""}
    except remote_mod.RemoteError as e:
        return {"ok": False, "ms": int((time.monotonic() - t0) * 1000), "error": f"{e.stage}: {e.detail}"}
    except Exception as e:
        return {"ok": False, "ms": int((time.monotonic() - t0) * 1000), "error": f"unexpected: {type(e).__name__}: {str(e)[:120]}"}


def main():
    started = time.time()
    t_start = time.monotonic()
    args = sys.argv[1:]
    report_path = ""
    mode = "auto"
    ocr_mode = "local"
    ocr_max_pages = 20
    max_pages = 100
    engine = "local"
    scope = "all"
    remote_allowed = False
    remote_timeout_ms = 180000
    # >20 页扫描件本地没有兜底，远程超时单独放宽（100 页扫描实测约 160s，180s 会卡边）
    remote_long_timeout_ms = 300000
    budget_ms = 0
    on_local_fail = True
    pos = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--report" and i + 1 < len(args):
            report_path = args[i + 1]; i += 2
        elif a == "--mode" and i + 1 < len(args):
            mode = args[i + 1]; i += 2
        elif a == "--ocr" and i + 1 < len(args):
            ocr_mode = args[i + 1]; i += 2
        elif a == "--ocr-max-pages" and i + 1 < len(args):
            ocr_max_pages = int(args[i + 1]); i += 2
        elif a == "--max-pages" and i + 1 < len(args):
            max_pages = int(args[i + 1]); i += 2
        elif a == "--engine" and i + 1 < len(args):
            engine = args[i + 1].strip().lower(); i += 2
        elif a == "--scope" and i + 1 < len(args):
            scope = args[i + 1].strip().lower(); i += 2
        elif a == "--remote-allowed" and i + 1 < len(args):
            remote_allowed = args[i + 1].strip() == "1"; i += 2
        elif a == "--remote-timeout-ms" and i + 1 < len(args):
            remote_timeout_ms = max(1000, int(float(args[i + 1]))); i += 2
        elif a == "--remote-long-timeout-ms" and i + 1 < len(args):
            remote_long_timeout_ms = max(1000, int(float(args[i + 1]))); i += 2
        elif a == "--budget-ms" and i + 1 < len(args):
            budget_ms = max(0, int(float(args[i + 1]))); i += 2
        elif a == "--on-local-fail" and i + 1 < len(args):
            on_local_fail = args[i + 1].strip() != "0"; i += 2
        else:
            pos.append(a); i += 1
    if len(pos) < 2:
        return fail(report_path, "BAD_REQUEST", "缺少输入或输出路径", started)
    src_path, dst_path = pos[0], pos[1]
    budget_deadline = (t_start + budget_ms / 1000.0) if budget_ms > 0 else None
    if engine not in ("local", "auto", "remote"):
        engine = "local"
    if scope not in ("all", "scan"):
        scope = "all"

    try:
        import pymupdf
    except Exception as e:
        return fail(report_path, "PDF2WORD_FAILED", "服务端缺少 PDF 解析组件", started)

    try:
        doc = pymupdf.open(src_path)
    except Exception as e:
        sys.stderr.write(f"[pdf2word] open failed: {type(e).__name__}: {e}\n")
        return fail(report_path, "INVALID_PDF", "这个文件打不开（可能已损坏）", started)

    try:
        if getattr(doc, "needs_pass", False) or getattr(doc, "is_encrypted", False):
            doc.close()
            return fail(report_path, "ENCRYPTED", "这个 PDF 设置了打开密码，请先取消密码后再转换", started)
        info = probe_pdf(doc)
        pages = info["pages"]
        doc.close()
    except Exception as e:
        try:
            doc.close()
        except Exception:
            pass
        sys.stderr.write(f"[pdf2word] probe failed: {type(e).__name__}: {e}\n")
        return fail(report_path, "INVALID_PDF", "这个文件打不开（可能已损坏）", started)

    if pages < 1:
        return fail(report_path, "INVALID_PDF", "这个文件里没有可转换的内容（可能是空文件或已损坏）", started)
    if pages > max_pages:
        return fail(report_path, "TOO_MANY_PAGES", f"共 {pages} 页，超过上限 {max_pages} 页；可先用「PDF分割」拆成几份后再转", started)

    ratio = info["pages_with_text"] / max(pages, 1)
    avg = info["text_chars"] / max(pages, 1)
    looks_text = ratio >= TEXT_RATIO_MIN and avg >= TEXT_AVG_MIN and info["garbled_ratio"] <= GARBLED_RATIO_MAX
    use_mode = mode if mode in ("text", "ocr") else ("text" if looks_text else "ocr")
    # 混合型：既有文字页又有无文字页（扫描页）。无论文字页还是扫描页为主都传
    # imagepdfocroption=1（让第三方只 OCR 扫描页、文字页保持原样）；
    # 扫描页为主（use_mode=ocr）时再叠加 forceocr=1（2026-12-29：带文字层的混合文件
    # 可能被第三方归为非扫描版，只传 forceocr 时扫描页可能不被 OCR）。
    mixed = info["pages_with_text"] > 0 and info["pages_with_text"] < pages
    # 路由判定要放在「扫描件页数上限」之前：>20 页的扫描件在远程可用时仍允许远程 OCR，
    # 本地 OCR 上限只约束回退路径（否则 30MB / 40 页扫描件会被提前拦掉）。
    want_remote = engine in ("auto", "remote") and remote_allowed
    # 2026-12-28：混合型（文字页为主 + 少量扫描页）也必须远程优先——本地文字版不会 OCR
    # 扫描页，会静默丢页；远程不可用/失败时本地兜底并置 ocr_skipped 提示，不再沉默。
    remote_first = want_remote and (engine == "remote" or scope == "all" or use_mode == "ocr" or mixed)
    local_first_remote_retry = want_remote and not remote_first
    if use_mode == "ocr" and pages > ocr_max_pages and not remote_first:
        return fail(report_path, "OCR_UNAVAILABLE", OCR_UNAVAILABLE_MSG, started)

    state = {
        "engine_used": "local",
        "provider": "",
        "remote_attempted": False,
        "remote_ok": False,
        "remote_error": "",
        "remote_ms": 0,
        "remote_release": False,
        "fallback": False,
        "fallback_reason": "",
    }
    meta = {
        "mode": use_mode,
        "pages": pages,
        "text_chars": info["text_chars"],
        "pages_with_text": info["pages_with_text"],
        "garbled_ratio": info["garbled_ratio"],
        "mixed": mixed,
        "ocr_used": False,
        "ocr_skipped": False,
        "ocr_pages": 0,
        "ocr_chars": 0,
        "ocr_avg_conf": 0.0,
        "engine_requested": engine,
        "route": use_mode,
    }

    def fail_meta(code, message):
        meta.update(state)
        return fail(report_path, code, message, started, meta)

    # 路由（v4 默认 scope=all：文字型与扫描件都远程优先；scope=scan 仅扫描件远程优先；
    #       engine=remote 强制远程优先；名额没拿到 / 未配密钥 / engine=local → 本地）

    # 本地 OCR 被关掉且不会走远程：维持原行为（扫描件直接报错）
    if use_mode == "ocr" and ocr_mode == "off" and not remote_first:
        return fail_meta("NO_TEXT_LAYER", "这看起来是扫描版 PDF，暂不支持转 Word")

    def remote_try(forceocr, image_pdf_ocr=False, reserve_ms=0):
        state["remote_attempted"] = True
        # 为本地回退预留预算：远程超时最多用到「剩余预算 - 本地预估 - 1s」，
        # 避免远程跑满 120s 后本地 OCR 来不及、被 Node SIGKILL（无报告、名额不退）。
        # >20 页扫描件本地无兜底（reserve=0），远程超时单独放宽到 remote_long_timeout_ms。
        base_tmo = remote_timeout_ms
        if use_mode == "ocr" and pages > ocr_max_pages and remote_long_timeout_ms > base_tmo:
            base_tmo = remote_long_timeout_ms
        tmo = base_tmo
        rem0 = remaining_budget_ms(budget_deadline)
        if rem0 is not None:
            tmo = max(1000, min(base_tmo, rem0 - int(reserve_ms) - 1000))
        r = run_remote_checked(
            src_path, dst_path, forceocr, tmo, budget_deadline, image_pdf_ocr=image_pdf_ocr
        )
        state["remote_ms"] += int(r.get("ms") or 0)
        if r["ok"]:
            state["remote_ok"] = True
            state["provider"] = "duhui"
            state["engine_used"] = "remote"
            state["remote_error"] = ""
            state["remote_release"] = False
            return True
        state["remote_error"] = r["error"]
        state["remote_release"] = remote_error_releasable(r["error"])
        try:
            if os.path.exists(dst_path):
                os.remove(dst_path)
        except OSError:
            pass
        return False

    def local_try():
        try:
            ocr_info, err = local_convert(src_path, dst_path, use_mode, pages)
        except Exception as e:
            sys.stderr.write(f"[pdf2word] convert failed: {type(e).__name__}: {e}\n")
            return "PDF2WORD_FAILED", "转换失败，请确认文件能正常打开后重试"
        if err:
            return err
        if ocr_info:
            meta.update(ocr_info)
        state["engine_used"] = "local"
        return None

    def estimate_local_ms():
        # 按实测校准（2026-12-27，单核）：文字型 20 页 4.6s（~0.25s/页）；扫描件 20 页 346.5s
        # （~17.3s/页，首张含预热约 38s），故 OCR 取 18s/页 + 15s 余量、文字型 0.5s/页 + 8s。
        # 本地 OCR 只支持 ocr_max_pages 以内；超过则无法本地回退（返回 None）。
        if use_mode == "ocr":
            if pages > ocr_max_pages:
                return None
            return pages * 18000 + 15000
        return pages * 500 + 8000

    def local_budget_ok():
        need = estimate_local_ms()
        if need is None:
            return False
        rem = remaining_budget_ms(budget_deadline)
        if rem is None:
            return True
        return rem >= need

    if remote_first:
        # 扫描件/图片型必须显式 forceocr=1（实测默认参数只嵌原图不出文字）；
        # 文字型默认参数；混合型无论主型都传 imagepdfocroption=1（扫描页 OCR），
        # 扫描页为主（use_mode=ocr）时同时带 forceocr=1。
        mixed_ocr = mixed
        reserve = estimate_local_ms() or 0
        if not remote_try(use_mode == "ocr", image_pdf_ocr=mixed_ocr, reserve_ms=reserve):
            state["fallback"] = True
            state["fallback_reason"] = (state["remote_error"] or "remote failed")[:200]
            if use_mode == "ocr" and pages > ocr_max_pages:
                return fail_meta("OCR_UNAVAILABLE", OCR_UNAVAILABLE_MSG)
            if not local_budget_ok():
                return fail_meta("TIMEOUT", "转换超时，请稍后重试")
            err = local_try()
            if err:
                return fail_meta(err[0], err[1])
    else:
        err = local_try()
        if err:
            # scope=scan 的文字型：本地失败且开了 ON_LOCAL_FAIL、名额还在 → 用远程补一次
            if not (local_first_remote_retry and on_local_fail and not state["remote_attempted"]):
                return fail_meta(err[0], err[1])
            rem = remaining_budget_ms(budget_deadline)
            if rem is not None and rem < 3000:
                return fail_meta(err[0], err[1])
            try:
                if os.path.exists(dst_path):
                    os.remove(dst_path)
            except OSError:
                pass
            if not remote_try(use_mode == "ocr", image_pdf_ocr=mixed):
                state["fallback"] = True
                state["fallback_reason"] = (state["remote_error"] or "remote failed")[:200]
                return fail_meta(err[0], err[1])

    meta.update(state)
    # 扫描件即使远程转成也保留「已识别、可能有错字，请校对」提示（客户端看 ocrUsed）；
    # 混合型走远程 imagepdfocroption=1 也识别了扫描页，同样提示校对。
    meta["ocr_used"] = use_mode == "ocr" or (mixed and state["engine_used"] == "remote")
    # 混合型走本地文字版时扫描页不会被识别：显式标记，客户端据此提示「部分扫描页未识别」
    meta["ocr_skipped"] = bool(mixed and not meta["ocr_used"])
    if not os.path.exists(dst_path) or os.path.getsize(dst_path) < 100:
        return fail_meta("PDF2WORD_FAILED", "没有生成有效的 Word 文件，请稍后重试")

    meta["ok"] = True
    meta["ms"] = int((time.time() - started) * 1000)
    write_report(report_path, meta)
    return 0


if __name__ == "__main__":
    sys.exit(main())

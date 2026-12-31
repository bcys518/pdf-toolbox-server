# -*- coding: utf-8 -*-
"""
第三方 PDF转Word 远程适配层（腾讯云市场 V2 网关，仅标准库，不引 requests）
=====================================================================
调用链（两条提交路径）：
  POST  <DUIHU_PDF2WORD_URL>  multipart/form-data（file + type=docx + language=2，≤10MB）
  或 GET <DUIHU_PDF2WORD_URL>?url=<源PDF链接>&type=docx&language=2（URL 模式，>10MB / 大文件）
        -> {"code":10000,"result":{"token":"..."}}
  GET   <DUIHU_QUERY_URL>?token=...   （免签名、不扣次）
        -> Pending / Doing / Done / Failed
  GET   fileurl（需跟随 302，域名/协议/内网校验）下载 docx

可选参数（可单独或同时追加）：
  forceocr=1          扫描件强制 OCR（实测默认参数只嵌原图不出文字）
  imagepdfocroption=1  文字型/混合型里的扫描页 OCR（文字页保持原样）
  混合型（既有文字页又有扫描页）两者同时传：第三方可能按「非扫描版」处理带文字层的
  文件，只传 forceocr 时扫描页可能不被 OCR（2026-12-29 修正）。

鉴权（云市场新网关 V2，按度慧官方在线调试器 signTencentMarketV2 实现，并用真实 50 次包验证过）：
  request-id:    <uuid4>
  Authorization: {"id":"<SecretId>","x-date":"<RFC1123 GMT>","signature":"<base64(HMAC-SHA1(SecretKey, 'x-date: ' + date))>"}

环境变量（只放服务端/本地环境，不进仓库、不进日志）：
  DUIHU_AK / DUIHU_SK      云市场分配的 SecretId / SecretKey
  DUIHU_PDF2WORD_URL       覆盖提交地址（仅本地桩/对测用）
  DUIHU_QUERY_URL          覆盖查询地址（仅本地桩/对测用）
  DUIHU_POLL_INTERVAL_MS   轮询间隔（默认 1000，测试可调小）

不做的两件事（按方案约定）：
  - 提交不做隐式重试（一次调用只提交一次，避免重复扣次）；
  - 不打印密钥、token、文件内容；错误详情只保留摘要。
"""
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from email.utils import formatdate

DEFAULT_SUBMIT_URL = "https://ap-shanghai.cloudmarket-apigw.com/service-igmx7z3h/v1/pdf2doc"
DEFAULT_QUERY_URL = "https://api.duhuitech.com/q"
USER_AGENT = "pdf2word-remote/1.0"
MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024
# 结果下载域名白名单（逗号分隔；默认第三方文件域名；测试可覆盖为 127.0.0.1）
DEFAULT_FILE_HOSTS = "duhuitech.com"


class RemoteError(Exception):
    """stage: config / input / net / timeout / http / biz / download / invalid_docx"""

    def __init__(self, stage, detail="", status=None, code=None):
        super().__init__("%s: %s" % (stage, detail))
        self.stage = stage
        self.detail = detail
        self.status = status
        self.code = code


def _brief(raw, limit=300):
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", "replace")
    text = " ".join(str(raw or "").split())
    return text[:limit]


def _credentials():
    ak = (os.environ.get("DUIHU_AK") or "").strip()
    sk = (os.environ.get("DUIHU_SK") or "").strip()
    if not ak or not sk:
        raise RemoteError("config", "未配置 DUIHU_AK / DUIHU_SK")
    return ak, sk


def auth_headers(ak, sk, now=None, request_id=None):
    """云市场新网关 V2 鉴权头（HMAC-SHA1 + JSON Authorization）"""
    date = formatdate(timeval=now, localtime=False, usegmt=True)
    digest = hmac.new(sk.encode("utf-8"), ("x-date: " + date).encode("utf-8"), hashlib.sha1).digest()
    signature = base64.b64encode(digest).decode("ascii")
    auth = json.dumps(
        {"id": ak, "x-date": date, "signature": signature},
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return {"request-id": request_id or str(uuid.uuid4()), "Authorization": auth}


def _encode_multipart(fields, file_field, filename, content, content_type="application/pdf"):
    boundary = "----pdf2word" + uuid.uuid4().hex
    out = []
    for name, value in fields:
        out.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n" % (boundary, name)).encode("utf-8"))
        out.append(str(value).encode("utf-8"))
        out.append(b"\r\n")
    out.append((
        "--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\n"
        "Content-Type: %s\r\n\r\n" % (boundary, file_field, filename, content_type)
    ).encode("utf-8"))
    out.append(content)
    out.append(b"\r\n--%s--\r\n" % boundary.encode("ascii"))
    return b"".join(out), "multipart/form-data; boundary=%s" % boundary


def _remaining(deadline):
    left = deadline - time.monotonic()
    if left <= 0:
        raise RemoteError("timeout", "远程转换超时")
    return left


def _is_timeout(exc):
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return True
    if isinstance(exc, urllib.error.URLError):
        reason = getattr(exc, "reason", None)
        return isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in str(reason).lower()
    return False


def _parse_json(raw):
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        raise RemoteError("biz", "返回不是有效 JSON: " + _brief(raw), code=None)


def _submit(src_path, deadline, timeout_s, forceocr=False, image_pdf_ocr=False):
    ak, sk = _credentials()
    url = (os.environ.get("DUIHU_PDF2WORD_URL") or DEFAULT_SUBMIT_URL).strip()
    try:
        with open(src_path, "rb") as f:
            data = f.read()
    except OSError as e:
        raise RemoteError("input", "读不到输入文件: %s" % e)
    fields = [("type", "docx"), ("language", "2")]
    if forceocr:
        # 实测：纯图片扫描件在 forceocr=0（默认）时只把原图嵌进 docx，不出文字；
        # 扫描件必须显式传 forceocr=1 才会走 OCR。
        # 与 image_pdf_ocr 不互斥：混合型（文字页 + 扫描页）两者都传，扫描页才稳定 OCR。
        fields.append(("forceocr", "1"))
    if image_pdf_ocr:
        # 实测 mixed-3p（2 文字页 + 1 扫描页）：文字页保持原样，扫描页 OCR 成文字。
        fields.append(("imagepdfocroption", "1"))
    body, content_type = _encode_multipart(fields, "file", "input.pdf", data)
    headers = {
        "Content-Type": content_type,
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    headers.update(auth_headers(ak, sk))
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    timeout = max(1.0, min(timeout_s, _remaining(deadline)))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(1 << 20)
            status = getattr(resp, "status", 200)
    except urllib.error.HTTPError as e:
        raw = e.read(65536)
        raise RemoteError("http", "提交返回 HTTP %s: %s" % (e.code, _brief(raw)), status=e.code)
    except Exception as e:
        if _is_timeout(e):
            raise RemoteError("timeout", "提交超时")
        raise RemoteError("net", "提交网络错误: %s" % _brief(str(e), 160))
    try:
        obj = _parse_json(raw)
    except RemoteError:
        raise RemoteError("biz", "提交返回非 JSON（HTTP %s）: %s" % (status, _brief(raw)), status=status)
    code = obj.get("code")
    if code != 10000:
        raise RemoteError("biz", "提交失败 code=%s msg=%s" % (code, _brief(obj.get("msg"), 160)), status=status, code=code)
    token = (obj.get("result") or {}).get("token")
    if not token or not isinstance(token, str):
        raise RemoteError("biz", "提交成功但缺少 token", status=status)
    return token


def _validate_source_url(url):
    if not isinstance(url, str) or not url or len(url) > 4096:
        raise RemoteError("input", "源文件链接无效")
    p = urllib.parse.urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise RemoteError("input", "源文件链接无效")
    return url


def _submit_url(file_url, deadline, timeout_s, forceocr=False, image_pdf_ocr=False):
    """URL 模式提交（GET ?url=...）：第三方自行下载源 PDF；大文件（>10MB）走这条。"""
    _validate_source_url(file_url)
    ak, sk = _credentials()
    base = (os.environ.get("DUIHU_PDF2WORD_URL") or DEFAULT_SUBMIT_URL).strip()
    params = {"url": file_url, "type": "docx", "language": "2"}
    if forceocr:
        params["forceocr"] = "1"
    if image_pdf_ocr:
        params["imagepdfocroption"] = "1"
    url = base + ("&" if "?" in base else "?") + urllib.parse.urlencode(params)
    headers = {
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    headers.update(auth_headers(ak, sk))
    req = urllib.request.Request(url, headers=headers, method="GET")
    timeout = max(1.0, min(timeout_s, _remaining(deadline)))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(1 << 20)
            status = getattr(resp, "status", 200)
    except urllib.error.HTTPError as e:
        raw = e.read(65536)
        raise RemoteError("http", "提交返回 HTTP %s: %s" % (e.code, _brief(raw)), status=e.code)
    except Exception as e:
        if _is_timeout(e):
            raise RemoteError("timeout", "提交超时")
        raise RemoteError("net", "提交网络错误: %s" % _brief(str(e), 160))
    try:
        obj = _parse_json(raw)
    except RemoteError:
        raise RemoteError("biz", "提交返回非 JSON（HTTP %s）: %s" % (status, _brief(raw)), status=status)
    code = obj.get("code")
    if code != 10000:
        raise RemoteError("biz", "提交失败 code=%s msg=%s" % (code, _brief(obj.get("msg"), 160)), status=status, code=code)
    token = (obj.get("result") or {}).get("token")
    if not token or not isinstance(token, str):
        raise RemoteError("biz", "提交成功但缺少 token", status=status)
    return token


def _query(token, deadline, timeout_s):
    base = (os.environ.get("DUIHU_QUERY_URL") or DEFAULT_QUERY_URL).strip()
    url = base + ("&" if "?" in base else "?") + urllib.parse.urlencode({"token": token})
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": USER_AGENT}, method="GET")
    timeout = max(1.0, min(timeout_s, _remaining(deadline)))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(1 << 20)
    except urllib.error.HTTPError as e:
        raw = e.read(65536)
        raise RemoteError("http", "查询返回 HTTP %s: %s" % (e.code, _brief(raw)), status=e.code)
    except Exception as e:
        if _is_timeout(e):
            raise RemoteError("timeout", "查询超时")
        raise RemoteError("net", "查询网络错误: %s" % _brief(str(e), 160))
    obj = _parse_json(raw)
    if obj.get("code") != 10000:
        raise RemoteError("biz", "查询失败 code=%s msg=%s" % (obj.get("code"), _brief(obj.get("msg"), 160)), code=obj.get("code"))
    return obj.get("result") or {}


# docx 正文文字节点：<w:t>里才是可见文字（表格单元格里的文字也在 w:t 中）
_DOCX_T_RE = re.compile(r"<(?:[\w.-]+:)?t(?:\s[^>]*)?>(.*?)</(?:[\w.-]+:)?t>", re.S)


def _docx_text_chars(path):
    """统计 docx 正文可见字符数（去空白、还原常见实体）；解不开返回 -1"""
    try:
        with zipfile.ZipFile(path) as z:
            xml = z.read("word/document.xml").decode("utf-8", "replace")
    except Exception:
        return -1
    total = 0
    for m in _DOCX_T_RE.finditer(xml):
        t = m.group(1)
        for a, b in (("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'), ("&apos;", "'")):
            t = t.replace(a, b)
        total += len(re.sub(r"\s+", "", t))
    return total


def _validate_docx(path, require_text=True):
    """
    校验下载结果是可用 docx；require_text=True 时还要求正文有可见文字。

    为什么要查正文非空（2026-12-27 实测教训）：
      纯图片扫描件在默认参数（forceocr=0）下，度慧会返回一个「只嵌原图、0 文字」的
      621KB docx——它通过 PK 头 + word/document.xml 的结构校验，却是用户打不开工的
      空壳。这类产物必须判为无效，让上层回退本地（本地会识别/报错），不能当成功交付还扣次。
    """
    try:
        size = os.path.getsize(path)
    except OSError:
        raise RemoteError("invalid_docx", "下载结果不存在")
    if size < 1024:
        raise RemoteError("invalid_docx", "下载结果过小（%d 字节）" % size)
    try:
        with open(path, "rb") as f:
            if f.read(4) != b"PK\x03\x04":
                raise RemoteError("invalid_docx", "下载结果不是 zip/docx")
        with zipfile.ZipFile(path) as z:
            names = set(z.namelist())
            if "word/document.xml" not in names or "[Content_Types].xml" not in names:
                raise RemoteError("invalid_docx", "下载结果缺少 word/document.xml")
            if z.testzip() is not None:
                raise RemoteError("invalid_docx", "docx 压缩包损坏")
    except RemoteError:
        raise
    except Exception as e:
        raise RemoteError("invalid_docx", "docx 校验失败: %s" % _brief(str(e), 120))
    if require_text:
        n = _docx_text_chars(path)
        if n == 0:
            raise RemoteError("invalid_docx", "下载结果没有文字内容（仅图片或空白文档）")
    return size


def _allowed_file_hosts():
    raw = (os.environ.get("PDF2WORD_REMOTE_FILE_HOSTS") or DEFAULT_FILE_HOSTS).strip()
    return [h.strip().lower().lstrip(".") for h in raw.split(",") if h.strip()]


def _validate_file_url(url):
    """下载地址安全校验：仅 https + 域名白名单 + 禁止内网/环回地址（防 SSRF）。"""
    if not url or not isinstance(url, str):
        raise RemoteError("invalid_docx", "结果没有 fileurl")
    p = urllib.parse.urlparse(url)
    scheme = (p.scheme or "").lower()
    allow_http = os.environ.get("PDF2WORD_REMOTE_ALLOW_HTTP") == "1"
    if scheme != "https" and not (scheme == "http" and allow_http):
        raise RemoteError("invalid_docx", "结果下载地址协议不允许")
    host = (p.hostname or "").lower()
    if not host:
        raise RemoteError("invalid_docx", "结果下载地址缺少域名")
    hosts = _allowed_file_hosts()
    if not any(host == h or host.endswith("." + h) for h in hosts):
        raise RemoteError("invalid_docx", "结果下载地址不在允许域名内")

    def _blocked(ip):
        return (
            ip.is_private or ip.is_loopback or ip.is_link_local
            or ip.is_reserved or ip.is_multicast or ip.is_unspecified
        )

    try:
        ip = ipaddress.ip_address(host)
        if _blocked(ip) and not allow_http:
            raise RemoteError("invalid_docx", "结果下载地址指向内网")
    except ValueError:
        try:
            port = p.port or (443 if scheme == "https" else 80)
            infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
        except Exception:
            raise RemoteError("download", "下载域名解析失败")
        for info in infos:
            addr = str(info[4][0]).split("%")[0]
            try:
                ip = ipaddress.ip_address(addr)
            except ValueError:
                continue
            if _blocked(ip):
                raise RemoteError("invalid_docx", "结果下载地址指向内网")
    return url


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """每次 302 都重新校验目标地址，防止被重定向到内网。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _validate_file_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(fileurl, dst_path, deadline, timeout_s):
    _validate_file_url(fileurl)
    tmp = dst_path + ".part"
    timeout = max(1.0, min(timeout_s, _remaining(deadline)))
    req = urllib.request.Request(fileurl, headers={"User-Agent": USER_AGENT}, method="GET")
    opener = urllib.request.build_opener(_SafeRedirectHandler())
    try:
        with opener.open(req, timeout=timeout) as resp, open(tmp, "wb") as out:
            total = 0
            while True:
                chunk = resp.read(1 << 16)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_DOWNLOAD_BYTES:
                    raise RemoteError("download", "下载结果超过上限")
                out.write(chunk)
    except RemoteError:
        _silent_remove(tmp)
        raise
    except urllib.error.HTTPError as e:
        _silent_remove(tmp)
        raise RemoteError("download", "下载返回 HTTP %s" % e.code, status=e.code)
    except Exception as e:
        _silent_remove(tmp)
        if _is_timeout(e):
            raise RemoteError("timeout", "下载超时")
        raise RemoteError("download", "下载失败: %s" % _brief(str(e), 160))
    try:
        size = _validate_docx(tmp)
    except RemoteError:
        _silent_remove(tmp)
        raise
    os.replace(tmp, dst_path)
    return size


def _silent_remove(path):
    try:
        if path and os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def remote_pdf_to_word(src_path, dst_path, timeout_s=None, forceocr=False, image_pdf_ocr=False, file_url=None):
    """把 src_path 的 PDF 经第三方接口转为 docx 写到 dst_path；失败抛 RemoteError，不留下半成品。

    forceocr=True 用于扫描件/图片型 PDF（必须显式传，否则只返回嵌原图的 docx）；
    image_pdf_ocr=True 用于文字型夹扫描页（文字页保持原样、扫描页 OCR）；
    两者同时为 True（混合型扫描页为主）会同时传 forceocr=1 与 imagepdfocroption=1；
    file_url 非空时走 URL 模式（GET ?url=），不再上传 multipart（>10MB 用）。
    返回 dict：{"token", "ms", "bytes", "poll_rounds"}（token 不写日志）
    """
    if timeout_s is None:
        timeout_s = float((os.environ.get("PDF2WORD_REMOTE_TIMEOUT_MS") or "180000")) / 1000.0
    timeout_s = max(1.0, float(timeout_s))
    _credentials()  # 先校验配置，避免无谓读文件
    started = time.monotonic()
    deadline = started + timeout_s
    if file_url:
        token = _submit_url(file_url, deadline, timeout_s, forceocr=forceocr, image_pdf_ocr=image_pdf_ocr)
    else:
        token = _submit(src_path, deadline, timeout_s, forceocr=forceocr, image_pdf_ocr=image_pdf_ocr)

    interval = max(0.02, float((os.environ.get("DUIHU_POLL_INTERVAL_MS") or "1000")) / 1000.0)
    rounds = 0
    fileurl = ""
    last_status = ""
    while True:
        left = _remaining(deadline)
        result = _query(token, deadline, timeout_s)
        rounds += 1
        status = str(result.get("status") or "")
        last_status = status
        if status == "Done":
            fileurl = result.get("fileurl") or ""
            break
        if status == "Failed":
            reason = _brief(result.get("reason") or "未知原因", 160)
            raise RemoteError("biz", "转换失败: " + reason, code=40000)
        if status not in ("Pending", "Doing", ""):
            raise RemoteError("biz", "未知任务状态: " + _brief(status, 40))
        sleep_for = min(interval, max(0.01, left - 0.05))
        if sleep_for <= 0.01:
            raise RemoteError("timeout", "等待转换超时（最后状态 %s）" % (last_status or "?"))
        time.sleep(sleep_for)
        interval = min(interval * 1.25, 3.0)

    size = _download(fileurl, dst_path, deadline, timeout_s)
    return {
        "token": token,
        "ms": int((time.monotonic() - started) * 1000),
        "bytes": size,
        "poll_rounds": rounds,
    }


if __name__ == "__main__":
    # 简单命令行：python pdf2word_remote.py <src.pdf> <dst.docx> [timeout_s] [--forceocr]
    import sys

    args = [a for a in sys.argv[1:] if a != "--forceocr"]
    force = "--forceocr" in sys.argv[1:]
    if len(args) < 2:
        sys.stderr.write("usage: pdf2word_remote.py <src.pdf> <dst.docx> [timeout_s] [--forceocr]\n")
        sys.exit(2)
    t = float(args[2]) if len(args) > 2 else None
    try:
        info = remote_pdf_to_word(args[0], args[1], t, forceocr=force)
        sys.stdout.write(json.dumps({"ok": True, "ms": info["ms"], "bytes": info["bytes"], "poll_rounds": info["poll_rounds"]}, ensure_ascii=False) + "\n")
    except RemoteError as e:
        sys.stdout.write(json.dumps({"ok": False, "stage": e.stage, "detail": e.detail, "status": e.status, "code": e.code}, ensure_ascii=False) + "\n")
        sys.exit(1)

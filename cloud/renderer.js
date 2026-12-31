/**
 * PDF 页面渲染 —— 调 Ghostscript 把每页转成 JPG
 * ==================================================================
 * 为什么必须用 gs：小程序里没有 PDF 渲染引擎（pdf.js 只能解析结构、画不出页面），
 * 而 pdf-lib 只做结构操作。把页面"拍成图"这件事只能在容器里做。
 *
 * 为什么不是 pdfium/mupdf：gs 在 Debian 源里一条 apt 就有，镜像增量小（约 20MB），
 * 而 pdfium 要自己编。渲染质量对"文档截图"这个场景够用。
 *
 * ⚠️ 安全：**必须带 -dSAFER**。gs 默认允许 PostScript 文件读写任意路径，
 *    我们渲染的是用户上传的 PDF，不带这个参数等于给了对方文件系统权限。
 */
const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')

const GS = process.env.GS_BIN || 'gs'

/**
 * 单次渲染超时（2026-12-15）。
 * ------------------------------------------------------------------
 * 原来写死 120 秒。实测 150dpi 的 30 页约 45 秒、300dpi 约 90 秒——
 * 而单次上限正好是 30 页 @300dpi，余量只剩 30 秒，机器波动或复杂矢量页
 * 就会撞线。现在默认 180 秒（约 2 倍余量）、可用 RENDER_TIMEOUT_MS 调（30–300 秒）。
 * 客户端轮询等待已同步到 240 秒（render-remote.ts 的 POLL_TIMEOUT），
 * 必须保持「服务端 timeout < 客户端等待 < reapStale 的 20 分钟」。
 */
const RENDER_TIMEOUT_MS = Math.max(
  30 * 1000,
  Math.min(300 * 1000, Number(process.env.RENDER_TIMEOUT_MS) || 180 * 1000),
)

/** 把 gs 的 stderr 收窄成一句人话（它话很多，全量打日志会把有用信息淹掉） */
function explainGsError(stderr, code) {
  const s = String(stderr || '')
  if (/invalidfileaccess|permission denied/i.test(s)) return '文件无法读取（可能是加密或损坏的 PDF）'
  if (/Password|encrypted/i.test(s)) return '这个 PDF 有打开密码，请先取消密码后再转'
  if (/no pages|invalid page/i.test(s)) return '页面范围无效'
  if (/Unable to open/i.test(s)) return '文件打不开（可能已损坏）'
  return `渲染失败（gs 退出码 ${code}）`
}

/**
 * 渲染指定页范围。
 * @param {string} srcPath 源 PDF 路径
 * @param {string} outDir  输出目录（会创建）
 * @param {object} opts    { dpi, first, last, quality }
 * @returns {Promise<{ files: string[], count: number }>} files 按页码升序
 */
function renderPdf(srcPath, outDir, opts) {
  // 2026-12-11：上限从 200 提到 300（客户端加了「印刷」档）。
  // 下限仍 72：再低连 A4 都糊到看不清，不是省流量而是白转。
  const dpi = Math.max(72, Math.min(300, Number(opts.dpi) || 150))
  const quality = Math.max(40, Math.min(95, Number(opts.quality) || 85))
  const first = Math.max(1, Number(opts.first) || 1)
  const last = Number(opts.last) || 0
  fs.mkdirSync(outDir, { recursive: true })

  // 2026-12-07：只有明确给了末页才加 -dLastPage。
  // 之前写的是 `-dLastPage=${last > 0 ? last : -1}`，注释还说"gs 用 -1 表示到最后一页"——
  // **这是错的**：gs 的 -dLastPage 不接受负数，传 -1 会报 Invalid value。
  // 现状不触发（server.js 总会算出具体页数），但 renderer 是独立模块，
  // 将来别处调用时 last 传 0 就会踩。不传该参数时 gs 默认渲染到最后一页，正是想要的。
  const args = [
    '-dSAFER', // 见文件头：不给用户文件系统权限
    '-dBATCH',
    '-dNOPAUSE',
    '-dQUIET',
    '-sDEVICE=jpeg',
    `-dJPEGQ=${quality}`,
    `-r${dpi}`,
    `-dFirstPage=${first}`,
    ...(last > 0 ? [`-dLastPage=${last}`] : []),
    `-sOutputFile=${path.join(outDir, 'p-%04d.jpg')}`,
    srcPath,
  ]

  return new Promise((resolve, reject) => {
    execFile(GS, args, { timeout: RENDER_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        // gs 对"PDF 里有一页坏图"这类问题会返回非 0，但已经产出了部分页。
        // 只要有产出就当作部分成功——用户宁可拿到 9 张也不要 0 张。
        const partial = listOutputs(outDir)
        if (partial.length) return resolve({ files: partial, count: partial.length })
        // 2026-12-15：超时单独归类为 TIMEOUT（原来混在 RENDER_FAILED 里，
        // 记录页/log 分不清「跑太慢」和「文件坏了」）。与压缩的 TIMEOUT 同口径，
        // 客户端 pollJob 也按 TIMEOUT 重试。
        const timedOut = !!err.killed || err.code === 'ETIMEDOUT'
        const E2 = /Password|encrypted/i.test(String(stderr))
        const e = new Error(
          timedOut ? `渲染超时（超过 ${Math.round(RENDER_TIMEOUT_MS / 1000)} 秒）` : explainGsError(stderr, err.code),
        )
        e.bizCode = timedOut ? 'TIMEOUT' : E2 ? 'ENCRYPTED' : 'RENDER_FAILED'
        return reject(e)
      }
      const files = listOutputs(outDir)
      if (!files.length) {
        const e = new Error('渲染没有产出图片（页面范围可能为空）')
        e.bizCode = 'RENDER_FAILED'
        return reject(e)
      }
      resolve({ files, count: files.length })
    })
  })
}

function listOutputs(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => /^p-\d+\.jpg$/.test(f))
    .sort()
    .map((f) => path.join(dir, f))
}

/** gs 是否可用（healthz 用，部署后第一条要看的） */
function gsVersion() {
  return new Promise((resolve) => {
    execFile(GS, ['--version'], { timeout: 5000 }, (err, stdout) => {
      resolve(err ? '' : String(stdout || '').trim())
    })
  })
}

module.exports = { renderPdf, gsVersion, GS, RENDER_TIMEOUT_MS }

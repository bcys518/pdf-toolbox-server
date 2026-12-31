/**
 * 文档转 PDF（唯一负责调 LibreOffice 的模块）
 * ==================================================================
 * 两种模式（环境变量 CONVERT_MODE）：
 *   soffice     每次起一个 soffice 进程，最稳，但每次多 3–5 秒启动
 *   unoconvert  走常驻的 unoserver，快；需要容器内先起 unoserver（entrypoint.sh）
 *
 * ★ 两段式只对「文字类」有效
 *   实测依据：.wps 直接转 PDF 行距被错解（31.2pt → 23.45pt，19 页变 16 页）；
 *   先转 .docx 再转 .pdf 则完全一致。但表格/演示**不能**先转 docx——
 *   xlsx→docx 会把表格拆成正文，pptx→docx 会丢掉版式。
 *   所以：Word 系走两段，Excel/PPT 一步到 PDF。
 */
const { execFile } = require('child_process')
const { promisify } = require('util')
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')

const run = promisify(execFile)

const MODE = (process.env.CONVERT_MODE || 'soffice').toLowerCase()
const UNOSERVER_HOST = process.env.UNOSERVER_HOST || '127.0.0.1'
const UNOSERVER_PORT = process.env.UNOSERVER_PORT || '2003'
const STEP_TIMEOUT = Number(process.env.STEP_TIMEOUT_MS || 90000)

/** Word 系：值得走两段式（.docx 本身不用再转一次）。.wpt = Word 模板，同族，一并两段 */
const { WORD_EXT, SHEET_SLIDE_EXT } = require('./converter-formats')
/** 表格/演示：一步到 PDF，禁止先转 docx。.et/.dps 是 .xls/.ppt 的换扩展名（2026-11-26 实测），LibreOffice 直接认；.ett/.dpt 是它们的模板版（2026-11-29 实测能转，内容一致） */

function targetFilter(ext) {
  if (ext === '.docx') return 'docx'
  return 'pdf'
}

/**
 * 调一次 LibreOffice。
 * @param {string} src  源文件绝对路径
 * @param {string} to   'pdf' | 'docx'
 * @returns {Promise<string>} 产出文件绝对路径
 */
async function convertOnce(src, to) {
  const dir = path.dirname(src)
  const base = path.basename(src, path.extname(src))
  const outName = `${base}.${to}`
  const outPath = path.join(dir, outName)

  // 每次用独立 profile：LibreOffice 同一个 profile 不能并发，共用会互相锁死
  const profile = path.join(os.tmpdir(), 'lo-' + crypto.randomUUID())

  let bin, args
  if (MODE === 'unoconvert') {
    bin = 'unoconvert'
    args = [
      '--host', UNOSERVER_HOST, '--port', UNOSERVER_PORT,
      '--convert-to', to, src, outPath,
    ]
  } else {
    bin = 'soffice'
    args = [
      `-env:UserInstallation=file://${profile}`,
      '--headless', '--norestore', '--nolockcheck', '--nodefault', '--nofirststartwizard',
      '--convert-to', to,
      '--outdir', dir,
      src,
    ]
  }

  try {
    await run(bin, args, {
      timeout: STEP_TIMEOUT,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, HOME: os.tmpdir() },  // HOME 可写，否则 LO 起不来
    })
  } finally {
    fs.rm(profile, { recursive: true, force: true }, () => {})
  }

  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    throw Object.assign(new Error('转换没有产出文件'), { code: 'CONVERT_FAILED' })
  }
  return outPath
}

/**
 * 主入口：任意支持的文档 → PDF
 * @param {string} srcPath
 * @param {string} ext  小写、带点，如 '.wps'
 * @returns {Promise<{pdfPath: string, steps: string[]}>}
 */
async function toPdf(srcPath, ext) {
  const steps = []

  if (SHEET_SLIDE_EXT.has(ext)) {
    steps.push(`one-step → pdf (${ext})`)
    return { pdfPath: await convertOnce(srcPath, 'pdf'), steps }
  }

  if (!WORD_EXT.has(ext)) {
    // .docx 或未知：直接一步。未知格式让它自己失败，报错由上层映射
    steps.push(`one-step → pdf (${ext})`)
    return { pdfPath: await convertOnce(srcPath, 'pdf'), steps }
  }

  // 两段式：doc/wps/rtf → docx → pdf
  steps.push(`stage1 ${ext} → docx`)
  const mid = await convertOnce(srcPath, 'docx')
  steps.push('stage2 docx → pdf')
  const pdfPath = await convertOnce(mid, 'pdf')
  fs.rm(mid, { force: true }, () => {})
  return { pdfPath, steps }
}

module.exports = { toPdf, SHEET_SLIDE_EXT, WORD_EXT }

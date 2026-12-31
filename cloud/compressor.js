/**
 * PDF 压缩（2026-12-12）
 * ==================================================================
 * 两个引擎、三种模式，互补使用：
 *
 *   optimize  qpdf 无损  →  5–25%   · 书签/表单/链接全保留 · 不碰图像
 *   standard  gs /ebook  →  50–88%（扫描件）· 内容被重写，书签"通常"保留
 *   extreme   gs /screen →  更狠 72dpi · 画质明显下降
 *
 * 为什么要有无损档：合同、投标件、带表单的文件不敢用有损压缩——
 * 压完书签没了、表单变死板，比文件大更麻烦。qpdf 只重组结构，这类文件的安全选项。
 *
 * ⚠️ 三个必须做的校验（社区踩坑 + 官方博客）：
 *   1. **压完不一定更小**：纯文字 PDF 用 /printer 会变大 2 倍（嵌字体），
 *      用 /screen 也可能几乎不变。压完必须比大小，不更小就交回原件。
 *   2. **gs 可能"成功但产出空白"**：损坏文件会让 gs 退出码 0，输出只有一页空白。
 *      必须校验页数与输入一致（assert-pages.js 已有这个能力）。
 *   3. **qpdf 的 --optimize-images 是有损**（重编码图片），
 *      **不能用**——那会让"无损档"名不副实。只用结构重组类参数。
 *
 * ── 2026-12-15 改为异步（重要）────────────────────────────────────
 * 原来全部用 `execFileSync`：gs 跑 85 页扫描件要 26–35 秒，这期间 **Node 事件循环
 * 被完全卡死**，`/job` 轮询请求全部排队；而 `callContainer` 链路超时上限只有
 * 15 秒，客户端一次轮询超时就放弃 —— 云端明明压成功了，用户却看到失败
 * （数据库 dd05bf11… 的实际记录：85 页 43MB → 20MB，39 秒 done）。
 * 现在统一走异步 `execFile` + Promise，压缩期间 HTTP 接口照常响应。
 */
const { execFile } = require('child_process')
const fs = require('fs')
const path = require('path')

/**
 * 单次 gs 调用的默认上限。
 * ------------------------------------------------------------------
 * 2026-12-12 曾从 180 收到 120 秒，理由是"两轮 180×2=360 秒会撞客户端 300 秒"。
 * 但实测 28 页扫描件的 /ebook 单轮就要 130-170 秒，120 秒必然误杀——
 * 这是「指定目标大小一直失败」的直接原因。
 *
 * 现在 180 秒是**默认值**，调用方可按页数放宽（见 server.js 的 gsTimeout）：
 * 实测 85 页 43MB 约 39 秒，180 秒对普通文件仍很宽；页数多时动态加到上限 540 秒。
 *
 * ⚠️ 2026-12-16：目标大小模式有 3 个候选轮次（est → est-24 → 36dpi），
 * 若每轮各自吃满 540 秒，最坏 27 分钟——超过 `reapStale` 的 20 分钟会被误杀，
 * 也超过客户端 600 秒轮询。现在用 `TARGET_TOTAL_BUDGET_MS` 封顶整段目标模式
 * （≤ 16 分钟），每轮只拿「剩余预算」当超时；超时仍由 runCmd 归类为 TIMEOUT。
 * 普通档位只有一轮，仍按 timeoutMs 走。
 */
const CMD_TIMEOUT = 180 * 1000
const MAX_GS_TIMEOUT = 540 * 1000
/**
 * 目标大小模式的**总预算**（含 pdfimages 探测）。不是单轮上限。
 * 16 分钟 + 下载/封面渲染（60 秒）/上传等开销 < 服务端 reapStale 20 分钟，
 * 留出约 2–3 分钟余量；也确保不会出现「服务端已判僵死、gs 还在跑」的窗口。
 */
const TARGET_TOTAL_BUDGET_MS = 16 * 60 * 1000

/**
 * 异步执行外部命令（替代 execFileSync）。
 * 失败时带中文 message + bizCode：超时给 TIMEOUT、其余给 COMPRESS_FAILED，
 * 并把 stderr 末尾打进日志（原来同步版异常被 worker 吞掉、日志里看不到原因）。
 */
function runCmd(cmd, args, opts) {
  const o = opts || {}
  const timeout = Number(o.timeout) > 0 ? Number(o.timeout) : CMD_TIMEOUT
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
      const timedOut = !!err.killed || err.code === 'ETIMEDOUT'
      const tail = String(stderr || '').trim().slice(-400)
      if (!o.quiet) {
        console.error(
          `[compress] ${cmd} ${timedOut ? `超时（${timeout}ms）` : `退出码 ${err.code}`}`,
          tail ? tail.replace(/\s+/g, ' ').slice(0, 300) : '',
        )
      }
      const e = new Error(
        timedOut
          ? `压缩超时（超过 ${Math.round(timeout / 1000)} 秒）`
          : `压缩失败（${cmd} 退出码 ${err.code}）`,
      )
      e.bizCode = timedOut ? 'TIMEOUT' : 'COMPRESS_FAILED'
      e.stderrTail = tail
      reject(e)
    })
  })
}

/**
 * qpdf 无损优化。
 * 只做「结构层」的事：线性化（web 快速打开）、对象流合并、Flate 流重压缩。
 * --optimize-images / --oi-* 一律不用，那会重新编码图片，破坏无损承诺。
 */
async function qpdfOptimize(src, out, timeoutMs) {
  await runCmd(
    'qpdf',
    ['--linearize', '--object-streams=generate', '--recompress-flate', '--compression-level=9', src, out],
    { timeout: timeoutMs },
  )
}

/** gs 按预设档位重写 */
/**
 * gs 压缩。
 * @param preset  /ebook | /screen | /printer …
 * @param res     可选：精确控制图像采样 dpi（覆盖 preset 里的默认值）。
 *                /screen 是 72dpi，传 114 就是 114dpi——比"整档跳跃"精细得多，
 *                也是目标大小模式能一次成功的依据。
 * @param timeoutMs 可选：本次调用超时（按页数动态放宽）
 */
async function gsCompress(src, out, preset, res, timeoutMs) {
  const args = [
    '-sDEVICE=pdfwrite',
    // 与 renderer.js 同口径：不给用户上传的 PDF 文件系统读写权限
    // （gs 9.50+ 默认已开启 SAFER，显式写上防止 Args 顺序/旧版差异）
    '-dSAFER',
    '-dCompatibilityLevel=1.4',
    `-dPDFSETTINGS=${preset}`,
    '-dNOPAUSE',
    '-dQUIET',
    '-dBATCH',
  ]
  if (res) {
    // 色彩/灰度/单色三路都设：扫描件常常是灰度，只设 Color 不生效
    args.push(`-dColorImageResolution=${res}`)
    args.push(`-dGrayImageResolution=${res}`)
    args.push(`-dMonoImageResolution=${res}`)
  }
  args.push(`-sOutputFile=${out}`, src)
  await runCmd('gs', args, { timeout: timeoutMs })
}

/**
 * 读 PDF 内嵌图片的最大 dpi（pdfimages -list，poppler-utils）。
 * ------------------------------------------------------------------
 * 用途：目标大小模式要先知道"原图有多清晰"，才能算出压到目标该用多少 dpi。
 * 返回 0 表示没装 pdfimages / 文件没有图片 / 解析失败——调用方要能降级。
 */
async function maxImagePpi(src) {
  try {
    const r = await runCmd('pdfimages', ['-list', src], { timeout: 15000, quiet: true })
    let max = 0
    // 表头两行，数据列：page num type width height color comp bpc enc interp object ID x-ppi y-ppi size ratio
    for (const line of String(r.stdout || '').split('\n')) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 14) continue
      const xppi = Number(cols[12])
      if (Number.isFinite(xppi) && xppi > max) max = xppi
    }
    return max
  } catch {
    return 0
  }
}

function sizeOf(p) {
  try {
    return fs.statSync(p).size
  } catch {
    return 0
  }
}

/**
 * 按模式压缩，产出到 outDir。
 * @returns {Promise<{ outPath: string, size: number, mode: string, exceeded: boolean }>}
 *   exceeded 只在「指定目标大小」时可能为 true：两轮都没压到目标以下
 */
async function compressPdf(src, outDir, mode, targetMB, opts) {
  fs.mkdirSync(outDir, { recursive: true })
  const target = Number(targetMB) > 0 ? Number(targetMB) * 1024 * 1024 : 0
  const timeoutMs = Math.min(MAX_GS_TIMEOUT, Math.max(CMD_TIMEOUT, Number(opts && opts.timeoutMs) || 0))

  /**
   * 目标大小模式：从画质好的档往下降，最多两轮。
   * 先 /ebook 而不是 /screen —— 用户往往只想"从 8MB 压到 4MB"，
   * /ebook 就够，没必要一上来就降到 72dpi 的马赛克。
   */
  if (target > 0) {
    /**
     * 目标大小模式从画质好的档往下降，最多三轮（est → est-24 → 36dpi）。
     * 三轮**共享同一个总预算**（不是每轮各给 540 秒）：见文件头 TARGET_TOTAL_BUDGET_MS。
     * deadline 放在 pdfimages 探测之前，探测的 15 秒也算在总时长里。
     */
    const targetDeadline = Date.now() + Math.min(timeoutMs * 3, TARGET_TOTAL_BUDGET_MS)
    const runTargetGs = async (out, preset, res) => {
      const left = targetDeadline - Date.now()
      if (left < 1000) {
        const err = new Error('压缩超时（目标大小模式总时长超过上限）')
        err.bizCode = 'TIMEOUT'
        throw err
      }
      await gsCompress(src, out, preset, res, Math.min(timeoutMs, left))
    }
    /**
     * 估算 + 精确 dpi（2026-12-13 重写）。
     * ------------------------------------------------------------------
     * 原来的做法是「/ebook(150dpi) 不行就 /screen(72dpi)」——两个问题：
     *   ① 150dpi 的数据量是 72dpi 的 4 倍，28 页扫描件单轮要 130-170 秒，
     *      直接超时（这就是"目标大小一直失败"的真实原因）；
     *   ② 两档之间没有中间值，目标略紧时 /ebook 白跑、/screen 又压过头。
     *
     * 现在先问 pdfimages 原图多少 dpi，按面积比推算目标 dpi：
     *   目标 dpi ≈ 原 dpi × √(目标体积 / 原体积)
     * 一次压成，通常 60-90 秒；差一点就降 24dpi 校准；再不行才用 36dpi 兜底。
     * 这是 pdfty 那类"压缩到指定大小"工具的通行做法（它们最多跑六轮逐级降）。
     */
    const srcSize = sizeOf(src)
    const origPpi = await maxImagePpi(src)
    const ratio = srcSize > 0 ? Math.sqrt(target / srcSize) : 0

    if (origPpi > 0 && ratio > 0) {
      // 夹在 36-150：低于 36 字会烂成一片，高于 150 基本压不动
      const est = Math.min(150, Math.max(36, Math.round(origPpi * ratio)))
      const a = path.join(outDir, 'target-est.pdf')
      await runTargetGs(a, '/screen', est)
      if (sizeOf(a) <= target) {
        return { outPath: a, size: sizeOf(a), mode: `est-${est}dpi`, exceeded: false }
      }

      // 校准一档：估算通常偏高（字体/结构也占体积，图片并不是全部）
      const est2 = Math.max(36, est - 24)
      const b = path.join(outDir, 'target-cal.pdf')
      await runTargetGs(b, '/screen', est2)
      if (sizeOf(b) <= target) {
        return { outPath: b, size: sizeOf(b), mode: `est-${est2}dpi`, exceeded: false }
      }

      // 兜底：36dpi 是能看的下限，再压就没意义了
      const c = path.join(outDir, 'target-min.pdf')
      await runTargetGs(c, '/screen', 36)
      return { outPath: c, size: sizeOf(c), mode: 'est-36dpi', exceeded: sizeOf(c) > target }
    }

    // pdfimages 不可用（没装 / 无图片 / 解析失败）→ 退回两档盲试
    const a2 = path.join(outDir, 'target-ebook.pdf')
    await runTargetGs(a2, '/ebook', 0)
    if (sizeOf(a2) <= target) return { outPath: a2, size: sizeOf(a2), mode: 'ebook', exceeded: false }

    const b2 = path.join(outDir, 'target-screen.pdf')
    await runTargetGs(b2, '/screen', 0)
    return { outPath: b2, size: sizeOf(b2), mode: 'screen', exceeded: sizeOf(b2) > target }
  }

  if (mode === 'optimize') {
    const out = path.join(outDir, 'optimized.pdf')
    await qpdfOptimize(src, out, timeoutMs)
    return { outPath: out, size: sizeOf(out), mode: 'optimize', exceeded: false }
  }

  const preset = mode === 'extreme' ? '/screen' : '/ebook'
  const out = path.join(outDir, `compressed-${preset === '/screen' ? 'screen' : 'ebook'}.pdf`)
  await gsCompress(src, out, preset, 0, timeoutMs)
  return { outPath: out, size: sizeOf(out), mode: preset === '/screen' ? 'extreme' : 'standard', exceeded: false }
}

/**
 * 把 PDF 首页渲成 JPG（2026-12-12，用于记录页封面）。
 * ------------------------------------------------------------------
 * 为什么要在服务端渲：小程序没有 PDF 渲染组件，openDocument 只能整份预览、
 * 不能嵌进页面。想在记录里显示"这份 PDF 长什么样"，只有提前渲成图片一条路。
 *
 * 72dpi 只作封面用（约 80KB）：记录页缩略图 40×40、详情页宽 300px，
 * 72dpi 的 A4 是 595×842，足够；再高只是白花流量。
 *
 * **失败不影响压缩交付**：封面是锦上添花，渲不出来就返回空，客户端降级显示图标。
 */
async function renderFirstPage(src, out, dpi) {
  await runCmd(
    'gs',
    [
      '-dSAFER',
      '-sDEVICE=jpeg',
      // 2026-12-15：封面只作列表缩略图（40–64px）与详情封面（约 300px 宽）用，
      // 默认质量 75 一张约 80KB，列表 10 条约 800KB；降到 60 体积省约四成，肉眼看不出差别
      '-dJPEGQ=60',
      '-dFirstPage=1',
      '-dLastPage=1',
      `-r${Math.max(36, Math.min(150, Number(dpi) || 72))}`,
      '-dNOPAUSE',
      '-dQUIET',
      '-dBATCH',
      `-sOutputFile=${out}`,
      src,
    ],
    { timeout: 60 * 1000 },
  )
  const size = sizeOf(out)
  if (!size) throw new Error('预览图没有产出')
  return out
}

module.exports = { compressPdf, qpdfOptimize, gsCompress, renderFirstPage, maxImagePpi }

/**
 * 云端处理服务（云托管）
 * ==================================================================
 * 四个接口：
 *   POST /convert { fileID }                 → { ok, jobId }   Office/WPS → PDF
 *   POST /render  { fileID, pages, dpi }     → { ok, jobId }   PDF 每页 → JPG
 *   POST /pdf2word { fileID, ticketId? }     → { ok, jobId }   PDF → Word（独立额度，2026-12-20）
 *   POST /pdf2word/ad-claim { requestId }    → { ok, ticketId, adLeft } 看广告解锁 1 次
 *   GET  /pdf2word/quota                     → { ok, freeLeft, adLeft, tickets }
 *   GET  /job?id=                            → { status, files?, pages, code }
 *   POST /cancel  { jobId }                  → { ok }
 *   GET  /healthz                            → { ok, version, gs }
 *
 * 为什么全部异步（2026-12-07 改造）：
 *   `callContainer` 的**整条链路**只有 15 秒（官方口径，不可调）。而实测
 *   18MB 文档转 PDF 要 25 秒、20 页渲染要 10–20 秒——同步模式必然超时。
 *   现在改成「提交秒回 jobId + 客户端轮询」，状态机在 jobs.js。
 *
 * 为什么入参是 fileID 而不是文件本身：
 *   云托管不开公网，小程序端不能用 wx.uploadFile；而 callContainer 只收字符串，
 *   二进制转 base64 会让 44MB 的文档变成 59MB。所以文件先由小程序
 *   `wx.cloud.uploadFile` 进云存储，这里只收一个 fileID 再自己去下载。
 *
 * 为什么 openid 只用于计数、不能用于鉴权：
 *   x-wx-openid 由云托管注入，客户端无法伪造；但一旦客户端能直连（将来开了公网），
 *   这个头就可以被重放。真正防刷的是「最大副本数 2」这个物理闸，不是这个头。
 *
 * 2026-12-27：统一身份闸门 —— 除 /healthz 外所有请求必须带非空 x-wx-openid，
 *   空身份直接 401 NO_OPENID，不再归一到 anonymous（匿名兜底会共用一份免费额度与任务归属）。
 *   这只是堵住匿名兜底，不等于鉴权：公网网关必须保持无路由。 */
const http = require('http')
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const cloudbase = require('@cloudbase/node-sdk')
const { PDFDocument } = require('pdf-lib')
// 能力开关（2026-12-07 拆服务）：
//   重镜像 office2pdf：ENABLE_CONVERT=1 / ENABLE_RENDER=0  → 只处理转换
//   轻镜像 pdf2img  ：ENABLE_CONVERT=0 / ENABLE_RENDER=1  → 只处理渲染
// 为什么要拆：渲染只需要 gs（约 20MB），却被 700MB 的 LibreOffice 拖到冷启动 20 秒。
// 拆开后渲染镜像约 150MB，冷启动 3–5 秒。代码是同一份，只换镜像与环境变量。
const ENABLE_CONVERT = process.env.ENABLE_CONVERT !== '0'
const ENABLE_RENDER = process.env.ENABLE_RENDER !== '0'
/**
 * PDF转Word（2026-12-20）：**默认关**（与另两个能力开关不同）。
 * 原因：它依赖 Python + pdf2docx + RapidOCR（模型随包），镜像体积与内存都明显变大；
 * 未在控制台把 `ENABLE_PDF2WORD=1` 打开前，worker 不领 pdf2word 任务、路由回 DISABLED，
 * 不影响现有 9 种文档转换、转图、压缩。
 */
const ENABLE_PDF2WORD = process.env.ENABLE_PDF2WORD === '1'
// 轻镜像里没有 LibreOffice，条件加载可避免启动即报模块缺失
const converter = ENABLE_CONVERT ? require('./converter') : null
const pdf2wordQuota = require('./pdf2word-quota')
/**
 * PDF转Word 远程（度慧）名额/统计/缓存键（2026-12-27）：
 * 顶层 require —— 两份 Dockerfile.render 的 COPY 必须带上 pdf2word-remote-store.js，
 * 否则重部署 pdf2img 会启动即崩（test:pack 有静态守卫）。
 */
const pdf2wordRemote = require('./pdf2word-remote-store')
const jobs = require('./jobs')
const { todayKey } = jobs
const { compressPdf, renderFirstPage } = require('./compressor')
const { renderPdf, gsVersion } = require('./renderer')
const { execFile, execFileSync } = require('child_process')

/**
 * 探测某个命令行工具是否存在（2026-12-13）。
 * 用 `-v` 探：所有 gs/poppler 工具都支持，且立刻返回、不做实际工作。
 */
function hasTool(name) {
  try {
    execFileSync(name, ['-v'], { timeout: 5000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * 工具探测结果缓存（2026-12-15）。
 * ------------------------------------------------------------------
 * 原来 /healthz 每次请求都同步 spawn 一次 `pdfimages -v`（execFileSync），
 * 同时 gsVersion() 也每次 spawn 一个 `gs --version`。健康探针是高频调用，
 * 容器里装了什么在运行期不会变——启动时算一次、之后只读，/healthz 变成纯内存读取。
 */
const HAS_PDFIMAGES = hasTool('pdfimages')
/** 启动时探测一次的 gs 版本（/healthz 直接读缓存，不再每次 spawn） */
let GS_VERSION = ''
/** 启动时探测一次的 LibreOffice 版本（/healthz 读缓存；render-only 镜像显示未安装） */
let SOFFICE_VERSION = ''

/**
 * 探测 LibreOffice 版本（2026-12-23 引擎升级加，/healthz 用来确认镜像里的 LO 版本）。
 * `soffice --version` 输出形如 "LibreOffice 26.8.4.2 6a1b2c..."，取版本号；
 * 失败/未安装返回空串（render-only 镜像没有 soffice 属正常）。
 */
function sofficeVersion() {
  return new Promise((resolve) => {
    execFile('soffice', ['--version'], { timeout: 10000 }, (err, stdout) => {
      if (err) return resolve('')
      const line = String(stdout || '').split('\n')[0].trim()
      const m = /^LibreOffice\s+([0-9][^\s]*)/i.exec(line)
      resolve(m ? m[1] : line)
    })
  })
}
/**
 * PDF转Word 运行环境指纹（2026-12-20）：与 GS_VERSION 同一思路，启动时探一次、
 * /healthz 纯内存读取。默认关时不 spawn Python；探测失败不抛，只如实标出来。
 */
let PDF2DOCX_VERSION = '(disabled)'

const PORT = Number(process.env.PORT || 8080)
const VERSION = '0.2.0'
const MAX_MB = Number(process.env.MAX_MB || 50)
const MAX_PAGES = Number(process.env.MAX_PAGES || 200)
/**
 * （2026-12-15 删）旧常量 DAILY_QUOTA 是 2026-12-11 统一按次前的遗留，代码已无读取方；
 * 留着只会让部署的人以为「填 DAILY_QUOTA 能改额度」。唯一生效的是 DAILY_JOB_QUOTA。
 */
/**
 * 渲染额度**按「次」算**（2026-12-11 改，原先是按页）。
 * ------------------------------------------------------------------
 * 为什么改：按页算时会出现「还剩 1 页，这次要转 30 页」——用户看到的是
 * 「一页都转不了」，实际还剩 1 页。按次算就没有这种半截状态：
 * 要么还能转（1 次够），要么不能转（0 次）。
 *
 * 代价：一次 30 页 = 1 次额度，成本上限从「30 页/天」变成「10 次 × 30 页 = 300 页/天」。
 * 实测每页约 1.5 秒 CPU，300 页约 223 资源点/月/用户（原先 37 点），仍在套餐内。
 * 单次仍限 30 页（MAX_RENDER_PAGES），所以不会出现「一个 500 页 PDF 吃掉全部算力」。
 */
const DAILY_JOB_QUOTA = Number(process.env.DAILY_JOB_QUOTA || 10)
/** 单次渲染页数上限：控制单请求耗时与下载次数（10 张图 = 10 次 downloadFile） */
const MAX_RENDER_PAGES = Number(process.env.MAX_RENDER_PAGES || 30)
/**
 * 激励广告的阶梯与限制（2026-12-10）。
 * 必须定义在 checkQuota **之前**：const 不提升，放到后面会在额度超限那条路径上
 * 抛 ReferenceError（只在"用完"时才触发，测试很难覆盖，属于最阴的一类）。
 * 累加到基础额度之上（2026-12-11 改按次）：10 次 → 25 → 50 → 100 次。
 */
const AD_BONUS_TIERS = [15, 25, 50]
const AD_MAX_PER_DAY = AD_BONUS_TIERS.length
const AD_MIN_GAP_MS = 30 * 1000
const FLAG_CONVERT = 'office2pdf'
const FLAG_RENDER = 'pdf2img'
const FLAG_PDF2WORD = 'pdf2word'

/**
 * PDF转Word 独立额度配置（2026-12-20）：
 *   每天 1 次免费 + 最多 3 次激励广告解锁 = 4 次/天，与 convert_quota 完全无关。
 *   env 改数字即可调；券 60 分钟（1 小时，2026-12-30 从 15 分钟放宽）有效（避免领了不用跨天累计）。
 */
const PDF2WORD_CFG = {
  freePerDay: Number(process.env.PDF2WORD_FREE_PER_DAY || 1),
  adPerDay: Number(process.env.PDF2WORD_AD_UNLOCK_PER_DAY || 3),
  globalAdPerDay: Number(process.env.PDF2WORD_AD_GLOBAL_CAP || 100),
  minGapMs: 30 * 1000,
  ticketTtlMs: 60 * 60 * 1000,
}
/**
 * PDF转Word 专属大小上限（2026-12-28）：30MB。
 * 与远程引擎上限对齐（本地 OCR 20 页也很难在 30MB 以上稳定跑完），
 * 避免出现「前端放行 50MB → 30–50MB 扫描件远程不可用、本地又超 20 页」的无路可走。
 * 其他工具（渲染/压缩/文档转PDF）仍用全局 MAX_MB=50。
 */
const PDF2WORD_MAX_MB = Math.max(1, Number(process.env.PDF2WORD_MAX_MB || 30))
/** 总页数上限（2026-12-28 从 200 收到 100：文字版本地约 1 分钟可控，远程 300s 覆盖 100 页扫描） */
const PDF2WORD_MAX_PAGES = Math.max(1, Number(process.env.PDF2WORD_MAX_PAGES || 100))
/** 扫描件 OCR 页数上限：按实测 ~6 秒/页（150dpi RapidOCR），20 页最坏约 2 分钟 */
const PDF2WORD_OCR_MAX_PAGES = Number(process.env.PDF2WORD_OCR_MAX_PAGES || 20)
/** Python 子进程超时（5 分钟；客户端轮询 6 分钟、reapStale 20 分钟） */
// 2026-12-20：300s → 480s（20 页 OCR 在 1 核 2G 估 5–8 分钟；客户端等 540s，必须大于本值）
const PDF2WORD_TIMEOUT_MS = Number(process.env.PDF2WORD_TIMEOUT_MS || 480000)
const PDF2WORD_OCR_MODE = process.env.PDF2WORD_OCR_MODE || 'local'
/** 缓存命中是否退额度（默认退：没消耗 OCR/排版算力） */
const PDF2WORD_CACHE_REFUND = process.env.PDF2WORD_CACHE_REFUND !== '0'
const PDF2WORD_CACHE_COL = 'pdf2word_cache'
const PDF2WORD_CACHE_TTL_MS = 12 * 3600 * 1000
/** 激励广告服务端验证（SSV）：预留占位，回调路由尚未接入（函数在 pdf2word-quota.js 导出），保持默认 0 */
const PDF2WORD_AD_SSV = process.env.PDF2WORD_AD_SSV === '1'
const PDF2WORD_AD_TOKEN = process.env.PDF2WORD_AD_TOKEN || ''

/**
 * PDF转Word 第三方高保真引擎（度慧；2026-12-27 接入，方案 v4/v5）
 * ------------------------------------------------------------------
 * - PDF2WORD_ENGINE：local（默认，行为与旧版完全一致）| auto | remote。
 *   只有「已配置 DUIHU_AK/DUIHU_SK + provider=duhui + ENABLE_PDF2WORD=1」时 auto/remote 才生效，
 *   否则启动时降级 local 并告警（缺密钥≠报错，只是不用远程）。
 * - 全局日上限 PDF2WORD_REMOTE_DAILY_CAP：每天所有用户合计允许成功发起远程调用的次数
 *   （北京时间 0 点换键，0 = 禁用远程；默认 10 = 灰度值，最坏 10×0.025≈0.25 元/天）。
 *   名额在调用前原子预留、没真正调远程时释放、远程明确未受理（报告 remote_release）释放；
 *   已提交/超时/结果无效不释放（保守）。
 * - 密钥只放在云托管环境变量，不进镜像/日志/客户端；适配层不打印密钥与 token。
 */
const PDF2WORD_ENGINE_RAW = String(process.env.PDF2WORD_ENGINE || 'local').trim().toLowerCase()
const PDF2WORD_ENGINE_WANTED = ['auto', 'remote'].includes(PDF2WORD_ENGINE_RAW) ? PDF2WORD_ENGINE_RAW : 'local'
const PDF2WORD_REMOTE_PROVIDER = String(process.env.PDF2WORD_REMOTE_PROVIDER || 'duhui').trim().toLowerCase()
/** 2026-12-28：默认 scan（文字版走本地零额度，远程名额只留给扫描件/混合型/本地失败兜底） */
const PDF2WORD_REMOTE_SCOPE = String(process.env.PDF2WORD_REMOTE_SCOPE || 'scan').trim().toLowerCase() === 'all' ? 'all' : 'scan'
const PDF2WORD_REMOTE_REQUIRE_TICKET = process.env.PDF2WORD_REMOTE_REQUIRE_TICKET === '1'
/** 注意 0 是有效值（禁用远程），不能用 `|| 默认值` */
const PDF2WORD_REMOTE_DAILY_CAP =
  process.env.PDF2WORD_REMOTE_DAILY_CAP === undefined || process.env.PDF2WORD_REMOTE_DAILY_CAP === ''
    ? 10
    : Math.max(0, Math.floor(Number(process.env.PDF2WORD_REMOTE_DAILY_CAP) || 0))
const PDF2WORD_REMOTE_TIMEOUT_MS = Math.max(1000, Number(process.env.PDF2WORD_REMOTE_TIMEOUT_MS || 180000))
/** >20 页扫描件本地无 OCR 兜底，远程超时单独放宽到 300s（100 页扫描实测约 160s） */
const PDF2WORD_REMOTE_LONG_TIMEOUT_MS = Math.max(1000, Number(process.env.PDF2WORD_REMOTE_LONG_TIMEOUT_MS || 300000))
/** 第三方网关 multipart 上传上限 10MB；≤10MB 走 POST multipart，>10MB 走 URL 模式（GET ?url=） */
const PDF2WORD_REMOTE_POST_MAX_MB = Math.max(1, Number(process.env.PDF2WORD_REMOTE_POST_MAX_MB || 10))
/** 远程允许的最大文件大小（2026-12-27 实测 URL 模式可传 17MB/40 页；默认 30MB，超过回退本地） */
const PDF2WORD_REMOTE_MAX_MB = Math.max(1, Number(process.env.PDF2WORD_REMOTE_MAX_MB || 30))
/** URL 模式开关（默认开；关掉后 >10MB 直接回退本地） */
const PDF2WORD_REMOTE_URL_MODE = process.env.PDF2WORD_REMOTE_URL_MODE !== '0'
const PDF2WORD_REMOTE_ON_LOCAL_FAIL = process.env.PDF2WORD_REMOTE_ON_LOCAL_FAIL !== '0'
/** 腾讯云市场 ¥100/4000 次 = 0.025 元/次（仅用于用量统计预估，调价改这里） */
const PDF2WORD_REMOTE_UNIT_COST = Number(process.env.PDF2WORD_REMOTE_UNIT_COST || 0.025)
/** /pdf2word/stats 管理令牌；为空时接口关闭（404），不写进代码/日志 */
const PDF2WORD_ADMIN_TOKEN = process.env.PDF2WORD_ADMIN_TOKEN || ''
const DUIHU_AK = String(process.env.DUIHU_AK || '').trim()
const DUIHU_SK = String(process.env.DUIHU_SK || '').trim()
const PDF2WORD_HAS_KEY = !!(DUIHU_AK && DUIHU_SK)
/** 实际生效的引擎：配置不是 auto/remote、没配密钥、或 provider 不是 duhui → 一律 local */
const PDF2WORD_ENGINE =
  PDF2WORD_ENGINE_WANTED !== 'local' && PDF2WORD_HAS_KEY && PDF2WORD_REMOTE_PROVIDER === 'duhui'
    ? PDF2WORD_ENGINE_WANTED
    : 'local'

const ALLOWED = new Set([
  '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.wps',
  // .et/.dps 是 MS Office 二进制的「换扩展名」（2026-11-26 实测）：
  // 结构探测确认 .et=Excel 二进制、.dps=PowerPoint 二进制；
  // LibreOffice 直接就能转（不需要改扩展名），converter.js 已按表格/演示一步转。
  '.et', '.dps',
  // 2026-12-14 **砍掉模板格式 .ett/.dpt/.wpt**（用户决定）：
  // 它们是上面三个的模板版，空模板本身没有正文 → 必然转出空白页，
  // 而空白页会被当成"成功"，投诉成本远高于收益。要用时再加回来。
])

// ---------- 云开发 SDK ----------
const initOpts = { env: process.env.TCB_ENV || process.env.SCF_NAMESPACE }
/**
 * 凭证读取（2026-12-08 真机踩坑后修正）。
 * ------------------------------------------------------------------
 * **环境变量在 Linux 容器里区分大小写**，而腾讯云控制台「环境变量」输入框
 * 默认会把人填的 `SECRETID` 显示成 `SecretId` 这种驼峰样式——
 * 实际存进去的 key 就是驼峰，代码读全大写永远拿到 undefined。
 *
 * 后果不是报错，而是**静默退化**：SDK 拿不到 secretId 就去拉容器内的
 * 临时凭证（metadata.tencentyun.com/TCB_QcsRole → 169.254.0.23:80），
 * 云托管容器访问不到这个内网地址 → 每次数据库调用 ETIMEDOUT，
 * 表现成「服务起来了但所有请求都超时」。
 *
 * 所以两种写法都认，避免这个坑再出现一次。
 */
const CRED_ID = process.env.SECRETID || process.env.SecretId
const CRED_KEY = process.env.SECRETKEY || process.env.SecretKey
if (CRED_ID && CRED_KEY) {
  initOpts.secretId = CRED_ID
  initOpts.secretKey = CRED_KEY
}
const app = cloudbase.init(initOpts)
const db = app.database()

// ---------- 业务错误 ----------
function fail(code, message) {
  const e = new Error(message || code)
  e.bizCode = code
  return e
}

/**
 * 限额：写成「宁可漏放、不可误拦」的形态。
 * 数据库读失败时退回内存计数（多副本不准，但能挡住单实例被刷）。
 */
const memQuota = new Map()

/** 云开发 update 的影响行数（SDK 不同版本返回形状不同） */
function updatedRows(res) {
  if (!res) return 0
  if (typeof res.updated === 'number') return res.updated
  if (res.stats && typeof res.stats.updated === 'number') return res.stats.updated
  return 0
}

/** 主键冲突（并发首请求撞确定性 _id）；与 jobs.js 的 isDuplicateKeyError 同一口径 */
function isDupKeyError(e) {
  const msg = String((e && (e.message || e.errMsg)) || '')
  return /duplicate|E11000|already exist|已存在|重复/i.test(msg)
}

/**
 * 统一身份闸门（2026-12-27）：空 openid / 历史匿名占位值一律拒绝。
 * 路由入口已经统一拦过一次，这里再兜底，防止以后新增入口或函数直调时又静默落到 anonymous。
 */
function requireOpenid(openid) {
  const key = String(openid || '').trim()
  if (!key || key === 'anonymous') throw fail('NO_OPENID', '拿不到用户身份，请从小程序内打开')
  return key
}

/** 当天 convert_quota 行的确定性 _id（与 pdf2word-quota.js 同口径） */
function quotaRowId(openid, day) {
  return `${requireOpenid(openid)}:${day}`
}

async function checkQuota(openid, kind, cost) {
  const key = requireOpenid(openid)
  // 2026-12-10 修正：`toISOString()` 是 UTC，直接切片得到的是「UTC 的今天」，
  // 也就是**北京时间早上 8 点**才换日 —— 用户以为是 0 点重置，实际要等到 8 点，
  // 每天白丢 8 小时额度。加 8 小时再取日期，才是真正的北京时间自然日。
  const today = todayKey()
  /**
   * 「云端任务」与「按页渲染」是两件事（2026-12-12 修正）：
   *   isCloud —— 所有走云端、要扣额度的任务（render + compress）。
   *              额度、广告加成、广告剩余次数都必须对它成立，否则压缩会出现
   *              「永远 10 次、广告入口是 0」——用户已经踩到。
   *   isRender —— 只有按页转图才有"页数"概念，用来累加 pages 做统计。
   */
  const isRender = kind === 'render'
  /**
   * isCloud 必须包含 **convert**（2026-12-14 修）。
   * 漏掉它的后果不是报错，而是两处静默错：
   *   ① `bonus` 恒为 0 → 用户看了广告、转图能用 25/50/100 次，转文档却仍然卡在 10 次；
   *   ② `adLeft` 恒为 0 → 额度用完时客户端不会出现「看视频加次数」入口。
   * 用户看到的是"同一个额度，换个工具就少一半"，最难解释的一种。
   */
  const isCloud = kind === 'render' || kind === 'compress' || kind === 'convert'
  // 2026-12-11：渲染也改成按「次」计（原来按页）。`cost` 传进来的仍是页数，
  // 只用于累加 pages 做统计，不参与限额判断。
  const field = 'count'
  const unit = '次'
  const spend = 1
  const addPages = isRender ? Math.max(0, Number(cost) || 0) : 0
  /**
   * limit 必须在 try 外声明（2026-12-15 修）。
   * 原来 `const limit` 写在 try 里，数据库不可用走到 catch 时引用它 → 抛
   * `ReferenceError: limit is not defined`，把本该降级成「内存计数」的请求变成 500。
   * 初值是基础额度：进 catch 说明读不到 adBonus，只能按基础额度兜底。
   */
  let limit = DAILY_JOB_QUOTA
  const col = db.collection('convert_quota')
  let lastDbErr = null

  /**
   * 并发修复（2026-12-21）：原实现「读 count → 判断 → 写 count+1」不是原子的：
   * 两个并发请求读到同一个 used 都通过判断，后写覆盖先写，漏计次数、超发额度；
   * 当天首条记录用随机 _id 的 add，并发首请求还会建出两条当天记录。
   * 现在与 pdf2word-quota.js 同一套写法：条件更新 where({_id, count: used})，
   * 影响行数 0 说明被并发改过 → 重读再判断；首条记录用确定性 _id 靠主键去重。
   * 数据库本身不可用仍按原口径退回内存计数（宁可漏放、不可误拦）。
   */
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let row = null
    try {
      const snap = await col.where({ openid: key, day: today }).get()
      row = snap.data && snap.data[0]
    } catch (e) {
      lastDbErr = e
      break
    }
    try {
      const used = row ? Number(row[field] || 0) : 0
      /**
       * 广告激励额度（2026-12-10 预留，**尚未启用**）。
       * 以后接激励视频广告时，由服务端 SSV 回调往 `adBonus` 里加额度
       * （官方 `setServerSideVerificationData` → 微信回调 → 验签 → 加 bonus）。
       * 现在 `adBonus` 恒为 0，所以行为和以前完全一致；
       * 预留这一行是为了将来接广告时**不用动额度校验逻辑**。
       * `Math.max(0, ...)` 防脏数据：手改数据库塞个负数会把额度变成负的。
       */
      const bonus = isCloud && row ? Math.max(0, Number(row.adBonus || 0)) : 0
      /**
       * 2026-12-11：**所有云端功能共用一个计数器与一个上限**。
       * 之前是 render 用 DAILY_JOB_QUOTA(10)、convert 用 DAILY_QUOTA(20)，
       * 但两者写的是同一个 `count` 字段 —— 转图用掉 10 次后，转 Office 会被判"used=10 > limit=20"里
       * 看起来还剩 10 次，反过来 Office 用满 20 次会直接把转图卡死。
       * 共用字段就必须共用上限，否则用户永远算不清自己还剩几次。
       */
      limit = DAILY_JOB_QUOTA + bonus
      if (used + spend > limit) {
        /**
         * 四种情况都从这一处抛（2026-12-10）：
         *   remain > 0 且 adLeft > 0 → 「还剩 N 页，这次要 M 页」+ 还能看广告
         *   remain > 0 且 adLeft = 0 → 同上文案，但广告已用完，只能改页范围
         *   remain = 0 且 adLeft > 0 → 「已用完（已用 X / Y 页）」+ 还能看广告
         *   remain = 0 且 adLeft = 0 → 同上，广告也没了
         * 客户端靠 `quota.adLeft` 区分，所以**必须带这个字段**，不能只给一句文案。
         */
        const remain = Math.max(0, limit - used)
        const adCount = isCloud && row ? Number(row.adCount || 0) : 0
        const adLeft = isCloud ? Math.max(0, AD_MAX_PER_DAY - adCount) : 0
        // 2026-12-15：「今天还能转 N 次」的「转」是从转图时代留下的，压缩/转文档也共用这句话，
        // 改成中性的「用」；下面 catch 里原写「页数已用完（上限 N 次）」，量词自相矛盾，统一按「次」。
        const message = remain > 0
          ? `今天还能用 ${remain} 次`
          : `今日云端次数已用完（已用 ${used} / ${limit} 次）`
        const err = fail('QUOTA_EXCEEDED', message)
        err.quota = { used, limit, remain, need: spend, adLeft }
        throw err
      }
      if (row) {
        const patch = { count: used + spend, at: Date.now() }
        // pages 用 inc 累加，避免把并发请求写入的 pages 覆盖掉
        if (addPages) patch.pages = db.command.inc(addPages)
        const res = await col.where({ _id: row._id, count: used }).update(patch)
        if (updatedRows(res) > 0) {
          // 返回「这次扣的是哪一天」：路由把它写进任务，失败退款按任务上的 quotaDay 退（跨天不出错）
          return today
        }
        continue // 条件没命中：被并发请求改过，重读再判断
      }
      try {
        // adCount / adBonus 一并落默认值：老记录没有这两个字段，读的时候靠 || 0 兜底
        // 2026-12-11 修：新建记录时 pages 原来写死 0，只在「记录已存在」的分支才累加，
        // 导致每天第一笔的页数永远记成 0（统计全错，额度本身不受影响）。
        await col.add({
          _id: quotaRowId(key, today),
          openid: key,
          day: today,
          count: spend,
          pages: addPages,
          adCount: 0,
          adBonus: 0,
          at: Date.now(),
        })
        return today
      } catch (e) {
        if (isDupKeyError(e)) continue // 并发首请求：别人先建了当天记录，重读走条件更新
        lastDbErr = e
        break
      }
    } catch (e) {
      if (e.bizCode) throw e
      lastDbErr = e
      break
    }
  }
  if (lastDbErr) {
    const k = key + '|' + today + '|' + field
    const used = (memQuota.get(k) || 0) + spend
    memQuota.set(k, used)
    if (used > limit) throw fail('QUOTA_EXCEEDED', `今日云端次数已用完（上限 ${limit} ${unit}）`)
    console.warn('[quota] 数据库不可用，退回内存计数', lastDbErr.message)
    return today
  }
  // 连续 5 次条件更新都没抢到（同一用户极端并发）：不能安全加计数，也别覆盖别人写入的值
  throw fail('QUOTA_BUSY', '当前使用人数较多，请稍后再试')
}

/**
 * 激励视频广告：给当天额度加码（2026-12-10）。
 * ==================================================================
 * 阶梯（2026-12-11 改按次，累加到基础 10 次之上）：第 1 次 +15 → 25 次，第 2 次 +25 → 50 次，第 3 次 +50 → 100 次。
 * （旧注释还写着「基础 50 页 → 100/200/500 页」，那是按页时代的口径，早就不对了。）
 * 边际递增是故意的：让用户觉得「再多看一个很划算」，第三个广告的完播率最高。
 *
 * ⚠️ **防刷靠三件事**，缺一不可：
 *   1. 每日上限 3 次（`adCount` 记在服务端，客户端改不了）
 *   2. 两次间隔 ≥ 30 秒（`adAt` 时间戳，挡住脚本连点）
 *   3. 额度只加在 `adBonus`，`pages` 已用量不动 —— 第二天自然归零
 *
 * ⚠️ **当前没做微信官方 SSV（服务端验证）**：
 *   官方从基础库 3.10.3 起支持 `setServerSideVerificationData` + 微信回调验签，
 *   那才是"客户端改包也刷不了"的终极方案。但需要：公网回调地址 + 微信公钥验签 +
 *   广告后台配置，约一天工作量。个人小程序被刷的概率低、且上面两条限制已经把
 *   "无限刷"堵住了，所以先上线观察。**真要加固，加一个验签分支即可，不用改额度逻辑。**
 */
/** 当天最多 3 次广告：把每次领奖的 requestId 与结果记在当天行上（最多 3 条），同 id 重放直接返回原结果（2026-12-30） */
const AD_REQ_LOG_MAX = 3

function adReplayFromLog(log, reqId) {
  if (!reqId || !Array.isArray(log)) return null
  const hit = log.find((x) => x && x.id === reqId)
  if (!hit) return null
  const bonus = Number(hit.adBonus) || 0
  return {
    adCount: Number(hit.adCount) || 0,
    adBonus: bonus,
    limit: DAILY_JOB_QUOTA + bonus,
    nextDelta: Number(hit.nextDelta) || 0,
    delta: Number(hit.delta) || 0,
    replayed: true,
  }
}

function adAppendReqLog(log, entry) {
  const arr = Array.isArray(log) ? log.slice() : []
  arr.push(entry)
  return arr.slice(-AD_REQ_LOG_MAX)
}

async function grantAdBonus(openid, requestId) {
  const key = requireOpenid(openid)
  const today = todayKey()
  const reqId = String(requestId || '').trim()
  const col = db.collection('convert_quota')
  /**
   * 并发修复（2026-12-21）：原实现读 adCount/adAt 后再无条件 update，
   * 两个并发请求能同时通过「每日 3 次 / 间隔 30 秒」校验，重复加广告额度。
   * 现在条件更新 where({_id, adCount})，没抢到就重读重试。
   * 2026-12-30：requestId 幂等（同一次观看的重试复用同一 id，直接返回上次结果，不重复加次）。
   */
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const snap = await col.where({ openid: key, day: today }).get()
    const row = snap.data && snap.data[0]
    const replay = adReplayFromLog(row && row.adReqLog, reqId)
    if (replay) return replay
    const adCount = row ? Number(row.adCount || 0) : 0
    if (adCount >= AD_MAX_PER_DAY) {
      throw fail('AD_LIMIT', '今天的广告次数已用完，明天 0 点恢复')
    }
    const lastAt = row ? Number(row.adAt || 0) : 0
    const now = Date.now()
    if (lastAt && now - lastAt < AD_MIN_GAP_MS) {
      // 2026-12-27：把剩余等待毫秒带给客户端（首页弹层按钮写「N 秒后可再支持」）
      const err = fail('AD_TOO_FAST', '刚领过一次，请 30 秒后再试')
      err.adWaitMs = AD_MIN_GAP_MS - (now - lastAt)
      throw err
    }
    const delta = AD_BONUS_TIERS[adCount]
    const bonus = (row ? Number(row.adBonus || 0) : 0) + delta
    const nextDelta = AD_BONUS_TIERS[adCount + 1] || 0
    if (row) {
      const patch = { adCount: adCount + 1, adBonus: bonus, adAt: now }
      if (reqId) {
        patch.adReqLog = adAppendReqLog(row.adReqLog, {
          id: reqId,
          delta,
          adCount: adCount + 1,
          adBonus: bonus,
          nextDelta,
        })
      }
      const res = await col
        .where({ _id: row._id, adCount })
        .update(patch)
      if (updatedRows(res) > 0) {
        return {
          adCount: adCount + 1,
          adBonus: bonus,
          limit: DAILY_JOB_QUOTA + bonus,
          nextDelta,
          delta,
        }
      }
      continue // 被并发请求改过，重读再校验
    }
    try {
      const doc = {
        _id: quotaRowId(key, today),
        openid: key,
        day: today,
        count: 0,
        pages: 0,
        adCount: 1,
        adBonus: delta,
        adAt: now,
        at: now,
      }
      if (reqId) {
        doc.adReqLog = [{ id: reqId, delta, adCount: 1, adBonus: delta, nextDelta }]
      }
      await col.add(doc)
    } catch (e) {
      if (isDupKeyError(e)) continue // 并发首请求：别人先建了当天记录，重读走条件更新
      throw e
    }
    return {
      adCount: 1,
      adBonus: delta,
      limit: DAILY_JOB_QUOTA + delta,
      nextDelta,
      delta,
    }
  }
  throw fail('AD_FAILED', '领取失败，请稍后再试')
}

/**
 * 今日云端额度 + 广告加次状态（只读；首页「支持作者」弹层用，2026-12-27）。
 * ------------------------------------------------------------------
 * 与 checkQuota / grantAdBonus 同一份 convert_quota 行（openid + 北京时间自然日），
 * 不写库、不扣次数、不叫醒任务；只回弹层需要的字段（不含文件、任务、任何他人信息）。
 */
async function getAdQuota(openid) {
  const key = requireOpenid(openid)
  const today = todayKey()
  let row = null
  try {
    const snap = await db.collection('convert_quota').where({ openid: key, day: today }).get()
    row = snap.data && snap.data[0]
  } catch (e) {
    console.error('[ad-quota]', e && e.message)
    throw fail('TEMPORARILY_UNAVAILABLE', '额度暂时读不到，请稍后重试')
  }
  const used = Math.max(0, Number(row && row.count) || 0)
  const bonus = Math.max(0, Number(row && row.adBonus) || 0)
  const limit = DAILY_JOB_QUOTA + bonus
  const adCount = Math.min(AD_MAX_PER_DAY, Math.max(0, Number(row && row.adCount) || 0))
  const adLeft = Math.max(0, AD_MAX_PER_DAY - adCount)
  const lastAt = Number(row && row.adAt) || 0
  const now = Date.now()
  const waitMs = lastAt && now - lastAt < AD_MIN_GAP_MS ? AD_MIN_GAP_MS - (now - lastAt) : 0
  return {
    day: today,
    used,
    limit,
    remain: Math.max(0, limit - used),
    adCount,
    adLeft,
    maxPerDay: AD_MAX_PER_DAY,
    nextDelta: AD_BONUS_TIERS[adCount] || 0,
    waitMs,
    base: DAILY_JOB_QUOTA,
    tiers: AD_BONUS_TIERS,
  }
}

/** 服务端总开关：读同一个 flags 文档。读不到就当开放（不能因为配置故障让功能消失）。 */
async function checkFlag(kind) {
  const id =
    kind === 'render' ? FLAG_RENDER : kind === 'pdf2word' ? FLAG_PDF2WORD : FLAG_CONVERT
  try {
    const snap = await db.collection('app_config').doc('flags').get()
    // 同上的数组/对象差异：doc().get() 在 Node SDK 返回数组，直接读 .soon 恒为 undefined
    const row = snap.data ? (Array.isArray(snap.data) ? snap.data[0] : snap.data) : null
    const flags = (row && row.soon) || {}
    if (flags[id] === true) throw fail('DISABLED', '该功能暂停使用')
  } catch (e) {
    if (e.bizCode) throw e
    console.warn('[flag] 读取失败，按开放处理', e.message)
  }
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > 64 * 1024) throw fail('BAD_REQUEST', '请求体过大')
    chunks.push(c)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw fail('BAD_REQUEST', '请求体不是合法 JSON')
  }
}

async function pdfPageCount(buf) {
  try {
    const doc = await PDFDocument.load(buf, { updateMetadata: false, ignoreEncryption: true })
    return doc.getPageCount()
  } catch {
    return null
  }
}

/**
 * 文件头校验（2026-12-14 补 · 交接包 §4.5 的 P1 之一）
 * ------------------------------------------------------------------
 * 实测（2026-11-27）：0 字节的 `.docx` 和「纯文本改扩展名」，LibreOffice 都返回
 * **退出码 0**，输出 1 页空白 PDF。不校验的话服务端会当成功、扣掉额度，
 * 用户拿到空白页来投诉——而日志里一切正常，最难查的那种。
 * 只认两种壳：ZIP（docx/xlsx/pptx）与 OLE2 复合文档（doc/xls/ppt/wps/et/dps）。
 */
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const ZIP_EXT = new Set(['.docx', '.xlsx', '.pptx'])

function headMatches(buf, magic) {
  if (!buf || buf.length < magic.length) return false
  for (let i = 0; i < magic.length; i += 1) {
    if (buf[i] !== magic[i]) return false
  }
  return true
}

function assertRealOfficeFile(buf, ext) {
  const ok = ZIP_EXT.has(ext) ? headMatches(buf, ZIP_MAGIC) : headMatches(buf, OLE_MAGIC)
  if (!ok) throw fail('UNSUPPORTED_FORMAT', '这个文件打不开（可能已损坏，或只是改了扩展名）')
}

/** 只接受客户端上传目录（temp/），否则有人能把 render-out/ 当输入读走别人的文件 */
function assertTempFileID(fileID) {
  if (!fileID.startsWith('cloud://')) throw fail('BAD_REQUEST', '缺少有效的 fileID')
  if (fileID.indexOf('/temp/') === -1) throw fail('BAD_REQUEST', '非法 fileID')
}

/**
 * 提交幂等键（2026-12-20 加）：客户端一次「开始处理」生成一个 8–64 位字母数字/_/- 串，
 * 同一次点击的冷启动自动重试复用同一个。格式不对就当没带（兼容旧客户端），不报错。
 */
function normSubmitId(v) {
  const s = String(v || '')
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : ''
}

/** 删源文件：必须等结果，客户端要靠 removed 决定敢不敢说"文件已从服务器删除" */
async function removeSource(fileID) {
  try {
    await app.deleteFile({ fileList: [fileID] })
    return true
  } catch (e) {
    console.warn('[cleanup] 源文件删除失败', e.message)
    return false
  }
}

// ---------- 两种任务的执行体（由 worker 串行调用） ----------

async function runConvert(job) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-'))
  try {
    const dl = await app.downloadFile({ fileID: job.fileID })
    const buf = dl.fileContent
    if (!buf || !buf.length) throw fail('CONVERT_FAILED', '取不到源文件')
    if (buf.length > MAX_MB * 1024 * 1024) throw fail('TOO_LARGE', `超过 ${MAX_MB} MB`)

    // 判扩展名（fileID 末尾就是云存储路径）
    const ext = path.extname(job.fileID.split('?')[0]).toLowerCase()
    if (!ALLOWED.has(ext)) throw fail('UNSUPPORTED_FORMAT', `不支持的格式 ${ext || '(无扩展名)'}`)
    // 扩展名只是用户随手改的，真正的判据是文件头（见 assertRealOfficeFile）
    assertRealOfficeFile(buf, ext)

    const srcPath = path.join(workDir, 'input' + ext)
    fs.writeFileSync(srcPath, buf)

    // Word 系走两段，表格/演示一步
    if (!converter) throw fail('UNSUPPORTED_FORMAT', '这个服务不提供格式转换')
    const { pdfPath } = await converter.toPdf(srcPath, ext)
    const pdfBuf = fs.readFileSync(pdfPath)

    const pages = await pdfPageCount(pdfBuf)
    // 0 页 / 解析不出页数 = 这次转换没产出任何内容，不能当成功（§4.5 第二条）
    if (!pages) throw fail('CONVERT_FAILED', '这个文件里没有可转换的内容（可能是空文件或已损坏）')
    if (pages > MAX_PAGES) {
      // 转换工具没有「页范围」选项，只说超上限用户没有下一步；给出可行动的出路（2026-12-19）
      throw fail('TOO_MANY_PAGES', `共 ${pages} 页，超过上限 ${MAX_PAGES} 页，请先在电脑上把文档拆成几份后再转`)
    }

    const up = await app.uploadFile({
      cloudPath: `convert-out/${crypto.randomUUID()}.pdf`,
      fileContent: pdfBuf,
    })

    /**
     * 首页预览（2026-12-15）：与压缩同一口径，给记录页当封面。
     * 单独 try/catch —— 渲不出来只是没有封面，**不该让整次转换失败**。
     * 客户端拿到空 previewFileID 会降级显示 PDF 图标。
     * 重镜像 cloud/Dockerfile 本来就有 ghostscript，不额外增加依赖。
     */
    let previewFileID = ''
    try {
      const previewPath = path.join(workDir, 'preview.jpg')
      await renderFirstPage(pdfPath, previewPath, 72)
      const pv = await app.uploadFile({
        cloudPath: `convert-out/${crypto.randomUUID()}-preview.jpg`,
        fileContent: fs.readFileSync(previewPath),
      })
      previewFileID = pv.fileID
    } catch (e) {
      console.warn('[convert] 首页预览失败（不影响交付）', job._id, e.message)
    }

    const removed = await removeSource(job.fileID)
    await jobs.finishJob(db, job._id, { pdfFileID: up.fileID, pages, removed, previewFileID })
  } catch (e) {
    /**
     * 转换失败退额度（2026-12-14 补，与压缩同一口径）。
     * 2026-12-19 改走 jobs.refundJobQuota：带「同任务只退一次」标记，
     * 避免与 reapStale 并发时退两次；并按任务上的 quotaDay 退。
     * 与转图不同的理由同压缩：转图失败时渲染本身仍产出了算力（图片坏了是用户的事），
     * 而转换失败**没有交付物**，扣钱没有任何依据。
     */
    await jobs.refundJobQuota(db, job)
    // 失败路径也清源文件（2026-12-19）：以前只在成功路径删，格式不支持/损坏/超页数
    // 时原文档一直留在 temp/ 等生命周期——而选文件提示承诺「完成后立即删除」。
    // removeSource 自带 try/catch，失败不影响抛出原始错误。
    await removeSource(job.fileID)
    throw e
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {})
  }
}

async function runRender(job) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-'))
  try {
    const dl = await app.downloadFile({ fileID: job.fileID })
    const buf = dl.fileContent
    if (!buf || !buf.length) throw fail('RENDER_FAILED', '取不到源文件')
    if (buf.length > MAX_MB * 1024 * 1024) throw fail('TOO_LARGE', `超过 ${MAX_MB} MB`)

    const ext = path.extname(job.fileID.split('?')[0]).toLowerCase()
    if (ext !== '.pdf') throw fail('UNSUPPORTED_FORMAT', '只支持 PDF')

    const total = await pdfPageCount(buf)
    if (total === null) throw fail('RENDER_FAILED', '这个文件打不开（可能已损坏）')
    if (total > MAX_PAGES) throw fail('TOO_MANY_PAGES', `共 ${total} 页，超过上限 ${MAX_PAGES} 页`)

    const srcPath = path.join(workDir, 'input.pdf')
    fs.writeFileSync(srcPath, buf)

    const opts = job.opts || {}
    const first = Math.max(1, Number(opts.first) || 1)
    const last = Math.min(total, Number(opts.last) || total)
    if (last < first) throw fail('BAD_REQUEST', '页面范围无效')
    if (last - first + 1 > MAX_RENDER_PAGES) {
      throw fail('TOO_MANY_PAGES', `一次最多渲染 ${MAX_RENDER_PAGES} 页，请分批`)
    }

    const outDir = path.join(workDir, 'out')
    const { files } = await renderPdf(srcPath, outDir, {
      dpi: opts.dpi,
      quality: opts.quality,
      first,
      last,
    })

    // 逐张上传。文件名带页码，客户端据此排序与命名（p-0001.jpg → 第 first 页）
    const uploaded = []
    const uuid = crypto.randomUUID()
    for (let i = 0; i < files.length; i += 1) {
      const page = first + i
      const up = await app.uploadFile({
        cloudPath: `render-out/${uuid}-p${page}.jpg`,
        fileContent: fs.readFileSync(files[i]),
      })
      uploaded.push({ fileID: up.fileID, page })
    }

    const removed = await removeSource(job.fileID)
    await jobs.finishJob(db, job._id, { files: uploaded, pages: uploaded.length, removed })
  } catch (e) {
    /**
     * 渲染失败退额度（2026-12-15 补，与压缩/转换统一口径）。
     * 原来只有压缩与转换退，理由是「渲染本身消耗了算力」；但渲染失败的常见原因是
     * 文件损坏、整份超过 200 页被拒、gs 崩溃——用户什么都没拿到，却每天少一次。
     * 每天只有 10 次，一次误扣就够他记一整天。runRender 里没有别的退款分支，不会重复退。
     * 2026-12-19：改走 jobs.refundJobQuota（幂等，按 quotaDay）+ 失败也删源文件。
     */
    await jobs.refundJobQuota(db, job)
    await removeSource(job.fileID)
    throw e
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {})
  }
}

/**
 * 任务失败退额度统一在 jobs.refundJobQuota(db, job)（2026-12-19 起）：
 * 与 reapStale / cancelJob 共用同一套「按 quotaDay 退 + 同任务只退一次」实现，
 * 避免两个入口各写一份、漏掉系统收尾路径。
 */
async function runCompress(job) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compress-'))
  /**
   * 每次失败只退一次（2026-12-15 修）。
   * 原来只有 NO_GAIN 与页数不一致两处显式退款；「文件损坏 / 超页数 / gs 崩溃 /
   * 上传失败」这些异常路径直接落到 worker 的 failJob，额度照扣——用户什么都没拿到，
   * 却少了一次。现在统一在 catch 里收口，用 refunded 防重复退。
   */
  let refunded = false
  const refundOnce = async () => {
    if (refunded) return
    refunded = true
    await jobs.refundJobQuota(db, job)
  }
  try {
    const dl = await app.downloadFile({ fileID: job.fileID })
    const buf = dl.fileContent
    if (!buf || !buf.length) throw fail('COMPRESS_FAILED', '取不到源文件')
    if (buf.length > MAX_MB * 1024 * 1024) throw fail('TOO_LARGE', `超过 ${MAX_MB} MB`)

    const ext = path.extname(job.fileID.split('?')[0]).toLowerCase()
    if (ext !== '.pdf') throw fail('UNSUPPORTED_FORMAT', '只支持 PDF')

    const total = await pdfPageCount(buf)
    if (total === null) throw fail('COMPRESS_FAILED', '这个文件打不开（可能已损坏）')
    if (total > MAX_PAGES) throw fail('TOO_MANY_PAGES', `共 ${total} 页，超过上限 ${MAX_PAGES} 页`)

    const srcPath = path.join(workDir, 'input.pdf')
    fs.writeFileSync(srcPath, buf)

    const opts = job.opts || {}
    const outDir = path.join(workDir, 'out')
    /**
     * 按页数放宽 gs 超时（2026-12-15）：默认 180 秒，30 页以上每页加 2 秒，
     * 上限 540 秒。85 页 → 290 秒。
     * 2026-12-16 口径：目标大小模式最多 3 轮 gs，但 compressor 里合计封顶 16 分钟
     * （TARGET_TOTAL_BUDGET_MS），整段任务 < 20 分钟（reapStale）；
     * 客户端只轮询 600 秒，超时后提示去「最近转换」补领（pending 已在提交后落盘）。
     */
    const gsTimeout = Math.min(540 * 1000, 180 * 1000 + Math.max(0, total - 30) * 2000)
    const t0 = Date.now()
    const r = await compressPdf(srcPath, outDir, opts.mode, opts.targetMB, { timeoutMs: gsTimeout })

    /**
     * 压完不比原来小 → 退额度 + 失败。
     * 这不是异常，是纯文字 PDF / 已优化文件的正常结果（社区数据：/printer 会让文字版变大 2 倍）。
     * 必须**明确说"没有压缩空间"**，不能让用户以为工具坏了。
     */
    if (r.size >= buf.length) {
      await refundOnce()
      throw fail('NO_GAIN', '这份文件已经没有压缩空间了，原文件未改动')
    }

    /**
     * 页数校验：gs 对损坏文件可能"退出码 0 但输出一页空白"（社区踩坑）。
     * 页数不一致就拒绝交付，回退原文件。
     */
    const outBuf = fs.readFileSync(r.outPath)
    const outPages = await pdfPageCount(outBuf)
    if (outPages !== null && outPages !== total) {
      await refundOnce()
      throw fail('COMPRESS_FAILED', '压缩后页数不一致，已回退原文件')
    }

    const up = await app.uploadFile({
      cloudPath: `compress-out/${crypto.randomUUID()}.pdf`,
      fileContent: outBuf,
    })

    /**
     * 首页预览（2026-12-12）：给记录页当封面。
     * 单独 try/catch —— 渲不出来只是没有封面，**不该让整次压缩失败**。
     * 客户端拿到空 previewFileID 会降级显示 PDF 图标。
     */
    let previewFileID = ''
    try {
      const previewPath = path.join(outDir, 'preview.jpg')
      await renderFirstPage(r.outPath, previewPath, 72)
      const pv = await app.uploadFile({
        cloudPath: `compress-out/${crypto.randomUUID()}-preview.jpg`,
        fileContent: fs.readFileSync(previewPath),
      })
      previewFileID = pv.fileID
    } catch (e) {
      console.warn('[compress] 首页预览失败（不影响交付）', job._id, e.message)
    }

    const removed = await removeSource(job.fileID)
    await jobs.finishJob(db, job._id, {
      pdfFileID: up.fileID,
      pages: outPages,
      removed,
      sizeBefore: buf.length,
      sizeAfter: r.size,
      mode: r.mode,
      exceeded: r.exceeded,
      previewFileID,
    })
    console.log(
      `[compress] 完成 ${job._id} ${outPages}页 ${buf.length}→${r.size} (${r.mode}) 用时 ${Date.now() - t0}ms`,
    )
  } catch (e) {
    // 走到这里说明没有交付物（成功路径不会抛）。与转换同一口径：用户没拿到结果，额度退回
    await refundOnce()
    // 失败路径也清源文件（2026-12-19，与 runConvert/runRender 一致）
    await removeSource(job.fileID)
    throw e
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {})
  }
}

async function runJob(job) {
  if (job.kind === 'render') return runRender(job)
  if (job.kind === 'compress') return runCompress(job)
  if (job.kind === 'pdf2word') return runPdf2Word(job)
  return runConvert(job)
}

/**
 * 异步跑 Python 转换脚本（2026-12-20）。
 * ⚠️ 必须用 execFile 异步：同步 execFileSync 会把事件循环堵死几分钟，
 * /job 轮询在 callContainer 15 秒链路被掐断（与 compressor.js 的教训同一类）。
 */
function runPdf2WordPy(script, args, timeoutMs, extraEnv) {
  return new Promise((resolve, reject) => {
    execFile(
      process.env.PDF2WORD_PYTHON || 'python3',
      [script].concat(args),
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        killSignal: 'SIGKILL',
        // 源文件临时链接（仅 >10MB URL 模式）走环境变量，不进命令行/日志
        env: extraEnv ? Object.assign({}, process.env, extraEnv) : process.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          if (err.killed || err.signal === 'SIGKILL' || err.code === 'ETIMEDOUT') {
            return reject(fail('TIMEOUT', '转换超时，请稍后重试'))
          }
          if (err.code === 'ENOENT') {
            return reject(fail('PDF2WORD_FAILED', '转换服务缺少运行环境，请稍后重试'))
          }
        }
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        })
      },
    )
  })
}

function parsePdf2WordReport(reportPath, stdout) {
  try {
    if (reportPath && fs.existsSync(reportPath)) {
      const j = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
      if (j && typeof j === 'object') return j
    }
  } catch (e) {
    console.warn('[pdf2word] 读报告文件失败', e.message)
  }
  const lines = String(stdout || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    const idx = line.indexOf('__PDF2WORD_JSON__')
    if (idx > -1) {
      try {
        return JSON.parse(line.slice(idx + '__PDF2WORD_JSON__'.length))
      } catch {
        /* 继续往前找 */
      }
    }
  }
  return null
}

async function readPdf2WordCache(hash) {
  try {
    const snap = await db.collection(PDF2WORD_CACHE_COL).where({ _id: hash }).get()
    const data = snap && snap.data
    const row = Array.isArray(data) ? data[0] : data
    if (!row || !row.docxFileID) return null
    if (row.createdAt && Date.now() - Number(row.createdAt) > PDF2WORD_CACHE_TTL_MS) return null
    return row
  } catch (e) {
    console.warn('[pdf2word] 读缓存失败', e.message)
    return null
  }
}

async function writePdf2WordCache(hash, patch) {
  try {
    await db.collection(PDF2WORD_CACHE_COL).add({ ...patch, _id: hash, createdAt: Date.now() })
  } catch {
    try {
      await db
        .collection(PDF2WORD_CACHE_COL)
        .doc(hash)
        .update({ ...patch, createdAt: Date.now() })
    } catch (e) {
      console.warn('[pdf2word] 写缓存失败', e.message)
    }
  }
}

function isValidDocx(buf) {
  if (!buf || !headMatches(buf, ZIP_MAGIC)) return false
  // docx 的 ZIP 目录里一定有 word/document.xml（名字不压缩存储）
  return buf.indexOf(Buffer.from('word/document.xml')) > -1
}

/**
 * 本次任务是否允许走远程（只看「配置 + 任务/文件条件」，不看名额；名额在缓存查询后预留）。
 * 注意：预留失败也算不允许远程（回退本地）；quality=standard 是预留字段（首版不开放给用户）。
 */
function pdf2wordRemoteAllowed(job, sizeBytes) {
  if (!ENABLE_PDF2WORD) return false
  if (PDF2WORD_ENGINE === 'local') return false
  if (PDF2WORD_REMOTE_DAILY_CAP <= 0) return false
  if (PDF2WORD_REMOTE_REQUIRE_TICKET && job.payKind !== 'ticket') return false
  if (job.quality === 'standard') return false
  if (Number(sizeBytes || 0) > PDF2WORD_REMOTE_MAX_MB * 1024 * 1024) return false
  return true
}

/**
 * 结算远程名额与当日统计（2026-12-27）。
 * - 预留了但报告 remote_attempted=false（如 scope=scan 的文字型走了本地）→ 释放名额；
 * - 远程失败但「确定未受理/未计费」（报告 remote_release=true：config/input 阶段、提交被明确拒收）
 *   → 也释放名额（2026-12-28；否则几次失败就把当天全局名额占满，所有人退回本地）；
 * - 远程已提交/超时/结果无效（可能已扣次）→ 不释放（保守）；
 * - 报告缺失（超时/崩溃）由调用方决定不调用本函数 → 名额不释放、不统计；
 * - 统计/释放失败只告警，不影响交付。
 */
async function settlePdf2WordRemote(report, reservedDay, remoteWanted) {
  if (!report || typeof report !== 'object') return
  try {
    const day = reservedDay || jobs.todayKey()
    if (reservedDay && (!report.remote_attempted || report.remote_release === true)) {
      await pdf2wordRemote.releaseSlot(db, reservedDay)
    }
    if (remoteWanted || reservedDay) {
      await pdf2wordRemote.recordOutcome(db, day, report)
    }
  } catch (e) {
    console.warn('[pdf2word] 远程名额结算失败', e.message)
  }
}

/**
 * PDF 转 Word（2026-12-20，路线①；2026-12-27 接入度慧远程高保真引擎）。
 * ------------------------------------------------------------------
 * 流程：下载源 PDF → 文件头/页数/大小校验 → 按引擎标记查缓存（duhui:v1 → local:v1）→
 *       预留全局日名额（缓存命中不占名额）→ Python（pdf2word.py）：
 *         远程优先（度慧，扫描件 forceocr=1）→ 失败/超时/无文字 → 自动回退本地 pdf2docx；
 *         名额没拿到/未配密钥/引擎 local → 直接本地 →
 *       结算名额与统计 → 校验产出真是 docx（PK 头 + word/document.xml）→
 *       上传 pdf2word-out/ → 源 PDF 首屏渲染成封面 preview.jpg（失败只降级图标）→
 *       按实际引擎写缓存 → 删源。
 * 失败一律退额度（按任务上的 payKind 原路退：免费次 / 广告券）并删源；
 * 远程失败/超时/报告损坏不释放名额（保守计入上限）。
 * 独立额度：这里的退额走 jobs.refundJobQuota → pdf2word-quota.refund，**不碰 convert_quota**。
 */
async function runPdf2Word(job) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf2word-'))
  let reservedDay = '' // 预留成功时的日期键（用于释放/统计）
  let remoteWanted = false
  try {
    if (!ENABLE_PDF2WORD) throw fail('DISABLED', 'PDF转Word 暂停使用，请稍后再试')
    const dl = await app.downloadFile({ fileID: job.fileID })
    const buf = dl.fileContent
    if (!buf || !buf.length) throw fail('PDF2WORD_FAILED', '取不到源文件')
    if (buf.length > PDF2WORD_MAX_MB * 1024 * 1024) {
      throw fail('TOO_LARGE', `文件超过 ${PDF2WORD_MAX_MB} MB；可先用「PDF压缩」或「PDF分割」处理后再转`)
    }

    const ext = path.extname(job.fileID.split('?')[0]).toLowerCase()
    if (ext !== '.pdf') throw fail('UNSUPPORTED_FORMAT', '只支持 PDF 文件')
    // 文件头只认 %PDF-：改扩展名的 docx/图片不能送进解析器（更不该扣额度）
    if (!headMatches(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
      throw fail('INVALID_PDF', '这个文件打不开（可能已损坏，或只是改了扩展名）')
    }
    const total = await pdfPageCount(buf)
    if (total === null) throw fail('INVALID_PDF', '这个文件打不开（可能已损坏）')
    if (total < 1) throw fail('INVALID_PDF', '这个文件里没有可转换的内容（可能是空文件或已损坏）')
    if (total > PDF2WORD_MAX_PAGES) {
      throw fail(
        'TOO_MANY_PAGES',
        `共 ${total} 页，超过上限 ${PDF2WORD_MAX_PAGES} 页；可先用「PDF分割」拆成几份后再转`,
      )
    }

    // 2026-12-27：缓存键带引擎标记（sha256(tag + '\0' + buf)），避免换引擎后命中另一引擎的旧草稿。
    // 允许远程时先查 duhui:v1 再查 local:v1；不允许时只查 local:v1。旧的无 tag 行不迁移（12h 自然过期）。
    remoteWanted = pdf2wordRemoteAllowed(job, buf.length)
    if (!remoteWanted) {
      // 2026-12-28：不再静默回退——排查「没触发 API」时能直接从日志看出是哪一条资格被拒
      const why = !ENABLE_PDF2WORD
        ? 'disabled'
        : PDF2WORD_ENGINE === 'local'
          ? 'engine-local'
          : PDF2WORD_REMOTE_DAILY_CAP <= 0
            ? 'cap0'
            : PDF2WORD_REMOTE_REQUIRE_TICKET && job.payKind !== 'ticket'
              ? 'require-ticket'
              : job.quality === 'standard'
                ? 'quality-standard'
                : Number(buf.length) > PDF2WORD_REMOTE_MAX_MB * 1024 * 1024
                  ? `size>${PDF2WORD_REMOTE_MAX_MB}MB`
                  : 'unknown'
      console.warn(`[pdf2word] 不启用远程 ${job._id} reason=${why} size=${buf.length}B → 本地转换`)
    }
    /**
     * >10MB：第三方 multipart 上限 10MB，改走 URL 模式（GET ?url=，第三方自行下载）。
     * 需要先拿到云存储临时链接；拿不到就回退本地（不占远程名额）。
     */
    let remoteFileUrl = ''
    if (remoteWanted && buf.length > PDF2WORD_REMOTE_POST_MAX_MB * 1024 * 1024) {
      if (!PDF2WORD_REMOTE_URL_MODE) {
        remoteWanted = false
        console.warn(`[pdf2word] 文件 ${buf.length}B 超过 ${PDF2WORD_REMOTE_POST_MAX_MB}MB 且 URL 模式已关闭 → 回退本地`)
      } else {
        try {
          const r = await app.getTempFileURL({ fileList: [job.fileID] })
          const item = r && r.fileList && r.fileList[0]
          const u = item && (item.tempFileURL || item.download_url)
          if (u && /^https?:\/\//.test(String(u))) {
            remoteFileUrl = String(u)
          } else {
            remoteWanted = false
            console.warn(`[pdf2word] 取源文件临时链接失败 ${job._id} → 回退本地`)
          }
        } catch (e) {
          remoteWanted = false
          console.warn(`[pdf2word] 取源文件临时链接异常 ${job._id}: ${e.message} → 回退本地`)
        }
      }
    }
    const cacheTags = remoteWanted
      ? [pdf2wordRemote.cacheTag('remote', PDF2WORD_REMOTE_PROVIDER), pdf2wordRemote.CACHE_TAG_LOCAL]
      : [pdf2wordRemote.CACHE_TAG_LOCAL]
    for (const tag of cacheTags) {
      const cached = await readPdf2WordCache(pdf2wordRemote.cacheHash(tag, buf))
      if (!cached || !cached.docxFileID) continue
      const removed = await removeSource(job.fileID)
      const cachedEngine = cached.engine || (tag === pdf2wordRemote.CACHE_TAG_LOCAL ? 'local' : 'remote')
      await jobs.finishJob(db, job._id, {
        docxFileID: String(cached.docxFileID),
        pages: Number(cached.pages) || total,
        ocrUsed: !!cached.ocrUsed,
        ocrSkipped: !!cached.ocrSkipped,
        cacheHit: true,
        engine: cachedEngine,
        provider: cached.provider || '',
        // 2026-12-30：缓存命中同样带封面（旧缓存行没有该字段 → 留空，客户端降级工具图标）
        previewFileID: String(cached.previewFileID || ''),
        removed,
      })
      // 缓存命中没花算力也没占名额：按配置把这次扣的额度退回去（独立额度原路退）
      if (PDF2WORD_CACHE_REFUND) await jobs.refundJobQuota(db, job)
      console.log(`[pdf2word] 缓存命中 ${job._id} ${total}页 engine=${cachedEngine} tag=${tag}`)
      return
    }

    // 原子预留全局日名额（缓存命中不占名额；预留失败 = 今天远程名额已满/DB 异常 → 回退本地，不报错）
    let remoteAllowed = false
    if (remoteWanted) {
      const slot = await pdf2wordRemote.reserveSlot(db, { cap: PDF2WORD_REMOTE_DAILY_CAP })
      if (slot.ok) {
        reservedDay = slot.dayKey
        remoteAllowed = true
      } else {
        console.warn(`[pdf2word] 远程名额不可用 ${job._id} reason=${slot.reason} → 回退本地`)
      }
    }

    const srcPath = path.join(workDir, 'input.pdf')
    const dstPath = path.join(workDir, 'output.docx')
    const reportPath = path.join(workDir, 'report.json')
    fs.writeFileSync(srcPath, buf)
    const script = path.join(__dirname, 'pdf2word.py')
    const args = [
      srcPath,
      dstPath,
      '--mode',
      'auto',
      '--ocr',
      PDF2WORD_OCR_MODE,
      '--ocr-max-pages',
      String(PDF2WORD_OCR_MAX_PAGES),
      '--max-pages',
      String(PDF2WORD_MAX_PAGES),
      // 远程路由参数（密钥走进程环境变量继承，绝不进命令行/日志）
      '--engine',
      PDF2WORD_ENGINE,
      '--scope',
      PDF2WORD_REMOTE_SCOPE,
      '--remote-allowed',
      remoteAllowed ? '1' : '0',
      '--remote-timeout-ms',
      String(PDF2WORD_REMOTE_TIMEOUT_MS),
      '--remote-long-timeout-ms',
      String(PDF2WORD_REMOTE_LONG_TIMEOUT_MS),
      '--budget-ms',
      String(Math.max(5000, PDF2WORD_TIMEOUT_MS - 15000)),
      '--on-local-fail',
      PDF2WORD_REMOTE_ON_LOCAL_FAIL ? '1' : '0',
      '--report',
      reportPath,
    ]
    const t0 = Date.now()
    const { code, stdout, stderr } = await runPdf2WordPy(
      script,
      args,
      PDF2WORD_TIMEOUT_MS,
      remoteAllowed && remoteFileUrl ? { PDF2WORD_SOURCE_URL: remoteFileUrl } : null,
    )
    const report = parsePdf2WordReport(reportPath, stdout)
    if (!report) {
      // 报告缺失（超时/崩溃）：不释放名额、不统计（保守计入上限），失败退额度照旧
      console.error('[pdf2word] 无结果报告', job._id, 'exit=' + code, stderr.slice(0, 500))
      throw fail('PDF2WORD_FAILED', '转换失败，请稍后重试')
    }
    // 先结算名额/统计（成功失败都要结算），再决定交付或抛错
    await settlePdf2WordRemote(report, reservedDay, remoteWanted)
    if (!report.ok || code !== 0) {
      throw fail(String(report.code || 'PDF2WORD_FAILED'), String(report.message || '转换失败，请稍后重试'))
    }
    if (!fs.existsSync(dstPath)) throw fail('PDF2WORD_FAILED', '没有生成有效的 Word 文件，请稍后重试')
    const outBuf = fs.readFileSync(dstPath)
    if (!isValidDocx(outBuf)) {
      throw fail('PDF2WORD_FAILED', '没有生成有效的 Word 文件，请稍后重试')
    }

    const up = await app.uploadFile({
      cloudPath: `pdf2word-out/${crypto.randomUUID()}.docx`,
      fileContent: outBuf,
    })
    /**
     * 记录页封面（2026-12-30）：与 PDF压缩 / 文档转PDF 同一套（源/结果首页 72dpi JPEG，~80KB，
     * 列表 40px、详情 ~300px 足够）。封面只决定记录页「长什么样」，不代表 Word 成品排版：
     * 想要成品首页得 soffice docx→pdf 再渲染（单核多 2–5s CPU 且多一层失败面），不划算。
     * 复用 pdf2word-out/ 的权限与 1 天生命周期；**任何失败都只留空**，绝不影响主任务交付。
     */
    let previewFileID = ''
    try {
      const previewPath = path.join(workDir, 'preview.jpg')
      await renderFirstPage(srcPath, previewPath, 72)
      const pv = await app.uploadFile({
        cloudPath: `pdf2word-out/${crypto.randomUUID()}-preview.jpg`,
        fileContent: fs.readFileSync(previewPath),
      })
      previewFileID = pv.fileID || ''
    } catch (e) {
      console.warn(`[pdf2word] 封面生成失败 ${job._id}: ${e && e.message ? e.message : e}`)
    }
    const pages = Number(report.pages) || total
    const ocrUsed = !!report.ocr_used
    const ocrSkipped = !!report.ocr_skipped
    const engineUsed = report.engine_used === 'remote' ? 'remote' : 'local'
    const provider = engineUsed === 'remote' ? String(report.provider || PDF2WORD_REMOTE_PROVIDER) : ''
    // 缓存写的是「成品 fileID」：按实际引擎打 tag（同引擎同文件再次转直接复用；结果目录 1 天生命周期，缓存 12 小时）
    const engineTag = pdf2wordRemote.cacheTag(engineUsed, provider)
    await writePdf2WordCache(pdf2wordRemote.cacheHash(engineTag, buf), {
      docxFileID: up.fileID,
      previewFileID,
      pages,
      ocrUsed,
      ocrSkipped,
      engine: engineUsed,
      provider,
    })

    const removed = await removeSource(job.fileID)
    await jobs.finishJob(db, job._id, {
      docxFileID: up.fileID,
      previewFileID,
      pages,
      ocrUsed,
      ocrSkipped,
      cacheHit: false,
      engine: engineUsed,
      provider,
      removed,
    })
    console.log(
      `[pdf2word] 完成 ${job._id} ${pages}页 pay=${job.payKind || '-'} engine=${engineUsed}` +
        `${provider ? ' provider=' + provider : ''} route=${report.route || report.mode || 'auto'}` +
        `${ocrUsed ? ' OCR' : ''}${ocrSkipped ? ' OCR-SKIPPED' : ''} remoteMs=${Number(report.remote_ms) || 0} fallback=${report.fallback ? 1 : 0}` +
        ` 用时 ${Date.now() - t0}ms 产出 ${outBuf.length}B`,
    )
  } catch (e) {
    await jobs.refundJobQuota(db, job)
    await removeSource(job.fileID)
    throw e
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {})
  }
}

// ---------- worker：单实例串行（1 核 1–2 GiB，LibreOffice 与 gs 都吃 CPU） ----------
/**
 * 只领本镜像**有能力跑**的任务类型（2026-12-14 修）。
 * ------------------------------------------------------------------
 * 拆服务后两个服务共用一个 `convert_jobs` 表，而 `createWorker` 的 kind 过滤
 * 一直是死代码（没人传）→ 两边都在扫全部任务。后果：轻镜像 pdf2img 抢到
 * `convert` 任务，它的镜像里没有 LibreOffice，`runConvert` 只能抛
 * 「这个服务不提供格式转换」——而额度已经在 /convert 时扣掉了。
 * 触发条件很宽松：任一用户在用转图/压缩时，worker 的 for(;;) 会一直领到队列空。
 *
 * 按环境变量推，而不是写死服务名：单容器同时开两个能力时（本地调试、早期单镜像部署）
 * 仍然能跑全部三类任务。
 */
const WORKER_KINDS = []
if (ENABLE_CONVERT) WORKER_KINDS.push('convert')
if (ENABLE_RENDER) WORKER_KINDS.push('render', 'compress')
// PDF转Word（2026-12-20）：默认关；开了才领 pdf2word（与 convert 同在 office2pdf 重镜像）
if (ENABLE_PDF2WORD) WORKER_KINDS.push('pdf2word')

const worker = jobs.createWorker({
  db,
  runJob,
  log: (m) => console.log(m),
  kinds: WORKER_KINDS,
})
console.log(`[cloud] worker 认领的任务类型: ${WORKER_KINDS.join(',') || '(无)'}`)

// ---------- 路由 ----------
const SERVER = http.createServer(async (req, res) => {
  const send = (status, obj) => {
    const s = JSON.stringify(obj)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(s)
  }
  const url = (req.url || '').split('?')[0]

  if (req.method === 'GET' && url === '/healthz') {
    // 纯内存读取：探测在启动时做过一次（见 HAS_PDFIMAGES / GS_VERSION），
    // 不 spawn 任何子进程，探针多频繁都不占事件循环
    return send(200, {
      ok: true,
      version: VERSION,
      // 如实反映本镜像的能力：轻镜像没有 LibreOffice，就别谎报支持 Office 格式
      mode: ENABLE_CONVERT ? process.env.CONVERT_MODE || 'soffice' : 'render-only',
      gs: GS_VERSION || '(未安装)',
      /** 2026-12-23 引擎升级指纹：Node 22 LTS + LibreOffice 26.8.4（render-only 镜像 libreoffice 为未安装） */
      node: process.version,
      libreoffice: SOFFICE_VERSION || '(未安装)',
      /** pdfimages 决定「目标大小」能否估算；缺失时退化为两档盲试 */
      pdfimages: HAS_PDFIMAGES ? 'ok' : '(未安装)',
      /**
       * 镜像版本指纹（2026-12-12）。Dockerfile.render 的 BUILD_MARK 原样带出，
       * 用来一眼分辨"部署的是新镜像还是旧镜像"——比翻构建日志快得多。
       */
      buildMark: process.env.BUILD_MARK || '(未标记)',
      // 只报真正的闸门（ALLOWED）。原来并上 SHEET_SLIDE_EXT/WORD_EXT，
      // 会把 .rtf/.odt 以及已砍掉的模板格式也报成"支持"，验收入口自欺欺人。
      formats: ENABLE_CONVERT ? [...ALLOWED] : [],
      // PDF转Word（2026-12-20）：如实回报能力，避免把"没开"当成"功能坏了"
      pdf2word: ENABLE_PDF2WORD ? 'ok' : '(disabled)',
      pdf2docx: PDF2DOCX_VERSION,
      ocrMode: PDF2WORD_OCR_MODE,
      /**
       * PDF转Word 第三方引擎配置指纹（2026-12-27）：只报模式/开关/是否配了密钥，
       * 绝不返回密钥值或任何前缀；缺密钥时 mode 已降级为 local。
       */
      pdf2wordEngine: {
        mode: PDF2WORD_ENGINE,
        configured: PDF2WORD_ENGINE_RAW,
        provider: PDF2WORD_REMOTE_PROVIDER,
        scope: PDF2WORD_REMOTE_SCOPE,
        requireTicket: PDF2WORD_REMOTE_REQUIRE_TICKET,
        cap: PDF2WORD_REMOTE_DAILY_CAP,
        maxMb: PDF2WORD_REMOTE_MAX_MB,
        postMaxMb: PDF2WORD_REMOTE_POST_MAX_MB,
        urlMode: PDF2WORD_REMOTE_URL_MODE,
        fileMaxMb: PDF2WORD_MAX_MB,
        maxPages: PDF2WORD_MAX_PAGES,
        longTimeoutMs: PDF2WORD_REMOTE_LONG_TIMEOUT_MS,
        keyConfigured: PDF2WORD_HAS_KEY,
      },
    })
  }

  /**
   * PDF转Word 远程用量统计（2026-12-27，管理员）：
   *   GET /pdf2word/stats?days=30   请求头 X-Admin-Token: <PDF2WORD_ADMIN_TOKEN>
   * 2026-12-27 改：管理令牌只走请求头，不再放 URL query（避免进浏览器历史/代理日志）。
   * 放在统一身份闸门**之前**：curl/脚本没有 x-wx-openid，靠独立管理令牌鉴权。
   * 未配令牌 → 404（接口关闭，不暴露存在）；令牌错/缺 → 403；只读、不返回用户标识/密钥，
   * Cache-Control: no-store。token 常量时间比较（见 pdf2word-remote-store.checkAdminToken）。
   */
  if (req.method === 'GET' && url === '/pdf2word/stats') {
    if (!PDF2WORD_ADMIN_TOKEN) return send(404, { ok: false, code: 'NOT_FOUND' })
    let q
    try {
      q = new URL(req.url || '', 'http://localhost').searchParams
    } catch {
      return send(403, { ok: false, code: 'FORBIDDEN' })
    }
    const adminToken = String(req.headers['x-admin-token'] || '').trim()
    if (pdf2wordRemote.checkAdminToken(adminToken, PDF2WORD_ADMIN_TOKEN) !== 'ok') {
      return send(403, { ok: false, code: 'FORBIDDEN' })
    }
    try {
      const data = await pdf2wordRemote.buildStats(db, {
        days: q.get('days') || 30,
        cap: PDF2WORD_REMOTE_DAILY_CAP,
        unitCost: PDF2WORD_REMOTE_UNIT_COST,
      })
      res.setHeader('cache-control', 'no-store')
      return send(200, data)
    } catch (e) {
      console.error('[pdf2word/stats]', e.message)
      return send(503, { ok: false, code: 'TEMPORARILY_UNAVAILABLE', message: '统计暂时读不到，请稍后重试' })
    }
  }

  // 2026-12-27：统一身份闸门。只有 /healthz 免身份（云托管健康探针不带 openid），
  // 其余所有入口一律要求非空 x-wx-openid；空身份 / 占位值 anonymous 直接 401。
  // 客户端通过 callContainer 调用时网关注入 openid，正常用户无感。
  const openid = String(req.headers['x-wx-openid'] || '').trim()
  if (!openid || openid === 'anonymous') {
    return send(401, { ok: false, code: 'NO_OPENID', message: '拿不到用户身份，请从小程序内打开' })
  }

  if (req.method === 'POST' && url === '/convert') {
    try {
      const body = await readBody(req)
      const fileID = String(body.fileID || '')
      assertTempFileID(fileID)
      await checkFlag('convert')
      const submitId = normSubmitId(body.submitId)
      // 幂等（2026-12-20）：同一次点击的重试 / 提交已成功但响应超时后的再次提交 → 返回原任务，不再扣额度
      const reuse = await jobs.findReusableJob(db, { openid, kind: 'convert', fileID, submitId })
      if (reuse) return send(200, { ok: true, jobId: reuse._id || reuse.id, dedup: true })
      const quotaDay = await checkQuota(openid, 'convert', 1)
      let jobId
      try {
        jobId = await jobs.createJob(db, { kind: 'convert', openid, fileID, quotaDay, submitId })
      } catch (e) {
        // 2026-12-21：已扣额度但任务没建出来（DB 抖动 / 并发撞主键）→ 立即退回本次额度
        await jobs.refundQuota(db, { openid, quotaDay })
        // 同 submitId 并发重复提交：另一请求已建出任务，本次额度已退，直接返回原任务
        if (e && e.duplicateJobId) return send(200, { ok: true, jobId: e.duplicateJobId, dedup: true })
        throw e
      }
      worker.tick()
      return send(200, { ok: true, jobId })
    } catch (e) {
      const code = e.bizCode || 'CONVERT_FAILED'
      const status =
        code === 'NO_OPENID' ? 401 : code === 'QUOTA_EXCEEDED' ? 429 : code === 'DISABLED' ? 403 : 400
      console.error('[convert]', code, e.message)
      // quota 只有额度超限才有；客户端靠 remain / adLeft 决定提示哪种情况
      return send(status, { ok: false, code, message: e.message, quota: e.quota })
    }
  }

  /**
   * PDF转Word（2026-12-20，二期路线①）
   * body: { fileID, ticketId? }
   *   ticketId 为看完激励广告领到的解锁券（POST /pdf2word/ad-claim）；
   *   没有券就用当天免费次数。额度与 convert_quota 完全独立（pdf2word-quota.js）。
   * 响应: { ok, jobId, payKind }；错误带 quota（QUOTA_EXCEEDED 时）
   */
  if (req.method === 'POST' && url === '/pdf2word') {
    let paid = null
    let jobCreated = false
    try {
      // 2026-12-27：openid 已由路由入口统一校验（空身份直接 401 NO_OPENID）。
      const body = await readBody(req)
      const fileID = String(body.fileID || '')
      assertTempFileID(fileID)
      if (!ENABLE_PDF2WORD) throw fail('DISABLED', 'PDF转Word 暂停使用，请稍后再试')
      await checkFlag('pdf2word')
      const ticketId = String(body.ticketId || '')
      const submitId = normSubmitId(body.submitId)
      // 预留字段 quality（2026-12-27）：hd（缺省）| standard（强制本地）；首版不开放给用户
      const quality = String(body.quality || '').trim().toLowerCase() === 'standard' ? 'standard' : 'hd'
      // 幂等（2026-12-20）：复用已有任务时不消费券/免费次，本次带来的 ticketId 原样保留（不会被扣）
      const reuse = await jobs.findReusableJob(db, { openid, kind: 'pdf2word', fileID, submitId })
      if (reuse) {
        return send(200, {
          ok: true,
          jobId: reuse._id || reuse.id,
          payKind: reuse.payKind || 'free',
          dedup: true,
        })
      }
      const pay = await pdf2wordQuota.consumeQuota(db, openid, ticketId, PDF2WORD_CFG)
      paid = { openid, payKind: pay.payKind, ticketId: pay.ticketId || '', quotaDay: pay.day }
      const jobId = await jobs.createJob(db, {
        kind: 'pdf2word',
        openid,
        fileID,
        quotaDay: pay.day,
        payKind: pay.payKind,
        ticketId: pay.ticketId || '',
        submitId,
        quality,
      })
      jobCreated = true
      worker.tick()
      return send(200, { ok: true, jobId, payKind: pay.payKind })
    } catch (e) {
      // 扣了额度但建任务失败（DB 抖动）：立刻退回，避免用户白丢一次
      if (paid && !jobCreated) await pdf2wordQuota.refund(db, paid)
      // 2026-12-21：同 submitId 并发重复提交撞主键 → 本次额度已退，返回原任务（dedup）
      if (e && e.duplicateJobId) {
        const old = await jobs.getJob(db, e.duplicateJobId)
        return send(200, {
          ok: true,
          jobId: e.duplicateJobId,
          payKind: (old && old.payKind) || (paid && paid.payKind) || 'free',
          dedup: true,
        })
      }
      const code = e.bizCode || 'PDF2WORD_FAILED'
      const status =
        code === 'NO_OPENID' ? 401
          : code === 'QUOTA_EXCEEDED' ? 429
            : code === 'DISABLED' ? 403
              : code === 'TEMPORARILY_UNAVAILABLE' ? 503 : 400
      console.error('[pdf2word]', code, e.message)
      return send(status, { ok: false, code, message: e.message, quota: e.quota })
    }
  }

  /**
   * 看完激励视频后领一张 PDF转Word 解锁券（单日最多 3 张、间隔 ≥30s、60 分钟有效）。
   * body: { requestId }（客户端生成，8–64 位字母数字/下划线/连字符；同 id 幂等）
   * 响应: { ok, ticketId, adLeft, expiresAt, replayed? }
   */
  if (req.method === 'POST' && url === '/pdf2word/ad-claim') {
    try {
      if (!ENABLE_PDF2WORD) throw fail('DISABLED', 'PDF转Word 暂停使用，请稍后再试')
      await checkFlag('pdf2word')
      const body = await readBody(req)
      const requestId = String(body.requestId || '')
      const r = await pdf2wordQuota.claimAdTicket(db, openid, requestId, PDF2WORD_CFG)
      return send(200, {
        ok: true,
        ticketId: r.ticketId,
        adLeft: r.adLeft,
        expiresAt: r.expiresAt,
        replayed: !!r.replayed,
      })
    } catch (e) {
      const code = e.bizCode || 'AD_FAILED'
      const status =
        code === 'NO_OPENID' ? 401
          : code === 'AD_LIMIT' || code === 'AD_TOO_FAST' ? 429
            : code === 'DISABLED' ? 403
              : code === 'AD_REPLAY' ? 409 : 400
      console.error('[pdf2word/ad]', code, e.message)
      return send(status, {
        ok: false,
        code,
        message: e.message,
        // 2026-12-27：AD_TOO_FAST 带剩余等待毫秒，工具页按它倒计时（与 /ad-reward 同口径）
        ...(e.adWaitMs ? { waitMs: Math.max(0, Math.round(e.adWaitMs)) } : {}),
      })
    }
  }

  /** PDF转Word 当天额度（小程序进页面时读一次；读不到时客户端退回本地提示） */
  if (req.method === 'GET' && url === '/pdf2word/quota') {
    try {
      if (!ENABLE_PDF2WORD) throw fail('DISABLED', 'PDF转Word 暂停使用，请稍后再试')
      await checkFlag('pdf2word')
      const q = await pdf2wordQuota.getQuota(db, openid, PDF2WORD_CFG)
      return send(200, {
        ok: true,
        day: q.day,
        freeLeft: q.freeLeft,
        freePerDay: PDF2WORD_CFG.freePerDay,
        adLeft: q.adLeft,
        adPerDay: PDF2WORD_CFG.adPerDay,
        // 2026-12-27：配置层面是否可能走高保真远程（不查当日名额，避免进页面多一次 DB 读）
        hdAvailable: PDF2WORD_ENGINE !== 'local' && PDF2WORD_REMOTE_DAILY_CAP > 0,
        // 只给客户端 id / 过期时间（不暴露其他用户信息；券凭证本身就是 id）
        tickets: q.tickets.map((x) => ({ id: x.id, expiresAt: Number(x.expiresAt || 0) })),
      })
    } catch (e) {
      const code = e.bizCode || 'TEMPORARILY_UNAVAILABLE'
      return send(code === 'NO_OPENID' ? 401 : code === 'DISABLED' ? 403 : 503, {
        ok: false,
        code,
        message: e.bizCode ? e.message : '额度暂时读不到，请稍后重试',
      })
    }
  }

  if (req.method === 'POST' && url === '/render') {
    try {
      const body = await readBody(req)
      const fileID = String(body.fileID || '')
      assertTempFileID(fileID)
      await checkFlag('render')

      const first = Math.max(1, Number(body.first) || 1)
      const last = Math.max(first, Number(body.last) || first)
      const want = last - first + 1
      if (want > MAX_RENDER_PAGES) {
        throw fail('TOO_MANY_PAGES', `一次最多渲染 ${MAX_RENDER_PAGES} 页，请分批`)
      }
      const dpi = Number(body.dpi) || 150
      const quality = Number(body.quality) || 85
      const submitId = normSubmitId(body.submitId)
      const opts = { first, last, dpi, quality }
      const reuse = await jobs.findReusableJob(db, { openid, kind: 'render', fileID, submitId, opts })
      if (reuse) return send(200, { ok: true, jobId: reuse._id || reuse.id, dedup: true })
      // 提交时按声明页数扣额度：异步任务无法在完成时再向用户要授权
      const quotaDay = await checkQuota(openid, 'render', want)

      let jobId
      try {
        jobId = await jobs.createJob(db, {
          kind: 'render',
          openid,
          fileID,
          quotaDay,
          opts,
          submitId,
        })
      } catch (e) {
        // 2026-12-21：已扣额度但任务没建出来 → 退回本次额度
        await jobs.refundQuota(db, { openid, quotaDay })
        if (e && e.duplicateJobId) return send(200, { ok: true, jobId: e.duplicateJobId, dedup: true })
        throw e
      }
      worker.tick()
      return send(200, { ok: true, jobId })
    } catch (e) {
      const code = e.bizCode || 'RENDER_FAILED'
      const status =
        code === 'NO_OPENID' ? 401 : code === 'QUOTA_EXCEEDED' ? 429 : code === 'DISABLED' ? 403 : 400
      console.error('[render]', code, e.message)
      // quota 只有额度超限才有；客户端靠 remain / adLeft 决定提示哪种情况
      return send(status, { ok: false, code, message: e.message, quota: e.quota })
    }
  }

  /**
   * PDF 压缩（2026-12-12）
   * body: { fileID, mode?: 'optimize'|'standard'|'extreme', targetMB?: number }
   *   mode 与 targetMB 二选一：给了 targetMB 就按"不超过目标"自动选档（最多两轮）
   * 响应: { ok, jobId }（异步，和 /render 一致）
   */
  if (req.method === 'POST' && url === '/compress') {
    try {
      const body = await readBody(req)
      const fileID = String(body.fileID || '')
      assertTempFileID(fileID)
      await checkFlag('render')

      const targetMB = Number(body.targetMB) || 0
      const mode = String(body.mode || 'standard')
      if (targetMB <= 0 && !['optimize', 'standard', 'extreme'].includes(mode)) {
        throw fail('BAD_REQUEST', '不认识的压缩模式')
      }
      if (targetMB > 0 && (targetMB < 0.5 || targetMB > MAX_MB)) {
        throw fail('BAD_REQUEST', `目标大小需在 0.5–${MAX_MB} MB 之间`)
      }

      const submitId = normSubmitId(body.submitId)
      const opts = { mode, targetMB }
      const reuse = await jobs.findReusableJob(db, { openid, kind: 'compress', fileID, submitId, opts })
      if (reuse) return send(200, { ok: true, jobId: reuse._id || reuse.id, dedup: true })
      // 按次扣额度（与转图共用一个计数器）
      const quotaDay = await checkQuota(openid, 'compress', 1)

      let jobId
      try {
        jobId = await jobs.createJob(db, {
          kind: 'compress',
          openid,
          fileID,
          quotaDay,
          opts,
          submitId,
        })
      } catch (e) {
        // 2026-12-21：已扣额度但任务没建出来 → 退回本次额度
        await jobs.refundQuota(db, { openid, quotaDay })
        if (e && e.duplicateJobId) return send(200, { ok: true, jobId: e.duplicateJobId, dedup: true })
        throw e
      }
      worker.tick()
      return send(200, { ok: true, jobId })
    } catch (e) {
      const code = e.bizCode || 'COMPRESS_FAILED'
      const status =
        code === 'NO_OPENID' ? 401 : code === 'QUOTA_EXCEEDED' ? 429 : code === 'DISABLED' ? 403 : 400
      console.error('[compress]', code, e.message)
      return send(status, { ok: false, code, message: e.message, quota: e.quota })
    }
  }

  /**
   * 今日云端额度只读查询（2026-12-27；首页「支持作者」弹层点开时调一次）。
   * 响应：{ ok, day, used, limit, remain, adCount, adLeft, maxPerDay, nextDelta, waitMs, base, tiers }
   * 放身份闸门之后：没有 openid 无法定位当天额度行。
   */
  if (req.method === 'GET' && url === '/ad-quota') {
    try {
      const q = await getAdQuota(openid)
      return send(200, { ok: true, ...q })
    } catch (e) {
      const code = e.bizCode || 'TEMPORARILY_UNAVAILABLE'
      return send(code === 'NO_OPENID' ? 401 : code === 'TEMPORARILY_UNAVAILABLE' ? 503 : 400, {
        ok: false,
        code,
        message: e.message,
      })
    }
  }

  // 激励广告：客户端看完视频后调这里加额度。没有 openid 就没法记账，直接拒。
  if (req.method === 'POST' && url === '/ad-reward') {
    try {
      // 2026-12-30：requestId 幂等（老版本客户端不传也兼容，按无幂等处理）
      let requestId = ''
      try {
        const body = await readBody(req)
        requestId = String((body && body.requestId) || '')
      } catch {
        requestId = ''
      }
      const r = await grantAdBonus(openid, requestId)
      return send(200, { ok: true, ...r })
    } catch (e) {
      const code = e.bizCode || 'AD_FAILED'
      console.error('[ad]', code, e.message)
      return send(code === 'NO_OPENID' ? 401 : code === 'AD_LIMIT' || code === 'AD_TOO_FAST' ? 429 : 400, {
        ok: false,
        code,
        message: e.message,
        // 2026-12-27：AD_TOO_FAST 带上剩余等待毫秒，首页弹层据此显示「N 秒后可再支持」
        ...(e.adWaitMs ? { waitMs: Math.max(0, Math.round(e.adWaitMs)) } : {}),
      })
    }
  }

  if (req.method === 'GET' && url === '/job') {
    const q = (req.url || '').split('?')[1] || ''
    const id = new URLSearchParams(q).get('id') || ''
    if (!id) return send(400, { ok: false, code: 'BAD_REQUEST', message: '缺少 id' })
    // 2026-12-19：读库失败（503 可重试）与任务真的不存在（404）必须分开。
    // 都回 404 时客户端会当成「任务已过期」清掉 pending，瞬时数据库故障会吞掉结果。
    const found = await jobs.getJobResult(db, id)
    if (!found.ok) {
      if (found.reason === 'not_found') return send(404, { ok: false, code: 'NOT_FOUND' })
      return send(503, {
        ok: false,
        code: 'TEMPORARILY_UNAVAILABLE',
        message: '任务状态暂时读不到，请稍后重试',
      })
    }
    const job = found.job
    /**
     * 归属校验（2026-12-19 补）：`convert-out/` 等结果目录是「所有用户可读」，
     * 回包里的 pdfFileID/previewFileID 就是下载凭证。不校验 openid 时，只要知道
     * jobId（或从日志/他人设备拿到）就能读走别人的结果状态与 fileID。
     * 不匹配一律按 404 NOT_FOUND 回（不泄露任务是否存在），且客户端会当成过期清 pending。
     * 2026-12-27：全部业务请求已在入口统一要求非空 openid，任务创建时必带 openid；
     * 不再有 anonymous 兜底，任务缺 openid 或与请求人不匹配一律按不存在处理。
     */
    const owner = String(job.openid || '').trim()
    if (!owner || owner !== openid) return send(404, { ok: false, code: 'NOT_FOUND' })
    // 只回客户端需要的字段：不回 fileID 原文、不回 openid（那是读取凭证与身份）
    //
    // ⚠️ 这里的白名单是**唯一**把任务数据交给客户端的出口（2026-12-12 踩坑）：
    //    finishJob 把 previewFileID / sizeBefore / sizeAfter 写进了 DB，
    //    但这里只回了 pdfFileID，于是客户端拿到全 0——
    //    记录里「压缩前 — / 压缩后 —」、徽标显示「已完成」、封面也没有。
    //    和 readRecords 那次是同一类错误：写入侧加了字段，读取侧白名单没跟上。
    return send(200, {
      ok: true,
      status: job.status,
      kind: job.kind,
      pages: job.pages,
      files: job.files || [],
      pdfFileID: job.pdfFileID || '',
      previewFileID: job.previewFileID || '',
      sizeBefore: Number(job.sizeBefore) || 0,
      sizeAfter: Number(job.sizeAfter) || 0,
      /**
       * 这两个字段必须回（2026-12-15 补，交接包「未修 #4」）。
       * `exceeded` 决定「未达目标」徽标——缺了它，用户设 4MB 却压到 9MB，
       * 界面上看不出任何异常；`mode` 决定结果页写「/ebook」还是「/screen」档位。
       */
      exceeded: !!job.exceeded,
      mode: job.mode || '',
      removed: !!job.removed,
      // PDF转Word（2026-12-20）：docx 结果与扫描件/缓存标记，同样必须走白名单
      docxFileID: job.docxFileID || '',
      ocrUsed: !!job.ocrUsed,
      ocrSkipped: !!job.ocrSkipped,
      cacheHit: !!job.cacheHit,
      code: job.code || '',
      message: job.message || '',
    })
  }

  if (req.method === 'POST' && url === '/cancel') {
    try {
      const body = await readBody(req)
      // 传 openid 校验归属（2026-12-19）：不能取消别人的排队任务
      const r = await jobs.cancelJob(db, String(body.jobId || ''), openid)
      if (r.ok) return send(200, { ok: true })
      const status = r.code === 'TEMPORARILY_UNAVAILABLE' ? 503 : r.code === 'NOT_FOUND' ? 404 : 400
      return send(status, { ok: false, code: r.code })
    } catch (e) {
      return send(400, { ok: false, code: 'BAD_REQUEST', message: e.message })
    }
  }

  send(404, { ok: false, code: 'NOT_FOUND' })
})

SERVER.listen(PORT, async () => {
  // 启动日志与 /healthz 用同一个口径：轻镜像不能误打成 soffice（2026-12-19 修）
  const MODE_TEXT = ENABLE_CONVERT ? process.env.CONVERT_MODE || 'soffice' : 'render-only'
  console.log(
    `[cloud] listening on ${PORT}, version=${VERSION}, mode=${MODE_TEXT}, node=${process.version}, buildMark=${process.env.BUILD_MARK || '(未标记)'}`,
  )
  const gs = await gsVersion()
  GS_VERSION = gs
  console.log(`[cloud] ghostscript: ${gs || '(未安装，/render 会失败)'}`)
  if (ENABLE_CONVERT) {
    SOFFICE_VERSION = await sofficeVersion()
    console.log(`[cloud] libreoffice: ${SOFFICE_VERSION || '(未安装)'}`)
  }
  if (ENABLE_PDF2WORD) {
    // 远程引擎配置指纹（不打印密钥/前缀，只说配没配）：部署后先对一眼 /healthz 的 pdf2wordEngine
    console.log(
      `[cloud] pdf2word engine=${PDF2WORD_ENGINE} (configured=${PDF2WORD_ENGINE_RAW}, provider=${PDF2WORD_REMOTE_PROVIDER}, ` +
        `scope=${PDF2WORD_REMOTE_SCOPE}, requireTicket=${PDF2WORD_REMOTE_REQUIRE_TICKET}, cap=${PDF2WORD_REMOTE_DAILY_CAP}, ` +
        `keyConfigured=${PDF2WORD_HAS_KEY})`,
    )
    if (PDF2WORD_ENGINE_WANTED !== 'local' && PDF2WORD_ENGINE === 'local') {
      console.warn(
        `[cloud] PDF2WORD_ENGINE=${PDF2WORD_ENGINE_RAW} 已降级为 local：` +
          (PDF2WORD_HAS_KEY ? `provider=${PDF2WORD_REMOTE_PROVIDER} 不受支持` : '未配置 DUIHU_AK / DUIHU_SK'),
      )
    }
    const py = process.env.PDF2WORD_PYTHON || 'python3'
    execFile(
      py,
      ['-c', 'import importlib.metadata as m; print(m.version("pdf2docx"))'],
      { timeout: 20000 },
      (err, stdout) => {
        PDF2DOCX_VERSION = err ? '(未安装)' : String(stdout || '').trim() || '(未知)'
        console.log(`[cloud] pdf2docx: ${PDF2DOCX_VERSION} (python=${py})`)
      },
    )
  }
  // 容器重启后把卡在 running 的任务标失败，否则客户端会一直轮询
  // 2026-12-31：同时回收 queued 卡死任务，并在回收/过期清理时删残留源文件
  const reapOpts = { deleteFile: removeSource }
  await jobs.reapStale(db, undefined, undefined, reapOpts)
  /**
   * 定时清理（2026-12-08）：最小实例数设 1 之后容器常驻，启动那一次清理
   * 就只发生一次——过期任务记录会一直堆着。
   * 原来每 30 分钟跑一遍：真卡死的 running 要等 20 分钟阈值 + 最多 30 分钟周期
   * 才被判失败，记录页的待取回也跟着吊着。2026-12-16 改为**每 5 分钟**跑一遍
   * （单次一条 update + 一条 remove，成本可忽略；超时阈值 20 分钟不变）。
   */
  setInterval(() => {
    jobs.reapStale(db, undefined, undefined, reapOpts).catch(() => {})
  }, 5 * 60 * 1000)
  // 上次退出时留下的 queued 继续跑
  worker.tick()
})

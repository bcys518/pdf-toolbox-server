/**
 * 任务表 —— 异步化的核心
 * ==================================================================
 * 为什么必须异步：`callContainer` 的**整条链路**只有 15 秒（官方口径，不可调），
 * 而实测 18MB 文档要 25 秒、20 页渲染要 10–20 秒。同步模式必然超时。
 *
 * 状态机（一个集合同时存两种任务，用 kind 区分，终态记录 24 小时清理）：
 *   queued → running → done | failed
 *
 * 为什么用「条件更新」抢占而不是内存队列：
 *   最大副本数是 2，两个容器可能同时扫到同一条 queued。
 *   `where({_id, status:'queued'}).update({status:'running'})` 只有一个人能成功，
 *   失败的那个拿到 0 行更新，直接跳过——不需要分布式锁。
 */
const crypto = require('crypto')

const COLLECTION = 'convert_jobs'

function updatedCount(res) {
  // 云开发 Node SDK 不同版本返回形状不同：`{updated}` 或 `{stats:{updated}}`
  if (!res) return 0
  if (typeof res.updated === 'number') return res.updated
  if (res.stats && typeof res.stats.updated === 'number') return res.stats.updated
  return 0
}

/**
 * 同一 openid + submitId 的确定性任务 _id（2026-12-21 加）。
 * 并发兜底：两个同 submitId 请求同时通过 findReusableJob 时，
 * add 只会成功一个，另一个撞主键（见 createJob），不会建出两条任务。
 */
function submitJobId(openid, kind, submitId) {
  // 2026-12-27：不再接受 anonymous 兜底；调用方（createJob）已校验 openid 非空。
  const key = String(openid || '').trim()
  return (
    'sub_' +
    crypto
      .createHash('sha1')
      .update(`${key}\n${kind || ''}\n${submitId}`)
      .digest('hex')
      .slice(0, 28)
  )
}

function isDuplicateKeyError(e) {
  const msg = String((e && (e.message || e.errMsg)) || '')
  return /duplicate|E11000|already exist|已存在|重复/i.test(msg)
}

/** 建一条 queued 任务，返回 jobId */
async function createJob(db, fields) {
  // 2026-12-27：任务必须归属到一个真实 openid；空身份不再归一到 anonymous。
  const openid = String(fields.openid || '').trim()
  if (!openid || openid === 'anonymous') {
    const e = new Error('拿不到用户身份，请从小程序内打开')
    e.bizCode = 'NO_OPENID'
    throw e
  }
  const doc = {
    kind: fields.kind, // 'convert' | 'render'
    openid,
    fileID: fields.fileID,
    /**
     * 扣额度那天的北京时间日期（YYYY-MM-DD，2026-12-16 加）。
     * 任务失败退额度必须退回**扣的那一天**：23:59 提交、00:01 失败时，
     * 再按 refund 时刻算 todayKey() 会退到第二天（昨天不退、还可能扣今天）。
     */
    quotaDay: fields.quotaDay || '',
    /**
     * PDF转Word 的扣款方式（2026-12-20）：
     *   ''        = 老任务（convert/render/compress），退 convert_quota
     *   'free'    = 扣的是当天 1 次免费额度，退 pdf2word_quota.freeUsed
     *   'ticket'  = 扣的是一张广告解锁券，退券为可用（不返还已领的广告次数）
     * 必须随任务落库：失败时只能按当时扣的哪种额度原路退。
     */
    payKind: fields.payKind || '',
    ticketId: fields.ticketId || '',
    /**
     * PDF转Word 质量档预留字段（2026-12-27）：'hd'（缺省，允许走远程高保真）| 'standard'（强制本地）。
     * 首版不开放给用户，只作日后「用户手选档位」的预留；老任务/其他任务为空串。
     */
    quality: fields.quality || '',
    opts: fields.opts || {},
    /**
     * 客户端「一次点击」的幂等键（2026-12-20 加）。
     * 同一次点击内的冷启动自动重试会复用同一个 id；服务端按它去重，避免
     * 「提交已成功但响应超时」时再扣一次额度、再建一个没人领的任务。
     */
    submitId: fields.submitId || '',
    status: 'queued',
    createdAt: Date.now(),
    startedAt: 0,
    doneAt: 0,
    pages: null,
    files: [],
    pdfFileID: '',
    /** PDF转Word 的结果（2026-12-20）：docxFileID 取代 pdfFileID 交付，其余任务留空 */
    docxFileID: '',
    /** 缓存命中（同内容之前转过，直接复用结果，不消耗算力） */
    cacheHit: false,
    /** 扫描件是否走了 OCR（客户端据此提示"可能有错字，请校对"） */
    ocrUsed: false,
    /** 混合型本地文字版兜底时扫描页未识别（客户端据此提示"部分扫描页未识别"，2026-12-28） */
    ocrSkipped: false,
    code: '',
    message: '',
    /**
     * 是否已退过额度（2026-12-19）。
     * 同一个任务可能从两条路被收尾：worker catch（正常失败）与 reapStale/cancelJob
     * （容器被杀/排队取消）。用这个原子标记保证**最多只退一次**，否则极端情况下
     * 会把用户别的合法扣款也减掉。
     */
    refunded: false,
  }
  /**
   * 并发幂等兜底（2026-12-21）：带 submitId 时用确定性 _id。
   * 同 openid + submitId 只可能有一条任务文档；重复插入撞主键后读既有任务：
   * 仍在 queued/running/done → 抛 DUPLICATE_SUBMIT（路由退回本次扣的额度并返回原任务）；
   * 已 failed/cancelled（额度已退、重试应新建）→ 去掉固定 _id 改随机 _id 重建。
   */
  const fixedId = fields.submitId ? submitJobId(openid, fields.kind, fields.submitId) : ''
  if (fixedId) doc._id = fixedId
  try {
    const res = await db.collection(COLLECTION).add(doc)
    return res._id || res.id || fixedId
  } catch (e) {
    if (!fixedId || !isDuplicateKeyError(e)) throw e
    const found = await getJobResult(db, fixedId)
    if (!found.ok && found.reason !== 'not_found') throw e
    if (found.ok && found.job.status !== 'failed' && found.job.status !== 'cancelled') {
      const dup = new Error('duplicate submitId')
      dup.bizCode = 'DUPLICATE_SUBMIT'
      dup.duplicateJobId = fixedId
      throw dup
    }
    delete doc._id
    const res = await db.collection(COLLECTION).add(doc)
    return res._id || res.id
  }
}

/**
 * 提交幂等 / 短窗口去重（2026-12-20 加）。
 * ------------------------------------------------------------------
 * 为什么要它：最小实例 0 冷启动 60–80 秒，而 callContainer 整条链路只有 15 秒。
 * 客户端冷启动重试或用户看到「启动较慢，请再点一次」后重新提交时，前一次请求
 * 可能已经到达服务端并建了任务——不去重就会**重复扣额度**（PDF转Word 每天只有
 * 4 次：1 免费 + 3 次广告解锁）并留下一个没人领的任务。
 *
 * 两条复用规则：
 *  1) submitId 命中：同一次点击的重试（含自动重试）直接拿回原任务；
 *  2) 同 openid + kind + fileID + 同 opts，且 3 分钟内有 queued/running/done 的任务：
 *     用户手动再点一次也能拿回原任务（不再扣一次）。
 * failed/cancelled 不复用（失败已原路退额度，重试应当新建）。
 * 查询失败按「没有记录」处理，绝不挡正常提交。
 */
const REUSE_WINDOW_MS = 180000

function stableKey(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stableKey).join(',') + ']'
  return (
    '{' +
    Object.keys(v)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stableKey(v[k]))
      .join(',') +
    '}'
  )
}

function latestJob(rows) {
  return rows.reduce((a, b) =>
    Number(b.createdAt || 0) > Number(a.createdAt || 0) ? b : a,
  )
}

async function findReusableJob(db, opts) {
  const kind = opts.kind
  const fileID = opts.fileID
  const openid = opts.openid || ''
  const submitId = opts.submitId || ''
  const wantOpts = stableKey(opts.opts || {})
  const windowMs = Number(opts.windowMs) || REUSE_WINDOW_MS
  const now = Number(opts.now) || Date.now()
  const usable = (j) =>
    j && j.kind === kind && j.fileID === fileID && j.status !== 'failed' && j.status !== 'cancelled'
  try {
    if (submitId) {
      const snap = await db.collection(COLLECTION).where({ submitId, openid }).limit(20).get()
      const rows = ((snap && snap.data) || []).filter(usable)
      if (rows.length) return latestJob(rows)
    }
    if (openid) {
      const _ = db.command
      const snap = await db
        .collection(COLLECTION)
        .where({
          openid,
          kind,
          fileID,
          status: _.in(['queued', 'running', 'done']),
          createdAt: _.gt(now - windowMs),
        })
        .limit(20)
        .get()
      const rows = ((snap && snap.data) || []).filter(
        (j) => usable(j) && stableKey(j.opts || {}) === wantOpts,
      )
      if (rows.length) return latestJob(rows)
    }
  } catch (e) {
    console.warn('[jobs] 幂等查询失败，按无记录处理', e && e.message ? e.message : String(e))
  }
  return null
}

/**
 * 读任务并把「不存在」与「读库失败」分开（2026-12-19）。
 * ------------------------------------------------------------------
 * 原来 catch 一律返回 null，/job 于是统一回 404 NOT_FOUND；客户端 redeemPending
 * 看到 NOT_FOUND 会当成「任务已过期」直接清 pending——数据库瞬时读不利索时，
 * 用户一份本来成功、还能补领的结果会被永久清掉，且没有失败记录可查。
 * 现在：确实不存在 → reason='not_found'；异常 → reason='error'（路由回 5xx 可重试）。
 */
async function getJobResult(db, id) {
  try {
    const snap = await db.collection(COLLECTION).doc(id).get()
    // 2026-12-08：Node SDK 的 doc().get() 返回 { data: [ {...} ] }（**数组**），
    // 而小程序端返回 { data: {...} }（对象）。之前直接 return snap.data，
    // 拿到的就是数组 —— /job 接口读 job.status 永远是 undefined，
    // 客户端只能报「云端返回了未知状态」。claimNext 用的是 data[0]（对的），
    // 这里漏了。两种形态都兼容，防止 SDK 版本差异再咬一次。
    const row = snap && snap.data ? (Array.isArray(snap.data) ? snap.data[0] : snap.data) : null
    return row ? { ok: true, job: row } : { ok: false, reason: 'not_found' }
  } catch (e) {
    const msg = String((e && (e.message || e.errMsg)) || '')
    /**
     * 个别 SDK/环境对「文档不存在」会抛错而不是回空数组；按文案识别，仍算 not_found。
     * 2026-12-19 收紧：原来 `not exist` 太宽，`collection does not exist`（库级故障）
     * 也会被当成「任务不存在」→ 404 → 客户端清 pending、结果丢。
     * 现在必须提到 document/doc，且不能带 collection/database/network 等基础设施字样。
     */
    const infraLike = /collection|database|\bdb\b|network|timeout|timed out|permission|unauthor/i.test(msg)
    const docMissing =
      /DOCUMENT_NOT_EXIST/i.test(msg) ||
      // 「not found」单独出现（SDK 对缺失文档的常见文案）；infraLike 已排除 collection/database
      /not ?found/i.test(msg) ||
      /\b(document|doc)\b[^\n]{0,40}\b(not exist|does not exist|missing)\b/i.test(msg)
    if (docMissing && !infraLike) {
      return { ok: false, reason: 'not_found' }
    }
    console.warn('[jobs] 读取任务失败', id, msg)
    return { ok: false, reason: 'error', message: msg }
  }
}

/** 读一条任务；不存在或读取失败均返回 null（需要区分请用 getJobResult） */
async function getJob(db, id) {
  const r = await getJobResult(db, id)
  return r.ok ? r.job : null
}

/**
 * 抢一条 queued（拿不到返回 null）。
 * @param {string|string[]} [kind] 只抢这些类型；不传则抢任意（单服务部署时用）
 *
 * 为什么要按 kind 分：拆成「渲染轻镜像」与「转换重镜像」两个服务后，
 * 两边共用一个任务表。不过滤的话渲染服务会抢到 convert 任务——
 * 而它的镜像里根本没有 LibreOffice，任务必然失败。
 *
 * 2026-12-14 修正：这个参数一直是**死代码**（`createWorker` 收了 kind 却没人传），
 * 于是 `pdf2img` 与 `office2pdf` 都在抢全部任务。转换任务一旦被轻镜像抢到，
 * 用户拿到的是「这个服务不提供格式转换」，而额度已经扣了。
 * 现在支持数组：轻镜像要同时接 render 与 compress 两种，单值表达不了。
 */
async function claimNext(db, kind) {
  let snap
  try {
    const cond = { status: 'queued' }
    if (Array.isArray(kind)) {
      if (kind.length === 1) cond.kind = kind[0]
      else if (kind.length > 1) cond.kind = db.command.in(kind)
      // 空数组 = 这个服务不处理任何任务，直接返回，别去扫全表
      else return null
    } else if (kind) {
      cond.kind = kind
    }
    snap = await db.collection(COLLECTION).where(cond).orderBy('createdAt', 'asc').limit(1).get()
  } catch (e) {
    console.warn('[jobs] 扫描队列失败', e.message)
    return null
  }
  const job = snap && snap.data && snap.data[0]
  if (!job) return null
  try {
    const res = await db
      .collection(COLLECTION)
      .where({ _id: job._id, status: 'queued' })
      .update({ status: 'running', startedAt: Date.now() })
    if (updatedCount(res) < 1) return null // 被别的副本抢走了
    job.status = 'running'
    return job
  } catch (e) {
    console.warn('[jobs] 抢占失败', e.message)
    return null
  }
}

async function finishJob(db, id, patch) {
  try {
    await db
      .collection(COLLECTION)
      .doc(id)
      .update({ status: 'done', doneAt: Date.now(), ...patch })
  } catch (e) {
    console.warn('[jobs] 收尾写入失败', e.message)
  }
}

async function failJob(db, id, code, message) {
  try {
    await db
      .collection(COLLECTION)
      .doc(id)
      .update({ status: 'failed', doneAt: Date.now(), code: code || 'FAILED', message: message || '' })
    return true
  } catch (e) {
    console.warn('[jobs] 失败写入失败', e.message)
    return false
  }
}

/**
 * 直接按扣款日退一次 convert_quota（2026-12-21 新增）。
 * 用于「额度已扣、但任务没建出来」的提交失败路径（createJob 抛错 / 并发撞主键）：
 * 那时还没有任务文档，无法走 refundJobQuota 的 refunded 幂等标记。
 * 与 refundJobQuota 同一口径：按 quotaDay 退、count > 0 防负数。
 */
async function refundQuota(db, opts) {
  // 2026-12-27：不再退到 anonymous；缺 openid 直接跳过（正常任务均带 openid）。
  const key = String((opts && opts.openid) || '').trim()
  if (!key || key === 'anonymous') {
    console.warn('[quota] 退额度缺少 openid，跳过')
    return false
  }
  const day = (opts && opts.quotaDay) || todayKey()
  try {
    const res = await db
      .collection('convert_quota')
      .where({ openid: key, day, count: db.command.gt(0) })
      .update({ count: db.command.inc(-1) })
    return updatedCount(res) > 0
  } catch (e) {
    console.warn('[quota] 退额度失败', e.message)
    return false
  }
}

/**
 * 退一次额度（按任务扣款日，防负数），并保证同一任务最多退一次（2026-12-19）。
 * ------------------------------------------------------------------
 * 以前退额度只写在 server.js 三个 run* 的 catch 里：
 *   · reapStale 把容器被杀/超时卡死的 running 标失败 → 不退；
 *   · cancelJob 把排队任务取消 → 不退。
 * 用户什么都没拿到，每天 10 次却白少一次。
 * 现在系统收尾与 worker catch 都走这里；先用 job.refunded 原子占坑，再减 count，
 * 避免两个副本同时 reap 或「先被 reap、worker 后抛错」时退两次（会把别的扣款减掉）。
 */
async function refundJobQuota(db, job) {
  if (!job || !job._id) return false
  // 2026-12-27：任务缺 openid 无法归属额度，不标记 refunded、不退款，留给人工核对。
  const openid = String(job.openid || '').trim()
  if (!openid || openid === 'anonymous') {
    console.warn('[quota] 任务缺少 openid，跳过退款', job._id)
    return false
  }
  try {
    // neq(true) 兼容上线前创建的旧任务（没有 refunded 字段）
    const claim = await db
      .collection(COLLECTION)
      .where({ _id: job._id, refunded: db.command.neq(true) })
      .update({ refunded: true })
    if (updatedCount(claim) < 1) return false // 已经退过
  } catch (e) {
    console.warn('[quota] 标记退款失败', job._id, e.message)
    return false
  }
  const quotaDay = job.quotaDay || todayKey()
  /**
   * PDF转Word 独立额度（2026-12-20）：按任务提交时记下的 payKind 原路退，
   * 绝不碰 convert_quota（否则会退掉用户别的转换次数）。
   */
  if (job.payKind === 'free' || job.payKind === 'ticket') {
    try {
      await require('./pdf2word-quota').refund(db, {
        payKind: job.payKind,
        ticketId: job.ticketId || '',
        openid,
        quotaDay,
      })
    } catch (e) {
      console.warn('[quota] PDF转Word 退额度失败', e.message)
    }
    return true
  }
  await refundQuota(db, { openid, quotaDay })
  return true
}

/**
 * 取消：只对还没开始的任务有效（running 的没法中断 LibreOffice / gs）。
 * @param openid 传了就校验任务归属（2026-12-19）：只允许本人取消；
 *   不匹配按「不存在」返回，不向调用方泄露任务是否存在。
 *   不传（内部调用/旧测试）则跳过归属校验。
 */
async function cancelJob(db, id, openid) {
  const found = await getJobResult(db, id)
  if (!found.ok) return { ok: false, code: found.reason === 'not_found' ? 'NOT_FOUND' : 'TEMPORARILY_UNAVAILABLE' }
  const job = found.job
  // 2026-12-27：不再把空 openid 归一成 anonymous；任务缺归属一律按不存在处理。
  const owner = String(job.openid || '').trim()
  if (!owner || owner === 'anonymous') return { ok: false, code: 'NOT_FOUND' }
  if (openid !== undefined && owner !== String(openid || '').trim()) {
    return { ok: false, code: 'NOT_FOUND' }
  }
  if (job.status !== 'queued') return { ok: false, code: 'NOT_CANCELLABLE', status: job.status }
  const res = await db
    .collection(COLLECTION)
    .where({ _id: id, status: 'queued' })
    .update({ status: 'failed', code: 'CANCELLED', message: '已取消', doneAt: Date.now() })
  if (updatedCount(res) > 0) {
    // 排队取消：还没开始跑，额度必须退回（2026-12-19 补）
    await refundJobQuota(db, job)
    return { ok: true }
  }
  return { ok: false, code: 'NOT_CANCELLABLE' }
}

/**
 * 启动时把「卡住的 running」标失败。
 * 容器被杀（缩容、OOM、重新部署）时任务会永远停在 running，客户端会一直轮询。
 * 原来是 5 分钟（正常的转换/渲染都在 60 秒内完成）。2026-12-12 改 10 分钟：
 * 「指定目标大小」要跑两轮 gs（单轮上限 120 秒），5 分钟会把**还在正常跑**的任务判死。
 * 判定过紧的代价是误杀 + 用户看到「失败」其实文件马上就出来了。
 *
 * 2026-12-15 再放宽到 **20 分钟**：服务端 gsTimeout 现在按页数放宽
 * （`180s + (pages-30)*2s`，上限 540s/轮，见 server.js）。
 * 2026-12-16 修正：目标大小模式有 3 个候选轮次（est → est-24 → 36dpi），
 * 不能按「两轮 540×2」算；compressor.js 已把整段目标模式的总时长封顶
 * **16 分钟**（TARGET_TOTAL_BUDGET_MS）。再加下载、封面渲染（≤60s）、上传，
 * 最坏约 18 分钟 → 20 分钟仍留 ~2 分钟余量。
 * 判定只发生在 reapStale 周期里，不会更早；server.js 每 5 分钟扫一次。
 */
/** queued 超过 10 分钟仍未开跑：视为卡死（worker 类型没包含该任务/实例异常），回收并退额度 */
const QUEUED_STALE_MS = 10 * 60 * 1000

async function deleteJobSource(opts, job) {
  const fid = job && job.fileID
  if (!fid || typeof fid !== 'string' || fid.indexOf('cloud://') !== 0) return
  if (!opts || typeof opts.deleteFile !== 'function') return
  try {
    await opts.deleteFile(fid)
  } catch (e) {
    console.warn('[jobs] 回收任务删除源文件失败', job && job._id, e && e.message)
  }
}

async function reapStale(db, staleMs = 20 * 60 * 1000, maxAgeMs = 24 * 3600 * 1000, opts = {}) {
  const now = Date.now()
  try {
    const snap = await db.collection(COLLECTION).where({ status: 'running' }).limit(20).get()
    for (const job of (snap && snap.data) || []) {
      if (job.startedAt && now - job.startedAt > staleMs) {
        // 先把任务标失败，再退额度（2026-12-19）：容器被杀/缩容时任务永远 running，
        // 客户端等不到结果，而额度在提交时已经扣了——不退等于白扣一次。
        const marked = await failJob(db, job._id, 'TIMEOUT', '处理超时，请重试')
        if (marked) {
          await refundJobQuota(db, job)
          // 2026-12-31：回收时同时删源文件（原先只标失败，temp/ 里的源文件要等生命周期）
          await deleteJobSource(opts, job)
        }
      }
    }
  } catch (e) {
    console.warn('[jobs] 清理僵死任务失败', e.message)
  }

  // 2026-12-31：queued 卡死回收（例如镜像能力开关漏配，任务一直排队到 20 分钟超时才被当 running 处理）
  try {
    const _ = db.command
    const qSnap = await db
      .collection(COLLECTION)
      .where({ status: 'queued', createdAt: _.lt(now - QUEUED_STALE_MS) })
      .limit(20)
      .get()
    for (const job of (qSnap && qSnap.data) || []) {
      const marked = await failJob(db, job._id, 'TIMEOUT', '排队超时，请重试')
      if (marked) {
        await refundJobQuota(db, job)
        await deleteJobSource(opts, job)
      }
    }
  } catch (e) {
    console.warn('[jobs] 清理卡死排队任务失败', e.message)
  }

  /**
   * 顺带清理过期任务记录（2026-12-08）。
   * 与 render-out/ 的 1 天生命周期对齐：结果图 1 天后被 COS 删掉，
   * 任务记录留着就是一条指向不存在文件的死链，还会让集合无限膨胀。
   * 只删终态（done/failed/cancelled），排队中和跑着的绝不动。
   * 2026-12-31：删记录前先删残留源文件（每批 100，避免一次删太多）。
   */
  try {
    const _ = db.command
    const cutoff = now - maxAgeMs
    const oldSnap = await db
      .collection(COLLECTION)
      .where({ status: _.in(['done', 'failed', 'cancelled']), createdAt: _.lt(cutoff) })
      .limit(100)
      .get()
    const old = (oldSnap && oldSnap.data) || []
    if (old.length) {
      for (const job of old) await deleteJobSource(opts, job)
      const ids = old.map((j) => j._id).filter(Boolean)
      const res = await db.collection(COLLECTION).where({ _id: _.in(ids) }).remove()
      if (res && res.deleted) console.log(`[jobs] 清理过期任务记录 ${res.deleted} 条`)
    }
  } catch (e) {
    console.warn('[jobs] 清理过期任务记录失败', e.message)
  }
}

/**
 * worker：单实例串行跑（MAX_CONCURRENT 由调用方控制）。
 * 不用 setInterval 轮询——提交后与启动时各踢一脚就够了：
 * 队列里要么没活（踢一脚就退出），要么排着（while 一直跑到空）。
 *
 * @param kinds 只抢这些类型（见 claimNext）。**必须由调用方按镜像能力显式传**：
 *   轻镜像 pdf2img → ['render','compress']；重镜像 office2pdf → ['convert']。
 *   不传 = 抢全部，两个服务会互相偷任务（2026-12-14 前的实际状态）。
 */
function createWorker({ db, runJob, log, kinds, kind }) {
  // kind 是旧名，保留兼容；kinds 优先
  const filter = kinds || kind
  let ticking = false
  async function tick() {
    if (ticking) return
    ticking = true
    try {
      for (;;) {
        const job = await claimNext(db, filter)
        if (!job) break
        log && log(`[job] 开始 ${job.kind} ${job._id}`)
        const t0 = Date.now()
        try {
          await runJob(job)
          log && log(`[job] 完成 ${job.kind} ${job._id} 用时 ${Date.now() - t0}ms`)
        } catch (e) {
          // 2026-12-15：原来只写库不打日志，日志里永远只有「开始」，
          // 出问题时只能翻数据库。现在把失败码与原因一起打出来。
          const code = e.bizCode || 'FAILED'
          log && log(`[job] 失败 ${job.kind} ${job._id} ${code} ${e.message || ''}`)
          const marked = await failJob(db, job._id, code, e.message)
          // run* 的 catch 已退款时这里被 refunded 标记挡住；只有 run* 自身没兜住的
          // 异常（如建临时目录失败）才会在这里补退（2026-12-19）
          if (marked) await refundJobQuota(db, job)
        }
      }
    } finally {
      ticking = false
    }
  }
  return { tick }
}

/**
 * 「今天」是哪天 —— 北京时间的自然日（2026-12-13）。
 * 先加 8 小时再取日期，才是真正的 0 点重置；直接 toISOString() 是 UTC，
 * 要等到北京时间早上 8 点才换日。
 * 放在 jobs.js 而不是 server.js：server.js 是入口、没有 exports，测试拿不到。
 */
function todayKey(now) {
  return new Date((now || Date.now()) + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

module.exports = {
  todayKey,
  COLLECTION,
  createJob,
  findReusableJob,
  getJob,
  getJobResult,
  claimNext,
  finishJob,
  failJob,
  refundQuota,
  refundJobQuota,
  submitJobId,
  cancelJob,
  reapStale,
  createWorker,
}

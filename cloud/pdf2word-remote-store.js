/**
 * PDF转Word 远程（度慧）名额 / 统计 / 缓存键 / 管理令牌（2026-12-27）
 * =====================================================================
 * 为什么不写在 server.js 里：server.js 是入口（listen + 连数据库），没法在
 * 本地单测里 require；把纯逻辑拆出来，用内存 DB 就能直接验证预留/释放/并发/统计。
 *
 * 集合 pdf2word_remote_quota：**每天一条** _id = 'r:YYYY-MM-DD'（北京时间自然日）：
 *   { _id, count, remoteOk, remoteFail, fallback, localOk, createdAt, updatedAt }
 *   - count      当日已预留的远程名额（预留 +1，未真正调远程时 -1，失败/超时不退）
 *   - remoteOk   远程转换成功次数（对账口径：应≈云市场实际扣次）
 *   - remoteFail 尝试远程但失败/超时/结果无效
 *   - fallback   远程失败后回退本地的次数
 *   - localOk    本地引擎成功次数（含远程失败回退本地成功）
 *
 * 设计依据：docs/方案-PDF转Word-第三方引擎接入.md §2.4 / §4.3 / §4.4。
 */
const crypto = require('crypto')

const REMOTE_COL = 'pdf2word_remote_quota'
const CACHE_TAG_LOCAL = 'local:v1'

function updatedCount(res) {
  if (!res) return 0
  if (typeof res.updated === 'number') return res.updated
  if (res.stats && typeof res.stats.updated === 'number') return res.stats.updated
  return 0
}

/** 北京时间自然日 YYYY-MM-DD（与 jobs.todayKey 同口径） */
function dayKey(now) {
  return new Date((now || Date.now()) + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** 最近 n 天（含今天）的 _id 列表（升序）；n 限制 1..90 */
function recentDayIds(days, now) {
  const n = Math.max(1, Math.min(90, Math.floor(Number(days) || 30)))
  const base = now || Date.now()
  const ids = []
  for (let i = n - 1; i >= 0; i -= 1) ids.push('r:' + dayKey(base - i * 86400000))
  return { ids, count: n }
}

/** 缓存引擎标记：local -> 'local:v1'；remote -> '<provider>:v1'（首版 duhui） */
function cacheTag(engine, provider) {
  if (engine === 'remote') return String(provider || 'duhui') + ':v1'
  return CACHE_TAG_LOCAL
}

/**
 * 带引擎标记的缓存键：sha256(tag + '\0' + buf)
 * 旧的无 tag 键（sha256(buf)）不再写也不再读，最长 12 小时自然过期，不迁移——
 * 避免换引擎后命中另一引擎的旧草稿（比如度慧文字型结果被本地/反之复用）。
 */
function cacheHash(tag, buf) {
  return crypto
    .createHash('sha256')
    .update(String(tag))
    .update('\0')
    .update(buf)
    .digest('hex')
}

/** 常量时间比较管理令牌（先各自 sha256 再 timingSafeEqual，长度不同也不提前返回） */
function tokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false
  const a = crypto.createHash('sha256').update(provided).digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

/** 管理令牌校验结果：'ok' | 'closed'（未配令牌=接口关闭）| 'denied' */
function checkAdminToken(provided, expected) {
  if (!expected) return 'closed'
  return tokenEqual(String(provided || ''), expected) ? 'ok' : 'denied'
}

/**
 * 原子预留 1 个远程名额：count < cap 才 +1（条件更新防并发超发）。
 * 文档不存在时先 add（确定性 _id 靠主键防并发建重），add 撞主键说明别人刚建好 → 再试一次条件更新。
 * 任何异常都返回 { ok:false }（fail-closed：拿不到名额就回退本地，绝不「宁可放行」）。
 * 返回 { ok, dayKey, reason }；reason: cap0 | full | db
 */
async function reserveSlot(db, opts) {
  const cap = Number(opts && opts.cap)
  const day = (opts && opts.dayKey) || dayKey(opts && opts.now)
  if (!Number.isFinite(cap) || cap <= 0) return { ok: false, dayKey: day, reason: 'cap0' }
  const _id = 'r:' + day
  let lastReason = 'full'
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const col = db.collection(REMOTE_COL)
      const cmd = db.command
      const res = await col
        .where({ _id, count: cmd.lt(cap) })
        .update({ count: cmd.inc(1), updatedAt: Date.now() })
      if (updatedCount(res) > 0) return { ok: true, dayKey: day }
    } catch (e) {
      return { ok: false, dayKey: day, reason: 'db' }
    }
    // 条件更新 0 行：要么文档还不存在，要么已满
    try {
      await db.collection(REMOTE_COL).add({
        _id,
        count: 1,
        remoteOk: 0,
        remoteFail: 0,
        fallback: 0,
        localOk: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      return { ok: true, dayKey: day }
    } catch (e) {
      lastReason = 'full' // 主键冲突（并发建好/已满）或数据库异常：下一轮再试条件更新，失败则 fail-closed
    }
  }
  return { ok: false, dayKey: day, reason: lastReason }
}

/** 释放 1 个名额（只在「预留了但最终没调远程」时调；count > 0 防减成负数） */
async function releaseSlot(db, day, now) {
  const dayStr = day || dayKey(now)
  try {
    const cmd = db.command
    await db
      .collection(REMOTE_COL)
      .where({ _id: 'r:' + dayStr, count: cmd.gt(0) })
      .update({ count: cmd.inc(-1), updatedAt: Date.now() })
    return true
  } catch (e) {
    return false
  }
}

/**
 * 按 Python 报告累计当日统计（失败不影响主流程）。
 * - remote_attempted 且 remote_ok      → remoteOk +1
 * - remote_attempted 且 !remote_ok     → remoteFail +1（fallback 再 +1）
 * - ok 且 engine_used=local            → localOk +1（含远程失败回退本地成功）
 * 报告缺失（超时/崩溃）不要调用本函数，也不释放名额（保守计入上限）。
 */
async function recordOutcome(db, day, report) {
  if (!report || typeof report !== 'object') return false
  const dayStr = day || dayKey()
  const inc = {}
  if (report.remote_attempted) {
    if (report.remote_ok) inc.remoteOk = 1
    else inc.remoteFail = 1
    if (report.fallback) inc.fallback = 1
  }
  if (report.ok && report.engine_used !== 'remote') inc.localOk = 1
  if (!Object.keys(inc).length) return false
  const patch = { updatedAt: Date.now() }
  for (const k of Object.keys(inc)) patch[k] = db.command.inc(inc[k])
  try {
    const res = await db.collection(REMOTE_COL).where({ _id: 'r:' + dayStr }).update(patch)
    return updatedCount(res) > 0
  } catch (e) {
    return false
  }
}

/**
 * 近 N 天用量汇总（/pdf2word/stats 的数据体）。
 * 返回 { ok, windowDays, cap, unitCost, generatedAt, days:[...], totals:{...} }；
 * 只读，不含任何用户标识与密钥。estCost = remoteOk × unitCost（预估，对账以云市场为准）。
 */
async function buildStats(db, opts) {
  const o = opts || {}
  const now = Number(o.now) || Date.now()
  const cap = Number(o.cap) || 0
  const unitCost = Number(o.unitCost) || 0
  const { ids, count } = recentDayIds(o.days, now)
  let rows = []
  try {
    const snap = await db.collection(REMOTE_COL).where({ _id: db.command.in(ids) }).get()
    rows = (snap && snap.data) || []
  } catch (e) {
    rows = []
  }
  const byId = {}
  for (const r of rows) if (r && r._id) byId[r._id] = r
  const round4 = (x) => Math.round(x * 10000) / 10000
  const days = ids.map((_id) => {
    const r = byId[_id] || {}
    const remoteOk = Number(r.remoteOk || 0)
    return {
      day: _id.slice(2),
      count: Number(r.count || 0),
      cap,
      remoteOk,
      remoteFail: Number(r.remoteFail || 0),
      fallback: Number(r.fallback || 0),
      localOk: Number(r.localOk || 0),
      estCost: round4(remoteOk * unitCost),
    }
  })
  const totals = { count: 0, remoteOk: 0, remoteFail: 0, fallback: 0, localOk: 0, estCost: 0 }
  for (const d of days) {
    totals.count += d.count
    totals.remoteOk += d.remoteOk
    totals.remoteFail += d.remoteFail
    totals.fallback += d.fallback
    totals.localOk += d.localOk
  }
  totals.estCost = round4(totals.remoteOk * unitCost)
  return {
    ok: true,
    windowDays: count,
    cap,
    unitCost,
    generatedAt: new Date(now).toISOString(),
    days,
    totals,
  }
}

module.exports = {
  REMOTE_COL,
  CACHE_TAG_LOCAL,
  dayKey,
  recentDayIds,
  cacheTag,
  cacheHash,
  tokenEqual,
  checkAdminToken,
  reserveSlot,
  releaseSlot,
  recordOutcome,
  buildStats,
}

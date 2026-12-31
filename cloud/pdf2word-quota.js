/**
 * PDF转Word · 独立额度 / 广告解锁券 / 服务端验证（2026-12-20）
 * ==================================================================
 * 为什么单独一份而不用现有 `checkQuota`（convert_quota）：
 *   用户确认的规则是「PDF转Word 独立额度，不占用其他转换的每日次数」——
 *   每天 1 次免费 + 最多 3 次激励广告解锁 = 4 次/天，失败/取消退券或退免费次，
 *   且绝不读写 `convert_quota`（现有 9 种转换/压缩/转图的 10 次额度与它无关）。
 *
 * 集合（都应由控制台设为「仅服务端可读写」）：
 *   pdf2word_quota      `_id = openid + ':' + 北京日期`；
 *                       `{ openid, day, freeUsed, adClaimed, adLastAt, tickets:[{id,status,createdAt,expiresAt}], updatedAt }`
 *   pdf2word_ad_events  `_id = requestId`（也是 ticketId、SSV 的 customData）；
 *                       `{ openid, kind:'claim'|'ssv', ticketId, createdAt, expiresAt, consumed, consumedAt, transactionId, verified, verifiedAt }`
 *
 * 并发安全靠「条件更新 + 影响行数」而不是事务（和 jobs.js 同一套写法）：
 *   · 免费次：`where({_id, freeUsed: n}).update({freeUsed: n+1})`，抢到（updated=1）才算扣成功
 *   · 广告券：`where({_id, adClaimed: n}).update({adClaimed: n+1, ...})`，抢到才发券
 *   · 券核销：`where({_id: ticketId, consumed: neq(true)}).update({consumed: true})`，单次生效
 * 每一步失败都重新读一遍行再重试，最多 3 轮；仍抢不到按额度超限/冲突处理。
 */
const crypto = require('crypto')

const QUOTA_COL = 'pdf2word_quota'
const EVENT_COL = 'pdf2word_ad_events'
/** 解锁券默认有效期：60 分钟（2026-12-30 从 15 分钟放宽）；与 server.js / adReward handler 的 ticketTtlMs 同口径（smoke 守卫） */
const DEFAULT_TICKET_TTL_MS = 60 * 60 * 1000

function updatedCount(res) {
  if (!res) return 0
  if (typeof res.updated === 'number') return res.updated
  if (res.stats && typeof res.stats.updated === 'number') return res.stats.updated
  return 0
}

function bizError(code, message, quota) {
  const e = new Error(message || code)
  e.bizCode = code
  if (quota) e.quota = quota
  return e
}

/**
 * openid 必填（2026-12-20）：空 openid 不再归一成 anonymous。
 * 否则所有匿名调用共用一份免费额度，且 /job 两侧都归一成 anonymous，结果谁都能读。
 * 路由层已校验；这里兜底，防止以后新增调用点漏校验。
 */
function requireOpenid(openid) {
  const key = String(openid || '')
  if (!key) throw bizError('NO_OPENID', '拿不到用户身份，请从小程序内打开')
  return key
}

/** 北京时间自然日（与 jobs.todayKey 同口径：先加 8 小时再取日期） */
function dayKey(now) {
  return new Date((now || Date.now()) + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function rowId(openid, day) {
  return `${openid || 'anonymous'}:${day}`
}

/** 云数据库 Node SDK 对 where().get() 的回包可能是数组，也可能是对象 */
async function readOne(db, col, id) {
  const snap = await db.collection(col).where({ _id: id }).get()
  const data = snap && snap.data
  if (!data) return null
  return Array.isArray(data) ? data[0] || null : data
}

function normalizeTickets(row) {
  if (!row || !Array.isArray(row.tickets)) return []
  return row.tickets.filter((t) => t && typeof t === 'object' && t.id)
}

function ticketAlive(ticket, now) {
  return !!ticket && ticket.status === 'owned' && Number(ticket.expiresAt || 0) > now
}

/** 2026-12-31：全局日领券上限（防刷兜底）。全局计数放在同一集合的 `global:<day>` 文档里，按天重置。 */
async function readGlobalClaimed(db, day) {
  const g = await readOne(db, QUOTA_COL, 'global:' + day)
  return g ? Number(g.adClaimed || 0) : 0
}

async function bumpGlobalClaimed(db, day, now) {
  const id = 'global:' + day
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const g = await readOne(db, QUOTA_COL, id)
      if (g) {
        const n = Number(g.adClaimed || 0)
        const r = await db.collection(QUOTA_COL).where({ _id: id, adClaimed: n }).update({ adClaimed: n + 1, updatedAt: now })
        if (updatedCount(r) > 0) return true
      } else {
        await db.collection(QUOTA_COL).add({ _id: id, global: true, day, adClaimed: 1, updatedAt: now })
        return true
      }
    } catch (e) {
      /* 并发冲突重试；最终失败只少记一次（上限是软熔断） */
    }
  }
  return false
}

/**
 * 读当天额度状态。
 * @returns {{day:string, freeLeft:number, adLeft:number, tickets:Array}}
 */
async function getQuota(db, openid, cfg, now) {
  const t = now || Date.now()
  const day = dayKey(t)
  const key = requireOpenid(openid)
  const row = await readOne(db, QUOTA_COL, rowId(key, day))
  const freeUsed = row ? Number(row.freeUsed || 0) : 0
  const adClaimed = row ? Number(row.adClaimed || 0) : 0
  const tickets = normalizeTickets(row).filter((x) => ticketAlive(x, t))
  return {
    day,
    freeLeft: Math.max(0, Number(cfg.freePerDay || 0) - freeUsed),
    adLeft: Math.max(0, Number(cfg.adPerDay || 0) - adClaimed),
    tickets,
  }
}

function exceededError(state, cfg) {
  const total = Number(cfg.freePerDay || 0) + Number(cfg.adPerDay || 0)
  const message = state.adLeft > 0
    ? `今日免费次数已用完，可看广告解锁本次（今日还剩 ${state.adLeft} 次）`
    : `今天的 ${total} 次已用完（${cfg.freePerDay} 次免费 + ${cfg.adPerDay} 次广告），明天 0 点重置`
  return bizError('QUOTA_EXCEEDED', message, {
    used: total - state.freeLeft - state.adLeft,
    limit: total,
    remain: 0,
    need: 1,
    adLeft: state.adLeft,
    freeLeft: state.freeLeft,
  })
}

/**
 * 领取一张广告解锁券（用户在客户端看完激励视频后调用）。
 * 幂等：同一 requestId 重复调用返回同一张券，不会重复扣广告次数。
 * 间隔 ≥ minGapMs、每日 ≤ adPerDay；券 ttl 默认 60 分钟（1 小时，2026-12-30 从 15 分钟放宽），不跨天累计。
 */
async function claimAdTicket(db, openid, requestId, cfg, now) {
  const t = now || Date.now()
  const key = requireOpenid(openid)
  const day = dayKey(t)
  const id = rowId(key, day)
  const adPerDay = Number(cfg.adPerDay || 0)
  if (adPerDay <= 0) throw bizError('AD_LIMIT', '今天没有可用的广告解锁次数')
  if (!requestId || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) {
    throw bizError('BAD_REQUEST', '缺少有效的请求编号')
  }
  const ttl = Number(cfg.ticketTtlMs || DEFAULT_TICKET_TTL_MS)

  // 幂等：这个 requestId 已经发过券（事件文档就是发券记录）
  const existingEvent = await readOne(db, EVENT_COL, requestId)
  if (existingEvent) {
    if (String(existingEvent.openid || '') !== key) throw bizError('AD_REPLAY', '这个请求编号已被使用')
    const st = await getQuota(db, key, cfg, t)
    return {
      ticketId: String(existingEvent.ticketId || requestId),
      adLeft: st.adLeft,
      expiresAt: Number(existingEvent.expiresAt || 0),
      replayed: true,
    }
  }

  // 2026-12-31：全局日领券上限（防刷兜底；0 = 关闭）。先软检查，发券成功后再自增计数。
  const globalAdPerDay = Number(cfg.globalAdPerDay || 0)
  if (globalAdPerDay > 0) {
    const usedToday = await readGlobalClaimed(db, day)
    if (usedToday >= globalAdPerDay) throw bizError('AD_GLOBAL_LIMIT', '今天的领取名额已满，请明天再试')
  }

  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const row = await readOne(db, QUOTA_COL, id)
      const adClaimed = row ? Number(row.adClaimed || 0) : 0
      if (adClaimed >= adPerDay) throw bizError('AD_LIMIT', '今天的广告次数已用完，明天 0 点恢复')
      const lastAt = row ? Number(row.adLastAt || 0) : 0
      const minGapMs = Number(cfg.minGapMs || 30000)
      if (lastAt && t - lastAt < minGapMs) {
        // 2026-12-27：与 /ad-reward 同口径，把剩余等待毫秒带给客户端做倒计时
        const fastErr = bizError('AD_TOO_FAST', '刚领过一次，请稍后再试')
        fastErr.adWaitMs = minGapMs - (t - lastAt)
        throw fastErr
      }
      const ticket = { id: requestId, status: 'owned', createdAt: t, expiresAt: t + ttl }
      const keep = normalizeTickets(row).filter((x) => ticketAlive(x, t))
      if (row) {
        const res = await db
          .collection(QUOTA_COL)
          .where({ _id: id, adClaimed })
          .update({
            adClaimed: adClaimed + 1,
            adLastAt: t,
            tickets: keep.concat([ticket]),
            updatedAt: t,
          })
        if (updatedCount(res) < 1) continue // 并发抢走了，重读再试
      } else {
        try {
          await db.collection(QUOTA_COL).add({
            _id: id,
            openid: key,
            day,
            freeUsed: 0,
            adClaimed: 1,
            adLastAt: t,
            tickets: [ticket],
            updatedAt: t,
          })
        } catch (e) {
          // 并发下别人先建了当天记录 → 重读再走条件更新
          console.warn('[pdf2word-quota] 新建当天额度记录冲突，重试', e.message)
          continue
        }
      }
      // 事件文档：发券凭证 + 核销状态 + SSV 对账位（同一 requestId 一条）。
      // 2026-12-29：事件文档是券的唯一凭证（consumeQuota 按它核销）——写入失败必须把
      // 刚扣的 adClaimed 与券从额度行回滚，再抛可重试错误；否则用户看完广告只拿到一张
      // 「额度行里有、却核销不了」的幽灵券。客户端会用同一 requestId 重试（幂等）。
      const rollback = async () => {
        try {
          if (row) {
            await db
              .collection(QUOTA_COL)
              .where({ _id: id, adClaimed: adClaimed + 1 })
              .update({ adClaimed, adLastAt: lastAt, tickets: keep, updatedAt: Date.now() })
          } else {
            await db
              .collection(QUOTA_COL)
              .where({ _id: id, adClaimed: 1 })
              .update({ adClaimed: 0, adLastAt: 0, tickets: [], updatedAt: Date.now() })
          }
        } catch (e2) {
          console.warn('[pdf2word-quota] 回滚领券额度失败', e2.message)
        }
      }
      try {
        await db.collection(EVENT_COL).add({
          _id: requestId,
          openid: key,
          kind: 'claim',
          ticketId: requestId,
          createdAt: t,
          expiresAt: t + ttl,
          consumed: false,
          transactionId: '',
          verified: false,
        })
      } catch (e) {
        // 同一 requestId 的并发重复进入：已有事件 → 本次的额度加回滚掉，按幂等返回（不重复扣次）
        const again = await readOne(db, EVENT_COL, requestId).catch(() => null)
        if (again) {
          await rollback()
          if (String(again.openid || '') !== key) {
            throw bizError('AD_REPLAY', '这个请求编号已被使用')
          }
          const st = await getQuota(db, key, cfg, t)
          return {
            ticketId: String(again.ticketId || requestId),
            adLeft: st.adLeft,
            expiresAt: Number(again.expiresAt || 0),
            replayed: true,
          }
        }
        await rollback()
        console.warn('[pdf2word-quota] 写发券事件失败，已回滚本次额度', e.message)
        throw bizError('AD_RETRYABLE', '领取失败，请稍后再试')
      }
      if (globalAdPerDay > 0) await bumpGlobalClaimed(db, day, t)
      return { ticketId: requestId, adLeft: Math.max(0, adPerDay - adClaimed - 1), expiresAt: t + ttl }
    } catch (e) {
      if (e.bizCode) throw e
      lastErr = e
      console.warn('[pdf2word-quota] 领券失败，重试', e.message)
    }
  }
  throw lastErr || bizError('AD_FAILED', '领取失败，请稍后再试')
}

/**
 * 提交任务时原子消耗：优先用 ticketId（广告券），没有券就用当天免费次数。
 * 返回 `{ payKind: 'free'|'ticket', ticketId?, day }`；都不可用抛 QUOTA_EXCEEDED。
 */
async function consumeQuota(db, openid, ticketId, cfg, now) {
  const t = now || Date.now()
  const key = requireOpenid(openid)
  const day = dayKey(t)
  const id = rowId(key, day)
  const freePerDay = Number(cfg.freePerDay || 0)

  if (ticketId) {
    const ev = await readOne(db, EVENT_COL, ticketId)
    if (ev && String(ev.openid || '') !== key) throw bizError('TICKET_INVALID', '这张解锁券不属于当前用户')
    if (ev) {
      if (ev.consumed === true) throw bizError('TICKET_USED', '这次解锁已经用过了，请重新获取')
      if (Number(ev.expiresAt || 0) <= t) {
        // 2026-12-30：过期券抛专属错误 TICKET_EXPIRED（不再静默落到免费次/额度超限）——
        // 用户带着「已解锁」提示条点开始却看到「请重新解锁」或悄悄少了免费次，更难解释；
        // 客户端收到后清掉本地 pendingTicketId 并重新同步额度（免费次还在则按钮自动恢复可用）。
        throw bizError('TICKET_EXPIRED', '这次解锁已过期（超过 1 小时），请重新解锁')
      }
      const res = await db
        .collection(EVENT_COL)
        .where({ _id: ticketId, consumed: db.command.neq(true) })
        .update({ consumed: true, consumedAt: t, quotaDay: day })
      if (updatedCount(res) > 0) {
        // 券列表状态只是显示用（真正凭证是事件文档的 consumed），失败不影响额度
        try {
          const row = await readOne(db, QUOTA_COL, id)
          if (row) {
            const tickets = normalizeTickets(row).map((x) =>
              x.id === ticketId ? { ...x, status: 'used', usedAt: t } : x,
            )
            await db.collection(QUOTA_COL).where({ _id: id }).update({ tickets, updatedAt: t })
          }
        } catch (e) {
          console.warn('[pdf2word-quota] 更新券状态失败', e.message)
        }
        return { payKind: 'ticket', ticketId, day }
      }
      // 另一个并发请求刚核销了同一张券
      throw bizError('TICKET_USED', '这次解锁已经用过了，请重新获取')
    }
    // 券不存在（旧/无效 id）：如果当天免费次数还在可以兜底，否则额度超限
  }

  // 免费次数
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await readOne(db, QUOTA_COL, id)
    const freeUsed = row ? Number(row.freeUsed || 0) : 0
    if (freeUsed >= freePerDay) {
      const state = await getQuota(db, key, cfg, t)
      throw exceededError(state, cfg)
    }
    if (row) {
      const res = await db
        .collection(QUOTA_COL)
        .where({ _id: id, freeUsed })
        .update({ freeUsed: freeUsed + 1, updatedAt: t })
      if (updatedCount(res) > 0) return { payKind: 'free', day }
    } else {
      try {
        await db.collection(QUOTA_COL).add({
          _id: id,
          openid: key,
          day,
          freeUsed: 1,
          adClaimed: 0,
          adLastAt: 0,
          tickets: [],
          updatedAt: t,
        })
        return { payKind: 'free', day }
      } catch (e) {
        console.warn('[pdf2word-quota] 新建免费记录冲突，重试', e.message)
      }
    }
  }
  const state = await getQuota(db, key, cfg, t)
  throw exceededError(state, cfg)
}

/**
 * 退回一次消耗（失败 / 取消 / 超时 / 缓存命中按配置退）：
 *   · free   → 当天 freeUsed - 1（不会减到负数）
 *   · ticket → 券恢复可用（consumed=false + status=owned），并**把有效期重算为 now + ttl**
 *              （2026-12-30：原来沿用领取时的 expiresAt，临到期提交失败退回的券可能已过期，
 *               等于白丢一次解锁；重算后失败/取消总能拿回一张满期券）
 *              不返还已领取的广告次数。
 * 调用方负责幂等（jobs.refundJobQuota 用任务上的 refunded 标记占坑）。
 */
async function refund(db, pay, now, cfg) {
  if (!pay || !pay.payKind) return false
  const t = now || Date.now()
  const key = pay.openid || 'anonymous'
  const day = pay.quotaDay || dayKey(t)
  const ttl = Number((cfg && cfg.ticketTtlMs) || DEFAULT_TICKET_TTL_MS)
  try {
    if (pay.payKind === 'ticket' && pay.ticketId) {
      const nextExpiresAt = t + ttl
      const res = await db
        .collection(EVENT_COL)
        .where({ _id: pay.ticketId, consumed: true })
        .update({ consumed: false, refundedAt: t, expiresAt: nextExpiresAt })
      const refunded = updatedCount(res) > 0
      if (refunded) {
        // 券列表状态恢复：有效期已重算，即使原券已过期也要恢复显示并带上新的 expiresAt。
        // 2026-12-30：核销后若又领过新券，旧券可能已被从当天行 tickets 列表里剪掉；跨 0 点退券时
        // 原券也不在今天行里。getQuota 只读今天行的 tickets → 这里直接按「今天」补回列表
        // （有就原地改，没有就追加；今天行不存在则补一行只含这张券的记录），保证客户端能重新拿到券 id。
        try {
          const targetDay = dayKey(t)
          const targetId = rowId(key, targetDay)
          const ticket = { id: pay.ticketId, status: 'owned', createdAt: t, expiresAt: nextExpiresAt }
          const targetRow = await readOne(db, QUOTA_COL, targetId)
          if (targetRow) {
            const list = normalizeTickets(targetRow)
            const has = list.some((x) => x.id === pay.ticketId)
            const tickets = has
              ? list.map((x) =>
                  x.id === pay.ticketId ? { ...x, status: 'owned', usedAt: 0, expiresAt: nextExpiresAt } : x,
                )
              : list.concat([ticket])
            await db.collection(QUOTA_COL).where({ _id: targetId }).update({ tickets, updatedAt: t })
          } else {
            await db.collection(QUOTA_COL).add({
              _id: targetId,
              openid: key,
              day: targetDay,
              freeUsed: 0,
              adClaimed: 0,
              adLastAt: 0,
              tickets: [ticket],
              updatedAt: t,
            })
          }
        } catch (e) {
          console.warn('[pdf2word-quota] 恢复券显示状态失败', e.message)
        }
      }
      return refunded
    }
    if (pay.payKind === 'free') {
      const res = await db
        .collection(QUOTA_COL)
        .where({ _id: rowId(key, day), freeUsed: db.command.gt(0) })
        .update({ freeUsed: db.command.inc(-1), updatedAt: t })
      return updatedCount(res) > 0
    }
  } catch (e) {
    console.warn('[pdf2word-quota] 退款失败', e.message)
  }
  return false
}

// ---------- 激励广告服务端验证（SSV，默认关闭，按官方指引配置） ----------

/** 签名：sha256(sort(token, timestamp, nonce[, encrypt]) 拼接) 的十六进制 */
function ssvSignature(token, timestamp, nonce, encrypt) {
  const arr = [String(token || ''), String(timestamp || ''), String(nonce || '')]
  if (encrypt) arr.push(String(encrypt))
  arr.sort()
  return crypto.createHash('sha256').update(arr.join('')).digest('hex')
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  if (x.length !== y.length || !x.length) return false
  try {
    return crypto.timingSafeEqual(x, y)
  } catch {
    return false
  }
}

function verifySsvSignature(token, timestamp, nonce, signature, encrypt) {
  if (!token || !signature) return false
  return safeEqual(ssvSignature(token, timestamp, nonce, encrypt), String(signature).toLowerCase())
}

/**
 * 解密 SSV 回调密文。
 * 官方口径：EncodingAESKey + '=' 做 Base64 解出 32 字节 AESKey，IV 取 key 前 16 字节；
 * AES-256-CBC + PKCS7；明文可能是 JSON 本身，也可能是「16 字节随机 + 4 字节长度 + 消息 + appid」。
 * 两种都兼容，解不出就抛错（路由回 is_valid:false，微信会重试）。
 */
function decryptSsv(aesKeyBase64, encryptBase64) {
  const key = Buffer.from(String(aesKeyBase64 || '') + '=', 'base64')
  if (key.length !== 32) throw new Error('EncodingAESKey 长度不是 32 字节')
  const iv = key.slice(0, 16)
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv)
  decipher.setAutoPadding(false)
  let plain = Buffer.concat([decipher.update(Buffer.from(String(encryptBase64 || ''), 'base64')), decipher.final()])
  // 去 PKCS7 填充
  const pad = plain.length ? plain[plain.length - 1] : 0
  if (pad > 0 && pad <= 32 && pad <= plain.length) plain = plain.slice(0, plain.length - pad)
  const text = plain.toString('utf8').replace(/^\uFEFF/, '')
  if (text.trim().charAt(0) === '{') return text
  // 官方消息体：random(16) + msg_len(4, 网络序) + msg + appid
  if (plain.length >= 20) {
    const len = plain.readUInt32BE(16)
    if (len > 0 && 20 + len <= plain.length) return plain.slice(20, 20 + len).toString('utf8')
  }
  return text
}

/** SSV 核销（幂等：同一 transactionId 只记一次；事件不存在时补一条 ssv 记录，不发明券） */
async function recordSsvEvent(db, info, now) {
  const t = now || Date.now()
  const requestId = String(info.requestId || '')
  const transactionId = String(info.transactionId || '')
  if (!requestId) return false
  try {
    const ev = await readOne(db, EVENT_COL, requestId)
    if (ev) {
      if (ev.verified === true && (!transactionId || ev.transactionId === transactionId)) return false
      const res = await db
        .collection(EVENT_COL)
        .where({ _id: requestId, verified: db.command.neq(true) })
        .update({ verified: true, verifiedAt: t, transactionId, ssvOpenid: String(info.openid || '') })
      if (updatedCount(res) > 0) return true
      // 已是 verified 但换了 transactionId：只留日志，不改写（防重复重放）
      return false
    }
    await db.collection(EVENT_COL).add({
      _id: requestId,
      openid: String(info.openid || ''),
      kind: 'ssv',
      ticketId: requestId,
      createdAt: t,
      consumed: false,
      transactionId,
      verified: true,
      verifiedAt: t,
    })
    return true
  } catch (e) {
    console.warn('[pdf2word-quota] 记录 SSV 核销失败', e.message)
    return false
  }
}

module.exports = {
  QUOTA_COL,
  EVENT_COL,
  DEFAULT_TICKET_TTL_MS,
  dayKey,
  getQuota,
  claimAdTicket,
  consumeQuota,
  refund,
  ssvSignature,
  verifySsvSignature,
  decryptSsv,
  recordSsvEvent,
}

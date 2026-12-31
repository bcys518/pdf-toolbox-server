/**
 * 本地自测：任务状态机（jobs.js）
 * ==================================================================
 * 为什么要有它：这套代码在真实容器里跑之前，唯一能本地验证的就是「状态机对不对」。
 * 云开发 SDK 和 Ghostscript 都在容器里，本地没有——所以这里用内存版 db 顶替，
 * 把「排队 → 抢占 → 完成/失败/取消/僵死回收」这五条路各走一遍。
 *
 * 跑法：node cloud/selftest.js
 */
const assert = require('assert')
const jobs = require('./jobs')

// ---------- 内存版云开发数据库（只实现 jobs.js 用到的那几个方法） ----------
function createMemDb() {
  const store = new Map()
  let seq = 0
  /**
   * 查询指令（2026-12-14 加）：claimNext 支持数组后会用 `db.command.in` 过滤
   * 多种任务类型，reapStale 的过期清理用 `db.command.lt`。不实现这两个，
   * 相关的两条路径在本地永远跑不到，只能等真机——那是最难查的一类。
   */
  const command = {
    in: (arr) => ({ __op: 'in', arr }),
    lt: (v) => ({ __op: 'lt', v }),
    gt: (v) => ({ __op: 'gt', v }),
    neq: (v) => ({ __op: 'neq', v }),
    inc: (v) => ({ __op: 'inc', v }),
  }
  const match = (doc, cond) =>
    Object.keys(cond).every((k) => {
      const c = cond[k]
      if (c && typeof c === 'object' && c.__op === 'in') return c.arr.indexOf(doc[k]) > -1
      if (c && typeof c === 'object' && c.__op === 'lt') return Number(doc[k]) < Number(c.v)
      if (c && typeof c === 'object' && c.__op === 'gt') return Number(doc[k]) > Number(c.v)
      if (c && typeof c === 'object' && c.__op === 'neq') return doc[k] !== c.v
      return doc[k] === c
    })
  const applyPatch = (doc, patch) => {
    const next = { ...doc }
    for (const k of Object.keys(patch)) {
      const v = patch[k]
      if (v && typeof v === 'object' && v.__op === 'inc') next[k] = Number(next[k] || 0) + Number(v.v)
      else next[k] = v
    }
    return next
  }

  function collection() {
    return {
      add(doc) {
        seq += 1
        // 2026-12-20：pdf2word-quota 依赖调用方指定的 `_id`（openid:day / requestId），
        // 云数据库里 add 带 _id 是合法的、重复会报错；内存版必须同样对待，
        // 否则幂等/事件文档路径在本地根本测不到。
        const _id = doc && doc._id != null ? String(doc._id) : 'id' + seq
        if (store.has(_id)) return Promise.reject(new Error('duplicate _id: ' + _id))
        store.set(_id, { ...doc, _id })
        return Promise.resolve({ _id })
      },
      doc(id) {
        return {
          get: () => (store.has(id) ? Promise.resolve({ data: { ...store.get(id) } }) : Promise.reject(new Error('not found'))),
          update: (patch) => {
            if (!store.has(id)) return Promise.reject(new Error('not found'))
            store.set(id, applyPatch(store.get(id), patch))
            return Promise.resolve({ updated: 1 })
          },
        }
      },
      where(cond) {
        const api = {
          orderBy: () => api,
          limit: () => api,
          get: () => Promise.resolve({ data: [...store.values()].filter((d) => match(d, cond)).map((d) => ({ ...d })) }),
          update: (patch) => {
            const hits = [...store.values()].filter((d) => match(d, cond))
            hits.forEach((d) => store.set(d._id, applyPatch(d, patch)))
            return Promise.resolve({ updated: hits.length })
          },
          remove: () => {
            const hits = [...store.values()].filter((d) => match(d, cond))
            hits.forEach((d) => store.delete(d._id))
            return Promise.resolve({ deleted: hits.length })
          },
        }
        return api
      },
    }
  }
  return { collection, command, _store: store }
}

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log('  PASS  ' + name)
  } catch (e) {
    fail += 1
    console.log('  FAIL  ' + name + ' → ' + e.message)
  }
}
async function acheck(name, fn) {
  try {
    await fn()
    pass += 1
    console.log('  PASS  ' + name)
  } catch (e) {
    fail += 1
    console.log('  FAIL  ' + name + ' → ' + e.message)
  }
}

async function main() {
  console.log('任务状态机自测')

  const db = createMemDb()

  // ① 建任务 → queued
  const id = await jobs.createJob(db, { kind: 'render', openid: 'o1', fileID: 'cloud://x/temp/a.pdf', opts: { first: 1, last: 3 } })
  const j0 = await jobs.getJob(db, id)
  check('新建任务默认 queued 且带 kind', () => {
    assert.strictEqual(j0.status, 'queued')
    assert.strictEqual(j0.kind, 'render')
    assert.deepStrictEqual(j0.files, [])
  })

  // ② 抢占 → running
  const claimed = await jobs.claimNext(db)
  check('claimNext 抢到任务并置 running', () => {
    assert.ok(claimed && claimed._id === id)
    assert.strictEqual(claimed.status, 'running')
  })

  // ③ 再抢 → 拿不到（关键：两个副本不会跑同一个任务）
  const again = await jobs.claimNext(db)
  check('已被抢占的任务不会被第二个 worker 抢到', () => {
    assert.strictEqual(again, null)
  })

  // ④ 完成
  await jobs.finishJob(db, id, { files: [{ fileID: 'cloud://x/render-out/p1.jpg', page: 1 }], pages: 1 })
  const j1 = await jobs.getJob(db, id)
  check('finishJob 置 done 并写入结果', () => {
    assert.strictEqual(j1.status, 'done')
    assert.strictEqual(j1.pages, 1)
    assert.strictEqual(j1.files.length, 1)
    assert.ok(j1.doneAt > 0)
  })

  // ⑤ 失败
  const id2 = await jobs.createJob(db, { kind: 'convert', openid: 'o1', fileID: 'cloud://x/temp/b.docx' })
  await jobs.claimNext(db)
  await jobs.failJob(db, id2, 'ENCRYPTED', '有密码')
  const j2 = await jobs.getJob(db, id2)
  check('failJob 置 failed 并保留 code/message', () => {
    assert.strictEqual(j2.status, 'failed')
    assert.strictEqual(j2.code, 'ENCRYPTED')
    assert.strictEqual(j2.message, '有密码')
  })

  // ⑥ 取消：queued 可取消，running 不可
  const id3 = await jobs.createJob(db, { kind: 'render', openid: 'o1', fileID: 'cloud://x/temp/c.pdf' })
  const rc = await jobs.cancelJob(db, id3)
  const j3 = await jobs.getJob(db, id3)
  check('queued 任务可取消（标 failed + CANCELLED）', () => {
    assert.strictEqual(rc.ok, true)
    assert.strictEqual(j3.status, 'failed')
    assert.strictEqual(j3.code, 'CANCELLED')
  })

  const id4 = await jobs.createJob(db, { kind: 'render', openid: 'o1', fileID: 'cloud://x/temp/d.pdf' })
  await jobs.claimNext(db) // 抢走 → running
  const rc2 = await jobs.cancelJob(db, id4)
  check('running 任务不可取消（gs/LibreOffice 中断不了）', () => {
    assert.strictEqual(rc2.ok, false)
    assert.strictEqual(rc2.code, 'NOT_CANCELLABLE')
  })

  // ⑥b 换日边界（2026-12-13 加）：必须按**北京时间** 0 点换，不是 UTC 0 点。
  // 原来直接用 toISOString()，实际是北京早上 8 点才重置，用户白丢 8 小时额度。
  check('额度按北京时间 0 点换日（不是 UTC 0 点）', () => {
    const { todayKey } = jobs
    // 北京 2026-12-12 23:59:59 = UTC 15:59:59
    assert.strictEqual(todayKey(Date.UTC(2026, 11, 12, 15, 59, 59)), '2026-12-12')
    // 北京 2026-12-13 00:00:01 = UTC 16:00:01
    assert.strictEqual(todayKey(Date.UTC(2026, 11, 12, 16, 0, 1)), '2026-12-13')
    // 北京 2026-12-12 00:00:01 = UTC 2026-12-11 16:00:01
    assert.strictEqual(todayKey(Date.UTC(2026, 11, 11, 16, 0, 1)), '2026-12-12')
    // 北京 2026-12-12 07:59:59 = UTC 2026-12-11 23:59:59 → 仍是 12-12（UTC 还是 11 号）
    assert.strictEqual(todayKey(Date.UTC(2026, 11, 11, 23, 59, 59)), '2026-12-12')
  })

  // ⑦ 僵死回收：running 超过阈值 → failed TIMEOUT
  const id5 = await jobs.createJob(db, { kind: 'render', openid: 'o1', fileID: 'cloud://x/temp/e.pdf' })
  await jobs.claimNext(db)
  // 阈值 2026-12-15 放宽到 20 分钟；2026-12-16 目标大小模式 3 轮在 compressor 里
  // 合计封顶 16 分钟（+ 封面等 < 20 分钟）。这里造 21 分钟前的任务，确保越过阈值
  await db.collection('convert_jobs').doc(id5).update({ startedAt: Date.now() - 21 * 60 * 1000 })
  await jobs.reapStale(db)
  const j5 = await jobs.getJob(db, id5)
  check('僵死的 running 会被回收成 failed TIMEOUT', () => {
    assert.strictEqual(j5.status, 'failed')
    assert.strictEqual(j5.code, 'TIMEOUT')
  })

  // ⑦b 回收/取消退额度（2026-12-19）：容器被杀/超时与排队取消都不能白扣次数，
  // 且同一任务只能退一次（worker catch 与 reap 可能先后到，并发 reap 也只有一个生效）。
  {
    const dbQ = createMemDb()
    const qid = await jobs.createJob(dbQ, {
      kind: 'convert', openid: 'oq', fileID: 'cloud://x/temp/r.docx', quotaDay: '2026-12-19',
    })
    await dbQ.collection('convert_quota').add({ openid: 'oq', day: '2026-12-19', count: 2 })
    await jobs.claimNext(dbQ)
    await dbQ.collection('convert_jobs').doc(qid).update({ startedAt: Date.now() - 21 * 60 * 1000 })
    await jobs.reapStale(dbQ)
    const jq = await jobs.getJob(dbQ, qid)
    const qrow = [...dbQ._store.values()].find((d) => d.day === '2026-12-19')
    check('僵死任务回收：标 failed TIMEOUT 且按 quotaDay 退一次额度', () => {
      assert.strictEqual(jq.status, 'failed')
      assert.strictEqual(jq.code, 'TIMEOUT')
      assert.strictEqual(qrow.count, 1, '扣 2 次里的这一次没退：count=' + qrow.count)
      assert.strictEqual(jq.refunded, true, '没写退款标记，重复收尾会退两次')
    })
    const againRefund = await jobs.refundJobQuota(dbQ, jq)
    check('同一任务重复退款被挡住（不会把用户别的扣款减掉）', () => {
      assert.strictEqual(againRefund, false, '第二次退款居然成功了')
      assert.strictEqual(qrow.count, 1, '额度被退了两次：count=' + qrow.count)
    })
  }

  {
    const dbC = createMemDb()
    const cid = await jobs.createJob(dbC, {
      kind: 'convert', openid: 'oc', fileID: 'cloud://x/temp/c.docx', quotaDay: '2026-12-19',
    })
    await dbC.collection('convert_quota').add({ openid: 'oc', day: '2026-12-19', count: 1 })
    const rcQ = await jobs.cancelJob(dbC, cid)
    const crow = [...dbC._store.values()].find((d) => d.day === '2026-12-19')
    check('取消 queued 任务：退额度（以前取消不退，用户白少一次）', () => {
      assert.strictEqual(rcQ.ok, true)
      assert.strictEqual(crow.count, 0, '取消后没退额度：count=' + crow.count)
    })
  }

  // ⑦d 取消校验任务归属（2026-12-19）：不能凭 jobId 取消别人的排队任务
  {
    const dbO = createMemDb()
    const oid = await jobs.createJob(dbO, {
      kind: 'convert', openid: 'owner-a', fileID: 'cloud://x/temp/o.docx', quotaDay: '2026-12-19',
    })
    const rWrong = await jobs.cancelJob(dbO, oid, 'owner-b')
    const jWrong = await jobs.getJob(dbO, oid)
    check('取消任务校验归属：别人的 openid 返回 NOT_FOUND 且任务仍 queued', () => {
      assert.strictEqual(rWrong.ok, false)
      assert.strictEqual(rWrong.code, 'NOT_FOUND')
      assert.strictEqual(jWrong.status, 'queued')
    })
    const rRight = await jobs.cancelJob(dbO, oid, 'owner-a')
    const jRight = await jobs.getJob(dbO, oid)
    check('取消任务校验归属：本人 openid 可以取消', () => {
      assert.strictEqual(rRight.ok, true)
      assert.strictEqual(jRight.status, 'failed')
      assert.strictEqual(jRight.code, 'CANCELLED')
    })
  }

  // ⑦c 读任务区分「不存在」与「读库失败」（2026-12-19）
  {
    const dbN = createMemDb()
    const miss = await jobs.getJobResult(dbN, 'no-such-job')
    check('getJobResult：任务不存在 → not_found（客户端才能判过期）', () => {
      assert.strictEqual(miss.ok, false)
      assert.strictEqual(miss.reason, 'not_found')
    })
    const brokenDb = {
      collection: () => ({ doc: () => ({ get: () => Promise.reject(new Error('ETIMEDOUT')) }) }),
    }
    const err = await jobs.getJobResult(brokenDb, 'x')
    check('getJobResult：读库异常 → error（不能伪装成 404 让客户端清 pending）', () => {
      assert.strictEqual(err.ok, false)
      assert.notStrictEqual(err.reason, 'not_found')
      assert.strictEqual(err.reason, 'error')
    })
    // 2026-12-19 收紧：collection / database 级错误不能被当成「任务不存在」
    const collErr = {
      collection: () => ({ doc: () => ({ get: () => Promise.reject(new Error('collection does not exist')) }) }),
    }
    const ce = await jobs.getJobResult(collErr, 'x')
    check('getJobResult：collection 级错误 → error（不是 not_found）', () => {
      assert.strictEqual(ce.ok, false)
      assert.strictEqual(ce.reason, 'error')
    })
    const docErr = {
      collection: () => ({ doc: () => ({ get: () => Promise.reject(new Error('DOCUMENT_NOT_EXIST')) }) }),
    }
    const de = await jobs.getJobResult(docErr, 'x')
    check('getJobResult：DOCUMENT_NOT_EXIST → not_found', () => {
      assert.strictEqual(de.ok, false)
      assert.strictEqual(de.reason, 'not_found')
    })
  }

  // ⑧ worker：连续跑完队列里的全部任务
  const db2 = createMemDb()
  const ran = []
  const logs2 = []
  const w = jobs.createWorker({
    db: db2,
    log: (m) => logs2.push(m),
    runJob: async (job) => {
      ran.push(job._id)
      await jobs.finishJob(db2, job._id, { pages: 1 })
    },
  })
  await jobs.createJob(db2, { kind: 'render', openid: 'o', fileID: 'cloud://x/temp/1.pdf' })
  await jobs.createJob(db2, { kind: 'render', openid: 'o', fileID: 'cloud://x/temp/2.pdf' })
  await w.tick()
  await acheck('worker 一次 tick 跑完队列里所有任务', async () => {
    assert.strictEqual(ran.length, 2)
    const all = [...db2._store.values()]
    assert.ok(all.every((d) => d.status === 'done'))
  })
  await acheck('worker 记录任务开始与完成日志（不再只有「开始」）', async () => {
    assert.ok(logs2.some((m) => m.indexOf('[job] 完成 render') === 0), '缺少完成日志：' + JSON.stringify(logs2))
  })

  // ⑨b 按能力领任务（2026-12-14）：两个服务共用一张表，轻镜像**不能**碰 convert。
  // 这条是查出来的真 bug 的回归守卫：过滤有效之前，任何一次转图都会顺手抢走
  // 排队的转换任务，然后在没有 LibreOffice 的镜像里失败，额度却已经扣了。
  const db4 = createMemDb()
  const cId = await jobs.createJob(db4, { kind: 'convert', openid: 'o', fileID: 'cloud://x/temp/w.docx' })
  const rId = await jobs.createJob(db4, { kind: 'render', openid: 'o', fileID: 'cloud://x/temp/w.pdf' })
  const xId = await jobs.createJob(db4, { kind: 'compress', openid: 'o', fileID: 'cloud://x/temp/x.pdf' })
  const light1 = await jobs.claimNext(db4, ['render', 'compress'])
  const light2 = await jobs.claimNext(db4, ['render', 'compress'])
  const light3 = await jobs.claimNext(db4, ['render', 'compress'])
  const heavy = await jobs.claimNext(db4, ['convert'])
  await acheck('按能力领任务：轻镜像不碰 convert，重镜像只领 convert', async () => {
    assert.ok(light1 && light1.kind === 'render', '轻镜像第一个应领到 render')
    assert.ok(light2 && light2.kind === 'compress', '轻镜像还要能领 compress（少一个就有功能永远排队）')
    assert.strictEqual(light3, null, '转/压都领完了，轻镜像不能去领 convert')
    assert.ok(heavy && heavy._id === cId, 'convert 任务必须留给重镜像')
    assert.ok(rId && xId, '前置条件：三条任务都已建好')
  })

  // ⑨c 空数组 = 这个服务不处理任何任务，直接返回 null（避免退化成"抢全部"）
  await acheck('空 kind 数组不会退化成抢全部任务', async () => {
    const db5 = createMemDb()
    await jobs.createJob(db5, { kind: 'convert', openid: 'o', fileID: 'cloud://x/temp/y.docx' })
    // 队列里**确实有**任务，才证明"返回 null"是过滤生效，而不是恰好没活
    assert.strictEqual(await jobs.claimNext(db5, []), null)
  })

  // ⑨ worker：任务抛错 → 标 failed，不中断队列
  const db3 = createMemDb()
  const logs3 = []
  const w3 = jobs.createWorker({
    db: db3,
    log: (m) => logs3.push(m),
    runJob: async () => {
      const e = new Error('渲染失败')
      e.bizCode = 'RENDER_FAILED'
      throw e
    },
  })
  const f1 = await jobs.createJob(db3, { kind: 'render', openid: 'o', fileID: 'cloud://x/temp/3.pdf' })
  await w3.tick()
  const jf = await jobs.getJob(db3, f1)
  check('worker 捕获任务异常并标 failed（不影响后续任务）', () => {
    assert.strictEqual(jf.status, 'failed')
    assert.strictEqual(jf.code, 'RENDER_FAILED')
  })
  check('worker 失败时打日志（带失败码与原因，不再静默吞掉）', () => {
    assert.ok(
      logs3.some((m) => m.indexOf('[job] 失败 render') === 0 && m.indexOf('RENDER_FAILED') > -1 && m.indexOf('渲染失败') > -1),
      '缺少失败日志：' + JSON.stringify(logs3),
    )
  })

  // ⑩ run* 自己都没兜住的异常（如建临时目录失败）由 worker 补退额度（2026-12-19）
  {
    const dbW = createMemDb()
    await dbW.collection('convert_quota').add({ openid: 'ow', day: '2026-12-19', count: 1 })
    await jobs.createJob(dbW, {
      kind: 'convert', openid: 'ow', fileID: 'cloud://x/temp/u.docx', quotaDay: '2026-12-19',
    })
    const wQ = jobs.createWorker({
      db: dbW,
      log: () => {},
      runJob: async () => {
        throw new Error('建临时目录失败')
      },
    })
    await wQ.tick()
    const wrow = [...dbW._store.values()].find((d) => d.day === '2026-12-19')
    check('worker 捕获 run* 未兜住的异常时也补退额度', () => {
      assert.strictEqual(wrow.count, 0, '额度没退：count=' + wrow.count)
    })
  }

  // ⑩b 并发幂等 / 建任务失败退款（2026-12-21）
  {
    const dbD = createMemDb()
    const sId = await jobs.createJob(dbD, {
      kind: 'convert', openid: 'od', fileID: 'cloud://x/temp/d.docx', submitId: 'submit-dupe-0001',
    })
    await acheck('提交幂等：带 submitId 的任务使用确定性 _id', async () => {
      assert.strictEqual(sId, jobs.submitJobId('od', 'convert', 'submit-dupe-0001'))
    })
    let dupErr = null
    try {
      await jobs.createJob(dbD, {
        kind: 'convert', openid: 'od', fileID: 'cloud://x/temp/d.docx', submitId: 'submit-dupe-0001',
      })
    } catch (e) {
      dupErr = e
    }
    await acheck('并发同 submitId 建任务：撞主键抛 DUPLICATE_SUBMIT 并带原任务 id（不建出两条）', async () => {
      assert.ok(dupErr && dupErr.bizCode === 'DUPLICATE_SUBMIT', '应抛 DUPLICATE_SUBMIT')
      assert.strictEqual(dupErr.duplicateJobId, sId)
      const live = [...dbD._store.values()].filter((d) => d.kind === 'convert')
      assert.strictEqual(live.length, 1, '不应建出两条任务')
    })
    await jobs.failJob(dbD, sId, 'CONVERT_FAILED', 'x')
    const retryId = await jobs.createJob(dbD, {
      kind: 'convert', openid: 'od', fileID: 'cloud://x/temp/d.docx', submitId: 'submit-dupe-0001',
    })
    const retryJob = await jobs.getJob(dbD, retryId)
    await acheck('同 submitId 旧任务已失败：重试新建 queued 任务（不复用失败任务）', async () => {
      assert.notStrictEqual(retryId, sId)
      assert.strictEqual(retryJob.status, 'queued')
    })
  }

  {
    const dbRf = createMemDb()
    await dbRf.collection('convert_quota').add({ _id: 'or:2026-12-21', openid: 'or', day: '2026-12-21', count: 1 })
    const ok = await jobs.refundQuota(dbRf, { openid: 'or', quotaDay: '2026-12-21' })
    const row = dbRf._store.get('or:2026-12-21')
    const again = await jobs.refundQuota(dbRf, { openid: 'or', quotaDay: '2026-12-21' })
    await acheck('建任务失败退款：refundQuota 按 quotaDay 退一次且不减成负数', async () => {
      assert.strictEqual(ok, true)
      assert.strictEqual(row.count, 0, '没退回：count=' + row.count)
      assert.strictEqual(again, false, 'count 为 0 时不应再退')
      assert.strictEqual(row.count, 0, '重复退款把额度减成负数')
    })
  }

  // ⑪ PDF转Word 独立额度（2026-12-20）
  // 规则：每天 1 次免费 + 最多 3 次广告解锁 = 4 次/天；与 convert_quota 完全无关；
  // 失败/取消/超时原路退（免费退 freeUsed、券恢复 owned）；券幂等 + 30s 间隔 + 60 分钟 TTL（2026-12-30 从 15 分钟放宽）。
  const quota = require('./pdf2word-quota')
  const P2W_CFG = { freePerDay: 1, adPerDay: 3, minGapMs: 30 * 1000, ticketTtlMs: 60 * 60 * 1000 }
  const T0 = Date.UTC(2026, 11, 20, 4, 0, 0) // 北京时间 2026-12-20 12:00
  // jobs 层退款/取消走的是「当前时间」（refund 内部 now 默认 Date.now()），
  // 所以涉及 jobs 的几段用真实当前时间当基准，避免测试与真实时钟错开导致券被当成过期。
  const TN = Date.now()

  {
    const dbO = createMemDb()
    await acheck('P2W 空 openid：额度层直接拒绝 NO_OPENID（不归一成 anonymous、不写库）', async () => {
      const calls = [
        ['getQuota', () => quota.getQuota(dbO, '', P2W_CFG, T0)],
        ['consumeQuota', () => quota.consumeQuota(dbO, '', '', P2W_CFG, T0)],
        ['claimAdTicket', () => quota.claimAdTicket(dbO, '', 'req-noopenid1', P2W_CFG, T0)],
      ]
      for (const [name, fn] of calls) {
        let err = null
        try {
          await fn()
        } catch (e) {
          err = e
        }
        assert.ok(err && err.bizCode === 'NO_OPENID', `${name} 空 openid 应抛 NO_OPENID`)
      }
      assert.strictEqual(dbO._store.size, 0, '空 openid 不应写入任何额度/事件文档')
    })
  }

  {
    const dbP = createMemDb()
    await acheck('P2W 初始额度：1 免费 + 3 广告 + 0 券', async () => {
      const q = await quota.getQuota(dbP, 'u1', P2W_CFG, T0)
      assert.strictEqual(q.day, '2026-12-20')
      assert.strictEqual(q.freeLeft, 1)
      assert.strictEqual(q.adLeft, 3)
      assert.strictEqual(q.tickets.length, 0)
    })
    await acheck('P2W 首次消耗走免费次数（payKind=free）', async () => {
      const pay = await quota.consumeQuota(dbP, 'u1', '', P2W_CFG, T0)
      assert.strictEqual(pay.payKind, 'free')
      assert.strictEqual(pay.day, '2026-12-20')
      const q = await quota.getQuota(dbP, 'u1', P2W_CFG, T0)
      assert.strictEqual(q.freeLeft, 0)
    })
    await acheck('P2W 免费用完且无券 → QUOTA_EXCEEDED 并带 quota（limit=4/adLeft=3）', async () => {
      let err = null
      try {
        await quota.consumeQuota(dbP, 'u1', '', P2W_CFG, T0 + 1000)
      } catch (e) {
        err = e
      }
      assert.ok(err && err.bizCode === 'QUOTA_EXCEEDED', '没有抛 QUOTA_EXCEEDED')
      assert.strictEqual(err.quota.limit, 4)
      assert.strictEqual(err.quota.freeLeft, 0)
      assert.strictEqual(err.quota.adLeft, 3)
      assert.strictEqual(err.quota.remain, 0)
    })
    await acheck('P2W 领券：requestId 格式校验 + 成功后 adLeft=2', async () => {
      let bad = null
      try {
        await quota.claimAdTicket(dbP, 'u1', 'short', P2W_CFG, T0)
      } catch (e) {
        bad = e
      }
      assert.ok(bad && bad.bizCode === 'BAD_REQUEST', '短 requestId 应被拒绝')
      const tk = await quota.claimAdTicket(dbP, 'u1', 'req-aaaa0001', P2W_CFG, T0 + 2000)
      assert.strictEqual(tk.ticketId, 'req-aaaa0001')
      assert.strictEqual(tk.adLeft, 2)
      // 2026-12-30：券有效期 1 小时（领取时刻 + 60 分钟）
      assert.strictEqual(tk.expiresAt, T0 + 2000 + 60 * 60 * 1000, '券 TTL 应为 60 分钟：' + tk.expiresAt)
    })
    await acheck('P2W 领券幂等：同 requestId 重放返回同一张券且不再扣广告次数', async () => {
      const again = await quota.claimAdTicket(dbP, 'u1', 'req-aaaa0001', P2W_CFG, T0 + 3000)
      assert.strictEqual(again.ticketId, 'req-aaaa0001')
      assert.strictEqual(again.replayed, true)
      assert.strictEqual(again.adLeft, 2)
      const q = await quota.getQuota(dbP, 'u1', P2W_CFG, T0 + 3000)
      assert.strictEqual(q.adLeft, 2)
      assert.strictEqual(q.tickets.length, 1)
    })
    await acheck('P2W 领券间隔：30 秒内再领 → AD_TOO_FAST，过了就能领', async () => {
      let fast = null
      try {
        await quota.claimAdTicket(dbP, 'u1', 'req-aaaa0002', P2W_CFG, T0 + 10000)
      } catch (e) {
        fast = e
      }
      assert.ok(fast && fast.bizCode === 'AD_TOO_FAST', '30s 内应被挡')
      // 上次领券在 T0+2000，本次 T0+10000：已过 8 秒，剩 22 秒
      assert.ok(fast.adWaitMs > 21000 && fast.adWaitMs <= 22000, 'AD_TOO_FAST 应带剩余等待毫秒：' + fast.adWaitMs)
      const ok = await quota.claimAdTicket(dbP, 'u1', 'req-aaaa0002', P2W_CFG, T0 + 35000)
      assert.strictEqual(ok.adLeft, 1)
    })
    await acheck('P2W 券核销优先于免费：payKind=ticket；同一张券再用 → TICKET_USED', async () => {
      const pay = await quota.consumeQuota(dbP, 'u1', 'req-aaaa0001', P2W_CFG, T0 + 40000)
      assert.strictEqual(pay.payKind, 'ticket')
      assert.strictEqual(pay.ticketId, 'req-aaaa0001')
      // 免费次数仍是 0、但券抵了一次；已核销的券不能再出现在可用列表里（另一张券仍可用）
      const q = await quota.getQuota(dbP, 'u1', P2W_CFG, T0 + 40000)
      assert.ok(!q.tickets.some((x) => x.id === 'req-aaaa0001'), '已核销的券不该还显示可用')
      assert.ok(q.tickets.some((x) => x.id === 'req-aaaa0002'), '未用的券应仍可用')
      let used = null
      try {
        await quota.consumeQuota(dbP, 'u1', 'req-aaaa0001', P2W_CFG, T0 + 41000)
      } catch (e) {
        used = e
      }
      assert.ok(used && used.bizCode === 'TICKET_USED', '重复用同一张券应报 TICKET_USED')
    })
    await acheck('P2W 券退款：券恢复可用且同一张券可再次核销', async () => {
      const ok = await quota.refund(dbP, {
        openid: 'u1', payKind: 'ticket', ticketId: 'req-aaaa0001', quotaDay: '2026-12-20',
      }, T0 + 45000)
      assert.strictEqual(ok, true)
      const q = await quota.getQuota(dbP, 'u1', P2W_CFG, T0 + 45000)
      assert.ok(q.tickets.some((x) => x.id === 'req-aaaa0001'), '退券后应回到可用列表')
      const payAgain = await quota.consumeQuota(dbP, 'u1', 'req-aaaa0001', P2W_CFG, T0 + 46000)
      assert.strictEqual(payAgain.payKind, 'ticket')
    })
    await acheck('P2W 广告次数每日 3 次上限：用满后再领 → AD_LIMIT', async () => {
      // 已领 2 张（aaaa0001/aaaa0002），idle 60s 后领第 3 张
      const third = await quota.claimAdTicket(dbP, 'u1', 'req-aaaa0003', P2W_CFG, T0 + 100000)
      assert.strictEqual(third.adLeft, 0)
      let limit = null
      try {
        await quota.claimAdTicket(dbP, 'u1', 'req-aaaa0004', P2W_CFG, T0 + 140000)
      } catch (e) {
        limit = e
      }
      assert.ok(limit && limit.bizCode === 'AD_LIMIT')
    })
    await acheck('P2W 用户隔离与跨天重置', async () => {
      const qOther = await quota.getQuota(dbP, 'u2', P2W_CFG, T0 + 50000)
      assert.strictEqual(qOther.freeLeft, 1)
      assert.strictEqual(qOther.adLeft, 3)
      // 第二天 0 点后（北京时间 2026-12-21 00:00:01 = UTC 12-20 16:00:01）
      const nextDay = Date.UTC(2026, 11, 20, 16, 0, 1)
      const qNext = await quota.getQuota(dbP, 'u1', P2W_CFG, nextDay)
      assert.strictEqual(qNext.day, '2026-12-21')
      assert.strictEqual(qNext.freeLeft, 1)
      assert.strictEqual(qNext.adLeft, 3)
      assert.strictEqual(qNext.tickets.length, 0)
    })
  }

  // ⑪b 领券事件写入失败必须回滚额度并抛可重试错误（2026-12-29）
  {
    const dbFailNew = createMemDb()
    const realColNew = dbFailNew.collection.bind(dbFailNew)
    let failNew = true
    dbFailNew.collection = (name) => {
      const col = realColNew(name)
      if (name !== quota.EVENT_COL) return col
      return Object.assign({}, col, {
        add: async (doc) => {
          if (failNew) throw new Error('simulated event write failure')
          return col.add(doc)
        },
      })
    }
    let errNew = null
    try {
      await quota.claimAdTicket(dbFailNew, 'ufn', 'req-failnew01', P2W_CFG, T0)
    } catch (e) {
      errNew = e
    }
    await acheck('P2W 领券写事件失败（新建行）：抛 AD_RETRYABLE 并回滚 adClaimed/券', async () => {
      assert.ok(errNew && errNew.bizCode === 'AD_RETRYABLE', '应抛 AD_RETRYABLE，实际：' + (errNew && errNew.bizCode))
      const row = dbFailNew._store.get('ufn:2026-12-20')
      assert.ok(row, '新建的当天额度行不应被删')
      assert.strictEqual(Number(row.adClaimed || 0), 0, '失败后 adClaimed 没回滚：' + row.adClaimed)
      assert.strictEqual((row.tickets || []).length, 0, '失败后券还在额度行里（幽灵券）')
      const q = await quota.getQuota(dbFailNew, 'ufn', P2W_CFG, T0)
      assert.strictEqual(q.adLeft, 3, '失败后广告次数没恢复')
    })
    await acheck('P2W 领券写事件失败：同 requestId 重试成功且只扣一次（无需重看广告）', async () => {
      failNew = false
      const tk = await quota.claimAdTicket(dbFailNew, 'ufn', 'req-failnew01', P2W_CFG, T0 + 100)
      assert.strictEqual(tk.ticketId, 'req-failnew01')
      assert.strictEqual(tk.adLeft, 2)
      const q = await quota.getQuota(dbFailNew, 'ufn', P2W_CFG, T0 + 100)
      assert.strictEqual(q.adLeft, 2)
      assert.strictEqual(q.tickets.length, 1)
      const pay = await quota.consumeQuota(dbFailNew, 'ufn', 'req-failnew01', P2W_CFG, T0 + 200)
      assert.strictEqual(pay.payKind, 'ticket')
    })

    const dbFailRow = createMemDb()
    await quota.claimAdTicket(dbFailRow, 'ufr', 'req-rowok0001', P2W_CFG, T0)
    const realColRow = dbFailRow.collection.bind(dbFailRow)
    let failRow = true
    dbFailRow.collection = (name) => {
      const col = realColRow(name)
      if (name !== quota.EVENT_COL) return col
      return Object.assign({}, col, {
        add: async (doc) => {
          if (failRow) throw new Error('simulated event write failure')
          return col.add(doc)
        },
      })
    }
    let errRow = null
    try {
      await quota.claimAdTicket(dbFailRow, 'ufr', 'req-failrow02', P2W_CFG, T0 + 40000)
    } catch (e) {
      errRow = e
    }
    await acheck('P2W 领券写事件失败（已有行）：回滚到上一张状态，旧券仍在、失败的券不在', async () => {
      assert.ok(errRow && errRow.bizCode === 'AD_RETRYABLE')
      const row = dbFailRow._store.get('ufr:2026-12-20')
      assert.strictEqual(Number(row.adClaimed), 1, '已有行 adClaimed 没回滚：' + row.adClaimed)
      assert.strictEqual((row.tickets || []).map((x) => x.id).join(','), 'req-rowok0001', '失败券残留：' + JSON.stringify(row.tickets))
      assert.strictEqual(Number(row.adLastAt), T0, '回滚后 adLastAt 应恢复为上一次领券时间')
    })
    await acheck('P2W 领券写事件失败后重试：新券可用且旧券不受影响', async () => {
      failRow = false
      const tk = await quota.claimAdTicket(dbFailRow, 'ufr', 'req-failrow02', P2W_CFG, T0 + 41000)
      assert.strictEqual(tk.adLeft, 1)
      const q = await quota.getQuota(dbFailRow, 'ufr', P2W_CFG, T0 + 41000)
      assert.strictEqual(q.tickets.length, 2)
      const pay = await quota.consumeQuota(dbFailRow, 'ufr', 'req-failrow02', P2W_CFG, T0 + 42000)
      assert.strictEqual(pay.payKind, 'ticket')
    })
  }

  // ⑫ 免费次退款不落负 & 券过期不可用
  {
    const dbF = createMemDb()
    await quota.consumeQuota(dbF, 'uf', '', P2W_CFG, T0)
    const r1 = await quota.refund(dbF, { openid: 'uf', payKind: 'free', quotaDay: '2026-12-20' }, T0 + 1000)
    await acheck('P2W 免费次退款恢复 freeLeft，重复退不会减成负数', async () => {
      assert.strictEqual(r1, true)
      const q = await quota.getQuota(dbF, 'uf', P2W_CFG, T0 + 1000)
      assert.strictEqual(q.freeLeft, 1)
      const r2 = await quota.refund(dbF, { openid: 'uf', payKind: 'free', quotaDay: '2026-12-20' }, T0 + 2000)
      assert.strictEqual(r2, false, 'freeUsed=0 时不应再退')
      const q2 = await quota.getQuota(dbF, 'uf', P2W_CFG, T0 + 2000)
      assert.strictEqual(q2.freeLeft, 1)
    })
    await acheck('P2W 过期券：不显示，提交报 TICKET_EXPIRED（不静默扣免费次）', async () => {
      const tk = await quota.claimAdTicket(dbF, 'uf', 'req-expire01', P2W_CFG, T0)
      const after = tk.expiresAt + 1000
      const q = await quota.getQuota(dbF, 'uf', P2W_CFG, after)
      assert.strictEqual(q.tickets.length, 0)
      let expErr = null
      try {
        await quota.consumeQuota(dbF, 'uf', tk.ticketId, P2W_CFG, after)
      } catch (e) {
        expErr = e
      }
      assert.ok(expErr && expErr.bizCode === 'TICKET_EXPIRED', '过期券应抛 TICKET_EXPIRED：' + (expErr && expErr.bizCode))
      const q2 = await quota.getQuota(dbF, 'uf', P2W_CFG, after)
      assert.strictEqual(q2.freeLeft, 1, '过期券不该静默扣掉免费次')
      // 客户端清掉死券后用空 ticketId 再提交 → 走免费次
      const pay = await quota.consumeQuota(dbF, 'uf', '', P2W_CFG, after)
      assert.strictEqual(pay.payKind, 'free')
    })
    // 2026-12-30：临到期用掉的券，任务失败/取消退回时重算有效期（拿回一张满期券）
    {
      const dbX = createMemDb()
      const tk = await quota.claimAdTicket(dbX, 'ux', 'req-refundttl1', P2W_CFG, T0)
      const usedAt = T0 + 59 * 60 * 1000
      const pay = await quota.consumeQuota(dbX, 'ux', tk.ticketId, P2W_CFG, usedAt)
      const refundAt = T0 + 61 * 60 * 1000 // 此时原券已过期
      const okRefund = await quota.refund(dbX, {
        openid: 'ux', payKind: 'ticket', ticketId: tk.ticketId, quotaDay: pay.day,
      }, refundAt)
      await acheck('P2W 退券重算有效期：原券已过期也能拿回一张满期券并可再次核销', async () => {
        assert.strictEqual(okRefund, true)
        const ev = await dbX.collection(quota.EVENT_COL).doc('req-refundttl1').get()
        assert.strictEqual(ev.data.consumed, false)
        assert.strictEqual(ev.data.expiresAt, refundAt + 60 * 60 * 1000, '退券未重算 expiresAt：' + ev.data.expiresAt)
        const q = await quota.getQuota(dbX, 'ux', P2W_CFG, refundAt + 1000)
        assert.strictEqual(q.tickets.length, 1, '满期券应回到可用列表')
        assert.strictEqual(q.tickets[0].expiresAt, refundAt + 60 * 60 * 1000)
        const payAgain = await quota.consumeQuota(dbX, 'ux', tk.ticketId, P2W_CFG, refundAt + 2000)
        assert.strictEqual(payAgain.payKind, 'ticket')
      })
    }
    // 2026-12-30：核销后旧券被新领券从当天 tickets 列表剪掉，退券时仍要补回今天可用列表
    {
      const dbY = createMemDb()
      const tk1 = await quota.claimAdTicket(dbY, 'uy', 'req-refundprune1', P2W_CFG, T0)
      const pay1 = await quota.consumeQuota(dbY, 'uy', tk1.ticketId, P2W_CFG, T0 + 1000)
      const tk2 = await quota.claimAdTicket(dbY, 'uy', 'req-refundprune2', P2W_CFG, T0 + 31000)
      const okRefund2 = await quota.refund(dbY, {
        openid: 'uy', payKind: 'ticket', ticketId: tk1.ticketId, quotaDay: pay1.day,
      }, T0 + 62000)
      await acheck('P2W 退券时旧券已被剪出 tickets 列表：仍补回今天可用列表并可核销', async () => {
        assert.strictEqual(okRefund2, true)
        const q = await quota.getQuota(dbY, 'uy', P2W_CFG, T0 + 63000)
        const ids = q.tickets.map((x) => x.id)
        assert.ok(ids.indexOf(tk1.ticketId) !== -1, '退回的券没回到可用列表：' + JSON.stringify(ids))
        assert.ok(ids.indexOf(tk2.ticketId) !== -1, '新券被覆盖丢了：' + JSON.stringify(ids))
        const payAgain = await quota.consumeQuota(dbY, 'uy', tk1.ticketId, P2W_CFG, T0 + 64000)
        assert.strictEqual(payAgain.payKind, 'ticket')
      })
    }
  }

  // ⑬ jobs 层与独立额度的接线：退额度必须原路退、不碰 convert_quota
  {
    const dbJ = createMemDb()
    const pay = await quota.consumeQuota(dbJ, 'uj', '', P2W_CFG, TN)
    const jid = await jobs.createJob(dbJ, {
      kind: 'pdf2word', openid: 'uj', fileID: 'cloud://x/temp/a.pdf',
      quotaDay: pay.day, payKind: pay.payKind, ticketId: '',
    })
    await dbJ.collection('convert_quota').add({ openid: 'uj', day: pay.day, count: 7 })
    const j0 = await jobs.getJob(dbJ, jid)
    check('P2W 建任务落库 payKind/docxFileID/cacheHit/ocrUsed 默认值', () => {
      assert.strictEqual(j0.kind, 'pdf2word')
      assert.strictEqual(j0.payKind, 'free')
      assert.strictEqual(j0.docxFileID, '')
      assert.strictEqual(j0.cacheHit, false)
      assert.strictEqual(j0.ocrUsed, false)
    })
    const r1 = await jobs.refundJobQuota(dbJ, j0)
    await acheck('P2W payKind=free 退款退 pdf2word_quota，且绝不碰 convert_quota', async () => {
      assert.strictEqual(r1, true)
      const q = await quota.getQuota(dbJ, 'uj', P2W_CFG, TN)
      assert.strictEqual(q.freeLeft, 1, '免费次数没退回来')
      const cq = [...dbJ._store.values()].find((d) => d.day === pay.day && d.openid === 'uj' && d.count != null)
      assert.strictEqual(cq.count, 7, 'convert_quota 被误改了：' + cq.count)
    })
    const r2 = await jobs.refundJobQuota(dbJ, j0)
    check('P2W 同一任务重复退款被 refunded 标记挡住', () => {
      assert.strictEqual(r2, false)
    })
  }

  {
    const dbT = createMemDb()
    const tk = await quota.claimAdTicket(dbT, 'ut', 'req-ticket001', P2W_CFG, TN)
    const pay = await quota.consumeQuota(dbT, 'ut', tk.ticketId, P2W_CFG, TN + 1000)
    const jid = await jobs.createJob(dbT, {
      kind: 'pdf2word', openid: 'ut', fileID: 'cloud://x/temp/b.pdf',
      quotaDay: pay.day, payKind: pay.payKind, ticketId: pay.ticketId,
    })
    await dbT.collection('convert_quota').add({ openid: 'ut', day: pay.day, count: 5 })
    const jt = await jobs.getJob(dbT, jid)
    const r = await jobs.refundJobQuota(dbT, jt)
    await acheck('P2W payKind=ticket 退款恢复券（consumed=false + owned），并重算有效期，不碰 convert_quota', async () => {
      assert.strictEqual(r, true)
      const ev = await dbT.collection(quota.EVENT_COL).doc('req-ticket001').get()
      assert.strictEqual(ev.data.consumed, false)
      assert.ok(Number(ev.data.expiresAt) >= TN + 59 * 60 * 1000, '退券应把有效期重算为当前 + 60 分钟：' + ev.data.expiresAt)
      const q = await quota.getQuota(dbT, 'ut', P2W_CFG, TN + 2000)
      assert.strictEqual(q.tickets.length, 1)
      assert.strictEqual(q.tickets[0].expiresAt, ev.data.expiresAt)
      const cq = [...dbT._store.values()].find((d) => d.day === pay.day && d.openid === 'ut' && d.count != null)
      assert.strictEqual(cq.count, 5)
    })
  }

  {
    const dbR = createMemDb()
    const pay = await quota.consumeQuota(dbR, 'ur', '', P2W_CFG, TN)
    const jr = await jobs.createJob(dbR, {
      kind: 'pdf2word', openid: 'ur', fileID: 'cloud://x/temp/r.pdf',
      quotaDay: pay.day, payKind: pay.payKind, ticketId: '',
    })
    await jobs.claimNext(dbR, ['pdf2word'])
    await dbR.collection('convert_jobs').doc(jr).update({ startedAt: Date.now() - 21 * 60 * 1000 })
    await jobs.reapStale(dbR)
    const j = await jobs.getJob(dbR, jr)
    await acheck('P2W 僵死回收：标 TIMEOUT/refunded 并退回免费次数', async () => {
      assert.strictEqual(j.status, 'failed')
      assert.strictEqual(j.code, 'TIMEOUT')
      assert.strictEqual(j.refunded, true)
      const q = await quota.getQuota(dbR, 'ur', P2W_CFG, TN)
      assert.strictEqual(q.freeLeft, 1)
    })
  }

  {
    const dbC = createMemDb()
    const tk = await quota.claimAdTicket(dbC, 'uc', 'req-cancel001', P2W_CFG, TN)
    const pay = await quota.consumeQuota(dbC, 'uc', tk.ticketId, P2W_CFG, TN + 1000)
    const jc = await jobs.createJob(dbC, {
      kind: 'pdf2word', openid: 'uc', fileID: 'cloud://x/temp/c.pdf',
      quotaDay: pay.day, payKind: pay.payKind, ticketId: pay.ticketId,
    })
    const rc = await jobs.cancelJob(dbC, jc, 'uc')
    const j = await jobs.getJob(dbC, jc)
    await acheck('P2W 排队取消：退券恢复可用，任务标 CANCELLED', async () => {
      assert.strictEqual(rc.ok, true)
      assert.strictEqual(j.code, 'CANCELLED')
      const q = await quota.getQuota(dbC, 'uc', P2W_CFG, TN + 2000)
      assert.strictEqual(q.tickets.length, 1)
    })
  }

  {
    const dbK = createMemDb()
    const k1 = await jobs.createJob(dbK, { kind: 'pdf2word', openid: 'o', fileID: 'cloud://x/temp/k1.pdf' })
    const k2 = await jobs.createJob(dbK, { kind: 'convert', openid: 'o', fileID: 'cloud://x/temp/k2.docx' })
    const c1 = await jobs.claimNext(dbK, ['convert'])
    const c2 = await jobs.claimNext(dbK, ['convert'])
    const both = await jobs.claimNext(dbK, ['convert', 'pdf2word'])
    await acheck('P2W 任务类型隔离：未开 pdf2word 的 worker 领不到，开了才领', async () => {
      assert.ok(c1 && c1._id === k2)
      assert.strictEqual(c2, null, '只认 convert 的 worker 不应抢 pdf2word')
      assert.ok(both && both._id === k1, '任务类型含 pdf2word 的 worker 应领到')
    })
  }

  {
    // 2026-12-20：提交幂等 / 短窗口去重（重试/再点不重复扣额度）
    const dbI = createMemDb()
    const t0 = 1766220000000
    const j1 = await jobs.createJob(dbI, {
      kind: 'pdf2word', openid: 'oi', fileID: 'cloud://x/temp/i1.pdf',
      opts: { a: 1 }, submitId: 'subid-aoiy-0001',
    })
    await dbI.collection('convert_jobs').doc(j1).update({ createdAt: t0 })
    const r1 = await jobs.findReusableJob(dbI, {
      openid: 'oi', kind: 'pdf2word', fileID: 'cloud://x/temp/i1.pdf',
      opts: { a: 1 }, submitId: 'subid-aoiy-0001', now: t0 + 1000,
    })
    await acheck('幂等：同 submitId 重放返回原任务（不新建、不重复扣额度）', async () => {
      assert.ok(r1 && r1._id === j1, '应返回原 jobId')
    })
    const r1x = await jobs.findReusableJob(dbI, {
      openid: 'other', kind: 'pdf2word', fileID: 'cloud://x/temp/i1.pdf',
      opts: { a: 1 }, submitId: 'subid-aoiy-0001', now: t0 + 1000,
    })
    await acheck('幂等：别人的 submitId 不会命中他人的任务', async () => {
      assert.strictEqual(r1x, null)
    })

    // 失败任务不复用（已退额度，重试应新建）
    const jF = await jobs.createJob(dbI, {
      kind: 'convert', openid: 'of', fileID: 'cloud://x/temp/f.docx', submitId: 'subid-fail-0002',
    })
    await jobs.failJob(dbI, jF, 'CONVERT_FAILED', 'x')
    const rF = await jobs.findReusableJob(dbI, {
      openid: 'of', kind: 'convert', fileID: 'cloud://x/temp/f.docx', submitId: 'subid-fail-0002', now: t0 + 1000,
    })
    const rF2 = await jobs.findReusableJob(dbI, {
      openid: 'of', kind: 'convert', fileID: 'cloud://x/temp/f.docx', submitId: 'subid-new-0003',
      windowMs: 180000, now: Date.now(),
    })
    await acheck('幂等：failed 任务不复用（submitId 与同文件窗口都不命中）', async () => {
      assert.strictEqual(rF, null)
      assert.strictEqual(rF2, null)
    })

    // 跨点击：提交已成功但响应超时 → 用户手点再试（新 submitId）也应复用原任务
    const jW = await jobs.createJob(dbI, {
      kind: 'render', openid: 'ow', fileID: 'cloud://x/temp/w.pdf',
      opts: { first: 1, last: 2, dpi: 150, quality: 85 },
    })
    await dbI.collection('convert_jobs').doc(jW).update({ createdAt: t0 })
    const w1 = await jobs.findReusableJob(dbI, {
      openid: 'ow', kind: 'render', fileID: 'cloud://x/temp/w.pdf',
      opts: { first: 1, last: 2, dpi: 150, quality: 85 }, submitId: 'subid-new-0004', now: t0 + 60000,
    })
    const w2 = await jobs.findReusableJob(dbI, {
      openid: 'ow', kind: 'render', fileID: 'cloud://x/temp/w.pdf',
      opts: { first: 1, last: 3, dpi: 150, quality: 85 }, submitId: 'subid-new-0005', now: t0 + 60000,
    })
    const w3 = await jobs.findReusableJob(dbI, {
      openid: 'ow', kind: 'render', fileID: 'cloud://x/temp/w.pdf',
      opts: { first: 1, last: 2, dpi: 150, quality: 85 }, submitId: 'subid-new-0006', now: t0 + 200000,
    })
    const w4 = await jobs.findReusableJob(dbI, {
      openid: 'oz', kind: 'render', fileID: 'cloud://x/temp/w.pdf',
      opts: { first: 1, last: 2, dpi: 150, quality: 85 }, submitId: 'subid-new-0007', now: t0 + 60000,
    })
    await acheck('幂等窗口：3 分钟内同文件同参数复用；参数不同/超时/他人不复用', async () => {
      assert.ok(w1 && w1._id === jW, '窗口内应复用')
      assert.strictEqual(w2, null, '参数不同不应复用')
      assert.strictEqual(w3, null, '超过 3 分钟不应复用')
      assert.strictEqual(w4, null, '不同 openid 不应复用')
    })
  }

  // ⑫ 统一 openid 闸门（2026-12-27）：业务层不再接受空 openid / anonymous
  {
    const dbGate = createMemDb()
    await acheck('空 openid：jobs.createJob 拒绝 NO_OPENID 且不写库', async () => {
      for (const bad of ['', '   ', 'anonymous', undefined]) {
        let err = null
        try {
          await jobs.createJob(dbGate, { kind: 'render', openid: bad, fileID: 'cloud://x/temp/gate.pdf' })
        } catch (e) {
          err = e
        }
        assert.ok(err && err.bizCode === 'NO_OPENID', `openid=${JSON.stringify(bad)} 应抛 NO_OPENID`)
      }
      assert.strictEqual(dbGate._store.size, 0, '被拒请求不应写入任务')
    })
    await acheck('空 openid：refundQuota 跳过不退款且不写库', async () => {
      const ok = await jobs.refundQuota(dbGate, { openid: '', quotaDay: '2026-12-27' })
      assert.strictEqual(ok, false)
      const ok2 = await jobs.refundQuota(dbGate, { openid: 'anonymous', quotaDay: '2026-12-27' })
      assert.strictEqual(ok2, false)
      assert.strictEqual(dbGate._store.size, 0)
    })
    await acheck('历史 anonymous 任务：取消按不存在处理（/job 路由拦截另见路由冒烟）', async () => {
      await dbGate.collection('convert_jobs').add({
        _id: 'legacy-anon',
        openid: 'anonymous',
        kind: 'render',
        status: 'queued',
      })
      const got = await jobs.getJobResult(dbGate, 'legacy-anon')
      assert.ok(got.ok, '底层仍能读到任务，由路由/取消层按归属拒绝')
      const rc = await jobs.cancelJob(dbGate, 'legacy-anon', 'anonymous')
      assert.deepStrictEqual(rc, { ok: false, code: 'NOT_FOUND' })
      const after = dbGate._store.get('legacy-anon')
      assert.strictEqual(after.status, 'queued', '匿名任务不应被取消')
    })
  }

  // ⑬ PDF转Word 远程（度慧）名额/统计/缓存键/令牌（2026-12-27）
  // 规则：全局日名额原子预留（防并发超发）、未调远程可释放、远程失败不释放、DB 异常 fail-closed；
  //      缓存键带引擎 tag；/pdf2word/stats 管理令牌未配→关闭。
  {
    const remote = require('./pdf2word-remote-store')
    await acheck('远程名额：cap=0 禁用且不建文档；预留到上限后再抢返回 full', async () => {
      const dbS = createMemDb()
      const r0 = await remote.reserveSlot(dbS, { cap: 0, dayKey: '2026-12-27' })
      assert.strictEqual(r0.ok, false)
      assert.strictEqual(r0.reason, 'cap0')
      assert.strictEqual(dbS._store.size, 0)
      const a = await remote.reserveSlot(dbS, { cap: 2, dayKey: '2026-12-27' })
      const b = await remote.reserveSlot(dbS, { cap: 2, dayKey: '2026-12-27' })
      const c = await remote.reserveSlot(dbS, { cap: 2, dayKey: '2026-12-27' })
      assert.strictEqual(a.ok && b.ok, true)
      assert.strictEqual(c.ok, false)
      assert.strictEqual(c.reason, 'full')
      assert.strictEqual(dbS._store.get('r:2026-12-27').count, 2)
    })
    await acheck('远程名额：80 并发抢 50 名额 → 恰好 50 个成功、count=50（不超发）', async () => {
      const dbC = createMemDb()
      const results = await Promise.all(
        Array.from({ length: 80 }, () => remote.reserveSlot(dbC, { cap: 50, dayKey: '2026-12-27' })),
      )
      const okN = results.filter((r) => r.ok).length
      assert.strictEqual(okN, 50)
      assert.strictEqual(results.filter((r) => !r.ok && r.reason === 'full').length, 30)
      assert.strictEqual(dbC._store.get('r:2026-12-27').count, 50)
      assert.ok(dbC._store.get('r:2026-12-27').createdAt > 0)
    })
    await acheck('远程名额：数据库异常 fail-closed（拿不到名额 → 不调远程）', async () => {
      const broken = { collection: () => { throw new Error('db down') }, command: {} }
      const r = await remote.reserveSlot(broken, { cap: 10, dayKey: '2026-12-27' })
      assert.strictEqual(r.ok, false)
      assert.strictEqual(r.reason, 'db')
      let updateCalls = 0
      const broken2 = {
        command: { lt: (v) => ({ __op: 'lt', v }), inc: (v) => ({ __op: 'inc', v }) },
        collection: () => ({
          where: () => ({ update: async () => { updateCalls += 1; throw new Error('boom') } }),
          add: async () => { throw new Error('boom') },
        }),
      }
      const r2 = await remote.reserveSlot(broken2, { cap: 10, dayKey: '2026-12-27' })
      assert.strictEqual(r2.ok, false)
      assert.strictEqual(updateCalls, 1, '数据库异常后不应重复重试')
    })
    await acheck('名额释放：releaseSlot 只减到 0 不为负，且不动其他日期', async () => {
      const dbL = createMemDb()
      await remote.reserveSlot(dbL, { cap: 3, dayKey: '2026-12-27' })
      await remote.reserveSlot(dbL, { cap: 3, dayKey: '2026-12-27' })
      await remote.reserveSlot(dbL, { cap: 3, dayKey: '2026-12-28' })
      await remote.releaseSlot(dbL, '2026-12-27')
      assert.strictEqual(dbL._store.get('r:2026-12-27').count, 1)
      await remote.releaseSlot(dbL, '2026-12-27')
      await remote.releaseSlot(dbL, '2026-12-27')
      assert.strictEqual(dbL._store.get('r:2026-12-27').count, 0)
      assert.strictEqual(dbL._store.get('r:2026-12-28').count, 1, '不应动到别的日期')
    })
    await acheck('远程统计：成功/失败回退/本地成功分别累计；不存在的日期不新建', async () => {
      const dbT = createMemDb()
      await remote.reserveSlot(dbT, { cap: 10, dayKey: '2026-12-27' })
      await remote.recordOutcome(dbT, '2026-12-27', { ok: true, remote_attempted: true, remote_ok: true, engine_used: 'remote' })
      await remote.recordOutcome(dbT, '2026-12-27', { ok: true, remote_attempted: true, remote_ok: false, fallback: true, engine_used: 'local' })
      await remote.recordOutcome(dbT, '2026-12-27', { ok: true, remote_attempted: false, engine_used: 'local' })
      await remote.recordOutcome(dbT, '2026-12-27', { ok: false, remote_attempted: true, remote_ok: false, fallback: false, engine_used: 'local' })
      const row = dbT._store.get('r:2026-12-27')
      assert.strictEqual(row.remoteOk, 1)
      assert.strictEqual(row.remoteFail, 2)
      assert.strictEqual(row.fallback, 1)
      assert.strictEqual(row.localOk, 2, '回退本地成功 1 + 未尝试远程本地成功 1')
      const r = await remote.recordOutcome(dbT, '2026-12-20', { ok: true, remote_attempted: true, remote_ok: true, engine_used: 'remote' })
      assert.strictEqual(r, false)
      assert.strictEqual(dbT._store.has('r:2026-12-20'), false)
    })
    await acheck('缓存键：按引擎 tag 区分；同 tag 同文件稳定；不再等于旧的无 tag sha256(buf)', async () => {
      const buf = Buffer.from('%PDF-1.4 demo')
      const oldKey = require('crypto').createHash('sha256').update(buf).digest('hex')
      const localKey = remote.cacheHash(remote.cacheTag('local'), buf)
      const duhuiKey = remote.cacheHash(remote.cacheTag('remote', 'duhui'), buf)
      assert.strictEqual(remote.cacheTag('local'), 'local:v1')
      assert.strictEqual(remote.cacheTag('remote', 'duhui'), 'duhui:v1')
      assert.strictEqual(remote.cacheTag('remote'), 'duhui:v1')
      assert.notStrictEqual(localKey, duhuiKey)
      assert.notStrictEqual(localKey, oldKey, '新键必须带 tag，不能与旧 sha256(buf) 相同')
      assert.strictEqual(localKey, remote.cacheHash('local:v1', Buffer.from('%PDF-1.4 demo')))
    })
    await acheck('管理令牌：未配→closed(404)；错/空→denied(403)；正确→ok', async () => {
      assert.strictEqual(remote.checkAdminToken('x', ''), 'closed')
      assert.strictEqual(remote.checkAdminToken('', 'secret-token-123'), 'denied')
      assert.strictEqual(remote.checkAdminToken('wrong', 'secret-token-123'), 'denied')
      assert.strictEqual(remote.checkAdminToken('secret-token-123', 'secret-token-123'), 'ok')
      assert.strictEqual(remote.checkAdminToken('secret-token-12', 'secret-token-123'), 'denied')
      assert.strictEqual(remote.tokenEqual('', ''), false)
    })
    await acheck('用量汇总：最近 N 天明细 + 合计 + 预估费用；窗口外不计', async () => {
      const dbStat = createMemDb()
      const now = Date.UTC(2026, 11, 27, 4, 0, 0) // 北京 2026-12-27 12:00
      await dbStat.collection(remote.REMOTE_COL).add({ _id: 'r:2026-12-27', count: 3, remoteOk: 2, remoteFail: 1, fallback: 1, localOk: 1 })
      await dbStat.collection(remote.REMOTE_COL).add({ _id: 'r:2026-12-26', count: 1, remoteOk: 1, remoteFail: 0, fallback: 0, localOk: 0 })
      await dbStat.collection(remote.REMOTE_COL).add({ _id: 'r:2026-12-01', count: 9, remoteOk: 9, remoteFail: 0, fallback: 0, localOk: 0 })
      const s = await remote.buildStats(dbStat, { days: 2, cap: 50, unitCost: 0.025, now })
      assert.strictEqual(s.ok, true)
      assert.strictEqual(s.days.length, 2)
      assert.strictEqual(s.days[0].day, '2026-12-26')
      assert.strictEqual(s.days[1].day, '2026-12-27')
      assert.strictEqual(s.days[1].estCost, 0.05)
      assert.deepStrictEqual(s.totals, { count: 4, remoteOk: 3, remoteFail: 1, fallback: 1, localOk: 1, estCost: 0.075 })
      assert.strictEqual(s.days[0].cap, 50)
    })
    await acheck('北京时间自然日：UTC 16:30 已属次日；近期日期键升序且跨度受限', async () => {
      assert.strictEqual(remote.dayKey(Date.UTC(2026, 11, 27, 16, 30, 0)), '2026-12-28')
      assert.strictEqual(remote.dayKey(Date.UTC(2026, 11, 27, 15, 59, 0)), '2026-12-27')
      const { ids, count } = remote.recentDayIds(3, Date.UTC(2026, 11, 27, 4, 0, 0))
      assert.deepStrictEqual(ids, ['r:2026-12-25', 'r:2026-12-26', 'r:2026-12-27'])
      assert.strictEqual(count, 3)
      assert.strictEqual(remote.recentDayIds(999, Date.UTC(2026, 11, 27, 4, 0, 0)).count, 90)
    })
  }

  console.log(`\n任务状态机：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('自测崩溃：', e)
  process.exit(1)
})

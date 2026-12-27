/**
 * dsh-active-workspace-pin —— 把「正在进行」的工作区自动置顶。
 *
 * 为什么全在 Host 半边：
 *   侧栏的工作区分组顺序 = Host 注册表里的持久顺序（storages/workspace.json 的
 *   global.workspaceIds）。唯一能改它的入口是 workspaceRegistry.insertBefore()。
 *   Host 里写完，storage 变更会触发 domain/changed，dsh-api-workspace-controller
 *   随即把 { type: 'order', workspaceIds } 推给前端，侧栏当场重排 ——
 *   全程不需要客户端插件参与。
 *
 * 触发点：
 *   turn/start        一轮开始（这个工作区正在干活）
 *   turn/end          一轮结束（会话跑完，也把它的工作区顶上去）
 *   apply 时的启动扫描  重启后已经在跑 / 刚开着的会话
 *
 * 语义：只把「目标工作区」挪到最前，其余工作区的相对顺序原样保留
 *   （insertBefore(id, order[0]) 与 DOM insertBefore 语义一致）。
 *
 * 为什么 inject 留空、改用运行时解析 workspaceRegistry：
 *   声明 inject 的插件在服务缺席时会一直卡在 LOADING，apply 根本不执行，
 *   而且没有任何日志可查。这里改成「apply 先跑起来、用到时再取服务」。
 *
 * 为什么是单文件、不在 apply 里动态 import：
 *   动态 import 带查询串在宿主的模块管线里不可靠（曾导致整个 apply 静默不执行）。
 *   这里所有代码都在本文件，模块一被求值就写 module-evaluated 标记，
 *   apply 一进来就写 apply 标记 —— 两个标记把「没被 import」和「import 了但没 apply」
 *   区分开，故障可观测。
 */
import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const name = 'dsh-active-workspace-pin'

export const inject = []

export const VERSION = '0.4.0'

/** 所有排障标记都写在这个目录（宿主日志只在崩溃时落盘，自己留痕才看得见）。 */
function logsDir() {
  try {
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
    const dir = path.join(home, 'logs')
    mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return null
  }
}

function writeJson(dir, file, payload) {
  if (dir === null) return
  try {
    writeFileSync(path.join(dir, file), JSON.stringify(payload, null, 2) + '\n')
  } catch {}
}

// ── 标记 1：模块被求值（loader 成功 import 了本包） ─────────────────
const LOG_DIR = logsDir()
writeJson(LOG_DIR, 'active-workspace-pin-module.json', {
  marker: 'module-evaluated',
  version: VERSION,
  at: new Date().toISOString(),
  pid: process.pid,
  argv: process.argv.slice(0, 3),
})

const DEFAULTS = {
  /** 一轮开始就把工作区顶上去 */
  pinOnTurnStart: true,
  /** 会话跑完也把工作区顶上去 */
  pinOnTurnEnd: true,
  /** 一轮结束后的置顶延迟：把「连着跑好几轮」压成一次移动 */
  settleMs: 120,
  /** 启动时扫一遍已经在跑 / 刚打开的会话 */
  pinOnStartup: true,
  /**
   * 启动扫描的重试节奏：宿主启动那一刻 sessions 服务往往还没登记任何会话，
   * 只等一次就放弃会让「重启后第一次置顶」永久丢失。这里按指数退避重试，
   * 数组长度即最大尝试次数（首项同时是第一次扫描的延迟）。
   */
  startupScanDelaysMs: [1500, 4000, 10000],
  /** 子代理 / 派生会话不参与置顶（它们跑在自己的会话里，不该抢父工作区的位置） */
  skipDelegated: true,
  /** 事件总线之外再加一层轮询兜底（跨 isolate 订阅收不到事件时靠它） */
  pollFallback: true,
  /** 轮询间隔（毫秒） */
  pollMs: 800,
  /** 全局冷却：两次写盘之间至少隔这么久，避免多任务并行时疯狂重排 */
  cooldownMs: 2500,
  /** 同一工作区的冷却：连续活动不再重复顶 */
  sameWorkspaceCooldownMs: 8000,
  /** 日志单文件上限，超过就轮转成 .log.1（排障日志不能无限长） */
  maxLogBytes: 2 * 1024 * 1024,
  /** 写 <DSH_HOME>/logs/active-workspace-pin.log（排障用） */
  log: true,
  /** 排障：打开后前几轮轮询会把会话事件形态打进日志 */
  debug: false,
}

/** 数值型配置的合法区间（下界钳制 + 非法值回落默认）。 */
const NUMERIC_BOUNDS = {
  settleMs: [0, 60000],
  pollMs: [200, 3600000],
  cooldownMs: [0, 600000],
  sameWorkspaceCooldownMs: [0, 3600000],
  maxLogBytes: [4096, 512 * 1024 * 1024],
}

/**
 * 配置归一：宿主 loader 直接赋值、不做任何校验，配置里写错一个字就可能让
 * 冷却逻辑静默失效（cooldownMs:'abc' → NaN → 比较恒为 false）。
 * 这里逐项归一，并把每一次纠正都记进 issues，由调用方写日志。
 *
 * @param {Record<string, unknown>} raw
 * @returns {{ cfg: typeof DEFAULTS, issues: string[] }}
 */
function normalizeConfig(raw) {
  const cfg = { ...DEFAULTS }
  const issues = []
  const input = raw && typeof raw === 'object' ? raw : {}
  for (const [key, value] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
      issues.push(key + ': 未知配置项，已忽略（值为 ' + JSON.stringify(value) + '）')
      continue
    }
    const fallback = DEFAULTS[key]
    if (typeof fallback === 'boolean') {
      if (typeof value === 'boolean') {
        cfg[key] = value
      } else if (value === 'true' || value === 'false') {
        cfg[key] = value === 'true'
        issues.push(key + ': 字符串 "' + value + '" 已按布尔值处理')
      } else {
        issues.push(key + ': 需要布尔值，收到 ' + JSON.stringify(value) + '，回落默认 ' + String(fallback))
      }
      continue
    }
    if (Array.isArray(fallback)) {
      const list = Array.isArray(value)
        ? value.map((item) => Number(item)).filter((item) => Number.isFinite(item) && item >= 0)
        : []
      if (list.length === 0) {
        issues.push(key + ': 需要非负数字数组，收到 ' + JSON.stringify(value) + '，回落默认 ' + JSON.stringify(fallback))
      } else {
        cfg[key] = list
        if (list.length !== (Array.isArray(value) ? value.length : 0)) {
          issues.push(key + ': 丢弃了 ' + String((Array.isArray(value) ? value.length : 0) - list.length) + ' 个非法项')
        }
      }
      continue
    }
    const [min, max] = NUMERIC_BOUNDS[key] ?? [0, Number.MAX_SAFE_INTEGER]
    const num = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(num)) {
      issues.push(key + ': 需要数字，收到 ' + JSON.stringify(value) + '，回落默认 ' + String(fallback))
      continue
    }
    let next = num
    if (next < min) {
      next = min
      issues.push(key + ': ' + String(num) + ' 小于下界，已钳制到 ' + String(min))
    }
    if (next > max) {
      next = max
      issues.push(key + ': ' + String(num) + ' 大于上界，已钳制到 ' + String(max))
    }
    if (next !== num || typeof value !== 'number') {
      issues.push(key + ': 归一为 ' + String(next))
    }
    cfg[key] = next
  }
  return { cfg, issues }
}

/** 上一次 apply 出来的实例：recompose 时先把它清干净，避免定时器与轮询翻倍。 */
let liveInstance = null
let instanceSeq = 0

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULTS>} [config]
 */
export function apply(ctx, config) {
  // recompose / 热重载：上一个 fiber 的定时器、轮询、全局句柄必须先收掉，
  // 否则同一个宿主里会并存两套轮询（事件被处理两遍、写盘双重触发）。
  if (liveInstance !== null) {
    const previous = liveInstance
    liveInstance = null
    try {
      previous.cleanup()
    } catch {}
  }
  const instanceId = ++instanceSeq
  const { cfg, issues } = normalizeConfig(config)
  const logger = ctx?.logger ?? console

  /** 解析好的注册表（跨调用缓存；必须在任何 resolveRegistry() 调用之前初始化） */
  let cached = null

  // ── 标记 2：apply 真的被调用了 ───────────────────────────────────
  let logFile = null
  if (LOG_DIR !== null) {
    logFile = path.join(LOG_DIR, 'active-workspace-pin.log')
  }
  let logBytes = null

  function log(...parts) {
    if (!cfg.log) return
    const text = parts.join(' ')
    try {
      logger.info?.('dsh-active-workspace-pin: ' + text)
    } catch {}
    if (logFile === null) return
    try {
      rotateIfOversized()
      const line = '[' + new Date().toISOString() + '] ' + text + '\n'
      appendFileSync(logFile, line)
      logBytes = (logBytes ?? 0) + Buffer.byteLength(line)
    } catch {}
  }

  /** 超过 maxLogBytes 就把日志挪成 .log.1（只留一代，够排障、不会撑爆磁盘）。 */
  function rotateIfOversized() {
    if (logFile === null) return
    if (logBytes === null) {
      try {
        logBytes = statSync(logFile).size
      } catch {
        logBytes = 0
      }
    }
    if (logBytes <= cfg.maxLogBytes) return
    const rotated = logFile + '.1'
    try {
      renameSync(logFile, rotated)
      logBytes = 0
    } catch {
      try {
        unlinkSync(rotated)
        renameSync(logFile, rotated)
        logBytes = 0
      } catch {
        // 轮转失败不能让日志把进程带崩：把计数器抬到阈值之上，下一次再试
        logBytes = cfg.maxLogBytes + 1
      }
    }
  }

  // ── 服务解析（运行时、可缺失、可后到） ─────────────────────────────
  // 注意：这里刻意不再用 cached.list() 做存活探测 —— 注册表在正常业务里也会
  // 合法抛错（order 引用了已删除的工作区），拿它当探针会把自己缓存的实例误判失效、
  // 反复重解析，还会把那条真实错误吞掉。
  function resolveRegistry() {
    if (cached !== null) {
      try {
        if (typeof cached.list === 'function' && typeof cached.insertBefore === 'function') return cached
      } catch {}
      cached = null
    }
    const candidates = []
    try {
      if (ctx?.workspaceRegistry) candidates.push(ctx.workspaceRegistry)
    } catch {}
    try {
      const got = ctx?.get?.('workspaceRegistry')
      if (got) candidates.push(got)
    } catch {}
    for (const candidate of candidates) {
      try {
        if (typeof candidate?.list === 'function' && typeof candidate?.insertBefore === 'function') {
          cached = candidate
          return candidate
        }
      } catch {}
    }
    return null
  }

  function forgetRegistry(registry) {
    if (cached === registry) cached = null
  }

  // ── 状态 ──────────────────────────────────────────────────────────
  /** @type {Map<string, any>} 工作区 → 待触发的置顶定时器 */
  const pending = new Map()
  /** 正在跑的会话 id（turn/start 记上，turn/end 划掉） */
  const running = new Set()
  let disposed = false
  /** 节流状态：上次成功置顶的工作区与时间，以及上一次写盘时间 */
  let lastPinnedId = null
  let lastPinnedAt = 0
  let lastWriteAt = 0
  /** 被冷却挡下的置顶请求（只保留最新一个：谁最后动谁在最顶） */
  let queued = null
  let queueTimer = null
  /** 写盘串行化：pinNow 的冷却判断与写盘必须在同一个临界区里，否则并发两跳都能过检。 */
  let writeChain = null

  function serialize(task) {
    const run = (writeChain ?? Promise.resolve()).then(task, task)
    writeChain = run.then(() => {}, () => {})
    return run
  }

  function queueThrottled(workspaceId, reason, waitMs) {
    queued = { workspaceId, reason }
    if (queueTimer !== null) clearTimeout(queueTimer)
    queueTimer = setTimeout(() => {
      queueTimer = null
      const next = queued
      queued = null
      if (disposed || next === null) return
      void pinNow(next.workspaceId, next.reason + '+queued')
    }, Math.max(0, waitMs) + 30)
    queueTimer.unref?.()
  }

  function listSessions() {
    try {
      const got = ctx?.get?.('sessions')?.list?.() ?? []
      return Array.isArray(got) ? got : []
    } catch {
      return []
    }
  }

  /** 当前持久顺序（权威）。注册表未就绪时返回 null；list() 抛错则记 fail。 */
  function currentOrder() {
    const registry = resolveRegistry()
    if (registry === null) return null
    try {
      return registry.list().map((w) => String(w.id))
    } catch (error) {
      forgetRegistry(registry)
      log('fail', 'registry.list() 抛错:', String(error?.message ?? error))
      return null
    }
  }

  /**
   * 工作区主目录。DSH 0.4.0 起 workspace 记录不再有 path：主目录移到了
   * 默认 environment 的 resources[0]，经 registry.environments.mainDirectory() 读取。
   * 旧内核没有 environments，则回退到 workspace.path。
   */
  function mainDirectoryOf(registry, ws) {
    try {
      const envs = registry?.environments
      const envId = ws?.defaultEnvironmentId
      if (envs && typeof envs.mainDirectory === 'function' && typeof envId === 'string' && envId !== '') {
        const dir = envs.mainDirectory(envId)
        if (typeof dir === 'string' && dir !== '') return dir
      }
    } catch (error) {
      log('fail', 'environments.mainDirectory() 抛错:', String(error?.message ?? error))
    }
    try {
      if (typeof ws?.path === 'string' && ws.path !== '') return ws.path
    } catch {}
    return null
  }

  /** 会话属于哪个工作区：先按会话归属账，再退回 cwd 前缀匹配（仅唯一命中时采用）。 */
  function workspaceOf(session) {
    const registry = resolveRegistry()
    if (registry === null || !session || typeof session.id !== 'string') return null
    let list
    try {
      list = registry.list()
    } catch (error) {
      forgetRegistry(registry)
      log('fail', 'registry.list() 抛错:', String(error?.message ?? error))
      return null
    }
    const sid = session.id
    for (const ws of list) {
      try {
        // accounts() 覆盖尚未进入索引的持久归属；旧内核没有它，退回 sessionIds。
        const owns = typeof ws.accounts === 'function' ? ws.accounts(sid) : ws.sessionIds.includes(sid)
        if (owns) return String(ws.id)
      } catch {}
    }
    const cwd = session.header?.cwd
    if (typeof cwd !== 'string' || cwd === '') return null
    const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
    const target = norm(cwd)
    let best = null
    let bestLen = -1
    let ambiguous = false
    for (const ws of list) {
      const wp = mainDirectoryOf(registry, ws)
      if (wp === null) continue
      let nwp
      try {
        nwp = norm(wp)
      } catch {
        continue
      }
      if (target === nwp || target.startsWith(nwp + path.sep)) {
        if (nwp.length > bestLen) {
          best = String(ws.id)
          bestLen = nwp.length
          ambiguous = false
        } else if (nwp.length === bestLen) {
          // 0.4.0 允许多个工作区共用同一目录：并列最长命中时无法唯一归属，宁可不置顶也不乱猜。
          ambiguous = true
        }
      }
    }
    if (ambiguous) {
      log('skip', sid, 'cwd 匹配到多个同深度的主目录，归属不唯一:', cwd)
      return null
    }
    return best
  }

  /** 真正动手：把 workspaceId 挪到最前（已经在最前就不写盘）。 */
  async function pinNow(workspaceId, reason) {
    if (disposed) return false
    if (typeof workspaceId !== 'string' || workspaceId === '') return false
    // 冷却判断与写盘必须串行：否则两跳并发请求会同时通过 cooldown 检查，各写一次盘。
    return await serialize(async () => {
      if (disposed) return false
      const registry = resolveRegistry()
      if (registry === null) {
        log('fail', workspaceId, '(' + reason + ')', 'workspaceRegistry 未就绪')
        return false
      }
      let order
      try {
        order = registry.list().map((w) => String(w.id))
      } catch (error) {
        forgetRegistry(registry)
        log('fail', workspaceId, '(' + reason + ')', 'registry.list() 抛错:', String(error?.message ?? error))
        return false
      }
      if (order.length < 2) return false
      if (order[0] === workspaceId) {
        log('skip', workspaceId, '(' + reason + ') 已在顶端')
        return false
      }
      if (!order.includes(workspaceId)) {
        log('skip', workspaceId, '(' + reason + ') 不在注册表顺序里')
        return false
      }
      // 节流：多任务并行时，工作区会互相抢顶。冷却是「谁最后动谁在最顶」的必要代价。
      const now = Date.now()
      const wait = cfg.cooldownMs - (now - lastWriteAt)
      if (wait > 0) {
        queueThrottled(workspaceId, reason, wait)
        log('throttle', workspaceId, '(' + reason + ') 全局冷却中，' + String(wait) + 'ms 后补')
        return false
      }
      if (workspaceId === lastPinnedId && now - lastPinnedAt < cfg.sameWorkspaceCooldownMs) {
        log('throttle', workspaceId, '(' + reason + ') 同工作区冷却中')
        return false
      }
      const previousWriteAt = lastWriteAt
      // 先占位再 await：占位之后并发的下一跳立刻看到 wait>0，不会跟着一起写盘。
      lastWriteAt = now
      try {
        const next = await registry.insertBefore(workspaceId, order[0])
        if (disposed) {
          log('abort', workspaceId, '(' + reason + ') 插件已卸载，写盘结果不再采纳')
          return false
        }
        const list = Array.isArray(next) ? next.map((id) => String(id)) : []
        const index = list.indexOf(workspaceId)
        if (index === 0) {
          lastPinnedId = workspaceId
          lastPinnedAt = Date.now()
        }
        log('pin', workspaceId, '(' + reason + ') → index ' + String(index), 'of', String(list.length))
        return index === 0
      } catch (error) {
        lastWriteAt = previousWriteAt
        const message = String(error?.message ?? error)
        if (/registry|unknown workspace|missing workspace/i.test(message)) forgetRegistry(registry)
        log('fail', workspaceId, '(' + reason + ')', message)
        return false
      }
    })
  }

  /** 去抖：同一工作区的连续触发合并到 settleMs 之后那一次。 */
  function schedulePin(session, reason, delayMs) {
    if (disposed) return
    const workspaceId = workspaceOf(session)
    if (workspaceId === null) {
      log('no-workspace', session?.id ?? '?', '(' + reason + ')')
      return
    }
    const existing = pending.get(workspaceId)
    if (existing !== undefined) clearTimeout(existing)
    if (delayMs <= 0) {
      pending.delete(workspaceId)
      void pinNow(workspaceId, reason)
      return
    }
    const timer = setTimeout(() => {
      pending.delete(workspaceId)
      if (!disposed) void pinNow(workspaceId, reason)
    }, delayMs)
    timer.unref?.()
    pending.set(workspaceId, timer)
  }

  function isDelegated(session) {
    if (!cfg.skipDelegated) return false
    const depth = session?.header?.delegationDepth
    return typeof depth === 'number' && depth > 0
  }

  // ── 事件订阅：一轮开始 / 一轮结束 ─────────────────────────────────
  // 关键：必须带 { global: true }。
  //   session 只把 session/event 派发给「与自己的 emit context 匹配」的监听器
  //   （dsh-session 的 collectSessionCallbacks → ctx.events.dispatch("emit", [carrier, "session/event", ...])，
  //   过滤器是 Context.filter）。本插件的 fiber 与各个会话不在同一 isolate 里，
  //   不带 global 时订阅成功但永远收不到事件 —— 症状正是「没有 subscribe failed、
  //   却一条 pin 日志都没有」。
  function onSessionEvent(session, event) {
    if (disposed || !event || !session) return
    const type = event.type
    // 委托会话在动手之前就退出，不要先把它塞进 running（否则永远留在那里）。
    if (type === 'turn/start') {
      if (isDelegated(session)) return
      running.add(session.id)
      if (!cfg.pinOnTurnStart) return
      schedulePin(session, 'bus:turn/start', 0)
      return
    }
    if (type === 'turn/end') {
      if (isDelegated(session)) return
      running.delete(session.id)
      if (!cfg.pinOnTurnEnd) return
      schedulePin(session, 'bus:turn/end', cfg.settleMs)
    }
  }

  let subscribed = false
  // 只有真实注册了监听器才算订阅成功。第三条「兜底」曾用 ctx.events.dispatch()
  // 冒充订阅，它只返回 bind 后的回调数组、一个监听器都没挂上，日志却报成功 ——
  // 已删除。
  const attempts = [
    ['ctx.on', () => ctx.on('session/event', onSessionEvent, { global: true })],
    ['ctx.events.on', () => ctx.events.on('session/event', onSessionEvent, { global: true })],
  ]
  for (const [label, run] of attempts) {
    try {
      run()
      subscribed = true
      log('subscribed via', label)
      break
    } catch (error) {
      log('subscribe attempt failed', label, String(error?.message ?? error))
    }
  }
  if (!subscribed) log('subscribe failed: no usable event bus')

  // ── 兜底轮询：不依赖事件总线，直接看会话日志的最新事件 ──────────────
  //   session/event 的派发带 Context.filter 过滤，跨 isolate 订阅有可能收不到；
  //   这里每 POLL_MS 扫一遍 sessions，用游标记住每个会话「已经消费到第几条事件」，
  //   每个 tick 只取新增那一段（readEvents(from) 只读 [from, seq)，没有新增
  //   时返回空数组）。绝不再每个 tick 对每个会话做一次全量拷贝。
  const POLL_MS = cfg.pollMs
  let debugLeft = 3
  /** @type {Map<string, { count: number, type: string }>} 会话 → 已消费到的事件条数与末条类型 */
  const lastSeen = new Map()
  let pollTimer = null

  /** 会话当前事件条数：seq 是 getter（dsh-session 里就是 log.length），O(1)；没有就返回 null。 */
  function totalOf(session) {
    const seq = session?.seq
    return typeof seq === 'number' && Number.isFinite(seq) && seq >= 0 ? seq : null
  }

  /**
   * 取 from（含）之后的新事件。返回空数组表示没有新增。
   * DSH 0.3.0-rc.4 起 Session.readEvents(from) 是正式接口并返回 Promise；
   * 旧内核的同步 snapshotEvents 已标记 @deprecated（新调用被禁止），只留作 fallback。
   */
  async function eventsSince(session, from) {
    const at = Math.max(0, from)
    try {
      const slice = typeof session?.readEvents === 'function'
        ? await session.readEvents(at)
        : session?.snapshotEvents?.(at) ?? []
      return Array.isArray(slice) ? slice : []
    } catch (error) {
      log('session read failed', String(error?.message ?? error))
      return []
    }
  }

  function timeOf(event) {
    // 事件封包里没有 at 字段（合法键只有 type/seq/time/data/surfaceOp/…），时间戳是 time。
    const time = event?.time
    return typeof time === 'number' && Number.isFinite(time) ? time : 0
  }

  /** 末条事件：有 seq 时只切一条，没有 seq 的实现才读一次全量（仅用于启动扫描）。 */
  async function lastEventOf(session) {
    const total = totalOf(session)
    if (total === null) {
      const all = await eventsSince(session, 0)
      return all.length === 0 ? null : all[all.length - 1]
    }
    if (total <= 0) return null
    const slice = await eventsSince(session, total - 1)
    return slice.length === 0 ? null : slice[0]
  }

  /**
   * 在一段新事件里找「一轮开始 / 一轮结束」。
   * 为什么要扫一段而不是只看最后一条：轮询有间隔，一轮里会插进 step/start、
   * tool/call、job/registered 等一堆中间事件，只看最后一条几乎必然漏掉 turn/start。
   * 最后一条是 turn/end 时 started 归零 —— 已经结束的那一轮不算「正在跑」。
   */
  function foldEdge(events) {
    let started = false
    let ended = false
    for (const event of events) {
      const type = String(event?.type ?? '')
      if (type === 'turn/start') started = true
      else if (type === 'turn/end') { ended = true; started = false }
    }
    return { started, ended }
  }

  let pollBusy = false
  async function pollOnce() {
    if (disposed || pollBusy) return
    pollBusy = true
    try {
      const sessions = listSessions()
      if (sessions.length === 0 && lastSeen.size === 0) return
      const live = new Set()
      if (cfg.debug && debugLeft > 0) {
        debugLeft--
        try {
          log('poll-dbg', JSON.stringify(sessions.map((s) => ({
            id: s?.id,
            seq: typeof s?.seq,
            depth: s?.header?.delegationDepth,
            cwd: s?.header?.cwd,
          }))))
        } catch (error) {
          log('poll-dbg failed', String(error?.message ?? error))
        }
      }
      for (const session of sessions) {
        if (disposed) return
        if (!session || typeof session.id !== 'string') continue
        const id = session.id
        // 委托会话不参与，但也要算「还在」，否则它的 lastSeen 会被当成过期清掉
        live.add(id)
        if (isDelegated(session)) {
          lastSeen.delete(id)
          continue
        }
        const prev = lastSeen.get(id)
        if (prev === undefined) {
          // 首见会话：只建基线。有 seq 就直接用它（O(1)），没有 seq 的实现这里读一次长度；
          // 基线之后每 tick 只取新增那一段，不再整份拷贝。
          const total = totalOf(session) ?? (await eventsSince(session, 0)).length
          // 新会话的第一轮往往整段发生在两次轮询之间：末条正好是轮边界时按一次活动处理 ——
          // 旧实现无条件 continue，把新会话的第一轮永久吞掉。
          const type = total > 0 ? String((await lastEventOf(session))?.type ?? '') : ''
          if (disposed) return
          lastSeen.set(id, { count: total, type })
          if (type === 'turn/start') {
            running.add(id)
            if (cfg.pinOnTurnStart) schedulePin(session, 'poll:turn/start', 0)
          } else if (type === 'turn/end') {
            running.delete(id)
            if (cfg.pinOnTurnEnd) schedulePin(session, 'poll:turn/end', cfg.settleMs)
          }
          continue
        }
        const total = totalOf(session)
        if (total !== null) {
          if (total === prev.count) continue
          if (total < prev.count) {
            // 日志被截断 / 会话被替换：重建基线，不要拿旧游标继续切
            lastSeen.set(id, { count: total, type: '' })
            continue
          }
        }
        // 只取新增那一段：中间事件（step/start、tool/call…）都在里面，但不参与判定 ——
        // 只认一轮的开始与结束，否则多任务并行时工作区会在几个位置之间疯狂翻动。
        const fresh = await eventsSince(session, prev.count)
        if (disposed) return
        if (fresh.length === 0) {
          if (total !== null) lastSeen.set(id, { count: total, type: prev.type })
          continue
        }
        const edge = foldEdge(fresh)
        const mark = fresh[fresh.length - 1]
        lastSeen.set(id, {
          count: prev.count + fresh.length,
          type: String(mark?.type ?? prev.type),
        })
        if (edge.started) {
          running.add(id)
          if (cfg.pinOnTurnStart) schedulePin(session, 'poll:turn/start', 0)
          continue
        }
        if (edge.ended) {
          running.delete(id)
          if (cfg.pinOnTurnEnd) schedulePin(session, 'poll:turn/end', cfg.settleMs)
        }
      }
      // 会话结束 / 被关闭后 lastSeen 只增不减会持续泄漏，每轮按当前存活集清理。
      for (const id of [...lastSeen.keys()]) {
        if (!live.has(id)) lastSeen.delete(id)
      }
    } finally {
      pollBusy = false
    }
  }

  function runPoll() {
    void pollOnce().catch((error) => log('poll failed', String(error?.message ?? error)))
  }

  function startPolling() {
    if (pollTimer !== null || disposed) return
    // 建基线：第一轮只记录（末条是轮边界的首见会话除外），避免启动瞬间把所有工作区轮着顶一遍。
    // readEvents 是异步的；pollBusy 防止慢读与下一 tick 重叠。
    runPoll()
    pollTimer = setInterval(runPoll, POLL_MS)
    pollTimer.unref?.()
    log('polling every', String(POLL_MS) + 'ms')
  }

  // ── 启动扫描：把最后活动过的那个工作区顶上去 ───────────────────────
  let startupTimer = null
  function scheduleStartupScan() {
    if (startupTimer !== null || disposed) return
    const delays = cfg.startupScanDelaysMs.length > 0 ? cfg.startupScanDelaysMs : DEFAULTS.startupScanDelaysMs
    let attempt = 0

    const run = async () => {
      startupTimer = null
      if (disposed) return
      attempt++
      const total = delays.length
      const sessions = listSessions()
      /** @type {{ workspaceId: string, at: number }[]} */
      const candidates = []
      for (const session of sessions) {
        if (!session || typeof session.id !== 'string') continue
        if (isDelegated(session)) continue
        const workspaceId = workspaceOf(session)
        if (workspaceId === null) continue
        // 事件封包里没有 at 字段（合法键只有 type/seq/time/data/...），时间戳是 time（毫秒）。
        const lastEvent = await lastEventOf(session)
        if (disposed) return
        candidates.push({ workspaceId, at: timeOf(lastEvent) })
      }
      if (candidates.length === 0) {
        if (attempt < total) {
          log('startup', 'attempt ' + String(attempt) + '/' + String(total),
            sessions.length === 0 ? '没有活动会话，' + String(delays[attempt]) + 'ms 后重试' : '没有可归属的活动会话，' + String(delays[attempt]) + 'ms 后重试')
          startupTimer = setTimeout(() => { void run() }, delays[attempt])
          startupTimer.unref?.()
          return
        }
        log('startup', 'attempt ' + String(attempt) + '/' + String(total), '没有可归属的活动会话，放弃')
        return
      }
      // 同一工作区可能挂着多个会话：取其中最新的活动时间，而不是让后出现的覆盖前面的。
      const latest = new Map()
      for (const candidate of candidates) {
        const seen = latest.get(candidate.workspaceId)
        if (seen === undefined || candidate.at > seen) latest.set(candidate.workspaceId, candidate.at)
      }
      let top = null
      for (const [workspaceId, at] of latest) {
        if (top === null || at > top.at) top = { workspaceId, at }
      }
      if (top === null) return
      log('startup', 'attempt ' + String(attempt) + '/' + String(total),
        'candidates=' + String(candidates.length), 'workspaces=' + String(latest.size), 'target=' + top.workspaceId)
      void pinNow(top.workspaceId, 'startup')
    }

    startupTimer = setTimeout(() => { void run() }, delays[0])
    startupTimer.unref?.()
  }

  // ── 卸载清理 ──────────────────────────────────────────────────────
  /** 清理必须幂等：effect 的 disposer 与 recompose 前的收尾会各调一次。 */
  function cleanup() {
    if (disposed) return
    disposed = true
    if (startupTimer !== null) clearTimeout(startupTimer)
    startupTimer = null
    if (pollTimer !== null) clearInterval(pollTimer)
    pollTimer = null
    if (queueTimer !== null) clearTimeout(queueTimer)
    queueTimer = null
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
    running.clear()
    lastSeen.clear()
    if (liveInstance !== null && liveInstance.instanceId === instanceId) liveInstance = null
    // 只删自己的句柄：recompose 之后新实例已经发布了新句柄，旧 fiber 不能把它抹掉。
    if (globalThis.__dshActiveWorkspacePin === handle) delete globalThis.__dshActiveWorkspacePin
  }

  let disposeRegistered = false
  try {
    ctx.effect(
      () => () => cleanup(),
      'active-workspace-pin.dispose',
    )
    disposeRegistered = true
  } catch (error) {
    // 旧实现把这里整个吞掉：清理干脆没登记，定时器与全局句柄永久泄漏。
    log('dispose unavailable', String(error?.message ?? error))
  }
  if (!disposeRegistered) {
    try {
      const off = ctx?.on?.('dispose', () => cleanup())
      if (typeof off === 'function') {
        disposeRegistered = true
        log('dispose fallback via ctx.on(dispose)')
      }
    } catch (error) {
      log('dispose fallback failed', String(error?.message ?? error))
    }
  }

  /** 手动入口：宿主调试 / 自测用。 */
  const handle = {
    version: VERSION,
    instanceId,
    config: cfg,
    hasRegistry: () => resolveRegistry() !== null,
    order: currentOrder,
    pin: (workspaceId, reason = 'manual') => pinNow(workspaceId, reason),
    running: () => [...running],
    /** 排障：轮询游标大小（会话清理后必须回落，否则是泄漏） */
    lastSeenSize: () => lastSeen.size,
    health: () => ({
      version: VERSION,
      instanceId,
      disposed,
      subscribed,
      disposeRegistered,
      pollLogMs: POLL_MS,
      lastSeen: lastSeen.size,
      running: running.size,
      pending: pending.size,
      lastPinnedId,
      lastWriteAt,
      config: cfg,
      issues,
    }),
    cleanup: () => cleanup(),
  }
  liveInstance = { instanceId, cleanup }
  globalThis.__dshActiveWorkspacePin = handle

  for (const issue of issues) log('config-invalid', issue)

  writeJson(LOG_DIR, 'active-workspace-pin-loaded.json', {
    marker: 'apply',
    version: VERSION,
    instanceId,
    loadedAt: new Date().toISOString(),
    pid: process.pid,
    config: cfg,
    configIssues: issues,
    hasRegistryAtApply: Boolean(resolveRegistry()),
  })

  if (cfg.pinOnStartup) scheduleStartupScan()
  if (cfg.pollFallback !== false) startPolling()
  log('active, pid=' + String(process.pid), 'instance=' + String(instanceId), 'config=' + JSON.stringify(cfg))
}

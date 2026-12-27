import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const SRC = path.join(ROOT, 'host', 'index.js')
const PLUGIN = path.join(ROOT, 'host', 'index.js')
const PKG = path.join(ROOT, 'package.json')

let seq = 0
function makeHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-test-' + (++seq) + '-'))
  process.env.DSH_HOME = dir
  return dir
}
async function loadPlugin(home) {
  process.env.DSH_HOME = home
  const url = pathToFileURL(PLUGIN).href + '?t=' + Date.now() + '-' + (++seq)
  return await import(url)
}
function makeSession(id, cwd, events, header = {}) {
  return {
    id,
    header: { cwd, ...header },
    snapshotEvents(from = 0) { return events.slice(from) },
  }
}
function makeEntities(specs) {
  return specs.map((s) => ({
    id: s.id,
    path: s.path,
    sessionIds: s.sessionIds ?? [],
    ...(s.defaultEnvironmentId !== undefined ? { defaultEnvironmentId: s.defaultEnvironmentId } : {}),
    ...(s.accounts ? { accounts: s.accounts } : {}),
  }))
}
function makeCtx({ entities, sessions, failBus = false, failEventsOn = true }) {
  const writes = []
  const registry = {
    list: () => entities.slice(),
    async insertBefore(id, beforeId) {
      writes.push({ id: String(id), beforeId: beforeId === undefined ? undefined : String(beforeId) })
      const idx = entities.findIndex((e) => String(e.id) === String(id))
      if (idx < 0) throw new Error("cannot reorder unknown workspace '" + id + "'")
      if (beforeId !== undefined && !entities.some((e) => String(e.id) === String(beforeId))) {
        throw new Error("cannot reorder unknown workspace '" + beforeId + "'")
      }
      const [ent] = entities.splice(idx, 1)
      const at = beforeId === undefined
        ? entities.length
        : entities.findIndex((e) => String(e.id) === String(beforeId))
      entities.splice(at, 0, ent)
      return entities.map((e) => String(e.id))
    },
  }
  const bus = []
  const disposers = []
  const ctx = {
    logger: { info() {} },
    workspaceRegistry: registry,
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return { list: () => sessions.slice() }
      return undefined
    },
    on(name, fn, options) {
      if (failBus) throw new Error('no global bus here')
      bus.push({ name, fn, options })
      return () => {}
    },
    events: {
      on() { if (failEventsOn) throw new Error('events.on unavailable'); return () => {} },
      dispatch() { return [] },
      emit() {},
    },
    effect(fn, label) {
      const d = fn()
      disposers.push({ d, label })
      return d
    },
  }
  return { ctx, registry, writes, bus, disposers, entities }
}
function readLog(home) {
  const f = path.join(home, 'logs', 'active-workspace-pin.log')
  try { return fs.readFileSync(f, 'utf8') } catch { return '' }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 回归测试：每一条都断言已修复缺陷不再复现。
// 这些断言只检查通用行为，不含本机证据或内部记录。

// ── B01: 假成功的第三条订阅兜底已删除 ────────────────────────────────
test('B01 no fake subscribe fallback: failure is reported as failure', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wa', path: '/$1', sessionIds: ['s1'] },
    { id: 'wb', path: '/$1', sessionIds: ['s2'] },
  ])
  const s1 = makeSession('s1', '/$1', [{ seq: 0, type: 'turn/start', time: 1 }])
  const { ctx, bus } = makeCtx({
    entities, sessions: [s1], failBus: true, failEventsOn: true,
  })
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false, log: true })
  const log = readLog(home)
  assert.doesNotMatch(log, /subscribed via ctx\.emit/, 'no branch may claim ctx.emit worked')
  assert.match(log, /subscribe failed/, 'the failure must be logged as a failure')
  assert.equal(bus.length, 0, 'and indeed no listener was attached')
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B02: 主路径只挂一个监听器，且带 global ────────────────────────────
test('B02 primary subscribe path attaches exactly one global listener', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wa', path: '/$1', sessionIds: ['s1'] },
    { id: 'wb', path: '/$1', sessionIds: ['s2'] },
  ])
  const { ctx, bus } = makeCtx({ entities, sessions: [], failBus: false })
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false })
  assert.equal(bus.length, 1, 'exactly one session/event listener')
  assert.equal(bus[0].name, 'session/event')
  assert.deepEqual(bus[0].options, { global: true })
  assert.match(readLog(home), /subscribed via ctx\.on/)
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B03: registry.list() 抛错必须留下诊断，不能静默 ───────────────────
test('B03 registry.list() failure is loud and pin reports false', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wa', path: '/$1', sessionIds: ['s1'] },
    { id: 'wb', path: '/$1', sessionIds: ['s2'] },
  ])
  const { ctx } = makeCtx({ entities, sessions: [] })
  ctx.workspaceRegistry = {
    list() { throw new Error("workspace registry order references missing workspace 'wz'") },
    async insertBefore() { throw new Error('should not be called') },
  }
  ctx.get = (n) => (n === 'workspaceRegistry' ? ctx.workspaceRegistry : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false })
  const handle = globalThis.__dshActiveWorkspacePin
  assert.equal(handle.order(), null, 'currentOrder returns null on throw')
  const ok = await handle.pin('wa', 'manual')
  assert.equal(ok, false)
  const log = readLog(home)
  assert.match(log, /fail /, 'a diagnostic line is emitted')
  assert.match(log, /registry\.list\(\) 抛错/, 'and it names the real cause')
  assert.match(log, /missing workspace/, 'the original error text is preserved')
  handle.cleanup()
})

// ── B04: 轮询只取增量，不再每 tick 整份拷贝 ──────────────────────────
test('B04 poll reads only the new slice, never a full copy every tick', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wa', path: '/$1', sessionIds: ['s1'] },
    { id: 'wb', path: '/$1', sessionIds: ['s2'] },
  ])
  const events = []
  for (let i = 0; i < 5000; i++) events.push({ seq: i, type: 'tool/call', time: i })
  let sliceCalls = 0
  let elementsReturned = 0
  let maxSlice = 0
  const s1 = {
    id: 's1',
    header: { cwd: '/$1' },
    get seq() { return events.length },
    snapshotEvents(from = 0) {
      sliceCalls++
      const out = events.slice(from)
      elementsReturned += out.length
      maxSlice = Math.max(maxSlice, out.length)
      return out
    },
  }
  const { ctx } = makeCtx({ entities, sessions: [s1] })
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: true, pollMs: 200 })
  await sleep(700)
  const calls = sliceCalls
  const elems = elementsReturned
  console.log('[B04] calls=' + calls + ' elements=' + elems + ' maxSlice=' + maxSlice)
  // 没有新事件时连 snapshotEvents 都不该调用：700ms / 200ms = 3+ tick，但只有建基线那次读盘。
  assert.ok(maxSlice <= 1, '每个 tick 最多读一条（基线只读末条）')
  assert.ok(elems <= 2, 'total elements read stays O(1), got ' + elems)
  assert.ok(calls <= 3, 'no per-tick full scan, calls=' + calls)
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B04b: 没有 seq getter 的实现也只全量读一次（基线），之后走增量 ────
test('B04b poll without seq getter reads the backlog once, then incrementally', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wa', path: '/$1', sessionIds: ['s1'] },
    { id: 'wb', path: '/$1', sessionIds: ['s2'] },
  ])
  const events = []
  for (let i = 0; i < 2000; i++) events.push({ seq: i, type: 'tool/call', time: i })
  let elementsReturned = 0
  const s1 = {
    id: 's1',
    header: { cwd: '/$1' },
    snapshotEvents(from = 0) {
      const out = events.slice(from)
      elementsReturned += out.length
      return out
    },
  }
  const { ctx } = makeCtx({ entities, sessions: [s1] })
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: true, pollMs: 200 })
  await sleep(600)
  assert.ok(elementsReturned <= 2000 * 2, 'backlog copied once, not once per tick (' + elementsReturned + ')')
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B05: 旧实例的 disposer 不会抹掉新实例的句柄 ───────────────────────
test('B05 old instance disposer leaves the live handle intact', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wa', path: '/$1', sessionIds: ['s1'] },
    { id: 'wb', path: '/$1', sessionIds: ['s2'] },
  ])
  const a = makeCtx({ entities, sessions: [] })
  const b = makeCtx({ entities, sessions: [] })
  const modA = await loadPlugin(home)
  modA.apply(a.ctx, { pinOnStartup: false, pollFallback: false })
  const handleA = globalThis.__dshActiveWorkspacePin
  const modB = await loadPlugin(home)
  modB.apply(b.ctx, { pinOnStartup: false, pollFallback: false })
  const handleB = globalThis.__dshActiveWorkspacePin
  assert.ok(handleB, 'new instance published a handle')
  assert.notEqual(handleB, handleA, 'recompose produced a distinct handle')
  // 模拟 cordis recompose：先建新 fiber，再 dispose 旧 fiber
  a.disposers.at(-1).d()
  assert.equal(globalThis.__dshActiveWorkspacePin, handleB, 'old disposer must not wipe the new handle')
  assert.equal(typeof handleB.instanceId, 'number', 'instance id is exposed for diagnostics')
  handleB.cleanup()
  assert.equal(globalThis.__dshActiveWorkspacePin, undefined, 'own cleanup still releases the handle')
})

// ── B06: 启动扫描按退避重试，会话晚到也能补上 ─────────────────────────
test('B06 startup scan retries with backoff instead of giving up once', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/$1', sessionIds: ['sz'] },
    { id: 'wa', path: '/$1', sessionIds: ['s1'] },
  ])
  const live = []
  const { ctx, writes } = makeCtx({ entities, sessions: live })
  ctx.get = (n) => (n === 'sessions' ? { list: () => live.slice() } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, {
    pinOnStartup: true, pollFallback: false,
    startupScanDelaysMs: [60, 120, 300], cooldownMs: 0, sameWorkspaceCooldownMs: 0,
  })
  await sleep(90)
  const first = readLog(home)
  assert.match(first, /startup attempt 1\/3/, 'first attempt ran')
  assert.match(first, /没有活动会话/, 'and it retried instead of giving up')
  // 会话在第一次扫描之后才出现（真实时序就是这样）
  live.push(makeSession('s1', '/$1', [{ seq: 0, type: 'turn/start', time: 1 }]))
  await sleep(500)
  const after = readLog(home)
  assert.match(after, /target=wa/, 'the retry found the late session')
  assert.equal(writes.length, 1, 'and pinned its workspace')
  assert.deepEqual(entities.map((e) => e.id), ['wa', 'wz'])
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B08: 启动扫描读事件 time（不是不存在的 at）─────────────────────────
test('B08 startup picks the most recently active workspace by event.time', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'w-old', path: '/$1ld', sessionIds: ['s-old'] },
    { id: 'w-new', path: '/$1ew', sessionIds: ['s-new'] },
  ])
  // 真实事件封包：{ type, seq, time, data } —— 没有 at 字段
  const oldSession = makeSession('s-old', '/$1ld', [
    { seq: 0, type: 'turn/start', time: 1000, data: {} },
    { seq: 1, type: 'turn/end', time: 2000, data: {} },
  ])
  const newSession = makeSession('s-new', '/$1ew', [
    { seq: 0, type: 'turn/start', time: 9000000, data: {} },
    { seq: 1, type: 'turn/end', time: 9001000, data: {} },
  ])
  const { ctx, writes } = makeCtx({ entities, sessions: [oldSession, newSession] })
  ctx.get = (n) => (n === 'sessions' ? { list: () => [oldSession, newSession] } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, {
    pinOnStartup: true, pollFallback: false,
    startupScanDelaysMs: [40, 100, 300], cooldownMs: 0, sameWorkspaceCooldownMs: 0,
  })
  await sleep(300)
  const log = readLog(home)
  assert.match(log, /candidates=2/, 'both sessions considered')
  assert.match(log, /target=w-new/, 'the actually-active workspace wins')
  assert.equal(writes.length, 1)
  assert.equal(entities[0].id, 'w-new', 'w-new is pinned to the top')
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B09: 同一工作区的多个会话取 Math.max 聚合 ─────────────────────────
test('B09 startup aggregates per workspace and orders by real timestamps', async () => {
  const home = makeHome()
  // wb 先占住 index 0：只有这样才能看出 wa 真的被顶上去了
  const entities = makeEntities([
    { id: 'wb', path: '/$1', sessionIds: ['s3'] },
    { id: 'wa', path: '/$1', sessionIds: ['s1', 's2'] },
  ])
  const s1 = makeSession('s1', '/$1', [{ seq: 0, type: 'turn/end', time: 5, data: {} }])
  const s2 = makeSession('s2', '/$1', [{ seq: 0, type: 'turn/end', time: 120, data: {} }])
  const s3 = makeSession('s3', '/$1', [{ seq: 0, type: 'turn/end', time: 99, data: {} }])
  const live = [s1, s2, s3]
  const { ctx, writes } = makeCtx({ entities, sessions: live })
  ctx.get = (n) => (n === 'sessions' ? { list: () => live.slice() } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, {
    pinOnStartup: true, pollFallback: false,
    startupScanDelaysMs: [40, 100, 300], cooldownMs: 0, sameWorkspaceCooldownMs: 0,
  })
  await sleep(300)
  const log = readLog(home)
  assert.match(log, /candidates=3 workspaces=2/, 'three sessions fold into two workspaces')
  assert.match(log, /target=wa/, 'wa newest event is t=120 > wb t=99')
  assert.equal(writes.length, 1)
  assert.equal(entities[0].id, 'wa', 'wa moved to the top')
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B07: 版本与 test 脚本一致 ────────────────────────────────────────
test('B07 package.json version matches host VERSION and test script is runnable', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const mod = await import('file://' + SRC.split('\\').join('/') + '?v=' + Date.now())
  assert.ok(mod.VERSION, 'VERSION is exported')
  assert.equal(mod.VERSION, pkg.version, 'package.json and host VERSION agree')
  assert.equal(pkg.scripts.test, 'node --test test/*.test.mjs', 'glob form works on Node 24')
})

// ── B10: 冷却检查与写盘串行化 ────────────────────────────────────────
test('B10 concurrent pins cannot both pass the cooldown check', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/$1', sessionIds: ['sz'] }, // 占住 index 0
    { id: 'wa', path: '/$1', sessionIds: ['sa'] },
    { id: 'wb', path: '/$1', sessionIds: ['sb'] },
  ])
  const { ctx, registry, writes } = makeCtx({ entities, sessions: [] })
  const slow = registry.insertBefore.bind(registry)
  registry.insertBefore = async (id, beforeId) => {
    await sleep(50)
    return slow(id, beforeId)
  }
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false, cooldownMs: 2500 })
  const handle = globalThis.__dshActiveWorkspacePin
  const [r1, r2] = await Promise.all([handle.pin('wa', 'race-a'), handle.pin('wb', 'race-b')])
  assert.equal(writes.length, 1, 'the second request is throttled, not written')
  assert.equal(r1, true, 'first pin wins')
  assert.equal(r2, false, 'second one is queued')
  assert.match(readLog(home), /throttle wb/)
  handle.cleanup()
})

// ── B11: 日志超上限轮转 ──────────────────────────────────────────────
test('B11 oversized log is rotated instead of growing forever', async () => {
  const home = makeHome()
  const f = path.join(home, 'logs', 'active-workspace-pin.log')
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, 'x'.repeat(50 * 1024 * 1024))
  const entities = makeEntities([{ id: 'wa', path: '/$1', sessionIds: ['s1'] }])
  const { ctx } = makeCtx({ entities, sessions: [] })
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false, maxLogBytes: 4096 })
  const size = fs.statSync(f).size
  assert.ok(size < 1024 * 1024, 'fresh log after rotation, got ' + size)
  assert.ok(fs.existsSync(f + '.1'), 'previous generation kept as .log.1')
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B12: lastSeen 按存活集清理 ──────────────────────────────────────
test('B12 poll evicts closed sessions from lastSeen', async () => {
  const home = makeHome()
  const entities = makeEntities([{ id: 'wa', path: '/$1', sessionIds: [] }])
  const live = []
  for (let i = 0; i < 40; i++) {
    live.push(makeSession('s' + i, '/$1', [{ seq: 0, type: 'turn/end', time: i, data: {} }]))
  }
  const { ctx } = makeCtx({ entities, sessions: live })
  ctx.get = (n) => (n === 'sessions' ? { list: () => live.slice() } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: true, pollMs: 200, cooldownMs: 60000 })
  await sleep(350)
  const handle = globalThis.__dshActiveWorkspacePin
  assert.ok(handle.lastSeenSize() > 0, 'baseline recorded while sessions are alive')
  live.length = 0
  await sleep(600)
  assert.equal(handle.lastSeenSize(), 0, 'closed sessions are evicted, no leak')
  handle.cleanup()
})

// ── B13: 新会话的第一轮会被捕获 ─────────────────────────────────────
test('B13 poll captures the first turn of a newly created session', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/$1', sessionIds: ['sz'] },  // 占住 index 0
    { id: 'wa', path: '/$1', sessionIds: ['sa'] },
  ])
  const live = []
  const { ctx, writes } = makeCtx({ entities, sessions: [] })
  ctx.get = (n) => (n === 'sessions' ? { list: () => live.slice() } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: true, pollMs: 200, settleMs: 0, cooldownMs: 0 })
  await sleep(250)   // 建基线（此刻没有任何会话）
  live.push(makeSession('sa', '/$1', [
    { seq: 0, type: 'turn/start', time: 1, data: {} },
    { seq: 1, type: 'step/start', time: 2, data: {} },
    { seq: 2, type: 'turn/end', time: 3, data: {} },
  ]))
  await sleep(900)
  const log = readLog(home)
  assert.ok(writes.length >= 1, 'the first turn was not swallowed as a baseline')
  assert.deepEqual(entities.map((e) => e.id), ['wa', 'wz'])
  assert.match(log, /poll:turn\/end/)
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B13b: 首见会话末条是 turn/start 时算作正在跑 ─────────────────────
test('B13b freshly seen session with a pending turn is marked running', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/$1', sessionIds: ['sz'] },
    { id: 'wa', path: '/$1', sessionIds: ['sa'] },
  ])
  const live = []
  const { ctx } = makeCtx({ entities, sessions: [] })
  ctx.get = (n) => (n === 'sessions' ? { list: () => live.slice() } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: true, pollMs: 200, cooldownMs: 0 })
  await sleep(250)
  live.push(makeSession('sa', '/$1', [{ seq: 0, type: 'turn/start', time: 5, data: {} }]))
  await sleep(500)
  const handle = globalThis.__dshActiveWorkspacePin
  assert.deepEqual(handle.running(), ['sa'], 'the in-flight turn is tracked')
  handle.cleanup()
})

// ── B14: patch 文件暴露 config 段 ───────────────────────────────────
test('B14 patch file exposes a full config section', async () => {
  const yml = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(yml, /config:/, 'insert entry carries a config block')
  for (const key of ['cooldownMs', 'settleMs', 'pollMs', 'startupScanDelaysMs', 'maxLogBytes']) {
    assert.ok(yml.includes(key), 'config documents ' + key)
  }
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  assert.match(readme, /cooldownMs|settleMs/, 'README documents the same tunables')
})

// ── B15: 配置归一与钳制 ─────────────────────────────────────────────
test('B15 invalid config is normalized, clamped and logged', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/$1', sessionIds: ['sz'] },
    { id: 'wa', path: '/$1', sessionIds: ['sa'] },
  ])
  const { ctx } = makeCtx({ entities, sessions: [] })
  const mod = await loadPlugin(home)
  mod.apply(ctx, {
    pinOnStartup: false, pollFallback: false,
    cooldownMs: 'abc', settleMs: -5, pollMs: 10, nonsense: 1,
  })
  const cfg = globalThis.__dshActiveWorkspacePin.config
  assert.equal(cfg.cooldownMs, 2500, 'non-numeric falls back to the default')
  assert.equal(cfg.settleMs, 0, 'negative is clamped to the lower bound')
  assert.equal(cfg.pollMs, 200, 'below-minimum poll interval is clamped')
  assert.equal(Object.hasOwn(cfg, 'nonsense'), false, 'unknown keys never reach the runtime config')
  const log = readLog(home)
  assert.match(log, /config-invalid/)
  assert.match(log, /cooldownMs/)
  globalThis.__dshActiveWorkspacePin?.cleanup?.()
})

// ── B16: 卸载后不再写盘 ─────────────────────────────────────────────
test('B16 dispose aborts in-flight pins and blocks new ones', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/$1', sessionIds: ['sz'] },
    { id: 'wa', path: '/$1', sessionIds: ['sa'] },
  ])
  const { ctx, registry, writes, disposers } = makeCtx({ entities, sessions: [] })
  const slow = registry.insertBefore.bind(registry)
  registry.insertBefore = async (id, beforeId) => { await sleep(80); return slow(id, beforeId) }
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false, cooldownMs: 0 })
  const handle = globalThis.__dshActiveWorkspacePin
  const pendingPin = handle.pin('wa', 'inflight')
  await sleep(10)
  disposers.at(-1).d()            // 插件被卸载
  const ok = await pendingPin
  assert.equal(ok, false, 'an in-flight pin must not report success after disposal')
  assert.match(readLog(home), /abort wa/)
  const before = writes.length
  const after = await handle.pin('wa', 'after-dispose')
  assert.equal(after, false, 'new pins are refused once disposed')
  assert.equal(writes.length, before, 'no registry write after dispose')
})

// ── B17: ctx.effect 抛错时仍有清理路径 ──────────────────────────────
test('B17 effect failure falls back to a dispose listener and is logged', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/$1', sessionIds: ['sz'] },
    { id: 'wa', path: '/$1', sessionIds: ['sa'] },
  ])
  const live = []
  const { ctx, bus } = makeCtx({ entities, sessions: [] })
  ctx.effect = () => { throw new Error('fiber not active yet') }
  ctx.get = (n) => (n === 'sessions' ? { list: () => live.slice() } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: true, pollMs: 200 })
  await sleep(300)
  const log = readLog(home)
  assert.match(log, /dispose unavailable/, 'the failure is recorded')
  assert.match(log, /dispose fallback/, 'and a fallback teardown was registered')
  assert.ok(bus.some((entry) => entry.name === 'dispose'), 'dispose listener present on the context')
  const handle = globalThis.__dshActiveWorkspacePin
  assert.ok(handle, 'handle published anyway')
  handle.cleanup()
  assert.equal(globalThis.__dshActiveWorkspacePin, undefined, 'cleanup still reachable')
})

// ── B18: 日志仍是同步写，且 pin 的每条分支都有日志 ────────────────────
test('B18 logging stays observable: sync append plus a line per branch', async () => {
  const src = fs.readFileSync(SRC, 'utf8')
  assert.match(src, /appendFileSync\(logFile/, 'synchronous append on every log() call')
  assert.match(src, /rotateIfOversized/, 'rotation guard sits in front of the append')
  for (const b of ['skip', 'throttle', 'pin', 'fail']) {
    assert.ok(src.includes("log('" + b + "'"), 'logs on ' + b)
  }
  for (const b of ['config-invalid', 'dispose unavailable', 'abort', 'subscribed via']) {
    assert.ok(src.includes("log('" + b + "'"), 'logs on ' + b)
  }
})

// ── B19: 轮询走当前内核的异步 readEvents，不再调用已弃用的 snapshotEvents ──
test('B19 poll consumes async readEvents and never calls deprecated snapshotEvents', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/ws/wz', sessionIds: ['sz'] },
    { id: 'wa', path: '/ws/wa', sessionIds: ['sa'] },
  ])
  const events = [{ seq: 0, type: 'turn/start', time: 1, data: {} }]
  const reads = []
  let snapshotCalls = 0
  const sa = {
    id: 'sa',
    header: { cwd: '/ws/wa' },
    get seq() { return events.length },
    async readEvents(from = 0) {
      reads.push(from)
      await Promise.resolve()
      return events.slice(from)
    },
    snapshotEvents() {
      snapshotCalls++
      throw new Error('deprecated snapshotEvents must not be called when readEvents exists')
    },
  }
  const live = [sa]
  const { ctx, writes } = makeCtx({ entities, sessions: live })
  ctx.get = (n) => (n === 'sessions' ? { list: () => live.slice() } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, {
    pinOnStartup: false, pollFallback: true, pollMs: 200, settleMs: 0,
    cooldownMs: 0, sameWorkspaceCooldownMs: 0,
  })
  await sleep(80)
  assert.equal(snapshotCalls, 0, 'deprecated sync API is never touched')
  assert.ok(reads.includes(0), 'first-seen turn/start is read through readEvents')
  assert.equal(writes.length, 1, 'the pending turn pins its workspace')
  assert.deepEqual(entities.map((e) => e.id), ['wa', 'wz'])
  // 把顺序还原，再追加一段带中间事件的 turn：轮询必须从游标增量读并识别 turn/end。
  const [wa, wz] = entities
  entities.splice(0, entities.length, wz, wa)
  events.push(
    { seq: 1, type: 'step/start', time: 2, data: {} },
    { seq: 2, type: 'turn/end', time: 3, data: {} },
  )
  await sleep(350)
  assert.equal(snapshotCalls, 0, 'incremental poll also uses readEvents')
  assert.ok(reads.includes(1), 'the next read starts at the previous cursor')
  assert.equal(writes.length, 2, 'turn/end inside the async batch pins again')
  assert.deepEqual(entities.map((e) => e.id), ['wa', 'wz'])
  assert.equal(globalThis.__dshActiveWorkspacePin.running().length, 0, 'turn/end clears running')
  globalThis.__dshActiveWorkspacePin.cleanup()
})

// ── B20: 当前内核把 delegationDepth 放在 header 顶层，子代理会话不参与置顶 ──
test('B20 delegated header (origin/parentSession/delegationDepth) is skipped by bus, poll and startup', async () => {
  const home = makeHome()
  const entities = makeEntities([
    { id: 'wz', path: '/ws/wz', sessionIds: ['sz'] },
    { id: 'wa', path: '/ws/wa', sessionIds: ['sa'] },
  ])
  const delegated = makeSession('sc', '/ws/wa', [
    { seq: 0, type: 'turn/start', time: 1, data: {} },
    { seq: 1, type: 'turn/end', time: 2, data: {} },
  ], { origin: 'subagent', parentSession: 'sp', delegationDepth: 1 })
  const { ctx, writes, bus } = makeCtx({ entities, sessions: [delegated] })
  ctx.get = (n) => (n === 'sessions' ? { list: () => [delegated] } : undefined)
  const mod = await loadPlugin(home)
  mod.apply(ctx, {
    pinOnStartup: true, pollFallback: true, pollMs: 200, settleMs: 0,
    startupScanDelaysMs: [30], cooldownMs: 0, sameWorkspaceCooldownMs: 0,
  })
  const handler = bus.find((entry) => entry.name === 'session/event')
  assert.ok(handler, 'real bus subscription was registered')
  handler.fn(delegated, { type: 'turn/start', seq: 0, time: 1 })
  handler.fn(delegated, { type: 'turn/end', seq: 1, time: 2 })
  await sleep(300)
  assert.equal(writes.length, 0, 'no pin from bus, poll or startup')
  assert.equal(globalThis.__dshActiveWorkspacePin.running().length, 0, 'running never tracks a delegated turn')
  assert.deepEqual(entities.map((e) => e.id), ['wz', 'wa'])
  globalThis.__dshActiveWorkspacePin.cleanup()
})

// ── B21: 包声明当前内核兼容范围，文档与脚本同步 ──────────────────────
test('B21 package declares the verified DSH kernel range and README documents it', async () => {
  const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'))
  assert.equal(pkg.engines?.dsh, '^0.4.0-rc.1', 'app-boot checks engines.dsh alone')
  assert.equal(pkg.scripts?.['test:kernel'], 'node test/kernel-contract.mjs')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.ok(pkg.files.includes('host') && pkg.files.includes('cordis.patch.yml'))
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  assert.match(readme, /0\.4\.0-rc\.1/, 'README names the kernel version this release was verified on')
  assert.match(readme, /engines\.dsh/, 'README explains the compatibility range')
  assert.match(readme, /readEvents/, 'README records the session read API used by polling')
})

// ── B22: 0.4.0 v3 存储域：无 workspace.path，经 environments.mainDirectory 解析主目录 ──
test('B22 v3 workspaces resolve directory through registry.environments.mainDirectory', async () => {
  const home = makeHome()
  const dirs = new Map([['env-a', path.join(home, 'wa')], ['env-b', path.join(home, 'wb')]])
  const entities = makeEntities([
    { id: 'wz', path: undefined, sessionIds: [], defaultEnvironmentId: 'env-z' },
    { id: 'wa', path: undefined, sessionIds: [], defaultEnvironmentId: 'env-a' },
    { id: 'wb', path: undefined, sessionIds: [], defaultEnvironmentId: 'env-b' },
  ])
  const sA = makeSession('sa', path.join(home, 'wa'), [{ seq: 0, type: 'turn/start', time: 1 }])
  const { ctx, writes } = makeCtx({ entities, sessions: [sA] })
  ctx.workspaceRegistry.environments = {
    mainDirectory(id) {
      if (!dirs.has(id)) throw new Error("unknown environment '" + id + "'")
      return dirs.get(id)
    },
  }
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false, log: true })
  const ok = await globalThis.__dshActiveWorkspacePin.pin('wa', 'manual')
  assert.equal(ok, true, 'pin resolved by cwd via environments.mainDirectory')
  assert.deepEqual(writes, [{ id: 'wa', beforeId: 'wz' }])
  assert.deepEqual(entities.map((e) => e.id), ['wa', 'wz', 'wb'])
  globalThis.__dshActiveWorkspacePin.cleanup()
})

// ── B23: v3 允许同目录多工作区：并列命中时按 cwd 兜底必须放弃而不是乱顶 ──
test('B23 v3 ambiguous shared directory is not guessed by cwd fallback', async () => {
  const home = makeHome()
  const shared = path.join(home, 'shared')
  const entities = makeEntities([
    { id: 'wz', path: undefined, sessionIds: [], defaultEnvironmentId: 'env-z' },
    { id: 'w1', path: undefined, sessionIds: [], defaultEnvironmentId: 'env-1' },
    { id: 'w2', path: undefined, sessionIds: [], defaultEnvironmentId: 'env-2' },
  ])
  const s = makeSession('s1', path.join(shared, 'sub'), [{ seq: 0, type: 'turn/start', time: 1 }])
  const { ctx, writes, bus } = makeCtx({ entities, sessions: [s] })
  ctx.workspaceRegistry.environments = {
    mainDirectory(id) {
      if (id === 'env-z') return path.join(home, 'wz')
      return shared
    },
  }
  const mod = await loadPlugin(home)
  mod.apply(ctx, { pinOnStartup: false, pollFallback: false, log: true })
  assert.equal(bus.length, 1, 'event listener attached')
  bus[0].fn(s, { type: 'turn/start', seq: 0, time: 1 })
  await sleep(60)
  assert.equal(writes.length, 0, 'ambiguous cwd mapping must not guess a workspace')
  assert.deepEqual(entities.map((e) => e.id), ['wz', 'w1', 'w2'])
  assert.match(readLog(home), /归属不唯一/, 'the ambiguity is logged')
  globalThis.__dshActiveWorkspacePin.cleanup()
})

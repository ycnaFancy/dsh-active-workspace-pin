// Opt-in contract check against an installed DSH kernel. Not part of `npm test`:
// it loads real Cordis / app-boot / SessionStore modules from the directory given
// on the command line (or DSH_KERNEL_DIR), and never writes to the installation.
//
//   node test/kernel-contract.mjs "D:/Agent/DeepSeek Harness/resources/app/dsh/node_modules"
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const modulesDir = process.argv[2] || process.env.DSH_KERNEL_DIR
if (!modulesDir) {
  console.error('usage: node test/kernel-contract.mjs <dsh node_modules directory>')
  process.exit(2)
}
const NM = path.resolve(modulesDir)
const PKG = (name) => path.join(NM, '@deepseek-ai', name)
const ENTRY = (name) => pathToFileURL(path.join(PKG(name), 'lib', 'index.js')).href
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function loadKernel() {
  const dshPkg = JSON.parse(fs.readFileSync(path.join(PKG('dsh'), 'package.json'), 'utf8'))
  const boot = await import(ENTRY('dsh-app-boot'))
  const cordis = await import(ENTRY('cordis'))
  const sessionStore = await import(ENTRY('dsh-session-store'))
  const session = await import(ENTRY('dsh-session'))
  const sessionData = await import(ENTRY('dsh-session-data'))
  const workspace = await import(ENTRY('dsh-workspace'))
  return { dshPkg, boot, cordis, sessionStore, session, sessionData, workspace }
}

const kernel = await loadKernel()
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const runtimeVersion = kernel.dshPkg.version
console.log('kernel', runtimeVersion, 'cordis', JSON.parse(fs.readFileSync(path.join(PKG('cordis'), 'package.json'), 'utf8')).version)

// 1) Manifest compatibility: the kernel's own checker must accept this package
//    on its runtime version, and the range must stop before the next minor line.
assert.equal(kernel.boot.getDshRuntimeVersion(), runtimeVersion, 'app-boot reports the installed kernel version')
assert.equal(kernel.boot.evaluatePluginCompatibility(manifest, {}, runtimeVersion), undefined, 'engines.dsh accepts the installed kernel')
const future = kernel.boot.evaluatePluginCompatibility(manifest, {}, '0.5.0-rc.1')
assert.ok(future, 'the declared range rejects the next minor line')
assert.deepEqual(future.requirements, { 'engines.dsh': manifest.engines.dsh })
console.log('PASS manifest.compatibility', runtimeVersion, 'accepted; 0.5.0-rc.1 rejected by', manifest.engines.dsh)

// 2) Bundle patch: resolve the package's dsh.bundle.patch exactly as host boot does,
//    parse it with app-boot's loader, and compose it into a loader entry.
const patchPaths = kernel.boot.bundlePatchPaths(ROOT, manifest.dsh.bundle)
assert.deepEqual(patchPaths, [path.join(ROOT, 'cordis.patch.yml')])
const patches = kernel.boot.loadOptionalPatches('kernel-contract', patchPaths[0])
const entries = kernel.boot.composeEntries([patches])
assert.equal(entries.length, 1, 'patch composes to one loader entry')
assert.equal(entries[0].id, 'dsh-active-workspace-pin')
assert.equal(entries[0].name, 'dsh-active-workspace-pin')
assert.equal(entries[0].config.pollMs, 800)
assert.deepEqual(entries[0].config.startupScanDelaysMs, [1500, 4000, 10000])
console.log('PASS patch.compose id=' + entries[0].id, 'configKeys=' + Object.keys(entries[0].config).length)

// Public contracts this plugin calls on the real WorkspaceRegistry. The registry
// instance itself needs storageDomain + sessionPersistence, so the integration
// below injects a narrowly shaped double with the same list()/insertBefore()
// signatures and DOM-insertBefore semantics. Since DSH 0.4.0 the workspace
// storage domain is v3: the directory lives on the default environment, read
// through registry.environments.mainDirectory(defaultEnvironmentId), and the
// Workspace object no longer exposes a `path`.
assert.equal(typeof kernel.workspace.WorkspaceRegistry.prototype.list, 'function')
assert.equal(typeof kernel.workspace.WorkspaceRegistry.prototype.insertBefore, 'function')
assert.equal(kernel.workspace.WorkspaceRegistry.prototype.path, undefined, 'Workspace has no path in v3')
assert.equal(typeof kernel.sessionStore.Session.prototype.readEvents, 'function')
assert.equal(typeof kernel.sessionStore.SessionStore.prototype.list, 'function')
assert.equal(typeof kernel.workspace.WorkspaceRegistry.prototype.environments, 'undefined', 'environments is an instance field, not a prototype getter')
console.log('PASS kernel.exports WorkspaceRegistry.list/insertBefore(environments.mainDirectory) Session.readEvents SessionStore.list')

// 3) Real Cordis + real SessionStore + real Session objects. Only the workspace
//    registry is a double (its writes are what the plugin drives).
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pin-kernel-contract-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
let ctx
let storeFiber
let pinFiber
const detach = []
let snapshotCalls = 0
try {
  const { Context } = kernel.cordis
  const { SessionStore, Session } = kernel.sessionStore
  const { ArraySessionData } = kernel.sessionData
  const plugin = await import(pathToFileURL(path.join(ROOT, 'host', 'index.js')).href + '?contract=' + Date.now())
  assert.equal(plugin.name, 'dsh-active-workspace-pin')
  assert.equal(plugin.VERSION, manifest.version)
  assert.ok(Array.isArray(plugin.inject))

  const wsPath = (id) => path.join(os.tmpdir(), 'dsh-pin-contract-ws', id)
  const envDirs = new Map([['env-wz', wsPath('wz')], ['env-wa', wsPath('wa')], ['env-wb', wsPath('wb')]])
  let order = ['wz', 'wa', 'wb']
  const writes = []
  const registry = {
    environments: {
      mainDirectory(envId) {
        if (!envDirs.has(envId)) throw new Error("unknown environment '" + envId + "'")
        return envDirs.get(envId)
      },
    },
    list() {
      // v3 projection: no path field; cwd fallback must go through environments.mainDirectory().
      return order.map((id) => ({
        id,
        defaultEnvironmentId: 'env-' + id,
        sessionIds: [],
        accounts() { return false },
      }))
    },
    async insertBefore(id, beforeId) {
      if (!order.includes(id)) throw new Error("cannot reorder unknown workspace '" + id + "'")
      if (beforeId !== undefined && !order.includes(beforeId)) throw new Error("cannot reorder unknown workspace '" + beforeId + "'")
      writes.push([id, beforeId])
      const without = order.filter((item) => item !== id)
      const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
      order = [...without.slice(0, at), id, ...without.slice(at)]
      return order.slice()
    },
  }
  const setOrder = (next) => { order = [...next] }

  ctx = new Context()
  ctx.provide('workspaceRegistry', registry)
  storeFiber = ctx.plugin(SessionStore)
  await storeFiber
  const store = ctx.get('sessions')
  assert.ok(store instanceof SessionStore, 'real SessionStore is the sessions service')

  const makeReal = (id, cwd, meta = {}) => {
    const header = kernel.session.buildSessionHeader(id, { cwd, ...meta })
    const log = kernel.session.checkSessionLog(id, header, undefined, 0, 'create')
    return Session.fromData(new ArraySessionData(log, undefined), { mode: 'create', projections: [] })
  }
  const announce = (session) => {
    const off = store.enter(session)
    store.announce(session)
    detach.push(off)
  }

  // Pre-existing session: its events are on disk-like log before the plugin loads.
  // Startup scan and poll baseline must read them through the async readEvents().
  const sa = makeReal('sa', wsPath('wa'))
  announce(sa)
  sa.append('turn/start', {})
  sa.append('turn/end', {})
  let readCalls = 0
  const readEvents = sa.readEvents.bind(sa)
  sa.readEvents = (...args) => { readCalls++; return readEvents(...args) }
  sa.snapshotEvents = () => {
    snapshotCalls++
    throw new Error('plugin called deprecated synchronous snapshotEvents')
  }

  pinFiber = ctx.plugin(plugin, {
    pinOnStartup: true,
    startupScanDelaysMs: [40],
    pollFallback: true,
    pollMs: 200,
    settleMs: 10,
    cooldownMs: 0,
    sameWorkspaceCooldownMs: 0,
    log: true,
    debug: false,
  })
  await pinFiber
  assert.equal(pinFiber.state, 2, 'plugin fiber is active')
  const handle = globalThis.__dshActiveWorkspacePin
  assert.ok(handle, 'plugin published its handle')
  assert.equal(handle.health().subscribed, true, 'ctx.on subscription succeeded on real Cordis')
  assert.equal(handle.health().disposeRegistered, true, 'ctx.effect registered the disposer')
  await sleep(120)
  assert.ok(readCalls >= 1, 'startup/poll read the real session via readEvents')
  assert.equal(snapshotCalls, 0, 'snapshotEvents was never touched')
  assert.equal(order[0], 'wa', 'startup/poll pinned the pre-existing session workspace')
  assert.ok(writes.length >= 1 && writes.every(([id]) => id === 'wa'))
  const logText = () => fs.readFileSync(path.join(home, 'logs', 'active-workspace-pin.log'), 'utf8')
  assert.match(logText(), /pin wa \((?:poll:turn\/end|startup)\)/)
  assert.match(logText(), /subscribed via ctx\.on/)
  console.log('PASS real.startup+readEvents readCalls=' + readCalls, 'snapshotCalls=' + snapshotCalls, 'order=' + order.join(','))

  // Real bus path: Session.append -> SessionStore #appendEvents -> Cordis dispatch -> plugin.
  const sb = makeReal('sb', wsPath('wb'))
  announce(sb)
  const beforeBus = writes.length
  sb.append('turn/start', {})
  assert.ok(handle.running().includes('sb'), 'turn/start arrived over the real bus synchronously')
  await sleep(40)
  assert.ok(writes.length > beforeBus, 'bus:turn/start triggered a registry write')
  assert.equal(order[0], 'wb', 'new session workspace moved to the top')
  assert.match(logText(), /pin wb \(bus:turn\/start\)/)
  setOrder(['wa', 'wz', 'wb'])
  const beforeEnd = writes.length
  sb.append('turn/end', {})
  assert.ok(!handle.running().includes('sb'), 'turn/end over the real bus cleared running')
  await sleep(50)
  assert.ok(writes.length > beforeEnd, 'bus:turn/end triggered a registry write')
  assert.equal(order[0], 'wb')
  assert.match(logText(), /pin wb \(bus:turn\/end\)/)
  console.log('PASS real.bus turn/start+turn/end writes=' + JSON.stringify(writes))

  // Current kernel stores delegationDepth at SessionHeader top level.
  const sc = makeReal('sc', wsPath('wb'), { origin: 'subagent', parentSession: 'sb', delegationDepth: 1 })
  assert.equal(sc.header.delegationDepth, 1)
  announce(sc)
  const beforeDelegated = writes.length
  sc.append('turn/start', {})
  assert.ok(!handle.running().includes('sc'), 'delegated session is not tracked')
  await sleep(260) // cross at least one 200 ms poll tick
  assert.equal(writes.length, beforeDelegated, 'delegated session caused no write on bus or poll')
  assert.ok(!handle.running().includes('sc'))
  assert.equal(snapshotCalls, 0)
  console.log('PASS real.delegated depth=1 skipped; no writes, not running')

  // Fiber disposal must detach the bus listener and stop timers.
  const beforeDispose = writes.length
  await pinFiber.dispose()
  pinFiber = null
  assert.equal(globalThis.__dshActiveWorkspacePin, undefined, 'disposer cleared the global handle')
  setOrder(['wa', 'wz', 'wb'])
  sb.append('turn/start', {})
  await sleep(260)
  assert.equal(writes.length, beforeDispose, 'no bus or poll write after disposal')
  assert.equal(order[0], 'wa')
  console.log('PASS real.dispose no writes after fiber disposal')

  for (const off of detach.splice(0).reverse()) off()
  await storeFiber.dispose()
  storeFiber = null
  await ctx.fiber.dispose()
  ctx = null
  console.log('PASS kernel contract complete')
} catch (error) {
  console.error('FAIL kernel contract:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  try { if (pinFiber) await pinFiber.dispose() } catch {}
  try { if (storeFiber) await storeFiber.dispose() } catch {}
  try { if (ctx) await ctx.fiber.dispose() } catch {}
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
}

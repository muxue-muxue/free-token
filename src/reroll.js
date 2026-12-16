// 换路提速：拦截 llm/stream，会话第一请求缓冲一小段判速，慢则换 id 重发，取快的一次。
//
// 从 dsh-plugin-opencode-route 抽取，去掉 A/B 实验（用户明确不要）。
// 只作用于 provider === 'opencode-lite' 且（可选）免费表内的模型。
//
// 会话 id 说明：这里改的 options.sessionId 只是「种子」（session-<uuid>），
// 由适配器 stream() 用 mintSessionIdentifier(seed) 铸造成合法 ses_ id 再发网关。
// 本模块不伪造 ses_ id。
//
// 与 observe.js 的分工：本模块维护内存状态（baselines/recent/counters/rerollStatus），
// 并通过 onEvent() 把日志行推给 observe.js 落盘。observe.js 读 shared 提供徽标数据。

import { randomUUID } from 'node:crypto'
import { PROBE_OPTION_KEY, PROBE_OPTION_VALUE } from './probe.js'

const PROVIDER = 'opencode-lite'
const PLAUSIBLE_TPS = 1000
const MAP_CAP = 2000
const STALE_MS = 86_400_000
const PRUNE_MS = 600_000

export const DEFAULTS = {
  enabled: true,
  dryRun: false,
  windowMs: 2000,
  thresholdTps: 150,
  maxRetries: 3,
  maxPromptTokens: 60000,
}

/** 共享状态：observe.js 读取它渲染徽标；也是重启后用日志恢复的目标。 */
export const shared = {
  baselines: new Map(),     // key -> {tps,ttfb,n,lastInput,out,decode,at}
  rerollStatus: new Map(),  // sessionId -> {active,attempt,early,at}
  recent: [],               // 最近的日志行（turn/reroll/plugin）
  counters: { requests: 0, attempts: 0, aborted: 0, failures: 0 },
  listeners: new Set(),     // 事件订阅者（observe 用它写日志）
  config: { ...DEFAULTS },
}

/** observe.js 订阅事件；返回取消订阅函数。 */
export function onEvent(listener) {
  shared.listeners.add(listener)
  return () => shared.listeners.delete(listener)
}

function pushEvent(row) {
  const withTs = { ts: new Date().toISOString(), ...row }
  shared.recent.push(withTs)
  if (shared.recent.length > 200) shared.recent.shift()
  for (const fn of shared.listeners) {
    try { fn(withTs) } catch { /* 日志订阅失败不影响请求 */ }
  }
}

export function shapeOf(responseId) {
  if (!responseId) return 'none'
  if (responseId.startsWith('gw-')) return 'gw'
  if (responseId.startsWith('chatcmpl')) return 'chatcmpl'
  if (responseId.startsWith('msg_')) return 'msg'
  if (/^[0-9a-f]{32}$/.test(responseId)) return 'hex32'
  if (/^[0-9a-f]{40}$/.test(responseId)) return 'hex40'
  if (/^[0-9a-f]{48,56}$/.test(responseId)) return 'hex48'
  return 'other'
}

function isTokenChunk(chunk) {
  switch (chunk?.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text !== ''
    case 'tool-call-delta':
      return chunk.argumentsDelta !== '' || chunk.name !== undefined
    default:
      return false
  }
}

function chunkChars(chunk) {
  if (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta') return String(chunk.text ?? '').length
  if (chunk?.type === 'tool-call-delta') return (chunk.argumentsDelta?.length ?? 0) + (chunk.name?.length ?? 0)
  return 0
}

function pairKey(provider, sessionId) {
  return `${provider}\u0000${sessionId}`
}

function capMap(map) {
  while (map.size > MAP_CAP) map.delete(map.keys().next().value)
}

function pruneStale() {
  const cutoff = Date.now() - STALE_MS
  for (const [key, base] of shared.baselines) if ((base.at ?? 0) < cutoff) shared.baselines.delete(key)
}

/** 首条 prompt 的上下文大小；取不到按 0（允许换路）。 */
function contextTokens(ctx, sessionId) {
  try {
    const agent = ctx.get('agents')?.get?.(sessionId)
    if (agent === undefined) return 0
    const pressure = ctx.get('tokenMeter')?.contextPressure?.(agent.session)
    return pressure?.pressureTokens ?? 0
  } catch { return 0 }
}

function mergedSignal(a, b) {
  if (a === undefined) return b
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b])
  return b
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * 核心换路循环。
 * - 第一次尝试走 next()（瀑布的下一个处理器），不自己重发；
 * - 判速：缓冲 windowMs 内的 token，早于窗口结束时算 tps，低于阈值且还能重试就中止；
 * - 重发：换 options.sessionId 为种子，走 ctx.llm.stream(o2)，并 bypass 避免自拦截；
 * - 接受：按原节奏回放（queue 带时间戳，统一延迟一个窗口吐出），绝不一次性 flush。
 */
async function* rerollStream(ctx, bypass, cfg, options, next, timing) {
  const sid = options.sessionId === undefined ? null : String(options.sessionId)
  const mark = (attempt, early) => {
    if (sid === null) return
    shared.rerollStatus.set(sid, { active: true, attempt, early: early ?? null, at: Date.now() })
  }
  const clear = () => { if (sid !== null) shared.rerollStatus.delete(sid) }
  const windowMs = Math.max(300, Math.min(10000, Number(cfg.windowMs ?? 2000)))
  const threshold = Math.max(10, Number(cfg.thresholdTps ?? 150))
  const maxRetries = Math.max(0, Math.min(6, Number(cfg.maxRetries ?? 3)))
  let attempt = 0

  for (;;) {
    const own = attempt > 0
    // 种子 id：交给适配器铸造合法 ses_ id。不要在这里伪造 ses_。
    const id = own ? `session-${randomUUID()}` : options.sessionId
    const controller = new AbortController()
    const o2 = own
      ? { ...options, sessionId: id, signal: mergedSignal(options.signal, controller.signal) }
      : options
    if (own) bypass.add(o2)
    const attemptStart = performance.now()
    mark(attempt, null)
    const iterator = (own ? ctx.llm.stream(o2) : next())[Symbol.asyncIterator]()
    const queue = []
    let first = null
    let last = null
    let chars = 0
    let slow = false
    let early = null

    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done === true) break
        const chunk = step.value
        const at = performance.now()
        queue.push({ chunk, at })
        if (!isTokenChunk(chunk)) continue
        if (first === null) first = at
        last = at
        chars += chunkChars(chunk)
        if (early === null && at - first >= windowMs) {
          early = Math.round((chars / 4) / ((at - first) / 1000))
          if (early < threshold) { slow = true; break }
        }
      }
    } finally {
      // 只有确定要重试才放弃流；最后一次即使慢也要排空并展示。
      if (slow && attempt < maxRetries) {
        try { await iterator.return?.() } catch { /* 停止消费即可 */ }
        if (own) controller.abort()
      }
    }

    shared.counters.attempts += 1
    if (slow && attempt < maxRetries) {
      shared.counters.aborted += 1
      mark(attempt, early)
      pushEvent({
        kind: 'reroll', provider: options.provider, model: options.model,
        sessionId: sid, attempt, id, early, aborted: true, final: null,
      })
      attempt += 1
      continue
    }

    // 接受：把已缓冲的窗口 + 后续流，按原始节奏（延迟一个窗口）逐块吐出。
    clear()
    let done = false
    let readerError = null
    const reader = (async () => {
      try {
        for (;;) {
          const step = await iterator.next()
          if (step.done === true) break
          queue.push({ chunk: step.value, at: performance.now() })
        }
      } catch (error) { readerError = error }
      finally { done = true }
    })()
    const lag = windowMs
    let head = 0
    while (!done || head < queue.length) {
      if (head >= queue.length) { await sleep(2); continue }
      const entry = queue[head]
      const wait = entry.at + lag - performance.now()
      if (wait > 0) { await sleep(Math.min(wait, 50)); continue }
      head += 1
      if (isTokenChunk(entry.chunk)) {
        if (first === null) first = entry.at
        last = entry.at
        chars += chunkChars(entry.chunk)
      }
      yield entry.chunk
    }
    await reader
    if (readerError !== null) throw readerError
    timing.first = first
    timing.last = last
    timing.start = attemptStart
    pushEvent({
      kind: 'reroll', provider: options.provider, model: options.model,
      sessionId: sid, attempt, id, early, aborted: false,
      final: first !== null && last !== null && last > first
        ? Math.round((chars / 4) * 1000 / (last - first)) : null,
    })
    return
  }
}

/** 瀑布包装：收集速率/用量/结束状态用于徽标与日志，决定是否启用换路。 */
async function* guard(ctx, bypass, cfg, options, next) {
  const provider = options.provider
  const model = options.model
  const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
  const timing = { first: null, last: null, start: null }
  const baseline = sessionId === undefined ? undefined : shared.baselines.get(pairKey(provider, sessionId))
  // 用户不要 A/B：范围内的第一请求一律判速换路。
  const useReroll = Boolean(cfg.enabled)
    && !cfg.dryRun
    && sessionId !== undefined
    && (baseline?.n ?? 0) === 0
    && contextTokens(ctx, sessionId) <= Number(cfg.maxPromptTokens ?? 60000)
  let iterator = (useReroll ? rerollStream(ctx, bypass, cfg, options, next, timing) : next())[Symbol.asyncIterator]()
  let retriesLeft = 1
  let first = null
  let last = null
  let usage = null
  let finish = null
  let failed
  let yieldedAny = false
  const t0 = performance.now()

  try {
    for (;;) {
      let step
      try {
        step = await iterator.next()
      } catch (error) {
        // 还没吐出任何内容就断了：多半是锁屏/网络抖动导致子进程或连接被回收，
        // 自动重发一次（已开始输出则不重试，避免内容重复）。
        if (!yieldedAny && !options?.signal?.aborted && error?.code === 'TRANSPORT' && retriesLeft > 0) {
          retriesLeft -= 1
          try { await iterator.return?.() } catch { /* 忽略清理失败 */ }
          iterator = next()[Symbol.asyncIterator]()
          continue
        }
        throw error
      }
      if (step.done === true) break
      const chunk = step.value
      if (isTokenChunk(chunk)) {
        const now = performance.now()
        if (first === null) first = now
        last = now
      } else if (chunk.type === 'usage') {
        usage = chunk.usage
      } else if (chunk.type === 'finish') {
        finish = chunk
      }
      yieldedAny = true
      yield chunk
    }
  } catch (error) {
    failed = error
    shared.counters.failures += 1
    throw error
  } finally {
    shared.counters.requests += 1
    const reason = finish?.reason
    const responseId = finish?.replayState?.response?.responseId ?? null
    const out = usage?.outputTokens ?? 0
    const firstAt = timing.first ?? first
    const lastAt = timing.last ?? last
    const genMs = firstAt !== null && lastAt !== null ? lastAt - firstAt : 0
    const rate = genMs > 0 ? (out * 1000) / genMs : 0
    const measurable = genMs >= 500 && out >= 60 && rate <= PLAUSIBLE_TPS
    const tps = measurable ? rate : null
    const kind = reason?.kind ?? (failed !== undefined ? 'thrown' : 'none')
    const ttfbMs = firstAt === null ? null : Math.round(firstAt - (timing.start ?? t0))
    const inputTokens = usage?.inputTokens ?? 0
    const cacheReadTokens = usage?.cacheReadTokens ?? 0
    const cacheBase = inputTokens + cacheReadTokens
    const cacheHit = cacheBase > 0 ? cacheReadTokens / cacheBase : null
    const firstRequest = sessionId !== undefined && (shared.baselines.get(pairKey(provider, sessionId))?.n ?? 0) === 0
    let locked = false
    if (sessionId !== undefined) {
      const key = pairKey(provider, sessionId)
      const base = shared.baselines.get(key)
      const next2 = base === undefined
        ? { tps: tps ?? 0, ttfb: ttfbMs ?? 0, n: 1, lastInput: cacheBase, out: genMs > 0 ? out : 0, decode: genMs > 0 ? genMs : 0, at: Date.now() }
        : {
            tps: tps === null ? base.tps : base.tps * 0.6 + tps * 0.4,
            ttfb: ttfbMs === null ? base.ttfb : base.ttfb * 0.6 + ttfbMs * 0.4,
            n: base.n + 1,
            lastInput: cacheBase,
            at: Date.now(),
            out: (base.out ?? 0) + (genMs > 0 ? out : 0),
            decode: (base.decode ?? 0) + (genMs > 0 ? genMs : 0),
          }
      shared.baselines.set(key, next2)
      capMap(shared.baselines)
      locked = next2.n >= 2 || next2.lastInput >= 20000
    }
    if (useReroll && sessionId !== undefined) shared.rerollStatus.delete(String(sessionId))
    pushEvent({
      kind: 'turn', provider, model, sessionId, first: firstRequest, locked,
      shape: shapeOf(responseId), out,
      tps: tps === null ? null : Math.round(tps),
      decodeMs: genMs > 0 ? Math.round(genMs) : null,
      ttfbMs, inputTokens, cacheReadTokens,
      cacheHit: cacheHit === null ? null : Math.round(cacheHit * 100),
      finish: kind, failure: reason?.failure?.code ?? null,
    })
  }
}

/**
 * 安装换路拦截。
 * config 在 DEFAULTS 基础上还支持可选 isFreeModel(model)：从 product.js 注入
 * isFreeOpencodeModel；不传时只按 provider 范围（适配器本身只注册免费模型）。
 */
export function installReroll(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  shared.config = cfg
  const bypass = new WeakSet()
  const isFree = typeof cfg.isFreeModel === 'function' ? cfg.isFreeModel : () => true

  const inScope = (provider, model) =>
    cfg.enabled && provider === PROVIDER && isFree(model)

  ctx.on('llm/stream', (options, next) => {
    try {
      if (bypass.has(options)) return next()
      // 探测请求豁免：不缓冲/判速/换路，避免被拉长并污染日志。
      if (options?.[PROBE_OPTION_KEY] === PROBE_OPTION_VALUE) return next()
      if (!inScope(options?.provider, options?.model)) return next()
      return guard(ctx, bypass, cfg, options, next)
    } catch {
      return next()
    }
  })

  ctx.effect(() => {
    const timer = setInterval(pruneStale, PRUNE_MS)
    timer?.unref?.()
    return () => clearInterval(timer)
  })

  pushEvent({
    kind: 'plugin', version: '1.0.0', enabled: cfg.enabled, dryRun: cfg.dryRun,
    reroll: cfg.enabled
      ? { windowMs: cfg.windowMs, thresholdTps: cfg.thresholdTps, maxRetries: cfg.maxRetries }
      : null,
  })

  return shared
}

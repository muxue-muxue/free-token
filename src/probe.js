/**
 * 免费模型可用性探测（panel 所有者）。
 *
 * 职责：对每个兜底免费模型发一次极短测试请求，判定它此刻能否使用，把结果
 * 持久化到 $DSH_HOME/opencode-lite/availability.json，带 TTL 会过期，重测刷新。
 *
 * 设计取舍（来自 dsh-our-free-model/src/probe.js 与 model-test.js 的真实教训）：
 * - 探测走 ctx.llm.stream（真实适配器链路：合法 session id + 门禁工具），
 *   不自己拼请求。这样探测到的就是用户真正发消息时的结果。
 * - 低并发（默认 2）：免费车道按 session/IP 限流，并发过大会把被探测的用户
 *   自己限流掉。
 * - 每个模型独立 session（由适配器按 options 铸造），避免第一个模型吃掉配额
 *   导致其余模型全读 429。
 * - 5xx / 传输错误一律 unknown（不动状态）：网关自身故障不代表模型不可用，
 *   反向代理的 "Service Unavailable" 不能当作模型级拒绝。
 * - 只有网关/响应体明确点名"这个模型不行"才判 unavailable。
 *
 * 这些结果是探测快照，不是剩余额度：用户明确不要额度数字。
 */

import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { OPENCODE, OPENCODE_FALLBACK_MODELS, isFreeOpencodeModel, classifyOpencodeError } from './product.js'

/** 状态枚举（与参照项目 STATE 对齐）。 */
export const STATE = Object.freeze({
  available: 'available',
  regionBlocked: 'region-blocked',
  unavailable: 'unavailable',
  throttled: 'throttled',
  unknown: 'unknown',
})

/**
 * 探测请求携带的标记键。reroll 拦截器据此跳过探测请求（避免把探测当成
 * 真实首请求去缓冲/换路/记日志）。integration 需把该键同步给 reroll 所有者。
 */
export const PROBE_OPTION_KEY = '__opencodeLiteProbe'
export const PROBE_OPTION_VALUE = true

/** 结果 TTL（默认 30 分钟）：超过即视为过期，展示层按 unknown 处理。 */
const DEFAULT_TTL_MS = 30 * 60 * 1000
/** 单个探测的总超时。 */
const PROBE_TIMEOUT_MS = 45_000
/** 并发数：刻意低，见模块头。 */
const PROBE_CONCURRENCY = 2
/** 缓存文件版本；结构变更时递增以让旧缓存失效。 */
const CACHE_VERSION = 1

function cacheFilePath() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'opencode-lite', 'availability.json')
}

/** 只保留兜底表里的免费模型（契约：不接 models.dev，未知模型一律不可用）。 */
function freeModels() {
  return OPENCODE_FALLBACK_MODELS.filter((m) => m.isFree === true && isFreeOpencodeModel(m.id))
}

/**
 * 限流（429 / 免费额度用尽）时的用户提示：明确是上游限流，不是模型坏了或插件出错。
 * 有 Retry-After 时给出等待时间，并提醒重测会继续消耗额度。
 */
function throttleDetail(error) {
  const retryAfterMs = Number.isFinite(error?.failure?.providerRetryAfterMs) ? error.failure.providerRetryAfterMs : 0
  const wait = retryAfterMs > 0
    ? ` — 约 ${Math.ceil(retryAfterMs / 60000)} 分钟（${Math.ceil(retryAfterMs / 1000)} 秒）后可再试，期间不要点「重新探测」`
    : ''
  return `上游限流（429）：免费额度用尽，不是模型不可用${wait}`
}

/**
 * 把一个探测错误归类为状态。
 *
 * 顺序：先用契约的 classifyOpencodeError 拿到语义，再做保守修正——
 * 网关自身故障（server/transport）必须是 unknown，不能让工作正常的模型
 * 因为一次 5xx 被摘掉。
 */
function stateOfError(error) {
  const status = Number.isInteger(error?.status) ? error.status
    : Number.isInteger(error?.failure?.status) ? error.failure.status : 0
  const body = typeof error?.message === 'string' ? error.message : String(error ?? '')
  const headers = error?.failure?.headers ?? error?.headers
  const info = classifyOpencodeError(status, body, headers)
  const lower = body.toLowerCase()

  // 明确点名模型级拒绝（且不是 5xx 的 "Service Unavailable"）。
  // 429 / FreeUsageLimitError 是限流（额度用尽），不是模型不可用，
  // 即使错误文本里顺带出现 "model is unavailable" 也不能判成不可用。
  const gatewayTrouble = status >= 500
  const throttled = info.kind === 'free_usage_limit' || info.kind === 'go_usage_limit'
    || info.kind === 'rate_limit' || info.kind === 'quota'
  if (!gatewayTrouble && !throttled && /no such model|unknown model|invalid model|not supported|model .*unavailable/.test(lower)) {
    return STATE.unavailable
  }
  // 地区阻断：网关/错误体点名地区。
  if (/region|地区|not available in your (country|region)|unsupported (country|region)/i.test(body)) {
    return STATE.regionBlocked
  }

  switch (info.kind) {
    case 'free_usage_limit':
    case 'go_usage_limit':
    case 'rate_limit':
    case 'quota':
      return STATE.throttled
    case 'free_tier':
      // 形状门禁：整条匿名车道被拒，不是单个模型的问题；保守记为 unknown。
      return STATE.unknown
    case 'auth':
      // 匿名通道的 401/403 多为地区/限流，既无法确认模型坏，就不动它。
      return STATE.unknown
    case 'server':
    case 'transport':
    default:
      return STATE.unknown
  }
}

/**
 * 对单个模型发一次极短测试请求。
 *
 * @returns {Promise<{state, detail?, latencyMs, ttftMs?, probedAt, startedAt}>}
 */
export async function probeOne(ctx, model, signal) {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('探测超时')), PROBE_TIMEOUT_MS)
  timeout.unref?.()
  const relay = () => controller.abort(signal?.reason)
  if (signal?.aborted) relay()
  else signal?.addEventListener('abort', relay, { once: true })

  let firstOutputAt
  let text = ''
  let sawReasoning = false
  let normalFinish = false
  let finishReason
  let terminal = null
  try {
    const options = {
      provider: OPENCODE.id,
      model: model.id,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      maxTokens: 16,
      signal: controller.signal,
      [PROBE_OPTION_KEY]: PROBE_OPTION_VALUE,
    }
    for await (const chunk of ctx.llm.stream(options)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        if (firstOutputAt === undefined) firstOutputAt = Date.now()
        text += chunk.text
      }
      // 思考型模型常把 16 token 的测试预算全花在 reasoning 上：收到思考内容
      // 同样证明模型在线且有响应，不能因为没有可见文本就判「未知」。
      if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        if (firstOutputAt === undefined) firstOutputAt = Date.now()
        sawReasoning = true
      }
      if (chunk?.type === 'finish') {
        normalFinish = true
        finishReason = chunk.reason?.kind
        // DSH 的 llm.stream 会把适配器抛出的错误包装成结束事件（reason.kind =
        // 'error' 并带 failure），不会抛给调用方。不读这里的话，限流 429 会被
        // 误记成「测试未返回内容」。
        if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') terminal = chunk.reason
      }
    }
    if (terminal !== null) {
      if (terminal.kind === 'aborted') {
        const timedOut = controller.signal.aborted && !signal?.aborted
        return {
          state: STATE.unknown,
          detail: timedOut ? '探测超时' : '测试被中止',
          latencyMs: Date.now() - startedAt,
          probedAt: Date.now(),
          startedAt,
        }
      }
      const failure = terminal.failure ?? {}
      const pseudo = {
        status: failure.status,
        failure,
        message: typeof failure.message === 'string' ? failure.message : '',
      }
      const state = stateOfError(pseudo)
      const detail = state === STATE.throttled
        ? throttleDetail(pseudo)
        : `测试失败：${String(pseudo.message || failure.code || '上游错误').slice(0, 200)}`
      const result = {
        state,
        detail,
        latencyMs: Date.now() - startedAt,
        probedAt: Date.now(),
        startedAt,
      }
      if (Number.isFinite(failure.providerRetryAfterMs)) result.retryAfterMs = failure.providerRetryAfterMs
      return result
    }
    const sawOutput = text.trim() !== '' || sawReasoning
    if (!sawOutput) {
      return {
        state: STATE.unknown,
        detail: normalFinish ? '测试未返回内容' : '测试流未正常结束',
        latencyMs: Date.now() - startedAt,
        probedAt: Date.now(),
        startedAt,
      }
    }
    // max-tokens 只说明测试预算被用完，不代表模型不可用；设置正常的对话会
    // 给足 token。其余异常结束原因（内容审查等）仍按未知处理。
    if (finishReason !== undefined && finishReason !== 'stop' && finishReason !== 'max-tokens') {
      return {
        state: STATE.unknown,
        detail: `测试非正常结束：${String(finishReason)}`,
        latencyMs: Date.now() - startedAt,
        probedAt: Date.now(),
        startedAt,
      }
    }
    return {
      state: STATE.available,
      latencyMs: Date.now() - startedAt,
      ttftMs: firstOutputAt === undefined ? undefined : firstOutputAt - startedAt,
      probedAt: Date.now(),
      startedAt,
    }
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      return {
        state: STATE.unknown,
        detail: '探测超时',
        latencyMs: Date.now() - startedAt,
        probedAt: Date.now(),
        startedAt,
      }
    }
    const result = {
      state: stateOfError(error),
      detail: typeof error?.message === 'string' ? error.message.slice(0, 200) : String(error ?? '').slice(0, 200),
      latencyMs: Date.now() - startedAt,
      probedAt: Date.now(),
      startedAt,
    }
    if (result.state === STATE.throttled) {
      result.detail = throttleDetail(error)
      if (Number.isFinite(error?.failure?.providerRetryAfterMs)) result.retryAfterMs = error.failure.providerRetryAfterMs
    }
    return result
  } finally {
    clearTimeout(timeout)
    if (signal) signal.removeEventListener('abort', relay)
  }
}

/**
 * 创建探测控制器。
 *
 * @param {object} ctx - cordis Context（需含 llm）
 * @param {object} [options]
 * @param {number} [options.ttlMs] - 结果 TTL
 * @returns {{probeAll, getStatus, clear, reload}}
 */
export function createProbe(ctx, options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS
  let snapshot = { version: CACHE_VERSION, at: 0, results: {} }
  let inFlight
  let writeQueue = Promise.resolve()

  async function reload() {
    try {
      const raw = await readFile(cacheFilePath(), 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed?.version === CACHE_VERSION && parsed.results && typeof parsed.results === 'object') {
        snapshot = { version: CACHE_VERSION, at: Number(parsed.at) || 0, results: parsed.results }
      }
    } catch {
      // 首次运行没有缓存是正常的。
    }
    return getStatus()
  }

  async function persist(at) {
    const payload = { version: CACHE_VERSION, at, results: snapshot.results }
    writeQueue = writeQueue.then(async () => {
      try {
        await mkdir(join(cacheFilePath(), '..'), { recursive: true })
        await writeFile(cacheFilePath(), JSON.stringify(payload), 'utf8')
      } catch {
        // 缓存写失败不影响本次探测结果（内存里仍有）。
      }
    })
    await writeQueue
  }

  async function probeAll(signal) {
    if (inFlight !== undefined) return inFlight
    inFlight = (async () => {
      const models = freeModels()
      const results = {}
      let cursor = 0
      const workers = Array.from({ length: Math.max(1, Math.min(PROBE_CONCURRENCY, models.length)) }, async () => {
        while (cursor < models.length) {
          const model = models[cursor++]
          results[model.id] = await probeOne(ctx, model, signal)
        }
      })
      await Promise.all(workers)
      const at = Date.now()
      snapshot = { version: CACHE_VERSION, at, results }
      await persist(at)
      return getStatus()
    })()
    try {
      return await inFlight
    } finally {
      inFlight = undefined
    }
  }

  /** 计算面板所需的状态聚合（油表比例、五格计数、每模型卡）。 */
  function getStatus() {
    const models = freeModels()
    const now = Date.now()
    const rows = models.map((m) => {
      const raw = snapshot.results?.[m.id]
      const age = raw?.probedAt ? now - raw.probedAt : Infinity
      const stale = raw === undefined || age > ttlMs
      return {
        id: m.id,
        name: m.name,
        availability: stale ? STATE.unknown : (raw.state ?? STATE.unknown),
        stale,
        detail: raw?.detail ?? '',
        probedAt: raw?.probedAt ?? 0,
        latencyMs: raw?.latencyMs ?? 0,
        ttftMs: raw?.ttftMs ?? 0,
      }
    })
    const counts = {
      available: 0,
      'region-blocked': 0,
      unavailable: 0,
      throttled: 0,
      unknown: 0,
    }
    for (const row of rows) counts[row.availability] = (counts[row.availability] ?? 0) + 1
    const total = rows.length
    const selectable = counts.available
    const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(100 * selectable / total))) : null
    const ratio = total > 0 ? selectable / total : 0
    const level = ratio >= 0.6 ? 'ok' : ratio >= 0.3 ? 'busy' : 'over'
    return {
      at: snapshot.at,
      probedAgoMs: snapshot.at > 0 ? now - snapshot.at : null,
      ttlMs,
      models: rows,
      counts,
      total,
      selectable,
      pct,
      level,
      probing: inFlight !== undefined,
    }
  }

  async function clear() {
    snapshot = { version: CACHE_VERSION, at: 0, results: {} }
    try {
      await unlink(cacheFilePath())
    } catch {
      // 文件不存在是正常的。
    }
    return getStatus()
  }

  // 启动即从磁盘加载（同步内存，异步 IO），不阻塞调用方。
  void reload()

  return { probeAll, getStatus, clear, reload }
}

/**
 * 免费车道产品常量、兜底模型表与错误分类。
 * 来源：dsh-our-free-model/vendor/channel-pack/src/opencode-product.ts（裁剪）
 */

/** 本插件的 provider id；与契约一致。 */
export const OPENCODE = Object.freeze({
  id: 'opencode-lite',
  displayName: 'OpenCode Lite',
  baseUrl: 'https://opencode.ai',
  // 2.1+ 客户端按 provider family 分段（参照 upstream.js endpointFor）。
  chatPath: '/inference/openai/v1/chat/completions',
  modelsPath: '/inference/v1/models',
  anonymousKey: 'public',
  // 兼容字段：实际请求头使用 FREE_LANE_UA（o2a/version.js 的 v2.2.3 为权威）。
  defaultUserAgent: 'opencode/latest/2.0.26/cli',
  chatHeaderTimeoutMs: 60_000,
  chatChunkTimeoutMs: 120_000,
})

/** o2a/version.js 的权威 UA：跟随官方 2.2.3 客户端。 */
export const FREE_LANE_UA = 'opencode/latest/2.2.3/cli'

/**
 * 兜底模型表（2026-12-16 实时清单核对）。免费判定用 isFreeLane 规则：
 * ALWAYS_FREE 集合 + `-free`/`:free` 后缀；实时清单由 catalog.js 拉取。
 */
export const OPENCODE_FALLBACK_MODELS = Object.freeze([
  { id: 'big-pickle', name: 'Big Pickle', isFree: true, contextWindow: 200000 },
  { id: 'mimo-v2.6-flash-free', name: 'MiMo-V2.6-Flash Free', isFree: true, contextWindow: 200000 },
  { id: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash 1214 Free', isFree: true, contextWindow: 200000 },
  { id: 'iceman-free', name: 'Iceman Free', isFree: true, contextWindow: 262144 },
  { id: 'nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL Free', isFree: true, contextWindow: 1048576 },
  { id: 'jev-1.13-free', name: 'Jev 1.13 Free', isFree: true, contextWindow: 64000 },
  { id: 'nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning Free', isFree: true, contextWindow: 262144 },
  { id: 'hy4-flash-free', name: 'Hy4 flash Free', isFree: true, contextWindow: 1048576 },
  { id: 'subq-savant-1.4-free', name: 'SubQ Savant 1.4 Free', isFree: true, contextWindow: 4194304 },
  { id: 'muse-ember-1.1-free', name: 'Muse Ember 1.1 Free', isFree: true, contextWindow: 1048576 },
  { id: 'flint-v1.1-free', name: 'Flint 1.1 Free', isFree: true, contextWindow: 262144 },
])

const ALWAYS_FREE = new Set(['big-pickle', 'union-alpha', 'space-bunny-free'])
const FREE_IDS = new Set(OPENCODE_FALLBACK_MODELS.filter(m => m.isFree).map(m => m.id))

/** 参照 catalog.js isFreeLane：ALWAYS_FREE + `-free`/`:free` 后缀。 */
export function isFreeOpencodeModel(id) {
  const base = String(id ?? '').replace(/\([^()]+\)\s*$/, '').trim()
  if (ALWAYS_FREE.has(base)) return true
  if (FREE_IDS.has(base)) return true
  return /(?:^|[-_])free(?:$|[-_.])/.test(base)
}

/** 兜底表内（含付费条目，供错误/可达性判断，不用于匿名列表）。 */
export function isReachableOpencodeModel(id) {
  return FREE_IDS.has(id) || ALWAYS_FREE.has(id)
}

/** retry-after 解析：0 是合法值，判空必须用 undefined。 */
function parseRetryAfterMs(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null) return undefined
  const text = String(raw).trim()
  if (text === '') return undefined
  if (/^[+-]?\d/.test(text)) {
    if (!/^\d+$/.test(text)) return undefined
    return Math.ceil(Number(text) * 1000)
  }
  const at = Date.parse(text)
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined
}

function retryAfterFromHeaders(headers) {
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') return parseRetryAfterMs(headers.get('retry-after'))
  if (typeof headers === 'object') return parseRetryAfterMs(headers['retry-after'] ?? headers['Retry-After'])
  return undefined
}

function readableDetail(body) {
  const text = String(body ?? '').trim()
  if (text === '') return '（上游未返回错误详情）'
  try {
    const data = JSON.parse(text)
    const nested = data && typeof data.error === 'object' && data.error !== null ? data.error.message : data?.error
    const parts = [data?.message, nested, data?.msg]
      .filter(v => typeof v === 'string' && v.length > 0)
    if (parts.length > 0) return parts.join(' ')
  } catch {
    // 非 JSON：直接截断原文
  }
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

/**
 * 错误语义分类。顺序即优先级：限流语义必须在 auth 之前判
 * （额度错误常带 401/403 状态码）。
 */
export function classifyOpencodeError(status, body, headers) {
  const retryAfterMs = retryAfterFromHeaders(headers)
  const detail = readableDetail(body)
  const lower = String(body ?? '').toLowerCase()
  const withRetry = kind => retryAfterMs === undefined
    ? { kind, detail }
    : { kind, retryAfterMs, detail }

  if (String(body ?? '').includes('FreeUsageLimitError')) return withRetry('free_usage_limit')
  if (String(body ?? '').includes('GoUsageLimitError')) return withRetry('go_usage_limit')
  // 形状门禁：不重试也不换路（换路发的形状完全相同）。
  if (String(body ?? '').includes('FreeTierError')) return { kind: 'free_tier', detail }
  if (status === 429 || lower.includes('too many requests') || lower.includes('rate limit')) return withRetry('rate_limit')
  if (status === 0 || lower.includes('fetch failed') || lower.includes('terminated')
      || lower.includes('econnreset') || lower.includes('socket hang up')
      || lower.includes('getaddrinfo') || lower.includes('econnrefused')) {
    return { kind: 'transport', detail }
  }
  if (status === 402 || lower.includes('insufficient account funds')
      || lower.includes('insufficient funds') || lower.includes('insufficient balance')) {
    return { kind: 'quota', detail }
  }
  if (status === 401 || status === 403) return { kind: 'auth', detail }
  if (status >= 500) return { kind: 'server', detail }
  return { kind: 'auth', detail }
}

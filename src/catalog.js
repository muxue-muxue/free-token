/**
 * 模型目录：以上游 `/inference/v1/models` 实时清单为准，超时/失败回退兜底表。
 * 参照 dsh-our-free-model/src/catalog.js：`-free` 后缀 + ALWAYS_FREE 判免费。
 */

import { OPENCODE, OPENCODE_FALLBACK_MODELS, isFreeOpencodeModel } from './product.js'

const DEFAULT_TTL_MS = 300_000
const FETCH_TIMEOUT_MS = 8_000

let cache = null
let cachedAt = 0

/** 返回免费模型条目（实时清单优先，失败回退兜底表）。 */
export async function loadCatalog({ fetcher, ttlMs = DEFAULT_TTL_MS, force = false } = {}) {
  if (!force && cache !== null && Date.now() - cachedAt < ttlMs) return cache
  try {
    const fetchImpl = fetcher ?? ((url, init) => fetch(url, init))
    const response = await fetchImpl(`${OPENCODE.baseUrl}${OPENCODE.modelsPath}`, {
      headers: { authorization: `Bearer ${OPENCODE.anonymousKey}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) {
      try { await response.body?.cancel?.() } catch { /* ignore */ }
      throw new Error(`HTTP ${response.status}`)
    }
    const body = await response.json()
    const data = Array.isArray(body?.data) ? body.data : []
    const entries = []
    const seen = new Set()
    for (const raw of data) {
      if (raw === null || typeof raw !== 'object') continue
      const id = typeof raw.id === 'string' ? raw.id : ''
      if (id.length === 0 || seen.has(id) || !isFreeOpencodeModel(id)) continue
      seen.add(id)
      const context = Number(raw.limit?.context ?? raw.context_window ?? raw.context_length ?? 0)
      entries.push({
        id,
        name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : id,
        isFree: true,
        contextWindow: Number.isSafeInteger(context) && context > 0 ? context : 0,
      })
    }
    if (entries.length === 0) throw new Error('解析后为空')
    cache = entries
    cachedAt = Date.now()
    return cache
  } catch {
    if (cache === null) cache = OPENCODE_FALLBACK_MODELS.filter(m => m.isFree)
    cachedAt = Date.now()
    return cache
  }
}

/** 清空缓存（面板/单测用）。 */
export function clearCatalogCache() {
  cache = null
  cachedAt = 0
}

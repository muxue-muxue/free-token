/**
 * 免费模型适配器：注册 provider `opencode-lite`，不填 key 直连匿名免费网关。
 *
 * 关键点：stream(options) 里把 options.sessionId 只当种子，
 * 经 mintSessionIdentifier 铸造成合法 ses_ id 再发请求；
 * 同一 messages 对象会话内复用铸造结果，避免每请求变 id。
 */

import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  OPENCODE, isFreeOpencodeModel, classifyOpencodeError,
} from './product.js'
import { mintSessionIdentifier, gatewayHeaders } from './identity.js'
import { buildPayload } from './messages.js'
import { consumeSse, serializeMessages, httpErrorCode, discardResponseBody } from './sse.js'
import { loadCatalog } from './catalog.js'
import { bunFetch } from './bun-transport.js'

/** 临时调试记录（排查 DSH 内 429 差异用）。 */
function debugLog(record) {
  try {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
    const dir = join(home, 'opencode-lite')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'debug.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n')
  } catch { /* 调试记录不影响主流程 */ }
}

/** 错误对象转成可读文本（普通 Error / DOMException / 纯对象都兜住）。 */
function describeError(error) {
  if (error instanceof Error) return error.message || error.name || String(error)
  if (typeof error === 'string') return error
  try { return JSON.stringify(error) } catch { return String(error) }
}

/**
 * 会话级 session id 缓存：同一 messages 对象 + 同一 seed 复用一个合法 id。
 * ⚠️ 缓存项同时记住 seed：reroll 换路时会改 options.sessionId 但复用同一 messages，
 * 若只按 messages 缓存会让换路失效（永远发同一个 id）。
 */
const sessionIds = new WeakMap()

function sessionIdOf(options) {
  const seed = options.sessionId === undefined || options.sessionId === null
    ? ''
    : String(options.sessionId)
  const key = options.messages
  if (key === null || typeof key !== 'object') return mintSessionIdentifier(seed === '' ? undefined : seed)
  const existing = sessionIds.get(key)
  if (existing !== undefined && existing.seed === seed) return existing.id
  const created = mintSessionIdentifier(seed === '' ? undefined : seed)
  sessionIds.set(key, { seed, id: created })
  return created
}

/** 从 DSH 系统提示里取会话工作区目录（`Current working directory: "<path>"`）。 */
function workDirOf(messages) {
  for (const message of Array.isArray(messages) ? messages : []) {
    let text = ''
    if (typeof message?.content === 'string') text = message.content
    else if (Array.isArray(message?.content)) {
      text = message.content.map(b => (b && typeof b === 'object' && typeof b.text === 'string') ? b.text : '').join('\n')
    }
    if (!text) continue
    const hit = /Current working directory:\s*("[^"]+"|'[^']+'|[^\n]+)/i.exec(text)
    if (hit) {
      const dir = hit[1].trim().replace(/^["']|["']$/g, '').replace(/\.$/, '')
      if (dir) return dir
    }
  }
  return undefined
}

export class FreeAdapter extends LlmAdapter {
  providerInfo(provider) {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : OPENCODE.id
    return { id, name: 'OpenCode Lite（免费）' }
  }

  async listModels(provider) {
    const all = await loadCatalog()
    return all
      .filter(m => m.isFree)
      .map(m => ({
        provider: provider || OPENCODE.id,
        id: m.id,
        name: m.name,
        inputModalities: ['text'],
      }))
  }

  async resolveModel(provider, model) {
    const all = await loadCatalog()
    const entry = all.find(m => m.id === model)
    const resolved = {
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: ['text'],
    }
    const ctx = Number.isSafeInteger(entry?.contextWindow) && entry.contextWindow > 0 ? entry.contextWindow : 0
    if (ctx > 0) resolved.context = { contextWindow: ctx }
    // 不声明 reasoning 档位（未接 models.dev），不下发 defaultMaxTokens。
    return resolved
  }

  async *stream(options) {
    if (!isFreeOpencodeModel(options.model)) {
      throw new LlmError(
        `opencode-lite: 模型 "${options.model}" 不在免费名单内`,
        'INVALID_REQUEST',
      )
    }

    const sid = sessionIdOf(options)
    const workDir = workDirOf(options.messages)
    const messages = serializeMessages(options.messages)
    const { payload, toolNameMap } = buildPayload({
      model: options.model,
      messages,
      ...(options.system !== undefined && options.system.length > 0 ? { system: options.system } : {}),
      ...(Array.isArray(options.tools) ? { tools: options.tools } : {}),
      ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
      ...(Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0 ? { maxTokens: options.maxTokens } : {}),
      ...(workDir !== undefined ? { workDir } : {}),
    })

    const headers = {
      ...gatewayHeaders({ session: sid }),
      'content-type': 'application/json',
      authorization: `Bearer ${OPENCODE.anonymousKey}`,
    }
    const init = {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }

    let response
    try {
      // ⚠️ 必须走 Bun 传输：上游对 TLS/HTTP 客户端指纹敏感，
      // 同一请求 Node fetch 得到 429 FreeUsageLimitError，Bun fetch 得到 200。
      response = await bunFetch(`${OPENCODE.baseUrl}${OPENCODE.chatPath}`, init)
    } catch (error) {
      // 用户主动停止不算网络错误，原样抛出让 DSH 按取消处理。
      if (options.signal?.aborted) throw error
      const message = describeError(error)
      debugLog({ event: 'fetch-error', model: options.model, message })
      throw new LlmError(`opencode-lite: 网络错误 ${message}`, 'TRANSPORT', { cause: error })
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      debugLog({ event: 'error-body', model: options.model, status: response.status, body: text.slice(0, 300) })
      discardResponseBody(response)
      const info = classifyOpencodeError(response.status, text, response.headers)
      const retry = info.retryAfterMs !== undefined && Number.isFinite(info.retryAfterMs) && info.retryAfterMs > 0
        ? { providerRetryAfterMs: info.retryAfterMs }
        : {}
      throw new LlmError(`opencode-lite: HTTP ${response.status} — ${info.detail}`, httpErrorCode(response.status), {
        status: response.status,
        ...retry,
      })
    }

    try {
      yield* consumeSse(response, {
        signal: options.signal,
        firstTokenTimeoutMs: OPENCODE.chatHeaderTimeoutMs,
        chunkTimeoutMs: OPENCODE.chatChunkTimeoutMs,
        toolNameMap,
      })
    } catch (error) {
      // 用户主动停止时保持原样（AbortError），其余按传输中断上报，
      // 否则 DSH 会把普通 Error 归成 UNKNOWN，用户看不出是网络问题。
      if (error instanceof LlmError || options.signal?.aborted) throw error
      const message = describeError(error)
      debugLog({ event: 'stream-error', model: options.model, message })
      throw new LlmError(`opencode-lite: 流式响应中断 — ${message}`, 'TRANSPORT', { cause: error })
    }
  }
}

/** 在 ctx.llm 上注册免费适配器。 */
export function registerFreeAdapter(ctx) {
  const adapter = new FreeAdapter()
  ctx.llm.registerAdapter([OPENCODE.id], adapter)
  return adapter
}

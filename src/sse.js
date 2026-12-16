/**
 * OpenAI 兼容 SSE 消费 + 消息序列化。从 dsh-our-free-model 的
 * vendor/channel-pack/src/openai-compat.ts 抽取核心（砍掉图片与平台专属排队错误）。
 */

import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'

const RAW_SNIPPET_LIMIT = 400

/** 把 HTTP 状态码映射为 harness 错误码。 */
export function httpErrorCode(status) {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

/** 丢弃响应体，释放底层连接。 */
export async function discardResponseBody(response) {
  try {
    const reader = response?.body?.getReader?.()
    if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock?.() }
  } catch {
    // 尽力而为
  }
}

function hasUsableToolName(name) {
  return typeof name === 'string' && name.trim().length > 0
}

function normalizeToolArguments(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed.length === 0) return '{}'
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}'
    return trimmed
  } catch {
    return trimmed
  }
}

function isTruncatedArguments(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '') return false
  try { JSON.parse(trimmed); return false } catch { /* 结构不完整 */ }
  let depth = 0
  let inString = false
  let escaped = false
  for (const ch of trimmed) {
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') depth -= 1
  }
  return inString || depth > 0
}

function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => {
    if (typeof part === 'string') return part
    if (part && typeof part === 'object') {
      if (typeof part.text === 'string') return part.text
      if (typeof part.content === 'string') return part.content
    }
    return ''
  }).join('')
}

/**
 * 把 harness 消息序列化为 wire 消息（纯文本，砍掉图片分支）。
 * 处理 assistant 的 tool-call 与 user 内的 tool-result（展开为 role:'tool'）。
 */
export function serializeMessages(messages) {
  const wire = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object') continue
    const content = Array.isArray(message.content) ? message.content : []
    if (message.role === 'assistant') {
      const toolCalls = content
        .filter(b => b && typeof b === 'object' && b.type === 'tool-call')
        .filter(b => hasUsableToolName(b.name))
        .map(b => ({
          id: String(b.id ?? ''),
          type: 'function',
          function: { name: String(b.name), arguments: normalizeToolArguments(String(b.arguments ?? '')) },
        }))
      const text = contentToText(message.content)
      const reasoning = content
        .filter(b => b && typeof b === 'object' && b.type === 'reasoning')
        .map(b => String(b.text ?? '')).join('')
      if (text.trim() === '' && toolCalls.length === 0) continue
      wire.push({
        role: 'assistant',
        content: text.length === 0 && toolCalls.length > 0 ? null : text,
        ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
      continue
    }
    if (message.role === 'system') {
      wire.push({ role: 'system', content: contentToText(message.content) })
      continue
    }
    if (message.role === 'tool') {
      wire.push({
        role: 'tool',
        tool_call_id: String(message.toolCallId ?? message.tool_call_id ?? ''),
        content: contentToText(message.content),
      })
      continue
    }
    // user：把内嵌 tool-result 展开为独立 role:'tool' 消息。
    const toolResults = content.filter(b => b && typeof b === 'object' && b.type === 'tool-result')
    for (const tr of toolResults) {
      wire.push({
        role: 'tool',
        tool_call_id: String(tr.toolCallId ?? ''),
        content: contentToText(tr.content),
      })
    }
    const regular = content.filter(b => !(b && typeof b === 'object' && b.type === 'tool-result'))
    const text = contentToText(regular)
    if (text.trim().length > 0) wire.push({ role: 'user', content: text })
  }
  return wire
}

/** 在空闲超时内读取一个流块。 */
async function readWithIdleTimeout(reader, timeoutMs, label, signal, phase = 'chunk') {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  let timer
  const onUserAbort = () => { if (timer) clearTimeout(timer) }
  signal?.addEventListener('abort', onUserAbort, { once: true })
  const readPromise = reader.read()
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new LlmError(`${label}: sse ${phase} timeout after ${timeoutMs}ms`, 'TIMEOUT')), timeoutMs)
  })
  try {
    const result = await Promise.race([readPromise, timeoutPromise])
    return { done: result.done, value: result.value }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    if (error instanceof LlmError) {
      await reader.cancel().catch(() => {})
      throw error
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onUserAbort)
  }
}

/**
 * 消费 OpenAI 兼容 SSE 响应并产出 StreamChunk。
 * 契约签名：consumeSse(response, {signal?, firstTokenTimeoutMs?, chunkTimeoutMs?, toolNameMap?})
 */
export async function* consumeSse(response, options = {}) {
  const {
    signal,
    firstTokenTimeoutMs = 60_000,
    chunkTimeoutMs = 120_000,
    toolNameMap,
  } = options
  const label = 'opencode-lite'
  const restoreToolName = name => (toolNameMap?.get(name) ?? name)
  if (!response.body) throw new LlmError(`${label}: empty model response body`, 'EMPTY_RESPONSE')

  const blocks = []
  const toolCalls = new Map()
  const toolOrder = []
  const toolIds = new Map()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let streamEnded = false
  let finishReason = undefined
  let firstTokenReceived = false
  let rawSnippet = ''
  let nextIndex = 0
  let sawDataFrame = false

  try {
    for (;;) {
      if (streamEnded) break
      let result
      try {
        const timeoutMs = firstTokenReceived ? chunkTimeoutMs : firstTokenTimeoutMs
        const phase = firstTokenReceived ? 'chunk' : 'first-token'
        result = await readWithIdleTimeout(reader, timeoutMs, label, signal, phase)
        if (!result.done) firstTokenReceived = true
      } catch (error) {
        if (signal?.aborted) throw error
        throw error
      }
      if (result.done) break
      const decoded = decoder.decode(result.value, { stream: true })
      if (rawSnippet.length < RAW_SNIPPET_LIMIT) rawSnippet = (rawSnippet + decoded).slice(0, RAW_SNIPPET_LIMIT)
      buffer += decoded
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line.startsWith('data:')) continue
        sawDataFrame = true
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') { streamEnded = true; break }
        let data
        try { data = JSON.parse(payload) } catch { continue }

        if (data.error !== undefined) {
          throw new LlmError(`${label}: ${data.error.message ?? 'unknown error'}`, 'SERVER')
        }
        // 无 choices 但有 code/message 的错误帧（避免静默丢弃）。
        if (data.choices === undefined && data.code !== undefined && typeof data.message === 'string') {
          throw new LlmError(`${label}: ${data.message}`, 'SERVER')
        }

        const choice = data.choices?.[0]
        const delta = choice?.delta
        if (typeof choice?.finish_reason === 'string') {
          finishReason = choice.finish_reason
        }
        const deltaContent = delta?.content
        const textDelta = typeof deltaContent === 'string' && deltaContent.length > 0 ? deltaContent : undefined
        if (textDelta !== undefined) {
          let block = blocks.find(c => c.kind === 'text')
          if (block === undefined) {
            block = { index: nextIndex++, kind: 'text', text: '' }
            blocks.push(block)
            yield { type: 'block-start', index: block.index, blockType: 'text' }
          }
          block.text += textDelta
          yield { type: 'text-delta', index: block.index, text: textDelta }
        }
        const reasoningDelta = delta?.reasoning_content ?? delta?.reasoning
        if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
          let block = blocks.find(c => c.kind === 'reasoning')
          if (block === undefined) {
            block = { index: nextIndex++, kind: 'reasoning', text: '' }
            blocks.push(block)
            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
          }
          block.text += reasoningDelta
          yield { type: 'reasoning-delta', index: block.index, text: reasoningDelta }
        }
        for (const call of delta?.tool_calls ?? []) {
          const wireIndex = call.index ?? 0
          if (typeof call.id === 'string' && call.id.length > 0) toolIds.set(wireIndex, call.id)
          const callId = toolIds.get(wireIndex) ?? `call_${wireIndex}`
          let block = toolCalls.get(wireIndex)
          if (block === undefined) {
            block = { index: nextIndex++, text: '', callId, announced: false }
            toolCalls.set(wireIndex, block)
          }
          block.callId = callId
          if (typeof call.function?.name === 'string' && call.function.name.length > 0) block.name = call.function.name
          const fragment = call.function?.arguments ?? ''
          block.text += fragment
          if (!block.announced) {
            if (!hasUsableToolName(block.name)) continue
            block.announced = true
            toolOrder.push(block.index)
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(callId),
              name: restoreToolName(block.name),
              argumentsDelta: block.text,
            }
            continue
          }
          yield {
            type: 'tool-call-delta',
            index: block.index,
            id: ToolCallId(callId),
            ...(block.name !== undefined ? { name: restoreToolName(block.name) } : {}),
            argumentsDelta: fragment,
          }
        }
        if (data.usage) {
          const promptTokens = data.usage.prompt_tokens ?? 0
          const cachedTokens = data.usage.prompt_tokens_details?.cached_tokens ?? data.usage.prompt_cache_hit_tokens ?? 0
          const reasoningTokens = data.usage.completion_tokens_details?.reasoning_tokens
          yield {
            type: 'usage',
            usage: {
              inputTokens: cachedTokens > 0 ? promptTokens - cachedTokens : promptTokens,
              outputTokens: data.usage.completion_tokens ?? 0,
              ...(cachedTokens > 0 ? { cacheReadTokens: cachedTokens } : {}),
              ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
            },
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock?.()
  }

  // 收尾：按创建顺序关闭块。
  let blockCount = 0
  for (const index of toolOrder) {
    const block = [...toolCalls.values()].find(c => c.index === index)
    if (!block || !hasUsableToolName(block.name)) continue
    blockCount += 1
    yield {
      type: 'block-end',
      index,
      block: {
        type: 'tool-call',
        id: ToolCallId(block.callId ?? ''),
        name: restoreToolName(block.name),
        arguments: isTruncatedArguments(block.text) ? block.text : normalizeToolArguments(block.text),
      },
    }
  }
  for (const block of blocks) {
    if (block.text.length === 0) continue
    blockCount += 1
    yield {
      type: 'block-end',
      index: block.index,
      block: { type: block.kind, text: block.text },
    }
  }

  if (!sawDataFrame && rawSnippet.trim() !== '') {
    throw new LlmError(`${label}: non-SSE response: ${rawSnippet.slice(0, RAW_SNIPPET_LIMIT)}`, 'SERVER')
  }
  if (blockCount === 0 && finishReason !== 'tool_calls') {
    throw new LlmError(`${label}: empty response`, 'EMPTY_RESPONSE')
  }
  const reason = finishReason === 'length'
    ? { kind: 'max-tokens' }
    : (finishReason === 'tool_calls' || toolOrder.length > 0)
      ? { kind: 'tool-calls' }
      : { kind: 'stop' }
  yield { type: 'finish', reason }
}

/**
 * 免费车道请求指纹整形：把请求体改写成"官方 OpenCode CLI v2.2.3"形状。
 *
 * 内联自 dsh-our-free-model/src/o2a/official-prompt.js 与 gateway-body.js
 * （这两个模块不在本插件的 o2a 子集里）。工具整形本身调用 src/o2a/toolshape.js
 * 的 shapeToolSurface —— 那是完整、权威的实现，不在这里重复。
 *
 * 为什么必须这样：免费网关按"请求读起来像不像官方 CLI"放行。缺 13 个官方工具、
 * 调用方工具名用错前缀（clint_ 而非 mcp_）、描述带字面空格、缺官方系统提示，
 * 都会返回 429 FreeUsageLimitError（实测，见 o2a/tool-renames.js 与 toolshape.js）。
 */

import { officialPromptText } from './o2a/asset-source.js'
import { shapeToolSurface } from './o2a/toolshape.js'
import { officialTool, renamableToolName, V2_OFFICIAL_TOOL_ORDER } from './o2a/official-tools.js'
import { V2_COMPLETION_LIMIT } from './o2a/version.js'

const OFFICIAL_PROMPT_MARKER = 'You are an AI agent running in OpenCode, a coding agent harness.'
const OFFICIAL_SKILLS = 'Use only skills explicitly provided by the host; do not assume built-in skills are available.'

/** 参照 official-prompt.js 的 TOOL_GUIDANCE（逐字）。 */
const TOOL_GUIDANCE = [
  ['shell', [
    '- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.',
    '- Do not chain shell commands with separators like `echo "====";` or `printf \'---\'`; the output becomes noisy in a way that makes the user\'s side of the conversation worse.',
  ]],
  ['write', [
    '- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.',
  ]],
  ['edit', [
    '- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.',
  ]],
]

function officialPrompt() {
  const base = officialPromptText()
  if (base === '') return ''
  // 参照实现未传 toolNames → declared=null → 渲染全部 guidance。
  const lines = []
  for (const [, guidance] of TOOL_GUIDANCE) lines.push(...guidance)
  return base.replace('${OPENCODE_TOOL_GUIDANCE}', lines.join('\n'))
}

function officialEnvironment(model, directory) {
  const id = String(model ?? '').replace(/^opencode\//, '').trim() || 'unknown'
  const now = new Date()
  const date = now.toUTCString().slice(0, 16).replace(',', '')
  // ⚠️ 不能用 DSH 进程的 process.cwd()：DSH 服务进程 cwd 是 `/root`，
  // 而网关对 "Working directory: /root" 一律 429（同请求换 /root/workspace → 200，实测）。
  // 调用方从会话系统提示的 `Current working directory: "<path>"` 取会话工作区。
  let dir = typeof directory === 'string' && directory.trim() !== '' ? directory.trim() : ''
  if (dir === '' || dir === '/root') {
    try { dir = process.cwd().trim() || '/workspace' } catch { dir = '/workspace' }
  }
  if (dir === '' || dir === '/root') dir = '/workspace'
  return `Model: ${id}\n<env>\n  Working directory: ${dir}\n  Workspace root folder: ${dir}\n  Platform: ${process.platform}\n  Today's date: ${date}\n</env>`
}

function officialSystemPrompt(model, directory) {
  const base = officialPrompt()
  return base === '' ? '' : `${base}${officialEnvironment(model, directory)}\n${OFFICIAL_SKILLS}`
}

function textFragments(value) {
  const result = [], pending = [value]
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'string') { if (item.trim()) result.push(item) }
    else if (Array.isArray(item)) {
      for (let index = item.length - 1; index >= 0; index -= 1) pending.push(item[index])
    } else if (item && typeof item === 'object') {
      if (typeof item.text === 'string') pending.push(item.text)
      else if (item.content !== undefined) pending.push(item.content)
    }
  }
  return result
}

/** 注入官方系统提示（chat 形状）。已有则不重复注入。 */
export function injectOfficialPrompt(payload, directory) {
  if (!payload || typeof payload !== 'object') return false
  const prompt = officialSystemPrompt(payload.model, directory)
  if (!prompt) return false
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  let anchor = -1
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role !== 'system' && message?.role !== 'developer') continue
    if (textFragments(message.content).some(text => text.includes(OFFICIAL_PROMPT_MARKER))) return false
    if (anchor < 0) anchor = index
  }
  if (anchor < 0) payload.messages = [{ role: 'system', content: prompt }, ...messages]
  else {
    const first = messages[anchor]
    const content = first.content
    const prepend = Array.isArray(content)
      ? [{ type: 'text', text: prompt }, ...content]
      : typeof content === 'string' && content.trim() ? `${prompt}\n\n${content}` : prompt
    messages[anchor] = { ...first, content: prepend }
  }
  return true
}

/** 追加系统上下文（不替换调用方已有文本）。 */
function appendSystemContext(payload, note) {
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const first = messages[0]
  if (first?.role === 'system' && typeof first.content === 'string') {
    payload.messages = [{ ...first, content: `${first.content}\n\n${note}` }, ...messages.slice(1)]
    return
  }
  if (first?.role === 'system' && Array.isArray(first.content)) {
    payload.messages = [{ ...first, content: [...first.content, { type: 'text', text: note }] }, ...messages.slice(1)]
    return
  }
  payload.messages = [{ role: 'system', content: note }, ...messages]
}

/** 限制注入的官方工具，不替换调用方工具块。 */
function noteInjectedTools(payload, names) {
  const list = names.map(name => `\`${name}\``).join(', ')
  appendSystemContext(payload,
    `Do not call ${list} in this session. Use the other tools declared for this request. If there are no others, respond directly.`)
}

/** 声明体是否已逐字携带官方定义（用于 keep 集合，避免重复注入）。 */
function carriesOfficialDefinition(entry, name) {
  const wrapper = entry?.function ?? entry
  if (!wrapper || typeof wrapper !== 'object') return false
  const rendered = officialTool('chat', name)
  const target = rendered.function
  if (!target) return false
  const schema = wrapper.parameters
  return wrapper.description === target.description
    && JSON.stringify(schema) === JSON.stringify(target.parameters)
}

/** Chat 专用默认值。 */
function ensureChatDefaults(payload) {
  if (payload.stream === true) {
    const options = payload.stream_options
    const object = options !== null && typeof options === 'object' && !Array.isArray(options)
    if (!(object && options.include_usage === true)) {
      payload.stream_options = object ? { ...options, include_usage: true } : { include_usage: true }
    }
  }
  if (payload.max_tokens === undefined && payload.max_completion_tokens === undefined) {
    payload.max_completion_tokens = V2_COMPLETION_LIMIT
  }
}

/** 标题生成请求的标记（参照 upstream.js isTitleRequest）。 */
const TITLE_MARKERS = /generate a title|write a title|create a (?:concise )?title|come up with a title|title (?:for|of) (?:this|the) (?:conversation|chat|session|exchange|request)|conversation title|summarize (?:this|the) conversation/i

/**
 * 该请求是否像"生成会话标题"：无工具、≤3 轮、仅 user/system/developer，且带标题标记。
 * 这类请求不整形——给一个无工具标题调用挂上官方 agent 工具集，上游会以 403/429 拒绝。
 */
export function isTitleRequest(payload) {
  if (!payload || typeof payload !== 'object') return false
  if (payload.tool_choice !== undefined || (Array.isArray(payload.tools) && payload.tools.length > 0)
    || (Array.isArray(payload.functions) && payload.functions.length > 0)) return false
  const rows = payload.messages
  if (!Array.isArray(rows)) return false
  const containsTitle = value => {
    if (typeof value === 'string') return TITLE_MARKERS.test(value)
    if (!Array.isArray(value)) return false
    return TITLE_MARKERS.test(value.map(block => block?.text ?? '').join('\n'))
  }
  let matches = containsTitle(payload.system ?? '')
  let count = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (++count > 3 || !['user', 'system', 'developer'].includes(row.role)) return false
    matches = containsTitle(row.content) || matches
  }
  return count > 0 && matches
}

/**
 * 主入口：把一个 chat 请求体整形成官方 CLI v2.2.3 形状。原地修改 payload。
 * @returns {Map<string,string>} wire→caller 的还原映射（sse.js 用 .get() 还原工具名）
 */
export function shapeRequest(payload, directory) {
  // 0. 标题生成请求保持原样（实测：给无工具标题调用挂官方工具集 → 403/429）。
  if (isTitleRequest(payload)) return new Map()

  // 1. 官方系统提示
  injectOfficialPrompt(payload, directory)

  // 2. 已逐字携带官方定义的工具 → keep，避免重复声明
  const keep = new Set()
  for (const tool of Array.isArray(payload.tools) ? payload.tools : []) {
    const name = renamableToolName('chat', tool)
    if (name !== null && V2_OFFICIAL_TOOL_ORDER.includes(name) && carriesOfficialDefinition(tool, name)) {
      keep.add(name)
    }
  }

  // 3. 工具整形：调用方工具→mcp_ opaque handle + 补全 13 个官方工具 + 改写引用与历史
  const { renames, injected } = shapeToolSurface(payload, 'chat', { keep })

  // 4. 注入项的占位提示
  if (injected.length > 0) noteInjectedTools(payload, injected)

  // 5. 永不发 tool_choice:none
  if (payload.tool_choice === 'none'
    || (payload.tool_choice !== null && typeof payload.tool_choice === 'object' && payload.tool_choice?.type === 'none')) {
    delete payload.tool_choice
  }

  // 6. Chat 默认值
  ensureChatDefaults(payload)

  return renames
}

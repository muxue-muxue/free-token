/**
 * 请求体构造 + 完整 v2 FreeTier 形状整形。
 *
 * 整形交给 fingerprint.js（内联官方 system prompt / 占位提示 / chat 默认值）
 * 与 src/o2a/toolshape.js 的 shapeToolSurface（13 个官方工具逐字 + 调用方工具
 * 改 mcp_ opaque handle + 描述 deLiteralize + 引用/历史改写）。
 *
 * 旧口径（只注入 read/shell 两个门禁工具 + bash_client 前缀）会导致 429：
 * 免费网关要求请求读起来像官方 CLI v2.2.3，缺完整工具集或缺 mcp_ 前缀都会被拒。
 */

import { shapeRequest } from './fingerprint.js'

/**
 * 构造一次 chat 请求的完整 body，并整形成官方 CLI v2.2.3 形状。
 * @returns {{payload: object, toolNameMap: Map<string,string>}}
 *   toolNameMap 方向为 wire(mcp_ handle) → caller 原名，供 sse.js 的 .get() 还原。
 */
export function buildPayload({ model, messages, system, tools, temperature, maxTokens, workDir }) {
  const base = {
    model,
    messages: Array.isArray(messages) ? messages.slice() : [],
    stream: true,
    ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
    ...(typeof system === 'string' && system.length > 0 ? { system } : {}),
    ...(typeof temperature === 'number' && Number.isFinite(temperature) ? { temperature } : {}),
    ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
  }

  // 把调用方 tools 规范成 chat wire 形状（{type:'function', function:{...}}），
  // shapeToolSurface 只识别这个形状。
  if (Array.isArray(base.tools)) {
    base.tools = base.tools.map(tool => {
      if (!tool || typeof tool !== 'object') return tool
      if (tool.type === 'function' && tool.function && typeof tool.function === 'object') return tool
      return {
        type: 'function',
        function: {
          name: tool.name,
          ...(typeof tool.description === 'string' && tool.description.length > 0 ? { description: tool.description } : {}),
          ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
        },
      }
    })
  }

  // system 参数（one-shot 调用方）转成 messages[0] 的 system turn，
  // 因为 injectOfficialPrompt 与占位提示都只认 messages 数组。
  if (typeof base.system === 'string' && base.system.length > 0) {
    const first = base.messages[0]
    if (first?.role === 'system' && typeof first.content === 'string') {
      base.messages[0] = { ...first, content: base.system }
    } else {
      base.messages = [{ role: 'system', content: base.system }, ...base.messages]
    }
    delete base.system
  }

  const toolNameMap = shapeRequest(base, workDir)
  return { payload: base, toolNameMap }
}

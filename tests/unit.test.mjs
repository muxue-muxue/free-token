/**
 * 离线单测：固化关键约束，全部纯逻辑、不依赖真实网络与 ctx。
 * 运行：node tests/unit.test.mjs
 */
import assert from 'node:assert/strict'
import { mintSessionIdentifier, isCanonicalSession, gatewayHeaders, deriveProjectId } from '../src/identity.js'
import { isFreeOpencodeModel, isReachableOpencodeModel, classifyOpencodeError, OPENCODE_FALLBACK_MODELS, FREE_LANE_UA } from '../src/product.js'
import { buildPayload } from '../src/messages.js'
import { STATE, PROBE_OPTION_KEY, PROBE_OPTION_VALUE, probeOne } from '../src/probe.js'
import { shapeOf, DEFAULTS, installReroll } from '../src/reroll.js'

let pass = 0
function test(name, fn) {
  try { fn(); pass += 1; console.log('  ✓', name) }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1 }
}

console.log('身份形状（匿名 403 关键）')
test('种子铸造出合法 ses_ 形状', () => {
  const id = mintSessionIdentifier('session-1234-abcd')
  assert.equal(isCanonicalSession(id), true)
  assert.equal(id.length, 30)
  assert.match(id, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
})
test('同种子稳定、不同种子不同', () => {
  assert.equal(mintSessionIdentifier('seed-a'), mintSessionIdentifier('seed-a'))
  assert.notEqual(mintSessionIdentifier('seed-a'), mintSessionIdentifier('seed-b'))
})
test('合法 id 透传不改写', () => {
  const id = mintSessionIdentifier('seed-x')
  assert.equal(mintSessionIdentifier(id), id)
})
test('project id 是 40hex', () => {
  assert.match(deriveProjectId('anything'), /^[0-9a-f]{40}$/)
})
test('头集四同值 + UA 2.2.3', () => {
  const h = gatewayHeaders({ session: 'seed' })
  assert.equal(h['x-opencode-session'], h['x-opencode-session-id'])
  assert.equal(h['x-opencode-session-id'], h['x-session-affinity'])
  assert.equal(h['x-session-affinity'], h['x-session-id'])
  assert.equal(h['user-agent'], FREE_LANE_UA)
  assert.match(h['user-agent'], /^opencode\/[a-z0-9-]+\/(\d+)\.\d+\.\d+\/[a-z0-9-]+$/)
})

console.log('免费判定与错误分类')
test('表内免费模型为真、表外为假', () => {
  assert.equal(isFreeOpencodeModel('big-pickle'), true)
  assert.equal(isFreeOpencodeModel('claude-sonnet'), false)
})
test('可达性只认兜底表', () => {
  assert.equal(isReachableOpencodeModel('big-pickle'), true)
  assert.equal(isReachableOpencodeModel('ling-3.0-flash-fin-free'), false)
})
test('FreeUsageLimitError 按类型名分类（不看状态码）', () => {
  const info = classifyOpencodeError(403, '{"message":"FreeUsageLimitError"}', {})
  assert.equal(info.kind, 'free_usage_limit')
})
test('402 归 quota 而非 SERVER', () => {
  assert.equal(classifyOpencodeError(402, 'insufficient funds', {}).kind, 'quota')
})

console.log('门禁工具（匿名 403 头号风险）')
test('注入 read/shell 两个门禁工具', () => {
  const { payload } = buildPayload({ model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }] })
  const names = (payload.tools || []).map(t => t.function?.name || t.name)
  assert.ok(names.includes('read'), '缺 read')
  assert.ok(names.includes('shell'), '缺 shell')
})
test('read 描述逐字（长度与开头）', () => {
  const { payload } = buildPayload({ model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }] })
  const read = (payload.tools || []).find(t => (t.function?.name || t.name) === 'read')
  const desc = read?.function?.description || read?.description || ''
  assert.equal(desc.length, 489)
  assert.ok(desc.startsWith('Read the contents of a file or directory.'))
})
test('注入后追加"别调"系统提示', () => {
  const { payload } = buildPayload({ model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }] })
  const all = [payload.system, ...payload.messages.map(m => m.content)].filter(Boolean).join('\n')
  assert.match(all, /Do not call `edit`, `glob`, `grep`/)
  assert.match(all, /in this session\. Use the other tools declared for this request/)
})
test('tool_choice:none 被去掉', () => {
  const { payload } = buildPayload({ model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }], tools: [] })
  assert.notEqual(payload.tool_choice, 'none')
})

console.log('换路与探测标记')
test('探测标记常量正确', () => {
  assert.equal(PROBE_OPTION_KEY, '__opencodeLiteProbe')
  assert.equal(PROBE_OPTION_VALUE, true)
})
test('默认换路参数符合计划', () => {
  assert.equal(DEFAULTS.windowMs, 2000)
  assert.equal(DEFAULTS.thresholdTps, 150)
  assert.equal(DEFAULTS.maxRetries, 3)
  assert.equal(DEFAULTS.maxPromptTokens, 60000)
})
test('响应 id 形状识别', () => {
  assert.equal(shapeOf('gw-abc'), 'gw')
  assert.equal(shapeOf('chatcmpl-abc'), 'chatcmpl')
  assert.equal(shapeOf(''), 'none')
})
test('探测状态枚举齐全', () => {
  assert.ok(STATE.available && STATE.regionBlocked && STATE.unavailable && STATE.throttled && STATE.unknown)
})

console.log('v2 工具形状（429 根因）')
test('声明 13 个官方工具', () => {
  const { payload } = buildPayload({ model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }] })
  const names = (payload.tools || []).map(t => t.function?.name || t.name)
  for (const n of ['edit','glob','grep','patch','question','read','shell','skill','subagent','todowrite','webfetch','websearch','write']) {
    assert.ok(names.includes(n), '缺官方工具 ' + n)
  }
})
test('调用方工具改名 mcp_<hash> 并记录还原映射', () => {
  const { payload, toolNameMap } = buildPayload({
    model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'bash', description: 'Run bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
  })
  const names = (payload.tools || []).map(t => t.function?.name || t.name)
  const handle = [...toolNameMap].find(([, v]) => v === 'bash')?.[0]
  assert.ok(handle && handle.startsWith('mcp_'), '未生成 mcp_ handle')
  assert.ok(names.includes(handle))
  assert.ok(!names.includes('bash'))
})
test('标题生成请求不整形（无工具、无官方提示）', () => {
  const { payload } = buildPayload({
    model: 'big-pickle',
    messages: [{ role: 'user', content: 'Generate a title for this conversation: hello' }],
  })
  assert.equal(payload.tools, undefined)
  assert.ok(!String(payload.messages?.[0]?.content ?? '').includes('You are an AI agent running in OpenCode'))
})


console.log('会话工作目录（429 根因）')
test('官方提示 env 用传入的 workDir', () => {
  const { payload } = buildPayload({ model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }], workDir: '/root/workspace' })
  assert.match(payload.messages[0].content, /Working directory: \/root\/workspace/)
})
test('workDir 缺省或为 /root 时不写 /root', () => {
  const { payload } = buildPayload({ model: 'big-pickle', messages: [{ role: 'user', content: 'hi' }], workDir: '/root' })
  assert.doesNotMatch(payload.messages[0].content, /Working directory: \/root\n/)
  assert.doesNotMatch(payload.messages[0].content, /Workspace root folder: \/root\n/)
})
test('DSH 标题请求（Create a concise title）不整形', () => {
  const { payload } = buildPayload({
    model: 'big-pickle',
    system: 'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    messages: [{ role: 'user', content: '你好' }],
  })
  assert.equal(payload.tools, undefined)
})

console.log('探测判定（思考型模型不误判未知）')
async function testAsync(name, fn) {
  try { await fn(); pass += 1; console.log('  ✓', name) }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1 }
}
function mockLlm(chunks) {
  return { llm: { async *stream() { for (const chunk of chunks) yield chunk } } }
}
const PROBE_MODEL = { id: 'test-free' }

await testAsync('只有思考内容 + max-tokens 也算可用', async () => {
  const out = await probeOne(mockLlm([
    { type: 'reasoning-delta', text: 'thinking…' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]), PROBE_MODEL)
  assert.equal(out.state, STATE.available)
  assert.ok(out.ttftMs >= 0)
})

await testAsync('有可见文本 + stop 可用', async () => {
  const out = await probeOne(mockLlm([
    { type: 'text-delta', text: 'pong' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]), PROBE_MODEL)
  assert.equal(out.state, STATE.available)
})

await testAsync('完全没有内容仍判未知', async () => {
  const out = await probeOne(mockLlm([
    { type: 'finish', reason: { kind: 'stop' } },
  ]), PROBE_MODEL)
  assert.equal(out.state, STATE.unknown)
  assert.match(out.detail, /未返回内容/)
})

await testAsync('异常结束原因仍判未知', async () => {
  const out = await probeOne(mockLlm([
    { type: 'text-delta', text: 'x' },
    { type: 'finish', reason: { kind: 'content-filter' } },
  ]), PROBE_MODEL)
  assert.equal(out.state, STATE.unknown)
  assert.match(out.detail, /content-filter/)
})

await testAsync('限流（429）给出额度用尽与等待提示', async () => {
  const err = Object.assign(new Error('opencode-lite: HTTP 429 — Free usage limit reached'), {
    code: 'RATE_LIMIT',
    status: 429,
    failure: { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 3910000, message: 'Free usage limit reached' },
  })
  const out = await probeOne({ llm: { stream() { throw err } } }, PROBE_MODEL)
  assert.equal(out.state, STATE.throttled)
  assert.match(out.detail, /上游限流（429）/)
  assert.match(out.detail, /免费额度用尽/)
  assert.match(out.detail, /66 分钟/)
  assert.match(out.detail, /不要点「重新探测」/)
  assert.equal(out.retryAfterMs, 3910000)
})

await testAsync('429 限流即使文本含 model unavailable 也判限流', async () => {
  const err = Object.assign(new Error('{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached; model is unavailable right now"}}'), {
    status: 429,
    failure: { status: 429, message: 'Free usage limit reached; model is unavailable right now' },
  })
  const out = await probeOne({ llm: { stream() { throw err } } }, PROBE_MODEL)
  assert.equal(out.state, STATE.throttled)
  assert.match(out.detail, /上游限流（429）/)
})

await testAsync('DSH 结束事件里的限流按限流处理（不误报未返回内容）', async () => {
  const out = await probeOne(mockLlm([
    { type: 'finish', reason: { kind: 'error', failure: {
      message: 'opencode-lite: HTTP 429 — Free usage limit reached',
      code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 3910000,
    } } },
  ]), PROBE_MODEL)
  assert.equal(out.state, STATE.throttled)
  assert.match(out.detail, /上游限流（429）/)
  assert.match(out.detail, /66 分钟/)
  assert.equal(out.retryAfterMs, 3910000)
})

await testAsync('DSH 结束事件里的非限流错误给出失败原因', async () => {
  const out = await probeOne(mockLlm([
    { type: 'finish', reason: { kind: 'error', failure: {
      message: 'opencode-lite: 网络错误 ECONNRESET', code: 'TRANSPORT',
    } } },
  ]), PROBE_MODEL)
  assert.equal(out.state, STATE.unknown)
  assert.match(out.detail, /测试失败：opencode-lite: 网络错误/)
})

console.log('流式中断重试')
function makeRerollHandlers() {
  const handlers = {}
  const ctx = {
    on(event, handler) { handlers[event] = handler },
    effect(fn) { fn(); return () => {} },
    logger: { info() {}, warn() {} },
  }
  installReroll(ctx, { enabled: true, isFreeModel: () => true })
  return handlers
}
const REROLL_OPTIONS = { provider: 'opencode-lite', model: 'test-free', messages: [] }

await testAsync('零输出的传输错误自动重试一次', async () => {
  const handlers = makeRerollHandlers()
  let calls = 0
  const next = () => {
    calls += 1
    const n = calls
    return (async function* () {
      if (n === 1) throw Object.assign(new Error('boom'), { code: 'TRANSPORT' })
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
  const types = []
  for await (const chunk of handlers['llm/stream'](REROLL_OPTIONS, next)) types.push(chunk.type)
  assert.equal(calls, 2)
  assert.deepEqual(types, ['text-delta', 'finish'])
})

await testAsync('已输出内容后断开不重试', async () => {
  const handlers = makeRerollHandlers()
  let calls = 0
  const next = () => {
    calls += 1
    return (async function* () {
      yield { type: 'text-delta', index: 0, text: 'x' }
      throw Object.assign(new Error('boom'), { code: 'TRANSPORT' })
    })()
  }
  await assert.rejects(async () => {
    for await (const _ of handlers['llm/stream'](REROLL_OPTIONS, next)) { /* drain */ }
  })
  assert.equal(calls, 1)
})

console.log(`\n通过 ${pass} 项`)

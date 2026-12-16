/**
 * 会话 id 铸造与网关头集。照抄 dsh-our-free-model/src/o2a/identity.js（权威）
 * 与 src/o2a/headers.js 的形状约束。
 *
 * 免费网关校验三件事：
 * 1. 形状 `ses_` + 12 hex + 14 base62；
 * 2. 前 12 hex 是取反的时间相位，低位落在 0xfc0..0xfff；
 * 3. 同一会话 id 必须稳定（配额按 (project, session) 计）。
 */

import { createHash, randomBytes } from 'node:crypto'
import { FREE_LANE_UA } from './product.js'

export const CANONICAL_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/
export const DESCENDING_TIME_RE = /^[0-9a-f]{9}f[c-f][0-9a-f]$/
export const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

const SESSION_TIMESTAMP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const SESSION_PHASE_MS = 2n ** 36n
const FIELD_BITS = 48n
const FIELD_MASK = (1n << FIELD_BITS) - 1n
const COUNTER_ONE = 1n
const PAYLOAD_OFFSET = 6
const PAYLOAD_BYTES = 10
const PAYLOAD_CHARS = 14
const MS_PER_DAY = 86400000

// 进程盐：同一 seed 在同一进程内稳定，跨进程不同。
const processSalt = randomBytes(16)

/** 形状 + 取值范围都合法才透传，绝不改写合法 id。 */
export function isCanonicalSession(value) {
  if (typeof value !== 'string') return false
  if (!CANONICAL_SESSION_RE.test(value)) return false
  return DESCENDING_TIME_RE.test(value.slice(4, 16))
}

/** isCanonicalSession 的别名，对齐 o2a 的命名。 */
export const isOfficialSessionID = isCanonicalSession

function encodePhaseField(now, hash) {
  const offset = hash[0] * 16777216 + hash[1] * 65536 + hash[2] * 256 + hash[3]
  const midnight = Math.floor(now / MS_PER_DAY) * MS_PER_DAY
  const stamp = midnight - (offset % SESSION_TIMESTAMP_WINDOW_MS)
  const field = ((BigInt(stamp) << 12n) | COUNTER_ONE) & FIELD_MASK
  return (FIELD_MASK - field).toString(16).padStart(12, '0')
}

function encodeFixedBase62(bytes, width) {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  let text = ''
  for (let remaining = width; remaining > 0; remaining -= 1) {
    text = BASE62_ALPHABET[Number(value % 62n)] + text
    value /= 62n
  }
  return text
}

/**
 * 把任意"种子"（包括换路插件的 `session-<uuid>`）铸造成合法 ses_ id。
 * 已经是合法 id 则原样返回。seed 缺失时用随机值。
 */
export function mintSessionIdentifier(seed, now = Date.now()) {
  const signal = seed === undefined || seed === null || String(seed) === '' ? randomBytes(16).toString('hex') : String(seed)
  if (isCanonicalSession(signal)) return signal
  const digest = createHash('sha256')
    .update('ses')
    .update('\0')
    .update(processSalt)
    .update('\0')
    .update(signal)
    .digest()
  const phase = encodePhaseField(now, digest)
  const payload = encodeFixedBase62(digest.subarray(PAYLOAD_OFFSET, PAYLOAD_OFFSET + PAYLOAD_BYTES), PAYLOAD_CHARS)
  return `ses_${phase}${payload}`
}

/** 40hex project id（与 o2a/headers.js 的 projectID 逐字一致）。 */
export function deriveProjectId(identity) {
  const value = String(identity ?? '')
  if (value === 'global' || /^[0-9a-f]{40}$/.test(value)) return value
  return createHash('sha256').update(`opencode-project\0${value}`).digest('hex').slice(0, 40)
}

/** 每请求的传输追踪头（o2a/headers.js traceHeaders 逐字）。 */
export function traceHeaders() {
  const entropy = randomBytes(32).toString('hex')
  const trace = entropy.slice(0, 32)
  const span = entropy.slice(32, 48)
  const parent = entropy.slice(48)
  return { traceparent: `00-${trace}-${span}-01`, b3: `${trace}-${span}-1-${parent}` }
}

/**
 * 构造网关头集：四同值 session 头 + project + client + UA + 追踪头 + accept。
 * 与 o2a/headers.js 的 gatewayHeaders 逐字段一致（accept 默认星号全通配）。
 */
export function gatewayHeaders({ session, childSession, project, accept, anthropic, userAgent } = {}) {
  const sid = isCanonicalSession(session) ? session : mintSessionIdentifier(session)
  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer public',
    'user-agent': userAgent ?? FREE_LANE_UA,
    'x-opencode-client': 'cli',
    'x-opencode-session-id': childSession ?? sid,
    'x-opencode-project': project === null || project === undefined ? deriveProjectId(sid) : deriveProjectId(project),
    ...traceHeaders(),
  }
  for (const key of ['x-session-affinity', 'x-session-id', 'x-opencode-session']) headers[key] = sid
  if (accept !== null) headers.accept = accept ?? '*/*'
  if (anthropic) headers['anthropic-beta'] = 'interleaved-thinking-2025-05-14'
  return headers
}

// 观测：事件日志（$DSH_HOME/opencode-lite/events.jsonl，8MB 轮转、串行写）
// + 重启后从日志恢复会话状态 + 徽标数据接口。
//
// 数据来自 reroll.js 的 shared / onEvent（同一进程单例）。
//
// 接口路径用 /opencode-lite/rate，刻意避开 panel.js 的 /opencode-lite/status
// 与 /opencode-lite/reprobe，避免两个所有者注册冲突。
//
// 徽标「会话标题栏胶囊」是客户端代码（client.js），不在本模块文件域；
// 本模块只提供它读取的数据接口与格式，客户端注入由 integration 处理。

import { appendFile, mkdir, readFile, rename, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { shared, onEvent } from './reroll.js'

const LOG_MAX_BYTES = 8 * 1024 * 1024
const STALE_MS = 86_400_000

function pairKey(provider, sessionId) {
  return `${provider}\u0000${sessionId}`
}

export function installObserve(ctx, config = {}) {
  const logDir = config.logDir
    || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'opencode-lite')
  const logFile = path.join(logDir, 'events.jsonl')
  let logReady = false
  let logBytes = 0
  let logQueue = Promise.resolve()

  // 串行写：一条 Promise 链保证行有序、轮转安全。
  function writeLine(line) {
    logQueue = logQueue.then(async () => {
      try {
        if (!logReady) { await mkdir(logDir, { recursive: true }); logReady = true }
        if (logBytes > LOG_MAX_BYTES) {
          try {
            await rm(path.join(logDir, 'events.1.jsonl'), { force: true })
            await rename(logFile, path.join(logDir, 'events.1.jsonl'))
          } catch { /* 文件不存在时无需轮转 */ }
          logBytes = 0
        }
        await appendFile(logFile, line, 'utf8')
        logBytes += Buffer.byteLength(line)
      } catch { /* 日志失败绝不中断请求 */ }
    })
  }

  // 订阅 reroll 事件落盘。
  const unsubscribe = onEvent((row) => writeLine(`${JSON.stringify(row)}\n`))
  ctx.effect(() => () => unsubscribe())

  // 从日志尾部恢复 recent / baselines，使重启后「第一请求」判定仍准确。
  async function restoreFromLog() {
    let raw
    try { raw = await readFile(logFile, 'utf8') } catch { return }
    const cutoff = Date.now() - STALE_MS
    const TAIL = 524_288
    const tail = raw.length > TAIL ? raw.slice(-TAIL) : raw
    const lines = tail.split('\n')
    if (tail.length !== raw.length) lines.shift()
    const turns = []
    for (const line of lines) {
      if (line.length === 0 || line.charCodeAt(0) !== 123) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (row?.kind !== 'turn' || typeof row.sessionId !== 'string' || typeof row.provider !== 'string') continue
      if (typeof row.ts !== 'string' || Date.parse(row.ts) < cutoff) continue
      turns.push(row)
    }
    for (const row of turns.slice(-200)) shared.recent.push(row)
    for (const row of turns) {
      const key = pairKey(row.provider, row.sessionId)
      const prev = shared.baselines.get(key)
      shared.baselines.set(key, {
        tps: typeof row.tps === 'number' ? row.tps : (prev?.tps ?? 0),
        ttfb: typeof row.ttfbMs === 'number' ? row.ttfbMs : (prev?.ttfb ?? 0),
        n: (prev?.n ?? 0) + 1,
        lastInput: Number(row.inputTokens ?? 0) + Number(row.cacheReadTokens ?? 0),
        out: (prev?.out ?? 0) + (Number(row.decodeMs ?? 0) > 0 ? Number(row.out ?? 0) : 0),
        decode: (prev?.decode ?? 0) + Number(row.decodeMs ?? 0),
        at: Number.isNaN(Date.parse(row.ts)) ? Date.now() : Date.parse(row.ts),
      })
    }
  }

  let resolveReady
  const ready = new Promise((resolve) => { resolveReady = resolve })
  const statusReady = Promise.race([
    ready,
    new Promise((resolve) => { const timer = setTimeout(resolve, 2000); timer?.unref?.() }),
  ])
  void (async () => {
    try { await restoreFromLog() } catch { /* 坏日志不阻塞启动 */ }
    resolveReady?.()
  })()

  /** 徽标读取的数据：当前会话速率、换路中状态、最近几轮、计数器。 */
  function statusPayload(sessionId) {
    const turns = shared.recent
      .filter((row) => row.kind === 'turn' && (sessionId === undefined || row.sessionId === sessionId))
      .slice(-6)
      .map((row) => ({
        ts: row.ts, sessionId: row.sessionId, model: row.model,
        tps: row.tps, decodeMs: row.decodeMs ?? null, ttfbMs: row.ttfbMs ?? null,
        cacheHit: row.cacheHit ?? null, first: row.first ?? false, finish: row.finish,
      }))
    const provider = 'opencode-lite'
    const baseline = sessionId === undefined ? undefined : shared.baselines.get(pairKey(provider, sessionId))
    const rate = baseline === undefined || !((baseline.decode ?? 0) > 0)
      ? null
      : {
          out: Math.round(baseline.out ?? 0),
          decodeMs: Math.round(baseline.decode ?? 0),
          tps: Math.round(((baseline.out ?? 0) * 1000) / (baseline.decode ?? 1)),
        }
    const cfg = shared.config
    return {
      ts: new Date().toISOString(),
      enabled: cfg.enabled !== false,
      dryRun: cfg.dryRun === true,
      reroll: {
        enabled: cfg.enabled !== false,
        windowMs: cfg.windowMs ?? null,
        thresholdTps: cfg.thresholdTps ?? null,
        maxRetries: cfg.maxRetries ?? null,
      },
      rerollState: sessionId === undefined ? null : (shared.rerollStatus.get(String(sessionId)) ?? null),
      rate,
      last: turns.length > 0 ? turns[turns.length - 1] : null,
      turns,
      counters: { ...shared.counters },
    }
  }

  // 徽标数据接口。ctx.inject 让缺少 webServer 时优雅降级（不影响核心功能）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      const server = webCtx.webServer
      webCtx.effect(() => server.register({
        kind: 'exact',
        path: '/opencode-lite/rate',
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.writeHead(405, { allow: 'GET, HEAD' })
              res.end()
              return
            }
            await statusReady
            const url = new URL(String(req.url ?? '/'), 'http://localhost')
            const sid = url.searchParams.get('session') ?? undefined
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify(statusPayload(sid)))
          } catch {
            res.writeHead(500)
            res.end()
          }
        },
      }), 'opencode-lite: GET /opencode-lite/rate')
    })
  }

  // /route：在会话里查看换路状态、计数和速率（只读，不发给模型）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (cmdCtx) => {
      cmdCtx.effect(() => cmdCtx.commands.register({
        name: 'route',
        description: '查看 OpenCode 免费模型的换路状态、计数和本会话速率',
        handler: async (invocation) => {
          const raw = String(invocation?.rawInput ?? '').trim().toLowerCase()
          const sessionId = invocation?.agent?.session?.id
          const data = statusPayload(sessionId === undefined ? undefined : String(sessionId))
          const lines = []
          lines.push(`opencode-lite：换路${data.enabled ? '开启' : '关闭'}${data.dryRun ? '（试运行）' : ''} · 阈值 ${data.reroll.thresholdTps ?? '-'} 字/秒 · 窗口 ${data.reroll.windowMs ?? '-'}ms · 最多重试 ${data.reroll.maxRetries ?? '-'} 次`)
          const c = data.counters
          lines.push(`计数：请求 ${c.requests ?? 0} · 尝试 ${c.attempts ?? 0} · 中止 ${c.aborted ?? 0} · 失败 ${c.failures ?? 0}`)
          lines.push(data.rate === null
            ? '本会话：还没有 opencode-lite 的速率记录'
            : `本会话：${data.rate.tps} 字/秒（${data.rate.out} 字 / ${(data.rate.decodeMs / 1000).toFixed(1)} 秒）`)
          if (data.rerollState?.active) lines.push(`换路中：第 ${data.rerollState.attempt ?? '-'} 次重发`)
          const recentTurns = raw === 'stats' ? data.turns : data.turns.slice(-3)
          if (recentTurns.length > 0) {
            lines.push(raw === 'stats' ? '最近轮次：' : '最近 3 轮：')
            for (const t of recentTurns) {
              const ttfb = t.ttfbMs == null ? '-' : Math.round(t.ttfbMs) + 'ms'
              lines.push(`  ${t.first ? '首' : '继'} · ${t.tps == null ? '-' : Math.round(t.tps)} 字/秒 · 首字 ${ttfb} · ${t.finish ?? '-'}`)
            }
          }
          return { kind: 'success', text: lines.join('\n') }
        },
      }), 'opencode-lite: /route')
    })
  }

  return { statusPayload, logDir, ready: statusReady }
}

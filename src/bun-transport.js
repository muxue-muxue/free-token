/**
 * Bun 传输层：免费网关的 POST 推理必须由 Bun 的 fetch 发出。
 *
 * 实测（参照 dsh-our-free-model 与本次验证）：同一请求体 + 同一组头，
 * Node fetch 得到 429 FreeUsageLimitError，Bun fetch 得到 200 ——
 * 上游对 TLS/HTTP 客户端指纹敏感，429 报文不区分「IP 配额烧尽」与「非官方客户端」。
 *
 * 结构照抄 dsh-our-free-model/src/bun-fetch.js（精简版）：
 * Node 通过 stdin 把请求 JSON 交给一个 bun 子进程 worker，worker 把
 * 「一行元数据 JSON + 原始响应字节」写到 stdout，这边还原成 web Response。
 */

import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { PassThrough, Readable } from 'node:stream'

const WORKER_SOURCE = `import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const init = { method: request.method, headers: request.headers, redirect: request.redirect ?? 'error' };
  if (request.body !== null) init.body = Buffer.from(request.body, 'base64');
  if (request.proxy !== undefined) init.proxy = request.proxy;
  const response = await fetch(request.url, init);
  const headers = [...response.headers].filter(([key]) => ![
    'content-encoding', 'content-length', 'transfer-encoding', 'connection',
    'keep-alive', 'trailer', 'upgrade',
  ].includes(key.toLowerCase()));
  const metadata = Buffer.from(JSON.stringify({ status: response.status, statusText: response.statusText, headers }) + '\\n');
  await pipeline(Readable.from((async function* () {
    yield metadata;
    if (response.body) for await (const chunk of response.body) yield chunk;
  })()), process.stdout);
} catch (error) {
  try {
    const detail = error && error.stack ? error.stack : String(error);
    process.stderr.write('worker error: ' + detail + '\\n');
  } catch { /* 写 stderr 失败也要退出 */ }
  process.exitCode = 1;
}
`

let workerPath

/** 把内联 worker 写到数据目录（$DSH_HOME/opencode-lite/run/worker.mjs），失败回退 tmpdir。 */
export function bunWorkerPath() {
  if (workerPath !== undefined && existsSync(workerPath)) return workerPath
  try {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
    const dir = join(home, 'opencode-lite', 'run')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'worker.mjs')
    writeFileSync(file, WORKER_SOURCE, { mode: 0o600 })
    workerPath = file
  } catch {
    const dir = mkdtempSync(join(tmpdir(), 'opencode-lite-bun-'))
    workerPath = join(dir, 'worker.mjs')
    writeFileSync(workerPath, WORKER_SOURCE, { mode: 0o600 })
  }
  return workerPath
}

/** 找一个原生 bun 可执行文件（不要 shell shim）。 */
export function findBunExecutable(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const name = platform === 'win32' ? 'bun.exe' : 'bun'
  const candidates = []
  if (env.OPENCODE_LITE_BUN) candidates.push(env.OPENCODE_LITE_BUN)
  if (env.BUN_INSTALL) candidates.push(join(env.BUN_INSTALL, 'bin', name))
  candidates.push(join(home, '.bun', 'bin', name))
  for (const part of (env.PATH || '').split(platform === 'win32' ? ';' : delimiter)) {
    if (part) candidates.push(join(part.replace(/^"|"$/g, ''), name))
  }
  candidates.push('/usr/local/bin/bun', '/usr/bin/bun', '/opt/homebrew/bin/bun')
  for (const candidate of candidates) {
    try {
      const path = resolve(candidate)
      if (platform === 'win32' && !path.toLowerCase().endsWith('.exe')) continue
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch { /* try next */ }
  }
  return undefined
}

/**
 * 用 Bun 子进程发一次请求，返回 web Response。
 * init.body 需为字符串或 Uint8Array；init.signal 控制整个响应生命周期。
 */
export async function bunFetch(url, init = {}, options = {}) {
  const { signal } = init
  signal?.throwIfAborted()
  const executable = options.executable || findBunExecutable()
  if (!executable) {
    throw new Error('未找到 Bun 可执行文件：免费推理需要 Bun（npm i -g bun），或把路径写入 OPENCODE_LITE_BUN 环境变量。')
  }
  if (init.body != null && typeof init.body !== 'string' && !(init.body instanceof Uint8Array)) {
    throw new TypeError('bunFetch body 需为字符串或 Uint8Array')
  }
  const payload = JSON.stringify({
    url: String(url),
    method: init.method || 'GET',
    headers: [...new Headers(init.headers)],
    body: init.body == null ? null : Buffer.from(init.body).toString('base64'),
    redirect: init.redirect ?? 'error',
  })
  return new Promise((resolveResponse, reject) => {
    let child
    let body
    let header = Buffer.alloc(0)
    let stderr = ''
    let receivedHeaders = false
    let stopped = false
    const stop = () => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const fail = error => {
      if (stopped) return
      stopped = true
      reject(error)
      body?.destroy(error)
      stop()
    }
    const onAbort = () => fail(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    try {
      child = spawn(executable, [bunWorkerPath()], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch {
      reject(new Error('Bun worker 启动失败。'))
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', () => fail(new Error('Bun worker 启动失败。')))
    child.stdin.on('error', () => fail(new Error('Bun worker 输入失败。')))
    // 收下 worker 的报错（只留最后 4KB）：区分「上游断流」与「进程被杀」全靠它。
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-4096) })
    child.stdout.on('error', () => fail(new Error('Bun worker 输出失败。')))
    child.on('close', (code, signalName) => {
      signal?.removeEventListener('abort', onAbort)
      if (!stopped) {
        if (code === 0 && receivedHeaders) { stopped = true; body?.end(); return }
        const why = signalName ? `被信号 ${signalName} 终止` : `退出码 ${code}`
        const phase = receivedHeaders ? '流式响应中途退出' : '返回响应头前退出'
        const detail = stderr.trim()
        fail(new Error(`Bun worker ${phase}（${why}）${detail === '' ? '' : `：${detail}`}`))
      }
    })
    const onData = chunk => {
      if (stopped) return
      header = Buffer.concat([header, chunk])
      const newline = header.indexOf(10)
      if (newline > 1024 * 1024 || (newline < 0 && header.length > 1024 * 1024)) {
        fail(new Error('Bun worker 响应头无效。'))
        return
      }
      if (newline < 0) return
      child.stdout.pause()
      child.stdout.removeListener('data', onData)
      try {
        const meta = JSON.parse(header.subarray(0, newline).toString('utf8'))
        if (!Number.isInteger(meta.status) || meta.status < 200 || meta.status > 599 || !Array.isArray(meta.headers)) throw new Error()
        const headers = new Headers(meta.headers)
        for (const key of ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'trailer', 'upgrade']) headers.delete(key)
        const empty = init.method?.toUpperCase() === 'HEAD' || [204, 205, 304].includes(meta.status)
        const rest = header.subarray(newline + 1)
        header = null
        if (!empty) {
          body = new PassThrough()
          body.on('close', () => { if (!stopped) { stopped = true; stop() } })
          const webBody = Readable.toWeb(body, { strategy: { highWaterMark: 64 * 1024, size: c => c.byteLength } })
          const response = new Response(webBody, { status: meta.status, statusText: meta.statusText, headers })
          receivedHeaders = true
          if (rest.length) child.stdout.unshift(rest)
          child.stdout.pipe(body, { end: false })
          resolveResponse(response)
        } else {
          receivedHeaders = true
          resolveResponse(new Response(null, { status: meta.status, statusText: meta.statusText, headers }))
          child.stdout.resume()
        }
      } catch { fail(new Error('Bun worker 响应头无效。')) }
    }
    child.stdout.on('data', onData)
    if (signal?.aborted) onAbort()
    if (!stopped) child.stdin.end(payload)
  })
}

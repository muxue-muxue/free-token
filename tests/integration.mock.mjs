/**
 * 集成冒烟：用 mock ctx 验证 apply() 把三个模块正确接线，
 * 不真实安装、不污染用户 profile。
 * 运行：node tests/integration.mock.mjs
 */
import assert from 'node:assert/strict'
import { apply, name, inject } from '../index.js'

const calls = { registerAdapter: [], on: [], inject: [], routes: [], commands: [] }

function makeServiceCtx() {
  return {
    webServer: {
      register(spec) { calls.routes.push(spec); return () => {} },
    },
    commands: {
      register(def) { calls.commands.push(def); return () => {} },
    },
    effect(fn) { if (typeof fn === 'function') fn(); return () => {} },
    logger: { info() {}, warn() {}, error() {} },
    emit() {},
  }
}

const ctx = {
  llm: {
    registerAdapter(providers, adapter) { calls.registerAdapter.push({ providers, adapter }) },
  },
  on(event, handler) { calls.on.push({ event, handler }) },
  inject(names, fn) { calls.inject.push({ names }); fn(makeServiceCtx()) },
  effect(fn) { if (typeof fn === 'function') fn(); return () => {} },
  logger: { info() {}, warn() {}, error() {} },
  emit() {},
  credentials: { resolve: async () => undefined, set: async () => {} },
}

console.log('导出检查', name, JSON.stringify(inject))
assert.equal(name, 'opencode-lite')
assert.ok(inject.includes('llm'))

console.log('调用 apply()')
apply(ctx, {})

console.log('1) 适配器注册')
assert.equal(calls.registerAdapter.length, 1)
assert.deepEqual(calls.registerAdapter[0].providers, ['opencode-lite'])
console.log('   provider:', calls.registerAdapter[0].providers[0])

console.log('2) llm/stream 换路拦截')
assert.ok(calls.on.some(c => c.event === 'llm/stream'))
console.log('   监听事件:', calls.on.map(c => c.event).join(', '))

console.log('3) web 路由注册')
const paths = calls.routes.map(r => r.path).sort()
for (const p of ['/opencode-lite/panel', '/opencode-lite/status', '/opencode-lite/reprobe', '/opencode-lite/clear', '/opencode-lite/rate']) {
  assert.ok(paths.includes(p), '缺路由 ' + p)
}
console.log('   ', paths.join(', '))

console.log('4) /route 命令注册')
assert.ok(calls.commands.some(c => c.name === 'route'), '缺 /route 命令')
const routeCmd = calls.commands.find(c => c.name === 'route')
const routeResult = await routeCmd.handler({ rawInput: '', agent: { session: { id: 'session-test' } } })
assert.equal(routeResult.kind, 'success')
assert.ok(routeResult.text.includes('opencode-lite'))
console.log('   ', routeResult.text.split('\n')[0])

console.log('\n集成接线冒烟通过')

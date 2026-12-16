/**
 * dsh-opencode-lite —— 三合一插件
 * 1) 免费模型：不填 key 直连匿名免费网关（registerFreeAdapter）
 * 2) 换路提速：慢请求换会话 id 重发取快的一次（installReroll + installObserve）
 * 3) 状态面板：哪些免费模型现在能用（createProbe + installPanel）
 *
 * 三个模块各自独立，本文件只做接线。config 走 cordis.patch.yml。
 */

import { registerFreeAdapter } from './src/adapter.js'
import { isFreeOpencodeModel } from './src/product.js'
import { installReroll } from './src/reroll.js'
import { installObserve } from './src/observe.js'
import { createProbe } from './src/probe.js'
import { installPanel } from './src/panel.js'

export const name = 'opencode-lite'

/** llm 是适配器与换路拦截所必需；webServer 由各模块内部 ctx.inject 按需注入。 */
export const inject = ['llm']

export function apply(ctx, config = {}) {
  const rerollConfig = {
    ...(config.reroll ?? {}),
    // 换路只作用于免费表内模型（reroll 持有这个可选回调，避免硬依赖 product.js）
    isFreeModel: isFreeOpencodeModel,
  }

  // 1) 免费适配器：注册 provider 'opencode-lite'
  registerFreeAdapter(ctx)

  // 2) 换路拦截 + 观测：徽标/日志
  installReroll(ctx, rerollConfig)
  installObserve(ctx, config.observe ?? {})

  // 3) 状态面板：探测 + web 页面
  const probe = createProbe(ctx, { ttlMs: config.probe?.ttlMs })
  installPanel(ctx, probe)
}

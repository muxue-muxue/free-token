/**
 * 免费模型状态面板（panel 所有者）。
 *
 * 通过 webServer 注册：
 * - GET  /opencode-lite/panel   —— 自包含 HTML 页面（浏览器端 fetch 渲染）
 * - GET  /opencode-lite/status  —— 状态 JSON
 * - POST /opencode-lite/reprobe —— 触发重测，返回最新状态
 * - POST /opencode-lite/clear   —— 清空缓存（调试用）
 *
 * 面板只做"哪些免费模型现在能用"：大油表（可选比例）+ 五格统计
 * （可用/地区受限/不可用/限流/未知）+ 每模型卡状态徽标 + 重测按钮。
 * 明确不做：剩余额度数字、账号、代理、其它设置页。
 *
 * 文案如实说明：这是探测快照、会过期、重测真实发请求会消耗额度、按出口 IP 限流。
 */

const STATE_LABEL = Object.freeze({
  available: { text: '可用', color: '#22c55e' },
  'region-blocked': { text: '地区受限', color: '#f59e0b' },
  unavailable: { text: '不可用', color: '#ef4444' },
  throttled: { text: '限流', color: '#f97316' },
  unknown: { text: '未知', color: '#9ca3af' },
})

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 8192) req.destroy() })
    req.on('end', () => resolve(raw))
    req.on('error', () => resolve(''))
  })
}

const PAGE_CSS = `
*{box-sizing:border-box}
body{margin:0;background:#0f1115;color:#e6e8eb;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:24px 18px 48px}
.head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:18px;flex-wrap:wrap}
h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:26px 0 10px;color:#c7cbd1}
.sub{margin:0;color:#8b9098;font-size:13px}
.head-actions{display:flex;align-items:center;gap:12px}
.ago{color:#8b9098;font-size:12px}
.btn{border:1px solid #2a2f38;background:#171b22;color:#e6e8eb;border-radius:8px;padding:8px 14px;font-size:13px;cursor:pointer}
.btn:hover{border-color:#3a414d}.btn:disabled{opacity:.5;cursor:default}
.btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}.btn.primary:hover{background:#1d4ed8}
.callout{margin-bottom:16px}.callout:empty{display:none}
.note{background:#171b22;border:1px solid #2a2f38;border-radius:8px;padding:10px 14px;color:#b9bec6;font-size:12px}
.gauge-card{display:flex;align-items:center;gap:24px;background:#151920;border:1px solid #2a2f38;border-radius:12px;padding:22px;flex-wrap:wrap}
.gauge{width:150px;height:150px;border-radius:50%;display:flex;align-items:center;justify-content:center;position:relative;flex:none}
.gauge::before{content:"";position:absolute;inset:16px;border-radius:50%;background:#151920}
.gauge .val{position:relative;font-size:30px;font-weight:700;font-variant-numeric:tabular-nums}
.gauge-meta{color:#8b9098;font-size:13px;min-width:160px}.gauge-meta b{color:#e6e8eb}
.counts{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;margin-top:16px}
.cell{background:#151920;border:1px solid #2a2f38;border-radius:10px;padding:14px 10px;text-align:center}
.cell .n{font-size:24px;font-weight:700;font-variant-numeric:tabular-nums}
.cell .l{font-size:12px;color:#8b9098;margin-top:2px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:1px}
.cards{display:grid;gap:8px}
.card{display:flex;align-items:center;justify-content:space-between;gap:12px;background:#151920;border:1px solid #2a2f38;border-radius:10px;padding:12px 14px}
.card.dim{opacity:.62}.card .nm{font-weight:600;word-break:break-all}
.card .id{color:#6b717b;font-size:11px;word-break:break-all}
.card .right{text-align:right;flex:none}
.badge{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:4px 10px;font-size:12px;font-weight:600}
.card .meta{color:#6b717b;font-size:11px;margin-top:3px}
.foot{margin-top:28px;color:#6b717b;font-size:12px;line-height:1.7}
@media(max-width:560px){.counts{grid-template-columns:repeat(3,minmax(0,1fr))}
.gauge{width:120px;height:120px}.gauge::before{inset:13px}.gauge .val{font-size:24px}}
`

const PAGE_JS = `
var LABEL=__LABELS__;
function $(id){return document.getElementById(id)}
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function fmtAgo(ms){if(ms==null)return '尚未探测';var s=Math.max(0,Math.round(ms/1000));
 if(s<60)return s+' 秒前';var m=Math.floor(s/60);if(m<60)return m+' 分钟前';return Math.floor(m/60)+' 小时前'}
function levelColor(level){return level==='ok'?'#22c55e':level==='busy'?'#f59e0b':'#ef4444'}
function renderGauge(d){var pct=d.pct,color=levelColor(d.level);
 $('gauge').style.background=pct===null?'#2a2f38':('conic-gradient('+color+' 0 '+pct+'%,#2a2f38 '+pct+'% 100%)');
 $('gauge').innerHTML='<span class="val">'+(pct===null?'—':pct+'%')+'</span>';
 $('gaugeMeta').innerHTML='可选 <b>'+d.selectable+'</b> / '+d.total+' 个免费模型'}
function renderCounts(d){var order=['available','region-blocked','unavailable','throttled','unknown'];
 $('counts').innerHTML=order.map(function(k){var m=LABEL[k];
  return '<div class="cell"><div class="n" style="color:'+m.color+'"><span class="dot" style="background:'+m.color+'"></span>'+(d.counts[k]||0)+'</div><div class="l">'+m.text+'</div></div>'}).join('')}
function renderCards(d){var rows=d.models.map(function(m){var meta=LABEL[m.availability]||LABEL.unknown;
 var extra=m.stale?'':(m.availability==='available'&&m.ttftMs?' · 首字 '+Math.round(m.ttftMs)+'ms':'');
 var when=m.stale?'结果已过期，请重新探测':('探测于 '+fmtAgo(Date.now()-m.probedAt)+extra);
 return '<div class="card'+(m.availability==='available'?'':' dim')+'"><div><div class="nm">'+esc(m.name)+'</div><div class="id">'+esc(m.id)+'</div></div>'+
  '<div class="right"><span class="badge" style="color:'+meta.color+';background:'+meta.color+'22">'+meta.text+'</span>'+
  '<div class="meta">'+esc(when)+(m.detail&&!m.stale?' · '+esc(m.detail):'')+'</div></div></div>'}).join('');
 $('cards').innerHTML=rows||'<div class="note">没有可用模型</div>'}
function render(d){renderGauge(d);renderCounts(d);renderCards(d);
 $('probeAgo').textContent='探测于 '+fmtAgo(d.probedAgoMs);
 $('callout').innerHTML='<div class="note">这是探测快照，TTL '+Math.round(d.ttlMs/60000)+' 分钟；过期后按“未知”显示。“可用”表示实测能返回内容（含思考内容），不代表剩余额度；重新探测会真实发请求、消耗额度，并按出口 IP 限流。</div>'}
function load(){return fetch('/opencode-lite/status').then(function(r){return r.json()}).then(render)}
$('reprobe').addEventListener('click',function(){var b=this,old=b.textContent;b.disabled=true;b.textContent='探测中…';
 fetch('/opencode-lite/reprobe',{method:'POST'}).then(function(r){return r.json()}).then(render)
 .catch(function(e){$('callout').innerHTML='<div class="note">探测失败：'+esc(e&&e.message||e)+'</div>'})
 .finally(function(){b.disabled=false;b.textContent=old})});
load().catch(function(e){$('callout').innerHTML='<div class="note">加载失败：'+esc(e&&e.message||e)+'</div>'});
setInterval(function(){if(!$('reprobe').disabled)load()},60000);
`

function pageHtml() {
  const js = PAGE_JS.replace('__LABELS__', JSON.stringify(STATE_LABEL))
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>OpenCode Lite · 免费模型状态</title><style>' + PAGE_CSS + '</style></head><body>'
    + '<main class="wrap"><header class="head"><div><h1>免费模型状态</h1>'
    + '<p class="sub">哪些免费模型此刻能用 —— 基于真实探测，不是剩余额度</p></div>'
    + '<div class="head-actions"><span id="probeAgo" class="ago"></span>'
    + '<button id="reprobe" class="btn primary">重新探测</button></div></header>'
    + '<section id="callout" class="callout"></section>'
    + '<section class="gauge-card"><div id="gauge" class="gauge"></div>'
    + '<div id="gaugeMeta" class="gauge-meta"></div></section>'
    + '<section id="counts" class="counts"></section>'
    + '<section class="models"><h2>模型明细</h2><div id="cards" class="cards"></div></section>'
    + '<footer class="foot">状态是探测快照，会过期；重新探测会真实发请求、消耗额度，并按出口 IP 限流。'
    + '探测失败不代表模型永久不可用，可稍后重试。</footer></main>'
    + '<script>' + js + '</script></body></html>'
}

/**
 * 安装面板。
 * @param {object} ctx - cordis Context
 * @param {{probeAll, getStatus, clear, reload}} probe - createProbe() 的返回值
 */
export function installPanel(ctx, probe) {
  ctx.inject(['webServer'], (scoped) => {
    const server = scoped.webServer

    function statusRoute(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return
      }
      try { json(res, 200, probe.getStatus()) }
      catch (error) { json(res, 500, { error: error instanceof Error ? error.message : String(error) }) }
    }

    async function reprobeRoute(req, res) {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
      await readBody(req)
      try { json(res, 200, await probe.probeAll()) }
      catch (error) { json(res, 500, { error: error instanceof Error ? error.message : String(error) }) }
    }

    async function clearRoute(req, res) {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
      await readBody(req)
      try { json(res, 200, await probe.clear()) }
      catch (error) { json(res, 500, { error: error instanceof Error ? error.message : String(error) }) }
    }

    function pageRoute(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : pageHtml())
    }

    scoped.effect(() => server.register({ kind: 'exact', path: '/opencode-lite/panel', auth: 'required', handler: pageRoute }), 'opencode-lite: panel page')
    scoped.effect(() => server.register({ kind: 'exact', path: '/opencode-lite/status', auth: 'required', handler: statusRoute }), 'opencode-lite: panel status')
    scoped.effect(() => server.register({ kind: 'exact', path: '/opencode-lite/reprobe', auth: 'required', handler: reprobeRoute }), 'opencode-lite: panel reprobe')
    scoped.effect(() => server.register({ kind: 'exact', path: '/opencode-lite/clear', auth: 'required', handler: clearRoute }), 'opencode-lite: panel clear')
  })
}

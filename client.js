// 会话标题栏速率徽标：读 /opencode-lite/rate，显示当前会话速率（字/秒），
// 换路时会短暂显示"换路中"，悬浮看最近几次请求。参照 dsh-plugin-opencode-route/client.js。
window.__ModuleLoader__.load({
  id: 'dsh-opencode-lite',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;

    const STYLE_ID = 'ol-chip-style';
    const CACHE = new Map();
    const CACHE_LIMIT = 40;
    function remember(id, data) {
      if (!id) return;
      CACHE.delete(id); CACHE.set(id, data);
      while (CACHE.size > CACHE_LIMIT) CACHE.delete(CACHE.keys().next().value);
    }
    const CSS = `
.olCapsule{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:24px;
  padding:0 8px;border-radius:8px;border:1px solid var(--ol-border,rgba(0,0,0,.16));
  background:none;font-size:11px;line-height:1;color:var(--ol-fg2,#61666b);white-space:nowrap;user-select:none}
.olDot{width:5px;height:5px;border-radius:50%;flex:none;background:var(--ol-fg2,#61666b)}
.olDot.fast{background:#22c55e}.olDot.slow{background:#f59e0b}.olDot.busy{background:#3b82f6;animation:olPulse 1s infinite}
.olDot.err{background:#ef4444}
.olNum{font-variant-numeric:tabular-nums;color:var(--ol-fg,#0f1115)}
.olTip{position:fixed;z-index:10000;display:flex;flex-direction:column;gap:3px;font-size:11px;line-height:16px;
  color:var(--ol-fg2,#61666b);padding:8px 10px;border-radius:8px;max-width:400px;min-width:200px;
  background:var(--ol-surface,#fff);border:1px solid var(--ol-border,rgba(0,0,0,.16));
  box-shadow:0 8px 28px rgba(0,0,0,.16);pointer-events:none}
.olTip b{color:var(--ol-fg,#0f1115);font-variant-numeric:tabular-nums}
@keyframes olPulse{0%,100%{opacity:.35}50%{opacity:1}}
@media (prefers-reduced-motion:reduce){.olDot.busy{animation:none}}
.olPanel{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary,var(--ol-fg,#0f1115))}
.olHead{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.olH2{margin:0;font-size:18px;font-weight:600}
.olSub{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,var(--ol-fg2,#61666b))}
.olBtn{border:1px solid var(--dsw-alias-border-l3,var(--ol-border,rgba(0,0,0,.16)));background:var(--dsw-alias-bg-module-platform,transparent);color:inherit;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer}
.olBtn:disabled{opacity:.5;cursor:default}
.olGaugeRow{display:flex;align-items:center;gap:18px;flex-wrap:wrap;padding:14px;border:1px solid var(--dsw-alias-border-l3,var(--ol-border,rgba(0,0,0,.16)));border-radius:12px}
.olGauge{width:110px;height:110px;border-radius:50%;display:flex;align-items:center;justify-content:center;position:relative;flex:none}
.olGauge:before{content:"";position:absolute;inset:12px;border-radius:50%;background:var(--dsw-alias-bg-module-platform,var(--ol-surface,#fff))}
.olGaugeVal{position:relative;font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
.olCounts{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px}
.olCell{border:1px solid var(--dsw-alias-border-l3,var(--ol-border,rgba(0,0,0,.16)));border-radius:10px;padding:10px 6px;text-align:center}
.olCellNum{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
.olCellLabel{font-size:11px;color:var(--dsw-alias-label-secondary,var(--ol-fg2,#61666b));margin-top:2px}
.olCards{display:flex;flex-direction:column;gap:6px}
.olCard{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3,var(--ol-border,rgba(0,0,0,.16)));border-radius:8px}
.olDim{opacity:.62}
.olCardName{font-weight:600;word-break:break-all}
.olCardId{font-size:11px;color:var(--dsw-alias-label-tertiary,var(--ol-fg2,#61666b));word-break:break-all}
.olCardMeta{font-size:11px;color:var(--dsw-alias-label-tertiary,var(--ol-fg2,#61666b));margin-top:2px}
.olBadge{display:inline-flex;align-items:center;border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600}
.olNote{font-size:12px;color:var(--dsw-alias-label-tertiary,var(--ol-fg2,#61666b));border:1px solid var(--dsw-alias-border-l3,var(--ol-border,rgba(0,0,0,.16)));border-radius:8px;padding:8px 10px}
`;

    function fmt(n) {
      if (!Number.isFinite(n)) return '—';
      if (n >= 10000) return (n / 1000).toFixed(1) + 'K';
      return String(Math.round(n));
    }

    function Chip(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : null;
      const [data, setData] = useState(() => (sessionId ? CACHE.get(sessionId) ?? null : null));
      const idRef = useRef(sessionId);
      const [hover, setHover] = useState(null);
      const [failed, setFailed] = useState(null);
      const current = idRef.current === sessionId ? data : (sessionId ? CACHE.get(sessionId) ?? null : null);

      useEffect(() => {
        if (!sessionId) return undefined;
        setFailed(null);
        if (!document.getElementById(STYLE_ID)) {
          const style = document.createElement('style');
          style.id = STYLE_ID; style.textContent = CSS; document.head.appendChild(style);
        }
        let alive = true, timer, running = false, misses = 0;
        const tick = async () => {
          if (!alive || running) return;
          if (document.hidden) { timer = setTimeout(tick, 15000); return; }
          running = true;
          try {
            const res = await fetch(`/opencode-lite/rate?session=${encodeURIComponent(sessionId)}`, { cache: 'no-store' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const next = await res.json();
            if (alive) { idRef.current = sessionId; remember(sessionId, next); setData(next); misses = 0; setFailed(null); }
          } catch (e) {
            misses += 1;
            if (alive && misses >= 3) setFailed(String(e?.message ?? e));
          } finally { running = false; if (alive) timer = setTimeout(tick, 3000); }
        };
        void tick();
        return () => { alive = false; clearTimeout(timer); };
      }, [sessionId]);

      useEffect(() => {
        if (hover === null) return undefined;
        const move = (e) => setHover((v) => (v === null ? v : { ...v, x: e.clientX, y: e.clientY }));
        window.addEventListener('mousemove', move);
        return () => window.removeEventListener('mousemove', move);
      }, [hover !== null]);

      if (!sessionId) return null;
      const tipBox = (children) => hover !== null && h('div', {
        className: 'olTip',
        style: { left: Math.min(hover.x + 12, window.innerWidth - 410), top: Math.min(hover.y + 12, window.innerHeight - 120) },
      }, children);

      // 数据还没到（或接口未就绪）也渲染占位：徽标不再“永远消失”，
      // 用户至少能看到它、并知道是加载中还是接口失败。
      if (!current) {
        const bad = failed !== null;
        return h('span', {
          className: 'olCapsule',
          style: { opacity: bad ? 0.85 : 0.5 },
          onMouseEnter: (e) => setHover({ x: e.clientX, y: e.clientY }),
          onMouseLeave: () => setHover(null),
        },
          h('span', { className: 'olDot' + (bad ? ' err' : '') }),
          h('span', { className: 'olNum' }, bad ? '—' : '…'),
          tipBox([
            h('span', { key: 't' }, 'opencode-lite 速率'),
            h('span', { key: 'm' }, bad ? '本地数据接口未就绪：' + failed : '正在连接本地数据接口…'),
          ]),
        );
      }

      const active = current.rerollState?.active === true;
      const tps = current.rate?.tps;
      const dot = active ? 'busy' : (tps == null ? '' : tps >= 150 ? 'fast' : 'slow');
      const label = active ? `换路中 ${current.rerollState.attempt ?? ''}` : (tps == null ? '—' : fmt(tps));
      const turns = Array.isArray(current.turns) ? current.turns.slice(-3) : [];
      const tip = tipBox([
        h('span', { key: 'h' }, `免费模型 · ${current.enabled ? (current.dryRun ? '试运行' : '换路开启') : '关闭'}`),
        turns.length === 0 ? h('span', { key: 'e' }, '还没有请求记录')
          : turns.map((t, i) => h('span', { key: i },
            `${t.first ? '首' : '继'} · ${t.tps == null ? '—' : fmt(t.tps) + ' 字/秒'} · 首字 ${t.ttfbMs == null ? '—' : Math.round(t.ttfbMs) + 'ms'}`)),
      ]);

      return h('span', {
        className: 'olCapsule',
        onMouseEnter: (e) => setHover({ x: e.clientX, y: e.clientY }),
        onMouseLeave: () => setHover(null),
      },
        h('span', { className: 'olDot ' + dot }),
        h('span', { className: 'olNum' }, label),
        tip,
      );
    }

    const STATE_META = {
      available: ['可用', '#22c55e'],
      'region-blocked': ['地区受限', '#f59e0b'],
      unavailable: ['不可用', '#ef4444'],
      throttled: ['限流', '#f97316'],
      unknown: ['未知', '#9ca3af'],
    };
    const STATE_ORDER = ['available', 'region-blocked', 'unavailable', 'throttled', 'unknown'];

    function ago(ms) {
      if (ms == null) return '尚未探测';
      const s = Math.max(0, Math.round(ms / 1000));
      if (s < 60) return s + ' 秒前';
      const m = Math.floor(s / 60);
      if (m < 60) return m + ' 分钟前';
      return Math.floor(m / 60) + ' 小时前';
    }

    function SettingsPanel() {
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState(false);
      const [err, setErr] = useState('');

      useEffect(() => {
        if (!document.getElementById(STYLE_ID)) {
          const style = document.createElement('style');
          style.id = STYLE_ID; style.textContent = CSS; document.head.appendChild(style);
        }
        let alive = true;
        const load = async () => {
          try {
            const res = await fetch('/opencode-lite/status', { cache: 'no-store' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const next = await res.json();
            if (alive) { setData(next); setErr(''); }
          } catch (e) { if (alive) setErr('加载失败：' + String(e?.message ?? e)); }
        };
        load();
        const timer = setInterval(() => { if (!document.hidden) load(); }, 60000);
        return () => { alive = false; clearInterval(timer); };
      }, []);

      const reprobe = async () => {
        setBusy(true); setErr('');
        try {
          const res = await fetch('/opencode-lite/reprobe', { method: 'POST' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          setData(await res.json());
        } catch (e) { setErr('探测失败：' + String(e?.message ?? e)); }
        finally { setBusy(false); }
      };

      if (!data) return h('div', { className: 'olPanel' }, h('p', { className: 'olSub' }, err || '加载中…'));

      const levelColor = data.level === 'ok' ? '#22c55e' : data.level === 'busy' ? '#f59e0b' : '#ef4444';
      const gaugeStyle = {
        background: data.pct == null
          ? 'var(--dsw-alias-border-l3,#2a2f38)'
          : 'conic-gradient(' + levelColor + ' 0 ' + data.pct + '%, var(--dsw-alias-border-l3,#2a2f38) ' + data.pct + '% 100%)',
      };
      return h('div', { className: 'olPanel' },
        h('div', { className: 'olHead' },
          h('div', null,
            h('h2', { className: 'olH2' }, '免费模型状态'),
            h('p', { className: 'olSub' }, '哪些免费模型此刻能用 —— 基于真实探测，不是剩余额度')),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { className: 'olSub' }, data.probedAgoMs == null ? '尚未探测' : '探测于 ' + ago(data.probedAgoMs)),
            h('button', { className: 'olBtn', disabled: busy, onClick: reprobe }, busy ? '探测中…' : '重新探测'))),
        err ? h('div', { className: 'olNote' }, err) : null,
        h('div', { className: 'olGaugeRow' },
          h('div', { className: 'olGauge', style: gaugeStyle },
            h('span', { className: 'olGaugeVal' }, data.pct == null ? '—' : data.pct + '%')),
          h('div', null,
            h('div', null, h('b', null, String(data.selectable)), ' / ', String(data.total), ' 个免费模型可用'),
            h('div', { className: 'olSub' }, '状态缓存 TTL ' + Math.round((data.ttlMs ?? 0) / 60000) + ' 分钟，过期后按“未知”显示'))),
        h('div', { className: 'olCounts' },
          STATE_ORDER.map((k) => {
            const meta = STATE_META[k] || STATE_META.unknown;
            return h('div', { className: 'olCell', key: k },
              h('div', { className: 'olCellNum', style: { color: meta[1] } }, String(data.counts?.[k] ?? 0)),
              h('div', { className: 'olCellLabel' }, meta[0]));
          })),
        h('div', { className: 'olCards' },
          (data.models || []).map((m) => {
            const meta = STATE_META[m.availability] || STATE_META.unknown;
            const when = m.stale
              ? '结果已过期，请重新探测'
              : '探测于 ' + ago(Date.now() - (m.probedAt || 0)) + (m.availability === 'available' && m.ttftMs ? ' · 首字 ' + Math.round(m.ttftMs) + 'ms' : '');
            return h('div', { className: 'olCard' + (m.availability === 'available' ? '' : ' olDim'), key: m.id },
              h('div', null,
                h('div', { className: 'olCardName' }, m.name),
                h('div', { className: 'olCardId' }, m.id)),
              h('div', { style: { textAlign: 'right', flex: 'none' } },
                h('span', { className: 'olBadge', style: { color: meta[1], background: meta[1] + '22' } }, meta[0]),
                h('div', { className: 'olCardMeta' }, when + (m.detail && !m.stale ? ' · ' + m.detail : ''))));
          })),
        h('div', { className: 'olNote' }, '这是探测快照，会过期；“可用”表示实测能返回内容（含思考内容），不代表剩余额度；重新探测会真实发请求、消耗额度，并按出口 IP 限流。探测失败不代表模型永久不可用，可稍后重试。'),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'opencode-lite', order: 40, label: () => '免费模型',
        }, SettingsPanel));
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'opencode-lite', order: -100,
        }, Chip));
      },
    };
  },
});

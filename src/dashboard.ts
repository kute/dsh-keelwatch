/**
 * Opt-in dashboard: one page, served by the host webserver, no client plugin.
 *
 * Deliberately not a client-half slot: a dashboard that needs its own React
 * bundle inside the Plugins page couples this package to the Web client's module
 * table. A plain HTML page served from the same origin works in any browser,
 * works when the client bundle fails to load, and can be switched off with one
 * config key — which is the whole point of `dashboard.enabled`.
 *
 * Data comes from the same services the report tool uses, so the page and the
 * chat report can never disagree.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CostAttributionConfig, DriftRadarConfig, FailureBrakeConfig } from './config.js'
import type { CostLedger } from './cost-attribution.js'
import type { FailureBrake } from './failure-brake.js'
import type { HistoryEntry, HistoryLog } from './history.js'
import { expectedGuiToken, isAllowedRequest, type KeelwatchHost } from './host.js'
import { readHealth, type HealthSnapshot } from './plugin-health.js'
import { scanDrift } from './drift-radar.js'
import { continuity, incidents, simulate, type Recorder } from './continuity.js'
import { sessionKey } from './profile.js'
import type { TokenAttribution } from './token-attribution.js'

export interface DashboardDeps {
  readonly recorder?: Recorder
  readonly scan?: () => ReturnType<typeof scanDrift>
  readonly host: KeelwatchHost
  /** Injected webserver; falls back to `ctx.reflect` when omitted. */
  readonly webServer?: unknown
  readonly history?: HistoryLog
  readonly brake?: FailureBrake
  readonly ledger?: CostLedger
  readonly tokens?: TokenAttribution
  readonly driftConfig: DriftRadarConfig
  readonly brakeConfig: FailureBrakeConfig
  readonly costConfig: CostAttributionConfig
  readonly refreshSeconds: number
  readonly documentPath?: string
}

interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

export interface StatusPayload {
  readonly runtime?: ReturnType<typeof runtimeView>
  readonly generatedAt: number
  readonly bundles: { available: boolean; scanned: number; problems: readonly { bundle: string; detail: string }[] }
  readonly drift: {
    scanned: number
    alertLevel: string
    findings: readonly { packageName: string; kind: string; level: string; message: string; suggestion?: string }[]
    skipped: number
  }
  readonly brake: { enabled: boolean; action: string; braking: readonly string[]; configuredErrors: number; cooldownMinutes: number }
  readonly timing: readonly { tool: string; calls: number; errors: number; totalMs: number; p95Ms: number }[]
  readonly tokens: readonly {
    session: string
    surfaceTokens: number
    totalTokens: number
    byKind: Readonly<Record<string, number>>
    unknownTokens: number
  }[]
  readonly expensive: readonly { kind: string; tokens: number; seq: number; preview: string }[]
  readonly history: readonly HistoryEntry[]
  /** Entries per day for the last week, oldest first. */
  readonly trend: readonly { date: string; ok: number; info: number; warn: number; error: number }[]
  readonly refreshSeconds: number
  readonly documentPath: string | null
}

function resolve<T>(host: KeelwatchHost, service: string): T | null {
  try {
    const found = host.reflect?.get(service)
    if (typeof found === 'object' && found !== null) return found as T
  } catch {
    // Absent services are a normal profile difference.
  }
  return null
}

/**
 * Collect everything the page shows.
 *
 * Each block degrades on its own: a registry outage must not blank the bundle
 * list that explains why a capability is missing.
 */
function runtimeView(deps: DashboardDeps) {
  const s = deps.recorder?.snapshot()
  if (!s) return undefined
  return { ...s, checks: continuity(s), incidents: incidents(s.events).slice(0, 25),
    simulation: simulate(s.events, deps.brakeConfig), cooldowns: deps.brake?.cooldowns() ?? [] }
}

export async function collectStatus(deps: DashboardDeps): Promise<StatusPayload> {
  let bundles: HealthSnapshot = { available: false, scanned: 0, problems: [] }
  try {
    bundles = await readHealth(deps.host)
  } catch {
    // Keep the empty snapshot.
  }

  let drift: StatusPayload['drift'] = { scanned: 0, alertLevel: deps.driftConfig.alertLevel, findings: [], skipped: 0 }
  try {
    const report = !deps.driftConfig.enabled ? { bundlesScanned: 0, findings: [], skipped: [] }
      : await (deps.scan?.() ?? scanDrift(deps.driftConfig))
    drift = {
      scanned: report.bundlesScanned,
      alertLevel: deps.driftConfig.alertLevel,
      findings: report.findings.map((finding) => ({
        packageName: finding.packageName,
        kind: finding.kind,
        level: finding.level,
        message: finding.message,
        ...(finding.suggestion === undefined ? {} : { suggestion: finding.suggestion }),
      })),
      skipped: report.skipped.length,
    }
  } catch {
    // Registry unreachable: the section shows zero scanned, which reads as unknown.
  }

  const timing =
    deps.ledger === undefined
      ? []
      : deps.ledger.top(deps.costConfig.topN).map((row) => ({
          tool: row.bundle ? `${row.tool} · ${row.bundle}` : row.tool,
          calls: row.calls,
          errors: row.errors,
          totalMs: row.totalMs,
          p95Ms: row.p95Ms,
        }))

  let tokens: StatusPayload['tokens'] = []
  let expensive: StatusPayload['expensive'] = []
  if (deps.tokens !== undefined) {
    const meter = resolve<{ measure(session: unknown): unknown }>(deps.host, 'tokenMeter')
    if (meter !== null && typeof meter.measure === 'function') {
      const usages = deps.tokens.measure(meter as never, 5)
      tokens = usages.map((usage) => ({
        session: sessionKey(usage.session),
        surfaceTokens: usage.surfaceTokens,
        totalTokens: usage.totalTokens,
        byKind: usage.byKind,
        unknownTokens: usage.unknownTokens,
      }))
      expensive = deps.tokens
        .topMessages(meter as never, 5)
        .map((message) => ({ kind: message.kind, tokens: message.tokens, seq: message.seq, preview: message.preview }))
    }
  }

  let history: HistoryEntry[] = []
  let trend: StatusPayload['trend'] = []
  if (deps.history !== undefined) {
    try {
      history = await deps.history.read(12)
      // The trend needs a whole week, not the dozen rows the page lists.
      trend = buildTrend(await deps.history.read(500))
    } catch {
      history = []
      trend = []
    }
  }

  return {
    generatedAt: Date.now(),
    runtime: runtimeView(deps),
    bundles: {
      available: bundles.available,
      scanned: bundles.scanned,
      problems: bundles.problems.map((problem) => ({ bundle: problem.bundle, detail: problem.detail })),
    },
    drift,
    brake: {
      enabled: deps.brakeConfig.enabled,
      action: deps.brakeConfig.action,
      braking: deps.brake === undefined ? [] : deps.brake.openTools(),
      configuredErrors: deps.brakeConfig.maxConsecutiveErrors,
      cooldownMinutes: deps.brakeConfig.cooldownMinutes,
    },
    timing,
    tokens,
    expensive,
    history,
    trend,
    refreshSeconds: deps.refreshSeconds,
    documentPath: deps.documentPath ?? null,
  }
}

/**
 * Sample payload for documentation screenshots (`?demo=1`).
 *
 * Deliberately synthetic: a real dashboard shows real conversation text, and a
 * README image must not leak whoever took it. The page labels itself as sample
 * data so the distinction is visible.
 */
const DEMO_STATUS: StatusPayload & { demo: true } = {
  generatedAt: Date.now(),
  bundles: { available: true, scanned: 29, problems: [
    { bundle: '@acme/dsh-sidebar', detail: 'incompatible-version: engines.dsh rejects 0.4.0-rc.1' },
  ] },
  drift: { scanned: 19, alertLevel: 'all', skipped: 1, findings: [
    { packageName: 'dsh-example-toolkit', kind: 'dependency-drift', level: 'major', message: 'dsh-example-toolkit pins @deepseek-ai/cordis "^3.0.0" but upstream latest is 4.1.0 (major)' },
    { packageName: '@acme/dsh-sidebar', kind: 'dependency-drift', level: 'minor', message: '@acme/dsh-sidebar pins @deepseek-ai/schemastery "3.18.4" but upstream latest is 3.19.0 (minor)' },
  ] },
  brake: { enabled: true, action: 'brake', braking: ['demo:web_search'], configuredErrors: 3, cooldownMinutes: 5 },
  timing: [
    { tool: 'keelwatch_report', calls: 3, errors: 0, totalMs: 1140, p95Ms: 620 },
    { tool: 'bash', calls: 42, errors: 4, totalMs: 9860, p95Ms: 480 },
    { tool: 'web_search', calls: 9, errors: 6, totalMs: 7420, p95Ms: 1900 },
    { tool: 'read', calls: 71, errors: 1, totalMs: 2130, p95Ms: 46 },
  ],
  tokens: [
    { session: 'demo', surfaceTokens: 41280, totalTokens: 91040,
      byKind: { 'system-prompt': 18400, tool: 9100, model: 5600, 'plugin:memory': 4100, user: 1200 },
      unknownTokens: 2880 },
  ],
  expensive: [
    { kind: 'system-prompt', tokens: 18400, seq: 3, preview: 'You are a coding agent working in a repository. Follow the project conventions…' },
    { kind: 'tool', tokens: 9100, seq: 128, preview: 'keelwatch: drift scan over 19 bundle(s): 2 finding(s)' },
    { kind: 'plugin:memory', tokens: 4100, seq: 96, preview: 'Relevant memory from previous sessions: …' },
  ],
  history: [
    { at: Date.now() - 60000, kind: 'bundle', level: 'error', zh: '插件包检查：29 个包里有 1 个加载失败（@acme/dsh-sidebar）。', en: 'Bundle check: 1 of 29 bundles failed to load (@acme/dsh-sidebar).' },
    { at: Date.now() - 90000, kind: 'drift', level: 'warn', zh: '依赖漂移扫描：19 个包中发现 2 处，其中 1 处为大版本。', en: 'Drift scan: 2 finding(s) across 19 packages, 1 major.' },
    { at: Date.now() - 3600000, kind: 'drift', level: 'ok', zh: '依赖漂移扫描：19 个包，没有超出「major」级别的漂移。', en: 'Drift scan: 19 packages scanned, nothing drifted past the "major" level.' },
  ],
  refreshSeconds: 30,
  documentPath: '~/.dsh/profiles/web/cordis.patch.yml',
  trend: [
    { date: '…-06', ok: 2, info: 1, warn: 0, error: 0 },
    { date: '…-07', ok: 2, info: 2, warn: 1, error: 0 },
    { date: '…-08', ok: 2, info: 1, warn: 0, error: 1 },
    { date: '…-09', ok: 3, info: 1, warn: 0, error: 0 },
    { date: '…-10', ok: 2, info: 2, warn: 1, error: 0 },
    { date: '…-11', ok: 2, info: 2, warn: 1, error: 1 },
    { date: '…-12', ok: 2, info: 2, warn: 1, error: 1 },
  ],
  demo: true,
}

/** Serialised once, injected into the page so `?demo=1` renders sample data. */
const DEMO_JSON = JSON.stringify(DEMO_STATUS).replace(/</g, '\\u003c')

/**
 * Count entries per calendar day for the last seven days.
 *
 * Days with no detection are kept as zeros: a gap in a health chart is
 * information ("nothing ran") and dropping the row would hide it.
 */
export function buildTrend(entries: readonly HistoryEntry[], days = 7, now = Date.now()): StatusPayload['trend'] {
  const buckets = new Map<string, { ok: number; info: number; warn: number; error: number }>()
  const order: string[] = []
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(now - offset * 86_400_000).toISOString().slice(0, 10)
    buckets.set(date, { ok: 0, info: 0, warn: 0, error: 0 })
    order.push(date)
  }
  for (const entry of entries) {
    const date = new Date(entry.at).toISOString().slice(0, 10)
    const bucket = buckets.get(date)
    if (bucket === undefined) continue
    bucket[entry.level] += 1
  }
  return order.map((date) => ({ date, ...(buckets.get(date) ?? { ok: 0, info: 0, warn: 0, error: 0 }) }))
}

const PAGE = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>keelwatch · 插件运维面板</title>
<style>
  :root { color-scheme: light dark; --fg: #1b1b1b; --bg: #fbfaf8; --card: #ffffff; --line: #e3e0da; --muted: #6b6b6b; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e8e6e1; --bg: #16150f; --card: #1f1e17; --line: #34322a; --muted: #9a978d; } }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 28px 24px 48px; background: var(--bg); color: var(--fg);
         font: 13px/1.55 -apple-system, "Helvetica Neue", "PingFang SC", sans-serif; }
  header { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
  h1 { font-size: 17px; font-weight: 600; margin: 0; }
  .meta { color: var(--muted); font-size: 12px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
  section { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
  h2 { font-size: 13px; font-weight: 600; margin: 0 0 10px; display: flex; justify-content: space-between; gap: 8px; }
  h2 span { font-weight: 400; color: var(--muted); font-size: 11px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 4px 6px 4px 0; vertical-align: top; }
  th { color: var(--muted); font-weight: 500; border-bottom: 1px solid var(--line); }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .ok { color: #2f7d4f; } .warn { color: #b07a12; } .error { color: #c0483a; } .info { color: var(--muted); }
  .empty { color: var(--muted); font-size: 12px; }
  .bar { height: 4px; background: var(--line); border-radius: 3px; overflow: hidden; margin-top: 3px; }
  .bar > i { display: block; height: 100%; background: currentColor; opacity: .55; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  footer { margin-top: 20px; color: var(--muted); font-size: 11px; }
  #workspace { margin-bottom: 18px; padding: 18px; overflow: auto; }
  #workspace nav, .controls { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin: 12px 0; }
  #workspace button, #workspace input, header button { background:var(--bg); color:var(--fg); padding:7px 12px;
    border:1px solid var(--line); font:inherit; border-radius:6px; cursor:pointer; }
  #workspace input { cursor:text; min-width:185px; }
  #workspace button[aria-pressed=true] { background:#15685d; color:white; border-color:#15685d; }
  #workspace summary { cursor:pointer; padding:6px 0; }
  #workspace h2 {font-size:15px;}
  td, summary { overflow-wrap:anywhere; }
  section { min-width:0; overflow:auto; }
  #locale { margin-left:auto; }
  #workspace input:disabled, button:disabled { cursor:default; opacity:.6; }
  #content { max-height:460px; overflow:auto; }
  #content th { position:sticky; top:0; background:var(--card); }
  .line { background:#258c82; height:6px; display:block; border-radius:4px; min-width:2px; }
  .controls span { flex:1; }
  .controls input { width:180px; }
  @media(max-width:500px){body {padding:14px;} .grid{grid-template-columns:minmax(0,1fr)} section { overflow:auto; }}
</style>
</head>
<body>
<header>
  <h1 id="title">Keelwatch · 插件运维面板</h1>
  <div class="meta" id="meta">loading…</div>
  <button id="locale" disabled>English</button>
</header>
<section id="workspace">
  <h2 id="heading"></h2>
  <nav id="tabs"></nav>
  <div class="controls"><input id="filter" type="search" disabled><span id="hint" class="meta"></span><button id="export" disabled></button></div>
  <div id="content"></div>
</section>
<div class="grid">
  <section><h2>插件包 Bundles <span id="b-sub"></span></h2><div id="b-body"></div></section>
  <section><h2>依赖漂移 Drift <span id="d-sub"></span></h2><div id="d-body"></div></section>
  <section><h2>失败刹车 Brake <span id="k-sub"></span></h2><div id="k-body"></div></section>
  <section><h2>工具耗时 Tool time <span id="t-sub"></span></h2><div id="t-body"></div></section>
  <section><h2>Token 来源 Token cost <span id="m-sub"></span></h2><div id="m-body"></div></section>
  <section><h2>最贵消息 Expensive <span id="e-sub"></span></h2><div id="e-body"></div></section>
  <section><h2>近 7 天 Trend <span id="r-sub"></span></h2><div id="r-body"></div></section>
  <section style="grid-column: 1 / -1;"><h2>最近检测 History <span id="h-sub"></span></h2><div id="h-body"></div></section>
</div>
<footer id="foot"></footer>
<script>
const params = new URLSearchParams(location.search);
const token = params.get('token') || '';
const q = token ? ('?token=' + encodeURIComponent(token)) : '';
const demo = params.get('demo') === '1';

const SAMPLE = __KEELWATCH_SAMPLE__;
const byId = id => document.getElementById(id);
let language = params.get('lang') === 'en', tab = 0, latest;
const tr = (zh,en) => language ? en : zh;
const now = Date.now();
const demoEvents = [
  {at:now-4120,event:'plugin-manager/operation',target:'example-memory',mode:'applied'},
  {at:now-4000,event:'tools/change'},
  {at:now-3910,event:'result',tool:'recall',session:'demo',code:'UNKNOWN_TOOL',ms:5},
  {at:now-2600,event:'result',tool:'read',session:'demo',ms:248}
];
SAMPLE.runtime = {
  profile:'sample',dsh:'0.4.0-rc.1',events:demoEvents,tools:{read:'example'},owners:{recall:'example-memory'},
  rows:[{id:'memory',module:'example-memory',phase:'pending'}],
  bundles:[{name:'example-memory',version:'1.2.0',selected:true,rows:['memory']}],
  presets:[{id:'standard',modules:['example-memory']}],
  sessions:[{id:'demo',preset:'standard',model:'example',requests:3,measured:3,input:4200,output:178,cacheRead:3000,carriedBytes:2800,declared:{read:'sample'},used:{recall:2}}],
  checks:[{id:'demo',scope:'header',changes:[{name:'recall',state:'missing',calls:2}]}],
  incidents:[{key:'demo:recall:UNKNOWN_TOOL',count:1,last:now-3910,context:demoEvents}],
  simulation:{denied:3,successes:1},cooldowns:[{key:'demo:web_search',until:now+60000,mode:'brake'}]
};

function workspace() {
  const s = latest.runtime, area=byId('content');
  area.replaceChildren();
  byId('tabs').replaceChildren();
  byId('locale').disabled=false;
  byId('locale').textContent = tr('English','中文');
  byId('heading').textContent = s ? s.profile+'  /  DSH '+(s.dsh || '?') : tr('尚无观测','No observations');
  byId('export').textContent = tr('导出事件摘要','Export event summary');
  byId('export').disabled = !s;
  byId('filter').disabled = !s || tab===7;
  byId('filter').placeholder = tr('筛选工具、会话、插件','Filter tools, sessions, plugins');
  byId('filter').setAttribute('aria-label',byId('filter').placeholder);
  byId('hint').textContent = '';
  if (!s) return;
  const tabs = [['能力关系','Capabilities'],['会话连续性','Sessions'],['调用链','Traces'],['用量','Usage'],
    ['故障','Incidents'],['变更','Changes'],['保护','Protection'],['升级与恢复','Upgrade & recovery']];
  byId('tabs').replaceChildren(...tabs.map(([zh,en],i)=>{
    const btn=el('button',tr(zh,en));
    btn.setAttribute('aria-pressed',String(tab===i));
    btn.onclick=()=>{tab=i;byId('filter').value='';workspace()};
    return btn;
  }));
  const q=byId('filter').value.trim().toLowerCase();
  const matches=value=>!q || JSON.stringify(value).toLowerCase().includes(q);
  const time=t=>new Date(t).toLocaleTimeString();
  const text=(zh,en)=>byId('hint').textContent=tr(zh,en);
  const add=(headers,rows)=>area.append(rows.length ? table(headers,rows) : empty(tr('无匹配证据','No matching evidence')));
  const details=(label,body,open=false)=>{
    const d=el('details');d.open=open;d.append(el('summary',label),body);area.append(d);
  };
  const events=rows=>table([tr('时间','Time'),tr('事件','Event'),tr('对象','Target'),tr('会话 / 根调用','Session / root'),tr('状态','Status'),'ms'],
    rows.map(e=>[time(e.at),e.event,e.tool||e.target||'—',[e.session,e.root].filter(Boolean).join(' / '),e.code||e.mode||'—',e.ms??'—']));
  if(tab===0){
    text('展开插件查看行状态；工具归属仅采用显式映射','Expand a bundle for its rows. Ownership uses configured mappings.');
    for(const p of s.presets||[]) if(matches(p)) details('Preset · '+p.id+(p.broken?' · broken':''),el('code',p.modules.join(' → ')));
    for(const b of s.bundles||[]){
      const owners=Object.keys(s.owners).filter(t=>s.owners[t]===b.name);
      const rows=b.rows.map(id=>s.rows?.find(r=>r.id===id)||{id});
      if(!matches([b,rows,owners])) continue;
      const box=el('div');
      box.append(table(['ID',tr('模块','Module'),tr('阶段','Phase')],rows.map(r=>[r.id,r.module||'?',r.phase||'?'])));
      if(owners.length) box.append(el('code','↳ '+owners.join(', ')));
      details([b.name,b.version,b.error?tr('错误','error'):b.selected?tr('已选','selected'):tr('关闭','off'),b.rows.length+tr(' 行',' rows')].join(' · '),box,!!q||b.error);
    }
    if(!s.bundles) area.append(empty(tr('清单未知','Inventory unknown')));
    details(tr('默认工具集','Default registry'),el('code',Object.keys(s.tools||{}).filter(matches).join(', ')||'?'));
  } else if(tab===1){
    text('与历史成功调用比较，未知表示缺少当前证据','Compared with past successes. Unknown means no current evidence.');
    for(const c of s.checks){
      const session=s.sessions.find(r=>r.id===c.id);
      if(!matches([session,c])) continue;
      const box=el('div');
      box.append(table([tr('工具','Tool'),tr('差异','Change'),tr('历史调用','Calls')],c.changes.map(r=>[r.name,r.state,r.calls])));
      for(const key of ['visible','declared','used']) box.append(el('p',key+' → '+(session[key]?Object.keys(session[key]).join(', '):'?')));
      details([c.id,session.preset||'?',session.model||'?',c.scope,c.verified?'✓':c.changes.length+' Δ'].join(' · '),box,true);
    }
  } else if(tab===2){
    const rows=s.events.filter(matches).slice(-120);
    const begin=rows[0]?.at||0, span=Math.max(1,(rows.at(-1)?.at||0)-begin);
    add([tr('时间','Time'),tr('会话','Session'),tr('调用','Call'),tr('步骤 / 根调用','Step / root'),'ms',tr('时间轴','Timeline')],rows.map(e=>{
      const cell=el('td'),bar=el('i',undefined,'line');
      bar.style.marginLeft=Math.max(0,90*(e.at-begin-(e.ms||0))/span)+'%';
      bar.style.width=Math.min(90,90*(e.ms||0)/span)+'%';cell.append(bar);
      return [time(e.at),e.session||'—',e.tool||e.event,e.root||e.step||'—',e.ms??'—',cell];
    }));
  } else if(tab===3){
    text('输入含缓存部分，Schema 字节为估计携带量，不能相加计费','Cache is a subset; carried schema bytes are estimates, not charges.');
    add([tr('会话 / 父会话','Session / parent'),tr('请求','Requests'),'Input','Output','Cache R/W','Attempts / input','Compact','Schema bytes'],
      s.sessions.filter(matches).map(r=>[[r.id,r.parent].filter(Boolean).join(' / '),(r.measured||0)+' / '+r.requests,r.measured?r.input:'?',r.measured?r.output:'?',(r.cacheRead??'?')+' / '+(r.cacheWrite??'?'),
      (r.attempts??0)+' / '+(r.retryInput??0),r.compressions??0,r.carriedBytes]));
  } else if(tab===4){
    text('相邻事件仅提供排查线索','Nearby events show correlation only.');
    for(const i of s.incidents.filter(matches)) details(i.key+' × '+i.count+' · '+time(i.last),events(i.context),true);
  } else if(tab===5){
    area.append(events(s.events.filter(e=>/^(plugin-manager|hmr|tools.change|boot|resume)/.test(e.event)&&matches(e)).reverse()));
  } else if(tab===6){
    text('历史模拟：可能拦截 '+s.simulation.denied+' 次，其中成功 '+s.simulation.successes+' 次',
      'Trace simulation: '+s.simulation.denied+' would be blocked, including '+s.simulation.successes+' successes.');
    add(['Key',tr('模式','Mode'),tr('剩余秒数','Remaining seconds')],s.cooldowns.filter(matches).map(r=>[r.key,r.mode,r.probe?'probe':Math.max(0,Math.ceil((r.until-Date.now())/1000))]));
  } else {
    text('在本机 CLI 执行。恢复前先预览差异。','Use the local CLI. Review changes before restoring.');
    for(const cmd of ['doctor','checkpoint','preflight --target 0.4.0-rc.1','diff','recover --dry-run','sessions','incidents'])
      area.append(el('pre','keelwatch '+cmd+' --profile '+s.profile));
  }
  if(!area.childNodes.length) area.append(empty(tr('无匹配证据','No matching evidence')));
}
byId('locale').onclick=()=>{language=!language;render(latest)};
byId('filter').oninput=()=>workspace();
byId('export').onclick=()=>{
  const summary=latest.runtime.incidents.map(i=>({count:i.count,last:i.last,context:i.context.map(({event,code,ms})=>({event,code,ms}))}));
  const a=el('a');a.download='keelwatch-incidents.json';
  a.href=URL.createObjectURL(new Blob([JSON.stringify(summary)],{type:'application/json'}));
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function table(headers, rows) {
  const t = el('table');
  const head = el('tr');
  for (const h of headers) head.appendChild(el('th', h));
  t.appendChild(head);
  for (const row of rows) {
    const tr = el('tr');
    for (const cell of row) {
      if (cell && typeof cell === 'object') { tr.appendChild(cell); continue; }
      tr.appendChild(el('td', String(cell)));
    }
    t.appendChild(tr);
  }
  return t;
}
function empty(text) { const d = el('div', text, 'empty'); return d; }
function num(value, cls) { return el('td', value, 'num ' + (cls || '')); }

function render(data) {
  latest=data;workspace();
  document.documentElement.lang=tr('zh','en');
  document.title=byId('title').textContent=tr('Keelwatch · 插件运维面板','Keelwatch · Plugin dashboard');
  const titles=[['插件包','Bundles'],['依赖漂移','Dependency drift'],['失败刹车','Failure brake'],['工具耗时','Tool time'],
    ['Token 来源','Token sources'],['最贵消息','Most expensive messages'],['近 7 天','Last 7 days'],['最近检测','Recent history']];
  document.querySelectorAll('.grid h2').forEach((h,i)=>{h.firstChild.textContent=tr(...titles[i])+' '});
  document.getElementById('meta').textContent = demo ? tr('示例数据 · 布局演示','Sample data · Demo') :
    tr('更新于 ','Updated at ') + new Date(data.generatedAt).toLocaleTimeString() +
    tr(' · 每 ' + data.refreshSeconds + 's 自动刷新',' · Refresh every ' + data.refreshSeconds + 's') +
    (data.documentPath ? ' · ' + data.documentPath : '');

  const bSub = document.getElementById('b-sub');
  const bBody = document.getElementById('b-body');
  bBody.replaceChildren();
  if (!data.bundles.available || !data.bundles.scanned) {
    bSub.textContent = tr('未知','Unknown');
    bSub.className = 'info';
    bBody.appendChild(empty(tr('当前 profile 未提供插件包清单','No bundle inventory for this profile')));
  } else if (data.bundles.problems.length === 0) {
    bSub.textContent = data.bundles.scanned + tr(' 个 · 正常',' tracked');
    bSub.className = 'ok';
    bBody.appendChild(empty(tr('未报告加载错误。请在会话连续性中检查工具可用性。','No load errors reported. See Sessions for tool availability.')));
  } else {
    bSub.textContent = data.bundles.problems.length + ' / ' + data.bundles.scanned + tr(' 失败',' failed');
    bSub.className = 'error';
    bBody.appendChild(table([tr('包','Package'), tr('错误','Error')], data.bundles.problems.map((p) => [p.bundle, p.detail])));
  }

  const d = data.drift;
  document.getElementById('d-sub').textContent = d.scanned + tr(' 个包 · ',' packages · ') + d.findings.length + tr(' 处 · ',' findings · ') + d.alertLevel;
  document.getElementById('d-sub').className = d.scanned && !d.skipped && !d.findings.length ? 'ok' : 'warn';
  const dBody = document.getElementById('d-body');
  dBody.replaceChildren();
  dBody.appendChild(d.findings.length === 0
    ? empty(d.scanned ? tr('已检查范围内无告警','No alerts in the checked packages') : tr('扫描关闭或证据不足','Scan disabled or insufficient evidence'))
    : table([tr('级别','Level'), tr('包','Package'), tr('说明 / 建议','Details / next step')], d.findings.map((f) => {
        const level = el('td', f.level, f.level === 'major' ? 'error' : 'warn');
        const detail = el('td', f.message);
        if (f.suggestion) detail.appendChild(el('div', '→ ' + f.suggestion, 'empty'));
        return [level, f.packageName, detail];
      })));
  if (d.skipped > 0) dBody.appendChild(el('div', tr('跳过 ' + d.skipped + ' 项',d.skipped + ' skipped'), 'empty'));

  const k = data.brake;
  document.getElementById('k-sub').textContent = k.enabled ? (tr('已启用 · ','Enabled · ') + k.action) : tr('未启用','Disabled');
  document.getElementById('k-sub').className = k.enabled ? 'warn' : 'info';
  const kBody = document.getElementById('k-body');
  const active=k.braking.join(', ')||tr('无','none');
  kBody.replaceChildren(empty(!k.enabled ? tr('刹车未启用，调用不受拦截。','The brake is off. No calls are blocked.')
    : k.action==='log' ? tr('仅记录阈值触发情况，不拦截调用。','Recording threshold crossings only. No calls are blocked.')
    : tr('默认阈值 '+k.configuredErrors+' 次，基础冷却 '+k.cooldownMinutes+' 分钟 · 当前拦截：'+active,
      'Default threshold: '+k.configuredErrors+' failures. Base cooldown: '+k.cooldownMinutes+' min. Blocking: '+active)));

  const t = data.timing;
  document.getElementById('t-sub').textContent = t.length + tr(' 个工具',' tools');
  const tBody = document.getElementById('t-body');
  tBody.replaceChildren(t.length === 0
    ? empty(tr('本次启动后暂无计时记录','No timings since startup'))
    : table([tr('工具','Tool'), tr('次数','Calls'), tr('错误','Errors'), tr('累计 ms','Total ms'), 'p95 ms'],
        t.map((row) => [row.tool, num(row.calls), num(row.errors), num(row.totalMs), num(row.p95Ms)])));

  const m = data.tokens;
  document.getElementById('m-sub').textContent = m.length + tr(' 个会话',' sessions');
  const mBody = document.getElementById('m-body');
  mBody.replaceChildren(m.length === 0
    ? empty(tr('暂无测量结果','No measurements yet'))
    : table([tr('会话','Session'), tr('表层','Surface'), tr('总量','Total'), tr('来源','Source')],
        m.map((row) => {
          const kinds = Object.entries(row.byKind).sort((a, b) => b[1] - a[1])
            .map(([kind, tokens]) => kind + ' ' + tokens).join(' · ') || '—';
          return [row.session, num(row.surfaceTokens), num(row.totalTokens), kinds + (row.unknownTokens ? tr(' · 未归因 ',' · Unattributed ') + row.unknownTokens : '')];
        })));

  const e = data.expensive;
  document.getElementById('e-sub').textContent = e.length + tr(' 条',' messages');
  const eBody = document.getElementById('e-body');
  eBody.replaceChildren(e.length === 0
    ? empty(tr('没有可识别的消息','No attributable messages'))
    : table([tr('来源','Source'), 'tok', tr('内容','Content')], e.map((row) => [row.kind, num(row.tokens), row.preview || tr('（无预览）','(no preview)')])));

  const trend = data.trend || [];
  document.getElementById('r-sub').textContent = trend.length + tr(' 天',' days');
  const rBody = document.getElementById('r-body');
  if (trend.length === 0) {
    rBody.replaceChildren(empty(tr('还没有足够的历史','Insufficient history')));
  } else {
    // Stacked columns: one bar per day, height by total, segments by level.
    const peak = Math.max(1, ...trend.map((d) => d.ok + d.info + d.warn + d.error));
    const chart = el('div');
    chart.style.cssText = 'display:flex;align-items:flex-end;gap:10px;height:120px;padding:4px 0 0;';
    const legend = el('div', undefined, 'empty');
    legend.style.cssText = 'display:flex;gap:12px;margin-top:8px;font-size:11px;';
    const colorOf = { ok: '#2f7d4f', info: '#7a8798', warn: '#b07a12', error: '#c0483a' };
    const labelOf = { ok: tr('正常','OK'), info: tr('提示','Info'), warn: tr('注意','Warning'), error: tr('故障','Error') };

    for (const day of trend) {
      const total = day.ok + day.info + day.warn + day.error;
      const column = el('div');
      column.style.cssText = 'flex:1;display:flex;flex-direction:column;align-items:center;gap:4px;height:100%;justify-content:flex-end;';
      column.title = day.date + ' · ' + Object.keys(labelOf).map(level=>labelOf[level]+' '+day[level]).join(', ');

      const stack = el('div');
      stack.style.cssText = 'width:100%;max-width:34px;display:flex;flex-direction:column-reverse;height:' +
        Math.max(2, Math.round((total / peak) * 96)) + 'px;border-radius:3px;overflow:hidden;background:transparent;';
      for (const level of ['ok', 'info', 'warn', 'error']) {
        if (day[level] === 0) continue;
        const segment = el('div');
        segment.style.cssText = 'flex:' + day[level] + ';background:' + colorOf[level] + ';opacity:.8;';
        stack.appendChild(segment);
      }
      if (total === 0) {
        const flat = el('div');
        flat.style.cssText = 'height:2px;width:100%;background:var(--line);';
        stack.appendChild(flat);
      }
      column.appendChild(stack);
      column.appendChild(el('div', day.date.slice(-5), 'empty'));
      column.appendChild(el('div', String(total), 'empty'));
      chart.appendChild(column);
    }

    for (const level of ['ok', 'info', 'warn', 'error']) {
      const item = el('span');
      const dot = el('span');
      dot.style.cssText = 'display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:4px;background:' + colorOf[level];
      item.appendChild(dot);
      item.appendChild(el('span', labelOf[level]));
      legend.appendChild(item);
    }

    rBody.replaceChildren(chart, legend);
  }

  const h = data.history;
  document.getElementById('h-sub').textContent = h.length + tr(' 条',' entries');
  const hBody = document.getElementById('h-body');
  hBody.replaceChildren(h.length === 0
    ? empty(tr('还没有检测记录','No checks recorded'))
    : table([tr('时间','Time'), tr('级别','Level'), tr('内容','Details')], h.map((row) => [
        new Date(row.at).toLocaleString(),
        el('td', row.level, row.level === 'error' ? 'error' : row.level === 'warn' ? 'warn' : 'info'),
        tr(row.zh,row.en),
      ])));

  document.getElementById('foot').textContent =
    tr('本页由 @kutebai/dsh-keelwatch 提供，可用配置项 dashboard.enabled 关闭。','@kutebai/dsh-keelwatch · Set dashboard.enabled to false to disable this page.');
}

async function refresh() {
  if (demo) {
    render(SAMPLE);
    return;
  }
  try {
    const response = await fetch('/keelwatch/status' + q, { headers: { accept: 'application/json' } });
    const payload = await response.json();
    if (payload && payload.ok) {
      render(payload.status);
      const wait = Math.max(10, payload.status.refreshSeconds || 30) * 1000;
      setTimeout(refresh, wait);
      return;
    }
    document.getElementById('meta').textContent = tr('读取失败：','Load failed: ') + (payload && payload.reason ? payload.reason : 'unknown');
  } catch (error) {
    document.getElementById('meta').textContent = tr('读取失败：','Load failed: ') + error.message;
  }
  setTimeout(refresh, 30000);
}
refresh();
</script>
</body>
</html>`

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/**
 * Register both routes.
 *
 * Returns false when the profile has no webserver — a headless profile simply
 * has no dashboard, which is not an error.
 */
export function registerDashboard(deps: DashboardDeps): boolean {
  const injected = deps.webServer
  const webServer =
    typeof injected === 'object' && injected !== null ? (injected as WebServerLike) : resolve<WebServerLike>(deps.host, 'webServer')
  if (webServer === null || typeof webServer.register !== 'function') {
    deps.host.logger?.warn('keelwatch: dashboard unavailable (no webserver in this profile)')
    return false
  }

  // The GUI's own /api fence does not cover a custom path, so the page and the
  // status endpoint check the advertised token themselves. Without this any
  // local process could read session token costs and message previews.
  const expected = expectedGuiToken(deps.host)
  if (expected === null) {
    deps.host.logger?.info?.('keelwatch: dashboard guarded by same-origin check')
  }
  const authorized = (req: IncomingMessage): boolean =>
    isAllowedRequest({ url: req.url, headers: req.headers as Record<string, unknown> }, expected)

  const disposers: (() => void)[] = []

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: '/keelwatch/dashboard',
      handler(req, res) {
        if (!authorized(req)) {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('unauthorized: open the dashboard with the GUI token (?token=...)')
          return
        }
        if (req.method !== 'GET') {
          res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('GET only')
          return
        }
        const page = PAGE.replace('__KEELWATCH_SAMPLE__', DEMO_JSON)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(page),
        })
        res.end(page)
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: '/keelwatch/status',
      async handler(req, res) {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, reason: 'unauthorized' })
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, reason: 'GET only' })
        try {
          return sendJson(res, 200, { ok: true, status: await collectStatus(deps) })
        } catch (error) {
          return sendJson(res, 500, { ok: false, reason: error instanceof Error ? error.message : String(error) })
        }
      },
    }),
  )

  deps.host.effect?.(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // The server may already be down during shutdown.
      }
    }
  })
  deps.host.logger?.info?.('keelwatch: dashboard served at /keelwatch/dashboard')
  return true
}

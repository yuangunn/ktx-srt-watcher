// ============================================================================
// 발권창구 — frontend logic
// The watch list and poll state live in the Cloudflare Worker's KV, reached
// with an app token — they used to be committed to a public repo, where the
// watch ids published the user's travel plans. The GitHub PAT remains for
// Actions only (manual run + run history). localStorage holds
// {repo, pat, appToken}.
// ============================================================================

const STORAGE_KEY = 'balgwon.config';
const THEME_KEY = 'balgwon:theme';
const FETCH_HEADERS = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };

// ----- theme ----------------------------------------------------------------
// Light/dark via [data-theme] on <html>. Persisted per-device; defaults to
// the system preference. theme-color meta is kept in sync with --page.
const THEME_PAGE = { light: '#F2F4F6', dark: '#101215' };
function loadTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_PAGE[theme] || THEME_PAGE.light);
}
function saveTheme(theme) { localStorage.setItem(THEME_KEY, theme); }

// ----- rail data ------------------------------------------------------------
// Curated from Korean Wikipedia. One list since the 2026-09-01 KORAIL–SR
// merger folded SRT's stations (수서·동탄·평택지제) into KORAIL's network.
// When new lines open add stations here — order is unimportant since
// dropdowns sort with localeCompare('ko').
const RAIL_DATA = {
  korail: {
    stations: [
      '가남', '감곡장호원', '강릉', '경산', '경주', '계룡', '곡성', '공주',
      '광명', '광주송정', '구례구', '구포', '기장', '김제', '김천(구미)',
      '나주', '남원', '남창', '논산', '단양', '대전', '동대구', '동탄', '동해', '둔내',
      '마산', '만종', '목포', '묵호', '문경', '물금', '밀양',
      '부발', '부산', '부전', '북울산',
      '살미', '삼척', '상봉', '서대구', '서대전', '서울', '서원주', '센텀',
      '수서', '수안보온천', '수원', '순천', '신해운대',
      '안동', '앙성온천', '양평', '여수엑스포', '여천', '연풍', '영덕',
      '영등포', '영주', '영천', '오송', '용산', '울산', '울진', '원주', '의성',
      '익산', '장성', '전주', '정동진', '정읍', '제천', '진부(오대산)', '진영', '진주',
      '창원', '창원중앙', '천안아산', '청량리', '충주',
      '판교', '평택지제',
      '태화강', '평창', '포항', '풍기', '행신', '횡성',
    ],
    train_types: [
      { value: 'KTX', label: 'KTX', default: true },
      { value: 'KTX-산천', label: 'KTX-산천', default: true },
      { value: 'KTX-청룡', label: 'KTX-청룡', default: false },
      { value: 'KTX-이음', label: 'KTX-이음', default: false },
      { value: 'ITX-새마을', label: 'ITX-새마을', default: false },
      { value: 'ITX-청춘', label: 'ITX-청춘', default: false },
      { value: '새마을호', label: '새마을호', default: false },
      { value: '무궁화호', label: '무궁화호', default: false },
      { value: '누리로', label: '누리로', default: false },
    ],
  },
};

// ----- storage --------------------------------------------------------------

function loadCreds() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v?.repo || !v?.pat || !v?.appToken) return null;
    return v;
  } catch {
    return null;
  }
}
function saveCreds(creds) { localStorage.setItem(STORAGE_KEY, JSON.stringify(creds)); }

// Recently used stations and routes, per device. Finding a station in an
// 80-entry dropdown is the slowest part of adding a watch, and the same two
// or three routes come up again and again — so surface those first.
const RECENT_KEY = 'balgwon:recent';
const RECENT_STATIONS_MAX = 8;
const RECENT_ROUTES_MAX = 5;

function loadRecent() {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '{}');
    return migrateRecent({ stations: v.stations || {}, routes: Array.isArray(v.routes) ? v.routes : [] });
  } catch {
    return { stations: {}, routes: [] };
  }
}
// Recents saved before the 2026-09-01 merger sit under provider 'srt'. Fold
// them into korail and write back once, so nothing else needs to know.
function migrateRecent(r) {
  const old = r.stations.srt;
  if (!old && !r.routes.some(x => x.provider === 'srt')) return r;
  r.stations.korail = [...new Set([...(r.stations.korail || []), ...(old || [])])]
    .slice(0, RECENT_STATIONS_MAX);
  delete r.stations.srt;
  const seen = new Set();
  r.routes = r.routes
    .map(x => (x.provider === 'srt' ? { ...x, provider: 'korail' } : x))
    .filter(x => { const k = `${x.provider}|${x.from}|${x.to}`; return !seen.has(k) && seen.add(k); });
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(r)); } catch { /* retried next load */ }
  return r;
}
function rememberRoute(provider, from, to) {
  if (!from || !to) return;
  const r = loadRecent();
  const list = (r.stations[provider] || []).filter(s => s !== from && s !== to);
  r.stations[provider] = [from, to, ...list].slice(0, RECENT_STATIONS_MAX);
  r.routes = [
    { provider, from, to },
    ...r.routes.filter(x => !(x.provider === provider && x.from === from && x.to === to)),
  ].slice(0, RECENT_ROUTES_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(r)); } catch { /* quota — not worth failing a save */ }
}
function clearCreds() { localStorage.removeItem(STORAGE_KEY); }

// GitHub cancels a job that has waited ~15 min for a runner, and reports the
// run as a failure even though nothing ever executed — no runner, no logs.
// The workflow sets timeout-minutes: 8, so no run that actually started can
// last this long: anything at or beyond the threshold was starved, not broken.
// Worth separating, because a starved tick costs nothing (state is untouched,
// so the next tick picks the poll straight up) while a real failure means the
// watcher is down.
const RUNNER_STARVED_MIN = 12;
function isRunnerStarved(run) {
  if (!run.conclusion || run.conclusion === 'success' || run.conclusion === 'skipped') return false;
  const started = Date.parse(run.started);
  const finished = Date.parse(run.finished);
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return false;
  return (finished - started) / 60000 >= RUNNER_STARVED_MIN;
}

// A PWA cold start races the network: the app is running before iOS has a
// usable connection, so the very first fetch rejects with "Load failed"
// (Safari) or "Failed to fetch". That is not a real error — it is a timing
// problem, and one retry usually fixes it.
function isNetworkError(e) {
  const msg = String(e?.message || '');
  return e instanceof TypeError
    || msg.includes('Load failed')
    || msg.includes('Failed to fetch')
    || msg.includes('NetworkError');
}

// Retries only transient network failures. A 401 or a 404 is an answer, not a
// timing problem, and retrying those would just delay the real handling.
const RETRY_DELAYS_MS = [400, 1200, 3000];
async function withNetworkRetry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!isNetworkError(e) || i >= RETRY_DELAYS_MS.length) throw e;
      await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[i]));
    }
  }
}

// ----- cloudflare worker store ----------------------------------------------

// config and state live in the Worker's KV, not in the (public) repo — watch
// ids embed the route and travel date, so committing them published the user's
// movements. The GitHub PAT is still used, but only for Actions: dispatching
// a manual run and reading run history for the health card.
class CFStore {
  constructor({ baseUrl, token }) {
    this.baseUrl = (baseUrl || '').replace(/\/$/, '');
    this.token = token;
  }
  get enabled() { return !!(this.baseUrl && this.token); }
  async _req(path, { method = 'GET', body } = {}) {
    if (!this.enabled) throw new Error('CF Worker URL 또는 앱 토큰이 없습니다');
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      ...(body ? { body } : {}),
    });
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}`);
    return res;
  }
  // 404 = nothing stored yet (fresh install), which is not an error.
  async getConfig() {
    try {
      const res = await this._req('/config');
      return await res.json();
    } catch (e) {
      if (String(e.message).includes('→ 404')) return null;
      throw e;
    }
  }
  async putConfig(config) {
    await this._req('/config', { method: 'PUT', body: JSON.stringify(config, null, 2) + '\n' });
  }
  async getMode() {
    const res = await this._req('/mode');
    return await res.json();          // { mode, manual, manual_until }
  }
  // No src=auto: a write from the app is a manual override and outranks the
  // Shortcut automation for a few hours.
  async setMode(mode) {
    const res = await this._req(`/mode?mode=${encodeURIComponent(mode)}`, { method: 'PUT' });
    return await res.json();
  }
  // Hand control back to the automation without changing the current mode.
  async clearModeHold(mode) {
    const res = await this._req(
      `/mode?mode=${encodeURIComponent(mode)}&hold=clear`, { method: 'PUT' });
    return await res.json();
  }
  async getState() {
    try {
      const res = await this._req('/state');
      return await res.json();
    } catch (e) {
      if (String(e.message).includes('→ 404')) return null;
      throw e;
    }
  }
  // Setup probe: a 404 means the token works and nothing is stored yet.
  async ping() { await this.getConfig(); }
}

// ----- github api -----------------------------------------------------------

class GitHub {
  constructor({ repo, pat }) {
    this.repo = repo;
    this.pat = pat;
  }
  _headers() {
    return { ...FETCH_HEADERS, Authorization: `Bearer ${this.pat}` };
  }
  async getFile(path) {
    const res = await fetch(`https://api.github.com/repos/${this.repo}/contents/${path}`, {
      headers: this._headers(), cache: 'no-store',
    });
    if (res.status === 404) return { sha: null, content: null };
    if (!res.ok) throw new Error(`GET ${path} → ${res.status} ${await res.text()}`);
    const json = await res.json();
    const content = json.content ? decodeUtf8(atob(json.content.replace(/\n/g, ''))) : '';
    return { sha: json.sha, content };
  }
  async pingAuth() {
    const res = await fetch(`https://api.github.com/repos/${this.repo}`, { headers: this._headers() });
    if (!res.ok) throw new Error(`auth check → ${res.status}`);
    return res.json();
  }
  // PAT health: fine-grained tokens return an expiry header on every response.
  // Classic / no-expiry tokens omit it, in which case expiresAt is null.
  async tokenInfo() {
    const res = await fetch(`https://api.github.com/repos/${this.repo}`, {
      headers: this._headers(), cache: 'no-store',
    });
    const expiry = res.headers.get('github-authentication-token-expiration');
    let expiresAt = null;
    if (expiry) {
      // e.g. "2026-09-01 00:00:00 UTC" or an ISO string
      const t = Date.parse(expiry.replace(' UTC', 'Z').replace(' ', 'T'));
      if (!Number.isNaN(t)) expiresAt = t;
    }
    return { ok: res.ok, status: res.status, expiresAt };
  }
  async dispatchWorkflow(workflowFile, ref = 'main', inputs = null) {
    const res = await fetch(
      `https://api.github.com/repos/${this.repo}/actions/workflows/${workflowFile}/dispatches`,
      {
        method: 'POST',
        headers: { ...this._headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(inputs ? { ref, inputs } : { ref }),
      },
    );
    if (res.status === 204) return;
    throw new Error(`dispatch ${workflowFile} → ${res.status} ${await res.text()}`);
  }
  async listRuns(workflowFile, limit = 8) {
    const res = await fetch(
      `https://api.github.com/repos/${this.repo}/actions/workflows/${workflowFile}/runs?per_page=${limit}`,
      { headers: this._headers(), cache: 'no-store' },
    );
    if (!res.ok) throw new Error(`list runs → ${res.status} ${await res.text()}`);
    const data = await res.json();
    return (data.workflow_runs || []).map(r => ({
      id: r.id,
      status: r.status,
      conclusion: r.conclusion,
      event: r.event,
      started: r.run_started_at || r.created_at,
      finished: r.updated_at,
      url: r.html_url,
    }));
  }
  async getRunJobs(runId) {
    const res = await fetch(
      `https://api.github.com/repos/${this.repo}/actions/runs/${runId}/jobs`,
      { headers: this._headers(), cache: 'no-store' },
    );
    if (!res.ok) throw new Error(`get jobs → ${res.status} ${await res.text()}`);
    const data = await res.json();
    return data.jobs || [];
  }
  async getJobLogs(jobId) {
    // GitHub returns 302 → signed Azure blob URL. fetch() follows redirects
    // automatically; the signed URL embeds auth so the redirected request
    // does not need our Authorization header (and would lose it on cross-
    // origin redirect anyway).
    const res = await fetch(
      `https://api.github.com/repos/${this.repo}/actions/jobs/${jobId}/logs`,
      { headers: this._headers() },
    );
    if (!res.ok) throw new Error(`get logs → ${res.status}`);
    return res.text();
  }
}

function decodeUtf8(s) {
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

// ----- domain ---------------------------------------------------------------

function emptyConfig() { return { version: 1, watches: [] }; }

function newWatchId(form) {
  const slug = `${form.from}-${form.to}-${form.date.replaceAll('-', '')}`;
  const stamp = Math.random().toString(36).slice(2, 6);
  return `${slug}-${stamp}`;
}

function formToWatch(fd, formEl) {
  const train_types = Array.from(formEl.querySelectorAll('input[name="train_type"]:checked')).map(i => i.value);
  return {
    id: newWatchId({
      from: String(fd.get('from')),
      to: String(fd.get('to')),
      date: String(fd.get('date')),
    }),
    provider: String(fd.get('provider')),
    from: String(fd.get('from')).trim(),
    to: String(fd.get('to')).trim(),
    date: String(fd.get('date')),
    time_min: String(fd.get('time_min')),
    time_max: String(fd.get('time_max')),
    train_types,
    passengers: {
      adult: Number(fd.get('adult')) || 0,
      child: Number(fd.get('child')) || 0,
      senior: Number(fd.get('senior')) || 0,
    },
    seat_class: String(fd.get('seat_class')),
    auto_reserve: !!formEl.querySelector('input[name="auto_reserve"]')?.checked,
    active: true,
  };
}

// Station picker. Replaces two 80-option dropdowns with a searchable sheet
// that leads with recent routes (one tap fills both ends) and recent stations.
function stationPicker() {
  const sheet = $('#station-sheet');
  const list = $('#station-list');
  const search = $('#station-search');
  const title = $('#station-title');
  let onPick = null;
  let ctx = { provider: 'korail', which: 'from', other: '' };

  const row = (label, sub, value, kind) =>
    `<button class="station-row" type="button" data-value="${value}"${kind ? ` data-kind="${kind}"` : ''}>
       <span class="station-row__name">${label}</span>
       ${sub ? `<span class="station-row__sub">${sub}</span>` : ''}
     </button>`;

  const render = () => {
    const q = search.value.trim();
    const all = RAIL_DATA[ctx.provider].stations
      .slice()
      .sort((a, b) => a.localeCompare(b, 'ko'));
    const recent = loadRecent();
    const html = [];

    if (!q) {
      const routes = recent.routes.filter(r => r.provider === ctx.provider);
      if (routes.length) {
        html.push('<div class="station-group">최근 경로</div>');
        routes.forEach(r => html.push(
          row(`${r.from} → ${r.to}`, '둘 다 채우기', `${r.from}|${r.to}`, 'route')));
      }
      const stations = (recent.stations[ctx.provider] || []).filter(s => all.includes(s));
      if (stations.length) {
        html.push('<div class="station-group">최근 역</div>');
        stations.forEach(s => html.push(row(s, s === ctx.other ? '반대편에 선택됨' : '', s)));
      }
    }

    const matches = q ? all.filter(s => s.includes(q)) : all;
    html.push(`<div class="station-group">${q ? `검색 결과 ${matches.length}개` : '전체'}</div>`);
    if (!matches.length) html.push('<div class="station-empty">일치하는 역이 없습니다</div>');
    matches.forEach(s => html.push(row(s, s === ctx.other ? '반대편에 선택됨' : '', s)));
    list.innerHTML = html.join('');
  };

  search.addEventListener('input', render);
  $('#station-close').addEventListener('click', () => sheet.close());
  sheet.addEventListener('click', e => { if (e.target === sheet) sheet.close(); });
  list.addEventListener('click', e => {
    const btn = e.target.closest('.station-row');
    if (!btn) return;
    sheet.close();
    if (onPick) onPick(btn.dataset.value, btn.dataset.kind === 'route');
  });

  return {
    open(provider, which, other, cb) {
      ctx = { provider, which, other: other || '' };
      onPick = cb;
      title.textContent = which === 'from' ? '출발역' : '도착역';
      search.value = '';
      render();
      sheet.showModal();
      // Don't autofocus: on iOS that yanks the keyboard up over the recents,
      // which are the whole point of opening this.
    },
  };
}

function fillTrainTypeChips(provider, group) {
  group.className = `check-group check-group--${provider}`;
  const legend = '<legend class="field__label">열차 종류</legend>';
  const chips = RAIL_DATA[provider].train_types.map(t => `
    <label class="check-chip">
      <input type="checkbox" name="train_type" value="${t.value}"${t.default ? ' checked' : ''}>
      <span>${t.label}</span>
    </label>
  `).join('');
  group.innerHTML = legend + chips;
}

// ----- rendering ------------------------------------------------------------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const tpl = id => $(`#${id}`).content.cloneNode(true);

function fmtDateLong(iso) {
  // 2026-05-15 -> 2026.05.15
  return iso.replaceAll('-', '.');
}
function fmtRelative(iso) {
  if (!iso) return '—';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return iso;
  const sec = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (sec < 60) return `방금 전`;
  if (sec < 3600) return `${Math.floor(sec / 60)}분 전`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}시간 전`;
  return `${Math.floor(sec / 86400)}일 전`;
}
function fmtPassengers(passengers) {
  // A watch written by an older version — or by hand into KV — may have no
  // passengers block, and throwing here took the whole watch list down with it.
  const p = passengers || {};
  const parts = [];
  if (p.adult) parts.push(`성인 ${p.adult}`);
  if (p.child) parts.push(`아동 ${p.child}`);
  if (p.senior) parts.push(`경로 ${p.senior}`);
  return parts.join(' / ') || '성인 1';
}

// Parse a basic "*/N * * * *" cron expr; returns { intervalMin } or null.
function parseSimpleCron(expr) {
  const m = String(expr || '').match(/^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/);
  if (!m) return null;
  const intervalMin = parseInt(m[1], 10);
  if (!intervalMin || intervalMin < 1) return null;
  return { intervalMin };
}

function nextTickEpoch(intervalMin, now = Date.now()) {
  const intervalMs = intervalMin * 60 * 1000;
  return Math.ceil((now + 1) / intervalMs) * intervalMs;
}

function fmtRunTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const date = d.toLocaleDateString('ko-KR', { month: '2-digit', day: '2-digit' });
  const time = d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${date} ${time}`;
}

function fmtDuration(startIso, endIso) {
  if (!startIso || !endIso) return '—';
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!(ms > 0)) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

const EVENT_LABELS = {
  schedule: 'cron',
  workflow_dispatch: '수동',
  push: 'push',
};

// Compress a watch's train_types into short grouped chips for card display.
// e.g. ['KTX','KTX-산천','KTX-청룡'] -> ['KTX(산천·청룡)']
//      ['ITX-새마을','ITX-청춘']      -> ['ITX(새마을·청춘)']
//      ['무궁화호']                   -> ['무궁화호'] (standalone kept as-is)
// Grouping is display-only; the underlying config.train_types is unchanged.
function groupTrainTypes(types) {
  const families = [
    { prefix: 'KTX', base: 'KTX' },
    { prefix: 'ITX', base: 'ITX' },
  ];
  const out = [];
  const used = new Set();
  for (const fam of families) {
    const members = types.filter(t => t === fam.base || t.startsWith(fam.prefix + '-'));
    if (!members.length) continue;
    members.forEach(m => used.add(m));
    const subs = members
      .filter(m => m !== fam.base)                 // drop the plain base
      .map(m => m.slice(fam.prefix.length + 1));   // strip "KTX-" / "ITX-"
    out.push(subs.length ? `${fam.base}(${subs.join('·')})` : fam.base);
  }
  // Any remaining standalone types (무궁화호, 새마을호, 누리로, SRT, …)
  types.forEach(t => { if (!used.has(t)) out.push(t); });
  return out;
}

// Short label shown inside the gradient stamp avatar.
function stampLabel(watch) {
  const types = watch.train_types || [];
  // Prefer a distinctive sub-brand when the watch is exclusively that type.
  if (types.length === 1) {
    const t = types[0];
    if (t === 'KTX-이음') return '이음';
    if (t === 'KTX-청룡') return '청룡';
    if (t === 'KTX-산천') return '산천';
    if (t === 'ITX-새마을' || t === 'ITX-청춘') return 'ITX';
    if (t === '무궁화호') return '무궁';
    if (t === '새마을호') return '새마';
    if (t === '누리로') return '누리';
  }
  return 'KTX';
}

function renderWatchCard(watch, state) {
  const node = tpl('tpl-watch').firstElementChild;
  node.dataset.watchId = watch.id;
  node.dataset.provider = watch.provider;
  node.dataset.active = String(watch.active);
  $('.watch__stamp', node).textContent = stampLabel(watch);
  $('.badge--provider', node).textContent = 'KORAIL';
  // Auto-reserve badge. If the worker self-disabled it after a successful
  // reservation (tracked in state.auto_reserve_disabled), show a muted
  // "완료" badge so the user knows it fired and can re-enable if needed.
  const autoBadge = $('.badge--auto-reserve', node);
  if (autoBadge) {
    const disabled = (state?.auto_reserve_disabled || []).includes(watch.id);
    if (watch.auto_reserve && disabled) {
      autoBadge.hidden = false;
      autoBadge.textContent = '자동예약 완료';
      autoBadge.dataset.done = '1';
    } else {
      autoBadge.hidden = !watch.auto_reserve;
      autoBadge.textContent = '자동예약';
      delete autoBadge.dataset.done;
    }
  }
  $('.watch__from', node).textContent = watch.from;
  $('.watch__to', node).textContent = watch.to;
  $('.watch__date', node).textContent = fmtDateLong(watch.date);
  $('.watch__chip--time', node).textContent = `${watch.time_min} – ${watch.time_max}`;
  const types = $('.watch__meta-types', node);
  groupTrainTypes(watch.train_types).forEach(t => {
    const b = document.createElement('span');
    b.className = 'badge';
    b.textContent = t;
    types.appendChild(b);
  });
  $('.watch__chip--pax', node).textContent = fmtPassengers(watch.passengers);
  const lastCheck = state?.watches?.[watch.id]?.last_check;
  $('.watch__last-check', node).textContent = `확인 · ${fmtRelative(lastCheck)}`;
  const toggle = $('.toggle__input', node);
  toggle.checked = watch.active;
  return node;
}

function renderEmpty(onAdd) {
  const node = tpl('tpl-empty');
  node.querySelector('#empty-add').addEventListener('click', onAdd);
  return node;
}

// A row for one actual poll (from state.poll_history). Green dot when seats
// were found that poll, neutral otherwise. Non-interactive (no GHA log link).
function renderPollRow(entry) {
  const node = tpl('tpl-run-row').firstElementChild;
  const seats = entry.seats || 0;
  node.querySelector('.run-row__status').dataset.conclusion = seats > 0 ? 'success' : 'skipped';
  node.querySelector('.run-row__time').textContent = fmtRunTime(entry.t);
  node.querySelector('.run-row__meta').textContent = seats > 0 ? `좌석 ${seats}건 발견` : '잔여 없음';
  const link = node.querySelector('.run-row__link');
  if (link) link.remove();
  node.style.cursor = 'default';
  return node;
}

// Trim a GitHub Actions raw log blob to just the *python stdout* of the
// "Run watcher" step. Skips the noisy `env:` / `shell:` setup block that
// GitHub injects at the start of every step group, so the modal shows
// the actual worker log lines (or the early-exit "skip run" line on
// throttled invocations) instead of a wall of masked secrets.
function extractWatcherStep(logsText) {
  if (!logsText) return '';
  const lines = logsText.split('\n');
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (start === -1 && /##\[group\].*python -m worker\.main/.test(lines[i])) {
      start = i + 1;
    } else if (start !== -1 && /##\[group\]/.test(lines[i])) {
      end = i;
      break;
    }
  }
  if (start === -1) {
    return lines.slice(-200).map(stripIsoTimestamp).filter(Boolean).join('\n');
  }
  // Skip command echo + env block: trim to after the first ##[endgroup]
  // that closes the step's setup header.
  let actualStart = start;
  for (let i = start; i < end; i++) {
    if (/##\[endgroup\]/.test(lines[i])) {
      actualStart = i + 1;
      break;
    }
  }
  return lines.slice(actualStart, end).map(stripIsoTimestamp).filter(Boolean).join('\n');
}

// True when the watcher exited early because the user-set poll_interval_min
// hadn't elapsed yet. Used to surface a banner in the log dialog so the
// user understands why no train data is shown.
function isSkippedByInterval(watcherText) {
  return /skip run: \d+s since last_run/.test(watcherText || '');
}

function stripIsoTimestamp(line) {
  return line.replace(/^\s*\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, '');
}

// ----- main -----------------------------------------------------------------

class App {
  constructor(creds) {
    this.gh = new GitHub(creds);
    this.config = emptyConfig();
    this.state = null;
    this.cronIntervalMin = 10;
    this._countdownTimer = null;
    this.tab = 'watch';
    const meta = document.querySelector('meta[name="cf-worker-url"]');
    this._cfWorkerUrl = (meta?.content || '').trim();
    this.cf = new CFStore({ baseUrl: this._cfWorkerUrl, token: creds.appToken });
  }

  async start() {
    document.getElementById('app').innerHTML = '';
    document.getElementById('app').appendChild(tpl('tpl-shell'));

    this._wireTabs();
    this._wireTheme();
    this._wireHomeMode();
    this._wireShortcutCopy();
    this._wireTestNotify();
    this._wireFab();
    this._wireSheet();
    this._wireCheckNow();
    this._wireSettings();
    this._wireLogSheet();
    this._wireRefresh();
    this._wireHealthRefresh();
    this._setTab('watch');
    await this._loadAll();
    this._startCountdown();
  }

  _wireTabs() {
    $$('.tabbar__item').forEach(btn => {
      btn.addEventListener('click', () => this._setTab(btn.dataset.tab));
    });
  }

  _setTab(tab) {
    this.tab = tab;
    const titles = {
      watch: ['발권창구', 'cancel-seat watcher'],
      stats: ['통계', 'stats & runs'],
      settings: ['설정', 'preferences'],
    };
    const [title, sub] = titles[tab] || titles.watch;
    const titleEl = $('#tab-title');
    if (titleEl) titleEl.textContent = title;
    // Header sub keeps the repo/last-run status on the watch tab, section name elsewhere
    if (tab !== 'watch') { const s = $('#header-sub'); if (s) s.textContent = sub; }
    else this._renderHeader();
    $$('.tab-section').forEach(sec => { sec.hidden = sec.dataset.tab !== tab; });
    $$('.tabbar__item').forEach(b => {
      if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    const fab = $('#fab-add');
    if (fab) fab.hidden = tab !== 'watch';
    const scroll = $('#scroll-body');
    if (scroll) scroll.scrollTop = 0;
  }

  _wireTheme() {
    const toggle = $('#theme-toggle');
    if (!toggle) return;
    toggle.checked = (document.documentElement.getAttribute('data-theme') === 'dark');
    toggle.addEventListener('change', () => {
      const theme = toggle.checked ? 'dark' : 'light';
      applyTheme(theme);
      saveTheme(theme);
    });
  }
  // "집에 있음". Reflects the value stored in CF, which an iOS Shortcuts
  // automation may also be flipping on arrival/departure — so read it back on
  // load rather than trusting anything cached on this device.
  _wireHomeMode() {
    const toggle = $('#home-mode-toggle');
    if (!toggle) return;
    const note = $('#home-mode-note');
    const release = $('#home-mode-release');

    const render = (rec) => {
      toggle.checked = rec?.mode !== 'away';
      if (note) note.hidden = !rec?.manual;
    };
    this.cf.getMode().then(render).catch(() => render({ mode: 'home' }));

    toggle.addEventListener('change', async () => {
      const wanted = toggle.checked;
      toggle.disabled = true;
      try {
        const rec = await this.cf.setMode(wanted ? 'home' : 'away');
        render({ ...rec, manual: true });
      } catch (e) {
        toggle.checked = !wanted;   // don't show a state we failed to save
        this._toast(`알림 모드 저장 실패 — ${e.message}`);
      } finally {
        toggle.disabled = false;
      }
    });

    if (release) {
      release.addEventListener('click', async () => {
        release.disabled = true;
        try {
          const rec = await this.cf.clearModeHold(toggle.checked ? 'home' : 'away');
          render({ ...rec, manual: false });
          this._toast('자동 전환에 다시 맡깁니다');
        } catch (e) {
          this._toast(`해제 실패 — ${e.message}`);
        } finally {
          release.disabled = false;
        }
      });
    }
  }
  // The Shortcut needs the app token in an Authorization header. Typing a
  // 64-char token on a phone keyboard is where this setup gets abandoned, so
  // hand over ready-made strings instead.
  _wireShortcutCopy() {
    const base = this._cfWorkerUrl.replace(/\/$/, '');
    const items = [
      // Copy the whole header value, not the bare token — it is pasted
      // straight into the Shortcut's Authorization field.
      ['#copy-token', () => `Bearer ${this.cf.token}`, 'Authorization 값'],
      ['#copy-url-home', () => `${base}/mode?mode=home&src=auto`, '집 URL'],
      ['#copy-url-away', () => `${base}/mode?mode=away&src=auto`, '외출 URL'],
    ];
    for (const [sel, value, label] of items) {
      const btn = $(sel);
      if (!btn) continue;
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(value());
          this._toast(`${label} 복사됨`);
        } catch {
          // Clipboard API needs a secure context and can still be refused.
          this._toast(`복사 실패 — 길게 눌러 직접 복사해 주세요`);
        }
      });
    }
  }
  // Drives the real alert path with a fabricated find, so the phone shows and
  // sounds exactly what a genuine cancellation will — without waiting for one
  // to appear at 3am, which is when you'd otherwise discover it was broken.
  _wireTestNotify() {
    // Separate buttons on purpose: Telegram and Pushover fail for entirely
    // different reasons (bot token vs. Critical Alerts permission), and one
    // combined test would hide which of the two is broken.
    for (const [sel, channel, label] of [
      ['#test-telegram', 'telegram', '텔레그램'],
      ['#test-pushover', 'pushover', 'Pushover'],
    ]) {
      const btn = $(sel);
      if (!btn) continue;
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const original = btn.textContent;
        btn.disabled = true;
        btn.textContent = '발송 중…';
        try {
          await this.gh.dispatchWorkflow('watch.yml', 'main', { test_notify: channel });
          this._toast(`${label} 테스트 요청됨 — 30초쯤 뒤 도착합니다`);
        } catch (e) {
          this._toast(`${label} 테스트 실패 — ${e.message}`);
        } finally {
          setTimeout(() => { btn.disabled = false; btn.textContent = original; }, 3000);
        }
      });
    }
  }
  _wireHealthRefresh() {
    const btn = $('#health-refresh');
    if (!btn) return;
    btn.addEventListener('click', async () => {
      if (btn.dataset.state === 'loading') return;
      btn.dataset.state = 'loading';
      try {
        await this._loadHealth();
      } finally {
        setTimeout(() => { btn.dataset.state = ''; }, 400);
      }
    });
  }
  _wireRefresh() {
    const btn = $('#refresh-btn');
    if (!btn) return;
    btn.addEventListener('click', async () => {
      if (btn.dataset.state === 'loading') return;
      btn.dataset.state = 'loading';
      try {
        await this._loadAll();
      } finally {
        // Keep the spin going at least 400ms so the user gets visual
        // feedback even if the refetch finishes instantly from cache.
        setTimeout(() => { btn.dataset.state = ''; }, 400);
      }
    });
  }

  async _loadAll() {
    try {
      // config/state come from CF KV; only the two source files that describe
      // the polling cadence still come from the repo (they are code, not data).
      const [config, state, wranglerFile, workflowFile] = await Promise.all([
        withNetworkRetry(() => this.cf.getConfig()),
        withNetworkRetry(() => this.cf.getState()).catch(() => null),
        this.gh.getFile('cloudflare-worker/wrangler.toml').catch(() => ({ sha: null, content: null })),
        this.gh.getFile('.github/workflows/watch.yml').catch(() => ({ sha: null, content: null })),
      ]);
      this.config = config || emptyConfig();
      this.state = state;
      this._loadFailed = false;
      // Prefer the CF Worker cron over the GHA fallback when present.
      if (!this._parseCronFromWrangler(wranglerFile?.content)) {
        this._parseCronFromWorkflow(workflowFile?.content);
      }
    } catch (e) {
      if (this._isAuthError(e)) {
        this._handleAuthFailure();
        return;
      }
      this.config = emptyConfig();
      if (isNetworkError(e)) {
        // Still offline after the retries. Don't accuse the user's setup of
        // being broken — say what it is, and retry by itself once the network
        // comes back rather than making them relaunch.
        this._loadFailed = true;
        this._armReconnect();
        this._toast('네트워크에 연결되지 않아 목록을 불러오지 못했습니다. 연결되면 자동으로 다시 시도합니다.');
      } else {
        this._toast(`설정 로드 실패 — ${e.message}`);
      }
    }
    this._renderHeader();
    this._renderWatches();
    this._renderSettings();
    this._loadRuns();
    this._loadStats();
    this._loadHealth();
  }

  // One-shot listeners that retry the load the moment the device is usable
  // again — coming back online, or the app returning to the foreground.
  _armReconnect() {
    if (this._reconnectArmed) return;
    this._reconnectArmed = true;
    const retry = () => {
      if (!this._loadFailed) return;
      this._reconnectArmed = false;
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', onVisible);
      this._loadAll();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') retry(); };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', onVisible);
  }

  _parseCronFromWrangler(tomlText) {
    if (!tomlText) return false;
    const m = tomlText.match(/crons\s*=\s*\[\s*"([^"]+)"/);
    if (!m) return false;
    const parsed = parseSimpleCron(m[1]);
    if (!parsed) return false;
    this.cronIntervalMin = parsed.intervalMin;
    this.cronSource = 'cf';
    return true;
  }
  _parseCronFromWorkflow(yamlText) {
    if (!yamlText) return;
    const m = yamlText.match(/cron:\s*['"]([^'"]+)['"]/);
    if (!m) return;
    const parsed = parseSimpleCron(m[1]);
    if (parsed) {
      this.cronIntervalMin = parsed.intervalMin;
      this.cronSource = 'gha';
    }
  }

  _isAuthError(e) {
    const msg = String(e?.message || '');
    return msg.includes('401') || msg.includes('Bad credentials') || msg.includes('403');
  }

  _handleAuthFailure() {
    if (this._countdownTimer) clearInterval(this._countdownTimer);
    clearCreds();
    renderSetup(c => new App(c).start());
  }

  _renderHeader() {
    const lastRun = this.state?.last_run;
    const sub = $('#header-sub');
    const pulse = $('#poll-pulse');
    const lr = $('#last-run');
    if (this.tab === 'watch' && sub) sub.textContent = lastRun ? `${this.gh.repo}` : 'cancel-seat watcher';
    if (!lastRun) {
      if (lr) lr.textContent = '아직 실행 없음';
      if (pulse) pulse.dataset.state = 'idle';
      return;
    }
    const ageMs = Date.now() - new Date(lastRun).getTime();
    const recent = ageMs < 15 * 60 * 1000;
    if (pulse) pulse.dataset.state = recent ? 'active' : 'idle';
    if (lr) lr.textContent = `${fmtRelative(lastRun)} 폴링`;
  }

  _renderWatches() {
    const root = $('#watches');
    root.innerHTML = '';
    const count = this.config.watches?.length || 0;
    const countEl = $('#watch-count');
    if (countEl) countEl.textContent = `${count}개`;
    if (!count) {
      root.appendChild(renderEmpty(() => this._openSheet()));
      return;
    }
    this.config.watches.forEach(w => {
      const card = renderWatchCard(w, this.state);
      card.querySelector('.toggle__input').addEventListener('change', e => this._toggle(w.id, e.target.checked));
      card.querySelector('.watch__edit').addEventListener('click', () => this._openSheet(w.id));
      card.querySelector('.watch__delete').addEventListener('click', () => this._delete(w.id));
      root.appendChild(card);
    });
  }

  _renderSettings() {
    const s = this.config.settings || {};
    const toggle = $('#notify-empty-toggle');
    if (toggle) toggle.checked = !!s.notify_empty_on_cron;
    const wait = $('#allow-waiting-toggle');
    if (wait) wait.checked = !!s.allow_waiting_list;
    const renotify = $('#renotify-toggle');
    if (renotify) renotify.checked = !!s.renotify_while_available;
    const urgent = $('#urgent-poll-toggle');
    // Default on: the worker treats a missing key as enabled.
    if (urgent) urgent.checked = s.urgent_poll_enabled !== false;
    const loginPush = $('#login-push-toggle');
    if (loginPush) loginPush.checked = !!s.login_alert_pushover;
    this._renderPollConfig(s);
    const qs = $('#quiet-start');
    const qe = $('#quiet-end');
    if (qs) qs.value = s.quiet_hours_start || '';
    if (qe) qe.value = s.quiet_hours_end || '';
  }

  _renderPollConfig(s) {
    const mode = s.poll_interval_mode || 'fixed';
    const modeSel = $('#poll-mode-select');
    if (modeSel) modeSel.value = mode;
    const fixed = $('#poll-fixed-input');
    if (fixed) fixed.value = s.poll_interval_min ? String(s.poll_interval_min) : '';
    const range = Array.isArray(s.poll_interval_range) ? s.poll_interval_range : [];
    const rMin = $('#poll-range-min');
    const rMax = $('#poll-range-max');
    if (rMin) rMin.value = range[0] != null ? String(range[0]) : '';
    if (rMax) rMax.value = range[1] != null ? String(range[1]) : '';
    const choices = Array.isArray(s.poll_interval_choices) ? s.poll_interval_choices : [];
    const ch = $('#poll-choices-input');
    if (ch) ch.value = choices.join(', ');
    this._applyPollMode(mode);
  }

  _applyPollMode(mode) {
    const show = (id, on) => { const el = $(id); if (el) el.hidden = !on; };
    show('#poll-fixed-field', mode === 'fixed');
    show('#poll-range-field', mode === 'range');
    show('#poll-choices-field', mode === 'choices');
    // Reflect selection on the segmented control.
    $$('.seg-opt[data-mode]').forEach(btn => {
      btn.setAttribute('aria-selected', btn.dataset.mode === mode ? 'true' : 'false');
    });
  }

  _loadRuns() {
    const list = $('#run-list');
    if (!list) return;
    // Show recent *actual* polls from state.poll_history (skip/throttled runs
    // are never recorded there), newest first.
    const hist = Array.isArray(this.state?.poll_history) ? this.state.poll_history : [];
    const recent = hist.slice(-8).reverse();
    list.innerHTML = '';
    if (!recent.length) {
      const li = document.createElement('li');
      li.className = 'run-list--empty';
      li.textContent = '폴링 기록 없음';
      list.appendChild(li);
      return;
    }
    recent.forEach(e => list.appendChild(renderPollRow(e)));
  }

  // ---- system health ----
  // Four independent checks (polling / Actions / CF Worker / PAT). Each renders
  // its own row and degrades on its own — one failing probe never blanks the
  // card. Recent non-success runs are listed underneath so a "GHA 실패" alert
  // can be diagnosed from the app instead of the Actions tab.
  async _loadHealth() {
    const list = $('#health-list');
    if (!list) return;
    const rows = [];

    // 1) polling freshness from state.last_run
    const lastRun = this.state?.last_run ? Date.parse(this.state.last_run) : NaN;
    if (Number.isFinite(lastRun)) {
      const ageMin = Math.floor((Date.now() - lastRun) / 60000);
      const level = ageMin > 120 ? 'bad' : (ageMin > 45 ? 'warn' : 'ok');
      rows.push({ name: '폴링', level, detail: `${fmtRelative(this.state.last_run)} · ${level === 'ok' ? '정상' : '지연'}` });
    } else {
      rows.push({ name: '폴링', level: 'warn', detail: '실행 기록 없음' });
    }

    // 2) Provider outages — the quietest failures this system has: the run
    // succeeds, last_run advances, every other row stays green while nothing
    // is actually being watched. Two buckets: login (can't get in) and
    // search (in, but every query refused — how the 코레일+ 전환 bit us).
    const label = { korail: '코레일' };
    const loginFailed = Object.keys(this.state?.login_failures || {});
    // A blocked provider (KORAIL -2000 이용제한) also sits in search_failures;
    // show it once, under the row that says why polling stopped.
    const blocked = Object.keys(this.state?.provider_blocks || {});
    const searchFailed = Object.keys(this.state?.search_failures || {})
      .filter(p => !blocked.includes(p));
    if (loginFailed.length) {
      rows.push({
        name: '철도사 로그인',
        level: 'bad',
        detail: `${loginFailed.map(p => label[p] || p).join(', ')} 실패 · 감시 중단`,
      });
    } else {
      rows.push({ name: '철도사 로그인', level: 'ok', detail: '정상' });
    }
    if (searchFailed.length) {
      rows.push({
        name: '좌석 검색',
        level: 'bad',
        detail: `${searchFailed.map(p => label[p] || p).join(', ')} 전건 거부 · 감시 중단`,
      });
    }
    if (blocked.length) {
      rows.push({
        name: '이용제한',
        level: 'bad',
        detail: `${blocked.map(p => label[p] || p).join(', ')} 자동화 차단 · 자동 감시 멈춤 (지금 확인으로만 재시도)`,
      });
    }

    // 3) GitHub Actions — recent run conclusions
    let failures = [];
    try {
      const runs = await this.gh.listRuns('watch.yml', 20);
      const notOk = runs.filter(r => r.conclusion && r.conclusion !== 'success' && r.conclusion !== 'skipped');
      const starved = notOk.filter(isRunnerStarved);
      // Only genuine failures reach the list below: a starved run has no logs,
      // so offering it as a clickable "최근 실패" led nowhere.
      failures = notOk.filter(r => !isRunnerStarved(r));
      const bad = failures.filter(r => r.conclusion === 'failure').length;

      let level, detail;
      if (bad) {
        level = 'bad';
        detail = `최근 ${runs.length}회 중 실패 ${bad}`;
      } else if (failures.length) {
        level = 'warn';
        detail = `최근 ${runs.length}회 중 취소 ${failures.length}`;
      } else if (starved.length) {
        // Harmless in ones and twos — the next tick covers the poll. Only
        // flag it once it is frequent enough to actually delay polling.
        level = starved.length > runs.length / 4 ? 'warn' : 'ok';
        detail = `정상 · 러너 지연 ${starved.length}회 (폴링 영향 없음)`;
      } else {
        level = 'ok';
        detail = `최근 ${runs.length}회 모두 정상`;
      }
      rows.push({ name: 'GitHub Actions', level, detail });
    } catch (e) {
      rows.push({ name: 'GitHub Actions', level: 'warn', detail: '조회 실패' });
    }

    // 4) CF Worker /health
    if (this._cfWorkerUrl) {
      const healthUrl = `${this._cfWorkerUrl.replace(/\/$/, '')}/health`;
      try {
        const res = await fetch(healthUrl, { cache: 'no-store' });
        rows.push(res.ok
          ? { name: 'CF Worker', level: 'ok', detail: '응답 정상' }
          : { name: 'CF Worker', level: 'bad', detail: `HTTP ${res.status}` });
      } catch {
        // A missing Access-Control-Allow-Origin rejects the fetch exactly like
        // an unreachable host does, so don't call it dead yet: a no-cors retry
        // resolves iff the request really reached the Worker. We can't read the
        // status through an opaque response, hence the softer wording.
        try {
          await fetch(healthUrl, { cache: 'no-store', mode: 'no-cors' });
          rows.push({ name: 'CF Worker', level: 'warn', detail: '도달 가능 · CORS 미설정' });
        } catch {
          rows.push({ name: 'CF Worker', level: 'bad', detail: '응답 없음' });
        }
      }
    } else {
      rows.push({ name: 'CF Worker', level: 'warn', detail: '미설정' });
    }

    // 5) PAT expiry
    try {
      const info = await this.gh.tokenInfo();
      if (!info.ok) {
        rows.push({ name: 'PAT', level: 'bad', detail: `인증 실패 (${info.status})` });
      } else if (info.expiresAt) {
        const days = Math.floor((info.expiresAt - Date.now()) / 86_400_000);
        const level = days <= 3 ? 'bad' : (days <= 14 ? 'warn' : 'ok');
        rows.push({ name: 'PAT', level, detail: days >= 0 ? `${days}일 남음` : '만료됨' });
      } else {
        rows.push({ name: 'PAT', level: 'ok', detail: '만료 없음' });
      }
    } catch {
      rows.push({ name: 'PAT', level: 'warn', detail: '확인 불가' });
    }

    list.innerHTML = '';
    rows.forEach(r => {
      const li = document.createElement('li');
      li.className = 'health__row';
      li.innerHTML = `<span class="health__dot" data-level="${r.level}"></span>` +
        `<span class="health__name"></span><span class="health__detail"></span>`;
      li.querySelector('.health__name').textContent = r.name;
      li.querySelector('.health__detail').textContent = r.detail;
      list.appendChild(li);
    });

    // recent failures (clickable → GHA log dialog)
    const wrap = $('#health-fails');
    const failList = $('#health-fails-list');
    if (!wrap || !failList) return;
    failList.innerHTML = '';
    const recent = failures.slice(0, 5);
    wrap.hidden = recent.length === 0;
    recent.forEach(run => {
      const li = document.createElement('li');
      li.className = 'health__fail';
      li.innerHTML = `<span class="health__dot" data-level="${run.conclusion === 'failure' ? 'bad' : 'warn'}"></span>` +
        `<span class="health__fail-time"></span><span class="health__fail-why"></span>`;
      li.querySelector('.health__fail-time').textContent = fmtRunTime(run.started);
      li.querySelector('.health__fail-why').textContent =
        `${EVENT_LABELS[run.event] || run.event || ''} · ${run.conclusion}`;
      li.addEventListener('click', () => this._showRunLogs(run));
      failList.appendChild(li);
    });
  }

  _loadStats() {
    const grid = $('#stats-grid');
    const chart = $('#stats-chart');
    if (!grid || !chart) return;
    // Stats come from state.poll_history — the worker records only *actual*
    // polls there (skip/throttled runs never append), so counts reflect real
    // Korail/SRT polling, not GHA trigger ticks. No network call needed.
    const hist = Array.isArray(this.state?.poll_history) ? this.state.poll_history : [];
    const now = Date.now();
    const dayMs = 86_400_000;
    const ts = e => new Date(e?.t).getTime();
    const week = hist.filter(e => now - ts(e) < 7 * dayMs);
    const month = hist.filter(e => now - ts(e) < 30 * dayMs);
    const weekHits = week.filter(e => (e.seats || 0) > 0).length;

    let notified = 0;
    const watches = this.state?.watches || {};
    for (const w of Object.values(watches)) {
      notified += (w.notified_train_ids || []).length;
    }
    const activeWatches = (this.config.watches || []).filter(w => w.active !== false).length;

    // 7-day buckets: index 0 = 6 days ago, index 6 = today
    const buckets = Array.from({ length: 7 }, () => ({ count: 0, hits: 0 }));
    for (const e of week) {
      const ageDays = Math.floor((now - ts(e)) / dayMs);
      if (ageDays >= 0 && ageDays < 7) {
        const idx = 6 - ageDays;
        buckets[idx].count++;
        if ((e.seats || 0) > 0) buckets[idx].hits++;
      }
    }
    const maxCount = Math.max(1, ...buckets.map(b => b.count));
    const dayLabels = ['일','월','화','수','목','금','토'];

    grid.innerHTML = `
      <div class="stat">
        <div class="stat__num">${week.length}</div>
        <div class="stat__label">최근 7일 폴링</div>
        <div class="stat__sub">${weekHits ? `좌석 발견 ${weekHits}회` : ' '}</div>
      </div>
      <div class="stat">
        <div class="stat__num">${month.length}</div>
        <div class="stat__label">최근 30일 폴링</div>
        <div class="stat__sub">&nbsp;</div>
      </div>
      <div class="stat stat--primary">
        <div class="stat__num">${notified}</div>
        <div class="stat__label">누적 알림 좌석</div>
        <div class="stat__sub">&nbsp;</div>
      </div>
      <div class="stat stat--ok">
        <div class="stat__num">${activeWatches}</div>
        <div class="stat__label">활성 워치</div>
        <div class="stat__sub">&nbsp;</div>
      </div>
    `;

    chart.innerHTML = buckets.map((b, i) => {
      const h = Math.max(4, Math.round((b.count / maxCount) * 100));
      const dayOfWeek = new Date(now - (6 - i) * dayMs).getDay();
      const isToday = i === 6;
      const hit = b.hits > 0 ? '1' : '0';
      const title = `폴링 ${b.count}회${b.hits ? ` · 좌석 ${b.hits}회` : ''}`;
      return `<div class="stats-bar" data-today="${isToday ? '1' : '0'}" style="--h: ${h}%" title="${title}">
          <div class="stats-bar__fill" data-hit="${hit}"></div>
          <div class="stats-bar__label">${dayLabels[dayOfWeek]}</div>
        </div>`;
    }).join('');
  }

  _startCountdown() {
    const intervalEl = $('#poll-interval');
    const countdownEl = $('#poll-countdown');
    const suffixEl = $('#poll-count-suffix');
    if (!intervalEl || !countdownEl) return;
    const tick = () => {
      const s = this.config.settings || {};
      const mode = s.poll_interval_mode || 'fixed';
      const sourcePrefix = this.cronSource === 'cf' ? 'CF · ' : '';
      let label, remaining;
      const nextAt = this.state?.next_poll_at ? Date.parse(this.state.next_poll_at) : NaN;
      if (this.state?.urgent_cadence) {
        // A watch departs within two days: the worker switched itself to a
        // tighter randomized cadence and stored the rolled target.
        label = `${sourcePrefix}출발 임박 · 랜덤 10~15분`;
        remaining = Number.isFinite(nextAt)
          ? nextAt - Date.now()
          : nextTickEpoch(this.cronIntervalMin) - Date.now();
      } else if (mode === 'range' || mode === 'choices') {
        // Randomized cadence: the worker stores the rolled target as
        // state.next_poll_at, so the countdown reflects the real next poll.
        label = mode === 'range'
          ? `${sourcePrefix}랜덤 ${(s.poll_interval_range || []).join('~') || '?'}분`
          : `${sourcePrefix}랜덤 [${(s.poll_interval_choices || []).join(',')}]분`;
        remaining = Number.isFinite(nextAt)
          ? nextAt - Date.now()
          : nextTickEpoch(this.cronIntervalMin) - Date.now();
      } else {
        const userInterval = Number(s.poll_interval_min) || 0;
        const effective = Math.max(this.cronIntervalMin, userInterval);
        const userTag = userInterval > this.cronIntervalMin ? ` (제한)` : '';
        label = `${sourcePrefix}매 ${effective}분 자동${userTag}`;
        remaining = nextTickEpoch(effective) - Date.now();
      }
      intervalEl.textContent = label;
      // Hero shows a bare M:SS big number + a suffix line.
      if (remaining <= 0) {
        countdownEl.textContent = '확인 중';
        if (suffixEl) suffixEl.textContent = '';
      } else {
        const totalSec = Math.floor(remaining / 1000);
        const min = Math.floor(totalSec / 60);
        const sec = totalSec % 60;
        countdownEl.textContent = `${min}:${String(sec).padStart(2, '0')}`;
        if (suffixEl) suffixEl.textContent = '후 다음 폴링';
        if (totalSec === 0) setTimeout(() => this._loadRuns(), 60000);
      }
    };
    tick();
    if (this._countdownTimer) clearInterval(this._countdownTimer);
    this._countdownTimer = setInterval(tick, 1000);
  }

  _wireSettings() {
    const ensure = () => {
      if (!this.config.settings) this.config.settings = {};
      return this.config.settings;
    };
    const toggle = $('#notify-empty-toggle');
    if (toggle) {
      toggle.addEventListener('change', async () => {
        ensure().notify_empty_on_cron = toggle.checked;
        await this._save(`settings: notify_empty_on_cron = ${toggle.checked}`);
      });
    }
    const wait = $('#allow-waiting-toggle');
    if (wait) {
      wait.addEventListener('change', async () => {
        ensure().allow_waiting_list = wait.checked;
        await this._save(`settings: allow_waiting_list = ${wait.checked}`);
      });
    }
    const renotify = $('#renotify-toggle');
    if (renotify) {
      renotify.addEventListener('change', async () => {
        ensure().renotify_while_available = renotify.checked;
        await this._save(`settings: renotify_while_available = ${renotify.checked}`);
      });
    }
    const urgent = $('#urgent-poll-toggle');
    if (urgent) {
      urgent.addEventListener('change', async () => {
        ensure().urgent_poll_enabled = urgent.checked;
        await this._save(`settings: urgent_poll_enabled = ${urgent.checked}`);
      });
    }
    const loginPush = $('#login-push-toggle');
    if (loginPush) {
      loginPush.addEventListener('change', async () => {
        ensure().login_alert_pushover = loginPush.checked;
        await this._save(`settings: login_alert_pushover = ${loginPush.checked}`);
      });
    }
    // Poll interval: mode (fixed/range/choices) + per-mode inputs.
    // clampMin floors any non-zero entry at 10 min (anti-bot / server load).
    const clampMin = (n) => (Number.isFinite(n) && n > 0 ? Math.max(10, Math.round(n)) : 0);
    const modeSel = $('#poll-mode-select');
    if (modeSel) {
      modeSel.addEventListener('change', async () => {
        const mode = modeSel.value;
        this._applyPollMode(mode);
        ensure().poll_interval_mode = mode;
        await this._save(`settings: poll_interval_mode = ${mode}`);
        this._startCountdown();
      });
    }
    // Visible segmented control drives the hidden <select> so the persist
    // logic above runs unchanged.
    $$('.seg-opt[data-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!modeSel) return;
        modeSel.value = btn.dataset.mode;
        modeSel.dispatchEvent(new Event('change'));
      });
    });
    const fixed = $('#poll-fixed-input');
    if (fixed) {
      fixed.addEventListener('change', async () => {
        const v = clampMin(Number(fixed.value));
        fixed.value = v ? String(v) : '';
        ensure().poll_interval_min = v;
        await this._save(`settings: poll_interval_min = ${v}`);
        this._startCountdown();
      });
    }
    const rMin = $('#poll-range-min');
    const rMax = $('#poll-range-max');
    const persistRange = async () => {
      let lo = clampMin(Number(rMin?.value));
      let hi = clampMin(Number(rMax?.value));
      if (lo && hi && lo > hi) { const t = lo; lo = hi; hi = t; }
      if (rMin) rMin.value = lo ? String(lo) : '';
      if (rMax) rMax.value = hi ? String(hi) : '';
      ensure().poll_interval_range = (lo && hi) ? [lo, hi] : [];
      await this._save(`settings: poll_interval_range = [${lo || ''}, ${hi || ''}]`);
      this._startCountdown();
    };
    if (rMin) rMin.addEventListener('change', persistRange);
    if (rMax) rMax.addEventListener('change', persistRange);
    const choicesInput = $('#poll-choices-input');
    if (choicesInput) {
      choicesInput.addEventListener('change', async () => {
        const list = String(choicesInput.value)
          .split(',')
          .map(x => clampMin(Number(x.trim())))
          .filter(n => n >= 10);
        choicesInput.value = list.join(', ');
        ensure().poll_interval_choices = list;
        await this._save(`settings: poll_interval_choices = [${list.join(', ')}]`);
        this._startCountdown();
      });
    }
    const qs = $('#quiet-start');
    const qe = $('#quiet-end');
    const persistQuiet = async () => {
      const settings = ensure();
      settings.quiet_hours_start = qs?.value || '';
      settings.quiet_hours_end = qe?.value || '';
      await this._save(`settings: quiet_hours = ${settings.quiet_hours_start || '–'}..${settings.quiet_hours_end || '–'}`);
    };
    if (qs) qs.addEventListener('change', persistQuiet);
    if (qe) qe.addEventListener('change', persistQuiet);
  }
  _wireLogSheet() {
    const dialog = $('#log-sheet');
    $('#log-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  }
  async _showRunLogs(run) {
    const dialog = $('#log-sheet');
    const meta = $('#log-meta');
    const content = $('#log-content');
    const external = $('#log-external');
    external.href = run.url;
    const event = EVENT_LABELS[run.event] || run.event || '';
    const dur = run.status === 'completed' ? fmtDuration(run.started, run.finished) : '진행 중';
    const status = run.conclusion || run.status || '—';
    meta.textContent = `${fmtRunTime(run.started)} · ${event} · ${dur} · ${status}`;
    content.textContent = '로그 불러오는 중…';
    dialog.showModal();

    try {
      const jobs = await this.gh.getRunJobs(run.id);
      if (!jobs.length) {
        content.textContent = '실행 작업이 없습니다.';
        return;
      }
      const logs = await this.gh.getJobLogs(jobs[0].id);
      const watcher = extractWatcherStep(logs);
      const banner = isSkippedByInterval(watcher)
        ? '⏭️  폴링 간격 필터로 실제 조회를 건너뛴 실행입니다.\n     직전 실제 실행에서 좌석 결과를 확인하세요.\n\n'
        : '';
      content.textContent = banner + (watcher || '워커 로그가 비어 있습니다.');
      content.scrollTop = content.scrollHeight;
    } catch (e) {
      if (this._isAuthError(e)) {
        dialog.close();
        this._handleAuthFailure();
        return;
      }
      content.textContent = `로그 가져오기 실패 — ${e.message}\n\n우상단 ↗ 으로 GitHub Actions에서 직접 보세요.`;
    }
  }

  // ---- mutations ----

  async _toggle(id, active) {
    const w = this.config.watches.find(x => x.id === id);
    if (!w) return;
    w.active = active;
    await this._save(`toggle ${id} → ${active ? 'on' : 'off'}`);
    this._renderWatches();
  }

  async _delete(id) {
    if (!confirm(`이 워치를 삭제할까요?\n\n${id}`)) return;
    this.config.watches = this.config.watches.filter(w => w.id !== id);
    await this._save(`delete watch ${id}`);
    this._renderWatches();
  }

  async _create(watch) {
    this.config.watches.push(watch);
    await this._save(`add watch ${watch.id}`);
    this._renderWatches();
  }

  async _update(originalId, updated) {
    const idx = this.config.watches.findIndex(w => w.id === originalId);
    if (idx < 0) {
      this.config.watches.push(updated);
    } else {
      const existing = this.config.watches[idx];
      updated.id = existing.id;
      updated.active = existing.active;
      this.config.watches[idx] = updated;
    }
    await this._save(`edit watch ${originalId}`);
    this._renderWatches();
  }

  async _save(message) {
    // KV is last-write-wins, so there is no sha to reconcile. The Worker keeps
    // the previous few versions (/config/backups) in case a write goes wrong.
    try {
      await this.cf.putConfig(this.config);
    } catch (e) {
      this._toast(`저장 실패 — ${e.message}`);
    }
  }

  // ---- sheet (add / edit) ----

  _wireFab() {
    $('#fab-add').addEventListener('click', () => this._openSheet());
  }
  _wireCheckNow() {
    $('#check-now').addEventListener('click', () => this._checkNow());
  }
  async _checkNow() {
    const btn = $('#check-now');
    if (btn.disabled) return;
    const startedAt = Date.now();
    btn.disabled = true;
    btn.dataset.state = 'running';
    $('#poll-pulse').dataset.state = 'active';
    $('#last-run').textContent = '실행 중…';
    try {
      await this.gh.dispatchWorkflow('watch.yml');
      // workflow takes ~30–50s — poll CF state for last_run advancement
      let detected = false;
      for (let i = 0; i < 14 && !detected; i++) {
        await new Promise(r => setTimeout(r, 5000));
        try {
          const ns = await this.cf.getState();
          if (ns) {
            if (ns.last_run && new Date(ns.last_run).getTime() >= startedAt - 5000) {
              this.state = ns;
              detected = true;
            }
          }
        } catch { /* keep polling */ }
      }
      if (!detected) this._toast('확인 요청은 보냈는데 결과 반영이 느립니다 — 잠시 후 새로고침해 주세요.');
    } catch (e) {
      if (String(e.message).includes('403')) {
        this._toast('PAT에 Actions: Read and write 권한이 필요합니다. 설정에서 토큰을 다시 발급해 주세요.');
      } else if (this._isAuthError(e)) {
        this._handleAuthFailure();
        return;
      } else {
        this._toast(`확인 실패 — ${e.message}`);
      }
    } finally {
      btn.disabled = false;
      btn.dataset.state = 'idle';
      this._renderHeader();
      this._renderWatches();
    }
  }
  _wireSheet() {
    const sheet = $('#sheet');
    const form = $('#watch-form');
    const trainGroup = $('#train-type-group');
    this._picker = this._picker || stationPicker();

    const setStation = (which, value) => {
      const input = form.querySelector(`input[name="${which}"]`);
      const btn = $(which === 'from' ? '#from-btn' : '#to-btn');
      input.value = value || '';
      btn.textContent = value || (which === 'from' ? '출발역' : '도착역');
      btn.dataset.empty = value ? '0' : '1';
    };
    this._setStation = setStation;

    const currentProvider = () => 'korail';

    for (const which of ['from', 'to']) {
      $(which === 'from' ? '#from-btn' : '#to-btn').addEventListener('click', () => {
        const other = form.querySelector(
          `input[name="${which === 'from' ? 'to' : 'from'}"]`).value;
        this._picker.open(currentProvider(), which, other, (value, isRoute) => {
          if (isRoute) {
            const [f, to] = value.split('|');
            setStation('from', f);
            setStation('to', to);
          } else {
            setStation(which, value);
          }
        });
      });
    }

    $('#swap-stations').addEventListener('click', () => {
      const f = form.querySelector('input[name="from"]').value;
      const to = form.querySelector('input[name="to"]').value;
      setStation('from', to);
      setStation('to', f);
    });

    $('#sheet-close').addEventListener('click', () => sheet.close());
    $('#sheet-cancel').addEventListener('click', () => sheet.close());
    sheet.addEventListener('click', e => {
      if (e.target === sheet) sheet.close();
    });

    form.addEventListener('submit', async e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        const watch = formToWatch(fd, e.target);
        if (!watch.from || !watch.to) throw new Error('출발역과 도착역을 선택하세요');
        if (watch.from === watch.to) throw new Error('출발역과 도착역이 같습니다');
        if (!watch.train_types.length) throw new Error('열차 종류를 하나 이상 선택하세요');
        if (watch.time_min > watch.time_max) throw new Error('최저 시간이 최대 시간보다 늦습니다');
        $('#sheet-error').hidden = true;
        const editingId = this._editingWatchId;
        sheet.close();
        rememberRoute(watch.provider, watch.from, watch.to);
        if (editingId) {
          await this._update(editingId, watch);
        } else {
          await this._create(watch);
        }
      } catch (err) {
        const errEl = $('#sheet-error');
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    });

    fillTrainTypeChips('korail', trainGroup);
  }
  _openSheet(watchId = null) {
    const sheet = $('#sheet');
    const form = $('#watch-form');
    form.reset();
    this._editingWatchId = watchId || null;
    const editing = watchId ? this.config.watches.find(w => w.id === watchId) : null;
    fillTrainTypeChips('korail', $('#train-type-group'));
    this._setStation('from', editing?.from || '');
    this._setStation('to', editing?.to || '');
    if (editing) {
      form.querySelector('input[name="date"]').value = editing.date;
      form.querySelector('input[name="time_min"]').value = editing.time_min;
      form.querySelector('input[name="time_max"]').value = editing.time_max;
      form.querySelector('input[name="adult"]').value = editing.passengers?.adult ?? 1;
      form.querySelector('input[name="child"]').value = editing.passengers?.child ?? 0;
      form.querySelector('input[name="senior"]').value = editing.passengers?.senior ?? 0;
      const seatRadio = form.querySelector(`input[name="seat_class"][value="${editing.seat_class}"]`);
      if (seatRadio) seatRadio.checked = true;
      const editTypes = editing.train_types || [];
      form.querySelectorAll('input[name="train_type"]').forEach(c => {
        c.checked = editTypes.includes(c.value);
      });
      const autoToggle = form.querySelector('input[name="auto_reserve"]');
      if (autoToggle) autoToggle.checked = !!editing.auto_reserve;
    }
    $('#sheet-title').textContent = editing ? '워치 수정' : '새 워치';
    $('#sheet-error').hidden = true;
    sheet.showModal();
  }

  // alert() blocks the page and reads as a system-level failure. Most of what
  // lands here is transient (a cold-start network blip, a save retry), so it
  // gets a dismissible strip instead of a modal the user must acknowledge.
  _toast(msg) {
    console.warn(msg);
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.dataset.show = '1';
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { el.dataset.show = '0'; }, 4500);
  }
}

// ----- setup screen ---------------------------------------------------------

function renderSetup(onSubmit) {
  const root = $('#app');
  root.innerHTML = '';
  root.appendChild(tpl('tpl-setup'));
  $('#setup-form').addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const repo = String(fd.get('repo')).trim();
    const pat = String(fd.get('pat')).trim();
    const appToken = String(fd.get('app_token')).trim();
    const errEl = $('#setup-error');
    errEl.hidden = true;
    // Probe both stores separately so the error names the one that failed.
    try {
      await new GitHub({ repo, pat }).pingAuth();
    } catch (err) {
      errEl.textContent = `GitHub 연결 실패 — ${err.message}. PAT 권한과 repo 이름을 확인해 주세요.`;
      errEl.hidden = false;
      return;
    }
    const meta = document.querySelector('meta[name="cf-worker-url"]');
    try {
      await new CFStore({ baseUrl: meta?.content || '', token: appToken }).ping();
    } catch (err) {
      errEl.textContent = `앱 토큰 확인 실패 — ${err.message}. Worker의 APP_TOKEN과 같은 값인지 확인해 주세요.`;
      errEl.hidden = false;
      return;
    }
    saveCreds({ repo, pat, appToken });
    onSubmit({ repo, pat, appToken });
  });
}

// ----- service worker -------------------------------------------------------

async function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    // Force an update check on launch and whenever the app returns to the
    // foreground, so a new SW (and shell) is picked up promptly on reopen.
    reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data?.type !== 'sw-updated') return;
      // Only reload if the user isn't mid-interaction with a dialog.
      const open = document.querySelector('dialog[open]');
      if (!open) location.reload();
    });
  } catch (e) {
    console.warn('SW registration failed', e);
  }
}

// ----- zoom lock ------------------------------------------------------------

// Native apps don't rubber-band their whole UI under two fingers, and a
// half-zoomed fixed layout (tabbar, FAB, sheets) just looks broken.  The
// viewport meta covers standalone WebKit; Safari's browser mode ignores
// user-scalable, so block the gestures directly there.  Single-finger
// scrolling is untouched — only multi-touch and the iOS gesture* events go.
function lockZoom() {
  const block = e => e.preventDefault();
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(type => {
    document.addEventListener(type, block, { passive: false });
  });
  document.addEventListener('touchmove', e => {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });
}

// ----- bootstrap ------------------------------------------------------------

async function boot() {
  applyTheme(loadTheme());
  lockZoom();
  registerSW();
  const creds = loadCreds();
  if (!creds) {
    renderSetup(creds => new App(creds).start());
    return;
  }
  await new App(creds).start();
}

document.addEventListener('DOMContentLoaded', boot);

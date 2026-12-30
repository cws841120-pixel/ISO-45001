// 본사 ISO 45001 운영 프로그램 (포스코인터내셔널 안전기획실, 웹 버전)
// Supabase가 연결되어 있으면(/api/records) 모든 사용자가 같은 데이터를 공유하고,
// 연결이 없으면 이 브라우저의 localStorage에만 저장합니다.
(function () {
  "use strict";

  const KEY = "p-audit-iso45001-v1";
  const $main = document.getElementById("main");

  // ---------- 날짜 ----------
  const pad = (n) => String(n).padStart(2, "0");
  const iso = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  const today = () => iso(new Date());
  const addDays = (s, n) => { const d = new Date(s + "T00:00:00"); d.setDate(d.getDate() + n); return iso(d); };
  const diffDays = (a, b) => Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);
  const mmdd = (s) => (s ? s.slice(5).replace("-", "/") : "—");
  const WD = "일월화수목금토";

  // ---------- 저장 ----------
  function fresh() {
    const s = JSON.parse(JSON.stringify(window.SEED));
    s.nc.forEach((r) => { if (r.due === "__TODAY+14__") r.due = addDays(today(), 14); });
    s.savedAt = "";
    return s;
  }
  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && s.prep && s.evid && s.qa && s.nc) return s;
      }
    } catch (e) { /* 저장소를 쓸 수 없는 환경 */ }
    return fresh();
  }
  let S = load();
  let storageOk = true;
  function save() {
    S.savedAt = new Date().toISOString();
    try { localStorage.setItem(KEY, JSON.stringify(S)); localStorage.setItem(VERS_KEY, JSON.stringify(vers)); storageOk = true; }
    catch (e) { storageOk = false; if (cloud.mode === "local") toast("이 브라우저에서는 저장할 수 없습니다. 백업 파일로 내려받아 두세요."); }
  }

  // ---------- Supabase 공유 저장소 ----------
  // mode: "checking" | "cloud"(공유) | "local"(브라우저 저장) | "error"(연결 실패, 브라우저에 임시 저장)
  const CODE_KEY = KEY + "-code", ME_KEY = KEY + "-me", QUEUE_KEY = KEY + "-pending", VERS_KEY = KEY + "-versions";
  const cloud = { mode: "checking", code: "", lastSync: null };
  try { cloud.code = localStorage.getItem(CODE_KEY) || ""; } catch (e) { /* noop */ }
  try { const me = localStorage.getItem(ME_KEY); if (me != null) S.settings.me = me; } catch (e) { /* noop */ }
  const COLS = ["prep", "evid", "qa", "nc"];
  const sharedSettings = () => { const o = Object.assign({}, S.settings); delete o.me; return o; };
  function allRows() {
    const rows = [];
    COLS.forEach((k) => S[k].forEach((r) => rows.push({ kind: k, id: r.id, data: r })));
    rows.push({ kind: "settings", id: 0, data: sharedSettings() });
    return rows;
  }
  async function api(method, opts) {
    // 응답이 없는 연결 때문에 뒤의 전송이 계속 막히지 않도록 30초에서 끊습니다.
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 30000);
    try { return await request(method, opts, ac.signal); } finally { clearTimeout(timer); }
  }
  async function request(method, opts, signal) {
    const r = await fetch("/api/records" + ((opts && opts.query) || ""), {
      method, signal, cache: "no-store",
      headers: Object.assign({ "x-app-code": cloud.code }, opts && opts.body ? { "Content-Type": "application/json" } : {}),
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let j = null; try { j = await r.json(); } catch (e) { /* 비 JSON 응답 */ }
    return { status: r.status, j };
  }
  function applyRows(rows) {
    const me = S.settings.me;
    const next = { groups: S.groups, prep: [], evid: [], qa: [], nc: [], settings: { auditDate: "", cb: "", me: "", scope: "" }, savedAt: "" };
    vers = {};
    rows.forEach((row) => {
      vers[row.kind + ":" + row.id] = row.updated_at;
      if (row.kind === "settings") Object.assign(next.settings, row.data);
      else if (next[row.kind]) next[row.kind].push(Object.assign({}, row.data, { id: Number(row.id) }));
      if (row.updated_at && row.updated_at > next.savedAt) next.savedAt = row.updated_at;
    });
    COLS.forEach((k) => next[k].sort((a, b) => a.id - b.id));
    next.settings.me = me;
    S = next;
  }

  // ---------- 미전송 보관함 ----------
  // 수정·삭제는 먼저 보관함(localStorage)에 넣고, 서버가 받았다고 답한 뒤에만 뺍니다.
  // 항목: { kind, id, op: "upsert"|"delete", data, base, orig, sent, conflict, t }
  //   base = 고치기 전에 본 서버 버전(updated_at, 새 항목은 null), orig = 고치기 전 내용, sent = 마지막으로 보낸 내용
  //   conflict = { data, version } 그사이 다른 사람이 바꾼 서버 내용. 사용자가 고를 때까지 보내지 않습니다.
  let Q = {}, queueOk = true, vers = {}, seq = 0;
  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  // jsonb 는 키 순서를 바꾸므로 순서와 관계없이 비교합니다.
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, n) => { o[n] = x[n]; return o; }, {}) : x));
  const same = (a, b) => a != null && b != null && canon(a) === canon(b);
  const stampId = () => Date.now() + "-" + ++seq + "-" + Math.random().toString(36).slice(2);
  const pendingKeys = () => Object.keys(Q);
  // 한 번이라도 공유 저장소와 연결된 브라우저는 서버 설정이 잠시 빠져도 수정 내용을 보관합니다.
  const tracked = () => cloud.mode !== "local" || Object.keys(vers).length > 0;
  function loadQueue() {
    if (!queueOk) return; // 저장이 막힌 브라우저에서는 메모리에 있는 것이 최신입니다.
    try { Q = JSON.parse(localStorage.getItem(QUEUE_KEY) || "{}") || {}; } catch (e) { /* 메모리 값 유지 */ }
  }
  // 같은 브라우저의 다른 탭이 넣은 항목을 지우지 않도록 매번 다시 읽고 고칩니다.
  function mutate(fn) {
    loadQueue(); fn(Q);
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(Q)); queueOk = true; } catch (e) { queueOk = false; }
  }
  function put(q, kind, id, op, data, base, orig) {
    const k = kind + ":" + id, old = q[k];
    if (!old && op === "upsert" && base != null && same(data, orig)) return; // 바뀐 것이 없음
    if (old && op === "delete" && old.op === "upsert" && old.base == null && !old.sent && !old.conflict) { delete q[k]; return; } // 보낸 적 없는 새 항목
    q[k] = old ? Object.assign({}, old, { op, data: clone(data), t: stampId() })
      : { kind, id, op, data: clone(data), base: base == null ? null : base, orig: clone(orig), t: stampId() };
  }
  // 보관 중인 내용을 화면 데이터에 다시 얹습니다.
  function overlay() {
    pendingKeys().forEach((k) => {
      const e = Q[k];
      const show = e.op === "upsert" ? e.data : e.conflict && e.conflict.data;
      if (e.kind === "settings") Object.assign(S.settings, e.data);
      else setRecord(e.kind, e.id, show);
    });
  }
  function setRecord(kind, id, data) {
    const i = S[kind].findIndex((r) => r.id === id);
    if (!data) { if (i >= 0) S[kind].splice(i, 1); return; }
    const rec = Object.assign({}, clone(data), { id });
    if (i >= 0) S[kind][i] = rec; else S[kind].push(rec);
  }
  // 서버에서 막 읽은 내용과 보관함을 맞춰 보고, 이미 반영된 것은 빼고 겹친 것은 충돌로 표시합니다.
  function reconcile(rows) {
    const server = {};
    rows.forEach((r) => { server[r.kind + ":" + r.id] = r; });
    mutate((q) => Object.keys(q).forEach((k) => {
      const e = q[k], row = server[k];
      if (!row) {
        if (e.op === "delete") delete q[k];
        else if (e.base == null) delete e.conflict;
        else e.conflict = { data: null, version: null };
      } else if (e.op === "upsert" && same(row.data, e.data)) delete q[k];
      else if (row.updated_at === e.base) delete e.conflict;
      // 응답만 못 받은 내 저장이거나, 서버 내용이 내가 고치기 전에 본 것과 같으면 충돌이 아닙니다.
      else if (same(row.data, e.sent) || same(row.data, e.orig)) { e.base = row.updated_at; delete e.conflict; }
      else e.conflict = { data: row.data, version: row.updated_at };
    }));
    overlay();
  }

  // 읽기와 쓰기가 엇갈려 옛 내용이 화면에 돌아오지 않도록 서버 요청은 한 줄로 세웁니다.
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch((e) => console.error(e)); return p; };

  async function pull() {
    const first = cloud.mode === "checking";
    let res;
    try { res = await api("GET"); } catch (e) { res = { status: 0 }; }
    if (res.status === 200 && res.j && !res.j.rows.length) {
      // 처음 연결: 지금 이 브라우저의 데이터(없으면 기본 항목)를 공유 저장소에 올립니다.
      // 동시에 처음 연결한 사람이 있으면 먼저 올라간 내용을 지우지 않습니다.
      try {
        const up = await api("POST", { body: { rows: allRows(), init: true } });
        if (up.status !== 200) throw new Error(up.status);
        res = await api("GET");
        if (res.status === 200) toast("공유 저장소를 만들고 현재 데이터를 올렸습니다.");
      } catch (e) { res = { status: 0 }; }
    }
    if (res.status === 200 && res.j) {
      applyRows(res.j.rows); reconcile(res.j.rows);
      cloud.mode = "cloud"; cloud.lastSync = new Date(); save(); return true;
    }
    if (res.status === 401) {
      const c = window.prompt(cloud.code ? "접속 코드가 맞지 않습니다. 다시 입력하세요." : "공유 데이터에 접속하려면 접속 코드를 입력하세요.");
      if (c) { cloud.code = c.trim(); try { localStorage.setItem(CODE_KEY, cloud.code); } catch (e) { /* noop */ } return pull(); }
      cloud.mode = "error"; return false;
    }
    // 404(서버 함수 없음, 로컬 실행) · 503 not_configured(Supabase 미설정) → 브라우저 저장 모드. 그 밖의 503은 일시 장애입니다.
    const local = res.status === 404 || (res.status === 503 && res.j && res.j.error === "not_configured");
    if (first && local) {
      cloud.mode = "local";
      if (!tracked()) mutate((q) => Object.keys(q).forEach((k) => delete q[k])); // 공유한 적이 없으면 보낼 곳도 없습니다.
    } else cloud.mode = "error";
    return false;
  }

  // 보관함을 서버로 보냅니다. "ok" | "conflict"(다시 읽어야 함) | "error"
  async function flush() {
    const tried = new Set();
    let conflict = false;
    loadQueue();
    for (;;) {
      const batch = pendingKeys().map((k) => Q[k]).filter((e) => !e.conflict && !tried.has(e.t)).slice(0, 20).map(clone);
      if (!batch.length) { save(); return conflict ? "conflict" : "ok"; }
      batch.forEach((e) => tried.add(e.t));
      const ups = batch.filter((e) => e.op === "upsert");
      mutate((q) => ups.forEach((e) => { const cur = q[e.kind + ":" + e.id]; if (cur) cur.sent = e.data; }));
      try {
        if (ups.length) {
          const res = await api("POST", { body: { rows: ups.map((e) => ({ kind: e.kind, id: e.id, data: e.data, base: e.base })) } });
          if (res.status !== 200) throw new Error(res.status);
          ups.forEach((e, i) => { const r = res.j.results[i]; if (r.ok) sent(e, r.version); else conflict = true; });
        }
        for (const e of batch.filter((x) => x.op === "delete")) {
          if (e.base == null) { conflict = true; continue; } // 서버 버전을 아직 모르므로 먼저 읽습니다.
          const res = await api("DELETE", { query: "?kind=" + e.kind + "&id=" + e.id + "&base=" + encodeURIComponent(e.base) });
          if (res.status === 200) sent(e, null);
          else if (res.status === 409) conflict = true;
          else throw new Error(res.status);
        }
        cloud.lastSync = new Date();
      } catch (e) { cloud.mode = "error"; save(); return "error"; }
    }
  }
  function sent(e, version) {
    const k = e.kind + ":" + e.id;
    if (version) vers[k] = version; else delete vers[k];
    mutate((q) => {
      const cur = q[k];
      if (!cur) return;
      if (cur.t === e.t) delete q[k];
      else cur.base = version; // 보내는 동안 또 고친 경우: 방금 저장한 버전 위에 이어서 보냅니다.
    });
    if (ui.form && ui.form.k === k) ui.form.base = version;
  }
  function sync(wantPull) {
    return serial(async () => {
      if (cloud.mode === "local") return false;
      for (let i = 0, read = wantPull || cloud.mode !== "cloud"; i < 3; i++, read = true) {
        if (read && !(await pull())) return false;
        const r = await flush();
        if (r !== "conflict") return r === "ok";
      }
      return true;
    });
  }
  const refresh = () => sync(true).then(() => { if (!isEditing()) render(); else renderSide(); });

  // 저장·삭제 뒤에 부릅니다. 서버가 받았을 때만 완료 문구를 띄웁니다.
  const heldMsg = () => (queueOk ? "아직 전송되지 않았습니다. 이 브라우저에 보관했다가 연결되면 자동으로 보냅니다." : "아직 전송되지 않았고 이 브라우저에 보관할 수도 없습니다. 전송될 때까지 창을 닫지 마세요.");
  async function commit(k, okMsg) {
    if (cloud.mode === "local") return toast(okMsg);
    if (cloud.mode !== "cloud") toast(heldMsg());
    await sync(false);
    const e = cloud.mode === "local" ? null : Q[k];
    toast(!e ? okMsg : e.conflict ? "다른 사람이 먼저 바꾼 항목이라 저장하지 않았습니다. 충돌 내용을 확인하세요." : heldMsg());
    if (!isEditing()) render(); else renderSide();
  }
  // 충돌에서 내 내용을 고른 경우: 화면에 보여 준 상대 버전 위에만 저장합니다(그 뒤 또 바뀌었으면 다시 충돌).
  function acceptBase(k, seen) {
    mutate((q) => { const e = q[k]; if (e && e.conflict) { e.base = seen.version; e.orig = seen.data; e.t = stampId(); delete e.sent; delete e.conflict; } });
  }
  function takeTheirs(k) {
    const e = Q[k];
    if (!e || !e.conflict) return;
    const c = e.conflict;
    mutate((q) => { delete q[k]; });
    if (e.kind === "settings") Object.assign(S.settings, c.data || {});
    else setRecord(e.kind, e.id, c.data);
    if (c.version) vers[k] = c.version; else delete vers[k];
    save(); toast("다른 사람이 저장한 내용으로 바꿨습니다."); render();
  }
  try { vers = JSON.parse(localStorage.getItem(VERS_KEY) || "{}") || {}; } catch (e) { /* noop */ }
  loadQueue(); overlay();
  const isEditing = () => ui.mode === "new" || ui.dirty || !!(document.activeElement && document.activeElement.closest && document.activeElement.closest(".detail,.set"));

  // ---------- 공통 ----------
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const PILL = {
    "완료": "green", "보유": "green", "준비완료": "green", "검증완료": "green",
    "진행중": "amber", "보완필요": "amber", "조치중": "amber",
    "미착수": "red", "없음": "red", "미준비": "red",
    "조치완료": "blue", "해당없음": "gray",
  };
  const pill = (s) => `<span class="pill p-${PILL[s] || "gray"}">${esc(s)}</span>`;
  const GRADE = { "중부적합": "red", "경부적합": "orange", "관찰사항": "teal", "개선권고": "violet", "개선기회": "blue" };
  const isOFI = (r) => r.grade === "개선기회";
  const tag = (g) => `<span class="tag t-${GRADE[g] || "teal"}">${esc(g)}</span>`;
  const grpOf = (c) => (c && c !== "-" ? String(c).split(".")[0] : "-");
  // 공유 모드에서는 여러 사람이 동시에 등록해도 겹치지 않도록 시각 기반 번호를 씁니다.
  const nextId = (arr) => (tracked() ? Date.now() * 100 + Math.floor(Math.random() * 100) : arr.reduce((m, r) => Math.max(m, r.id), 0) + 1);
  let toastT;
  function toast(msg) {
    const t = document.getElementById("toast");
    t.textContent = msg; t.classList.add("on");
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 2200);
  }

  // ---------- 지표 ----------
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  function stats() {
    const prepAll = S.prep.filter((r) => r.status !== "해당없음");
    const prepDone = prepAll.filter((r) => r.status === "완료").length;
    const t = today();
    const ncAllOpen = S.nc.filter((r) => r.status !== "검증완료");
    const ncOpen = ncAllOpen.filter((r) => !isOFI(r));
    return {
      prepPct: pct(prepDone, prepAll.length), prepDone, prepTotal: prepAll.length,
      prepFreqLeft: prepAll.filter((r) => r.freq && r.status !== "완료").length,
      evidPct: pct(S.evid.filter((r) => r.status === "보유").length, S.evid.length),
      evidHave: S.evid.filter((r) => r.status === "보유").length,
      evidFix: S.evid.filter((r) => r.status === "보완필요").length,
      evidNone: S.evid.filter((r) => r.status === "없음").length,
      evidOld: S.evid.filter((r) => r.revised && diffDays(r.revised, t) > 365).length,
      qaPct: pct(S.qa.filter((r) => r.status === "준비완료").length, S.qa.length),
      qaDone: S.qa.filter((r) => r.status === "준비완료").length,
      qaNoOwner: S.qa.filter((r) => !r.owner).length,
      ncOpen: ncOpen.length,
      ncLate: ncAllOpen.filter((r) => r.due && r.due < t).length,
      ofiOpen: ncAllOpen.length - ncOpen.length,
      ofiTotal: S.nc.filter(isOFI).length,
    };
  }
  function ring(p, color) {
    const size = 84, w = 10, r = (size - w) / 2, c = 2 * Math.PI * r;
    return `<svg width="${size}" height="${size}" style="flex:none"><circle cx="42" cy="42" r="${r}" fill="none" stroke="#E8ECF3" stroke-width="${w}"/>` +
      `<circle cx="42" cy="42" r="${r}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-dasharray="${(c * p / 100).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 42 42)"/>` +
      `<text x="50%" y="54%" text-anchor="middle" font-size="17" font-weight="700" fill="#0F1E36">${p}%</text></svg>`;
  }

  // ---------- 화면 정의 ----------
  const NAV = [
    ["home", "▦", "준비 현황"], ["prep", "☑", "조항별 체크리스트"], ["evid", "🗂", "증빙문서 대장"],
    ["qa", "💬", "예상질문"], ["nc", "⚠", "부적합·시정조치"], ["brief", "📋", "심사 당일 요약"],
  ];
  const GROUP_OPTS = () => [["", "전체 조항"]].concat(S.groups.map((g) => [g.code, g.code + ". " + g.name]), [["-", "기타"]]);

  const LISTS = {
    prep: {
      title: "조항별 체크리스트", unit: "건", newLabel: "준비항목",
      sub: () => `준비항목 ${S.prep.length}건 · 완료 ${S.prep.filter((r) => r.status === "완료").length}건 · ★ 표시는 사후심사 빈출 항목`,
      filters: [
        { k: "grp", opts: GROUP_OPTS },
        { k: "status", opts: () => [["", "전체 상태"], "미착수", "진행중", "완료", "해당없음"] },
        { k: "freq", opts: () => [["", "전체 항목"], ["y", "빈출 항목만"]], test: (r, v) => !v || r.freq },
      ],
      search: ["title", "clause", "owner"], searchHint: "항목·조항·담당 검색",
      row: (r) => `<div class="rc">${esc(r.clause)}${r.freq ? "<small>★ 빈출</small>" : ""}</div>` +
        `<div class="rb"><div class="rt">${esc(r.title)}</div><div class="rm ${r.due && r.due < today() && r.status !== "완료" ? "late" : ""}">${esc(r.owner || "담당 미정")} · 마감 ${mmdd(r.due)}</div></div>${pill(r.status)}`,
      head: (r) => `조항 ${esc(r.clause)}${r.freq ? " ★ 사후심사 빈출" : ""}`,
      layout: [
        [{ k: "title", label: "항목명" }],
        [{ k: "clause", label: "조항" }, { k: "status", label: "상태", opts: ["미착수", "진행중", "완료", "해당없음"] }],
        [{ k: "owner", label: "담당" }, { k: "due", label: "마감일", type: "date" }],
        [{ k: "memo", label: "메모", type: "area" }],
        [{ k: "freq", label: "빈출 항목", type: "bool" }],
      ],
      blank: () => ({ clause: "", title: "", freq: false, status: "미착수", owner: S.settings.me || "", due: "", memo: "" }),
    },
    evid: {
      title: "증빙문서 대장", unit: "건", newLabel: "증빙",
      sub: () => { const s = stats(); return `증빙 ${S.evid.length}건 · 보유 ${s.evidHave} · 보완필요 ${s.evidFix} · 없음 ${s.evidNone}`; },
      filters: [
        { k: "grp", opts: GROUP_OPTS },
        { k: "status", opts: () => [["", "전체 상태"], "없음", "보완필요", "보유"] },
      ],
      search: ["doc", "clause", "owner"], searchHint: "문서명·조항·담당 검색",
      row: (r) => { const old = r.revised && diffDays(r.revised, today()) > 365;
        return `<div class="rc">${esc(r.clause)}<small style="color:${r.keep === "유지" ? "var(--blue)" : "var(--violet)"}">${esc(r.keep)}</small></div>` +
          `<div class="rb"><div class="rt">${esc(r.doc)}</div><div class="rm">${esc(r.owner || "담당 미정")} · 개정 ${esc(r.revised || "—")}${old ? ' <span style="color:var(--red)">⚠ 1년 경과</span>' : ""}</div></div>${pill(r.status)}`; },
      head: (r) => `조항 ${esc(r.clause)} · 문서화 정보 ${esc(r.keep)}`,
      layout: [
        [{ k: "doc", label: "문서명" }],
        [{ k: "clause", label: "조항" }, { k: "keep", label: "구분", opts: ["유지", "보유"] }],
        [{ k: "status", label: "확보 상태", opts: ["없음", "보완필요", "보유"] }, { k: "revised", label: "최종 개정", type: "date" }],
        [{ k: "owner", label: "담당" }],
        [{ k: "location", label: "보관 위치", type: "url" }],
        [{ k: "memo", label: "메모", type: "area" }],
      ],
      warn: (r) => (r.revised && diffDays(r.revised, today()) > 365 ? "⚠ 최종 개정 후 1년이 지났습니다. 최신본인지 확인하세요." : ""),
      blank: () => ({ clause: "", doc: "", keep: "보유", status: "없음", location: "", owner: S.settings.me || "", revised: "", memo: "" }),
    },
    qa: {
      title: "예상질문", unit: "문항", newLabel: "질문",
      sub: () => `예상질문 ${S.qa.length}문항 · 답변 준비완료 ${S.qa.filter((r) => r.status === "준비완료").length}문항`,
      filters: [
        { k: "grp", opts: GROUP_OPTS },
        { k: "status", opts: () => [["", "전체 상태"], "미준비", "준비완료"] },
      ],
      search: ["question", "clause", "owner", "answer"], searchHint: "질문·조항 검색",
      row: (r) => `<div class="rc">${esc(r.clause)}</div><div class="rb"><div class="rt">${esc(r.question)}</div><div class="rm">답변자 ${esc(r.owner || "미정")}</div></div>${pill(r.status)}`,
      head: (r) => `조항 ${esc(r.clause)}`,
      layout: [
        [{ k: "question", label: "질문", type: "area" }],
        [{ k: "clause", label: "조항" }, { k: "status", label: "상태", opts: ["미준비", "준비완료"] }],
        [{ k: "owner", label: "답변자" }],
        [{ k: "answer", label: "답변 골자", type: "area", tall: true }],
      ],
      blank: () => ({ clause: "", question: "", answer: "", status: "미준비", owner: "" }),
    },
    nc: {
      title: "부적합·시정조치", unit: "건", newLabel: "지적사항",
      sub: () => { const s = stats(); return `사후심사는 직전 심사 지적사항의 조치 완료 확인부터 시작합니다 · 미종결 부적합 ${s.ncOpen}건 · <span style="color:var(--blue);font-weight:700">개선기회 ${s.ofiOpen}건</span>`; },
      filters: [
        { k: "status", opts: () => [["", "전체 상태"], "조치중", "조치완료", "검증완료"] },
        { k: "source", opts: () => [["", "전체 출처"], "직전 심사", "내부심사", "자체 발견"] },
        { k: "grade", opts: () => [["", "전체 등급"], ["__nc", "부적합만"], "개선기회", "중부적합", "경부적합", "관찰사항", "개선권고"],
          test: (r, v) => !v || (v === "__nc" ? !isOFI(r) : r.grade === v) },
      ],
      search: ["description", "clause", "owner"], searchHint: "내용·조항·담당 검색",
      row: (r) => { const late = r.status !== "검증완료" && r.due && r.due < today();
        return `<div class="rc">${tag(r.grade)}<small style="color:var(--mute);font-weight:400">조항 ${esc(r.clause)}</small></div>` +
          `<div class="rb"><div class="rt">${esc(r.description)}</div><div class="rm ${late ? "late" : ""}">${esc(r.source)} · ${esc(r.owner || "담당 미정")} · 기한 ${esc(r.due || "—")}${late ? " (초과)" : ""}</div></div>${pill(r.status)}`; },
      head: () => "지적사항 상세",
      layout: [
        [{ k: "source", label: "출처", opts: ["직전 심사", "내부심사", "자체 발견"] }, { k: "grade", label: "등급", opts: ["중부적합", "경부적합", "관찰사항", "개선기회", "개선권고"] }],
        [{ k: "clause", label: "조항" }, { k: "status", label: "상태", opts: ["조치중", "조치완료", "검증완료"] }],
        [{ k: "description", label: "지적 내용", type: "area" }],
        [{ k: "cause", label: "근본 원인", type: "area" }],
        [{ k: "action", label: "시정조치", type: "area" }],
        [{ k: "owner", label: "담당" }, { k: "due", label: "완료 기한", type: "date" }],
      ],
      blank: () => ({ source: "자체 발견", grade: "경부적합", clause: "", status: "조치중", description: "", cause: "", action: "", owner: S.settings.me || "", due: "" }),
    },
  };

  // ---------- 상태 ----------
  const ui = { screen: "home", sel: {}, mode: "", filt: {}, homeMine: false, form: null, dirty: false };
  NAV.forEach(([k]) => { ui.filt[k] = {}; });

  function go(screen, opts) {
    ui.screen = screen; ui.mode = "";
    if (opts && opts.sel != null) ui.sel[screen] = opts.sel;
    if (opts && opts.grp != null) ui.filt[screen] = { grp: opts.grp };
    if (location.hash !== "#" + screen) history.replaceState(null, "", "#" + screen);
    render();
    window.scrollTo(0, 0);
  }

  // ---------- 렌더 ----------
  function renderSide() {
    document.getElementById("nav").innerHTML = NAV.map(([k, ic, t]) =>
      `<button class="nav ${ui.screen === k ? "on" : ""}" data-go="${k}"><span class="ic">${ic}</span>${t}</button>`).join("");
    const st = S.settings, d = st.auditDate;
    let dday = "미정", line = "심사일을 설정하세요";
    if (d) {
      const n = diffDays(today(), d);
      dday = n > 0 ? "D-" + n : n === 0 ? "D-DAY" : "D+" + -n;
      line = d + " (" + WD[new Date(d + "T00:00:00").getDay()] + ")" + (st.cb ? " · " + st.cb : "");
    }
    const SYNC = { checking: ["연결 확인 중…", "#9FB3D1"], cloud: ["● 공유 저장소 연결됨", "#4ADE80"], local: ["● 이 브라우저에만 저장", "#FBBF24"], error: ["● 공유 저장소 연결 끊김", "#F87171"] }[cloud.mode];
    document.getElementById("aud").innerHTML = `<div class="a1">심사 예정일</div><div class="a2">${dday}</div><div class="a3">${esc(line)}</div>` +
      `<div class="a3" style="margin-top:8px;color:${SYNC[1]}" title="${cloud.lastSync ? "마지막 동기화 " + cloud.lastSync.toLocaleTimeString("ko-KR") : ""}">${SYNC[0]}</div>`;
    renderSync();
  }

  // 화면 맨 위의 미전송·충돌 안내
  function renderSync() {
    const bar = document.getElementById("syncbar");
    if (!bar) return;
    const all = cloud.mode === "local" ? [] : pendingKeys().map((k) => Q[k]);
    const bad = all.filter((e) => e.conflict), wait = all.filter((e) => !e.conflict), dels = wait.filter((e) => e.op === "delete").length;
    const name = (e) => { const d = e.data || e.orig || {}; return e.kind === "settings" ? "심사 정보 설정" : d.title || d.doc || d.question || d.description || "항목"; };
    bar.innerHTML = (wait.length ? `<div class="alert"><b>미전송 ${wait.length}건</b>${dels ? ` (삭제 ${dels}건 포함)` : ""} ${cloud.mode === "cloud" ? "공유 저장소로 보내는 중입니다." : esc(heldMsg())}</div>` : "") +
      (bad.length ? `<div class="alert bad"><b>충돌 ${bad.length}건</b> 다른 사람이 먼저 바꾼 항목입니다. 눌러서 어느 내용을 쓸지 고르세요.<div class="toolbar">` +
        bad.map((e) => `<button class="btn sm" ${e.kind === "settings" ? 'data-go="brief"' : `data-open="${e.kind}:${e.id}"`}>${esc(name(e).slice(0, 40))}</button>`).join("") + `</div></div>` : "");
  }
  const syncMark = (k) => { const e = cloud.mode === "local" ? null : Q[k]; return !e ? "" : e.conflict ? '<span class="pill p-red">충돌</span>' : '<span class="pill p-amber">미전송</span>'; };
  // 편집 화면을 그릴 때 본 버전을 기억해 두고, 저장할 때 그 버전과 비교합니다.
  function openForm(k, data) {
    const e = Q[k];
    ui.form = { k, base: e ? e.base : vers[k] || null, data: clone(data), conflict: cloud.mode !== "local" && e && e.conflict ? clone(e.conflict) : null };
  }
  function conflictBox(k, fields) {
    const e = Q[k], c = ui.form && ui.form.conflict;
    if (!e || !c) return "";
    const show = (v) => (v === true ? "예" : v === false ? "아니오" : v == null || v === "" ? "(비어 있음)" : v);
    const table = (a, b, ha, hb) => { const diff = fields.filter((f) => show(a[f.k]) !== show(b[f.k]));
      return `<table class="cmp"><tr><th></th><th>${ha}</th><th>${hb}</th></tr>${diff.map((f) => `<tr><th>${f.label}</th><td>${esc(show(a[f.k]))}</td><td>${esc(show(b[f.k]))}</td></tr>`).join("")}</table>`; };
    const [msg, body, mine, theirs] = e.op === "delete"
      ? ["삭제하려던 항목을 그사이 다른 사람이 수정했습니다.", table(e.orig || {}, c.data, "삭제할 때 본 내용", "다른 사람 내용"), "그래도 삭제", "삭제하지 않고 두기"]
      : c.data ? ["다른 사람이 먼저 이 항목을 바꿨습니다. 내 내용은 아직 저장되지 않았습니다.", table(e.data, c.data, "내 내용", "다른 사람 내용"), "내 내용으로 저장", "다른 사람 내용 쓰기"]
        : ["다른 사람이 이 항목을 삭제했습니다. 내 수정은 아직 저장되지 않았습니다.", "", "내 내용으로 다시 등록", "삭제된 대로 두기"];
    return `<div class="alert bad"><b>충돌</b> ${msg}${body}<div class="toolbar"><button class="btn sm" data-act="mineWins">${mine}</button><button class="btn sm" data-act="theirsWins">${theirs}</button></div></div>`;
  }

  function header(title, sub, right) {
    return `<div id="syncbar"></div>` + `<div class="top"><div><div class="h1">${title}</div><div class="h2">${sub}</div></div><div>${right || ""}</div></div>`;
  }

  function renderHome() {
    const s = stats();
    const savedTxt = S.savedAt ? new Date(S.savedAt).toLocaleString("ko-KR", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "아직 저장 안 됨";
    const kpi = (go, p, c, l, sub, badge, ok) =>
      `<div class="card kpi" data-go="${go}">${ring(p, c)}<div><div class="kl">${l}</div><div class="kv">${p}<small>%</small></div><div class="ks">${sub}</div><div class="kb ${ok ? "ok" : ""}">${badge}</div></div></div>`;
    const bars = S.groups.map((g) => {
      const all = S.prep.filter((r) => r.grp === g.code && r.status !== "해당없음");
      const p = pct(all.filter((r) => r.status === "완료").length, all.length);
      return `<div class="br" data-grp="${g.code}"><span class="bc">${g.code}</span><span class="bn">${esc(g.name)}</span><div class="bt"><div class="bf" style="width:${p}%"></div></div><span class="bp">${p}%</span></div>`;
    }).join("");
    const me = S.settings.me;
    let todo = S.prep.filter((r) => r.status !== "완료" && r.status !== "해당없음" && (!ui.homeMine || (me && r.owner === me)));
    todo.sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || (b.freq - a.freq));
    todo = todo.slice(0, 6);
    const t = today();
    const todoH = todo.length ? todo.map((r) => {
      const dd = r.due ? diffDays(t, r.due) : null;
      return `<div class="tr" data-open="prep:${r.id}"><span class="chip">${esc(r.clause)}</span><span class="tt">${esc(r.title)}</span>` +
        `<span class="ks">${esc(r.owner || "담당 미정")}</span>${pill(r.status)}<span class="due ${dd != null && dd < 0 ? "late" : ""}">${dd == null ? "—" : dd >= 0 ? "D-" + dd : "D+" + -dd}</span></div>`;
    }).join("") : `<div class="empty">${ui.homeMine && !me ? "심사 당일 요약 화면에서 내 이름을 먼저 설정하세요." : "남은 할 일이 없습니다."}</div>`;

    $main.innerHTML = header("준비 현황", `ISO 45001:2018 사후관리심사 · 마지막 저장 ${esc(savedTxt)}`,
      `<button class="btn" data-act="mine">${ui.homeMine ? "내 할 일" : "전체 담당"} ▾</button> <button class="btn pri" data-go="brief">심사 당일 요약 보기</button>`) +
      `<div class="alert"><b>사후심사 빈출 항목 중 미완료</b> 준비항목 ${s.prepFreqLeft}건 · 증빙 ${S.evid.length - s.evidHave}건이 남았습니다. 시간이 부족하면 여기부터 처리하세요.</div>` +
      `<div class="kpis">` +
      kpi("prep", s.prepPct, "#2563EB", "준비항목 진척률", `완료 ${s.prepDone} / ${s.prepTotal}건`, `빈출 미완료 ${s.prepFreqLeft}`, !s.prepFreqLeft) +
      kpi("evid", s.evidPct, "#0EA5A4", "증빙 확보율", `보유 ${s.evidHave} · 보완 ${s.evidFix} · 없음 ${s.evidNone}`, `1년 경과 ${s.evidOld}`, !s.evidOld) +
      kpi("qa", s.qaPct, "#8B5CF6", "예상질문 준비율", `답변 완료 ${s.qaDone} / ${S.qa.length}문항`, `담당 미정 ${s.qaNoOwner}`, !s.qaNoOwner) +
      `<div class="card kpi" data-go="nc"><div class="ncring">${s.ncOpen}</div><div><div class="kl">미종결 부적합</div><div class="kv" style="color:var(--red)">${s.ncOpen}<small>건</small></div>` +
      `<div class="ks"><span style="color:var(--blue);font-weight:700">개선기회 미완료 ${s.ofiOpen}건</span> · 전체 ${S.nc.length}건</div><div class="kb ${s.ncLate ? "" : "ok"}">기한 초과 ${s.ncLate}</div></div></div></div>` +
      `<div class="grid2"><div class="card pane"><div class="pt">조항별 준비 현황<span>준비항목 완료율 · 누르면 해당 조항으로 이동</span></div>${bars}</div>` +
      `<div class="card pane"><div class="pt">${ui.homeMine ? "내 할 일" : "마감 임박 할 일"}<span>마감일 순 · 상위 6건</span></div>${todoH}</div></div>`;
  }

  function filtered(key) {
    const cfg = LISTS[key], f = ui.filt[key];
    const q = (f.q || "").trim().toLowerCase();
    return S[key].filter((r) => cfg.filters.every((fl) => {
      const v = f[fl.k] || "";
      if (fl.test) return fl.test(r, v);
      return !v || r[fl.k] === v;
    }) && (!q || cfg.search.some((k) => String(r[k] || "").toLowerCase().includes(q))));
  }

  function field(fd, r) {
    const v = r[fd.k] == null ? "" : r[fd.k];
    const id = "f_" + fd.k;
    if (fd.opts) return `<select id="${id}">${fd.opts.map((o) => `<option ${o === v ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
    if (fd.type === "bool") return `<select id="${id}" style="max-width:120px"><option value="1" ${v ? "selected" : ""}>예</option><option value="" ${v ? "" : "selected"}>아니오</option></select>`;
    if (fd.type === "area") return `<textarea id="${id}" ${fd.tall ? 'style="min-height:180px"' : ""}>${esc(v)}</textarea>`;
    if (fd.type === "date") return `<input id="${id}" type="date" value="${esc(v)}">`;
    if (fd.type === "url") return `<input id="${id}" type="url" value="${esc(v)}" placeholder="https://… (SharePoint 링크 등)">` +
      (/^https?:\/\//i.test(v) ? `<a class="btn pri sm" style="display:inline-block;margin-top:8px;text-decoration:none" href="${esc(v)}" target="_blank" rel="noopener noreferrer">링크 열기</a>` : "");
    return `<input id="${id}" value="${esc(v)}">`;
  }

  function renderList(key) {
    const cfg = LISTS[key], f = ui.filt[key];
    const rows = filtered(key);
    const isNew = ui.mode === "new";
    let r = isNew ? cfg.blank() : S[key].find((x) => x.id === ui.sel[key]);
    if (!r && !isNew && rows.length) { r = rows[0]; ui.sel[key] = r.id; }
    const sel = (fl) => `<select data-filt="${fl.k}">${fl.opts().map((o) => {
      const [val, lab] = Array.isArray(o) ? o : [o, o];
      return `<option value="${esc(val)}" ${(f[fl.k] || "") === val ? "selected" : ""}>${esc(lab)}</option>`;
    }).join("")}</select>`;

    const listH = rows.length ? rows.map((x) => `<div class="row ${!isNew && r && x.id === r.id ? "sel" : ""}" data-sel="${x.id}">${cfg.row(x)}${syncMark(key + ":" + x.id)}</div>`).join("")
      : `<div class="empty">조건에 맞는 항목이 없습니다.</div>`;

    let detail;
    if (!r) detail = `<div class="empty">왼쪽에서 항목을 고르거나 새로 등록하세요.</div>`;
    else {
      const w = cfg.warn ? cfg.warn(r) : "";
      if (!isNew) openForm(key + ":" + r.id, r);
      detail = `<div class="dh">${isNew ? "새 " + cfg.newLabel + " 등록" : cfg.head(r)}</div>` + (isNew ? "" : conflictBox(key + ":" + r.id, cfg.layout.flat())) +
        cfg.layout.map((row) => row.length === 2
          ? `<div class="f2"><label for="f_${row[0].k}">${row[0].label}</label>${field(row[0], r)}<label for="f_${row[1].k}" style="padding-left:6px">${row[1].label}</label>${field(row[1], r)}</div>` +
            (w && row.some((x) => x.k === "revised") ? `<div class="warn">${w}</div>` : "")
          : `<div class="f"><label for="f_${row[0].k}">${row[0].label}</label><div>${field(row[0], r)}</div></div>`).join("") +
        `<div class="acts"><button class="btn pri" data-act="save">저장</button><button class="btn" data-act="revert">${isNew ? "취소" : "되돌리기"}</button><span class="sp"></span>` +
        (isNew ? "" : `<button class="btn del" data-act="del">삭제</button>`) + `</div>`;
    }

    $main.innerHTML = header(cfg.title, cfg.sub(), `<button class="btn pri" data-act="new">+ 새로 등록</button>`) +
      `<div class="split"><div><div class="filters">${cfg.filters.map(sel).join("")}<input data-filt="q" placeholder="${cfg.searchHint}" value="${esc(f.q || "")}"></div>` +
      `<div class="card list"><div class="cnt">${rows.length}${cfg.unit}</div>${listH}</div></div>` +
      `<div class="card detail">${detail}</div></div>`;
  }

  function saveDetail(key, overConflict) {
    const cfg = LISTS[key];
    const data = {};
    cfg.layout.flat().forEach((fd) => {
      const el = document.getElementById("f_" + fd.k);
      if (!el) return;
      data[fd.k] = fd.type === "bool" ? el.value === "1" : el.value.trim();
    });
    const main = { prep: "title", evid: "doc", qa: "question", nc: "description" }[key];
    if (!data[main]) { toast("내용을 입력하세요."); return; }
    if ("clause" in data) data.grp = grpOf(data.clause);
    let rec, msg, form = null;
    if (ui.mode === "new") {
      rec = Object.assign(cfg.blank(), data, { id: nextId(S[key]) });
      if (key !== "nc") rec.grp = grpOf(rec.clause);
      ui.sel[key] = rec.id; ui.mode = ""; msg = "등록했습니다.";
    } else {
      form = ui.form;
      if (!form) return;
      rec = Object.assign({}, form.data, data); msg = "저장했습니다.";
    }
    const k = key + ":" + rec.id;
    if (overConflict && form && form.conflict) acceptBase(k, form.conflict);
    setRecord(key, rec.id, rec);
    if (tracked()) mutate((q) => put(q, key, rec.id, "upsert", rec, form && form.base, form && form.data));
    save(); render(); commit(k, msg);
  }
  function removeDetail(key) {
    const form = ui.form, id = ui.sel[key], k = key + ":" + id;
    if (!form || form.k !== k) return;
    setRecord(key, id, null); ui.sel[key] = null;
    if (tracked()) mutate((q) => put(q, key, id, "delete", null, form.base, form.data));
    save(); render(); commit(k, "삭제했습니다.");
  }
  function saveSettings(overConflict) {
    const form = ui.form, next = Object.assign({}, form.data);
    ["auditDate", "cb", "scope"].forEach((k) => { next[k] = document.getElementById("s_" + k).value.trim(); });
    S.settings.me = document.getElementById("s_me").value.trim();
    try { localStorage.setItem(ME_KEY, S.settings.me); } catch (e) { /* noop */ }
    if (overConflict && form.conflict) acceptBase(form.k, form.conflict);
    Object.assign(S.settings, next);
    if (tracked()) mutate((q) => put(q, "settings", 0, "upsert", next, form.base, form.data));
    save(); render(); commit(form.k, "설정을 저장했습니다.");
  }

  function renderBrief() {
    const s = stats(), st = S.settings;
    openForm("settings:0", sharedSettings());
    const left = S.prep.filter((r) => r.freq && r.status !== "완료" && r.status !== "해당없음").map((r) => ({ k: "준비항목", key: "prep", r, c: r.clause, t: r.title }))
      .concat(S.evid.filter((r) => r.status !== "보유").map((r) => ({ k: "증빙", key: "evid", r, c: r.clause, t: r.doc })));
    const open = S.nc.filter((r) => r.status !== "검증완료");
    $main.innerHTML = header("심사 당일 요약", "심사 직전 마지막 점검 · 아래 설정은 모든 화면의 D-day와 내 할 일에 쓰입니다") +
      `<div class="split" style="grid-template-columns:minmax(0,.8fr) minmax(0,1.2fr)"><div class="card set">` +
      `<div class="pt">심사 정보 설정</div>` + conflictBox("settings:0", [{ k: "auditDate", label: "심사일" }, { k: "cb", label: "인증기관" }, { k: "scope", label: "적용범위" }]) +
      `<div class="f"><label>심사일</label><input id="s_auditDate" type="date" value="${esc(st.auditDate)}"></div>` +
      `<div class="f"><label>인증기관</label><input id="s_cb" value="${esc(st.cb)}" placeholder="예: KSA"></div>` +
      `<div class="f"><label>내 이름</label><input id="s_me" value="${esc(st.me)}" placeholder="담당 칸에 쓰는 이름"></div>` +
      `<div class="f"><label>적용범위</label><div><textarea id="s_scope" placeholder="인증서에 적힌 적용범위 문구를 그대로 입력">${esc(st.scope)}</textarea>${st.scope ? "" : `<div class="ks" style="color:var(--red);margin-top:4px">적용범위가 비어 있습니다. 심사원이 4.3 확인 때 인증서 문구와 대조하므로 인증서 원문대로 입력하세요.</div>`}</div></div>` +
      `<div class="f"><span></span><div><button class="btn pri" data-act="settings">설정 저장</button></div></div>` +
      `<div class="pt" style="margin-top:18px">준비 상태 한눈에</div><div class="mini">준비항목 ${s.prepPct}%<br>증빙 확보 ${s.evidPct}%<br>예상질문 ${s.qaPct}%<br>미종결 부적합 ${s.ncOpen}건<br><span style="color:var(--blue)">개선기회 미완료 ${s.ofiOpen}건</span></div>` +
      `<div class="pt" style="margin-top:18px">데이터 백업</div>` +
      `<div class="toolbar"><button class="btn sm" data-act="export">백업 파일 내려받기</button><button class="btn sm" data-act="import">백업 파일 불러오기</button>${cloud.mode !== "local" ? "" : `<button class="btn sm del" data-act="reset">처음 상태로 초기화</button>`}</div>` +
      `<input type="file" id="importFile" accept="application/json,.json" hidden>` +
      (cloud.mode !== "local"
        ? `<div class="note">※ 입력한 내용은 공유 저장소(Supabase)에 저장되어 접속한 모든 사람이 같은 데이터를 봅니다. "내 이름"만 이 브라우저에 따로 저장됩니다. 백업 불러오기는 모든 사람의 데이터를 바꿉니다. 공유 모드에서는 실수로 전체 데이터가 지워지지 않도록 '초기화'를 막아 두었습니다.</div>`
        : `<div class="note">※ 입력한 내용은 지금 쓰는 브라우저에만 저장되며 서버로 보내지 않습니다. 다른 PC나 다른 사람과 이어서 쓰려면 백업 파일을 내려받아 전달하고 불러오세요.${storageOk ? "" : " <b style='color:var(--red)'>현재 이 브라우저는 저장이 막혀 있습니다.</b>"}</div>`) +
      `</div><div style="display:grid;gap:16px">` +
      `<div class="card pane"><div class="pt">아직 남은 빈출 항목<span>${left.length}건 · 준비항목과 증빙</span></div><div class="blist">` +
      (left.length ? left.map((x) => `<div class="brow" data-open="${x.key}:${x.r.id}"><span class="k">${x.k}</span><span class="c">${esc(x.c)}</span><span class="t">${esc(x.t)}</span>${pill(x.r.status)}</div>`).join("") : `<div class="empty">남은 항목이 없습니다.</div>`) +
      `</div></div><div class="card pane"><div class="pt">미종결 부적합·개선기회<span>${open.length}건</span></div><div class="blist">` +
      (open.length ? open.map((r) => `<div class="brow" data-open="nc:${r.id}"><span class="k">${tag(r.grade)}</span><span class="c">${esc(r.clause)}</span><span class="t">${esc(r.description)}</span>${pill(r.status)}</div>`).join("") : `<div class="empty">미종결 부적합·개선기회가 없습니다.</div>`) +
      `</div></div></div></div>`;
  }

  function render() {
    ui.form = null; ui.dirty = false;
    renderSide();
    if (ui.screen === "home") renderHome();
    else if (ui.screen === "brief") renderBrief();
    else renderList(ui.screen);
    renderSync();
  }

  // ---------- 백업 ----------
  function exportJSON() {
    const blob = new Blob([JSON.stringify(S, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "ISO45001_백업_" + today() + ".json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  // 불러오기로 달라진 항목을 보관함에 넣습니다. 바로 교체하지 못하면 재연결 때 항목별로 충돌을 확인하며 보냅니다.
  function queueImport(before) {
    const key = (r) => r.kind + ":" + r.id, old = {}, now = {};
    before.forEach((r) => { old[key(r)] = r.data; });
    mutate((q) => {
      allRows().forEach((r) => { const k = key(r); now[k] = true; if (q[k] || !same(old[k], r.data)) put(q, r.kind, r.id, "upsert", r.data, vers[k], old[k]); });
      new Set(Object.keys(vers).concat(Object.keys(q))).forEach((k) => {
        if (now[k]) return;
        const [kind, id] = k.split(":");
        put(q, kind, Number(id), "delete", null, vers[k], old[k]);
      });
    });
  }
  async function sendImport() {
    const rows = allRows(), marks = new Set(pendingKeys().map((k) => Q[k].t));
    if (cloud.mode === "cloud") {
      await serial(async () => {
        try {
          const res = await api("POST", { body: { rows, replace: true } });
          if (res.status !== 200) throw new Error(res.status);
          mutate((q) => Object.keys(q).forEach((k) => { if (marks.has(q[k].t)) delete q[k]; }));
        } catch (e) { cloud.mode = "error"; }
      });
    } else toast(heldMsg());
    const ok = await sync(true);
    const bad = pendingKeys().some((k) => Q[k].conflict);
    toast(bad ? "불러온 내용 중 다른 사람이 먼저 바꾼 항목이 있습니다. 충돌 내용을 확인하세요." : ok || cloud.mode === "local" ? "불러왔습니다." : heldMsg());
    if (!isEditing()) render(); else renderSide();
  }
  function importJSON(file) {
    const fr = new FileReader();
    fr.onload = () => {
      try {
        const s = JSON.parse(fr.result);
        if (!s.prep || !s.evid || !s.qa || !s.nc) throw new Error("bad");
        if (!confirm(cloud.mode !== "local" ? "공유 저장소의 데이터를 백업 파일 내용으로 바꿉니다. 모든 사람에게 적용됩니다. 계속할까요?" : "지금 화면의 데이터를 백업 파일 내용으로 바꿉니다. 계속할까요?")) return;
        const me = S.settings.me, before = allRows();
        S = Object.assign(fresh(), s); S.settings = Object.assign(fresh().settings, s.settings || {}, { me });
        if (tracked()) queueImport(before);
        save(); render();
        if (cloud.mode === "local") toast("불러왔습니다."); else sendImport();
      } catch (e) { toast("이 프로그램의 백업 파일이 아닙니다."); }
    };
    fr.readAsText(file, "utf-8");
  }

  // ---------- 이벤트 ----------
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-go],[data-sel],[data-act],[data-open],[data-grp]");
    if (!t) return;
    if (t.dataset.go) return go(t.dataset.go);
    if (t.dataset.grp) return go("prep", { grp: t.dataset.grp });
    if (t.dataset.open) { const [k, id] = t.dataset.open.split(":"); ui.filt[k] = {}; return go(k, { sel: +id }); }
    if (t.dataset.sel) { ui.sel[ui.screen] = +t.dataset.sel; ui.mode = ""; render(); return; }
    const a = t.dataset.act, key = ui.screen;
    if (a === "mine") { ui.homeMine = !ui.homeMine; render(); }
    else if (a === "new") { ui.mode = "new"; render(); const first = document.querySelector(".detail input,.detail textarea"); if (first) first.focus(); }
    else if (a === "save") saveDetail(key);
    else if (a === "revert") { ui.mode = ""; render(); }
    else if (a === "del") {
      if (ui.form && confirm("이 항목을 삭제할까요?")) removeDetail(key);
    }
    else if (a === "settings") saveSettings();
    else if (a === "mineWins") {
      const f = ui.form, e = f && Q[f.k];
      if (!e || !f.conflict) return render();
      if (e.op === "delete") { acceptBase(f.k, f.conflict); overlay(); ui.sel[key] = null; save(); render(); commit(f.k, "삭제했습니다."); }
      else if (key === "brief") saveSettings(true);
      else saveDetail(key, true);
    }
    else if (a === "theirsWins") { if (ui.form) takeTheirs(ui.form.k); }
    else if (a === "export") exportJSON();
    else if (a === "import") document.getElementById("importFile").click();
    else if (a === "reset") {
      if (cloud.mode !== "local") { toast("공유 모드에서는 초기화할 수 없습니다. 필요하면 백업 파일 불러오기를 쓰세요."); return; }
      if (confirm("입력한 내용을 모두 지우고 처음 상태로 돌아갑니다. 먼저 백업 파일을 내려받는 것을 권장합니다. 계속할까요?")) {
        const me = S.settings.me;
        S = fresh(); S.settings.me = me; vers = {}; mutate((q) => Object.keys(q).forEach((k) => delete q[k])); save(); toast("초기화했습니다."); render();
      }
    }
  });
  document.addEventListener("change", (e) => {
    if (e.target.id === "importFile" && e.target.files[0]) return importJSON(e.target.files[0]);
    const k = e.target.dataset.filt;
    if (k && k !== "q") { ui.filt[ui.screen][k] = e.target.value; render(); }
  });
  document.addEventListener("input", (e) => {
    if (e.target.closest(".detail,.set")) ui.dirty = true;
    if (e.target.dataset.filt === "q") {
      ui.filt[ui.screen].q = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = document.querySelector('[data-filt="q"]');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    }
  });
  window.addEventListener("hashchange", () => {
    const h = location.hash.slice(1);
    if (NAV.some(([k]) => k === h) && h !== ui.screen) go(h);
  });

  const h0 = location.hash.slice(1);
  if (NAV.some(([k]) => k === h0)) ui.screen = h0;
  render();
  refresh();
  // 다른 사람이 바꾼 내용을 30초마다 가져오고, 미전송 내용을 다시 보냅니다(입력 중일 때는 건너뜀).
  const canRefresh = () => (cloud.mode === "cloud" || cloud.mode === "error") && !document.hidden && !isEditing();
  setInterval(() => { if (canRefresh()) refresh(); }, 30000);
  document.addEventListener("visibilitychange", () => { if (canRefresh()) refresh(); });
  window.addEventListener("online", () => { if (canRefresh()) refresh(); });
  // 같은 브라우저의 다른 탭에서 보관함이 바뀌면 표시를 맞춥니다.
  window.addEventListener("storage", (e) => { if (e.key === QUEUE_KEY) { loadQueue(); renderSide(); } });
  window.addEventListener("beforeunload", (e) => { if (!queueOk && cloud.mode !== "local" && pendingKeys().length) { e.preventDefault(); e.returnValue = ""; } });
})();

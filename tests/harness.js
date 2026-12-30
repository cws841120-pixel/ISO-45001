// 시험 도구: 실제 app.js 와 api/records.js 를 그대로 실행하고, Supabase 만 메모리 모의 응답으로 바꿉니다.
// 운영 DB나 네트워크에는 접속하지 않습니다. 추가 설치 없이 Node 22 이상에서 동작합니다.
"use strict";
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ROOT = path.join(__dirname, "..");
const handler = require("../api/records.js");

process.env.SUPABASE_URL = "https://mock.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "mock";
delete process.env.APP_ACCESS_CODE;

// ---------- 모의 Supabase(PostgREST) : app 이 쓰는 요청만 흉내 냅니다 ----------
class MockDb {
  constructor(rows = []) { this.rows = new Map(); this.tick = 0; rows.forEach((r) => this.put(r)); }
  // PostgREST 는 "+00:00" 형식으로 돌려줍니다. "+" 를 인코딩하지 않으면 공백으로 바뀌어 비교가 실패합니다.
  stamp(s) { return new Date(s).toISOString().replace("Z", "+00:00"); }
  put(r) {
    const at = r.updated_at || new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString();
    this.rows.set(r.kind + ":" + r.id, { kind: r.kind, id: r.id, data: JSON.parse(JSON.stringify(r.data)), updated_at: this.stamp(at) });
  }
  get(kind, id) { const r = this.rows.get(kind + ":" + id); return r && r.data; }
  async fetch(url, init) {
    const u = new URL(url), method = init.method || "GET", prefer = (init.headers && init.headers.Prefer) || "";
    let hit = [...this.rows.values()];
    for (const k of ["kind", "id", "updated_at"]) {
      const f = u.searchParams.get(k);
      if (!f) continue;
      const op = f.slice(0, f.indexOf(".")), v = f.slice(op.length + 1);
      const eq = (r) => (k === "updated_at" ? new Date(r[k]).getTime() === new Date(v).getTime() : String(r[k]) === v);
      hit = hit.filter((r) => (op === "eq" ? eq(r) : !eq(r)));
    }
    let out = [];
    if (method === "GET") out = hit;
    else if (method === "DELETE") { hit.forEach((r) => this.rows.delete(r.kind + ":" + r.id)); out = hit; }
    else if (method === "PATCH") { const b = JSON.parse(init.body); hit.forEach((r) => this.put(Object.assign({}, r, b))); out = hit.map((r) => this.rows.get(r.kind + ":" + r.id)); }
    else if (method === "POST") {
      for (const r of [].concat(JSON.parse(init.body))) {
        const k = r.kind + ":" + r.id;
        if (this.rows.has(k) && prefer.includes("ignore-duplicates")) continue;
        if (this.rows.has(k) && !prefer.includes("merge-duplicates")) return new Response("{}", { status: 409 });
        this.put(r); out.push(this.rows.get(k));
      }
    }
    const body = method === "GET" || prefer.includes("return=representation") ? JSON.stringify(out) : null;
    return new Response(body, { status: 200 });
  }
}

let db;
function useDb(d) { db = d; global.fetch = (url, init) => db.fetch(url, init || {}); }

async function callApi(method, url, headers, body) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(t) { this.text = t; } };
  await handler({ method, url, headers: headers || {}, body }, res);
  return { status: res.statusCode, j: JSON.parse(res.text) };
}

// ---------- 모의 브라우저 ----------
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
function fieldValue(html, id) {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return null;
  const start = html.lastIndexOf("<", at), h = html.slice(start);
  if (h.startsWith("<textarea")) return unesc(/^<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(h)[1]);
  if (h.startsWith("<select")) {
    const m = /<option ([^>]*)selected[^>]*>([^<]*)/.exec(h.slice(0, h.indexOf("</select>")));
    const v = m && /value="([^"]*)"/.exec(m[1]);
    return m ? unesc(v ? v[1] : m[2]) : "";
  }
  return unesc((/^<[^>]*? value="([^"]*)"/.exec(h) || [])[1] || "");
}

const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r)); };

class Browser {
  constructor(storage) { this.store = storage || new Map(); this.net = "ok"; this.toasts = []; this.log = []; this.confirms = true; this.hook = null; }
  async open() {
    const self = this, on = {}, winOn = {};
    this.typed = {}; this.on = on; this.winOn = winOn;
    const els = {};
    const el = (id) => {
      if (/^[fs]_/.test(id)) {
        const cur = fieldValue(els.main.innerHTML, id);
        return cur == null ? null : { get value() { return id in self.typed ? self.typed[id] : cur; } };
      }
      if (els[id]) return els[id];
      let html = "";
      els[id] = { id, classList: { add() {}, remove() {} }, click() {}, set textContent(v) { self.toasts.push(v); },
        get innerHTML() { return html; }, set innerHTML(v) { html = v; if (id === "main") self.typed = {}; } };
      return els[id];
    };
    this.els = els;
    const document = { hidden: false, activeElement: null, getElementById: el, querySelector: () => null, addEventListener: (t, f) => { (on[t] = on[t] || []).push(f); } };
    this.document = document;
    const win = {
      document, console, URL, Blob, AbortController, location: { hash: "" }, history: { replaceState() {} }, scrollTo() {},
      localStorage: { getItem: (k) => (self.store.has(k) ? self.store.get(k) : null), setItem: (k, v) => { if (self.quota) throw new Error("quota"); self.store.set(k, String(v)); }, removeItem: (k) => self.store.delete(k) },
      setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout,
      setInterval: (f) => { self.poll = f; }, confirm: () => self.confirms, prompt: () => null,
      addEventListener: (t, f) => { (winOn[t] = winOn[t] || []).push(f); },
      FileReader: class { readAsText(f) { this.result = f; this.onload(); } },
      fetch: async (url, init) => {
        const method = init.method || "GET";
        self.log.push(method);
        if (self.hook) await self.hook(method);
        if (self.net === "down") throw new TypeError("Failed to fetch");
        if (typeof self.net === "number") return new Response(self.net === 503 ? '{"error":"not_configured"}' : "x", { status: self.net });
        const r = await callApi(method, url, init.headers, init.body);
        if (self.net === "lost-reply" && method !== "GET") throw new TypeError("connection reset");
        return new Response(JSON.stringify(r.j), { status: r.status });
      },
    };
    win.window = win;
    vm.createContext(win);
    for (const f of ["data.js", "app.js"]) vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), win, { filename: f });
    await settle();
    return this;
  }
  get html() { return this.els.main.innerHTML + this.els.aud.innerHTML + ((this.els.syncbar && this.els.syncbar.innerHTML) || ""); }
  async click(dataset) { this.on.click.forEach((f) => f({ target: { closest: () => ({ dataset }) } })); await settle(); }
  async select(kind, id) { await this.click({ open: kind + ":" + id }); }
  type(values) { Object.entries(values).forEach(([k, v]) => { this.typed[k] = v; }); }
  async edit(kind, id, values) {
    await this.select(kind, id);
    this.type(Object.fromEntries(Object.entries(values).map(([k, v]) => ["f_" + k, v])));
    await this.click({ act: "save" });
  }
  async remove(kind, id) { await this.select(kind, id); await this.click({ act: "del" }); }
  async tick() { this.poll(); await settle(); }
  async importFile(obj) { this.on.change.forEach((f) => f({ target: { id: "importFile", files: [JSON.stringify(obj)], dataset: {} } })); await settle(); }
  value(id) { return fieldValue(this.els.main.innerHTML, id); }
  get lastToast() { return this.toasts[this.toasts.length - 1]; }
}

const prep = (id, over) => ({ kind: "prep", id, data: Object.assign({ id, clause: "4.1", grp: "4", title: "항목" + id, freq: false, status: "미착수", owner: "", due: "", memo: "" }, over) });
const baseRows = () => [prep(1), prep(2), prep(3), { kind: "settings", id: 0, data: { auditDate: "", cb: "", scope: "" } }];

module.exports = { MockDb, useDb, callApi, Browser, prep, baseRows, settle };

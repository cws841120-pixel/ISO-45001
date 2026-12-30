// Supabase 저장소 API (Vercel 서버 함수)
// 환경변수: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, APP_ACCESS_CODE(선택: 접속 코드)
// 키는 서버에서만 쓰이고 브라우저로 전달되지 않습니다.

const TABLE = "iso_records";
const KINDS = new Set(["prep", "evid", "qa", "nc", "settings"]);

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function sb(path, init) {
  const url = process.env.SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/" + path;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const r = await fetch(url, Object.assign({}, init, {
    // 새 형식 secret 키(sb_secret_…)는 apikey 헤더만, 예전 service_role 키(JWT)는 Authorization도 함께 보냅니다.
    headers: Object.assign({ apikey: key, "Content-Type": "application/json" }, key.startsWith("eyJ") ? { Authorization: "Bearer " + key } : {}, (init && init.headers) || {}),
  }));
  const text = await r.text();
  if (!r.ok) throw new Error("Supabase " + r.status + ": " + text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}

function validRows(rows) {
  if (!Array.isArray(rows) || rows.length > 2000) return null;
  const out = [];
  for (const r of rows) {
    if (!r || !KINDS.has(r.kind) || !Number.isSafeInteger(r.id) || typeof r.data !== "object" || r.data === null) return null;
    out.push({ kind: r.kind, id: r.id, data: r.data, updated_at: new Date().toISOString() });
  }
  return out;
}

// 저장 요청의 base: 고치기 전에 본 updated_at. 새 항목이면 null.
const validBase = (b) => b === null || (typeof b === "string" && !Number.isNaN(Date.parse(b)));
const keyOf = (kind, id) => "?kind=eq." + kind + "&id=eq." + id;
const atVersion = (base) => "&updated_at=eq." + encodeURIComponent(base);

// base 와 서버의 버전이 같을 때만 씁니다. 비교와 쓰기가 한 SQL 문이라 동시에 저장해도 한쪽만 성공합니다.
async function writeRow(row, base) {
  const keep = "return=representation";
  let out;
  if (base === null) {
    out = await sb(TABLE + "?on_conflict=kind,id&select=updated_at", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates," + keep }, body: JSON.stringify([row]),
    });
  } else {
    // 서버 시계가 어긋나도 버전이 항상 바뀌도록 이전 버전보다 늦은 시각을 씁니다.
    const updated_at = new Date(Math.max(Date.now(), Date.parse(base) + 1)).toISOString();
    out = await sb(TABLE + keyOf(row.kind, row.id) + atVersion(base) + "&select=updated_at", {
      method: "PATCH", headers: { Prefer: keep }, body: JSON.stringify({ data: row.data, updated_at }),
    });
  }
  const ok = !!(out && out.length);
  return { kind: row.kind, id: row.id, ok, version: ok ? out[0].updated_at : null };
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

module.exports = async function handler(req, res) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return send(res, 503, { error: "not_configured" });
  }
  const code = process.env.APP_ACCESS_CODE;
  if (code && req.headers["x-app-code"] !== code) {
    return send(res, 401, { error: "access_code" });
  }
  try {
    if (req.method === "GET") {
      const rows = await sb(TABLE + "?select=kind,id,data,updated_at&order=kind.asc,id.asc&limit=5000");
      return send(res, 200, { rows });
    }
    if (req.method === "POST") {
      const body = await readBody(req);
      const rows = validRows(body.rows);
      if (!rows) return send(res, 400, { error: "bad_rows" });
      if (!body.replace && !body.init) {
        // 버전을 보내지 않는 요청은 업데이트 전 화면입니다. 남의 수정을 덮어쓸 수 있어 받지 않습니다.
        if (body.rows.some((r) => r.base === undefined)) return send(res, 409, { error: "reload_required" });
        if (rows.length > 50 || !body.rows.every((r) => validBase(r.base))) return send(res, 400, { error: "bad_rows" });
        const results = await Promise.all(rows.map((r, i) => writeRow(r, body.rows[i].base)));
        return send(res, 200, { ok: results.every((r) => r.ok), results });
      }
      // init=true: 빈 저장소에 처음 올리기 — 이미 있는 항목은 건드리지 않습니다.
      // replace=true: 백업 불러오기 — 기존 데이터를 모두 지우고 새로 넣습니다.
      if (body.replace) await sb(TABLE + "?kind=neq.__none__", { method: "DELETE" });
      if (rows.length) {
        await sb(TABLE + "?on_conflict=kind,id", {
          method: "POST",
          headers: { Prefer: "resolution=" + (body.replace ? "merge" : "ignore") + "-duplicates,return=minimal" },
          body: JSON.stringify(rows),
        });
      }
      return send(res, 200, { ok: true, count: rows.length });
    }
    if (req.method === "DELETE") {
      const u = new URL(req.url, "http://x");
      const kind = u.searchParams.get("kind");
      const id = Number(u.searchParams.get("id"));
      if (!KINDS.has(kind) || !Number.isSafeInteger(id)) return send(res, 400, { error: "bad_key" });
      const base = u.searchParams.get("base");
      if (base === null) return send(res, 409, { error: "reload_required" });
      if (!validBase(base)) return send(res, 400, { error: "bad_key" });
      const gone = await sb(TABLE + keyOf(kind, id) + atVersion(base) + "&select=id", { method: "DELETE", headers: { Prefer: "return=representation" } });
      if (!gone.length) {
        const left = await sb(TABLE + keyOf(kind, id) + "&select=id"); // 이미 없으면 삭제된 것으로 봅니다.
        if (left.length) return send(res, 409, { error: "conflict" });
      }
      return send(res, 200, { ok: true });
    }
    res.setHeader("Allow", "GET, POST, DELETE");
    return send(res, 405, { error: "method" });
  } catch (e) {
    console.error(e);
    return send(res, 502, { error: "supabase", detail: String(e.message || e).slice(0, 300) });
  }
};

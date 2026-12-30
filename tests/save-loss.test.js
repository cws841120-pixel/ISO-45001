"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { MockDb, useDb, callApi, Browser, prep, baseRows, settle } = require("./harness.js");

async function setup(n = 1, rows = baseRows()) {
  const db = new MockDb(rows); useDb(db);
  const b = [];
  for (let i = 0; i < n; i++) b.push(await new Browser().open());
  return [db, ...b];
}

// ---------- 신고된 두 문제의 재현 ----------
test("재현 1: 연결 오류 중의 수정은 재연결 뒤 서버에 전송된다", async () => {
  const [db, a] = await setup();
  a.net = "down"; await a.tick();
  await a.edit("prep", 1, { memo: "오프라인 메모" });
  assert.notEqual(a.lastToast, "저장했습니다.");
  assert.match(a.html, /미전송/);
  a.net = "ok"; await a.tick(); await a.tick();
  assert.equal(db.get("prep", 1).memo, "오프라인 메모");
  await a.select("prep", 1);
  assert.equal(a.value("f_memo"), "오프라인 메모");
  assert.doesNotMatch(a.html, /미전송/);
});

test("재현 2: 두 사람이 같은 항목을 고치면 먼저 저장한 내용을 덮어쓰지 않고 알린다", async () => {
  const [db, a, b] = await setup(2);
  await a.edit("prep", 1, { memo: "A의 메모" });
  await b.edit("prep", 1, { owner: "B" });
  assert.equal(db.get("prep", 1).memo, "A의 메모");
  assert.equal(db.get("prep", 1).owner, "");
  assert.match(b.lastToast, /다른 사람/);
  assert.match(b.html, /충돌/);
  assert.match(b.html, /A의 메모/);
});

// ---------- 미전송 보관 ----------
test("연결 오류 중의 등록·삭제도 보관했다가 전송한다", async () => {
  const [db, a] = await setup();
  a.net = "down"; await a.tick();
  await a.remove("prep", 2);
  await a.click({ go: "prep" }); await a.click({ act: "new" });
  a.type({ f_title: "새 항목", f_clause: "5.1" }); await a.click({ act: "save" });
  assert.match(a.html, /미전송 2건/); assert.match(a.html, /삭제 1건 포함/);
  assert.ok(db.get("prep", 2));
  a.net = "ok"; await a.tick();
  assert.equal(db.get("prep", 2), undefined);
  assert.ok([...db.rows.values()].some((r) => r.data.title === "새 항목" && r.data.grp === "5"));
  assert.doesNotMatch(a.html, /미전송/);
});

test("미전송 상태에서 창을 닫았다 열어도 내용이 남아 전송된다", async () => {
  const [db, a] = await setup();
  a.net = "down"; await a.edit("prep", 1, { memo: "닫기 전" });
  assert.match(a.lastToast, /아직 전송되지 않았/);
  const again = new Browser(a.store); again.net = 502; await again.open();
  await again.select("prep", 1);
  assert.equal(again.value("f_memo"), "닫기 전"); assert.match(again.html, /미전송/);
  again.net = "ok"; await again.tick();
  assert.equal(db.get("prep", 1).memo, "닫기 전");
});

test("공유하던 브라우저는 서버 설정이 잠시 빠져도(503) 수정 내용을 잃지 않는다", async () => {
  const [db, a] = await setup();
  const off = new Browser(a.store); off.net = 503; await off.open();
  await off.edit("prep", 1, { memo: "설정 빠진 동안" });
  await (new Browser(a.store)).open();
  assert.equal(db.get("prep", 1).memo, "설정 빠진 동안");
});

test("서버는 저장했지만 응답을 못 받은 경우, 이어서 고쳐도 내 저장과 충돌하지 않는다", async () => {
  const [db, a] = await setup();
  a.net = "lost-reply"; await a.edit("prep", 1, { memo: "1차" });
  assert.equal(db.get("prep", 1).memo, "1차");
  a.net = "down"; await a.edit("prep", 1, { memo: "2차" });
  a.net = "ok"; await a.tick();
  assert.equal(db.get("prep", 1).memo, "2차"); assert.doesNotMatch(a.html, /충돌|미전송/);
});

test("전송 중에 같은 항목을 또 고치면 둘 다 순서대로 저장된다", async () => {
  const [db, a] = await setup();
  let release; const gate = new Promise((r) => { release = r; });
  a.hook = (m) => (m === "POST" ? gate : null);
  await a.edit("prep", 1, { memo: "1차" });
  await a.edit("prep", 1, { memo: "2차" });
  assert.match(a.html, /미전송/);
  release(); await settle();
  assert.equal(db.get("prep", 1).memo, "2차"); assert.doesNotMatch(a.html, /충돌|미전송/);
  await a.edit("prep", 1, { memo: "3차" });
  assert.equal(db.get("prep", 1).memo, "3차"); assert.equal(a.lastToast, "저장했습니다.");
});

test("브라우저 저장이 막혀 있으면 창을 닫지 말라고 알리고, 연결되면 전송한다", async () => {
  const [db, a] = await setup();
  a.quota = true; a.net = "down"; await a.edit("prep", 1, { memo: "메모리만" });
  assert.match(a.lastToast, /창을 닫지/);
  a.net = "ok"; await a.tick();
  assert.equal(db.get("prep", 1).memo, "메모리만");
});

// ---------- 충돌 ----------
async function conflicted() {
  const [db, a, b] = await setup(2);
  b.net = "down"; await b.edit("prep", 1, { memo: "B" });
  await a.edit("prep", 1, { memo: "A" });
  b.net = "ok"; await b.tick(); await b.select("prep", 1);
  assert.equal(db.get("prep", 1).memo, "A"); assert.match(b.html, /충돌 1건/);
  return [db, a, b];
}
test("충돌: 내 내용을 고르면 저장된다", async () => {
  const [db, , b] = await conflicted();
  await b.click({ act: "mineWins" });
  assert.equal(db.get("prep", 1).memo, "B"); assert.doesNotMatch(b.html, /충돌/);
});
test("충돌: 상대 내용을 고르면 서버 내용으로 돌아간다", async () => {
  const [db, , b] = await conflicted();
  await b.click({ act: "theirsWins" }); await b.tick();
  assert.equal(b.value("f_memo"), "A"); assert.equal(db.get("prep", 1).memo, "A"); assert.doesNotMatch(b.html, /충돌/);
});
test("충돌: 고르는 사이 또 바뀌었으면 보지 못한 내용을 덮어쓰지 않는다", async () => {
  const [db, a, b] = await conflicted();
  await a.edit("prep", 1, { memo: "A2" });
  await b.click({ act: "mineWins" });
  assert.equal(db.get("prep", 1).memo, "A2"); assert.match(b.html, /A2/); assert.match(b.html, /충돌 1건/);
});
test("충돌: 삭제하려던 항목을 남이 고쳤으면 삭제하지 않고 묻는다", async () => {
  const [db, a, b] = await setup(2);
  await a.edit("prep", 1, { memo: "A" }); await b.remove("prep", 1);
  assert.equal(db.get("prep", 1).memo, "A"); assert.match(b.html, /충돌 1건/);
  await b.select("prep", 1); assert.match(b.html, /삭제하려던 항목/);
  await b.click({ act: "mineWins" });
  assert.equal(db.get("prep", 1), undefined);
});
test("충돌: 남이 삭제한 항목의 수정은 되살리지 않고 묻는다", async () => {
  const [db, a, b] = await setup(2);
  await a.remove("prep", 1); await b.edit("prep", 1, { memo: "B" });
  assert.equal(db.get("prep", 1), undefined); assert.match(b.html, /이 항목을 삭제했습니다/);
  await b.click({ act: "mineWins" });
  assert.equal(db.get("prep", 1).memo, "B");
});
test("충돌: 심사 정보 설정도 덮어쓰지 않는다", async () => {
  const [db, a, b] = await setup(2);
  for (const x of [a, b]) await x.click({ go: "brief" });
  a.type({ s_cb: "KSA" }); await a.click({ act: "settings" });
  b.type({ s_scope: "본사", s_me: "나" }); await b.click({ act: "settings" });
  assert.equal(db.get("settings", 0).cb, "KSA"); assert.match(b.html, /충돌/);
  await b.click({ act: "theirsWins" });
  assert.equal(b.value("s_cb"), "KSA"); assert.equal(b.value("s_me"), "나");
});
test("서로 다른 항목을 고치면 충돌 없이 둘 다 저장된다", async () => {
  const [db, a, b] = await setup(2);
  await a.edit("prep", 1, { memo: "A" }); await b.edit("prep", 2, { memo: "B" });
  assert.equal(db.get("prep", 1).memo, "A"); assert.equal(db.get("prep", 2).memo, "B");
  await a.tick(); await a.select("prep", 2); assert.equal(a.value("f_memo"), "B");
});

// ---------- 기존 동작 유지 ----------
test("로컬 저장 모드: 이 브라우저에만 저장되고 미전송 표시가 없다", async () => {
  for (const status of [404, 503]) {
    const a = new Browser(); a.net = status; await a.open();
    assert.match(a.html, /이 브라우저에만 저장/);
    await a.edit("prep", 1, { memo: "로컬" }); assert.equal(a.lastToast, "저장했습니다.");
    await a.remove("prep", 2); assert.equal(a.lastToast, "삭제했습니다.");
    assert.doesNotMatch(a.html, /미전송/); assert.deepEqual(a.log, ["GET"]);
    const again = new Browser(a.store); again.net = status; await again.open();
    await again.select("prep", 1); assert.equal(again.value("f_memo"), "로컬");
    assert.ok(!JSON.parse(a.store.get("p-audit-iso45001-v1")).prep.some((r) => r.id === 2));
    await again.click({ go: "brief" }); await again.click({ act: "reset" });
    await again.select("prep", 1); assert.equal(again.value("f_memo"), "");
  }
});
const backup = () => ({ prep: [prep(1, { memo: "백업" }).data, prep(9).data], evid: [], qa: [], nc: [], settings: { auditDate: "2027-01-01", cb: "", me: "남", scope: "" } });
test("백업 불러오기: 로컬 모드와 공유 모드에서 전체를 바꾼다", async () => {
  const l = new Browser(); l.net = 404; await l.open(); await l.importFile(backup());
  await l.select("prep", 1); assert.equal(l.value("f_memo"), "백업"); assert.equal(l.lastToast, "불러왔습니다.");
  const [db, a] = await setup(); await a.importFile(backup());
  assert.deepEqual([...db.rows.keys()].sort(), ["prep:1", "prep:9", "settings:0"]);
  assert.equal(db.get("prep", 1).memo, "백업"); assert.equal(db.get("settings", 0).me, undefined);
  assert.equal(a.lastToast, "불러왔습니다."); assert.doesNotMatch(a.html, /미전송|충돌/);
});
test("백업 불러오기: 연결 오류 중이면 보관했다가 전송하고, 그사이 남이 고친 항목은 충돌로 알린다", async () => {
  const [db, a, b] = await setup(2);
  a.net = "down"; await a.importFile(backup());
  await b.edit("prep", 1, { memo: "B" });
  a.net = "ok"; await a.tick();
  assert.deepEqual([...db.rows.keys()].sort(), ["prep:1", "prep:9", "settings:0"]);
  assert.equal(db.get("prep", 1).memo, "B"); assert.match(a.html, /충돌 1건/);
});
test("빈 저장소에 처음 연결하면 현재 데이터를 올린다", async () => {
  const [db, a, b] = await setup(2, []);
  assert.ok(db.rows.size > 100); assert.match(a.html, /연결됨/);
  await b.edit("prep", 1, { memo: "B" }); assert.equal(db.get("prep", 1).memo, "B");
});

// ---------- 서버 함수 ----------
test("서버: 버전 없는 저장·삭제(업데이트 전 화면)는 덮어쓰지 않고 거절한다", async () => {
  const [db] = await setup(0);
  assert.equal((await callApi("POST", "/api/records", {}, { rows: [prep(1, { memo: "x" })] })).status, 409);
  assert.equal((await callApi("DELETE", "/api/records?kind=prep&id=1")).status, 409);
  assert.equal(db.get("prep", 1).memo, "");
});
test("서버: 같은 버전에서 동시에 저장하면 한쪽만 성공한다", async () => {
  await setup(0);
  const base = (await callApi("GET", "/api/records")).j.rows[0].updated_at;
  const save = (memo) => callApi("POST", "/api/records", {}, { rows: [Object.assign(prep(1, { memo }), { base })] });
  const rs = await Promise.all([save("a"), save("b")]);
  assert.equal(rs.filter((r) => r.j.results[0].ok).length, 1);
});

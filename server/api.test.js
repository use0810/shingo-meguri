"use strict";

// template.yaml に書いた Lambda のコードを取り出し、DynamoDB を差し替えて動かす。
//   node --test server/api.test.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

/** template.yaml の n 番目（0始まり）の ZipFile の中身 */
function inlineCode(n) {
  const lines = fs.readFileSync(path.join(__dirname, "template.yaml"), "utf8").split(/\r?\n/);
  let start = -1;
  for (let i = 0, seen = 0; i < lines.length; i++) {
    if (lines[i].trim() === "ZipFile: |" && seen++ === n) {
      start = i + 1;
      break;
    }
  }
  assert.ok(start > 0, `ZipFile #${n} not found`);
  const indent = lines[start].match(/^ */)[0].length;
  const body = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() && line.match(/^ */)[0].length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

/** 条件付き書き込みだけを真似した、メモリ上の DynamoDB */
function load(n) {
  const items = new Map();
  class PutItemCommand { constructor(input) { this.input = input; } }
  class GetItemCommand { constructor(input) { this.input = input; } }
  class DynamoDBClient {
    async send(command) {
      const pk = (command.input.Item || command.input.Key).pk.S;
      if (command instanceof PutItemCommand) {
        if (command.input.ConditionExpression && items.has(pk)) {
          const error = new Error("exists");
          error.name = "ConditionalCheckFailedException";
          throw error;
        }
        items.set(pk, command.input.Item);
        return {};
      }
      return { Item: items.get(pk) };
    }
  }
  const mod = { exports: {} };
  const fakeRequire = (name) => {
    assert.equal(name, "@aws-sdk/client-dynamodb");
    return { DynamoDBClient, PutItemCommand, GetItemCommand };
  };
  // eslint-disable-next-line no-new-func
  new Function("require", "exports", "module", "process", "console", inlineCode(n))(
    fakeRequire, mod.exports, mod, { env: { TABLE_NAME: "t" } }, { error() {} }
  );
  return { handler: mod.exports.handler, items };
}

const REDEEM = 0;
const EVENTS = 1;
const device = "a".repeat(64);
const call = (handler, body) => handler({ body: typeof body === "string" ? body : JSON.stringify(body) });

test("inline code stays within the 4KB ZipFile limit", () => {
  for (const n of [REDEEM, EVENTS]) {
    const size = Buffer.byteLength(inlineCode(n));
    assert.ok(size <= 4096, `ZipFile #${n} is ${size} bytes`);
  }
});

// ---------- 特典の照合 ----------

test("redeem: the first redemption is accepted", async () => {
  const { handler, items } = load(REDEEM);
  const res = await call(handler, { deviceId: device, benefitId: "sato", platform: "ios" });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.match(body.redeemedAt, /^\d{4}-\d{2}-\d{2}T/);
  const item = items.get(`${device}#sato`);
  assert.equal(item.platform.S, "ios");
  assert.equal(item.kind.S, "redeem");
});

test("redeem: the same device cannot redeem the same coupon twice", async () => {
  const { handler } = load(REDEEM);
  const first = JSON.parse((await call(handler, { deviceId: device, benefitId: "sato" })).body);
  const again = await call(handler, { deviceId: device, benefitId: "sato" });
  assert.equal(again.statusCode, 409);
  const body = JSON.parse(again.body);
  assert.equal(body.reason, "already-redeemed");
  assert.equal(body.redeemedAt, first.redeemedAt);
});

test("redeem: each coupon and each device is counted separately", async () => {
  const { handler } = load(REDEEM);
  assert.equal((await call(handler, { deviceId: device, benefitId: "sato" })).statusCode, 200);
  assert.equal((await call(handler, { deviceId: device, benefitId: "complete" })).statusCode, 200);
  assert.equal((await call(handler, { deviceId: "b".repeat(64), benefitId: "sato" })).statusCode, 200);
});

test("redeem: bad requests are refused without writing", async () => {
  const { handler, items } = load(REDEEM);
  for (const body of [
    "not json",
    {},
    { deviceId: "short", benefitId: "sato" },
    { deviceId: device, benefitId: "free-lunch" },
    { deviceId: device.toUpperCase(), benefitId: "sato" },
  ]) {
    assert.equal((await call(handler, body)).statusCode, 400);
  }
  assert.equal(items.size, 0);
});

test("redeem: unknown platforms are stored as unknown and base64 bodies are read", async () => {
  const { handler, items } = load(REDEEM);
  const raw = Buffer.from(JSON.stringify({ deviceId: device, benefitId: "complete", platform: "<script>" })).toString("base64");
  const res = await handler({ body: raw, isBase64Encoded: true });
  assert.equal(res.statusCode, 200);
  assert.equal(items.get(`${device}#complete`).platform.S, "unknown");
});


// ---------- 利用状況 ----------

test("events: scans are stored one per device, spot and day", async () => {
  const { handler, items } = load(EVENTS);
  const scans = [
    { spotId: "christ", date: "2026-11-08", hour: 10 },
    { spotId: "onsen", date: "2026-11-08", hour: 15 },
    { spotId: "christ", date: "2026-11-09", hour: 0 },
  ];
  const res = await call(handler, { deviceId: device, platform: "android", scans });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).accepted, 3);
  assert.equal(items.size, 3);
  const item = items.get(`scan#2026-11-08#christ#${device}`);
  assert.equal(item.kind.S, "scan");
  assert.equal(item.platform.S, "android");
  assert.equal(item.hour.N, "10");

  // 電波が切れて送り直しても増えない
  await call(handler, { deviceId: device, scans });
  assert.equal(items.size, 3);
});

test("events: invalid entries are skipped, the rest are kept", async () => {
  const { handler, items } = load(EVENTS);
  const res = await call(handler, {
    deviceId: device,
    scans: [
      { spotId: "christ", date: "2026-11-08", hour: 9 },
      { spotId: "tokyo", date: "2026-11-08", hour: 9 },
      { spotId: "green", date: "2026-13-01", hour: 9 },
      { spotId: "green", date: "yesterday", hour: 9 },
      { spotId: "green", date: "2026-11-08", hour: 24 },
      { spotId: "green", date: "2026-11-08" },
      null,
    ],
  });
  assert.equal(JSON.parse(res.body).accepted, 1);
  assert.equal(items.size, 1);
});

test("events: malformed requests are refused", async () => {
  const { handler, items } = load(EVENTS);
  const many = Array.from({ length: 51 }, () => ({ spotId: "christ", date: "2026-11-08", hour: 9 }));
  for (const body of ["{", {}, { deviceId: device }, { deviceId: "x", scans: [] }, { deviceId: device, scans: many }]) {
    assert.equal((await call(handler, body)).statusCode, 400);
  }
  assert.equal(items.size, 0);
});

test("the spot list matches the app", () => {
  const dart = fs.readFileSync(path.join(__dirname, "..", "app", "lib", "logic.dart"), "utf8");
  const appSpots = [...dart.matchAll(/Spot\('([a-z-]+)',/g)].map((m) => m[1]).sort();
  const serverSpots = inlineCode(EVENTS).match(/SPOTS = new Set\(\[([^\]]+)\]/)[1].match(/"([a-z-]+)"/g).map((s) => s.slice(1, -1)).sort();
  assert.deepEqual(serverSpots, appSpots);
});

// ---------- 報告用の集計 ----------

const { buildReport } = require("./report.js");
const scanItem = (date, spotId, d, hour = 10, platform = "ios") => ({
  kind: { S: "scan" }, date: { S: date }, spotId: { S: spotId }, device: { S: d }, hour: { N: String(hour) }, platform: { S: platform },
});
const rows = (text) => text.trim().split("\n");

test("report: monthly summary counts devices, new vs returning, completion and coupons", () => {
  const all = ["christ", "green", "office", "onsen", "herai", "nishikoshi"];
  const items = [
    ...all.slice(0, 3).map((s) => scanItem("2026-11-08", s, "d1")), // 2026-11-08 は日曜
    ...all.slice(3).map((s) => scanItem("2026-11-09", s, "d1")), // d1 は11月に6か所達成
    scanItem("2026-11-09", "christ", "d2", 14, "android"),
    scanItem("2026-12-01", "green", "d1"), // d1 は12月はリピーター
    scanItem("2026-12-01", "green", "d3"),
    { kind: { S: "redeem" }, benefitId: { S: "sato" }, redeemedAt: { S: "2026-11-30T16:00:00.000Z" } }, // 日本時間 12/1
    { kind: { S: "redeem" }, benefitId: { S: "complete" }, redeemedAt: { S: "2026-11-10T01:00:00.000Z" } },
  ];
  const { files, summary } = buildReport(items);
  const monthly = rows(files["01_月別サマリー.csv"]);
  // 月,端末,初めて,リピーター,のべ日数,読み取り,平均スポット,達成,さとのきみ,20%,iPhone,Android
  assert.equal(monthly[1], "2026-11,2,2,0,3,7,2.3,1,0,1,1,1");
  assert.equal(monthly[2], "2026-12,2,1,1,2,2,1.0,0,1,0,2,0");
  assert.match(summary, /利用した端末数：3 台（2日以上来訪：1 台）/);
  assert.match(summary, /全6か所を達成した端末：1 台/);
});

test("report: weekday, hour, spread and repeat tables", () => {
  const items = [
    scanItem("2026-11-08", "christ", "d1", 10), // 日
    scanItem("2026-11-08", "onsen", "d1", 15),
    scanItem("2026-11-09", "christ", "d2", 10), // 月
    scanItem("2026-11-15", "christ", "d2", 11), // 日（d2 は2日目）
  ];
  const { files } = buildReport(items);
  const weekday = rows(files["03_曜日別.csv"]);
  assert.equal(weekday[1], "月,1,1");
  assert.equal(weekday[7], "日,3,2");
  const hour = rows(files["04_時間帯別.csv"]);
  assert.equal(hour[11], "10時台,2,50%");
  const tour = rows(files["06_回遊.csv"]);
  assert.equal(tour[1], "1か所,2,66.7%");
  assert.equal(tour[2], "2か所,1,33.3%");
  assert.ok(tour.includes("キリストの墓 と 新郷温泉館,1,"));
  const repeat = rows(files["07_来訪日数.csv"]);
  assert.equal(repeat[1], "1日,1,50%");
  assert.equal(repeat[2], "2日,1,50%");
  const daily = rows(files["05_日別.csv"]);
  assert.equal(daily[1], "2026-11-08,日,1,2");
});

test("report: empty data still produces every file", () => {
  const { files, summary } = buildReport([]);
  assert.equal(Object.keys(files).length, 7);
  assert.match(summary, /データなし/);
});

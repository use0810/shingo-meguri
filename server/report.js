"use strict";

// 利用状況を集計して、役場への報告用の資料（CSV と要約）を作る。
//
//   aws dynamodb scan --region ap-northeast-1 --table-name <TableName> --output json > records.json
//   node server/report.js records.json report/
//
// 出力するのは件数・端末数だけで、端末IDそのものは出さない。
// CSV は Excel でそのまま開けるよう BOM 付きの UTF-8。

const fs = require("node:fs");
const path = require("node:path");

const SPOTS = {
  christ: "キリストの墓",
  green: "グリーンパーク",
  office: "新郷村役場",
  onsen: "新郷温泉館",
  herai: "戸来三嶽神社",
  nishikoshi: "西越三嶽神社",
};
const SPOT_IDS = Object.keys(SPOTS);
const BENEFITS = { sato: "さとのきみ一本クーポン", complete: "20%オフクーポン" };
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

const inc = (map, key, by = 1) => map.set(key, (map.get(key) || 0) + by);
const weekday = (date) => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
const pct = (part, whole) => (whole ? `${Math.round((part / whole) * 1000) / 10}%` : "0%");
const csv = (rows) => rows.map((cols) => cols.map(cell).join(",")).join("\n") + "\n";
const cell = (v) => (typeof v === "string" && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : String(v));

/** DynamoDB の Scan 結果（Items）から、読み取りと特典利用を取り出す */
function parse(items) {
  const scans = [];
  const redeems = [];
  for (const item of items) {
    if (item.kind?.S === "scan") {
      scans.push({
        date: item.date.S,
        month: item.date.S.slice(0, 7),
        spot: item.spotId.S,
        hour: item.hour ? Number(item.hour.N) : null,
        device: item.device.S,
        platform: item.platform?.S || "unknown",
      });
    } else if (item.kind?.S === "redeem") {
      // 日本時間の日付に直す
      const jst = new Date(new Date(item.redeemedAt.S).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      redeems.push({ date: jst, month: jst.slice(0, 7), benefit: item.benefitId.S });
    }
  }
  scans.sort((a, b) => a.date.localeCompare(b.date));
  return { scans, redeems };
}

function buildReport(items) {
  const { scans, redeems } = parse(items);
  const months = [...new Set([...scans.map((s) => s.month), ...redeems.map((r) => r.month)])].sort();

  // 端末ごと・日ごとのまとまり
  const visits = new Map(); // `${device}|${date}` → Set(spot)
  const firstMonth = new Map(); // device → 初めて使った月
  const deviceDays = new Map(); // device → Set(date)
  const completedOn = new Map(); // device → 6か所目を達成した月
  const seenSpots = new Map(); // device → Set(spot)
  for (const s of scans) {
    const key = `${s.device}|${s.date}`;
    if (!visits.has(key)) visits.set(key, new Set());
    visits.get(key).add(s.spot);
    if (!firstMonth.has(s.device)) firstMonth.set(s.device, s.month);
    if (!deviceDays.has(s.device)) deviceDays.set(s.device, new Set());
    deviceDays.get(s.device).add(s.date);
    if (!seenSpots.has(s.device)) seenSpots.set(s.device, new Set());
    const seen = seenSpots.get(s.device);
    seen.add(s.spot);
    if (seen.size === SPOT_IDS.length && !completedOn.has(s.device)) completedOn.set(s.device, s.month);
  }

  // ---- 01 月別サマリー ----
  const monthly = [[
    "月", "利用した端末数", "うち初めての端末", "うちリピーター", "来訪のべ日数", "読み取り件数",
    "1回の来訪で回ったスポット数（平均）", "全6か所を達成した端末", `${BENEFITS.sato}の利用`, `${BENEFITS.complete}の利用`,
    "iPhone の端末", "Android の端末",
  ]];
  for (const m of months) {
    const inMonth = scans.filter((s) => s.month === m);
    const devices = new Set(inMonth.map((s) => s.device));
    const newDevices = [...devices].filter((d) => firstMonth.get(d) === m).length;
    const days = new Set(inMonth.map((s) => `${s.device}|${s.date}`)).size;
    const platform = (p) => new Set(inMonth.filter((s) => s.platform === p).map((s) => s.device)).size;
    monthly.push([
      m, devices.size, newDevices, devices.size - newDevices, days, inMonth.length,
      days ? (inMonth.length / days).toFixed(1) : "0.0",
      [...completedOn.values()].filter((cm) => cm === m).length,
      redeems.filter((r) => r.month === m && r.benefit === "sato").length,
      redeems.filter((r) => r.month === m && r.benefit === "complete").length,
      platform("ios"), platform("android"),
    ]);
  }

  // ---- 02 スポット別 ----
  const spotRows = [["スポット", ...months.map((m) => `${m} 読み取り`), "読み取り合計", "訪れた端末数（累計）", "全端末に占める割合"]];
  const allDevices = new Set(scans.map((s) => s.device));
  for (const id of SPOT_IDS) {
    const of = scans.filter((s) => s.spot === id);
    const devices = new Set(of.map((s) => s.device)).size;
    spotRows.push([SPOTS[id], ...months.map((m) => of.filter((s) => s.month === m).length), of.length, devices, pct(devices, allDevices.size)]);
  }

  // ---- 03 曜日別 ----
  const byWeekday = new Map();
  const daysByWeekday = new Map();
  for (const s of scans) inc(byWeekday, weekday(s.date));
  for (const key of visits.keys()) inc(daysByWeekday, weekday(key.split("|")[1]));
  const weekdayRows = [["曜日", "読み取り件数", "来訪のべ日数"]];
  for (const w of ["月", "火", "水", "木", "金", "土", "日"]) weekdayRows.push([w, byWeekday.get(w) || 0, daysByWeekday.get(w) || 0]);

  // ---- 04 時間帯別 ----
  const byHour = new Map();
  for (const s of scans) if (s.hour !== null) inc(byHour, s.hour);
  const hourRows = [["時間帯", "読み取り件数", "割合"]];
  const withHour = [...byHour.values()].reduce((a, b) => a + b, 0);
  for (let h = 0; h < 24; h++) hourRows.push([`${h}時台`, byHour.get(h) || 0, pct(byHour.get(h) || 0, withHour)]);

  // ---- 05 日別 ----
  const byDate = new Map();
  for (const s of scans) {
    if (!byDate.has(s.date)) byDate.set(s.date, { devices: new Set(), count: 0 });
    const d = byDate.get(s.date);
    d.devices.add(s.device);
    d.count++;
  }
  const dateRows = [["日付", "曜日", "利用した端末数", "読み取り件数"]];
  for (const [date, d] of [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    dateRows.push([date, weekday(date), d.devices.size, d.count]);
  }

  // ---- 06 回遊 ----
  const spread = new Map();
  const pairs = new Map();
  for (const spots of visits.values()) {
    inc(spread, spots.size);
    const list = [...spots].sort((a, b) => SPOT_IDS.indexOf(a) - SPOT_IDS.indexOf(b));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) inc(pairs, `${SPOTS[list[i]]} と ${SPOTS[list[j]]}`);
    }
  }
  const tourRows = [["1回の来訪で回ったスポット数", "来訪のべ日数", "割合"]];
  for (let n = 1; n <= SPOT_IDS.length; n++) tourRows.push([`${n}か所`, spread.get(n) || 0, pct(spread.get(n) || 0, visits.size)]);
  tourRows.push([], ["同じ日によく一緒に回られた組み合わせ", "来訪のべ日数", ""]);
  for (const [pair, count] of [...pairs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) tourRows.push([pair, count, ""]);

  // ---- 07 来訪日数 ----
  const repeat = new Map();
  for (const days of deviceDays.values()) inc(repeat, Math.min(days.size, 4));
  const repeatRows = [["来訪した日数", "端末数", "割合"]];
  for (const [n, label] of [[1, "1日"], [2, "2日"], [3, "3日"], [4, "4日以上"]]) {
    repeatRows.push([label, repeat.get(n) || 0, pct(repeat.get(n) || 0, deviceDays.size)]);
  }

  // ---- 要約 ----
  const top = (map, n, fmt) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(fmt).join("、") || "なし";
  const spotCount = new Map(SPOT_IDS.map((id) => [SPOTS[id], scans.filter((s) => s.spot === id).length]));
  const summary = [
    "新郷観光アプリ 利用状況の要約",
    "",
    `集計期間：${scans.length ? `${scans[0].date} 〜 ${scans[scans.length - 1].date}` : "データなし"}`,
    `利用した端末数：${allDevices.size} 台（2日以上来訪：${[...deviceDays.values()].filter((d) => d.size >= 2).length} 台）`,
    `読み取り件数：${scans.length} 件／来訪のべ日数：${visits.size} 日`,
    `1回の来訪で回ったスポット数：平均 ${visits.size ? (scans.length / visits.size).toFixed(1) : "0.0"} か所`,
    `全6か所を達成した端末：${completedOn.size} 台`,
    `人気のスポット：${top(spotCount, 3, ([name, c]) => `${name}（${c}件）`)}`,
    `よく使われる曜日：${top(byWeekday, 2, ([w, c]) => `${w}曜（${c}件）`)}`,
    `よく使われる時間帯：${top(byHour, 2, ([h, c]) => `${h}時台（${c}件）`)}`,
    `クーポンの利用：${BENEFITS.sato} ${redeems.filter((r) => r.benefit === "sato").length} 件、${BENEFITS.complete} ${redeems.filter((r) => r.benefit === "complete").length} 件`,
    "",
    "※ 端末数はアプリを入れたスマホの台数です。1台を複数人で使う場合や、1人が複数台を使う場合があります。",
  ].join("\n");

  return {
    files: {
      "01_月別サマリー.csv": csv(monthly),
      "02_スポット別.csv": csv(spotRows),
      "03_曜日別.csv": csv(weekdayRows),
      "04_時間帯別.csv": csv(hourRows),
      "05_日別.csv": csv(dateRows),
      "06_回遊.csv": csv(tourRows),
      "07_来訪日数.csv": csv(repeatRows),
    },
    summary,
  };
}

if (require.main === module) {
  const [file, outDir = "report"] = process.argv.slice(2);
  if (!file) {
    console.error("使い方: node server/report.js records.json [出力フォルダ]");
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const { files, summary } = buildReport(data.Items || []);
  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(outDir, name), "﻿" + text);
  fs.writeFileSync(path.join(outDir, "00_要約.txt"), summary + "\n");
  console.log(summary);
  console.log(`\n${outDir} に保存しました`);
}

module.exports = { buildReport };

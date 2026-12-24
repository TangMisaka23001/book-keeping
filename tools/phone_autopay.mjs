#!/usr/bin/env node
// 预存话费月租自动扣款：找出当月（以及漏记的往月）尚未入账的「话费余额（预存扣）」月付订阅，
// 在对应月份的交易文件里补记扣款，并输出各卡余额与下次扣款是否充足。
//
// 用法：
//   node tools/phone_autopay.mjs              # 记账到当前月份
//   node tools/phone_autopay.mjs --dry-run    # 只看将要补记什么，不写文件
//   node tools/phone_autopay.mjs --through=2026-12
//
// 输出为 JSON，供定时任务读取。

import fs from "node:fs";
import path from "node:path";
import { ROOT, listBeanFiles, parse, postings } from "./ledger-core.mjs";

const TIME_ZONE = "Asia/Shanghai";
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const throughArg = args.find((a) => a.startsWith("--through="))?.slice("--through=".length);

function currentMonth() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
  }).format(new Date()).split("-");
  return `${parts[0]}-${parts[1]}`;
}

function monthList(start, end) {
  const out = [];
  let [y, m] = start.split("-").map(Number);
  const [ey, em] = end.split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

function nextMonthAfter(month) {
  let [y, m] = month.split("-").map(Number);
  m += 1;
  if (m > 12) { m = 1; y += 1; }
  return `${y}-${String(m).padStart(2, "0")}`;
}

function parseMoney(raw) {
  const s = String(raw).replace(/\s+/g, "");
  let m = s.match(/^(HK\$|\$|¥)([\d.,]+)$/);
  if (m) {
    const currency = m[1] === "HK$" ? "HKD" : m[1] === "$" ? "USD" : "CNY";
    return { amount: Number(m[2].replace(/,/g, "")), currency };
  }
  m = s.match(/^([\d.,]+)([A-Z]{3})$/);
  if (m) return { amount: Number(m[1].replace(/,/g, "")), currency: m[2] };
  throw new Error(`无法解析金额「${raw}」`);
}

function readSubscriptions() {
  const file = path.join(ROOT, "subscriptions.md");
  const text = fs.readFileSync(file, "utf8");
  const section = text.split(/^##\s+/m).find((s) => s.startsWith("在用"));
  if (!section) throw new Error("subscriptions.md 中找不到「## 在用」小节");
  let header = null;
  const rows = [];
  for (const raw of section.split(/\r?\n/)) {
    if (!raw.trim().startsWith("|")) continue;
    const cells = raw.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    if (!header) { header = cells; continue; }
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    if (cells.every((c) => c === "" || c === "—" || c === "-")) continue;
    rows.push(Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])));
  }
  return rows;
}

function assetAccount(name) {
  if (name.includes("广电")) return "Assets:PhoneBalance:Guangdian";
  if (name.includes("移动")) return "Assets:PhoneBalance:Mobile";
  if (name.includes("香港")) return "Assets:PhoneBalance:HK";
  return null;
}

function loadCards() {
  const rows = readSubscriptions();
  const cards = [];
  for (const r of rows) {
    const name = r["订阅"];
    if (!name || !String(r["状态"]).includes("在用")) continue;
    if (!String(r["支付方式"]).includes("预存")) continue;
    if (r["周期"] !== "月付") continue;
    if (!/^每月\s*1\s*号/.test(r["扣费日"] || "")) continue;
    const { amount, currency } = parseMoney(r["金额"]);
    const asset = assetAccount(name);
    if (!asset) throw new Error(`订阅「${name}」是预存月付，但无法映射到预存余额账户`);
    const startMatch = String(r["状态"]).match(/从\s*(\d{4}-\d{2})\s*起记账/);
    cards.push({
      name,
      asset,
      expense: "Expenses:Phone",
      amount,
      currency,
      startMonth: startMatch ? startMatch[1] : currentMonth(),
    });
  }
  return cards;
}

function hasDeduction(parsed, card, month) {
  const date = `${month}-01`;
  return parsed.txns.some((t) =>
    t.date === date &&
    t.postings.some((p) => p.account === card.asset && p.amount !== null && Math.abs(p.amount + card.amount) < 0.001)
  );
}

function monthFile(month) {
  return path.join(ROOT, "transactions", `${month}.bean`);
}

function appendDeduction(card, month, dryRun) {
  const file = monthFile(month);
  if (!fs.existsSync(file)) {
    if (dryRun) return;
    const [y, m] = month.split("-");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `;; ${y} 年 ${Number(m)} 月交易\n`, "utf8");
  } else {
    const text = fs.readFileSync(file, "utf8");
    if (text && !text.endsWith("\n")) fs.writeFileSync(file, text + "\n", "utf8");
  }
  if (dryRun) return;
  const amount = card.amount.toFixed(2);
  const block = [
    "",
    `${month}-01 * "${card.name}" "月租 ${card.amount} 元（从话费余额扣）"`,
    `  ${card.expense.padEnd(30)} ${amount} ${card.currency}`,
    `  ${card.asset.padEnd(30)} -${amount} ${card.currency}`,
    "",
  ].join("\n");
  fs.appendFileSync(file, block, "utf8");
}

function balances(parsed, pending) {
  const map = new Map();
  for (const p of postings(parsed)) {
    if (!p.account.startsWith("Assets:PhoneBalance:")) continue;
    map.set(p.account, (map.get(p.account) || 0) + p.amount);
  }
  for (const p of pending) {
    map.set(p.account, (map.get(p.account) || 0) + p.amount);
  }
  return map;
}

const through = throughArg || currentMonth();
if (!/^\d{4}-\d{2}$/.test(through)) throw new Error(`--through 需要 YYYY-MM，收到「${through}」`);

const cards = loadCards();
const parsedBefore = parse(listBeanFiles());
const added = [];
const pendingPostings = [];

for (const card of cards) {
  for (const month of monthList(card.startMonth, through)) {
    if (hasDeduction(parsedBefore, card, month) || added.some((a) => a.name === card.name && a.month === month)) continue;
    appendDeduction(card, month, dryRun);
    added.push({ name: card.name, month, amount: card.amount, currency: card.currency });
    pendingPostings.push({ account: card.expense, amount: card.amount, currency: card.currency });
    pendingPostings.push({ account: card.asset, amount: -card.amount, currency: card.currency });
  }
}

const finals = dryRun ? balances(parsedBefore, pendingPostings) : balances(parse(listBeanFiles()), []);
const nextMonth = nextMonthAfter(through);

const result = {
  throughMonth: through,
  dryRun,
  added,
  cards: cards.map((card) => {
    const balance = Math.round((finals.get(card.asset) || 0) * 100) / 100;
    return {
      name: card.name,
      asset: card.asset,
      monthlyFee: card.amount,
      currency: card.currency,
      balance,
      nextDueDate: `${nextMonth}-01`,
      insufficientForNext: balance < card.amount,
      shortfall: Math.max(0, Math.round((card.amount - balance) * 100) / 100),
    };
  }),
};

console.log(JSON.stringify(result, null, 2));

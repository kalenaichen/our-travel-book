// Our Travel Book — pure ledger math (no Firebase, no DOM). Tested with node.
// Currencies settle independently. Card charges in foreign currency settle in
// TWD once the actual TWD amount is back-entered (twdAmount); until then they
// are 待補登 and excluded from formal settlement.

export const MINOR = { JPY: 1, TWD: 1, CNY: 100, THB: 100, USD: 100, EUR: 100, KRW: 1 };
export const minorOf = c => MINOR[c] || 100;
// Round-up unit for top-up suggestions.
export const TOPUP_UNIT = { JPY: 1000, TWD: 100 };
export const topupUnitOf = c => TOPUP_UNIT[c] || 10;

const r2 = n => Math.round(n * 100) / 100;

// Split `amount` among [{name, weight}] in minor units; remainder goes one
// unit at a time to the first splitters (1000/3 -> 334/333/333).
export function splitShares(amount, splitters, currency) {
  const minor = minorOf(currency);
  const totalMinor = Math.round(amount * minor);
  const weights = splitters.map(s => Math.max(0, Number(s.weight) || 0));
  const wSum = weights.reduce((a, b) => a + b, 0);
  const out = {};
  if (!splitters.length || wSum <= 0) return out;
  let assigned = 0;
  const exact = splitters.map((s, i) => (totalMinor * weights[i]) / wSum);
  const base = exact.map(v => Math.floor(v));
  assigned = base.reduce((a, b) => a + b, 0);
  let rem = totalMinor - assigned;
  // largest fractional part first, ties keep participant order
  const order = splitters.map((s, i) => i).sort((a, b) => (exact[b] - base[b]) - (exact[a] - base[a]) || a - b);
  for (const i of order) { if (rem <= 0) break; base[i] += 1; rem -= 1; }
  splitters.forEach((s, i) => { out[s.name] = (out[s.name] || 0) + base[i] / minor; });
  return out;
}

// Normalise an expense doc (new or legacy v1 shape) into a canonical record.
// Legacy methods: 現金公費 / 個人代墊 / 信用卡 / 轉帳.
export function normaliseExpense(x, participants) {
  const e = { ...x };
  // Legacy method-only shapes.
  if (!e.source) {
    if (e.method === "個人代墊") { e.source = "personal"; e.fundEligible = true; e.method = "現金"; }
    else if (e.method === "現金公費") { e.source = "fund"; e.method = "現金"; }
    else if (e.method === "信用卡") { e.source = "personal"; e.fundEligible = true; e.method = "信用卡"; e.cardholder = e.cardholder || e.payer; }
    else if (e.method === "轉帳") { e.source = "fund"; e.method = "轉帳"; }
    else { e.source = "fund"; e.method = e.method || "現金"; }
  }
  // Canonical model (Space): cash fund = source fund, payer null;
  // card fund = personal + 信用卡 + fundEligible; personal advance =
  // personal + fundEligible勾選. fundBorne is the old name of fundEligible.
  if (e.fundEligible === undefined) e.fundEligible = e.fundBorne;
  if (e.source === "fund" && e.method === "信用卡") {
    // Old formal card-fund records.
    e.source = "personal"; e.fundEligible = true;
    e.cardholder = e.cardholder || e.payer; e.payer = e.cardholder;
  } else if (e.source === "fund" && e.reimbursed && e.payer) {
    // Old formal record ticked 已從公費償還 on a 公費支出 (e.g. 今料 ¥2,000,
    // payer 花): that is a personal advance already repaid by the fund.
    e.source = "personal"; e.fundEligible = true; e.legacyReimbursed = true;
  }
  if (e.source === "personal" && e.fundEligible === undefined) e.fundEligible = true;
  e.fundBorne = e.source === "personal" ? !!e.fundEligible : false;
  if (e.source === "fund") { e.payer = null; e.cardholder = null; e.fundEligible = false; }
  if (e.method === "信用卡" && e.source === "personal") {
    e.cardholder = e.cardholder || e.payer; e.payer = e.cardholder;
  }
  if (e.split === undefined) e.split = true;
  if (!Array.isArray(e.splitParticipants) || !e.splitParticipants.length) {
    e.splitParticipants = participants.filter(p => (Number(p.weight) || 0) > 0).map(p => p.name);
  }
  e.amount = Number(e.amount) || 0;
  e.twdAmount = e.twdAmount === null || e.twdAmount === undefined || e.twdAmount === "" ? null : Number(e.twdAmount);
  return e;
}

// Bound reimbursement records (wallet 償還代墊) summed per expense, in the
// expense's effective settlement currency. Legacy boolean reimbursed with no
// bound records counts as fully repaid.
export function reimbursedFor(e, reimbursements = []) {
  const eff = effectiveAmount(e);
  if (!eff) return 0;
  const bound = (reimbursements || []).filter(r => r.expenseId === e.id && r.currency === eff.currency);
  if (bound.length) return Math.min(eff.amount, r2(bound.reduce((a, r) => a + (Number(r.amount) || 0), 0)));
  return e.reimbursed ? eff.amount : 0;
}

// Effective settlement currency/amount for an expense, or null if 待補登.
export function effectiveAmount(e) {
  if (e.method === "信用卡" && e.currency !== "TWD") {
    if (e.twdAmount === null || !(e.twdAmount > 0)) return null; // 待補登
    return { currency: "TWD", amount: e.twdAmount };
  }
  return { currency: e.currency, amount: e.amount };
}

// Who bears an expense (Space semantics): checked splitters use the weight
// snapshot saved on the expense (falling back to current member weight; a
// manually checked weight-0 member counts as 1). No-split cash-fund expenses
// are borne by all weighted members; no-split personal/card expenses are
// borne by the payer themselves.
export function splittersFor(e, participants) {
  if (e.split) {
    return (e.splitParticipants || []).map(name => {
      const snap = e.splitWeights && e.splitWeights[name];
      const cur = participants.find(pp => pp.name === name);
      const w = Number(snap !== undefined ? snap : cur?.weight) || 0;
      return { name, weight: w > 0 ? w : 1 };
    });
  }
  if (e.source === "fund") {
    const weighted = participants.filter(pp => (Number(pp.weight) || 0) > 0)
      .map(pp => ({ name: pp.name, weight: Number(pp.weight) }));
    return weighted.length ? weighted : participants.map(pp => ({ name: pp.name, weight: 1 }));
  }
  const payer = e.method === "信用卡" ? (e.cardholder || e.payer) : e.payer;
  return payer ? [{ name: payer, weight: 1 }] : [];
}

function blankPerson() {
  return { contributed: 0, advancePaid: 0, reimbursed: 0, cardPaid: 0,
           owedFundCash: 0, owedAdvance: 0, owedCard: 0, owedByCategory: {}, net: 0 };
}

// Compute one currency pool (fund side). Returns per-person figures, fund
// cash balance, and clearing records (fund <-> person).
export function computeCurrencyPool(currency, participants, contributions, expenses, reimbursements = []) {
  const people = {};
  participants.forEach(p => { people[p.name] = blankPerson(); });
  const ensure = n => (people[n] = people[n] || blankPerson());
  let contribTotal = 0, fundCashSpend = 0, reimbursedTotal = 0;
  const byCategory = {};

  for (const c of contributions) {
    if (c.currency !== currency) continue;
    const amt = Number(c.amount) || 0;
    ensure(c.payer).contributed = r2(ensure(c.payer).contributed + amt);
    contribTotal = r2(contribTotal + amt);
  }

  for (const raw of expenses) {
    const e = normaliseExpense(raw, participants);
    const eff = effectiveAmount(e);
    if (!eff || eff.currency !== currency) continue;
    const isCard = e.method === "信用卡";
    const isFundCash = e.source === "fund" && !isCard;
    const isAdvance = e.source === "personal" && e.fundEligible;   // incl. card fund
    if (!isFundCash && !isAdvance) continue;                       // non-fund handled separately
    const splitters = splittersFor(e, participants);
    const shares = splitShares(eff.amount, splitters, currency);
    byCategory[e.category || "其他"] = r2((byCategory[e.category || "其他"] || 0) + eff.amount);
    if (isFundCash) fundCashSpend = r2(fundCashSpend + eff.amount);
    if (isAdvance) {
      const payer = isCard ? (e.cardholder || e.payer) : e.payer;
      const pp = ensure(payer);
      if (isCard) pp.cardPaid = r2(pp.cardPaid + eff.amount); else pp.advancePaid = r2(pp.advancePaid + eff.amount);
      const repaid = reimbursedFor(e, reimbursements);
      if (repaid > 0) { pp.reimbursed = r2(pp.reimbursed + repaid); reimbursedTotal = r2(reimbursedTotal + repaid); }
    }
    for (const [name, share] of Object.entries(shares)) {
      const pp = ensure(name);
      if (isFundCash) pp.owedFundCash = r2(pp.owedFundCash + share);
      else if (isCard) pp.owedCard = r2(pp.owedCard + share);
      else pp.owedAdvance = r2(pp.owedAdvance + share);
      const cat = e.category || "其他";
      pp.owedByCategory[cat] = r2((pp.owedByCategory[cat] || 0) + share);
    }
  }

  const fundBalance = r2(contribTotal - fundCashSpend - reimbursedTotal);
  for (const p of Object.values(people)) {
    const paid = p.contributed + p.advancePaid + p.cardPaid - p.reimbursed;
    const owed = p.owedFundCash + p.owedAdvance + p.owedCard;
    p.paid = r2(paid); p.owed = r2(owed); p.net = r2(paid - owed);
  }
  // Clearing: negative net tops up the fund; fund refunds/reimburses positive
  // net. Fund-first reimbursement is inherent: advances are in `paid`, so the
  // advancer's refund includes their unreimbursed advance before any surplus
  // is returned proportionally through each person's own net.
  const clearings = [];
  for (const p of participants) {
    const pp = people[p.name]; if (!pp) continue;
    // 1) Fund first reimburses unreimbursed personal advances / card charges.
    const advanceDue = r2(pp.advancePaid + pp.cardPaid - pp.reimbursed);
    if (advanceDue > 0) clearings.push({ from: "公費", to: p.name, amount: advanceDue, currency, kind: "reimburse" });
    // 2) Remaining net is refunded from, or topped up into, the fund.
    const residual = r2(pp.net - Math.max(0, advanceDue));
    if (residual > 0) clearings.push({ from: "公費", to: p.name, amount: residual, currency, kind: "refund" });
    else if (residual < 0) clearings.push({ from: p.name, to: "公費", amount: -residual, currency, kind: "topup" });
  }
  const cardTotal = r2(Object.values(people).reduce((a, p) => a + p.cardPaid, 0));
  const unreimbursed = r2(Object.values(people).reduce((a, p) => a + Math.max(0, p.advancePaid + p.cardPaid - p.reimbursed), 0));
  return { currency, people, contribTotal, fundCashSpend, reimbursedTotal, fundBalance, byCategory, clearings, cardTotal, unreimbursed };
}

// Non-fund personal expenses: person-to-person netting, greedy matching.
export function computeNonFund(currency, participants, expenses) {
  const net = {}; const detail = {};
  participants.forEach(p => { net[p.name] = 0; detail[p.name] = { paid: 0, owed: 0, owedByCategory: {} }; });
  const ensure = n => { if (!(n in net)) { net[n] = 0; detail[n] = { paid: 0, owed: 0, owedByCategory: {} }; } return net[n]; };
  for (const raw of expenses) {
    const e = normaliseExpense(raw, participants);
    if (e.source !== "personal" || e.fundEligible) continue;
    const eff = effectiveAmount(e);
    if (!eff || eff.currency !== currency) continue;
    const payer = e.method === "信用卡" ? (e.cardholder || e.payer) : e.payer;
    ensure(payer); net[payer] = r2(net[payer] + eff.amount);
    detail[payer].paid = r2(detail[payer].paid + eff.amount);
    const splitters = splittersFor(e, participants);
    for (const [name, share] of Object.entries(splitShares(eff.amount, splitters, currency))) {
      ensure(name); net[name] = r2(net[name] - share);
      detail[name].owed = r2(detail[name].owed + share);
      const cat = e.category || "其他";
      detail[name].owedByCategory[cat] = r2((detail[name].owedByCategory[cat] || 0) + share);
    }
  }
  const debtors = Object.entries(net).filter(([, v]) => v < 0).map(([n, v]) => ({ n, v: -v })).sort((a, b) => b.v - a.v);
  const creditors = Object.entries(net).filter(([, v]) => v > 0).map(([n, v]) => ({ n, v })).sort((a, b) => b.v - a.v);
  const clearings = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amt = r2(Math.min(debtors[i].v, creditors[j].v));
    if (amt > 0) clearings.push({ from: debtors[i].n, to: creditors[j].n, amount: amt, currency, kind: "personal" });
    debtors[i].v = r2(debtors[i].v - amt); creditors[j].v = r2(creditors[j].v - amt);
    if (debtors[i].v <= 0) i++; if (creditors[j].v <= 0) j++;
  }
  return { currency, net, detail, clearings };
}

export function currenciesInPlay(contributions, expenses, participants, reimbursements = []) {
  const set = new Set();
  contributions.forEach(c => { if (Number(c.amount) > 0) set.add(c.currency); });
  expenses.forEach(raw => {
    const e = normaliseExpense(raw, participants);
    const eff = effectiveAmount(e);
    if (eff) set.add(eff.currency); // 待補登 card excluded until TWD back-entered
  });
  (reimbursements || []).forEach(r => { if (Number(r.amount) > 0) set.add(r.currency); });
  const order = ["JPY", "TWD", "THB", "CNY", "USD", "EUR", "KRW"];
  return [...set].sort((a, b) => (order.indexOf(a) + 99 * (order.indexOf(a) < 0)) - (order.indexOf(b) + 99 * (order.indexOf(b) < 0)));
}

export function pendingCardExpenses(expenses, participants) {
  return expenses.map(x => normaliseExpense(x, participants))
    .filter(e => e.method === "信用卡" && e.currency !== "TWD" && effectiveAmount(e) === null);
}

// Cash-fund balance + top-up suggestion for one currency.
export function fundWallet(currency, participants, contributions, expenses, safetyLevel = 0, reimbursements = []) {
  const pool = computeCurrencyPool(currency, participants, contributions, expenses, reimbursements);
  const balance = pool.fundBalance;
  const need = r2(Math.max(0, safetyLevel - balance));
  const unit = topupUnitOf(currency);
  const weighted = participants.filter(p => (Number(p.weight) || 0) > 0);
  const wSum = weighted.reduce((a, p) => a + Number(p.weight), 0);
  const suggestions = need > 0 && wSum > 0 ? weighted.map(p => ({
    name: p.name,
    amount: Math.ceil((need * Number(p.weight) / wSum) / unit) * unit,
  })) : [];
  const suggestedTotal = suggestions.reduce((a, s) => a + s.amount, 0);
  // Credit-card sub-account (this currency's card charges, settled here).
  const cardList = expenses.map(x => normaliseExpense(x, participants)).filter(e => {
    if (e.method !== "信用卡") return false;
    const eff = effectiveAmount(e);
    return e.fundEligible && (eff ? eff.currency === currency : currency === "TWD");
  });
  return { ...pool, balance, safetyLevel, need, suggestions, suggestedTotal,
           projectedBalance: r2(balance + suggestedTotal), cardList };
}

// Fingerprint of everything that affects settlement; any change invalidates.
export function ledgerFingerprint(contributions, expenses, participants, reimbursements = []) {
  const parts = [];
  const sorted = arr => [...arr].sort((a, b) => String(a.id || "").localeCompare(String(b.id || "")));
  for (const c of sorted(contributions)) parts.push(["c", c.payer, c.amount, c.currency, c.date, c.method].join("|"));
  for (const raw of sorted(expenses)) {
    const e = normaliseExpense(raw, participants);
    parts.push(["e", e.date, e.category, e.title, e.amount, e.currency, e.payer, e.source, e.fundEligible, e.method,
                e.cardholder || "", e.twdAmount ?? "", !!e.reimbursed, e.split, (e.splitParticipants || []).join(","),
                e.splitWeights ? Object.keys(e.splitWeights).sort().map(k => k + ":" + e.splitWeights[k]).join(",") : ""].join("|"));
  }
  for (const r of sorted(reimbursements || [])) parts.push(["r", r.expenseId, r.amount, r.currency, r.date].join("|"));
  let h = 5381; const s = parts.join("\n");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return "fp" + h.toString(36) + "-" + parts.length;
}

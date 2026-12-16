import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { getFirestore, collection, query, where, getDocs, addDoc, doc, setDoc, updateDoc, deleteDoc, serverTimestamp, orderBy } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { normaliseExpense, effectiveAmount, computeCurrencyPool, computeNonFund, currenciesInPlay, pendingCardExpenses, fundWallet, ledgerFingerprint } from "./ledger-math.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmt = (cur, n) => `${cur} ${Number(n || 0).toLocaleString(undefined, {maximumFractionDigits: 2})}`;
const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0"); };
let currentTrip = null, expenses = [], contributions = [], settlements = [], clearings = [];
let editingExpenseId = null, editingContribId = null, settleCurrency = null, rulesOutdated = false, activeTab = "overview";

function msg(el, text, cls = "notice") { el.innerHTML = text ? `<div class="notice ${cls}">${esc(text)}</div>` : ""; }
function friendly(e) {
  const c = e?.code || "";
  if (c.includes("unauthorized-domain")) return "本站網域尚未加入 Firebase 授權網域，請管理員依 SETUP.md 設定後再試。";
  if (c.includes("operation-not-allowed")) return "此登入方式尚未在 Firebase 啟用，請管理員啟用 Google 或 Email/密碼登入。";
  if (c.includes("permission-denied")) return "沒有權限：若公費錢包／結算讀不到，是 Firestore 安全規則還沒更新，請管理員把 repo 最新 firestore.rules 貼到主控台重新發布（一次性）。";
  if (c.includes("invalid-credential") || c.includes("wrong-password") || c.includes("user-not-found")) return "Email 或密碼不正確；第一次使用請先按「註冊」。";
  return "發生錯誤：" + (e?.message || e);
}
const myEmail = () => (auth.currentUser?.email || "").toLowerCase();
const isAdmin = () => !!currentTrip && (currentTrip.adminEmails || []).map(e => String(e).toLowerCase()).includes(myEmail());
const participants = () => currentTrip?.participants || [];
const canEdit = rec => isAdmin() || (rec.createdByEmail || "") === myEmail();
const sub = name => collection(db, "trips", currentTrip.id, name);
const subDoc = (name, id) => doc(db, "trips", currentTrip.id, name, id);

$("googleBtn").onclick = async () => { try { await signInWithPopup(auth, new GoogleAuthProvider()); } catch (e) { msg($("authMsg"), friendly(e), "error"); } };
$("emailLoginBtn").onclick = async () => { try { await signInWithEmailAndPassword(auth, $("email").value.trim(), $("password").value); } catch (e) { msg($("authMsg"), friendly(e), "error"); } };
$("emailRegisterBtn").onclick = async () => { try { await createUserWithEmailAndPassword(auth, $("email").value.trim(), $("password").value); } catch (e) { msg($("authMsg"), friendly(e), "error"); } };
$("logoutBtn").onclick = () => signOut(auth);
function showTab(name) {
  activeTab = name;
  document.querySelectorAll(".tabbtn").forEach(b => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tabpane").forEach(pn => pn.classList.toggle("on", pn.id === "pane-" + name));
  const btn = document.querySelector(`.tabbtn[data-tab="${name}"]`);
  if (btn) btn.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
}
document.querySelectorAll(".tabbtn").forEach(b => b.onclick = () => showTab(b.dataset.tab));

async function loadTrips(user) {
  const email = (user.email || "").toLowerCase();
  $("trips").innerHTML = "<p class='muted'>讀取中…</p>";
  try {
    const snaps = new Map();
    for (const field of ["participantEmails", "adminEmails"]) {
      const snap = await getDocs(query(collection(db, "trips"), where(field, "array-contains", email)));
      snap.forEach(d => snaps.set(d.id, { id: d.id, ...d.data() }));
    }
    const trips = [...snaps.values()];
    $("seedBox").hidden = trips.length > 0;
    if (!trips.length) { $("trips").innerHTML = "<p class='muted'>目前沒有你參加的旅程帳本。若你是管理員，可用下方按鈕建立日本帳本；若你是旅伴，請管理員把你的登入 email 加入該旅程。</p>"; return; }
    $("trips").innerHTML = trips.map(t => `<div class="expense"><h3>${esc(t.name)}</h3><p class="muted">${esc(t.startDate || "")} – ${esc(t.endDate || "")}｜公費保管人：${esc(t.custodian || "")}</p><button class="btn" data-trip="${esc(t.id)}">開啟帳本</button></div>`).join("");
    document.querySelectorAll("[data-trip]").forEach(b => b.onclick = () => openTrip(trips.find(t => t.id === b.dataset.trip)));
  } catch (e) { $("trips").innerHTML = ""; msg($("tripMsg"), friendly(e), "error"); }
}

async function openTrip(trip) {
  currentTrip = trip; $("expenseCard").hidden = false;
  $("expenseTitle").textContent = trip.name + "｜帳本";
  const names = participants().map(p => `${p.name}${p.weight === 0 ? "（不分攤）" : ""}`).join("、");
  $("participants").textContent = "參與者：" + names + "｜公費保管人：" + (trip.custodian || "");
  $("expDate").value = today(); $("conDate").value = today();
  const opts = participants().map(p => `<option>${esc(p.name)}</option>`).join("");
  $("conPayer").innerHTML = opts; $("expPayer").innerHTML = opts; $("expCardholder").innerHTML = opts;
  if (trip.custodian) $("expPayer").value = trip.custodian;
  renderSplitChecks(participants().filter(p => p.weight > 0).map(p => p.name));
  syncExpenseForm();
  renderAdminEmails(); showTab("overview");
  await reloadLedger();
  $("expenseCard").scrollIntoView({ behavior: "smooth" });
}
function renderSplitChecks(selected) {
  $("splitChecks").innerHTML = participants().filter(p => p.weight > 0).map(p =>
    `<label><input type="checkbox" data-split="${esc(p.name)}" ${selected.includes(p.name) ? "checked" : ""}> ${esc(p.name)}</label>`).join("")
    + participants().filter(p => !(p.weight > 0)).map(p => `<span class="muted">${esc(p.name)}（不分攤）</span>`).join("");
}
async function fetchSub(name, orderField) {
  try {
    const snap = await getDocs(orderField ? query(sub(name), orderBy(orderField, "asc")) : sub(name));
    return [...snap.docs].map(d => ({ id: d.id, ...d.data() }));
  } catch (e) {
    if ((e?.code || "").includes("permission-denied") && name !== "expenses") rulesOutdated = true;
    else msg($("expMsg"), friendly(e), "error");
    return [];
  }
}
async function reloadLedger() {
  rulesOutdated = false;
  [expenses, contributions, settlements, clearings] = await Promise.all([
    fetchSub("expenses", "date"), fetchSub("contributions", "date"),
    fetchSub("settlements", "createdAt"), fetchSub("clearings", "createdAt"),
  ]);
  settlements.reverse();
  renderAll();
}
function currentFingerprint() { return ledgerFingerprint(contributions, expenses, participants()); }
function validSettlement() {
  return settlements.find(s => s.status === "valid" && s.fingerprint === currentFingerprint()) || null;
}
function isLocked() { return !!validSettlement(); }
function renderAll() {
  const locked = isLocked();
  msg($("lockMsg"), locked ? "🔒 已正式結算，帳本鎖定中。要修改帳目，請管理員先在結算中心作廢這次結算。" : "", "ok");
  if (rulesOutdated) msg($("walletMsg"), "公費錢包／結算目前讀不到：Firestore 安全規則需要更新一次。請管理員把 repo 最新的 firestore.rules 整段貼到 Firebase 主控台 → Firestore Database → 規則 → 發布，之後重新整理本頁即可。費用帳本不受影響。", "error");
  else msg($("walletMsg"), "");
  for (const id of ["addContribBtn", "addExpenseBtn"]) $(id).disabled = locked;
  const pend = pendingCardExpenses(expenses, participants()).length;
  const badge = $("pendingBadge"); badge.hidden = !pend; badge.textContent = pend;
  renderOverview(); renderMembers();
  renderWallet(); renderContributions(); renderExpenses(); renderSettlement(); renderClearings();
}


/* ---------- overview / members / clearings / csv ---------- */
function advanceTotals() {
  const totals = {};
  for (const cur of walletCurrencies()) {
    const pool = computeCurrencyPool(cur, participants(), contributions, expenses);
    let t = 0;
    for (const pp of Object.values(pool.people)) t += Math.max(0, pp.advancePaid + pp.cardPaid - pp.reimbursed);
    if (t > 0) totals[cur] = Math.round(t * 100) / 100;
  }
  return totals;
}
function renderOverview() {
  if (!currentTrip) return;
  const curs = walletCurrencies();
  const balances = curs.map(cur => {
    const w = fundWallet(cur, participants(), contributions, expenses, Number((currentTrip.fundSafety || {})[cur]) || 0);
    return { cur, balance: w.balance };
  });
  const pending = pendingCardExpenses(expenses, participants());
  const adv = advanceTotals();
  const advText = Object.entries(adv).map(([c, v]) => fmt(c, v)).join("、") || fmt(curs[0], 0);
  const noCardholder = expenses.filter(e => (e.method === "信用卡") && !e.cardholder);
  const valid = validSettlement();
  const invalidSettle = !valid && settlements.length > 0;
  const names = participants().map(p => `${p.name}${p.weight === 0 ? "（不分攤）" : ""}`).join("、");
  $("overview").innerHTML = `
    ${invalidSettle ? `<button class="notice error alertbtn" data-jump="settlement">⚠️ 資料已變更，舊結算已失效，請到結算中心重新結算 ›</button>` : ""}
    ${valid ? `<button class="notice ok alertbtn" data-jump="clearings">✅ 已正式結算，帳本鎖定中。到清帳紀錄登記付款／確認收款 ›</button>` : ""}
    ${pending.length ? `<button class="notice error alertbtn" data-jump="expenses">💳 有 ${pending.length} 筆信用卡待補登實際台幣金額，點此到費用帳本補登 ›</button>` : ""}
    ${noCardholder.length ? `<button class="notice error alertbtn" data-jump="expenses">⚠️ 有 ${noCardholder.length} 筆信用卡費用還沒選刷卡人，點此到費用帳本補上 ›</button>` : ""}
    <div class="sumgrid">
      <button class="sumcard" data-jump="wallet"><div class="lb">👛 現金公費餘額</div>
        ${balances.map(b => `<div class="vl ${b.balance < 0 ? "neg" : ""}">${fmt(b.cur, b.balance)}</div>`).join("")}
        <div class="sub">點此看公費錢包 ›</div></button>
      <button class="sumcard" data-jump="members"><div class="lb">👥 參加人員</div>
        <div class="vl">${participants().length} 人</div><div class="sub">點此看參加人員 ›</div></button>
      <button class="sumcard" data-jump="expenses"><div class="lb">💳 信用卡待補登</div>
        <div class="vl ${pending.length ? "neg" : ""}">${pending.length} 筆</div><div class="sub">點此到費用帳本 ›</div></button>
      <button class="sumcard" data-jump="settlement"><div class="lb">🧾 個人代墊總額（未償還）</div>
        <div class="vl">${esc(advText)}</div><div class="sub">點此看結算中心 ›</div></button>
    </div>
    <div class="panecard"><h3>✈️ 旅程資訊</h3>
      <p><b>${esc(currentTrip.name)}</b></p>
      <p class="muted">日期：${esc(currentTrip.startDate || "")} – ${esc(currentTrip.endDate || "")}<br>
      公費保管人：${esc(currentTrip.custodian || "")}<br>參與者：${esc(names)}</p>
      <p><a class="btn secondary" href="../japan-2027/">🇯🇵 看公開行程</a></p>
    </div>`;
  document.querySelectorAll("[data-jump]").forEach(b => b.onclick = () => showTab(b.dataset.jump));
}
function renderMembers() {
  if (!currentTrip) return;
  const curs = walletCurrencies();
  const pools = curs.map(cur => ({ cur, pool: computeCurrencyPool(cur, participants(), contributions, expenses) }));
  const adminNames = isAdmin() ? participants().filter(p => p.name === "瑤").map(p => p.name) : [];
  $("members").innerHTML = `<div class="membergrid">` + participants().map(p => {
    const pills = [];
    if (adminNames.includes(p.name)) pills.push('<span class="pill g">管理員</span>');
    if (currentTrip.custodian === p.name) pills.push('<span class="pill y">公費保管人</span>');
    if (!(p.weight > 0)) pills.push('<span class="pill p">兒童・不分攤</span>');
    const sums = pools.map(({ cur, pool }) => {
      const pp = pool.people[p.name]; if (!pp) return "";
      if (!pp.contributed && !pp.owed && !pp.net) return "";
      return `<div class="formula">${cur}：已繳公費 ${fmt(cur, pp.contributed)}｜應分攤 ${fmt(cur, pp.owed)}｜${pp.net > 0 ? "應收 " + fmt(cur, pp.net) : pp.net < 0 ? "應付 " + fmt(cur, -pp.net) : "剛好結清"}</div>`;
    }).join("");
    return `<div class="member"><div class="avatar">${esc([...p.name][0] || "?")}</div>
      <div class="nm">${esc(p.name)}</div><div>${pills.join("")}</div>
      <div class="formula">分攤權重：${p.weight}</div>${sums}</div>`;
  }).join("") + `</div>`;
}
function renderClearings() {
  const valid = validSettlement();
  const list = valid ? clearings.filter(c => c.settlementId === valid.id) : [];
  const groups = [
    ["待清帳", list.filter(c => !c.paidAt)],
    ["已付款待確認", list.filter(c => c.paidAt && !c.confirmedAt)],
    ["已結清", list.filter(c => c.confirmedAt)],
  ];
  const invalid = settlements.filter(s => s !== valid);
  $("clearingList").innerHTML = `
    ${!valid ? `<div class="notice">尚未正式結算。先到結算中心按「正式結算」，這裡就會出現要清的款項。</div>
      <p><button class="btn" data-jump="settlement">⚖️ 去結算中心</button></p>` : ""}
    ${valid && !list.length ? "<p class='muted'>沒有需要清除的款項，全部結清 🎉</p>" : ""}
    ${groups.map(([title, rows]) => rows.length ? `<h4 class="grouptitle">${title}（${rows.length} 筆）</h4>` + rows.map(c => clearingRow(c, true)).join("") : "").join("")}
    ${invalid.length ? `<details><summary>歷史清帳紀錄（已失效，${invalid.length} 次結算）</summary>` +
      invalid.map(s => `<div class="expense muted">${esc(s.createdAt?.toDate ? s.createdAt.toDate().toLocaleString("zh-TW") : "舊結算")}｜${s.status === "invalid" ? "管理員作廢" : "資料已變更，自動失效"}｜清除紀錄 ${clearings.filter(c => c.settlementId === s.id).length} 筆（不可登記付款）</div>`).join("") + `</details>` : ""}`;
  document.querySelectorAll("#clearingList [data-jump]").forEach(b => b.onclick = () => showTab(b.dataset.jump));
  document.querySelectorAll("#clearingList [data-pay]").forEach(b => b.onclick = () => updateClearing(b.dataset.pay, { paidAt: serverTimestamp(), paidByEmail: myEmail() }));
  document.querySelectorAll("#clearingList [data-confirm-pay]").forEach(b => b.onclick = () => updateClearing(b.dataset.confirmPay, { confirmedAt: serverTimestamp(), confirmedByEmail: myEmail() }));
  document.querySelectorAll("#clearingList [data-undo-pay]").forEach(b => b.onclick = () => updateClearing(b.dataset.undoPay, { paidAt: null, paidByEmail: null, confirmedAt: null, confirmedByEmail: null }));
}
function downloadCsv(filename, rows) {
  const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const text = "\ufeff" + rows.map(r => r.map(cell).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportCsv(kind) {
  const trip = currentTrip?.name || "帳本";
  if (kind === "expenses") {
    const rows = [["日期", "類別", "項目", "金額", "幣別", "來源", "付款方式", "付款人", "刷卡人", "實際台幣", "分攤", "分攤的人", "已償還", "備註"]];
    for (const raw of expenses) { const e = normaliseExpense(raw, participants());
      rows.push([e.date, e.category, e.title, e.amount, e.currency, sourceLabel(e), e.method, e.payer, e.cardholder || "", e.twdAmount ?? "", e.split ? "要分攤" : "不分攤", (e.splitParticipants || []).join("、"), e.reimbursed ? "是" : "", e.note || ""]); }
    downloadCsv(`${trip}-費用.csv`, rows);
  } else if (kind === "contrib") {
    const rows = [["日期", "繳款人", "金額", "幣別", "方式", "備註"]];
    for (const c of contributions) rows.push([c.date, c.payer, c.amount, c.currency, c.method, c.note || ""]);
    downloadCsv(`${trip}-公費繳款.csv`, rows);
  } else {
    const rows = [["幣別", "姓名", "已繳公費", "代墊未償還", "應分攤", "應收/應付(正=應收)"]];
    for (const cur of walletCurrencies()) {
      const pool = computeCurrencyPool(cur, participants(), contributions, expenses);
      for (const p of participants()) { const pp = pool.people[p.name]; if (!pp) continue;
        rows.push([cur, p.name, pp.contributed, Math.round((pp.advancePaid + pp.cardPaid - pp.reimbursed) * 100) / 100, pp.owed, pp.net]); }
    }
    downloadCsv(`${trip}-結算.csv`, rows);
  }
}

/* ---------- admin emails ---------- */
function renderAdminEmails() {
  const box = $("adminBox"); box.hidden = !isAdmin(); if (box.hidden) return;
  const admins = (currentTrip.adminEmails || []).map(e => String(e).toLowerCase());
  const emails = (currentTrip.participantEmails || []).map(e => String(e).toLowerCase());
  $("emailList").innerHTML = emails.length ? emails.map(e => `<div class="email-row"><span class="em">${esc(e)}</span>${admins.includes(e) ? '<span class="tag">管理員</span>' : `<button class="btn secondary small" data-remove-email="${esc(e)}">移除</button>`}</div>`).join("") : "<p class='muted'>目前還沒有旅伴 email。</p>";
  document.querySelectorAll("[data-remove-email]").forEach(b => b.onclick = () => removeEmail(b.dataset.removeEmail));
}
async function saveEmails(emails, okText) {
  try {
    await updateDoc(doc(db, "trips", currentTrip.id), { participantEmails: emails });
    currentTrip.participantEmails = emails; renderAdminEmails(); msg($("emailMsg"), okText, "ok");
  } catch (e) { msg($("emailMsg"), friendly(e), "error"); }
}
async function removeEmail(email) {
  if (!confirm("確定要移除 " + email + " 嗎？移除後他登入就看不到這趟帳本。")) return;
  await saveEmails((currentTrip.participantEmails || []).map(e => String(e).toLowerCase()).filter(e => e !== email), "已移除 " + email + "。");
}
$("addEmailBtn").onclick = async () => {
  if (!isAdmin()) return;
  const email = $("newEmail").value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { msg($("emailMsg"), "email 格式看起來不對，請再檢查一次。", "error"); return; }
  const emails = (currentTrip.participantEmails || []).map(e => String(e).toLowerCase());
  if (emails.includes(email)) { msg($("emailMsg"), "這個 email 已經在名單裡了。", "error"); return; }
  $("addEmailBtn").disabled = true;
  await saveEmails([...emails, email], "已加入 " + email + "，他用這個 email 登入就看得到這趟帳本。");
  $("addEmailBtn").disabled = false; $("newEmail").value = "";
};

/* ---------- public-fund wallet ---------- */
function walletCurrencies() {
  const cs = currenciesInPlay(contributions, expenses, participants());
  return cs.length ? cs : ["JPY"];
}
function renderWallet() {
  const safety = currentTrip.fundSafety || {};
  $("wallet").innerHTML = walletCurrencies().map(cur => {
    const w = fundWallet(cur, participants(), contributions, expenses, Number(safety[cur]) || 0);
    const paidRows = participants().filter(p => p.weight > 0).map(p => {
      const amt = w.people[p.name]?.contributed || 0;
      return `<div class="email-row"><span class="em">${esc(p.name)}</span><span>${amt > 0 ? "已繳 " + fmt(cur, amt) : '<span class="tag warn">尚未繳</span>'}</span>
        ${!isLocked() ? `<button class="btn secondary small" data-prefill-con="${esc(p.name)}|${cur}|${w.suggestions.find(s => s.name === p.name)?.amount || ""}">登記繳款</button>` : ""}</div>`;
    }).join("");
    const cardRows = w.cardList.length ? `<h4>💳 信用卡公費（刷卡人代墊，以台幣結算）</h4>` + w.cardList.map(e => {
      const eff = effectiveAmount(e);
      return `<div class="expense"><b>${esc(e.title)}</b>　${esc(e.currency)} ${Number(e.amount).toLocaleString()}｜刷卡人 ${esc(e.cardholder || e.payer)}｜${eff ? "實際 " + fmt("TWD", eff.amount) : '<span class="tag warn">待補登台幣金額</span>'}${e.reimbursed ? ' <span class="tag">已償還</span>' : ""}</div>`;
    }).join("") : "";
    const cashRows = (() => {
      const rows = expenses.map(x => normaliseExpense(x, participants()))
        .filter(e => e.source === "fund" && e.method !== "信用卡" && e.currency === cur);
      return rows.length ? `<h4>🧾 現金公費支出明細</h4>` + rows.map(e =>
        `<div class="expense"><span class="amount">${fmt(e.currency, e.amount)}</span>　<b>${esc(e.title)}</b>
         <span class="muted">${esc(e.date)}｜${esc(e.category)}｜${esc(e.method)}｜付款人 ${esc(e.payer)}</span></div>`).join("") : "";
    })();
    const topup = w.need > 0 && !isLocked() ? `<div class="notice ${w.balance < 0 ? "error" : ""}">
      <b>補繳建議</b>：現金公費${w.balance < 0 ? "已透支" : "低於安全水位"}，還差 ${fmt(cur, w.need)}。
      依分攤權重每人補收（${cur === "JPY" ? "進位到 ¥1,000" : cur === "TWD" ? "進位到 NT$100" : "進位到 10"}），補完預計餘額 ${fmt(cur, w.projectedBalance)}。
      ${w.suggestions.map(s => `<div class="topup-row"><label><input type="checkbox" data-topup-check="${esc(s.name)}" checked></label><span class="nm">${esc(s.name)}</span><input type="number" min="0" step="any" value="${s.amount}" data-topup-amt="${esc(s.name)}"><span>${cur}</span></div>`).join("")}
      <p><button class="btn small" data-topup-all="${cur}">一鍵登記勾選的補收</button></p></div>` : "";
    return `<div class="person-card"><h4>現金公費（${cur}）</h4>
      <div class="balance ${w.balance < 0 ? "neg" : ""}">${fmt(cur, w.balance)}</div>
      <div class="formula">已收公費 ${fmt(cur, w.contribTotal)} − 現金公費支出 ${fmt(cur, w.fundCashSpend)} − 已償還代墊 ${fmt(cur, w.reimbursedTotal)} = 餘額 ${fmt(cur, w.balance)}${w.balance < 0 ? "（⚠️ 透支，保管人先墊著）" : ""}</div>
      <div class="formula">信用卡刷的公費不扣現金公費，列在下方信用卡公費，以台幣結算。</div>
      ${isAdmin() ? `<label>安全水位（${cur}，低於此金額就建議補收）</label><div class="topup-row"><input type="number" min="0" step="any" value="${Number(safety[cur]) || 0}" data-safety="${cur}"><button class="btn secondary small" data-safety-save="${cur}">儲存</button></div>` : ""}
      ${topup}<h4>每人已繳</h4>${paidRows}${cashRows}${cardRows}</div>`;
  }).join("");
  document.querySelectorAll("[data-prefill-con]").forEach(b => b.onclick = () => {
    const [name, cur, amt] = b.dataset.prefillCon.split("|");
    $("conPayer").value = name; $("conCurrency").value = cur; if (amt) $("conAmount").value = amt;
    $("contribFormTitle").scrollIntoView({ behavior: "smooth" });
  });
  document.querySelectorAll("[data-topup-all]").forEach(b => b.onclick = () => registerTopups(b.dataset.topupAll));
  document.querySelectorAll("[data-safety-save]").forEach(b => b.onclick = async () => {
    const cur = b.dataset.safetySave;
    const val = Number(document.querySelector(`[data-safety="${cur}"]`).value) || 0;
    try {
      const fundSafety = { ...(currentTrip.fundSafety || {}), [cur]: val };
      await updateDoc(doc(db, "trips", currentTrip.id), { fundSafety });
      currentTrip.fundSafety = fundSafety; renderWallet();
    } catch (e) { msg($("walletMsg"), friendly(e), "error"); }
  });
}
async function registerTopups(cur) {
  const rows = [...document.querySelectorAll("[data-topup-check]")].filter(c => c.checked)
    .map(c => ({ name: c.dataset.topupCheck, amount: Number(document.querySelector(`[data-topup-amt="${CSS.escape(c.dataset.topupCheck)}"]`).value) }))
    .filter(r => r.amount > 0);
  if (!rows.length) { msg($("conMsg"), "沒有勾選任何補收。", "error"); return; }
  if (!confirm(`登記 ${rows.length} 筆補收公費（${cur}）？金額以畫面上填的為準。`)) return;
  try {
    for (const r of rows) await addDoc(sub("contributions"), {
      payer: r.name, amount: r.amount, currency: cur, date: today(), method: "現金", note: "補收公費",
      createdByEmail: myEmail(), createdAt: serverTimestamp(),
    });
    msg($("conMsg"), "補收已登記，餘額已更新。", "ok"); await reloadLedger();
  } catch (e) { msg($("conMsg"), friendly(e), "error"); }
}
function renderContributions() {
  $("contribList").innerHTML = contributions.length ? contributions.map(c => `
    <div class="expense"><span class="amount">${fmt(c.currency, c.amount)}</span>　<b>${esc(c.payer)}</b>
    <span class="muted">${esc(c.date)}｜${esc(c.method)}${c.note ? "｜" + esc(c.note) : ""}</span>
    ${canEdit(c) && !isLocked() ? `<button class="btn secondary small" data-edit-con="${c.id}">編輯</button><button class="btn secondary small" data-del-con="${c.id}">刪除</button>` : ""}</div>`).join("")
    : "<p class='muted'>尚無繳款紀錄。收了公費就從上面登記。</p>";
  document.querySelectorAll("[data-edit-con]").forEach(b => b.onclick = () => {
    const c = contributions.find(x => x.id === b.dataset.editCon); if (!c) return;
    editingContribId = c.id; $("contribFormTitle").textContent = "編輯繳款";
    $("conPayer").value = c.payer; $("conDate").value = c.date; $("conAmount").value = c.amount;
    $("conCurrency").value = c.currency; $("conMethod").value = c.method; $("conNote").value = c.note || "";
    $("addContribBtn").textContent = "儲存修改"; $("cancelContribEditBtn").hidden = false;
    $("contribFormTitle").scrollIntoView({ behavior: "smooth" });
  });
  document.querySelectorAll("[data-del-con]").forEach(b => b.onclick = async () => {
    if (!confirm("確定刪除這筆繳款紀錄？")) return;
    try { await deleteDoc(subDoc("contributions", b.dataset.delCon)); await reloadLedger(); }
    catch (e) { msg($("conMsg"), friendly(e), "error"); }
  });
}
function resetContribForm() {
  editingContribId = null; $("contribFormTitle").textContent = "登記公費繳款";
  $("addContribBtn").textContent = "＋ 登記這筆繳款"; $("cancelContribEditBtn").hidden = true;
  $("conAmount").value = ""; $("conNote").value = "";
}
$("cancelContribEditBtn").onclick = resetContribForm;
$("addContribBtn").onclick = async () => {
  if (!currentTrip || isLocked()) return;
  const amount = Number($("conAmount").value);
  if (!(amount > 0)) { msg($("conMsg"), "請填正確金額。", "error"); return; }
  const data = { payer: $("conPayer").value, date: $("conDate").value || today(), amount,
    currency: $("conCurrency").value, method: $("conMethod").value, note: $("conNote").value.trim() };
  try {
    if (editingContribId) await updateDoc(subDoc("contributions", editingContribId), data);
    else await addDoc(sub("contributions"), { ...data, createdByEmail: myEmail(), createdAt: serverTimestamp() });
    msg($("conMsg"), editingContribId ? "已儲存修改，餘額已重算。" : "已登記。", "ok");
    resetContribForm(); await reloadLedger();
  } catch (e) { msg($("conMsg"), friendly(e), "error"); }
};

/* ---------- expenses ---------- */
function syncExpenseForm() {
  const method = $("expMethod").value, source = $("expSource").value;
  $("cardholderWrap").hidden = method !== "信用卡";
  $("twdWrap").hidden = !(method === "信用卡" && $("expCurrency").value !== "TWD");
  $("reimbursedWrap").hidden = !(source === "advance" || (source === "fund" && method === "信用卡"));
  $("splitWrap").hidden = !$("expSplit").checked;
}
["expMethod", "expSource", "expCurrency", "expSplit"].forEach(id => $(id).addEventListener("change", syncExpenseForm));
const sourceLabel = e => e.source === "fund" ? "公費支出" : e.fundBorne ? "個人代墊（公費負擔）" : "個人支出分攤";
function filteredExpenses() {
  const m = $("fltMethod").value, cat = $("fltCategory").value, src = $("fltSource").value, q = $("fltSearch").value.trim();
  return expenses.map(x => normaliseExpense(x, participants())).filter(e => {
    if (m && e.method !== m) return false;
    if (cat && e.category !== cat) return false;
    if (src === "fund" && e.source !== "fund") return false;
    if (src === "advance" && !(e.source === "personal" && e.fundBorne)) return false;
    if (src === "personal" && !(e.source === "personal" && !e.fundBorne)) return false;
    if (q && !(e.title + e.payer + (e.note || "")).includes(q)) return false;
    return true;
  });
}
["fltMethod", "fltCategory", "fltSource", "fltSearch"].forEach(id => $(id).addEventListener("input", renderExpenses));
$("fltClear").onclick = () => { $("fltMethod").value = ""; $("fltCategory").value = ""; $("fltSource").value = ""; $("fltSearch").value = ""; renderExpenses(); };
function renderExpenses() {
  const list = filteredExpenses();
  $("fltCount").textContent = `顯示 ${list.length} / 共 ${expenses.length} 筆`;
  $("expenseList").innerHTML = list.length ? list.map(e => {
    const pending = e.method === "信用卡" && e.currency !== "TWD" && effectiveAmount(e) === null;
    return `<div class="expense"><span class="amount">${fmt(e.currency, e.amount)}</span>　<b>${esc(e.title)}</b>
    ${pending ? '<span class="tag warn">待補登台幣</span>' : ""}${e.reimbursed ? '<span class="tag">已償還</span>' : ""}
    <br><span class="muted">${esc(e.date)}｜${esc(e.category)}｜${sourceLabel(e)}｜${esc(e.method)}｜付款人 ${esc(e.payer)}${e.method === "信用卡" ? "｜刷卡人 " + esc(e.cardholder || e.payer) + (e.twdAmount ? "｜實際 " + fmt("TWD", e.twdAmount) : "") : ""}${e.split ? "｜分攤：" + esc(e.splitParticipants.join("、")) : "｜不分攤"}${e.note ? "｜" + esc(e.note) : ""}</span>
    ${canEdit(e) && !isLocked() ? `<br><button class="btn secondary small" data-edit-exp="${e.id}">編輯</button><button class="btn secondary small" data-del-exp="${e.id}">刪除</button>` : ""}</div>`;
  }).join("") : "<p class='muted'>沒有符合的費用。</p>";
  document.querySelectorAll("[data-edit-exp]").forEach(b => b.onclick = () => {
    const raw = expenses.find(x => x.id === b.dataset.editExp); if (!raw) return;
    const e = normaliseExpense(raw, participants());
    editingExpenseId = e.id; $("expenseFormTitle").textContent = "編輯費用";
    $("expDate").value = e.date; $("expCategory").value = ["公費", "住宿", "交通", "其他"].includes(e.category) ? e.category : "其他";
    $("expTitle").value = e.title; $("expAmount").value = e.amount; $("expCurrency").value = e.currency;
    $("expSource").value = e.source === "fund" ? "fund" : e.fundBorne ? "advance" : "personal";
    $("expMethod").value = e.method; $("expPayer").value = e.payer; $("expCardholder").value = e.cardholder || e.payer;
    $("expTwd").value = e.twdAmount ?? ""; $("expSplit").checked = !!e.split; $("expReimbursed").checked = !!e.reimbursed;
    $("expNote").value = e.note || ""; renderSplitChecks(e.splitParticipants); syncExpenseForm();
    $("addExpenseBtn").textContent = "儲存修改"; $("cancelExpenseEditBtn").hidden = false;
    $("expenseFormTitle").scrollIntoView({ behavior: "smooth" });
  });
  document.querySelectorAll("[data-del-exp]").forEach(b => b.onclick = async () => {
    if (!confirm("確定刪除這筆費用？")) return;
    try { await deleteDoc(subDoc("expenses", b.dataset.delExp)); await reloadLedger(); }
    catch (e) { msg($("expMsg"), friendly(e), "error"); }
  });
}
function resetExpenseForm() {
  editingExpenseId = null; $("expenseFormTitle").textContent = "新增費用";
  $("addExpenseBtn").textContent = "＋ 新增這筆費用"; $("cancelExpenseEditBtn").hidden = true;
  $("expTitle").value = ""; $("expAmount").value = ""; $("expNote").value = ""; $("expTwd").value = "";
  $("expReimbursed").checked = false;
  renderSplitChecks(participants().filter(p => p.weight > 0).map(p => p.name)); syncExpenseForm();
}
$("cancelExpenseEditBtn").onclick = resetExpenseForm;
$("addExpenseBtn").onclick = async () => {
  if (!currentTrip || isLocked()) return;
  const amount = Number($("expAmount").value);
  if (!$("expTitle").value.trim() || !(amount > 0)) { msg($("expMsg"), "請填項目與正確金額。", "error"); return; }
  const src = $("expSource").value, method = $("expMethod").value;
  const splitParticipants = [...document.querySelectorAll("[data-split]")].filter(c => c.checked).map(c => c.dataset.split);
  if ($("expSplit").checked && !splitParticipants.length) { msg($("expMsg"), "請至少勾一位分攤的人。", "error"); return; }
  const data = {
    date: $("expDate").value || today(), category: $("expCategory").value, title: $("expTitle").value.trim(),
    amount, currency: $("expCurrency").value,
    source: src === "fund" ? "fund" : "personal", fundBorne: src === "advance",
    method, payer: $("expPayer").value,
    cardholder: method === "信用卡" ? $("expCardholder").value : null,
    twdAmount: method === "信用卡" && $("expCurrency").value !== "TWD" && $("expTwd").value ? Number($("expTwd").value) : null,
    reimbursed: !$("reimbursedWrap").hidden && $("expReimbursed").checked,
    split: $("expSplit").checked, splitParticipants, note: $("expNote").value.trim(),
  };
  try {
    if (editingExpenseId) await updateDoc(subDoc("expenses", editingExpenseId), data);
    else await addDoc(sub("expenses"), { ...data, createdByEmail: myEmail(), createdAt: serverTimestamp() });
    msg($("expMsg"), editingExpenseId ? "已儲存修改。" : "已新增。", "ok");
    resetExpenseForm(); await reloadLedger();
  } catch (e) { msg($("expMsg"), friendly(e), "error"); }
};

/* ---------- settlement ---------- */
function clearingSourceText(c, pool) {
  const p = pool?.people?.[c.from === "公費" ? c.to : c.from];
  if (c.kind === "reimburse") return `公費優先償還代墊：${c.to} 先墊的錢先還，金額 ${fmt(c.currency, c.amount)}。`;
  if (c.kind === "refund" && p) return `退還剩餘公費：已繳 ${fmt(c.currency, p.contributed)} − 應分攤 ${fmt(c.currency, p.owed)}${p.advancePaid + p.cardPaid - p.reimbursed > 0 ? "（代墊已另外償還）" : ""} = 應退 ${fmt(c.currency, c.amount)}。`;
  if (c.kind === "topup" && p) return `補繳公費：應分攤 ${fmt(c.currency, p.owed)} − 已繳 ${fmt(c.currency, p.contributed)} = 還差 ${fmt(c.currency, c.amount)}，補進公費後再退還／償還其他人。`;
  return `個人分攤結清：${c.from} 應付 ${c.to} ${fmt(c.currency, c.amount)}。`;
}
function personCard(name, p, cur) {
  const advanceDue = p.advancePaid + p.cardPaid - p.reimbursed;
  const verdict = p.net > 0 ? `<span class="tag">應收 ${fmt(cur, p.net)}</span>` : p.net < 0 ? `<span class="tag warn">應付 ${fmt(cur, -p.net)}</span>` : `<span class="tag info">剛好結清</span>`;
  const cats = Object.entries(p.owedByCategory).map(([k, v]) => `${k} ${fmt(cur, v)}`).join("、") || "無";
  return `<div class="person-card"><h4>${esc(name)}　${verdict}</h4>
    <div class="formula">已繳公費 ${fmt(cur, p.contributed)}${advanceDue > 0 ? ` ＋ 代墊未償還 ${fmt(cur, advanceDue)}` : ""} − 應分攤 ${fmt(cur, p.owed)} = ${p.net >= 0 ? "應收" : "應付"} ${fmt(cur, Math.abs(p.net))}</div>
    <details><summary>看計算明細</summary><div class="formula">
      應分攤來源：現金公費支出分攤 ${fmt(cur, p.owedFundCash)}、代墊支出分攤 ${fmt(cur, p.owedAdvance)}、信用卡公費分攤 ${fmt(cur, p.owedCard)}。<br>
      依類別小計：${esc(cats)}。<br>
      ${p.reimbursed > 0 ? `已從公費償還代墊 ${fmt(cur, p.reimbursed)}，不重複計算。<br>` : ""}
      結算順序：公費先償還代墊，剩下的再退還；公費不夠時，應付的人先補繳進公費。
    </div></details></div>`;
}
function renderSettlement() {
  const curs = walletCurrencies();
  if (!settleCurrency || !curs.includes(settleCurrency)) settleCurrency = curs[0];
  const cur = settleCurrency;
  const pool = computeCurrencyPool(cur, participants(), contributions, expenses);
  const nonFund = computeNonFund(cur, participants(), expenses);
  const pending = pendingCardExpenses(expenses, participants());
  const valid = validSettlement();
  const invalid = settlements.filter(s => s !== valid);
  const previewClearings = [...pool.clearings, ...nonFund.clearings];
  const validClearings = valid ? clearings.filter(c => c.settlementId === valid.id) : [];

  $("settlement").innerHTML = `
    ${pending.length ? `<div class="notice error">💳 有 ${pending.length} 筆信用卡公費還沒補登實際台幣金額（${pending.map(e => esc(e.title)).join("、")}），正式結算會先排除它們，補登後再結算才準。</div>` : ""}
    ${valid ? `<div class="notice ok">✅ 已正式結算（${esc(valid.createdAt?.toDate ? valid.createdAt.toDate().toLocaleString("zh-TW") : "")}），帳本鎖定中。下方清除紀錄可登記付款與確認收款。
      ${isAdmin() ? `<p><button class="btn secondary small" id="voidSettleBtn">作廢這次結算（解鎖修改帳目）</button></p>` : ""}</div>`
    : settlements.length ? `<div class="notice error">⚠️ 資料已變更，舊結算已失效，請重新結算。舊的清除清單移到下方歷史紀錄，不能再登記付款。</div>` : ""}
    <div class="tabs">${curs.map(c => `<button class="chip ${c === cur ? "on" : ""}" data-settle-cur="${c}">${c} 結算</button>`).join("")}</div>
    <div class="formula">${cur} 現金公費餘額 ${fmt(cur, pool.fundBalance)}（已收 ${fmt(cur, pool.contribTotal)} − 現金支出 ${fmt(cur, pool.fundCashSpend)} − 已償還代墊 ${fmt(cur, pool.reimbursedTotal)}）</div>
    ${participants().filter(p => p.weight > 0 || (pool.people[p.name]?.net || 0) !== 0).map(p => personCard(p.name, pool.people[p.name], cur)).join("")}
    <h4>${valid ? "清除紀錄" : "預計清除清單（尚未正式結算）"}</h4>
    ${valid ? `<p class="muted">正式結算的清除紀錄在「清帳紀錄」分頁，共 ${validClearings.length} 筆。</p><p><button class="btn small" data-jump="clearings">🧾 去清帳紀錄</button></p>`
            : (previewClearings.length ? previewClearings.map(c => `<div class="expense"><b>${esc(c.from)} → ${esc(c.to)}</b>　<span class="amount">${fmt(c.currency, c.amount)}</span>
                <details><summary>這筆怎麼來的？</summary><div class="formula">${esc(clearingSourceText(c, pool))}</div></details></div>`).join("")
              : "<p class='muted'>目前沒有需要清除的款項（先登記公費繳款與費用）。</p>")}
    ${!valid && isAdmin() ? `<p><button class="btn" id="formalSettleBtn">⚖️ 正式結算（鎖定帳本）</button></p>
      <div class="formula">正式結算後帳本鎖定，產生清除紀錄供登記付款／確認收款；之後若作廢結算再改帳，舊清單會失效。</div>` : ""}
    ${!valid && !isAdmin() ? `<div class="formula">正式結算由管理員執行。</div>` : ""}
    ${invalid.length ? `<h4>歷史結算（已失效）</h4>` + invalid.map(s => `<div class="expense muted">${esc(s.createdAt?.toDate ? s.createdAt.toDate().toLocaleString("zh-TW") : "舊結算")}｜${s.status === "invalid" ? "管理員作廢" : "資料已變更，自動失效"}｜清除紀錄 ${clearings.filter(c => c.settlementId === s.id).length} 筆（不可登記付款）</div>`).join("") : ""}
  `;
  document.querySelectorAll("[data-settle-cur]").forEach(b => b.onclick = () => { settleCurrency = b.dataset.settleCur; renderSettlement(); });
  document.querySelectorAll("#settlement [data-jump]").forEach(b => b.onclick = () => showTab(b.dataset.jump));
  const fs = $("formalSettleBtn"); if (fs) fs.onclick = formalSettle;
  const vs = $("voidSettleBtn"); if (vs) vs.onclick = async () => {
    if (!confirm("作廢這次結算？帳本會解鎖可修改，舊清除清單失效、不能再登記付款。")) return;
    try { await updateDoc(subDoc("settlements", valid.id), { status: "invalid" }); await reloadLedger(); }
    catch (e) { msg($("settleMsg"), friendly(e), "error"); }
  };
  document.querySelectorAll("[data-pay]").forEach(b => b.onclick = () => updateClearing(b.dataset.pay, { paidAt: serverTimestamp(), paidByEmail: myEmail() }));
  document.querySelectorAll("[data-confirm-pay]").forEach(b => b.onclick = () => updateClearing(b.dataset.confirmPay, { confirmedAt: serverTimestamp(), confirmedByEmail: myEmail() }));
  document.querySelectorAll("[data-undo-pay]").forEach(b => b.onclick = () => updateClearing(b.dataset.undoPay, { paidAt: null, paidByEmail: null, confirmedAt: null, confirmedByEmail: null }));
}
function clearingRow(c, active) {
  const status = c.confirmedAt ? '<span class="tag">已結清 ✓</span>' : c.paidAt ? '<span class="tag info">已登記付款，待確認收到</span>' : '<span class="tag warn">待付款</span>';
  return `<div class="expense"><b>${esc(c.from)} → ${esc(c.to)}</b>　<span class="amount">${fmt(c.currency, c.amount)}</span> ${status}
    <details><summary>這筆怎麼來的？</summary><div class="formula">${esc(c.sourceText || "")}</div></details>
    ${active && !c.paidAt ? `<button class="btn small" data-pay="${c.id}">登記已付款</button>` : ""}
    ${active && c.paidAt && !c.confirmedAt ? `<button class="btn small" data-confirm-pay="${c.id}">確認收到</button><button class="btn secondary small" data-undo-pay="${c.id}">取消登記</button>` : ""}
  </div>`;
}
async function updateClearing(id, data) {
  try { await updateDoc(subDoc("clearings", id), data); await reloadLedger(); }
  catch (e) { msg($("settleMsg"), friendly(e), "error"); }
}
async function formalSettle() {
  if (!isAdmin() || isLocked()) return;
  const pending = pendingCardExpenses(expenses, participants());
  if (!confirm(`正式結算後帳本會鎖定。${pending.length ? `注意：有 ${pending.length} 筆信用卡待補登，會被排除在這次結算外。` : ""}確定結算？`)) return;
  try {
    const allClearings = [];
    const snapshot = {};
    for (const cur of walletCurrencies()) {
      const pool = computeCurrencyPool(cur, participants(), contributions, expenses);
      const nonFund = computeNonFund(cur, participants(), expenses);
      snapshot[cur] = { fundBalance: pool.fundBalance, contribTotal: pool.contribTotal, fundCashSpend: pool.fundCashSpend };
      for (const c of [...pool.clearings, ...nonFund.clearings]) allClearings.push({ ...c, sourceText: clearingSourceText(c, pool) });
    }
    const sRef = await addDoc(sub("settlements"), {
      status: "valid", fingerprint: currentFingerprint(), snapshot,
      createdByEmail: myEmail(), createdAt: serverTimestamp(),
    });
    for (const c of allClearings) await addDoc(sub("clearings"), {
      settlementId: sRef.id, from: c.from, to: c.to, amount: c.amount, currency: c.currency, kind: c.kind,
      sourceText: c.sourceText, paidAt: null, confirmedAt: null,
      createdByEmail: myEmail(), createdAt: serverTimestamp(),
    });
    msg($("settleMsg"), `正式結算完成，產生 ${allClearings.length} 筆清除紀錄，帳本已鎖定。`, "ok");
    await reloadLedger();
  } catch (e) { msg($("settleMsg"), friendly(e), "error"); }
}

$("bigAddBtn").onclick = () => { $("expenseFormTitle").scrollIntoView({ behavior: "smooth" }); $("expTitle").focus({ preventScroll: true }); };
$("csvExpensesBtn").onclick = () => exportCsv("expenses");
$("csvContribBtn").onclick = () => exportCsv("contrib");
$("csvSettleBtn").onclick = () => exportCsv("settle");

/* ---------- seed + auth ---------- */
$("seedBtn").onclick = async () => {
  const user = auth.currentUser; if (!user) return;
  const email = (user.email || "").toLowerCase();
  try {
    await setDoc(doc(db, "trips", "japan-2027"), {
      name: "日本北陸・東京", startDate: "2027-01-31", endDate: "2027-02-07", custodian: "花",
      adminEmails: [email], participantEmails: [email],
      participants: [{name:"瑤",weight:1},{name:"花",weight:1},{name:"Patten",weight:1},{name:"大姨",weight:1},{name:"小姨",weight:1},{name:"媽",weight:1},{name:"翰",weight:1},{name:"Maggie",weight:1},{name:"肉",weight:0}],
      createdAt: serverTimestamp()
    }, { merge: true });
    msg($("tripMsg"), "日本帳本已建立。開啟帳本後，就能在頁面上加入旅伴 email。", "ok");
    await loadTrips(user);
  } catch (e) { msg($("tripMsg"), friendly(e), "error"); }
};
onAuthStateChanged(auth, user => {
  $("loginCard").hidden = !!user; $("appCard").hidden = !user; if (!user) $("expenseCard").hidden = true;
  if (user) { $("who").textContent = "已登入：" + (user.email || ""); loadTrips(user); }
});

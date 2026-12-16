import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { getFirestore, collection, query, where, getDocs, addDoc, doc, setDoc, updateDoc, deleteDoc, serverTimestamp, orderBy, writeBatch } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { normaliseExpense, effectiveAmount, computeCurrencyPool, computeNonFund, currenciesInPlay, pendingCardExpenses, fundWallet, ledgerFingerprint, reimbursedFor, splitShares } from "./ledger-math.js?v=20261216l";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmt = (cur, n) => `${cur} ${Number(n || 0).toLocaleString(undefined, {maximumFractionDigits: 2})}`;
const SYM={JPY:"¥",TWD:"NT$",CNY:"¥",THB:"฿",USD:"US$"};
const fmtS=(cur,n)=>(SYM[cur]||cur+" ")+Number(n||0).toLocaleString(undefined,{maximumFractionDigits:2});
const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0"); };
let currentTrip = null, expenses = [], contributions = [], settlements = [], clearings = [], cashChecks = [], reimbursements = [];
let editingExpenseId = null, editingContribId = null, settleCurrency = null, rulesOutdated = false, activeTab = "overview";
let expMode = "cash", expMethodVal = "現金", reimburseTargetId = null, editingReimburseId = null;
let expReceipt = null; // optional receipt photo data URL for the expense sheet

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
{ const csv=document.querySelector(".csvrow"); if(csv) $("settlement").before(csv); }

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
  $("conPayer").innerHTML = opts; $("expPayer").innerHTML = opts;
  const mcOpts = `<option>公費</option>` + opts; $("mcFrom").innerHTML = mcOpts; $("mcTo").innerHTML = mcOpts;
  if (trip.custodian) $("expPayer").value = trip.custodian;
  renderSplitChecks(participants().filter(p => p.weight > 0).map(p => p.name));
  syncExpenseForm();
  renderAdminEmails(); showTab("overview");
  await reloadLedger();
  document.querySelector(".hero").hidden=true; $("appCard").hidden=true; window.scrollTo({top:0});
}
function splitPreview() {
  const amt = Number($("expAmount").value) || 0;
  const cur = $("expCurrency").value;
  const twd = Number($("expTwd").value) || 0;
  const isCard = expMode === "card" || (expMode === "personal" && expMethodVal === "信用卡");
  const eff = isCard && cur !== "TWD" && twd > 0 ? { currency: "TWD", amount: twd } : { currency: cur, amount: amt };
  const checked = [...document.querySelectorAll("[data-split]")].filter(c => c.checked).map(c => c.dataset.split);
  const splitters = participants().filter(pp => checked.includes(pp.name)).map(pp => ({ name: pp.name, weight: Number(pp.weight) > 0 ? Number(pp.weight) : 1 }));
  return { eff, shares: amt > 0 ? splitShares(eff.amount, splitters, eff.currency) : {} };
}
function renderSplitChecks(selected) {
  const { eff, shares } = splitPreview();
  $("splitChecks").innerHTML = participants().map((pp, i) => {
    const on = selected.includes(pp.name);
    const pv = on && shares[pp.name] !== undefined ? `約 ${fmtS(eff.currency, shares[pp.name])}` : "";
    return `<label class="splitpick ${on ? "on" : ""}"><input type="checkbox" data-split="${esc(pp.name)}" ${on ? "checked" : ""}>
      <span class="avatar av${i % 5}">${esc([...pp.name][0] || "?")}</span>
      <span class="pn">${esc(pp.name)}</span><span class="pv">比例 ${pp.weight}${pv ? "・" + pv : ""}</span></label>`;
  }).join("");
  document.querySelectorAll("[data-split]").forEach(c => c.onchange = () =>
    renderSplitChecks([...document.querySelectorAll("[data-split]")].filter(x => x.checked).map(x => x.dataset.split)));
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
  [expenses, contributions, settlements, clearings, cashChecks, reimbursements] = await Promise.all([
    fetchSub("expenses", "date"), fetchSub("contributions", "date"),
    fetchSub("settlements", "createdAt"), fetchSub("clearings", "createdAt"),
    fetchSub("cashChecks", "date"), fetchSub("reimbursements", "date"),
  ]);
  cashChecks.reverse();
  settlements.reverse();
  renderAll();
}
function currentFingerprint() { return ledgerFingerprint(contributions, expenses, participants(), reimbursements); }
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
    const pool = computeCurrencyPool(cur, participants(), contributions, expenses, reimbursements);
    let t = 0;
    for (const pp of Object.values(pool.people)) t += Math.max(0, pp.advancePaid + pp.cardPaid - pp.reimbursed);
    if (t > 0) totals[cur] = Math.round(t * 100) / 100;
  }
  return totals;
}
function renderOverview() {
  if (!currentTrip) return;
  const curs = cashCurrencies();
  const balances = curs.map(cur => {
    const w = fundWallet(cur, participants(), contributions, expenses, Number((currentTrip.fundSafety || {})[cur]) || 0, reimbursements);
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
      公費保管人：${esc(currentTrip.custodian || "")}<br>公費幣別：${primaryCurrency()}<br>參與者：${esc(names)}</p>
      ${isAdmin() && !valid ? `<label>公費幣別（管理員）</label><select id="fundCurSel">${["JPY","TWD","THB","CNY","USD"].map(c=>`<option ${c===primaryCurrency()?"selected":""}>${c}</option>`).join("")}</select>` : ""}
      <p><a class="btn secondary" href="../japan-2027/">🇯🇵 看公開行程</a></p>
    </div>
    ${isAdmin() ? `<div class="dangerzone"><h3>🧹 清除測試資料（管理員）</h3>
      <p class="muted">刪除這趟帳本的全部測試資料：公費繳款 ${contributions.length} 筆、費用 ${expenses.length} 筆、償還代墊 ${reimbursements.length} 筆、現金核對 ${cashChecks.length} 筆、結算 ${settlements.length} 筆、清帳紀錄 ${clearings.length} 筆。旅程、參加人員、公費保管人、旅伴 email 與設定都會保留，帳本會回到乾淨的零、解除鎖定。<b>刪除後無法復原。</b></p>
      <label class="clearcheck"><input type="checkbox" id="clearConfirmCheck"> 我確定要清除這趟的全部測試資料</label>
      <label>在下方輸入「清除」兩個字</label><input id="clearConfirmText" autocomplete="off" placeholder="清除">
      <p><button class="dangerbtn" id="clearTestBtn" disabled>清除全部測試資料</button></p>
      <div id="clearMsg"></div></div>` : ""}`;
  document.querySelectorAll("[data-jump]").forEach(b => b.onclick = () => showTab(b.dataset.jump));
  const clearBtn = $("clearTestBtn");
  if (clearBtn) {
    const syncClear = () => { clearBtn.disabled = !($("clearConfirmCheck").checked && $("clearConfirmText").value.trim() === "清除"); };
    $("clearConfirmCheck").onchange = syncClear;
    $("clearConfirmText").oninput = syncClear;
    clearBtn.onclick = clearTestData;
  }
  const fcs = $("fundCurSel");
  if (fcs) fcs.onchange = async () => {
    try { await updateDoc(doc(db, "trips", currentTrip.id), { fundCurrency: fcs.value });
      currentTrip.fundCurrency = fcs.value; renderAll(); }
    catch (e) { msg($("walletMsg"), friendly(e), "error"); }
  };
}
async function clearTestData() {
  if (!isAdmin() || !currentTrip) return;
  const btn = $("clearTestBtn");
  btn.disabled = true; btn.textContent = "清除中…";
  const names = [["contributions","公費繳款"],["expenses","費用"],["reimbursements","償還代墊"],["cashChecks","現金核對"],["settlements","結算"],["clearings","清帳紀錄"]];
  const counts = {};
  try {
    const refs = [];
    for (const [name, label] of names) {
      const snap = await getDocs(sub(name));
      counts[label] = snap.size;
      snap.forEach(d => refs.push(d.ref));
    }
    for (let i = 0; i < refs.length; i += 450) {
      const batch = writeBatch(db);
      refs.slice(i, i + 450).forEach(r => batch.delete(r));
      await batch.commit();
    }
    await reloadLedger();
    const total = Object.values(counts).reduce((a,b)=>a+b,0);
    const detail = names.map(([,label]) => `${label} ${counts[label]} 筆`).join("、");
    msg($("clearMsg"), `✅ 已清除完成，共 ${total} 筆（${detail}）。帳本已回到乾淨的零，參加人員與設定都保留。`, "ok");
  } catch (e) {
    btn.disabled = false; btn.textContent = "清除全部測試資料";
    msg($("clearMsg"), friendly(e), "error");
  }
}
let editingMemberIdx=null, confirmRemoveIdx=null;
function renderMembers() {
  if (!currentTrip) return;
  const mainCur = primaryCurrency();
  const pool = computeCurrencyPool(mainCur, participants(), contributions, expenses, reimbursements);
  const nonFund = computeNonFund(mainCur, participants(), expenses);
  const admin = isAdmin(), locked = isLocked();
  const cards = participants().map((p,i) => {
    const pp = { ...(pool.people[p.name] || {contributed:0,owed:0}) }; pp.owed = Math.round((pp.owed + (nonFund.detail[p.name]?.owed || 0)) * 100) / 100;
    const pills = [];
    if (admin && p.name === "瑤") pills.push('<span class="pill p">管理員</span>');
    if (currentTrip.custodian === p.name) pills.push('<span class="pill y">公費保管人</span>');
    if (!(p.weight > 0)) pills.push('<span class="pill b">兒童</span>');
    const btns = admin && !locked ? `<div class="dashdiv"></div><div class="textbtns">
      <button class="textbtn" data-mem-edit="${i}">✎ 編輯</button>
      ${currentTrip.custodian === p.name
        ? `<button class="textbtn" data-mem-custodian="">▣ 取消保管人</button>`
        : `<button class="textbtn" data-mem-custodian="${esc(p.name)}">▣ 設為保管人</button>`}
      ${confirmRemoveIdx === i
        ? `<button class="textbtn danger" data-mem-remove-yes="${i}">確定移除？</button><button class="textbtn" data-mem-remove-no="1">取消</button>`
        : `<button class="textbtn" data-mem-remove="${i}">🗑 移除</button>`}
      </div>` : "";
    return `<div class="member"><div class="top"><div class="avatar av${i%5}">${esc([...p.name][0] || "?")}</div>
      <div><span class="nm">${esc(p.name)}</span>${pills.join("")}
      <div class="sub">分攤比例 ${p.weight}・已繳現金公費 ${fmtS(mainCur, pp.contributed)}・應負擔 ${fmtS(mainCur, pp.owed)}${p.note ? "・" + esc(p.note) : ""}</div>
      </div></div>${btns}</div>`;
  }).join("");
  $("members").innerHTML = `
    <div class="panehead"><h3>參加人員（${participants().length} 人）</h3>
    ${admin && !locked ? '<button class="greenpill" id="addMemberBtn">＋ 新增人員</button>' : ""}</div>
    <p class="intro">預設名稱可以直接改成真名。分攤比例：成人 1、兒童可設 0 或 0.5，記帳時自動帶入。</p>
    <div class="membergrid">${cards}</div><div id="memMsg2"></div>`;
  const ab=$("addMemberBtn"); if(ab) ab.onclick=()=>{editingMemberIdx=null;$("memberFormTitle").textContent="新增人員";$("memName").value="";$("memWeight").value="1";$("memNote").value="";$("memberForm").hidden=false;$("memberForm").scrollIntoView({behavior:"smooth"});};
  document.querySelectorAll("[data-mem-edit]").forEach(b=>b.onclick=()=>{const i=+b.dataset.memEdit,p=participants()[i];editingMemberIdx=i;$("memberFormTitle").textContent="編輯人員";$("memName").value=p.name;$("memWeight").value=String(p.weight);$("memNote").value=p.note||"";$("memberForm").hidden=false;$("memberForm").scrollIntoView({behavior:"smooth"});});
  document.querySelectorAll("[data-mem-custodian]").forEach(b=>b.onclick=async()=>{try{await updateDoc(doc(db,"trips",currentTrip.id),{custodian:b.dataset.memCustodian||null});currentTrip.custodian=b.dataset.memCustodian||null;renderAll();}catch(e){msg($("memMsg2"),friendly(e),"error");}});
  document.querySelectorAll("[data-mem-remove]").forEach(b=>b.onclick=()=>{confirmRemoveIdx=+b.dataset.memRemove;renderMembers();});
  document.querySelectorAll("[data-mem-remove-no]").forEach(b=>b.onclick=()=>{confirmRemoveIdx=null;renderMembers();});
  document.querySelectorAll("[data-mem-remove-yes]").forEach(b=>b.onclick=async()=>{
    const i=+b.dataset.memRemoveYes, gone=participants()[i];
    const hasRecords = contributions.some(c=>c.payer===gone.name)
      || expenses.some(raw=>{const e=normaliseExpense(raw,participants());return e.payer===gone.name||e.cardholder===gone.name||(e.splitParticipants||[]).includes(gone.name);})
      || clearings.some(c=>c.from===gone.name||c.to===gone.name);
    if(hasRecords){confirmRemoveIdx=null;renderMembers();msg($("memMsg2"),gone.name+" 已經有繳款／費用／清帳紀錄，不能移除（移除會讓金額對不起來）。如需更名請用「編輯」。","error");return;}
    const next=participants().filter((_,j)=>j!==i);
    const upd={participants:next}; if(currentTrip.custodian===gone.name) upd.custodian=null;
    try{await updateDoc(doc(db,"trips",currentTrip.id),upd);currentTrip.participants=next;if(upd.custodian===null)currentTrip.custodian=null;confirmRemoveIdx=null;refreshParticipantInputs();renderAll();}
    catch(e){msg($("memMsg2"),friendly(e),"error");}
  });
}
function refreshParticipantInputs(){
  const opts=participants().map(p=>`<option>${esc(p.name)}</option>`).join("");
  $("conPayer").innerHTML=opts;$("expPayer").innerHTML=opts;
  const mcOpts=`<option>公費</option>`+opts;$("mcFrom").innerHTML=mcOpts;$("mcTo").innerHTML=mcOpts;
  renderSplitChecks(participants().filter(p=>p.weight>0).map(p=>p.name));
  const names=participants().map(p=>`${p.name}${p.weight===0?"（不分攤）":""}`).join("、");
  $("participants").textContent="參與者："+names+"｜公費保管人："+(currentTrip.custodian||"尚未設定");
}
$("cancelMemberBtn").onclick=()=>{$("memberForm").hidden=true;editingMemberIdx=null;};
$("saveMemberBtn").onclick=async()=>{
  if(!isAdmin()||isLocked())return;
  const name=$("memName").value.trim(), weight=Number($("memWeight").value), note=$("memNote").value.trim();
  if(!name){msg($("memMsg"),"請填姓名。","error");return;}
  const list=participants().map(p=>({...p}));
  if(list.some((p,i)=>p.name===name&&i!==editingMemberIdx)){msg($("memMsg"),"已經有同名的人了。","error");return;}
  const oldName=editingMemberIdx!==null?list[editingMemberIdx].name:null;
  const rec={name,weight}; if(note)rec.note=note;
  if(editingMemberIdx!==null)list[editingMemberIdx]=rec;else list.push(rec);
  try{
    const upd={participants:list};
    if(oldName&&oldName!==name&&currentTrip.custodian===oldName)upd.custodian=name;
    await updateDoc(doc(db,"trips",currentTrip.id),upd);
    currentTrip.participants=list; if(upd.custodian)currentTrip.custodian=upd.custodian;
    if(oldName&&oldName!==name){ // rename in records so history follows
      for(const c of contributions)if(c.payer===oldName)await updateDoc(subDoc("contributions",c.id),{payer:name});
      for(const raw of expenses){const e=normaliseExpense(raw,participants());const u={};
        if(e.payer===oldName)u.payer=name; if(e.cardholder===oldName)u.cardholder=name;
        if((e.splitParticipants||[]).includes(oldName))u.splitParticipants=e.splitParticipants.map(n=>n===oldName?name:n);
        if(Object.keys(u).length)await updateDoc(subDoc("expenses",raw.id),u);}
      for(const c of clearings){const u={};if(c.from===oldName)u.from=name;if(c.to===oldName)u.to=name;
        if(Object.keys(u).length)await updateDoc(subDoc("clearings",c.id),u);}
      await reloadLedger();
    }
    $("memberForm").hidden=true;editingMemberIdx=null;refreshParticipantInputs();renderAll();
  }catch(e){msg($("memMsg"),friendly(e),"error");}
};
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
    const rows = [["日期", "類別", "項目", "金額", "幣別", "來源", "付款方式", "付款人", "實際台幣", "分攤", "分攤的人", "已償還金額", "備註"]];
    for (const raw of expenses) { const e = normaliseExpense(raw, participants());
      rows.push([e.date, e.category, e.title, e.amount, e.currency, sourceLabel(e), e.method, e.payer || "", e.twdAmount ?? "", e.split ? "要分攤" : "不分攤", (e.splitParticipants || []).join("、"), reimbursedFor(e, reimbursements) || "", e.note || ""]); }
    downloadCsv(`${trip}-費用.csv`, rows);
  } else if (kind === "contrib") {
    const rows = [["日期", "繳款人", "金額", "幣別", "方式", "備註"]];
    for (const c of contributions) rows.push([c.date, c.payer, c.amount, c.currency, c.method, c.note || ""]);
    downloadCsv(`${trip}-公費繳款.csv`, rows);
  } else {
    const rows = [["幣別", "姓名", "已繳公費", "代墊未償還", "應分攤", "應收/應付(正=應收)"]];
    for (const cur of walletCurrencies()) {
      const pool = computeCurrencyPool(cur, participants(), contributions, expenses, reimbursements);
      for (const p of participants()) { const pp = pool.people[p.name]; if (!pp) continue;
        const nf = computeNonFund(cur, participants(), expenses);
        const owed = Math.round((pp.owed + (nf.detail[p.name]?.owed || 0)) * 100) / 100;
        const net = Math.round((pp.net + (nf.net[p.name] || 0)) * 100) / 100;
        rows.push([cur, p.name, pp.contributed, Math.round((pp.advancePaid + pp.cardPaid - pp.reimbursed) * 100) / 100, owed, net]); }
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
const CUR_ORDER = ["JPY", "TWD", "THB", "CNY", "USD", "EUR", "KRW"];
const sortCurs = cs => [...cs].sort((a, b) => {
  const ia = CUR_ORDER.indexOf(a), ib = CUR_ORDER.indexOf(b);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
});
// Primary cash-fund currency for this trip (Japan = JPY). Stored on the trip
// doc as fundCurrency; older trips without it default to JPY.
function primaryCurrency() { return currentTrip?.fundCurrency || "JPY"; }
// Currencies that actually have cash-fund activity: contributions, cash /
// transfer fund spending, or reimbursed advances. A pending / back-entered
// credit-card charge settles in TWD but is NOT cash fund, so it must never
// create a 現金公費 (TWD) card.
function cashCurrencies() {
  const set = new Set([primaryCurrency()]);
  for (const c of contributions) if (Number(c.amount) > 0) set.add(c.currency);
  for (const r of reimbursements) if (Number(r.amount) > 0) set.add(r.currency);
  for (const raw of expenses) {
    const e = normaliseExpense(raw, participants());
    if (e.source === "fund" && e.amount > 0) set.add(e.currency);
    const repaid = reimbursedFor(e, reimbursements);
    const eff = effectiveAmount(e);
    if (repaid > 0 && eff) set.add(eff.currency);
  }
  const rest = sortCurs([...set].filter(c => c !== primaryCurrency()));
  return [primaryCurrency(), ...rest];
}
// Settlement tabs: primary + any currency with real activity (incl. card
// charges that land in TWD once back-entered / pending).
function settlementCurrencies() {
  const set = new Set([primaryCurrency(), ...cashCurrencies()]);
  for (const cur of currenciesInPlay(contributions, expenses, participants(), reimbursements)) set.add(cur);
  const rest = sortCurs([...set].filter(c => c !== primaryCurrency()));
  return [primaryCurrency(), ...rest];
}
// Back-compat alias: settlement / CSV / formal settle use settlement list.
function walletCurrencies() { return settlementCurrencies(); }
function dateSlash(d) { return String(d || "").replaceAll("-", "/"); }
function listRow(titleHtml, subHtml, amtHtml, actionsHtml = "") {
  return `<div class="listrow"><div class="main"><div class="ttl">${titleHtml}</div><div class="sub">${subHtml}</div></div>${amtHtml}${actionsHtml}</div>`;
}
function renderWallet() {
  const safety = currentTrip.fundSafety || {};
  const primary = primaryCurrency();
  const norm = expenses.map(x => normaliseExpense(x, participants()));
  const cashCards = cashCurrencies().map(cur => {
    const w = fundWallet(cur, participants(), contributions, expenses, Number(safety[cur]) || 0, reimbursements);
    const safetyVal = Number(safety[cur]) || 0;
    const topupInner = w.need > 0
      ? `<div>餘額 ${fmtS(cur,w.balance)}，低於安全水位 ${fmtS(cur,safetyVal)}，還差 ${fmtS(cur,w.need)}。依分攤權重每人補收（${cur==="JPY"?"進位到 ¥1,000":cur==="TWD"?"進位到 NT$100":"進位到 10"}），補完預計餘額 ${fmtS(cur,w.projectedBalance)}。</div>
         ${!isLocked() ? w.suggestions.map(sg => `<div class="topup-row"><label><input type="checkbox" data-topup-check="${esc(sg.name)}" data-topup-cur="${cur}" checked></label><span class="nm">${esc(sg.name)}</span><input type="number" min="0" step="any" value="${sg.amount}" data-topup-amt="${esc(sg.name)}" data-topup-amt-cur="${cur}"><span>${cur}</span></div>`).join("") +
         `<p><button class="greenpill" data-topup-all="${cur}">一鍵登記全員補收</button>
         <button class="softbtn" data-topup-one="${cur}">逐人登記</button></p>` : ""}`
      : `<div>餘額 ${fmtS(cur,w.balance)}，已達安全水位 ${fmtS(cur,safetyVal)}，不需補收。</div>`;
    const actions = cur === primary ? `<div class="fundactions">
        <button class="greenpill" id="openContribBtn" ${isLocked() ? "disabled" : ""}>＋ 登記繳款／補收</button>
        <button class="softbtn" id="openReimburseBtn" ${isLocked() ? "disabled" : ""}>償還代墊</button>
        <button class="softbtn" id="openCashCheckBtn" ${isLocked() ? "disabled" : ""}>核對實際現金</button>
      </div>` : "";
    return `<div class="fundcard">
      <div class="lb">▣ 現金公費餘額（${cur}）</div>
      <div class="bigbal ${w.balance < 0 ? "neg" : ""}">${fmtS(cur, w.balance)}</div>
      <div class="intro" style="margin:0">保管人：${currentTrip.custodian ? esc(currentTrip.custodian) : "尚未設定（在「參加人員」或編輯旅程設定）"}${w.balance<0?'　<span style="color:#b3371f;font-weight:700">⚠️ 透支，保管人先墊著</span>':""}</div>
      <div class="stat3">
        <div><div class="k">已收現金公費</div><div class="v">${fmtS(cur,w.contribTotal)}</div></div>
        <div><div class="k">現金／轉帳支出</div><div class="v">${fmtS(cur,w.fundCashSpend)}</div></div>
        <div><div class="k">已償還代墊</div><div class="v">${fmtS(cur,w.reimbursedTotal)}</div></div>
      </div>
      <div class="formulabox">怎麼算：已收 ${fmtS(cur,w.contribTotal)} − 現金／轉帳公費支出 ${fmtS(cur,w.fundCashSpend)} − 已償還代墊 ${fmtS(cur,w.reimbursedTotal)} = 現金餘額 ${fmtS(cur,w.balance)}
        <div class="note">現金公費只算現金流：信用卡刷的費用不扣這裡，也不會和台幣信用卡金額互相抵扣。</div></div>
      <div class="topupbox ${w.need>0?"warnbox":""}"><span class="hd">補繳建議</span>${w.need>0?'<span class="ok" style="color:#9a741f">建議補收</span>':'<span class="ok">不需補收</span>'}
        ${topupInner}
        <div class="note" style="color:var(--dim);margin-top:10px">安全水位 ${fmtS(cur,safetyVal)}（餘額低於此金額就建議補收）</div>
        ${isAdmin() && !isLocked() ? `<button class="textbtn" data-safety-edit="${cur}">✎ 修改</button>
        <div class="topup-row" data-safety-row="${cur}" hidden><input type="number" min="0" step="any" value="${safetyVal}" data-safety="${cur}"><button class="btn secondary small" data-safety-save="${cur}">儲存</button></div>` : ""}
      </div>${actions}</div>`;
  }).join("");

  // Credit-card public fund card (Space: big TWD total + blue explanation).
  const cardExpenses = norm.filter(e => e.method === "信用卡" && e.source === "personal" && e.fundEligible);
  let creditCard = "";
  if (cardExpenses.length) {
    let twdTotal = 0, pending = 0;
    const rows = cardExpenses.map(e => {
      const eff = effectiveAmount(e);
      if (eff && eff.currency === "TWD") twdTotal += Math.max(0, eff.amount - reimbursedFor(e, reimbursements));
      if (!eff) pending++;
      const amt = eff ? fmtS(eff.currency, eff.amount) : fmtS(e.currency, e.amount);
      const repaid = reimbursedFor(e, reimbursements);
      const sub = `${dateSlash(e.date)}・刷卡人 ${esc(e.payer)}${eff && e.currency !== "TWD" ? `・原幣 ${fmtS(e.currency, e.amount)}` : ""}${!eff ? "・待補登台幣金額" : ""}${repaid > 0 ? `・已償還 ${fmtS(eff.currency, repaid)}` : ""}`;
      return listRow(esc(e.title), sub, `<span class="amt">${amt}</span>`);
    }).join("");
    creditCard = `<div class="fundcard" style="background-image:none"><div class="lb">▣ 信用卡公費（刷卡人代墊）</div>
      <div class="creditbig"><span class="bigbal">${fmtS("TWD", twdTotal)}</span><span class="note">待分攤／償還刷卡人${pending ? `（另有 ${pending} 筆待補登）` : ""}</span></div>
      <div class="infobox">信用卡公費不扣現金公費餘額，也不會讓台幣現金公費變成負數。它是刷卡人先代墊，結算時由分攤的人補付，或用現金公費償還刷卡人。<br>原幣金額僅供參考；補登台幣實際扣款後，只以台幣結算，同一筆不會同時計入日幣與台幣。</div>
      <h4 class="sectiontitle">信用卡公費明細</h4><div class="inlist">${rows}</div></div>`;
  }

  // Per-person paid status (Space cards; 已繳 = sum of that person's records).
  const paidSections = cashCurrencies().map(cur => {
    const w = fundWallet(cur, participants(), contributions, expenses, Number(safety[cur]) || 0, reimbursements);
    const cards = participants().map((p, i) => {
      if (!(p.weight > 0)) return "";
      const amt = w.people[p.name]?.contributed || 0;
      const cnt = contributions.filter(c => c.payer === p.name && c.currency === cur && Number(c.amount) > 0).length;
      return `<div class="paidcard"><div class="avatar av${i % 5}">${esc([...p.name][0] || "?")}</div>
        <div class="main"><div class="nmrow"><span class="nm">${esc(p.name)}</span>${currentTrip.custodian === p.name ? '<span class="pill y">保管人</span>' : ""}</div>
        <div class="sub">${amt > 0 ? `已繳 ${fmtS(cur, amt)}${cnt > 1 ? `（${cnt} 筆）` : ""}` : "尚未繳款"}</div></div>
        ${amt > 0 ? '<span class="pill g">已繳款</span>' : '<span class="pill p">尚未繳款</span>'}</div>`;
    }).join("");
    return `<h3 class="sectiontitle">每人繳款情形（現金公費${cur === primary ? "" : "・" + cur}）</h3><div class="paidgrid">${cards}</div>`;
  }).join("");

  // Cash-fund spending list.
  const cashSpend = norm.filter(e => e.source === "fund" && e.method !== "信用卡");
  const cashSpendSection = cashSpend.length ? `<h3 class="sectiontitle">現金公費支出明細</h3><div class="listcard">` +
    cashSpend.map(e => listRow(
      `${esc(e.title)}<span class="dim">・${esc(e.method)}</span>`,
      `${dateSlash(e.date)}・${esc(e.category)}・現金公費${currentTrip.custodian ? "（保管人 " + esc(currentTrip.custodian) + "）" : ""}`,
      `<span class="amt">−${fmtS(e.currency, e.amount)}</span>`)).join("") + `</div>` : "";

  // Reimbursement records (bound to expenses) + legacy fully-repaid rows.
  const boundIds = new Set(reimbursements.map(r => r.expenseId));
  const legacyRepaid = norm.filter(e => e.reimbursed && !boundIds.has(e.id) && e.source === "personal" && e.fundEligible);
  const reimburseRows = [
    ...[...reimbursements].reverse().map(r => {
      const e = norm.find(x => x.id === r.expenseId);
      return listRow(
        `${esc(e?.title || "代墊")}<span class="dim">・還給 ${esc(e?.payer || "")}</span>`,
        `${dateSlash(r.date)}・現金公費償還代墊${r.note ? "・" + esc(r.note) : ""}`,
        `<span class="amt">−${fmtS(r.currency, r.amount)}</span>`,
        canEdit(r) && !isLocked() ? `<button class="iconbtn" data-edit-reimb="${r.id}" aria-label="編輯償還" title="編輯">✎</button><button class="iconbtn" data-del-reimb="${r.id}" aria-label="刪除償還" title="刪除">🗑</button>` : "");
    }),
    ...legacyRepaid.map(e => {
      const eff = effectiveAmount(e);
      return listRow(
        `${esc(e.title)}<span class="dim">・還給 ${esc(e.payer)}</span>`,
        `${dateSlash(e.date)}・已從公費償還（舊紀錄）`,
        `<span class="amt">−${eff ? fmtS(eff.currency, eff.amount) : fmtS(e.currency, e.amount)}</span>`);
    }),
  ];
  const reimburseSection = reimburseRows.length ? `<h3 class="sectiontitle">償還紀錄</h3><div class="listcard">` + reimburseRows.join("") + `</div>` : "";

  // Cash-check records.
  const checkSection = cashChecks.length ? `<h3 class="sectiontitle">核對紀錄</h3><div class="listcard">` +
    cashChecks.map(c => {
      const diff = Number(c.actual) - Number(c.book);
      return listRow(
        `核對實際現金<span class="dim">・${esc(c.currency)}</span>`,
        `${dateSlash(c.date)}・帳面 ${fmtS(c.currency, c.book)}${diff === 0 ? "・相符 ✓" : `・差額 ${diff > 0 ? "+" : "−"}${fmtS(c.currency, Math.abs(diff))}`}${c.note ? "・" + esc(c.note) : ""}`,
        `<span class="amt">${fmtS(c.currency, c.actual)}</span>`,
        canEdit(c) && !isLocked() ? `<button class="iconbtn" data-del-check="${c.id}" aria-label="刪除核對紀錄" title="刪除">🗑</button>` : "");
    }).join("") + `</div>` : "";

  $("wallet").innerHTML = cashCards + creditCard + paidSections + cashSpendSection + reimburseSection + checkSection;

  const ocb = $("openContribBtn"); if (ocb) ocb.onclick = () => openContribSheet({ mode: "all" });
  const orb = $("openReimburseBtn"); if (orb) orb.onclick = openReimburseSheet;
  const okb = $("openCashCheckBtn"); if (okb) okb.onclick = openCashCheckSheet;
  document.querySelectorAll("[data-del-check]").forEach(b => b.onclick = async () => {
    if (!confirm("確定刪除這筆核對紀錄？")) return;
    try { await deleteDoc(subDoc("cashChecks", b.dataset.delCheck)); await reloadLedger(); }
    catch (e) { msg($("conMsg"), friendly(e), "error"); }
  });
  document.querySelectorAll("[data-del-reimb]").forEach(b => b.onclick = async () => {
    if (!confirm("確定刪除這筆償還紀錄？現金公費餘額會加回來。")) return;
    try { await deleteDoc(subDoc("reimbursements", b.dataset.delReimb)); await reloadLedger(); }
    catch (e) { msg($("conMsg"), friendly(e), "error"); }
  });
  document.querySelectorAll("[data-edit-reimb]").forEach(b => b.onclick = () => {
    const r = reimbursements.find(x => x.id === b.dataset.editReimb); if (!r) return;
    openReimburseSheet(r.expenseId, r);
  });
  document.querySelectorAll("[data-topup-all]").forEach(b => b.onclick = () => registerTopups(b.dataset.topupAll));
  document.querySelectorAll("[data-topup-one]").forEach(b => b.onclick = () => {
    const cur = b.dataset.topupOne;
    const w = fundWallet(cur, participants(), contributions, expenses, Number(safety[cur]) || 0, reimbursements);
    const first = w.suggestions[0];
    openContribSheet({ mode: "single", payer: first?.name, amount: first?.amount, currency: cur, note: "補收公費" });
  });
  document.querySelectorAll("[data-safety-edit]").forEach(b => b.onclick = () => { document.querySelector(`[data-safety-row="${b.dataset.safetyEdit}"]`).hidden = false; });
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
/* ----- 償還代墊 / 核對實際現金 sheets ----- */
function openReimburseSheet(onlyExpenseId = null, editRec = null) {
  if (isLocked()) return;
  reimburseTargetId = onlyExpenseId; editingReimburseId = editRec?.id || null;
  const due = expenses.map(x => normaliseExpense(x, participants()))
    .filter(e => e.source === "personal" && e.fundEligible)
    .map(e => { const eff = effectiveAmount(e); const repaid = reimbursedFor(e, reimbursements);
      return { e, eff, repaid, remaining: eff ? Math.round((eff.amount - repaid) * 100) / 100 : null }; })
    .filter(x => !x.eff || x.remaining > 0 || x.e.id === onlyExpenseId);
  $("reimburseList").innerHTML = due.length ? `<div class="listcard">` + due.map(({ e, eff, repaid, remaining }) =>
    listRow(
      `${esc(e.title)}<span class="dim">・還給 ${esc(e.payer)}</span>`,
      `${dateSlash(e.date)}・${e.method === "信用卡" ? "信用卡代墊" : "個人代墊"}${!eff ? "・待補登台幣，補登後才能償還" : repaid > 0 ? `・已償還 ${fmtS(eff.currency, repaid)}，還差 ${fmtS(eff.currency, remaining)}` : ""}`,
      `<span class="amt">${eff ? fmtS(eff.currency, remaining) : fmtS(e.currency, e.amount)}</span>`,
      eff && canEdit(e) ? `<button class="softbtn" data-reimburse="${e.id}">償還</button>` : "")).join("") + `</div>`
    : "<p class='muted'>目前沒有未償還的代墊。</p>";
  msg($("reimburseMsg"), "");
  const showForm = (e, eff, remaining) => {
    reimburseTargetId = e.id;
    $("reimburseForm").hidden = false;
    $("reimburseAmount").value = editRec ? editRec.amount : remaining;
    $("reimburseAmount").dataset.currency = eff.currency;
    $("reimburseAmount").dataset.remaining = editRec ? remaining + Number(editRec.amount) : remaining;
    $("reimburseDate").value = editRec?.date || today();
    $("reimburseNote").value = editRec?.note || "";
    $("saveReimburseBtn").textContent = editRec ? "儲存修改" : `登記償還（還給 ${e.payer}）`;
    $("reimburseAmount").focus({ preventScroll: true });
  };
  document.querySelectorAll("[data-reimburse]").forEach(b => b.onclick = () => {
    const x = due.find(d => d.e.id === b.dataset.reimburse); if (x) showForm(x.e, x.eff, x.remaining);
  });
  $("reimburseForm").hidden = true;
  if (onlyExpenseId) { const x = due.find(d => d.e.id === onlyExpenseId); if (x?.eff) showForm(x.e, x.eff, x.remaining); }
  $("reimburseSheet").hidden = false; document.body.style.overflow = "hidden";
}
$("saveReimburseBtn").onclick = async () => {
  if (!currentTrip || isLocked() || !reimburseTargetId) return;
  const amount = Number($("reimburseAmount").value);
  const remaining = Number($("reimburseAmount").dataset.remaining) || 0;
  if (!(amount > 0)) { msg($("reimburseMsg"), "請填正確的償還金額。", "error"); return; }
  if (amount > remaining + 0.001) { msg($("reimburseMsg"), `償還金額不能超過還差的 ${fmtS($("reimburseAmount").dataset.currency, remaining)}。`, "error"); return; }
  const data = { expenseId: reimburseTargetId, amount, currency: $("reimburseAmount").dataset.currency,
    date: $("reimburseDate").value || today(), note: $("reimburseNote").value.trim() };
  try {
    if (editingReimburseId) await updateDoc(subDoc("reimbursements", editingReimburseId), data);
    else await addDoc(sub("reimbursements"), { ...data, createdByEmail: myEmail(), createdAt: serverTimestamp() });
    closeSheet("reimburseSheet"); await reloadLedger();
    msg($("conMsg"), "已登記償還，現金公費餘額已扣除。", "ok");
  } catch (e) { msg($("reimburseMsg"), friendly(e), "error"); }
};
function syncCashCheck() {
  const cur = $("cashCheckCurrency").value;
  const w = fundWallet(cur, participants(), contributions, expenses, Number((currentTrip.fundSafety || {})[cur]) || 0, reimbursements);
  $("cashCheckBook").textContent = `帳面現金公費餘額（${cur}）：${fmtS(cur, w.balance)}。數一數保管人手上的現金，填實際金額登記核對。`;
  return w;
}
function openCashCheckSheet() {
  if (isLocked()) return;
  $("cashCheckCurrency").value = primaryCurrency();
  syncCashCheck();
  $("cashCheckActual").value = ""; $("cashCheckNote").value = "";
  msg($("cashCheckMsg"), "");
  $("cashCheckSheet").hidden = false; document.body.style.overflow = "hidden";
}
$("cashCheckCurrency").addEventListener("change", syncCashCheck);
function closeSheet(id) { $(id).hidden = true; document.body.style.overflow = ""; }
$("closeReimburseBtn").onclick = () => closeSheet("reimburseSheet");
$("closeCashCheckBtn").onclick = () => closeSheet("cashCheckSheet");
$("saveCashCheckBtn").onclick = async () => {
  if (!currentTrip || isLocked()) return;
  const actual = Number($("cashCheckActual").value);
  if ($("cashCheckActual").value === "" || !(actual >= 0)) { msg($("cashCheckMsg"), "請填實際數到的現金金額。", "error"); return; }
  const cur = $("cashCheckCurrency").value;
  const w = fundWallet(cur, participants(), contributions, expenses, Number((currentTrip.fundSafety || {})[cur]) || 0, reimbursements);
  try {
    await addDoc(sub("cashChecks"), {
      currency: cur, actual, book: w.balance, date: today(),
      note: $("cashCheckNote").value.trim(),
      createdByEmail: myEmail(), createdAt: serverTimestamp(),
    });
    closeSheet("cashCheckSheet"); await reloadLedger();
    const diff = actual - w.balance;
    msg($("conMsg"), diff === 0 ? "核對完成，實際現金與帳面相符 ✓" : `核對完成，實際與帳面差 ${diff > 0 ? "+" : "−"}${fmtS(cur, Math.abs(diff))}，已登記在核對紀錄。`, diff === 0 ? "ok" : "notice");
  } catch (e) { msg($("cashCheckMsg"), friendly(e), "error"); }
};
async function registerTopups(cur) {
  const rows = [...document.querySelectorAll(`[data-topup-check][data-topup-cur="${cur}"]`)].filter(c => c.checked)
    .map(c => ({ name: c.dataset.topupCheck, amount: Number(document.querySelector(`[data-topup-amt="${CSS.escape(c.dataset.topupCheck)}"][data-topup-amt-cur="${cur}"]`).value) }))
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
  $("contribList").innerHTML = contributions.length ? `<div class="listcard">` + contributions.map(c =>
    listRow(
      `${esc(c.payer)}<span class="dim">・${esc(c.method || "現金")}</span>`,
      `${dateSlash(c.date)}・${esc(c.note || "公費繳款")}`,
      `<span class="amt plus">+${fmtS(c.currency, c.amount)}</span>`,
      canEdit(c) && !isLocked() ? `<button class="iconbtn" data-edit-con="${c.id}" aria-label="編輯繳款" title="編輯">✎</button><button class="iconbtn" data-del-con="${c.id}" aria-label="刪除繳款" title="刪除">🗑</button>` : "")
  ).join("") + `</div>`
    : "<p class='muted'>尚無繳款紀錄。收了公費就從上面登記。</p>";
  document.querySelectorAll("[data-edit-con]").forEach(b => b.onclick = () => {
    const c = contributions.find(x => x.id === b.dataset.editCon); if (!c) return;
    openContribSheet({ mode: "single", editId: c.id, payer: c.payer, date: c.date, amount: c.amount,
      currency: c.currency, method: c.method, note: c.note || "" });
  });
  document.querySelectorAll("[data-del-con]").forEach(b => b.onclick = async () => {
    if (!confirm("確定刪除這筆繳款紀錄？")) return;
    try { await deleteDoc(subDoc("contributions", b.dataset.delCon)); await reloadLedger(); }
    catch (e) { msg($("conMsg"), friendly(e), "error"); }
  });
}
/* ----- contribution sheet: 一次收齊 / 單筆登記 (Space style) ----- */
let conMode = "all", conMethod = "現金";
const conPicked = new Set();
function renderConPicks() {
  $("conPickGrid").innerHTML = participants().map((pp, i) => `
    <button type="button" class="pick ${conPicked.has(pp.name) ? "on" : ""}" data-con-pick="${esc(pp.name)}" aria-pressed="${conPicked.has(pp.name)}">
      <span class="box">${conPicked.has(pp.name) ? "✓" : ""}</span>
      <span class="avatar av${i % 5}">${esc([...pp.name][0] || "?")}</span>
      <span class="pn">${esc(pp.name)}</span>
    </button>`).join("");
  document.querySelectorAll("[data-con-pick]").forEach(b => b.onclick = () => {
    const n = b.dataset.conPick;
    conPicked.has(n) ? conPicked.delete(n) : conPicked.add(n);
    renderConPicks(); syncConSheet();
  });
}
function syncConSheet() {
  document.querySelectorAll("[data-con-mode]").forEach(b => b.classList.toggle("on", b.dataset.conMode === conMode));
  document.querySelectorAll("[data-con-method]").forEach(b => b.classList.toggle("on", b.dataset.conMethod === conMethod));
  $("conAllWrap").hidden = conMode !== "all";
  $("conSingleWrap").hidden = conMode !== "single";
  $("conAmountLabel").textContent = conMode === "all" ? "每人金額 *" : "金額 *";
  const amt = Number($("conAmount").value) || 0;
  $("conPickHint").textContent = conMode === "all"
    ? `已勾 ${conPicked.size} 人${amt > 0 ? `，每人 ${fmtS($("conCurrency").value, amt)}，共 ${fmtS($("conCurrency").value, amt * conPicked.size)}` : ""}。每人會各建一筆紀錄，之後可個別編輯／刪除。`
    : "";
  $("addContribBtn").textContent = editingContribId ? "儲存修改"
    : conMode === "all" ? `登記繳款（${conPicked.size} 人）` : "登記繳款";
}
function openContribSheet(opts = {}) {
  if (isLocked()) return;
  editingContribId = opts.editId || null;
  conMode = opts.mode || "all";
  conMethod = opts.method || "現金";
  conPicked.clear();
  participants().filter(pp => (Number(pp.weight) || 0) > 0).forEach(pp => conPicked.add(pp.name));
  $("contribFormTitle").textContent = editingContribId ? "編輯繳款" : "登記公費繳款";
  $("conModeTabs").hidden = !!editingContribId;
  if (opts.payer) $("conPayer").value = opts.payer;
  $("conDate").value = opts.date || today();
  $("conAmount").value = opts.amount ?? "";
  $("conCurrency").value = opts.currency || primaryCurrency();
  $("conNote").value = opts.note || "";
  msg($("conSheetMsg"), "");
  renderConPicks(); syncConSheet();
  $("contribSheet").hidden = false;
  document.body.style.overflow = "hidden";
}
function closeContribSheet() {
  $("contribSheet").hidden = true;
  document.body.style.overflow = "";
  editingContribId = null;
}
document.querySelectorAll("[data-con-mode]").forEach(b => b.onclick = () => { conMode = b.dataset.conMode; syncConSheet(); });
document.querySelectorAll("[data-con-method]").forEach(b => b.onclick = () => { conMethod = b.dataset.conMethod; syncConSheet(); });
$("conAmount").addEventListener("input", syncConSheet);
$("conCurrency").addEventListener("change", syncConSheet);
$("closeContribBtn").onclick = closeContribSheet;
$("contribSheet").addEventListener("click", e => { if (e.target === $("contribSheet")) closeContribSheet(); });
$("addContribBtn").onclick = async () => {
  if (!currentTrip || isLocked()) return;
  const amount = Number($("conAmount").value);
  if (!(amount > 0)) { msg($("conSheetMsg"), "請填正確金額。", "error"); return; }
  const base = { date: $("conDate").value || today(), amount,
    currency: $("conCurrency").value, method: conMethod, note: $("conNote").value.trim() };
  try {
    $("addContribBtn").disabled = true;
    if (editingContribId) {
      await updateDoc(subDoc("contributions", editingContribId), { ...base, payer: $("conPayer").value });
      msg($("conMsg"), "已儲存修改，餘額已重算。", "ok");
    } else if (conMode === "all") {
      const names = participants().map(pp => pp.name).filter(n => conPicked.has(n));
      if (!names.length) { msg($("conSheetMsg"), "請至少勾一位繳款的人。", "error"); return; }
      for (const name of names) await addDoc(sub("contributions"),
        { ...base, payer: name, createdByEmail: myEmail(), createdAt: serverTimestamp() });
      msg($("conMsg"), `已登記 ${names.length} 人繳款，每人 ${fmtS(base.currency, amount)}。`, "ok");
    } else {
      await addDoc(sub("contributions"),
        { ...base, payer: $("conPayer").value, createdByEmail: myEmail(), createdAt: serverTimestamp() });
      msg($("conMsg"), "已登記。", "ok");
    }
    closeContribSheet(); await reloadLedger();
  } catch (e) { msg($("conSheetMsg"), friendly(e), "error"); }
  finally { $("addContribBtn").disabled = isLocked(); }
};

/* ---------- expenses ---------- */
const MODE_HINT = {
  cash: "從現金公費直接付現金／轉帳，會扣現金公費餘額，不算保管人的代墊。",
  card: "用某人的信用卡刷、由公費負擔：本質是刷卡人先代墊，不扣現金公費，結算時再分攤或由現金公費償還。",
  personal: "先由某位旅伴墊付，結算時再分攤；勾「由公費負擔」才會優先用現金公費償還。",
};
function syncExpenseForm() {
  document.querySelectorAll("[data-exp-mode]").forEach(b => b.classList.toggle("on", b.dataset.expMode === expMode));
  $("expModeHint").textContent = MODE_HINT[expMode];
  const isCard = expMode === "card" || (expMode === "personal" && expMethodVal === "信用卡");
  $("expPayerWrap").hidden = expMode === "cash";
  $("expPayerLabel").textContent = expMode === "card" ? "刷卡付款人 *（先代墊的人）" : "付款人（代墊的人）";
  $("expMethodWrap").hidden = expMode === "card";
  $("expCardBox").hidden = expMode !== "card";
  const methods = expMode === "cash" ? ["現金", "轉帳"] : ["現金", "信用卡", "轉帳"];
  if (!methods.includes(expMethodVal)) expMethodVal = "現金";
  $("expMethodSeg").innerHTML = methods.map(m =>
    `<button type="button" class="${m === expMethodVal ? "on" : ""}" data-exp-method="${m}">${m}</button>`).join("");
  document.querySelectorAll("[data-exp-method]").forEach(b => b.onclick = () => { expMethodVal = b.dataset.expMethod; syncExpenseForm(); });
  $("expMethodHint").textContent = expMode === "cash" ? "刷卡請改選「信用卡公費」，並指定刷卡付款人。" : "";
  const cur = $("expCurrency").value;
  $("twdWrap").hidden = !(isCard && cur !== "TWD");
  $("expTwdHint").textContent = Number($("expTwd").value) > 0
    ? "已補登：這筆只以台幣實際扣款結算，原幣金額僅供參考。"
    : "還沒補登會標「待補登台幣」，先不進正式結算；帳單出來再回來編輯補上。";
  $("fundEligibleWrap").hidden = expMode !== "personal";
  $("splitWrap").hidden = !$("expSplit").checked;
  const selected = [...document.querySelectorAll("[data-split]")].filter(c => c.checked).map(c => c.dataset.split);
  renderSplitChecks(selected.length ? selected : participants().filter(pp => pp.weight > 0).map(pp => pp.name));
}
document.querySelectorAll("[data-exp-mode]").forEach(b => b.onclick = () => {
  expMode = b.dataset.expMode;
  if (expMode === "card") expMethodVal = "信用卡";
  if (expMode === "cash" && expMethodVal === "信用卡") expMethodVal = "現金";
  syncExpenseForm();
});
["expCurrency", "expSplit"].forEach(id => $(id).addEventListener("change", syncExpenseForm));
["expAmount", "expTwd"].forEach(id => $(id).addEventListener("input", syncExpenseForm));
document.querySelectorAll("[data-split-quick]").forEach(b => b.onclick = () => {
  const k = b.dataset.splitQuick;
  renderSplitChecks(k === "weighted" ? participants().filter(pp => pp.weight > 0).map(pp => pp.name)
    : k === "all" ? participants().map(pp => pp.name) : []);
});
const sourceLabel = e => e.source === "fund" ? "現金公費"
  : e.method === "信用卡" && e.fundEligible ? "信用卡公費"
  : e.fundEligible ? "個人代墊（公費負擔）" : "個人代墊（個人分攤）";
function filteredExpenses() {
  const m = $("fltMethod").value, cat = $("fltCategory").value, src = $("fltSource").value, q = $("fltSearch").value.trim();
  return expenses.map(x => normaliseExpense(x, participants())).filter(e => {
    if (m && e.method !== m) return false;
    if (cat && e.category !== cat) return false;
    if (src === "fund" && e.source !== "fund") return false;
    if (src === "card" && !(e.source === "personal" && e.method === "信用卡" && e.fundEligible)) return false;
    if (src === "advance" && !(e.source === "personal" && !(e.method === "信用卡" && e.fundEligible))) return false;
    if (q && !(e.title + (e.payer || "") + (e.note || "")).includes(q)) return false;
    return true;
  });
}
["fltMethod", "fltCategory", "fltSource", "fltSearch"].forEach(id => $(id).addEventListener("input", renderExpenses));
$("fltClear").onclick = () => { $("fltMethod").value = ""; $("fltCategory").value = ""; $("fltSource").value = ""; $("fltSearch").value = ""; $("fltSearch2").value = ""; renderExpenses(); };
function chipRow(elId, selectId, opts) {
  const el = $(elId); if (!el) return;
  el.innerHTML = opts.map(([v, t]) => `<button type="button" class="fchip ${$(selectId).value === v ? "on" : ""}" data-chip="${selectId}|${v}">${t}</button>`).join("");
  el.querySelectorAll("[data-chip]").forEach(b => b.onclick = () => { const [sid, v] = b.dataset.chip.split("|"); $(sid).value = v; renderExpenses(); });
}
function renderFilterChips() {
  chipRow("fltCatChips", "fltCategory", [["", "全部分類"], ["住宿", "住宿"], ["交通", "交通"], ["公費", "公費類"], ["其他", "其他"]]);
  chipRow("fltSrcChips", "fltSource", [["", "全部來源"], ["fund", "現金公費"], ["card", "信用卡公費"], ["advance", "個人代墊"]]);
  chipRow("fltMethodChips", "fltMethod", [["", "全部方式"], ["現金", "現金"], ["信用卡", "信用卡"], ["轉帳", "轉帳"]]);
}
$("fltSearch2").addEventListener("input", () => { $("fltSearch").value = $("fltSearch2").value; renderExpenses(); });

/* ----- optional receipt photo (compressed data URL stored on the expense doc) ----- */
const RECEIPT_MAX_CHARS = 700 * 1024;
const validReceipt = v => typeof v === "string" && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v);
function renderReceiptPreview() {
  const has = validReceipt(expReceipt);
  $("expReceiptThumb").hidden = !has;
  $("expReceiptRemove").hidden = !has;
  $("expReceiptEmpty").hidden = has;
  $("expReceiptBtn").textContent = has ? "📷 更換照片" : "📷 選擇照片";
  if (has) $("expReceiptImg").src = expReceipt; else $("expReceiptImg").removeAttribute("src");
}
async function compressReceipt(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch {
    bmp = await new Promise((res, rej) => {
      const img = new Image(), url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error("bad image")); };
      img.src = url;
    });
  }
  const ow = bmp.width, oh = bmp.height;
  if (!ow || !oh) throw new Error("bad image");
  let scale = Math.min(1, 1200 / Math.max(ow, oh));
  for (let attempt = 0; attempt < 8; attempt++) {
    const w = Math.max(1, Math.round(ow * scale)), hh = Math.max(1, Math.round(oh * scale));
    const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = hh;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, hh);
    ctx.drawImage(bmp, 0, 0, w, hh);
    let quality = 0.8, url = canvas.toDataURL("image/jpeg", quality);
    while (url.length > RECEIPT_MAX_CHARS && quality > 0.4) {
      quality = Math.round((quality - 0.1) * 10) / 10;
      url = canvas.toDataURL("image/jpeg", quality);
    }
    if (url.length <= RECEIPT_MAX_CHARS) return url;
    scale *= 0.75;
    if (Math.max(ow, oh) * scale < 480) break;
  }
  return null;
}
$("expReceiptBtn").onclick = () => $("expReceiptFile").click();
$("expReceiptFile").addEventListener("change", async ev => {
  const file = ev.target.files?.[0]; ev.target.value = "";
  if (!file) return;
  if (!file.type.startsWith("image/")) { msg($("expMsg"), "請選擇圖片檔（收據照片）。", "error"); return; }
  $("expReceiptBtn").disabled = true; $("expReceiptBtn").textContent = "處理照片中…";
  try {
    const url = await compressReceipt(file);
    if (!url) { msg($("expMsg"), "這張照片壓縮後還是太大，請換一張或先裁切後再上傳。費用仍可不附照片儲存。", "error"); return; }
    expReceipt = url; msg($("expMsg"), "");
  } catch { msg($("expMsg"), "照片讀取失敗，請換一張試試。費用仍可不附照片儲存。", "error"); }
  finally { $("expReceiptBtn").disabled = false; renderReceiptPreview(); }
});
$("expReceiptRemove").onclick = () => { expReceipt = null; renderReceiptPreview(); };
function openReceiptLightbox(src) {
  if (!validReceipt(src)) return;
  $("lightboxImg").src = src;
  $("receiptLightbox").hidden = false; document.body.style.overflow = "hidden";
}
function closeReceiptLightbox() {
  $("receiptLightbox").hidden = true; $("lightboxImg").removeAttribute("src");
  if ($("expenseSheet").hidden) document.body.style.overflow = "";
}
$("expReceiptThumb").onclick = () => openReceiptLightbox(expReceipt);
$("closeLightboxBtn").onclick = closeReceiptLightbox;
$("receiptLightbox").addEventListener("click", e => { if (e.target === $("receiptLightbox")) closeReceiptLightbox(); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("receiptLightbox").hidden) closeReceiptLightbox(); });
function expensePills(e) {
  const pills = [];
  if (e.source === "fund") pills.push('<span class="srcpill green">現金公費</span>');
  else if (e.method === "信用卡" && e.fundEligible)
    pills.push(e.payer ? `<span class="srcpill">信用卡公費・${esc(e.payer)} 刷卡代墊</span>`
                       : '<span class="srcpill red">信用卡公費・待補刷卡人</span>');
  else {
    pills.push(`<span class="srcpill pink">${esc(e.payer || "未填付款人")} 代墊</span>`);
    if (e.fundEligible) pills.push('<span class="srcpill">公費負擔</span>');
  }
  if (e.method === "信用卡" && e.currency !== "TWD" && effectiveAmount(e) === null)
    pills.push('<span class="srcpill red">待補登台幣</span>');
  return pills.join("");
}
function renderExpenses() {
  const list = filteredExpenses();
  renderFilterChips();
  $("expCount").textContent = `共 ${expenses.length} 筆`;
  const pend = pendingCardExpenses(expenses, participants());
  const noCard = expenses.map(x => normaliseExpense(x, participants())).filter(e => e.method === "信用卡" && !e.payer);
  $("expAlerts").innerHTML =
    (isLocked() ? `<div class="alertpink" style="background:var(--mintsoft);color:#3d7a5c">🔒 已正式結算，帳本鎖定中；要改帳請管理員先在結算中心作廢結算。</div>` : "") +
    (pend.length ? `<div class="alertpink">💳 有 ${pend.length} 筆信用卡待補登實際台幣金額，點「編輯」補登。</div>` : "") +
    (noCard.length ? `<div class="alertpink">⚠️ 有 ${noCard.length} 筆信用卡費用還沒選刷卡人，點「編輯」補上。</div>` : "");
  const filtered = list.length !== expenses.length;
  $("fltCount").innerHTML = filtered ? `篩選後 ${list.length} 筆（共 ${expenses.length} 筆） <button class="textbtn" id="fltClear2">清除篩選</button>` : "";
  const fc = $("fltClear2"); if (fc) fc.onclick = () => $("fltClear").click();
  $("expenseList").innerHTML = list.length ? list.map(e => {
    const eff = effectiveAmount(e);
    const amtText = (e.method === "信用卡" && eff && e.currency !== "TWD") ? fmtS("TWD", eff.amount) : fmtS(e.currency, e.amount);
    const catLabel = e.category === "公費" ? "公費類" : e.category;
    const repaid = reimbursedFor(e, reimbursements);
    return `<div class="expcard"><div class="hd"><div><span class="ttl">${esc(e.title)}</span><span class="catpill">${esc(catLabel)}</span></div>
      <div class="amt">${amtText}</div></div>
      <div class="pillrow">${expensePills(e)}</div>
      ${repaid > 0 && eff ? `<div class="greenline">✓ 現金公費已償還 ${fmtS(eff.currency, repaid)}${repaid < eff.amount ? `（還差 ${fmtS(eff.currency, Math.round((eff.amount - repaid) * 100) / 100)}）` : ""}</div>` : ""}
      <div class="det">${esc(dateSlash(e.date))}・${esc(e.method)}・${e.split ? e.splitParticipants.length + " 人分攤" : "不分攤"}${e.note ? "・" + esc(e.note) : ""}
      ${e.method === "信用卡" && eff && e.currency !== "TWD" ? `<br>原幣 ${fmtS(e.currency, e.amount)} 僅供參考，實際扣款 ${fmtS("TWD", eff.amount)}${e.amount ? `（匯率約 ${(eff.amount / e.amount).toFixed(4)}）` : ""}，只以台幣結算` : ""}</div>
      ${validReceipt(e.receipt) ? `<div class="receiptrow" style="margin-top:10px"><button type="button" class="receiptthumb cardthumb" data-receipt-exp="${e.id}" aria-label="看收據照片"><img src="${e.receipt}" alt="收據照片" loading="lazy"></button><span class="receiptempty">收據照片（點圖看大圖）</span></div>` : ""}
      ${canEdit(e) && !isLocked() ? `<div class="dashdiv"></div><div class="textbtns"><button class="textbtn" data-edit-exp="${e.id}">✎ 編輯</button><button class="textbtn" data-del-exp="${e.id}">🗑 刪除</button></div>` : ""}
      </div>`;
  }).join("") : "<p class='muted'>沒有符合的費用。</p>";
  document.querySelectorAll("[data-edit-exp]").forEach(b => b.onclick = () => openExpenseSheet(b.dataset.editExp));
  document.querySelectorAll("[data-receipt-exp]").forEach(b => b.onclick = () =>
    openReceiptLightbox(expenses.find(x => x.id === b.dataset.receiptExp)?.receipt));
  document.querySelectorAll("[data-del-exp]").forEach(b => b.onclick = async () => {
    const bound = reimbursements.filter(r => r.expenseId === b.dataset.delExp);
    if (!confirm(bound.length ? `確定刪除這筆費用？連同 ${bound.length} 筆償還紀錄也會一起刪除。` : "確定刪除這筆費用？")) return;
    try { for (const r of bound) await deleteDoc(subDoc("reimbursements", r.id));
      await deleteDoc(subDoc("expenses", b.dataset.delExp)); await reloadLedger(); }
    catch (e) { msg($("expMsg"), friendly(e), "error"); }
  });
}
function openExpenseSheet(editId = null) {
  if (isLocked()) return;
  editingExpenseId = editId;
  msg($("expMsg"), "");
  if (editId) {
    const raw = expenses.find(x => x.id === editId); if (!raw) return;
    const e = normaliseExpense(raw, participants());
    expMode = e.source === "fund" ? "cash"
      : e.method === "信用卡" && e.fundEligible ? "card" : "personal";
    expMethodVal = e.method;
    $("expenseFormTitle").textContent = "編輯費用";
    $("addExpenseBtn").textContent = "儲存修改";
    $("expDate").value = e.date; $("expCategory").value = ["公費", "住宿", "交通", "其他"].includes(e.category) ? e.category : "其他";
    $("expTitle").value = e.title; $("expAmount").value = e.amount; $("expCurrency").value = e.currency;
    if (e.payer) $("expPayer").value = e.payer;
    $("expTwd").value = e.twdAmount ?? ""; $("expSplit").checked = !!e.split;
    $("expFundEligible").checked = !!e.fundEligible;
    $("expNote").value = e.note || "";
    expReceipt = validReceipt(raw.receipt) ? raw.receipt : null;
    renderSplitChecks(e.splitParticipants);
  } else {
    expMode = "cash"; expMethodVal = "現金";
    $("expenseFormTitle").textContent = "記一筆費用";
    $("addExpenseBtn").textContent = "記下來";
    $("expDate").value = today(); $("expCategory").value = "公費";
    $("expTitle").value = ""; $("expAmount").value = ""; $("expCurrency").value = primaryCurrency();
    if (currentTrip.custodian) $("expPayer").value = currentTrip.custodian;
    $("expTwd").value = ""; $("expSplit").checked = true;
    $("expFundEligible").checked = true; $("expNote").value = ""; expReceipt = null;
    renderSplitChecks(participants().filter(pp => pp.weight > 0).map(pp => pp.name));
  }
  syncExpenseForm(); renderReceiptPreview();
  $("expenseSheet").hidden = false; document.body.style.overflow = "hidden";
}
function closeExpenseSheet() { $("expenseSheet").hidden = true; document.body.style.overflow = ""; editingExpenseId = null; }
$("closeExpenseBtn").onclick = closeExpenseSheet;
$("expenseSheet").addEventListener("click", e => { if (e.target === $("expenseSheet")) closeExpenseSheet(); });
$("addExpenseBtn").onclick = async () => {
  if (!currentTrip || isLocked()) return;
  const amount = Number($("expAmount").value);
  if (!$("expTitle").value.trim() || !(amount > 0)) { msg($("expMsg"), "請填名稱與正確金額。", "error"); return; }
  const splitParticipants = [...document.querySelectorAll("[data-split]")].filter(c => c.checked).map(c => c.dataset.split);
  if ($("expSplit").checked && !splitParticipants.length) { msg($("expMsg"), "請至少勾一位分攤的人。", "error"); return; }
  const method = expMode === "card" ? "信用卡" : expMethodVal;
  const fundEligible = expMode === "card" ? true : expMode === "personal" ? $("expFundEligible").checked : false;
  const data = {
    date: $("expDate").value || today(), category: $("expCategory").value, title: $("expTitle").value.trim(),
    amount, currency: $("expCurrency").value,
    source: expMode === "cash" ? "fund" : "personal",
    fundEligible, fundBorne: fundEligible,
    method,
    payer: expMode === "cash" ? null : $("expPayer").value,
    cardholder: method === "信用卡" && expMode !== "cash" ? $("expPayer").value : null,
    twdAmount: method === "信用卡" && $("expCurrency").value !== "TWD" && $("expTwd").value ? Number($("expTwd").value) : null,
    reimbursed: editingExpenseId ? !!(expenses.find(x => x.id === editingExpenseId)?.reimbursed)
      && !reimbursements.some(r => r.expenseId === editingExpenseId) : false,
    split: $("expSplit").checked, splitParticipants,
    splitWeights: Object.fromEntries(splitParticipants.map(n => { const pp = participants().find(x => x.name === n); return [n, Number(pp?.weight) > 0 ? Number(pp.weight) : 1]; })),
    note: $("expNote").value.trim(),
    receipt: validReceipt(expReceipt) ? expReceipt : null,
  };
  try {
    if (editingExpenseId) await updateDoc(subDoc("expenses", editingExpenseId), data);
    else await addDoc(sub("expenses"), { ...data, createdByEmail: myEmail(), createdAt: serverTimestamp() });
    const wasEdit = !!editingExpenseId;
    closeExpenseSheet(); await reloadLedger();
    $("expAlerts").insertAdjacentHTML("afterbegin",
      `<div class="alertpink" style="background:var(--mintsoft);color:#3d7a5c">${wasEdit ? "已儲存修改。" : "已記下來。"}</div>`);
  } catch (e) { msg($("expMsg"), friendly(e), "error"); }
};

/* ---------- settlement ---------- */
const KIND_LABEL = { reimburse: "現金公費償還代墊", refund: "現金公費退款", topup: "補繳現金公費", personal: "分攤補付", manual: "手動新增" };
function clearingSourceText(c, pool) {
  const p = pool?.people?.[c.from === "公費" ? c.to : c.from];
  if (c.kind === "reimburse") return `現金公費先付：優先償還 ${c.to} 先墊的錢，金額 ${fmtS(c.currency, c.amount)}。`;
  if (c.kind === "refund" && p) return `現金公費先付：代墊償還後退還剩餘公費。已繳 ${fmtS(c.currency, p.contributed)}，應退 ${fmtS(c.currency, c.amount)}。`;
  if (c.kind === "topup" && p) return `補繳現金公費：${c.from} 應分攤大於已繳與代墊，還差 ${fmtS(c.currency, c.amount)}，補進公費後再償還／退還其他人。`;
  if (c.kind === "manual") return c.sourceText || "手動新增的清帳紀錄。";
  return `分攤補付：個人之間分攤結清，${c.from} 應付 ${c.to} ${fmtS(c.currency, c.amount)}。`;
}
function combinedPerson(name, pool, nonFund) {
  const p = pool.people[name] || { contributed: 0, advancePaid: 0, cardPaid: 0, reimbursed: 0, owed: 0, owedFundCash: 0, owedAdvance: 0, owedCard: 0, owedByCategory: {}, net: 0 };
  const nf = nonFund.detail[name] || { paid: 0, owed: 0, owedByCategory: {} };
  const cats = { ...p.owedByCategory };
  for (const [k, v] of Object.entries(nf.owedByCategory)) cats[k] = Math.round(((cats[k] || 0) + v) * 100) / 100;
  return {
    contributed: p.contributed,
    advanceGross: Math.round((p.advancePaid + p.cardPaid + nf.paid) * 100) / 100,
    advanceCash: p.advancePaid, cardPaid: p.cardPaid, personalPaid: nf.paid,
    reimbursed: p.reimbursed,
    owed: Math.round((p.owed + nf.owed) * 100) / 100,
    owedFundCash: p.owedFundCash, owedAdvance: p.owedAdvance, owedCard: p.owedCard, owedPersonal: nf.owed,
    owedByCategory: cats,
    net: Math.round((p.net + (nonFund.net[name] || 0)) * 100) / 100,
  };
}
function personCard(name, idx, pool, nonFund, cur) {
  const p = combinedPerson(name, pool, nonFund);
  const verdict = p.net > 0 ? `<span class="pill g">應收 ${fmtS(cur, p.net)}</span>`
    : p.net < 0 ? `<span class="pill p">應付 ${fmtS(cur, -p.net)}</span>`
    : `<span class="pill" style="background:var(--woodsoft);color:#7d5f38">已平衡</span>`;
  const cats = Object.entries(p.owedByCategory).map(([k, v]) => `${k === "公費" ? "公費類" : k} ${fmtS(cur, v)}`).join("、") || "無";
  const formula = `已繳公費 ${fmtS(cur, p.contributed)} ＋ 代墊 ${fmtS(cur, p.advanceGross)}${p.reimbursed > 0 ? ` − 已償還 ${fmtS(cur, p.reimbursed)}` : ""} − 應負擔 ${fmtS(cur, p.owed)} = ${p.net > 0 ? "應收" : p.net < 0 ? "應付" : "已平衡"} ${fmtS(cur, Math.abs(p.net))}`;
  return `<div class="personcard"><div class="hd">
      <span class="avatar av${idx % 5}">${esc([...name][0] || "?")}</span>
      <span class="nm">${esc(name)}</span>${verdict}</div>
    <div class="formula">${formula}</div>
    <details><summary>看計算明細 ▾</summary><div class="detailbox">
      已繳現金公費 ${fmtS(cur, p.contributed)}<br>
      代墊：現金代墊 ${fmtS(cur, p.advanceCash)}、信用卡公費 ${fmtS(cur, p.cardPaid)}、個人分攤代墊 ${fmtS(cur, p.personalPaid)}${p.reimbursed > 0 ? `<br>現金公費已償還 ${fmtS(cur, p.reimbursed)}，不重複計算` : ""}<br>
      應負擔：現金公費支出 ${fmtS(cur, p.owedFundCash)}、公費負擔代墊 ${fmtS(cur, p.owedAdvance)}、信用卡公費 ${fmtS(cur, p.owedCard)}、個人分攤 ${fmtS(cur, p.owedPersonal)}<br>
      依分類小計：${esc(cats)}
    </div></details></div>`;
}
function suggestedRows(clearings, pool) {
  const order = { reimburse: 0, refund: 1, personal: 2, topup: 3, manual: 4 };
  return [...clearings].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9)).map(c =>
    `<div class="sugrow"><span><b>${esc(c.from)}</b> → <b>${esc(c.to)}</b></span>
      <span class="amt">${fmtS(c.currency, c.amount)}</span>
      <span class="lab">${esc(KIND_LABEL[c.kind] || c.kind)}</span>
      <details style="width:100%"><summary>這筆怎麼來的？</summary><div class="formula">${esc(clearingSourceText(c, pool))}</div></details>
    </div>`).join("");
}
function renderSettlement() {
  const curs = walletCurrencies();
  if (!settleCurrency || !curs.includes(settleCurrency)) settleCurrency = curs[0];
  const cur = settleCurrency;
  const pool = computeCurrencyPool(cur, participants(), contributions, expenses, reimbursements);
  const nonFund = computeNonFund(cur, participants(), expenses);
  const pending = pendingCardExpenses(expenses, participants());
  const valid = validSettlement();
  const invalid = settlements.filter(s => s !== valid);
  const previewClearings = [...pool.clearings, ...nonFund.clearings];
  const validClearings = valid ? clearings.filter(c => c.settlementId === valid.id) : [];
  const priority = Math.min(Math.max(pool.fundBalance, 0), pool.unreimbursed);
  const finalRefund = Math.round((pool.fundBalance - priority) * 100) / 100;
  const priorityLabel = pool.unreimbursed > priority
    ? `優先以現金公費償還代墊（未償還共 ${fmtS(cur, pool.unreimbursed)}，現金公費不足）`
    : "優先以現金公費償還代墊";

  $("settlement").innerHTML = `
    ${pending.length ? `<div class="notice error">💳 有 ${pending.length} 筆信用卡還沒補登實際台幣金額（${pending.map(e => esc(e.title)).join("、")}），先不進結算，補登後再結算才準。</div>` : ""}
    ${valid ? `<div class="notice ok">🔒 已正式結算（${esc(valid.createdAt?.toDate ? valid.createdAt.toDate().toLocaleString("zh-TW") : "")}），帳本鎖定中。到「清帳紀錄」登記付款與確認收款。
      ${isAdmin() ? `<p><button class="btn secondary small" id="voidSettleBtn">作廢這次結算（解鎖修改帳目）</button></p>` : ""}</div>`
    : settlements.length ? `<div class="alertpink"><div class="hd">資料已變更，舊結算已失效，請重新結算</div>
      結算之後帳目又有異動，舊清帳清單已移到「清帳紀錄」歷史區、不能再登記付款。下方是依最新帳目即時算出的結果。
      ${isAdmin() ? `<p><button class="greenpill" id="reSettleBtn">▦ 重新結算</button></p>` : ""}</div>` : ""}
    <div class="curtabs">${curs.map(c => `<button class="fchip ${c === cur ? "on" : ""}" data-settle-cur="${c}">${c} 結算</button>`).join("")}</div>
    <div class="settlecard"><h4>${cur} 結算</h4>
      <div class="wrow"><span>已收現金公費</span><span>${fmtS(cur, pool.contribTotal)}</span></div>
      <div class="wrow"><span>現金／轉帳公費支出</span><span>−${fmtS(cur, pool.fundCashSpend)}</span></div>
      <div class="wrow"><span>現金公費已償還代墊</span><span>−${fmtS(cur, pool.reimbursedTotal)}</span></div>
      <div class="wrow total"><span>現金公費餘額</span><span>${fmtS(cur, pool.fundBalance)}</span></div>
      ${pool.cardTotal > 0 ? `<div class="wrow"><span>信用卡公費（刷卡人代墊，不扣現金）</span><span>${fmtS(cur, pool.cardTotal)}</span></div>` : ""}
      <div class="wrow"><span>${priorityLabel}</span><span>−${fmtS(cur, priority)}</span></div>
      <div class="wrow total"><span>${finalRefund >= 0 ? "最後可退現金公費" : "現金公費不足，需補繳"}</span><span>${fmtS(cur, Math.abs(finalRefund))}</span></div>
      ${participants().map((pp, i) => (pp.weight > 0 || combinedPerson(pp.name, pool, nonFund).net !== 0)
        ? personCard(pp.name, i, pool, nonFund, cur) : "").join("")}
      <h4 style="margin:20px 0 4px">建議付款方式</h4>
      <p class="muted" style="margin:0 0 8px">現金公費先付（償還代墊、退還剩餘），個人分攤由應付的人直接補付給代墊的人；現金公費不夠時，應付的人先補繳進公費。</p>
      ${previewClearings.length ? suggestedRows(previewClearings, pool)
        : "<p class='muted'>目前沒有需要付款的款項（先登記公費繳款與費用）。</p>"}
    </div>
    ${valid ? `<p class="muted">正式結算的清帳紀錄在「清帳紀錄」分頁，共 ${validClearings.length} 筆。</p><p><button class="btn small" data-jump="clearings">🧾 去清帳紀錄</button></p>` : ""}
    ${!valid && isAdmin() ? `<p><button class="greenpill" id="formalSettleBtn" style="width:100%;padding:14px 20px">⚖️ 正式結算（鎖定帳本）</button></p>
      <div class="formula">正式結算後帳本鎖定，產生清帳紀錄供登記付款／確認收款；之後若作廢結算再改帳，舊清單會失效。</div>` : ""}
    ${!valid && !isAdmin() ? `<div class="formula">正式結算由管理員執行。</div>` : ""}
    ${invalid.length ? `<h4>歷史結算（已失效）</h4>` + invalid.map(s => `<div class="expense muted">${esc(s.createdAt?.toDate ? s.createdAt.toDate().toLocaleString("zh-TW") : "舊結算")}｜${s.status === "invalid" ? "管理員作廢" : "資料已變更，自動失效"}｜清帳紀錄 ${clearings.filter(c => c.settlementId === s.id).length} 筆（不可登記付款）</div>`).join("") : ""}
  `;
  document.querySelectorAll("[data-settle-cur]").forEach(b => b.onclick = () => { settleCurrency = b.dataset.settleCur; renderSettlement(); });
  document.querySelectorAll("#settlement [data-jump]").forEach(b => b.onclick = () => showTab(b.dataset.jump));
  const fs = $("formalSettleBtn"); if (fs) fs.onclick = formalSettle;
  const rs = $("reSettleBtn"); if (rs) rs.onclick = formalSettle;
  const vs = $("voidSettleBtn"); if (vs) vs.onclick = async () => {
    if (!confirm("作廢這次結算？帳本會解鎖可修改，舊清帳清單失效、不能再登記付款。")) return;
    try { await updateDoc(subDoc("settlements", valid.id), { status: "invalid" }); await reloadLedger(); }
    catch (e) { msg($("settleMsg"), friendly(e), "error"); }
  };
}
function clearingRow(c, active) {
  const status = c.confirmedAt ? '<span class="tag">已結清 ✓</span>' : c.paidAt ? '<span class="tag info">已登記付款，待確認收到</span>' : '<span class="tag warn">待付款</span>';
  return `<div class="expcard"><div class="hd"><div><span class="ttl">${esc(c.from)} → ${esc(c.to)}</span></div><div class="amt">${fmtS(c.currency, c.amount)}</div></div>
    <div class="pillrow"><span class="srcpill">${esc(KIND_LABEL[c.kind] || "清帳")}</span>${status}</div>
    <details><summary>這筆怎麼來的？</summary><div class="formula">${esc(c.sourceText || "")}</div></details>
    ${active && !c.paidAt ? `<p><button class="softbtn" data-pay="${c.id}">登記已付款</button></p>` : ""}
    ${active && c.paidAt && !c.confirmedAt ? `<p><button class="greenpill" data-confirm-pay="${c.id}">確認收款</button> <button class="softbtn" data-undo-pay="${c.id}">退回</button></p>` : ""}
    ${c.confirmedAt ? `<div class="greenline">✓ 已結清</div>` : ""}
  </div>`;
}
async function updateClearing(id, data) {
  const valid = validSettlement();
  const rec = clearings.find(c => c.id === id);
  if (!valid || !rec || rec.settlementId !== valid.id) { msg($("settleMsg"), "這筆是已失效的歷史清帳紀錄，不能登記付款。", "error"); return; }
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
      const pool = computeCurrencyPool(cur, participants(), contributions, expenses, reimbursements);
      const nonFund = computeNonFund(cur, participants(), expenses);
      snapshot[cur] = { fundBalance: pool.fundBalance, contribTotal: pool.contribTotal, fundCashSpend: pool.fundCashSpend, reimbursedTotal: pool.reimbursedTotal, cardTotal: pool.cardTotal, unreimbursed: pool.unreimbursed };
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

$("bigAddBtn").onclick = () => openExpenseSheet();
$("csvExpensesBtn").onclick = () => exportCsv("expenses");
$("csvContribBtn").onclick = () => exportCsv("contrib");
$("csvSettleBtn").onclick = () => exportCsv("settle");


/* ---------- manual clearing ---------- */
$("manualClearBtn").onclick = () => {
  const valid = validSettlement();
  if (!valid) { msg($("clearingMsg"), "尚未正式結算，先到結算中心正式結算後才能手動新增清帳。", "error"); return; }
  $("mcAmount").value = ""; $("mcNote").value = ""; $("mcCurrency").value = primaryCurrency();
  msg($("mcMsg"), "");
  $("manualClearSheet").hidden = false; document.body.style.overflow = "hidden";
};
$("closeManualClearBtn").onclick = () => closeSheet("manualClearSheet");
$("saveManualClearBtn").onclick = async () => {
  const valid = validSettlement(); if (!valid) return;
  const amount = Number($("mcAmount").value);
  if (!(amount > 0)) { msg($("mcMsg"), "請填正確金額。", "error"); return; }
  if ($("mcFrom").value === $("mcTo").value) { msg($("mcMsg"), "付款人與收款人不能是同一人。", "error"); return; }
  try {
    await addDoc(sub("clearings"), {
      settlementId: valid.id, from: $("mcFrom").value, to: $("mcTo").value,
      amount, currency: $("mcCurrency").value, kind: "manual",
      sourceText: $("mcNote").value.trim() || "手動新增的清帳紀錄。",
      paidAt: null, confirmedAt: null, createdByEmail: myEmail(), createdAt: serverTimestamp(),
    });
    closeSheet("manualClearSheet"); await reloadLedger();
  } catch (e) { msg($("mcMsg"), friendly(e), "error"); }
};

/* ---------- seed + auth ---------- */
$("seedBtn").onclick = async () => {
  const user = auth.currentUser; if (!user) return;
  const email = (user.email || "").toLowerCase();
  try {
    await setDoc(doc(db, "trips", "japan-2027"), {
      name: "日本北陸・東京", startDate: "2027-01-31", endDate: "2027-02-07", custodian: "花", fundCurrency: "JPY",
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

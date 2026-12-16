import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { getFirestore, collection, query, where, getDocs, addDoc, doc, setDoc, updateDoc, serverTimestamp, orderBy } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const $ = id => document.getElementById(id);
let currentTrip = null;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function msg(el, text, cls="notice"){ el.innerHTML = text ? `<div class="notice ${cls}">${esc(text)}</div>` : ""; }
function friendly(e){
  const c = e?.code || "";
  if(c.includes("unauthorized-domain")) return "本站網域尚未加入 Firebase 授權網域，請管理員依 SETUP.md 設定後再試。";
  if(c.includes("operation-not-allowed")) return "此登入方式尚未在 Firebase 啟用，請管理員啟用 Google 或 Email/密碼登入。";
  if(c.includes("permission-denied")) return "沒有權限讀寫帳本：請確認 Firestore 安全規則已貼上，且你的 email 已加入該旅程 participantEmails。";
  if(c.includes("invalid-credential")||c.includes("wrong-password")||c.includes("user-not-found")) return "Email 或密碼不正確；第一次使用請先按「註冊」。";
  return "發生錯誤：" + (e?.message || e);
}
$("googleBtn").onclick = async () => { try{ await signInWithPopup(auth, new GoogleAuthProvider()); }catch(e){ msg($("authMsg"), friendly(e), "error"); } };
$("emailLoginBtn").onclick = async () => { try{ await signInWithEmailAndPassword(auth, $("email").value.trim(), $("password").value); }catch(e){ msg($("authMsg"), friendly(e), "error"); } };
$("emailRegisterBtn").onclick = async () => { try{ await createUserWithEmailAndPassword(auth, $("email").value.trim(), $("password").value); }catch(e){ msg($("authMsg"), friendly(e), "error"); } };
$("logoutBtn").onclick = () => signOut(auth);

async function loadTrips(user){
  const email = (user.email || "").toLowerCase();
  $("trips").innerHTML = "<p class='muted'>讀取中…</p>";
  try{
    const snaps = new Map();
    for(const field of ["participantEmails","adminEmails"]){
      const snap = await getDocs(query(collection(db,"trips"), where(field,"array-contains",email)));
      snap.forEach(d => snaps.set(d.id,{id:d.id,...d.data()}));
    }
    const trips=[...snaps.values()];
    $("seedBox").hidden = trips.length>0;
    if(!trips.length){ $("trips").innerHTML="<p class='muted'>目前沒有你參加的旅程帳本。若你是管理員，可用下方按鈕建立日本帳本；若你是旅伴，請管理員把你的登入 email 加入該旅程。</p>"; return; }
    $("trips").innerHTML = trips.map(t=>`<div class="expense"><h3>${esc(t.name)}</h3><p class="muted">${esc(t.startDate||"")} – ${esc(t.endDate||"")}｜公費保管人：${esc(t.custodian||"")}</p><button class="btn" data-trip="${esc(t.id)}">開啟帳本</button></div>`).join("");
    document.querySelectorAll("[data-trip]").forEach(b=>b.onclick=()=>openTrip(trips.find(t=>t.id===b.dataset.trip)));
  }catch(e){ $("trips").innerHTML=""; msg($("tripMsg"), friendly(e), "error"); }
}
async function openTrip(trip){
  currentTrip=trip; $("expenseCard").hidden=false;
  $("expenseTitle").textContent = trip.name + "｜費用";
  const names=(trip.participants||[]).map(p=>`${p.name}${p.weight===0?"（不分攤）":""}`).join("、");
  $("participants").textContent = "參與者：" + names + "｜公費保管人：" + (trip.custodian||"");
  $("expDate").value = trip.startDate || "";
  renderAdminEmails();
  await loadExpenses();
  $("expenseCard").scrollIntoView({behavior:"smooth"});
}
function isAdmin(){
  const email=(auth.currentUser?.email||"").toLowerCase();
  return !!currentTrip && (currentTrip.adminEmails||[]).map(e=>String(e).toLowerCase()).includes(email);
}
function renderAdminEmails(){
  const box=$("adminBox"); if(!box) return;
  box.hidden=!isAdmin(); if(box.hidden) return;
  const admins=(currentTrip.adminEmails||[]).map(e=>String(e).toLowerCase());
  const emails=(currentTrip.participantEmails||[]).map(e=>String(e).toLowerCase());
  $("emailList").innerHTML = emails.length ? emails.map(e=>`<div class="email-row"><span class="em">${esc(e)}</span>${admins.includes(e)?'<span class="tag">管理員</span>':`<button class="btn secondary small" data-remove-email="${esc(e)}">移除</button>`}</div>`).join("") : "<p class='muted'>目前還沒有旅伴 email。</p>";
  document.querySelectorAll("[data-remove-email]").forEach(b=>b.onclick=()=>removeEmail(b.dataset.removeEmail));
}
async function saveEmails(emails, okText){
  try{
    await updateDoc(doc(db,"trips",currentTrip.id),{participantEmails:emails});
    currentTrip.participantEmails=emails; renderAdminEmails(); msg($("emailMsg"),okText,"ok");
  }catch(e){ msg($("emailMsg"),friendly(e),"error"); }
}
async function removeEmail(email){
  if(!isAdmin()) return;
  if(!confirm("確定要移除 " + email + " 嗎？移除後他登入就看不到這趟帳本。")) return;
  await saveEmails((currentTrip.participantEmails||[]).map(e=>String(e).toLowerCase()).filter(e=>e!==email), "已移除 " + email + "。");
}
$("addEmailBtn").onclick = async () => {
  if(!isAdmin()) return;
  const email=$("newEmail").value.trim().toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){ msg($("emailMsg"),"email 格式看起來不對，請再檢查一次。","error"); return; }
  const emails=(currentTrip.participantEmails||[]).map(e=>String(e).toLowerCase());
  if(emails.includes(email)){ msg($("emailMsg"),"這個 email 已經在名單裡了。","error"); return; }
  $("addEmailBtn").disabled=true;
  await saveEmails([...emails,email], "已加入 " + email + "，他用這個 email 登入就看得到這趟帳本。");
  $("addEmailBtn").disabled=false; $("newEmail").value="";
};
async function loadExpenses(){
  if(!currentTrip) return;
  try{
    const snap = await getDocs(query(collection(db,"trips",currentTrip.id,"expenses"), orderBy("date","asc")));
    if(snap.empty){ $("expenseList").innerHTML="<p class='muted'>尚無費用紀錄。</p>"; return; }
    $("expenseList").innerHTML=[...snap.docs].map(d=>{const x=d.data();return `<div class="expense"><span class="amount">${esc(x.currency)} ${Number(x.amount||0).toLocaleString()}</span>　<b>${esc(x.title)}</b><br><span class="muted">${esc(x.date)}｜${esc(x.category)}｜付款人 ${esc(x.payer)}｜${esc(x.method)}${x.note?"｜"+esc(x.note):""}</span></div>`}).join("");
  }catch(e){ msg($("expMsg"), friendly(e), "error"); }
}
$("addExpenseBtn").onclick = async () => {
  if(!currentTrip || !auth.currentUser) return;
  const amount=Number($("expAmount").value);
  if(!$("expTitle").value.trim() || !(amount>0)){ msg($("expMsg"),"請填項目與正確金額。","error"); return; }
  try{
    await addDoc(collection(db,"trips",currentTrip.id,"expenses"),{
      date:$("expDate").value, category:$("expCategory").value, title:$("expTitle").value.trim(),
      amount, currency:$("expCurrency").value, payer:$("expPayer").value.trim(), method:$("expMethod").value,
      note:$("expNote").value.trim(), createdByEmail:(auth.currentUser.email||"").toLowerCase(), createdAt:serverTimestamp()
    });
    msg($("expMsg"),"已新增。","ok"); $("expTitle").value=""; $("expAmount").value=""; $("expNote").value="";
    await loadExpenses();
  }catch(e){ msg($("expMsg"), friendly(e), "error"); }
};
$("seedBtn").onclick = async () => {
  const user=auth.currentUser; if(!user) return;
  const email=(user.email||"").toLowerCase();
  try{
    await setDoc(doc(db,"trips","japan-2027"),{
      name:"日本北陸・東京", startDate:"2027-01-31", endDate:"2027-02-07", custodian:"花",
      adminEmails:[email], participantEmails:[email],
      participants:[{name:"瑤",weight:1},{name:"花",weight:1},{name:"Patten",weight:1},{name:"大姨",weight:1},{name:"小姨",weight:1},{name:"媽",weight:1},{name:"翰",weight:1},{name:"Maggie",weight:1},{name:"肉",weight:0}],
      createdAt:serverTimestamp()
    },{merge:true});
    msg($("tripMsg"),"日本帳本已建立。開啟帳本後，就能在頁面上加入旅伴 email。","ok");
    await loadTrips(user);
  }catch(e){ msg($("tripMsg"), friendly(e), "error"); }
};
onAuthStateChanged(auth, user=>{
  $("loginCard").hidden=!!user; $("appCard").hidden=!user; if(!user) $("expenseCard").hidden=true;
  if(user){ $("who").textContent="已登入：" + (user.email||""); loadTrips(user); }
});

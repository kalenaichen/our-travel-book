# Our Travel Book 正式版設定說明

公開行程頁不用登入；記帳頁使用 Firebase Authentication + Firestore，
每趟旅程只開放給該趟 `participantEmails` / `adminEmails` 內的登入 email。

## Firebase 主控台設定（一次性）

專案：`our-travel-book1`（2026-12-16 已完成：規則發布、Google + Email/密碼啟用、
授權網域 `kalenaichen.github.io`、日本帳本建立）。

⚠️ **2026-12-16 公費錢包／結算上線後，規則需要再發布一次**：
`firestore.rules` 已改為通用子集合規則（涵蓋 expenses / contributions /
settlements / clearings）。請到 Firebase 主控台 → Firestore Database →「規則」→
把 repo 最新 `firestore.rules` 整段貼上取代 → 發布。在重新發布前，費用帳本可正常
使用，但公費錢包與結算會顯示讀不到（頁面上有提示）。

## 帳本功能

- **公費錢包**：登記／編輯／刪除公費繳款（繳款人、金額、幣別、日期、現金/轉帳、備註）；
  現金公費餘額 = 已收 − 現金公費支出 − 已償還代墊，公式直接顯示；透支或低於
  安全水位（管理員可設定）時給補繳建議（JPY 進位 ¥1,000、TWD 進位 NT$100），
  可一鍵登記勾選的補收（金額可改、可取消勾選），也可逐人登記。
- **信用卡公費**：刷卡不扣現金公費；記錄刷卡人，外幣刷卡等帳單出來補登實際
  台幣金額後以 TWD 結算，未補登標「待補登」且不進正式結算，不會重複計算。
- **費用帳本**：類別（住宿/交通/公費/其他）、來源（公費支出／個人代墊（公費負擔）／
  個人支出分攤）、付款方式（現金/信用卡/轉帳）、付款人/刷卡人、是否分攤與分攤名單
  （權重，肉為 0 不分攤）；可依方式/類別/來源/搜尋篩選；建立者或管理員可編輯刪除。
  舊版費用（現金公費/個人代墊等舊欄位）自動相容。
- **結算中心**：各幣別分頁（JPY/TWD…獨立結算）；每人卡片顯示應收/應付與簡短公式，
  「看計算明細」摺疊顯示來源與類別小計；結算順序為公費先償還個人代墊、再退還
  剩餘公費，公費不足時應付者先補繳；非公費個人分攤另外人對人結清。
  管理員按「正式結算」後帳本鎖定並產生清除紀錄（每筆有「這筆怎麼來的？」），
  可登記已付款、確認收到；管理員可作廢結算解鎖，作廢或資料變更後舊清單失效、
  移入歷史、不能再登記付款。

## 資料模型

- `trips/{tripId}`：`name, startDate, endDate, custodian, adminEmails[], participantEmails[], participants[{name, weight}], fundSafety{currency: amount}`
- `trips/{tripId}/expenses/{id}`：`date, category, title, amount, currency, source(fund/personal), fundBorne, method（現金/信用卡/轉帳）, payer, cardholder, twdAmount, reimbursed, split, splitParticipants[], note, createdByEmail, createdAt`
- `trips/{tripId}/contributions/{id}`：`payer, amount, currency, date, method（現金/轉帳）, note, createdByEmail, createdAt`
- `trips/{tripId}/settlements/{id}`：`status(valid/invalid), fingerprint, snapshot, createdByEmail, createdAt`
- `trips/{tripId}/clearings/{id}`：`settlementId, from, to, amount, currency, kind(reimburse/refund/topup/personal), sourceText, paidAt, confirmedAt, createdByEmail, createdAt`
- 權限：該旅程參與者可讀與新增（以自己身分）；建立者或管理員可改/刪紀錄；
  清除紀錄任何參與者可登記付款/確認收款；只有管理員能改旅程設定與參與者名單。

## 安全提醒

- `assets/firebase-config.js` 內的 Firebase 網頁設定本來就是公開的，不是密碼；
  真正的保護來自 Firestore 安全規則與 Authentication。
- GitHub 權杖、Firebase 管理金鑰、任何密碼都不要寫進 repo 或貼在聊天裡。
- 公開行程頁已移除費用分攤段落，並檢查過沒有 email、電話、訂房/訂位編號。

# Our Travel Book 正式版 v1 設定說明

公開行程頁不用登入；記帳頁使用 Firebase Authentication + Firestore，
每趟旅程只開放給該趟 `participantEmails` / `adminEmails` 內的登入 email。

## 還需要在 Firebase 主控台完成的設定（一次性）

專案：`our-travel-book1`

1. **貼上 Firestore 安全規則（最重要）**
   Firebase 主控台 → Firestore Database → 「規則」分頁 →
   把本 repo 的 `firestore.rules` 內容整段貼上取代 → 發布。
   在貼上之前，正式模式預設拒絕所有讀寫，記帳頁會顯示沒有權限。

2. **確認登入方式**
   Authentication → 登入方式：確認 **Google 已啟用**；
   建議同時啟用 **電子郵件/密碼**，沒有 Google 帳號的旅伴也能註冊登入。

3. **加入授權網域（Google 登入必要）**
   Authentication → 設定 → 授權網域 → 新增網域：`kalenaichen.github.io`
   （若之後換自訂網域，再把新網域也加進來。）

## 第一次建立帳本

1. 管理員（小姐姐）打開網站的「旅伴記帳」，用 Google 或 Email 登入。
2. 按「建立日本北陸・東京帳本」，系統建立 `trips/japan-2027`，
   參與者為瑤、花、Patten、大姨、小姨、媽、翰、Maggie（分攤權重 1）與肉（權重 0），
   公費保管人為花。
3. 到 Firestore → `trips` → `japan-2027`，把每位旅伴**登入用的 email（小寫）**
   加入 `participantEmails` 陣列。加入後，該旅伴登入只會看到這趟旅程；
   沒參加的旅程不會出現，也讀不到資料（安全規則在伺服器端把關）。

## 資料模型

- `trips/{tripId}`：`name, startDate, endDate, custodian, adminEmails[], participantEmails[], participants[{name, weight}]`
- `trips/{tripId}/expenses/{expenseId}`：`date, category, title, amount, currency, payer, method, note, createdByEmail, createdAt`
- 權限：參與者可讀帳本、新增費用、改/刪自己建立的費用；管理員可改旅程設定與所有費用。

## 安全提醒

- `assets/firebase-config.js` 內的 Firebase 網頁設定本來就是公開的，不是密碼；
  真正的保護來自 Firestore 安全規則與 Authentication。
- GitHub 權杖、Firebase 管理金鑰、任何密碼都不要寫進 repo 或貼在聊天裡。
- 公開行程頁已移除費用分攤段落，並檢查過沒有 email、電話、訂房/訂位編號。

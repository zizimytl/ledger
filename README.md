# ledger｜個人記帳本

一個自己用的記帳系統：每天依類別記支出，自動算當日總結、單項總結、三餐合計、當月總結，另有年度總覽、固定支出、信用卡回饋、信用貸款。手機和電腦共用同一份資料。

- 網站：<https://zizimytl.github.io/ledger/>
- 這個 repo 是公開的，**裡面只放程式，不放任何帳目**。備份檔（`*.json`）、匯出的 Excel／CSV 都不要放進來，`.gitignore` 已經擋掉這些副檔名。

## 架構

沒有後端程式，也沒有建置步驟，全部是靜態檔案。

| 部分 | 用什麼 | 說明 |
|---|---|---|
| 網頁 | GitHub Pages | `main` 分支根目錄，push 後一兩分鐘自動上線 |
| 登入 | Firebase Authentication | Google 登入（`signInWithPopup`） |
| 資料 | Cloud Firestore | 開啟本機快取，離線可看可記，連線後自動補傳 |

Firebase 專案掛在帳本主人自己的 Google 帳號下，方案是免費的 Spark。

## 檔案

| 檔案 | 內容 |
|---|---|
| `index.html` | 版面與所有 CSS；最下面載入 `store.js`、`app.js` |
| `app.js` | 全部畫面邏輯（原生 JavaScript，沒有框架）。只透過 `window.backend` 讀寫資料 |
| `store.js` | Firebase 的登入與 Firestore，包成 `window.backend`；備妥後發出 `backend-ready` 事件 |
| `firebase-config.js` | Firebase 網頁設定。這些值本來就是公開的，資料靠安全規則保護 |
| `manifest.webmanifest`、`icon-*.png`、`apple-touch-icon.png` | 手機「加到主畫面」用 |

`index.html` 載入腳本時帶了版本參數（例如 `app.js?v=3`）。**每次改 `app.js` 或 `store.js` 都要把這個數字加一**，否則瀏覽器會拿到快取的舊檔。

## 資料模型

所有資料都在 `users/<登入者 uid>/` 底下。

```
book/config      { cats:  [{ id, name, meal?, hidden? }],      類別；meal 表示算進三餐合計
                   cards: [{ id, name, hidden? }],             信用卡
                   fixed: [{ id, name, hidden? }] }            固定支出項目（預設一個「房租」）

months/YYYY-MM   { y, m,
                   e: { <id>: { d, c, a, n?, t?, x? } } }      d 日、c 類別 id、a 金額、n 備註、t 建立時間

years/YYYY       { y,
                   rebates:  { <卡 id>:  { "<月>": 金額 } },    信用卡回饋
                   fixed:    { <項目 id>: { "<月>": 金額 } },    固定支出
                   loans:    { <id>: { m, item, a, k, i?, o, x? } },   信用貸款；k 是 pay（每月還款）或 fee（費用），i 是其中利息
                   specials: { <id>: { name, a, k, o, x? } } }         特別項目；k 是 out（支出）、in（收入）、memo（備忘）
```

兩個重要的慣例：

- **一律合併寫入**（`setDoc(..., { merge: true })`，在 `store.js` 裡叫 `update`）。一個月是一份文件，每一筆是 `e` 底下的一個欄位，所以手機和電腦各寫各的那一筆不會互相蓋掉。只有「匯入完整備份」會整份覆蓋。
- **刪除是標記 `x: 1`**，不真的移除欄位，復原就是寫回 `x: 0`。讀資料時要略過 `x` 為真的項目。

月報表格的一格（某天某類別）可以有好幾筆，輸入 `40+50` 會存成兩筆，各自可以有備註。

## 年度總支出怎麼算

```
年度總支出 = 每月當月總結合計
           + 特別項目中的支出
           + 固定支出
           + 信用貸款的費用（開辦費、匯費等）與利息
```

信用貸款每月還款的本金不算支出，只有填在「其中利息」的部分才算。

## Firestore 安全規則

在 Firebase 主控台的 Firestore →「規則」設定。信箱請填帳本主人的 Google 帳號（不要把真實信箱寫進這個 repo）：

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{uid}/{document=**} {
      allow read, write: if request.auth != null
        && request.auth.uid == uid
        && request.auth.token.email == '帳本主人的信箱'
        && request.auth.token.email_verified == true;
    }
  }
}
```

另外 Authentication →「設定」→「已授權網域」要有 `zizimytl.github.io`。

## 備份、匯入與修正檔

「設定」頁可以匯出 Excel（原本年度記帳本的分頁格式）、CSV 明細，以及完整備份（JSON）。

「匯入備份」接受兩種 JSON：

- **完整備份**：`{ config, years, months }`，會整份覆蓋檔案裡列出的月份與年度。
- **修正檔**：最外層多一個 `"merge": true`，只更新檔案裡列出的欄位，其他資料不動。適合批次改分類、標記刪除。

## 在另一台電腦接著開發

1. 安裝 GitHub Desktop，用 repo 擁有者的帳號登入，Clone 這個 repo。
2. 直接改檔案，Commit 後 Push 就會上線。
3. 要在本機預覽，必須用 http 伺服器開（`store.js` 是 ES module，直接點開檔案不會動），例如在資料夾裡執行 `python -m http.server 8000`，再開 `http://localhost:8000/`。Firebase 預設已授權 `localhost`。

資料在 Firestore，不在任何一台電腦上，換電腦不需要搬資料。

## 給協助開發的 AI 助手

- 先讀這份文件和 `app.js` 開頭的註解，再動手。
- 不要把帳目、備份檔、個人信箱寫進 repo。
- `app.js` 的畫面是「資料一變就整頁重畫」，但**使用者正在輸入的欄位不能被重畫掉**：表格類的輸入框是先比對簽章、只在欄位結構改變時重建，其餘時候只補值，而且會略過目前有焦點的輸入框。新增可輸入的畫面時請照這個做法。
- 顯示使用者輸入的文字一律用建立節點的方式（`h()` 輔助函式），不要拼 HTML 字串。
- 改完記得把 `index.html` 裡腳本的版本參數加一。

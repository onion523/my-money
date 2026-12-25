# 0051. API 效能第三波全棧優化：冷啟動版本閘道、Dashboard 聚合端點、前端輕量 SWR 與高成長查詢收斂 (API Performance Third Pass: Schema Version Gate, Dashboard Bootstrap, Client SWR & High-Growth Query Convergence)

## Status
Accepted

## Context
在完成 ADR-0023（讀寫分離與 `db.batch()`）、ADR-0033（索引、事件投影與 ETag）與 ADR-0034（信用卡指標 SQL 聚合、游標分頁與 CORS 304 標頭保留）後，全站程式碼靜態審查顯示 API 與頁面載入仍存在以下跨層級瓶頸：
1. **Worker 冷啟動循序 DDL 遷移風暴**：`ensureAccountsSchema`、`ensureRecurringSchema`、`ensureBudgetsSchema`、`ensureOAuthSchema`、`ensureDpopSchema`、`ensureQuickPresetsSchema` 在冷啟動的首發請求路徑上循序執行 20～35 次 `ALTER TABLE`／建索引語句（其中包含一條無索引全表掃描 `UPDATE transactions SET reimbursement_id = NULL WHERE reimbursement_id = 'historical_reimbursement'`），造成冷啟動延遲達 300～800ms+，並拖慢每次瀏覽器重整時的 `/oauth/token`。
2. **Dashboard 首屏 9 支併發請求扇出與跨頁冗餘呼叫**：
   - `Dashboard` 載入與切換公私帳視角時一次發出 9 支 HTTP 請求（包含 2 支完全相同的 `/accounts?scope=all`），底層平行重複查詢 `getUserHousehold` 7～8 次，並跨端點重複計算 `computeScopedBudgets`、`computeRecurringAmortization` 與 `computeCreditCardsReadOnlyMetrics`。
   - `Recurring` 同時呼叫 `list` 與 `amortize` 卻在成功時丟棄 `list`；`Budgets` 同時呼叫 `txApi.summary` 與 `budgetsApi.listWithSummary` 重複執行相同分類聚合。
3. **前端無 SWR、無請求去重與全清快取策略**：
   - 既有 `apiCache` 僅做 ETag 304 驗證（`cache: 'no-store'`），每次切換頁面或公私帳視角仍須等待完整網路 RTT 與後端 D1 執行完畢並顯示骨架。
   - 缺乏 In-Flight 請求去重，且任何一次寫入異動皆執行 `apiCache.clear()` 清光所有端點快取。
4. **D1 缺索引、無界反推掃描與寫入路徑開銷**：
   - `GET /transactions` 計算當下帳戶餘額（`account_balance_after`）缺乏 `(account_id, date DESC, created_at DESC, id DESC)` 覆蓋索引，且隨分頁往歷史捲動會將 `minEligibleDate` 至今日的全部交易列拉回 Worker 記憶體。
   - `GET /accounts/balance` 內含未使用的廢查詢，且循序等待 `computeCreditCardsReadOnlyMetrics`（其內部對 `transactions` 進行兩次全歷史掃描）；`GET /forecast` 與 `GET /households/current` 亦存在重複與循序查詢。
   - 缺少 `forecast_settled_events(user_id)` 與 `accounts(payment_account_id)` 索引。
   - ADR-0034 延後之 `GET /households/advances` 全量回傳所有歷史已報銷代墊與報銷單（無分頁／無區間上限）；`recurring/amortize` 將過去 12 個月所有含備註非系統交易拉入 Worker 記憶體做 JS 字串比對。
   - 寫入路徑 DPoP 防重放於每次非 GET 請求循序執行 `DELETE` 過期 jti 與 `INSERT`，增加每次寫入的 D1 往返。
5. **缺乏標準化即時耗時可觀測性**：瀏覽器端難以直接區分網路 RTT 與後端／D1 實際執行耗時。

## Decision
經設計樹訪談，達成六大核心架構決策：

1. **Worker 冷啟動「單一版本號閘道（Schema Version Gate）」＋ 離線遷移 SQL**：
   - 以單一版本號檢查（`PRAGMA user_version` 或輕量 `_schema_meta`）取代線上熱請求路徑的數十條循序 `ensure*Schema` DDL。
   - Worker 冷啟動首次請求僅執行 1 次版本查詢，若與程式碼目標版本一致即於模組層記憶體旗標放行（後續請求 0 次查詢）；僅當版本落後（例如本機 dev 或測試新庫）時才一次性補齊結構並寫入最新版本號。
   - 正式機部署前仍以離線遷移腳本預先升級，並徹底自線上請求路徑移除歷史全表 `UPDATE`。
   - 維持 `bootstrapAuth()` 記憶體 Access Token + DPoP 安全模型不變，透過移除 `/oauth/token` 冷啟動 14 條循序 DDL 顯著降低頁面重整延遲。

2. **新增 `GET /dashboard/bootstrap` 首屏聚合端點（BFF）＋ 清理跨頁冗餘請求**：
   - 新增 `GET /dashboard/bootstrap?scope=...&month=...` 將 Dashboard 首屏 9 支請求收斂為 1 支 HTTP 請求，後端單次查詢 `getUserHousehold`，透過 `db.batch()` 與共用計算函式一次產出帳戶、餘額統計、近期收支、月度收支、預算、週期項目、儲蓄目標與常用記帳選項。
   - 保留所有既有獨立 REST 端點（`/accounts`、`/accounts/balance`、`/budgets`、`/recurring` 等）100% 向下相容。
   - 清理各頁面冗餘呼叫（`Recurring` 移除被丟棄的 `recurringApi.list`、`Budgets` 移除與 `listWithSummary` 重複之 `txApi.summary`）。

3. **前端輕量 SWR、In-Flight 去重與領域精準失效（強化既有 `client.ts`，零外部套件）**：
   - 不引入 TanStack Query 等重型套件，直接擴充現有 `web/src/api/client.ts` 快取層：
     - **Stale-While-Revalidate（SWR）**：切頁或切換公私帳視角時，若記憶體快取已有上次資料則立即回傳渲染（0ms 無骨架閃爍），背景靜默發送帶 `If-None-Match` 之條件式請求；收到 `304` 維持畫面、收到 `200`（如伴侶剛新增公帳）則無縫更新。
     - **In-Flight 請求去重**：相同 GET URL 併發請求共享同一 Promise，避免重複打向後端。
     - **領域精準失效（Domain-Scoped Invalidation）**：取代全域 `apiCache.clear()`，依寫入端點之資料依賴關係精準清除對應快取群組（如異動常用選項僅清 `quick-presets` 與 `dashboard/bootstrap`）；登出與切換帳號維持全清。

4. **資料庫索引補齊、餘額反推 SQL 基準聚合與查詢去重並行化**：
   - 補齊 3 個關鍵索引：
     - `transactions(account_id, date DESC, created_at DESC, id DESC)`
     - `forecast_settled_events(user_id)`
     - `accounts(payment_account_id)`
   - **`GET /transactions` 當下帳戶餘額反推**：嚴格維持「動態反推、禁止靜態餘額快照」（見 `CONTEXT.md`），改由 SQL 端以索引範圍聚合各帳戶「本頁最新一筆之後」的淨變動總和作為基準值，僅拉取本頁日期區間內之必要列進行反推，消除深層分頁時拉回全歷史明細的記憶體與傳輸膨脹。
   - **`computeCreditCardsReadOnlyMetrics` 與重型端點收斂**：合併信用卡雙重全歷史 `transactions` 掃描為單次掃描；移除 `GET /accounts/balance` 廢查詢並將信用卡指標計算併入並行層；消除 `GET /forecast` 與 `GET /households/current` 之重複與循序查詢。

5. **ADR-0034 延後項目收斂（`advances` 分頁、`recurring/amortize` 瘦身）與 DPoP 寫入節流**：
   - **`GET /households/advances` 歷史分頁**：待報銷代墊維持全量回傳以保對帳完整度；已報銷歷史明細與歷史報銷單改為預設載入近期（例如近 6 個月或最近 50 筆）並支援「載入更多」分頁。
   - **`recurring/amortize` 瘦身**：限縮 12 個月查詢投影欄位與 SQL 端前置過濾，減少 Worker 記憶體與字串比對開銷。
   - **寫入路徑 DPoP 節流**：每次非 GET 請求僅同步執行 `INSERT INTO dpop_jti`，過期 `dpop_jti` 的 `DELETE` 清理改由 `ExecutionContext.waitUntil()` 機率性／節流於背景執行，砍半寫入路徑的 DPoP D1 往返。

6. **後端輕量 `Server-Timing` 可觀測性標頭與本機前後基準量測**：
   - 於後端中介層輸出輕量 `Server-Timing` HTTP Header（記錄總耗時 `total` 與 D1 查詢耗時 `db`，不含任何敏感帳務資料或 SQL 原文），並於 CORS `Access-Control-Expose-Headers` 放行 `Server-Timing`（且於 `etag({ retainedHeaders })` 保留）。
   - 實作前後均於本機環境針對關鍵端點進行量化基準量測，作為驗收依據。

## Consequences
- **冷啟動與首屏速度大幅躍升**：冷啟動 DDL 從 21～35 次循序 D1 往返降至最多 1 次版本查詢；Dashboard 首屏從 9 支併發請求與 ~25 次 D1 查詢收斂為 1 支聚合請求。
- **跨頁切換近乎瞬時**：輕量 SWR 與領域精準失效消除切頁骨架等待與無關快取誤清，同時透過背景 ETag 驗證維持家庭雙人協同的最終即時一致。
- **長期擴展性與寫入延遲改善**：深層翻頁餘額反推、家庭報銷歷史與寫入路徑 DPoP 皆具備有界開銷；`Server-Timing` 提供持續可觀測的效能基線。
- **維護邊界清晰**：`GET /dashboard/bootstrap` 透過複用既有計算函式避免邏輯分叉；既有獨立 REST 端點與跨端（Web / iOS）合約 100% 向下相容。

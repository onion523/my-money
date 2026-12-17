# 0050. 第三方存取：個人存取權杖（PAT）、MCP OAuth 2.1（CIMD）與公開 `/mcp` 端點 (Third-Party Personal Access Tokens, MCP OAuth 2.1 with CIMD, and Public `/mcp` Endpoint)

## Status
Accepted

## Context
使用者希望讓第三方 AI 助理（如 Claude、ChatGPT 連接器）或聊天機器人（如 MuseBot）以自己的身分查詢帳務與協助記帳（例如「這個月餐飲花了多少」、「幫我記一筆午餐 120 元」）。然而現行認證架構（ADR-0038、ADR-0039）存在以下缺口：
1. `/oauth/*` 僅支援寫死的 first-party client（`web`、`ios`）且 `scope` 固定為 `full`，缺少細粒度權限控管與同意頁面。
2. 缺乏給無瀏覽器工具（如 MuseBot，僅能在設定檔填寫靜態 `Authorization: Bearer <token>`）使用的專屬長效憑證。
3. 尚未提供符合 MCP Authorization（2026-07-28）與 Streamable HTTP 規範的公開 `/mcp` 端點。

## Decision

經過訪談對齊（`grill-with-docs`），確立以下核心架構決策（對應 Issue #269）：

### 1. Canonical 公開 MCP 端點與嚴格憑證路由隔離
- **Canonical Resource URL**：直接沿用現有 Cloudflare Workers 網域 `https://my-money-api.onion523.workers.dev/mcp`（本地開發環境自動依請求 origin 推算）。
- **嚴格路由隔離（無 Passthrough）**：
  - 第三方憑證（**個人存取權杖 PAT** 與 **MCP OAuth Access Token**）**僅能存取 `/mcp`**，禁止呼叫任何 REST API（`/accounts`、`/transactions` 等一律回 `401`）。
  - 第一方憑證（`web` / `ios` 之 `scope = full` Access Token 與 Legacy Token）**禁止呼叫 `/mcp`**（MCP 規範禁止 token passthrough）。
- **內部轉呼叫復用權限與脫敏**：MCP 工具一律於 Worker 內部轉呼叫既有 REST 處理邏輯，完全沿用既有的個人／家庭權限檢查、公私帳歸屬與他人私帳脫敏防線，不另寫一套平行查詢。

### 2. 細粒度存取範圍（Scope）與 MCP 工具邊界
- 實際權限為「憑證 Scope ∩ 使用者本人與家庭角色權限（`admin` / `member`）」。
- 初版開放 3 個明確 Scope（第三方憑證一律帶顯式 Scope 清單，絕不將空白視為 `full`）：
  1. `read`（預設唯一勾選）：讀取帳戶與淨可用餘額、查詢收支明細、分類統計、月度收支趨勢、預算、週期收支與現金流預測。
  2. `transactions:write`：新增與編輯收支明細。
  3. `transactions:delete`：刪除收支明細（需明確勾選才開放）。
- **一律禁止開放給第三方**：帳號設定（改密碼、刪帳號、裝置與憑證管理）、家庭群組管理（邀請、移除成員、移交管理員）、帳戶新增刪除、信用卡出帳作業與校準、Bot 綁定與 CSV 匯出。

### 3. 個人存取權杖（Personal Access Token / PAT）與 MCP OAuth 同步上線
- **個人存取權杖（PAT）**：
  - 格式：`mymoney_pat_<base62(32 bytes random)><8-char CRC32 hex>`（固定前綴利於 secret scanning；CRC32 校驗碼可在不查 D1 前即拒絕打錯字的權杖）。
  - 獨立資料表 `access_tokens`：僅存 SHA-256 雜湊（`token_hash`）與末 4 碼（`last4`）、名稱、scopes、到期日、最後使用時間、撤銷時間；刪帳號時 `ON DELETE CASCADE`。
  - 效期必填 1–90 天（介面預設 30 天）、閒置 90 天自動失效；每人同時有效上限 10 張；明文僅於建立當下顯示一次。
  - 採 `Authorization: Bearer <pat>`（無需 DPoP；當 `DPOP_REQUIRED=true` 時，`/mcp` 對 PAT 與無 DPoP 之 MCP OAuth 憑證豁免 DPoP 強制檢查）。
  - 建立畫面明示共享風險警語（例如 MuseBot 群組共用權杖時，群組內成員等同使用建立者權限，建議僅勾選 `read`）。
- **MCP OAuth 2.1（延伸 ADR-0038）**：
  - 新增 `GET /.well-known/oauth-protected-resource`（RFC 9728）；`/mcp` 未授權時回傳 `401` 並帶 `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`。
  - `/.well-known/oauth-authorization-server` 宣告 `client_id_metadata_document_supported: true`、`scopes_supported: ["read", "transactions:write", "transactions:delete"]` 與 `token_endpoint_auth_methods_supported: ["none"]`。
  - 支援 **CIMD（Client ID Metadata Documents）**（`client_id` 為 HTTPS URL 時抓取並驗證 JSON metadata 之 `client_id` 與 `redirect_uris`，不做 deprecated 之 DCR）。
  - 驗證 RFC 8707 `resource`（限定為 `<origin>/mcp`）並寫入 JWT `aud`；授權回應帶 RFC 9207 `iss`。
  - Worker 授權登入頁新增「第三方授權同意步驟」：顯示應用程式名稱與請求的 Scope 勾選清單（使用者可取消非必要範圍，至少保留 `read`）；授權請求逾時或已使用回 `410`（`OAUTH_REQUEST_GONE`）並提示回到應用程式重新連結。

### 4. Hono 原生無狀態 Streamable HTTP、獨立稽核與憑證級別限流
- **協定實作**：採用 Hono 原生輕量無狀態 Streamable HTTP（JSON-RPC 2.0，支援 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`），不引入重量級 SDK 與 Zod 編譯開銷，不依賴 Durable Object，確保在 Cloudflare Workers Free（10ms CPU 上限）穩定運行。
- **獨立稽核表 `mcp_audit_logs`**：所有 `/mcp` 寫入／刪除操作記錄 `user_id`、`actor_credential`（`pat:<id>` 或 `mcp:<sessionId>`）、`tool_name`、`target_id`、`status`、`created_at`。
- **憑證級別限流 `mcp_rate_limits`**：以憑證 ID（而非共用 IP）為單位限制每分鐘 60 次請求；MCP `ping` 快速回應且免計入限流、免更新 PAT `last_used_at` 以降低 D1 負擔。

### 5. Web 管理介面
- 設定頁新增「存取權杖（PAT）」管理區塊（列表、建立、明文一次性顯示與複製、撤銷）與「已連結的應用程式」清單（呈現透過 MCP OAuth 授權的 client 名稱、範圍與撤銷操作）。
- 修改密碼表單新增「同時撤銷所有個人存取權杖」勾選選項。

## Consequences
- **優點**：
  1. 同時涵蓋標準 MCP OAuth client（Claude、ChatGPT）與靜態 Bearer 工具（MuseBot），零權限外溢至 REST 或帳號管理。
  2. 原生輕量 Streamable HTTP 與 `ping` 豁免設計兼顧 Workers Free CPU 與 D1 額度。
  3. 獨立稽核表與憑證級別限流提供完整可追溯性與濫用防護。
- **權衡／限制**：
  1. 採用 `workers.dev` 作為 Canonical Resource URL，若未來遷移至自訂網域，既有第三方設定需重新連結。
  2. `Origin` 驗證允許無 `Origin` 標頭之伺服器端請求（如 MuseBot、Anthropic 後端），僅在有 `Origin` 時依 CORS 規則處理。

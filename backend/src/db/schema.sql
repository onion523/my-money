-- =====================
-- my-money D1 Schema
-- =====================

-- 用戶
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  legacy_token_valid_after INTEGER,
  webauthn_user_id TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 帳戶（銀行 + 信用卡）
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('bank', 'credit_card', 'cash')),
  balance REAL NOT NULL DEFAULT 0,
  credit_limit REAL,
  statement_day INTEGER,
  payment_due_day INTEGER,
  payment_account_id TEXT,
  is_reserve INTEGER NOT NULL DEFAULT 0,
  parent_account_id TEXT DEFAULT NULL,
  unbilled REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '#FF8A8A',
  is_joint INTEGER DEFAULT 0,
  last_rollover_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 交易記錄
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
  category TEXT NOT NULL,
  amount REAL NOT NULL,
  note TEXT DEFAULT '',
  date TEXT NOT NULL,
  is_shared INTEGER NOT NULL DEFAULT 1,
  unbilled_offset REAL DEFAULT 0,
  is_billed INTEGER NOT NULL DEFAULT 0,
  defer_to_next_statement INTEGER NOT NULL DEFAULT 0,
  reimbursement_id TEXT,
  billed_statement_date TEXT,
  pair_tx_id TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT NULL
);

-- 固定收支
CREATE TABLE IF NOT EXISTS recurring_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('income', 'expense')),
  category TEXT NOT NULL DEFAULT '其他',
  amount REAL NOT NULL,
  cycle TEXT NOT NULL CHECK(cycle IN ('weekly', 'monthly', 'bimonthly', 'quarterly', 'semiannual', 'annual')),
  day_of_cycle INTEGER NOT NULL DEFAULT 1,
  month_of_cycle INTEGER NOT NULL DEFAULT 1,
  is_shared INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 現金流預測已繳豁免事件 (ADR 0018)
CREATE TABLE IF NOT EXISTS forecast_settled_events (
  event_key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 儲蓄目標
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '🎯',
  target_amount REAL NOT NULL,
  saved_amount REAL NOT NULL DEFAULT 0,
  monthly_reserve REAL NOT NULL DEFAULT 0,
  deadline TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 月度預算 (ADR-0046：支援 is_shared 公私帳歸屬與 month = 'default' 常駐預設)
CREATE TABLE IF NOT EXISTS budgets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  amount REAL NOT NULL,
  month TEXT NOT NULL DEFAULT 'default',
  is_shared INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, is_shared, category, month)
);

-- 索引
CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, date);
CREATE INDEX IF NOT EXISTS idx_tx_user_sort ON transactions(user_id, date DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_tx_account_timeline ON transactions(account_id, date DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_tx_account_type_billed_date ON transactions(account_id, type, is_billed, date);
CREATE INDEX IF NOT EXISTS idx_tx_user_shared_date ON transactions(user_id, is_shared, date);
CREATE INDEX IF NOT EXISTS idx_tx_pair_id ON transactions(pair_tx_id);
CREATE INDEX IF NOT EXISTS idx_tx_stats ON transactions(user_id, is_shared, type, date);
CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_accounts_payment_account ON accounts(payment_account_id);
CREATE INDEX IF NOT EXISTS idx_recurring_user ON recurring_items(user_id);
CREATE INDEX IF NOT EXISTS idx_goals_user ON goals(user_id);
CREATE INDEX IF NOT EXISTS idx_budgets_user_month ON budgets(user_id, month);
CREATE INDEX IF NOT EXISTS idx_forecast_settled_user ON forecast_settled_events(user_id);
-- =============================================
-- Migration: Family Households & Bot Bindings
-- =============================================

-- 1. 家庭群組
CREATE TABLE IF NOT EXISTS households (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 2. 家庭成員
CREATE TABLE IF NOT EXISTS household_members (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('admin', 'member')) DEFAULT 'member',
  joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(household_id, user_id)
);

-- 3. 家庭邀請碼
CREATE TABLE IF NOT EXISTS household_invitations (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  inviter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 4. Bot 綁定
CREATE TABLE IF NOT EXISTS bot_bindings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK(platform IN ('line', 'telegram')),
  platform_user_id TEXT NOT NULL,
  display_name TEXT DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(platform, platform_user_id)
);

-- 5. Bot 配對碼 (有效時間戳)
CREATE TABLE IF NOT EXISTS bot_pairing_codes (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 索引
CREATE INDEX IF NOT EXISTS idx_hm_user ON household_members(user_id);
CREATE INDEX IF NOT EXISTS idx_hm_household ON household_members(household_id);
CREATE INDEX IF NOT EXISTS idx_invitations_code ON household_invitations(code);
CREATE INDEX IF NOT EXISTS idx_bot_user ON bot_bindings(user_id);
CREATE INDEX IF NOT EXISTS idx_bot_platform_user ON bot_bindings(platform, platform_user_id);

-- =====================
-- OAuth 2.1 授權與 Session (ADR-0038)
-- =====================
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  dpop_jkt TEXT,
  scope TEXT NOT NULL DEFAULT 'full',
  resource TEXT,
  client_name TEXT
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  resource TEXT,
  client_name TEXT
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER,
  replaced_by TEXT,
  grace_token_encrypted TEXT
);

CREATE TABLE IF NOT EXISTS login_attempts (
  attempt_key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  locked_until INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_tx (
  tx_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  resource TEXT,
  client_name TEXT
);

CREATE TABLE IF NOT EXISTS dpop_jti (
  jti TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dpop_jti_exp ON dpop_jti(expires_at);

CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  name TEXT NOT NULL DEFAULT 'Passkey',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  challenge TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK(purpose IN ('register', 'login')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_session ON refresh_tokens(session_id);

CREATE TABLE IF NOT EXISTS password_reset_otps (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reset_otp_user ON password_reset_otps(user_id, created_at);

-- 常用記帳選項 (ADR-0049：嚴格個人私有隔離，支援選填金額與帳戶綁定)
CREATE TABLE IF NOT EXISTS quick_entry_presets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('expense', 'income')),
  category TEXT NOT NULL,
  amount REAL DEFAULT NULL,
  note TEXT DEFAULT '',
  is_shared INTEGER NOT NULL DEFAULT 0,
  account_id TEXT DEFAULT NULL REFERENCES accounts(id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_quick_entry_presets_user_order ON quick_entry_presets(user_id, sort_order, created_at);

-- 個人存取權杖 (PAT, ADR-0050)
CREATE TABLE IF NOT EXISTS access_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  last4 TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_access_tokens_user ON access_tokens(user_id, created_at DESC);

-- MCP 寫入／刪除稽核日誌 (ADR-0050)
CREATE TABLE IF NOT EXISTS mcp_audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_credential TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target_id TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_audit_user ON mcp_audit_logs(user_id, created_at DESC);

-- MCP 憑證級別限流 (ADR-0050)
CREATE TABLE IF NOT EXISTS mcp_rate_limits (
  credential_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);

-- Schema 版本閘道 (ADR-0051)
CREATE TABLE IF NOT EXISTS _schema_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  version INTEGER NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
INSERT OR REPLACE INTO _schema_meta (id, version, updated_at) VALUES (1, 51, CURRENT_TIMESTAMP);


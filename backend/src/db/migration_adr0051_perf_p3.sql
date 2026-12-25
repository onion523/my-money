-- =============================================
-- ADR-0051: API Performance Third Pass Migration
-- 1. 新增三大關鍵索引
-- 2. 建立 _schema_meta 並寫入版本號 51（供 Worker 冷啟動單次版本閘道放行）
-- =============================================

DROP INDEX IF EXISTS idx_tx_pair;

CREATE INDEX IF NOT EXISTS idx_tx_account_timeline
  ON transactions(account_id, date DESC, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_forecast_settled_user
  ON forecast_settled_events(user_id);

CREATE INDEX IF NOT EXISTS idx_accounts_payment_account
  ON accounts(payment_account_id);

CREATE TABLE IF NOT EXISTS _schema_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  version INTEGER NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

INSERT OR REPLACE INTO _schema_meta (id, version, updated_at)
VALUES (1, 51, CURRENT_TIMESTAMP);

/**
 * ADR-0051: Worker 冷啟動單一版本號閘道 (Schema Version Gate)
 *
 * 正式環境透過離線遷移 SQL 預先升級並寫入 `_schema_meta.version = SCHEMA_VERSION`，
 * Worker 冷啟動首發請求僅執行 1 次輕量版本查詢即於記憶體放行（後續請求 0 次查詢）。
 * 本機開發與測試新建立的資料庫若版本落後，則於首次請求自動補齊結構並寫入最新版本號。
 */

export const SCHEMA_VERSION = 52;
export const RAW_DB_SYMBOL = Symbol.for('my_money.raw_db');

// 僅於記憶體快取已完成驗證之 DB 實例參考；絕不可跨請求共用 I/O Promise（Cloudflare Workers 會觸發 Cannot perform I/O on behalf of a different request）
const verifiedDbs = new WeakSet<object>();

function unwrapDb(db: any): object {
  return (db && typeof db === 'object' && db[RAW_DB_SYMBOL]) ? db[RAW_DB_SYMBOL] : db;
}

export async function ensureSchemaReady(db: any): Promise<void> {
  if (!db) return;
  const key = unwrapDb(db);
  if (verifiedDbs.has(key)) return;

  try {
    const row = (await db
      .prepare('SELECT version FROM _schema_meta WHERE id = 1')
      .first()) as { version?: number } | null;
    if (row && Number(row.version) >= SCHEMA_VERSION) {
      verifiedDbs.add(key);
      return;
    }
  } catch {
    // _schema_meta 尚未建立，進入一次性自動補齊流程
  }

    // 1. 補齊所有核心附屬資料表（單一 batch）
    const createTables = [
      `CREATE TABLE IF NOT EXISTS _schema_meta (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        version INTEGER NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS forecast_settled_events (
        event_key TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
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
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_codes (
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
      )`,
      `CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        rotated_at INTEGER,
        replaced_by TEXT,
        grace_token_encrypted TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS login_attempts (
        attempt_key TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL,
        locked_until INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_tx (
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
      )`,
      `CREATE TABLE IF NOT EXISTS dpop_jti (
        jti TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        credential_id TEXT NOT NULL UNIQUE,
        public_key TEXT NOT NULL,
        sign_count INTEGER NOT NULL DEFAULT 0,
        transports TEXT,
        name TEXT NOT NULL DEFAULT 'Passkey',
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS webauthn_challenges (
        challenge TEXT PRIMARY KEY,
        purpose TEXT NOT NULL CHECK(purpose IN ('register', 'login')),
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS password_reset_otps (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS quick_entry_presets (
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
      )`,
      `CREATE TABLE IF NOT EXISTS access_tokens (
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
      )`,
      `CREATE TABLE IF NOT EXISTS mcp_audit_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_credential TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        target_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS mcp_rate_limits (
        credential_key TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL DEFAULT 0
      )`,
    ];
    try {
      await db.batch(createTables.map((sql) => db.prepare(sql)));
    } catch {
      for (const sql of createTables) {
        try { await db.prepare(sql).run(); } catch {}
      }
    }

    // 2. 補齊舊庫可能缺少的欄位（先以單一 batch 查詢 PRAGMA table_info，僅執行真正缺少之 ALTER TABLE）
    const alterSpecs: Array<{ table: string; column: string; sql: string }> = [
      { table: 'users', column: 'legacy_token_valid_after', sql: 'ALTER TABLE users ADD COLUMN legacy_token_valid_after INTEGER' },
      { table: 'users', column: 'webauthn_user_id', sql: 'ALTER TABLE users ADD COLUMN webauthn_user_id TEXT' },
      { table: 'accounts', column: 'is_joint', sql: 'ALTER TABLE accounts ADD COLUMN is_joint INTEGER DEFAULT 0' },
      { table: 'accounts', column: 'last_rollover_at', sql: 'ALTER TABLE accounts ADD COLUMN last_rollover_at DATETIME' },
      { table: 'accounts', column: 'payment_account_id', sql: 'ALTER TABLE accounts ADD COLUMN payment_account_id TEXT' },
      { table: 'accounts', column: 'is_reserve', sql: 'ALTER TABLE accounts ADD COLUMN is_reserve INTEGER NOT NULL DEFAULT 0' },
      { table: 'accounts', column: 'parent_account_id', sql: 'ALTER TABLE accounts ADD COLUMN parent_account_id TEXT DEFAULT NULL' },
      { table: 'transactions', column: 'unbilled_offset', sql: 'ALTER TABLE transactions ADD COLUMN unbilled_offset REAL DEFAULT 0' },
      { table: 'transactions', column: 'is_billed', sql: 'ALTER TABLE transactions ADD COLUMN is_billed INTEGER NOT NULL DEFAULT 0' },
      { table: 'transactions', column: 'defer_to_next_statement', sql: 'ALTER TABLE transactions ADD COLUMN defer_to_next_statement INTEGER NOT NULL DEFAULT 0' },
      { table: 'transactions', column: 'reimbursement_id', sql: 'ALTER TABLE transactions ADD COLUMN reimbursement_id TEXT' },
      { table: 'transactions', column: 'billed_statement_date', sql: 'ALTER TABLE transactions ADD COLUMN billed_statement_date TEXT' },
      { table: 'transactions', column: 'pair_tx_id', sql: 'ALTER TABLE transactions ADD COLUMN pair_tx_id TEXT' },
      { table: 'transactions', column: 'updated_at', sql: 'ALTER TABLE transactions ADD COLUMN updated_at DATETIME DEFAULT NULL' },
      { table: 'recurring_items', column: 'month_of_cycle', sql: 'ALTER TABLE recurring_items ADD COLUMN month_of_cycle INTEGER NOT NULL DEFAULT 1' },
      { table: 'recurring_items', column: 'is_shared', sql: 'ALTER TABLE recurring_items ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 0' },
      { table: 'recurring_items', column: 'category', sql: "ALTER TABLE recurring_items ADD COLUMN category TEXT NOT NULL DEFAULT '其他'" },
      { table: 'sessions', column: 'dpop_jkt', sql: 'ALTER TABLE sessions ADD COLUMN dpop_jkt TEXT' },
      { table: 'sessions', column: 'scope', sql: "ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'" },
      { table: 'sessions', column: 'resource', sql: 'ALTER TABLE sessions ADD COLUMN resource TEXT' },
      { table: 'sessions', column: 'client_name', sql: 'ALTER TABLE sessions ADD COLUMN client_name TEXT' },
      { table: 'oauth_codes', column: 'resource', sql: 'ALTER TABLE oauth_codes ADD COLUMN resource TEXT' },
      { table: 'oauth_codes', column: 'client_name', sql: 'ALTER TABLE oauth_codes ADD COLUMN client_name TEXT' },
      { table: 'oauth_tx', column: 'resource', sql: 'ALTER TABLE oauth_tx ADD COLUMN resource TEXT' },
      { table: 'oauth_tx', column: 'client_name', sql: 'ALTER TABLE oauth_tx ADD COLUMN client_name TEXT' },
      { table: 'webauthn_challenges', column: 'used_at', sql: 'ALTER TABLE webauthn_challenges ADD COLUMN used_at INTEGER' },
    ];
    const tablesToInspect = Array.from(new Set(alterSpecs.map((s) => s.table)));
    let missingAlters: string[] = [];
    try {
      const pragmaResults = (await db.batch(
        tablesToInspect.map((t) => db.prepare(`PRAGMA table_info(${t})`))
      )) as Array<{ results?: Array<{ name: string }> }>;
      const colsByTable = new Map<string, Set<string>>();
      tablesToInspect.forEach((t, idx) => {
        const cols = new Set<string>((pragmaResults[idx]?.results || []).map((r) => r.name));
        colsByTable.set(t, cols);
      });
      missingAlters = alterSpecs
        .filter((spec) => !colsByTable.get(spec.table)?.has(spec.column))
        .map((spec) => spec.sql);
    } catch {
      missingAlters = alterSpecs.map((spec) => spec.sql);
    }
    if (missingAlters.length > 0) {
      try {
        await db.batch(missingAlters.map((sql) => db.prepare(sql)));
      } catch {
        for (const sql of missingAlters) {
          try { await db.prepare(sql).run(); } catch {}
        }
      }
    }

    // 3. 舊表 CHECK / UNIQUE 約束檢查（僅當確實為舊版結構時才重建）
    try {
      const tableInfos = (await db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN ('accounts', 'recurring_items', 'budgets')")
        .all()) as { results?: Array<{ name: string; sql: string | null }> };
      const sqlByName = new Map<string, string>((tableInfos.results || []).map((r) => [r.name, r.sql || '']));

      const accSql = sqlByName.get('accounts') || '';
      if (accSql && !accSql.includes("'cash'")) {
        await db.prepare('PRAGMA foreign_keys = OFF').run();
        await db.prepare(`CREATE TABLE IF NOT EXISTS accounts_new (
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
        )`).run();
        await db.prepare(`INSERT OR IGNORE INTO accounts_new (id, user_id, name, type, balance, credit_limit, statement_day, payment_due_day, unbilled, color, is_joint, created_at)
          SELECT id, user_id, name, type, balance, credit_limit, statement_day, payment_due_day, unbilled, color, COALESCE(is_joint, 0), created_at FROM accounts`).run();
        await db.prepare('DROP TABLE accounts').run();
        await db.prepare('ALTER TABLE accounts_new RENAME TO accounts').run();
        await db.prepare('PRAGMA foreign_keys = ON').run();
      }

      const recSql = sqlByName.get('recurring_items') || '';
      if (recSql && !recSql.includes("'weekly'")) {
        await db.prepare('PRAGMA foreign_keys = OFF').run();
        await db.prepare(`CREATE TABLE IF NOT EXISTS recurring_items_new (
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
        )`).run();
        await db.prepare(`INSERT OR IGNORE INTO recurring_items_new (id, user_id, account_id, name, type, category, amount, cycle, day_of_cycle, month_of_cycle, is_shared, created_at)
          SELECT id, user_id, account_id, name, type, COALESCE(category, '其他'), amount, cycle, COALESCE(day_of_cycle, 1), COALESCE(month_of_cycle, 1), COALESCE(is_shared, 0), created_at FROM recurring_items`).run();
        await db.prepare('DROP TABLE recurring_items').run();
        await db.prepare('ALTER TABLE recurring_items_new RENAME TO recurring_items').run();
        await db.prepare('PRAGMA foreign_keys = ON').run();
      }

      const budSql = sqlByName.get('budgets') || '';
      if (budSql && !budSql.includes('is_shared')) {
        await db.prepare('PRAGMA foreign_keys = OFF').run();
        await db.prepare(`CREATE TABLE IF NOT EXISTS budgets_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          category TEXT NOT NULL,
          amount REAL NOT NULL,
          month TEXT NOT NULL DEFAULT 'default',
          is_shared INTEGER NOT NULL DEFAULT 0,
          UNIQUE(user_id, is_shared, category, month)
        )`).run();
        await db.prepare(`INSERT OR IGNORE INTO budgets_new (id, user_id, category, amount, month, is_shared)
          SELECT id, user_id, category, amount, month, 0 FROM budgets`).run();
        await db.prepare('DROP TABLE budgets').run();
        await db.prepare('ALTER TABLE budgets_new RENAME TO budgets').run();
        await db.prepare('PRAGMA foreign_keys = ON').run();
      }
    } catch (err) {
      console.error('[schemaGate] legacy table check error:', err);
    }

    // 4. 補齊所有索引（含 ADR-0051 新增之 3 個關鍵索引）並寫入版本號（單一 batch）
    const indexStmts = [
      'DROP INDEX IF EXISTS idx_tx_pair',
      'CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions(user_id, date)',
      'CREATE INDEX IF NOT EXISTS idx_tx_user_sort ON transactions(user_id, date DESC, created_at DESC, id DESC)',
      'CREATE INDEX IF NOT EXISTS idx_tx_account_timeline ON transactions(account_id, date DESC, created_at DESC, id DESC)',
      'CREATE INDEX IF NOT EXISTS idx_tx_account_type_billed_date ON transactions(account_id, type, is_billed, date)',
      'CREATE INDEX IF NOT EXISTS idx_tx_user_shared_date ON transactions(user_id, is_shared, date)',
      'CREATE INDEX IF NOT EXISTS idx_tx_pair_id ON transactions(pair_tx_id)',
      'CREATE INDEX IF NOT EXISTS idx_tx_stats ON transactions(user_id, is_shared, type, date)',
      'CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_accounts_payment_account ON accounts(payment_account_id)',
      'CREATE INDEX IF NOT EXISTS idx_recurring_user ON recurring_items(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_goals_user ON goals(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_budgets_user_month ON budgets(user_id, month)',
      'CREATE INDEX IF NOT EXISTS idx_forecast_settled_user ON forecast_settled_events(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_refresh_session ON refresh_tokens(session_id)',
      'CREATE INDEX IF NOT EXISTS idx_dpop_jti_exp ON dpop_jti(expires_at)',
      'CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_reset_otp_user ON password_reset_otps(user_id, created_at)',
      'CREATE INDEX IF NOT EXISTS idx_quick_entry_presets_user_order ON quick_entry_presets(user_id, sort_order, created_at)',
      'CREATE INDEX IF NOT EXISTS idx_access_tokens_user ON access_tokens(user_id, created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_mcp_audit_user ON mcp_audit_logs(user_id, created_at DESC)',
    ];
    try {
      await db.batch([
        ...indexStmts.map((sql) => db.prepare(sql)),
        db.prepare('INSERT OR REPLACE INTO _schema_meta (id, version, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)').bind(SCHEMA_VERSION),
      ]);
    } catch {
      for (const sql of indexStmts) {
        try { await db.prepare(sql).run(); } catch {}
      }
      try {
        await db.prepare('INSERT OR REPLACE INTO _schema_meta (id, version, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)').bind(SCHEMA_VERSION).run();
      } catch {}
    }

    verifiedDbs.add(key);
}

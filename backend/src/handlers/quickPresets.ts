import { Hono } from 'hono';
import type { Env, QuickEntryPreset } from '../types';
import { authMiddleware, generateId } from '../middleware/jwt';
import { getUserHousehold } from './households';
import { ensureAccountsSchema } from './accounts';

type Vars = { userId: string; userEmail: string; userName: string };
const quickPresets = new Hono<{ Bindings: Env; Variables: Vars }>();
quickPresets.use('*', authMiddleware);

const migratedDbs = new WeakSet<object>();

export async function ensureQuickPresetsSchema(db: D1Database) {
  if (migratedDbs.has(db as unknown as object)) return;
  await db.prepare(`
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
    )
  `).run();
  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_quick_entry_presets_user_order
    ON quick_entry_presets(user_id, sort_order, created_at)
  `).run();
  migratedDbs.add(db as unknown as object);
}

async function getAccessibleAccountIds(db: D1Database, userId: string): Promise<Map<string, string>> {
  const { memberUserIds } = await getUserHousehold(db, userId);
  const memberIds = memberUserIds.length > 0 ? memberUserIds : [userId];
  const placeholders = memberIds.map(() => '?').join(',');

  const rows = await db.prepare(`
    SELECT id, name, user_id, is_joint
    FROM accounts
    WHERE user_id = ?
       OR (is_joint = 1 AND user_id IN (${placeholders}))
  `).bind(userId, ...memberIds).all<{ id: string; name: string; user_id: string; is_joint: number }>();

  const map = new Map<string, string>();
  for (const row of rows.results ?? []) {
    map.set(row.id, row.name);
  }
  return map;
}

function parseOptionalAmount(raw: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: '預設金額必須為大於 0 的數字' };
  }
  return { ok: true, value: num };
}

function formatPresetRow(row: QuickEntryPreset, accessibleAccounts: Map<string, string>): QuickEntryPreset {
  const accountId = row.account_id && accessibleAccounts.has(row.account_id) ? row.account_id : null;
  const accountName = accountId ? (accessibleAccounts.get(accountId) ?? null) : null;
  return {
    id: row.id,
    user_id: row.user_id,
    name: row.name,
    type: row.type,
    category: row.category,
    amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
    note: row.note ?? '',
    is_shared: Number(row.is_shared) === 1 ? 1 : 0,
    account_id: accountId,
    account_name: accountName,
    sort_order: Number(row.sort_order ?? 0),
    created_at: row.created_at,
  };
}

// GET /quick-presets — 僅回傳登入者本人的常用記帳選項（嚴格個人私有隔離）
quickPresets.get('/', async (c) => {
  const userId = c.get('userId');
  await ensureAccountsSchema(c.env.DB);
  await ensureQuickPresetsSchema(c.env.DB);

  const [rows, accessibleAccounts] = await Promise.all([
    c.env.DB.prepare(`
      SELECT id, user_id, name, type, category, amount, note, is_shared, account_id, sort_order, created_at
      FROM quick_entry_presets
      WHERE user_id = ?
      ORDER BY sort_order ASC, created_at ASC
    `).bind(userId).all<QuickEntryPreset>(),
    getAccessibleAccountIds(c.env.DB, userId),
  ]);

  const data = (rows.results ?? []).map((row) => formatPresetRow(row, accessibleAccounts));
  return c.json({ success: true, data });
});

// POST /quick-presets — 建立本人常用記帳選項
quickPresets.post('/', async (c) => {
  const userId = c.get('userId');
  await ensureAccountsSchema(c.env.DB);
  await ensureQuickPresetsSchema(c.env.DB);

  const body = await c.req.json();
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const type = body.type;
  const category = typeof body.category === 'string' ? body.category.trim() : '';
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  const isShared = body.is_shared ? 1 : 0;
  const rawAccountId = typeof body.account_id === 'string' && body.account_id.trim() !== '' ? body.account_id.trim() : null;

  if (!name) {
    return c.json({ success: false, error: '請填寫常用選項名稱' }, 400);
  }
  if (type !== 'expense' && type !== 'income') {
    return c.json({ success: false, error: '收支類型必須為 expense 或 income' }, 400);
  }
  if (!category) {
    return c.json({ success: false, error: '請選擇分類' }, 400);
  }

  const parsedAmount = parseOptionalAmount(body.amount);
  if (!parsedAmount.ok) {
    return c.json({ success: false, error: parsedAmount.error }, 400);
  }

  const accessibleAccounts = await getAccessibleAccountIds(c.env.DB, userId);
  if (rawAccountId && !accessibleAccounts.has(rawAccountId)) {
    return c.json({ success: false, error: '指定的帳戶不存在或無權存取' }, 400);
  }

  const maxOrderRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM quick_entry_presets WHERE user_id = ?'
  ).bind(userId).first<{ max_order: number }>();
  const nextSortOrder = Number(maxOrderRow?.max_order ?? -1) + 1;

  const id = generateId();
  await c.env.DB.prepare(`
    INSERT INTO quick_entry_presets (id, user_id, name, type, category, amount, note, is_shared, account_id, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, userId, name, type, category, parsedAmount.value, note, isShared, rawAccountId, nextSortOrder).run();

  const created = await c.env.DB.prepare(
    'SELECT id, user_id, name, type, category, amount, note, is_shared, account_id, sort_order, created_at FROM quick_entry_presets WHERE id = ?'
  ).bind(id).first<QuickEntryPreset>();

  return c.json({
    success: true,
    data: formatPresetRow(created!, accessibleAccounts),
  }, 201);
});

// PUT /quick-presets/reorder — 批次調整本人常用選項排序（必須註冊於 /:id 之前）
quickPresets.put('/reorder', async (c) => {
  const userId = c.get('userId');
  await ensureQuickPresetsSchema(c.env.DB);

  const body = await c.req.json();
  if (!Array.isArray(body.ids)) {
    return c.json({ success: false, error: '請提供有效的 ids 陣列' }, 400);
  }

  const ids = body.ids.filter((id: unknown): id is string => typeof id === 'string' && id.trim() !== '');
  if (ids.length > 0) {
    const statements = ids.map((id: string, index: number) =>
      c.env.DB.prepare('UPDATE quick_entry_presets SET sort_order = ? WHERE id = ? AND user_id = ?')
        .bind(index, id, userId)
    );
    await c.env.DB.batch(statements);
  }

  return c.json({ success: true });
});

// PUT /quick-presets/:id — 編輯本人常用記帳選項
quickPresets.put('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  await ensureAccountsSchema(c.env.DB);
  await ensureQuickPresetsSchema(c.env.DB);

  const existing = await c.env.DB.prepare(
    'SELECT id, user_id, name, type, category, amount, note, is_shared, account_id, sort_order, created_at FROM quick_entry_presets WHERE id = ? AND user_id = ?'
  ).bind(id, userId).first<QuickEntryPreset>();

  if (!existing) {
    return c.json({ success: false, error: '找不到該常用記帳選項' }, 404);
  }

  const body = await c.req.json();
  const name = body.name !== undefined ? (typeof body.name === 'string' ? body.name.trim() : '') : existing.name;
  const type = body.type !== undefined ? body.type : existing.type;
  const category = body.category !== undefined ? (typeof body.category === 'string' ? body.category.trim() : '') : existing.category;
  const note = body.note !== undefined ? (typeof body.note === 'string' ? body.note.trim() : '') : (existing.note ?? '');
  const isShared = body.is_shared !== undefined ? (body.is_shared ? 1 : 0) : existing.is_shared;

  if (!name) {
    return c.json({ success: false, error: '請填寫常用選項名稱' }, 400);
  }
  if (type !== 'expense' && type !== 'income') {
    return c.json({ success: false, error: '收支類型必須為 expense 或 income' }, 400);
  }
  if (!category) {
    return c.json({ success: false, error: '請選擇分類' }, 400);
  }

  const parsedAmount = body.amount !== undefined
    ? parseOptionalAmount(body.amount)
    : { ok: true as const, value: existing.amount };
  if (!parsedAmount.ok) {
    return c.json({ success: false, error: parsedAmount.error }, 400);
  }

  const accessibleAccounts = await getAccessibleAccountIds(c.env.DB, userId);
  let nextAccountId: string | null = existing.account_id;
  if (body.account_id !== undefined) {
    nextAccountId = typeof body.account_id === 'string' && body.account_id.trim() !== ''
      ? body.account_id.trim()
      : null;
    if (nextAccountId && !accessibleAccounts.has(nextAccountId)) {
      return c.json({ success: false, error: '指定的帳戶不存在或無權存取' }, 400);
    }
  }

  await c.env.DB.prepare(`
    UPDATE quick_entry_presets
    SET name = ?, type = ?, category = ?, amount = ?, note = ?, is_shared = ?, account_id = ?
    WHERE id = ? AND user_id = ?
  `).bind(name, type, category, parsedAmount.value, note, isShared, nextAccountId, id, userId).run();

  const updated = await c.env.DB.prepare(
    'SELECT id, user_id, name, type, category, amount, note, is_shared, account_id, sort_order, created_at FROM quick_entry_presets WHERE id = ?'
  ).bind(id).first<QuickEntryPreset>();

  return c.json({
    success: true,
    data: formatPresetRow(updated!, accessibleAccounts),
  });
});

// DELETE /quick-presets/:id — 刪除本人常用記帳選項
quickPresets.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  await ensureQuickPresetsSchema(c.env.DB);

  const result = await c.env.DB.prepare(
    'DELETE FROM quick_entry_presets WHERE id = ? AND user_id = ?'
  ).bind(id, userId).run();

  if (!result.meta?.changes) {
    return c.json({ success: false, error: '找不到該常用記帳選項' }, 404);
  }

  return c.json({ success: true });
});

export default quickPresets;

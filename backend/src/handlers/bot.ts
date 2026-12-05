import { getTaipeiDateString } from '../utils/date';
import { Hono } from 'hono';
import { Env, BotBinding, Transaction, Account } from '../types';
import { authMiddleware, generateId } from '../middleware/jwt';
import { getUserHousehold } from './households';
import { ensureAccountsSchema, reconcileCreditCardUnbilled } from './accounts';

type Vars = { userId: string; userEmail: string; userName: string };
const bot = new Hono<{ Bindings: Env; Variables: Vars }>();

// 依據關鍵字判斷對應之帳戶類型 (cash / credit_card / bank)
function inferAccountType(str: string): Account['type'] | null {
  if (/現金|錢包|現鈔|零用/.test(str)) return 'cash';
  if (/信用卡|刷卡/.test(str)) return 'credit_card';
  if (/銀行|活存|轉帳|存款/.test(str)) return 'bank';
  return null;
}

// 自然語言記帳解析器
export function parseNaturalMessage(text: string, accountNames: string[] = []): {
  type: 'expense' | 'income' | 'balance' | 'bind' | 'help' | 'unknown';
  amount?: number;
  category?: string;
  note?: string;
  accountKeyword?: string;
  pairingCode?: string;
  isShared?: boolean;
} {
  const trimmed = text.trim();

  // 1. 配對指令: "綁定 123456" 或 "/bind 123456" 或 "配對 123456"
  const bindMatch = trimmed.match(/^(?:綁定|配對|\/bind)\s*([A-Za-z0-9]{4,8})$/i);
  if (bindMatch) {
    return { type: 'bind', pairingCode: bindMatch[1].toUpperCase() };
  }

  // 2. 查帳 / 餘額
  if (/^(?:查帳|餘額|查餘額|balance|\/balance)$/i.test(trimmed)) {
    return { type: 'balance' };
  }

  // 3. 幫助 / 說明
  if (/^(?:幫助|說明|help|\/help|\/start|指令)$/i.test(trimmed)) {
    return { type: 'help' };
  }

  // 4. 收支記帳分析
  const amountMatch = trimmed.match(/(\d+(?:\.\d+)?)/);
  if (!amountMatch) {
    return { type: 'unknown' };
  }

  const amount = parseFloat(amountMatch[1]);
  if (isNaN(amount) || amount <= 0) return { type: 'unknown' };

  // 移除金額（以空白取代以保留前後詞彙邊界）
  let remaining = trimmed.replace(amountMatch[1], ' ');

  // 判斷公私帳關鍵字（公帳、公費、家用、共同 vs 私帳、個人、自用；單字「家/公」僅限獨立詞彙避免誤傷「全家/家樂福/公車」）
  const isExplicitPersonal = /私帳|個人|自用/i.test(remaining) || /(?:^|\s)私(?=\s|$)/i.test(remaining);
  const isShared = !isExplicitPersonal && (/公帳|公費|家用|共同/i.test(remaining) || /(?:^|\s)(?:家|公)(?=\s|$)/i.test(remaining));

  // 剝離公私帳歸屬詞彙，避免污染備註 (note) 或帳戶關鍵字 (accountKeyword)；若為顯式私帳則保留帳戶名稱中的「共同」字樣以便精準攔截公用帳戶
  remaining = (isExplicitPersonal
    ? remaining.replace(/私帳|個人|自用/gi, ' ').replace(/(?:^|\s)私(?=\s|$)/gi, ' ')
    : remaining
        .replace(/公帳|公費|家用|共同|私帳|個人|自用/gi, ' ')
        .replace(/(?:^|\s)(?:家|公|私)(?=\s|$)/gi, ' ')
  ).trim();

  const sortedCustomNames = [...accountNames].filter(Boolean).sort((a, b) => b.length - a.length);
  const genericAccountKeywords = ['隨身現金', '零用金', '信用卡', '刷卡', '現金', '現鈔', '錢包', '銀行', '活存', '轉帳', '存款'];
  const allAccountKeywords = [...sortedCustomNames, ...genericAccountKeywords];

  const isAccountToken = (tok: string): boolean => {
    if (allAccountKeywords.includes(tok)) return true;
    if (sortedCustomNames.some(name => name.includes(tok) || tok.includes(name))) return true;
    if (inferAccountType(tok) !== null && /^(?:隨身)?(?:現金|現鈔|錢包|零用金|信用卡|刷卡|銀行|活存|轉帳|存款)$/.test(tok)) return true;
    return false;
  };

  const rawTokens = remaining.split(/\s+/).filter(Boolean);
  let accountKeyword = '';
  let noteTokens: string[] = [];

  if (rawTokens.length >= 2) {
    // 多詞模式：優先找出屬於帳戶名稱或帳戶類型的 token（由後往前找，支援帳戶在句尾或句首）
    let accIdx = -1;
    for (let i = rawTokens.length - 1; i >= 0; i--) {
      if (isAccountToken(rawTokens[i])) {
        accIdx = i;
        break;
      }
    }
    if (accIdx !== -1) {
      accountKeyword = rawTokens[accIdx];
      noteTokens = rawTokens.filter((_, idx) => idx !== accIdx);
    } else if (sortedCustomNames.length === 0) {
      // 未傳入實際帳戶清單時，維持傳統 [項目] [帳戶] 習慣：最後一詞視為帳戶關鍵字
      accountKeyword = rawTokens[rawTokens.length - 1];
      noteTokens = rawTokens.slice(0, -1);
    } else {
      // 已比對過實際帳戶清單且無任何詞命中帳戶：全數保留為多詞備註（如「午餐 便當 120」）
      noteTokens = rawTokens;
    }
  } else if (rawTokens.length === 1) {
    const single = rawTokens[0];
    if (isAccountToken(single)) {
      accountKeyword = single;
      noteTokens = [];
    } else {
      // 無空白連寫模式（如「早午餐130公帳現金」剝離金額與公帳後為「早午餐現金」）：檢查詞尾或詞首是否黏著帳戶關鍵字
      let matchedKw = '';
      for (const kw of allAccountKeywords) {
        if (single.length > kw.length && single.endsWith(kw)) {
          matchedKw = kw;
          noteTokens = [single.slice(0, -kw.length)];
          break;
        }
        if (single.length > kw.length && single.startsWith(kw)) {
          matchedKw = kw;
          noteTokens = [single.slice(kw.length)];
          break;
        }
      }
      if (matchedKw) {
        accountKeyword = matchedKw;
      } else {
        noteTokens = [single];
      }
    }
  }

  // 判斷收入或支出
  const isIncome = /薪水|薪資|月薪|底薪|本薪|發薪|獎金|投資|股息|分紅|收入|副業|退稅|入帳|補貼|補助|津貼|二手|出清|收到紅包|禮金收入/.test(trimmed);
  const type = isIncome ? 'income' : 'expense';

  // 分類自動推測
  let category = isIncome ? '薪資' : '其他';
  const noteCandidate = noteTokens.join(' ').trim();
  const lower = (noteCandidate || trimmed).toLowerCase();

  if (isIncome) {
    if (/補貼|補助|津貼|退稅|租金補貼|育兒津貼|托育補助|節能補助|生育補助/i.test(lower)) category = '政府補貼';
    else if (/紅包|壓歲錢|孝親費|親友給|長輩給|禮金|贈與/i.test(lower)) category = '禮金餽贈';
    else if (/二手|出清|拍賣|旋轉拍賣|蝦皮賣家|二手衣|出清變現/i.test(lower)) category = '二手出清';
    else if (/獎金|年終|三節|紅利|分紅|績效/i.test(lower)) category = '獎金';
    else if (/投資|股息|利息|股票|基金|獲利|配息|etf|美股|證券/i.test(lower)) category = '投資';
    else if (/兼職|副業|打工|接案|外快|鐘點|稿費/i.test(lower)) category = '兼職';
    else category = '薪資';
  } else {
    if (/中油|台塑|全國加油|加油|92|95|98|柴油|機油|保養|修車|車貸|停車|停車場|停車費|嘟嘟房|udrive|irent|和運|格上|特斯拉|tesla|gogoro|驗車|過路費|etc|etag|e-tag|洗車|輪胎|鈑金/i.test(lower)) {
      category = '汽機車輛';
    } else if (/房租|水費|電費|台電|瓦斯|天然氣|管理費|管委會|社區管理|寬頻|光世代|第四台|大樓管理|房東|押金/i.test(lower)) {
      category = '居家水電';
    } else if (/netflix|spotify|chatgpt|openai|youtube|premium|disney|icloud|google one|apple one|apple music|github|cursor|midjourney|notion|kkbox|line music|電信費|遠傳|台灣大哥大|中華電信|門號|月租/i.test(lower)) {
      category = '數位訂閱';
    } else if (/剪髮|理髮|剪頭|頭髮|染髮|燙髮|美甲|美睫|做臉|護膚|spa|彩妝|化妝品|口紅|粉底|精華液|面膜|醫美|雷射|sk-ii|雅詩蘭黛|蘭蔻|植村秀|理膚寶水/i.test(lower)) {
      category = '美妝保養';
    } else if (/貓砂|飼料|罐頭|主食罐|副食罐|肉泥|化毛膏|貓草|獸醫|動物醫院|寵物看診|狂犬病|驅蟲|寵物美容|結紮|貓抓板|汪喵星球|怪獸部落|毛孩|寵物公園/i.test(lower)) {
      category = '寵物毛孩';
    } else if (/機票|長榮|華航|星宇|虎航|airbnb|agoda|booking|飯店|民宿|渡假|度假|旅館|青年旅館|包棟|出國|伴手禮|景點門票|迪士尼|環球影城|klook|kkday/i.test(lower)) {
      category = '旅行度假';
    } else if (/喜酒|紅包|白包|奠儀|禮金|彌月|滿月|過年紅包|壓歲錢|伴手禮|送禮|禮盒|請客|聚餐費|交際|應酬/i.test(lower)) {
      category = '社交人情';
    } else if (/保費|保險|南山|國泰人壽|富邦人壽|新光人壽|台灣人壽|三商美邦|醫療險|意外險|儲蓄險|車險|強制險|第三責任險|所得稅|綜所稅|房屋稅|地價稅|牌照稅|燃料費/i.test(lower)) {
      category = '保險稅費';
    } else if (/飯|麵|餐|吃|喝|早|午|晚|宵夜|咖啡|茶|飲料|麥當勞|肯德基|摩斯|星巴克|壽司|爭鮮|拉麵|便當|火鍋|餐廳|披薩|全家|7-11|小七|路易莎|麻古|迷客夏|五十嵐|50嵐|清心|可不可|外送|ubereats|foodpanda|下午茶|點心|麵包|烘焙/i.test(lower)) {
      category = '餐飲';
    } else if (/捷運|公車|高鐵|台鐵|火車|悠遊卡|一卡通|icash|uber|計程車|小黃|大都會|55688|客運|國光|統聯|渡輪|纜車/i.test(lower)) {
      category = '交通';
    } else if (/遊戲|switch|ps5|xbox|steam|電影|威秀|國賓|秀泰|ktv|錢櫃|好樂迪|唱歌|展覽|演唱會|門票|扭蛋|動漫|桌遊|露營|公仔/i.test(lower)) {
      category = '娛樂';
    } else if (/診所|醫院|看病|掛號|牙醫|眼科|耳鼻喉|皮膚科|健保|感冒|藥局|大樹藥局|丁丁藥局|屈臣氏藥妝|康是美藥品|保健食品|維他命|益生菌|疫苗|復健/i.test(lower)) {
      category = '醫療';
    } else if (/書|書店|誠品|博客來|線上課程|hahow|udemy|學費|補習|補習班|文具|筆記本|考試|考照|多益|教材/i.test(lower)) {
      category = '教育';
    } else if (/買|衣服|服飾|鞋|包|uniqlo|net|zara|h&m|gu|網購|蝦皮|momo|pchome|淘寶|amazon|好市多|costco|無印良品|muji|宜得利|nitori|飾品|手錶|3c|筆電|手機|ipad|iphone|鍵盤|耳機/i.test(lower)) {
      category = '購物';
    } else if (/日常|生活|超市|全聯|家樂福|大潤發|愛買|屈臣氏|康是美|寶雅|ikea|特力屋|小北百貨|水電行|五金|燈泡|電池|洗髮精|沐浴乳|洗衣精|洗碗精|抹布|垃圾袋|打掃/i.test(lower)) {
      category = '生活';
    }
  }

  const note = noteCandidate || category || '一般開銷';

  return { type, amount, category, note, accountKeyword, isShared };
}

// 產生配對碼 (需要登入)
bot.post('/pairing-code', authMiddleware, async (c) => {
  const userId = c.get('userId');

  // 生成 6 碼英數大寫配對碼
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }

  // 10 分鐘有效
  const expiresAt = Date.now() + 10 * 60 * 1000;

  // 清除此用戶先前的配對碼
  await c.env.DB.prepare('DELETE FROM bot_pairing_codes WHERE user_id = ?').bind(userId).run();

  await c.env.DB.prepare(`
    INSERT INTO bot_pairing_codes (code, user_id, expires_at)
    VALUES (?, ?, ?)
  `).bind(code, userId, expiresAt).run();

  return c.json({
    success: true,
    data: {
      code,
      expires_in_seconds: 600,
      expires_at: new Date(expiresAt).toISOString(),
    }
  });
});

// 查詢已綁定 Bot
bot.get('/bindings', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const rows = await c.env.DB.prepare(`
    SELECT id, platform, platform_user_id, display_name, created_at
    FROM bot_bindings WHERE user_id = ?
  `).bind(userId).all();
  return c.json({ success: true, data: rows.results });
});

// 解除綁定
bot.delete('/bindings/:id', authMiddleware, async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  await c.env.DB.prepare('DELETE FROM bot_bindings WHERE id = ? AND user_id = ?').bind(id, userId).run();
  const message = '已解除綁定';
  return c.json({ success: true, data: { message }, message });
});

// 取得使用者可見之個人與家庭共同帳戶（本人優先）
async function fetchVisibleAccounts(db: D1Database, userId: string, memberUserIds: string[]): Promise<Account[]> {
  const placeholders = memberUserIds.map(() => '?').join(',');
  const accRows = await db.prepare(`
    SELECT * FROM accounts
    WHERE user_id = ? OR (user_id IN (${placeholders}) AND is_joint = 1)
    ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END, created_at ASC
  `).bind(userId, ...memberUserIds, userId).all<Account>();
  return accRows.results;
}

// 彙整現金、銀行活存、信用卡已出帳與未出帳及即時可用餘額
function computeAvailableTotals(accounts: Account[]) {
  const cashTotal = accounts.filter(a => a.type === 'cash').reduce((s, a) => s + a.balance, 0);
  const bankTotal = accounts.filter(a => a.type === 'bank').reduce((s, a) => s + a.balance, 0);
  const ccBilled = accounts.filter(a => a.type === 'credit_card').reduce((s, a) => s + a.balance, 0);
  const ccUnbilled = accounts.filter(a => a.type === 'credit_card').reduce((s, a) => s + a.unbilled, 0);
  const available = cashTotal + bankTotal - ccBilled - ccUnbilled;
  return { cashTotal, bankTotal, ccBilled, ccUnbilled, available };
}

// 核心記帳與查帳執行邏輯
async function handleBotAction(
  db: D1Database,
  platform: 'line' | 'telegram',
  platformUserId: string,
  text: string,
  displayName = '',
  directUserId?: string
): Promise<string> {
  await ensureAccountsSchema(db);
  const parsed = parseNaturalMessage(text);

  // 1. 處理配對綁定
  if (parsed.type === 'bind' && parsed.pairingCode) {
    const now = Date.now();
    const pairing = await db.prepare(`
      SELECT user_id FROM bot_pairing_codes
      WHERE UPPER(code) = ? AND expires_at > ?
    `).bind(parsed.pairingCode, now).first<{ user_id: string }>();

    if (!pairing) {
      return '配對碼無效或已過期（有效期限 10 分鐘）。\n請前往網頁版「我的記帳本」重新產生配對碼！';
    }

    const id = generateId();
    // 綁定用戶
    await db.prepare(`
      INSERT OR REPLACE INTO bot_bindings (id, user_id, platform, platform_user_id, display_name)
      VALUES (?, ?, ?, ?, ?)
    `).bind(id, pairing.user_id, platform, platformUserId, displayName || platform).run();

    // 刪除已使用的配對碼
    await db.prepare('DELETE FROM bot_pairing_codes WHERE code = ?').bind(parsed.pairingCode).run();

    return '綁定成功！\n\n您現在可以直接發送文字快速記帳：\n• 輸入「午餐 120」\n• 輸入「計程車 250 信用卡」\n• 輸入「薪水 70000 銀行」\n• 輸入「餘額」查詢即時資金！';
  }

  // 2. 檢查使用者是否已綁定 (或由測試模擬直接傳入 userId)
  let userId = directUserId;
  let userName = displayName || '用戶';

  if (!userId) {
    const binding = await db.prepare(`
      SELECT b.user_id, u.name as user_name
      FROM bot_bindings b
      JOIN users u ON b.user_id = u.id
      WHERE b.platform = ? AND b.platform_user_id = ?
    `).bind(platform, platformUserId).first<{ user_id: string; user_name: string }>();

    if (!binding) {
      return '您好！您尚未綁定「我的記帳本」帳號。\n\n請依以下步驟完成設定：\n1. 開啟記帳網站登入您的帳號\n2. 點擊「機器人串接」並產生 6 位數配對碼\n3. 在此輸入「綁定 <code>」（例如：綁定 8K29M4）\n完成後即可開始智慧記帳！';
    }
    userId = binding.user_id;
    userName = binding.user_name;
  }

  // 3. 處理幫助說明
  if (parsed.type === 'help') {
    return `我的記帳本 — 智慧指令說明：\n\n` +
      `【快速記帳】\n` +
      `• 午餐 120\n` +
      `• 加油 800 信用卡\n` +
      `• 星巴克拿鐵 165\n` +
      `• 9月份薪水 68000 銀行\n\n` +
      `【查帳功能】\n` +
      `• 輸入「餘額」或「查帳」：查看即時可用與可自由花用餘額\n\n` +
      `【目前綁定帳號】\n` +
      `• ${userName}`;
  }

  // 4. 處理查帳 / 餘額
  if (parsed.type === 'balance') {
    const { memberUserIds } = await getUserHousehold(db, userId);
    const placeholders = memberUserIds.map(() => '?').join(',');

    const accounts = await fetchVisibleAccounts(db, userId, memberUserIds);
    const { cashTotal, bankTotal, ccUnbilled, available } = computeAvailableTotals(accounts);

    // 固定收支月攤提
    const recRows = await db.prepare(`SELECT * FROM recurring_items WHERE user_id IN (${placeholders})`).bind(...memberUserIds).all<any>();
    const CYCLE_DIVISORS: Record<string, number> = { monthly:1, bimonthly:2, quarterly:3, semiannual:6, annual:12 };
    let monthlyFixed = 0;
    for (const r of recRows.results) {
      if (r.type === 'expense') monthlyFixed += r.amount / (CYCLE_DIVISORS[r.cycle] || 1);
    }

    // 儲蓄目標預留
    const goalRows = await db.prepare(`SELECT * FROM goals WHERE user_id IN (${placeholders})`).bind(...memberUserIds).all<any>();
    const monthlyGoals = goalRows.results.reduce((s: number, g: any) => s + (g.monthly_reserve || 0), 0);
    const disposable = available - monthlyFixed - monthlyGoals;

    return `即時財務總覽\n` +
      `━━━━━━━━━━━━━━━\n` +
      `▪ 隨身現金：NT$ ${cashTotal.toLocaleString()}\n` +
      `▪ 銀行活存：NT$ ${bankTotal.toLocaleString()}\n` +
      `▪ 信用卡未出帳：NT$ ${ccUnbilled.toLocaleString()}\n` +
      `▪ 即時可用餘額：NT$ ${available.toLocaleString()}\n` +
      `━━━━━━━━━━━━━━━\n` +
      `▪ 固定月攤提：NT$ ${Math.round(monthlyFixed).toLocaleString()}\n` +
      `▪ 儲蓄月預留：NT$ ${monthlyGoals.toLocaleString()}\n` +
      `▪ 可自由花用：NT$ ${Math.round(disposable).toLocaleString()}`;
  }

  // 5. 處理收支記帳
  if (parsed.type === 'expense' || parsed.type === 'income') {
    const { memberUserIds } = await getUserHousehold(db, userId);
    const placeholders = memberUserIds.map(() => '?').join(',');

    const accounts = await fetchVisibleAccounts(db, userId, memberUserIds);

    if (accounts.length === 0) {
      return '目前尚未建立任何帳戶，請先至網頁版建立帳戶後再記帳！';
    }

    // 結合實際可見帳戶名稱再次解析，確保自訂帳戶名稱也能從備註中乾淨剝離
    const refined = parseNaturalMessage(text, accounts.map(a => a.name));
    const isSharedBool = Boolean(refined.isShared);
    const kw = (refined.accountKeyword || '').trim();

    const pickByScope = (candidates: Account[]): Account | undefined => {
      if (candidates.length === 0) return undefined;
      return candidates.find(a => Boolean(a.is_joint) === isSharedBool) || candidates[0];
    };

    // 家庭公用帳戶禁止記錄為私帳防線 (#260)：私帳模式僅允許從個人私帳帳戶 (is_joint = 0) 匹配，絕不 fallback 誤扣共同基金
    const eligibleAccounts = isSharedBool
      ? accounts
      : accounts.filter(a => Number(a.is_joint) === 0);

    if (!isSharedBool && kw) {
      const personalNameMatches = eligibleAccounts.filter(a => a.name.includes(kw) || kw.includes(a.name));
      const jointNameMatches = accounts.filter(a => Number(a.is_joint) === 1 && (a.name.includes(kw) || kw.includes(a.name)));
      if (personalNameMatches.length === 0 && jointNameMatches.length > 0) {
        return `家庭公用帳戶「${jointNameMatches[0].name}」禁止記錄為私帳！請在訊息中加上「公帳」，或改指定您的個人私帳帳戶。`;
      }
    }

    if (!isSharedBool && eligibleAccounts.length === 0) {
      return '您尚未建立個人私帳帳戶，無法記錄私帳（家庭公用帳戶禁止記私帳）。請先至網頁版建立個人帳戶，或在訊息中加上「公帳」。';
    }

    // 尋找匹配帳戶：1. 自訂帳戶名稱 -> 2. 帳戶類型關鍵字 (cash / credit_card / bank) -> 3. 預設活存或首個帳戶
    let targetAccount: Account | undefined;
    if (kw) {
      const nameMatches = eligibleAccounts.filter(a => a.name.includes(kw) || kw.includes(a.name));
      if (nameMatches.length > 0) {
        targetAccount = pickByScope(nameMatches);
      } else {
        const kwType = inferAccountType(kw);
        if (kwType) {
          targetAccount = pickByScope(eligibleAccounts.filter(a => a.type === kwType));
        }
      }
    }
    if (!targetAccount) {
      const fallbackType = inferAccountType(text) || 'bank';
      targetAccount = pickByScope(eligibleAccounts.filter(a => a.type === fallbackType)) || eligibleAccounts[0];
    }

    const txId = generateId();
    const today = getTaipeiDateString();
    const amount = refined.amount!;
    let category = refined.category!;
    const note = refined.note || '';

    // 雙層推薦：優先檢索該用戶或家庭近期的同名或包含關係備註歷史（使用 instr 避免 SQLite LIKE 50-byte 溢位與空字串誤匹配）
    if (note && note.trim()) {
      const trimmedNote = note.trim();
      try {
        const histRow = await db.prepare(`
          SELECT category FROM transactions
          WHERE user_id IN (${placeholders})
            AND type = ?
            AND note != ''
            AND (note = ? OR instr(?, note) > 0)
            AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          ORDER BY CASE WHEN note = ? THEN 0 ELSE 1 END, date DESC, created_at DESC
          LIMIT 1
        `).bind(...memberUserIds, refined.type, trimmedNote, trimmedNote, trimmedNote).first<{ category: string }>();

        if (histRow && histRow.category) {
          category = histRow.category;
        }
      } catch (err) {
        console.error('Historical category lookup fallback:', err);
      }
    }

    // 新增交易 (Q7: 支援公帳 vs 私帳)
    const isShared = isSharedBool ? 1 : 0;
    await db.prepare(`
      INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
    `).bind(txId, userId, targetAccount.id, refined.type, category, amount, note, today, isShared).run();

    // 更新帳戶餘額（活存與現金皆更新 balance；信用卡則呼叫統一歸戶函式 reconcileCreditCardUnbilled）
    if (targetAccount.type === 'bank' || targetAccount.type === 'cash') {
      const delta = parsed.type === 'income' ? amount : -amount;
      await db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(delta, targetAccount.id).run();
    } else if (targetAccount.type === 'credit_card') {
      await reconcileCreditCardUnbilled(db, targetAccount.id);
    }

    // 取得最新可用餘額
    const updatedAccounts = await fetchVisibleAccounts(db, userId, memberUserIds);
    const { available: currentAvailable } = computeAvailableTotals(updatedAccounts);

    return `記帳成功！\n` +
      `━━━━━━━━━━━━━━━\n` +
      `▪ 項目：${note}\n` +
      `▪ 類型：${parsed.type === 'income' ? '收入' : '支出'}\n` +
      `▪ 歸屬：${(parsed as any).isShared ? '家庭公帳（代墊）' : '個人私帳'}\n` +
      `▪ 分類：${category}\n` +
      `▪ 金額：NT$ ${amount.toLocaleString()}\n` +
      `▪ 帳戶：${targetAccount.name}\n` +
      `▪ 記帳人：${userName}\n` +
      `━━━━━━━━━━━━━━━\n` +
      `目前可用餘額：NT$ ${currentAvailable.toLocaleString()}`;
  }

  return '無法理解此訊息，您可以直接輸入「午餐 120」記帳，或輸入「餘額」查帳！';
}

// POST /bot/webhook/line
bot.post('/webhook/line', async (c) => {
  try {
    const body = await c.req.json();
    const events = body.events || [];

    for (const event of events) {
      if (event.type === 'message' && event.message.type === 'text') {
        const lineUserId = event.source.userId;
        const text = event.message.text;
        const replyToken = event.replyToken;

        let replyText: string;
        try {
          replyText = await handleBotAction(c.env.DB, 'line', lineUserId, text);
        } catch (actionErr: any) {
          console.error('LINE handleBotAction err:', actionErr);
          replyText = `記帳處理發生異常：${actionErr.message || '未知錯誤'}，請稍後再試。`;
        }

        // 如果設定了 LINE_CHANNEL_ACCESS_TOKEN 則呼叫 LINE Reply API
        if (c.env.LINE_CHANNEL_ACCESS_TOKEN && replyToken) {
          await fetch('https://api.line.me/v2/bot/message/reply', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${c.env.LINE_CHANNEL_ACCESS_TOKEN}`,
            },
            body: JSON.stringify({
              replyToken,
              messages: [{ type: 'text', text: replyText }],
            }),
          }).catch(err => console.error('LINE Reply error:', err));
        }
      }
    }

    return c.json({ ok: true });
  } catch (err: any) {
    console.error('Line webhook err:', err);
    return c.json({ ok: true, error: err.message });
  }
});

// POST /bot/webhook/telegram
bot.post('/webhook/telegram', async (c) => {
  let chatId: number | string | undefined;
  try {
    const update = await c.req.json();
    const msg = update.message;
    if (msg && msg.text) {
      const tgUserId = String(msg.from.id);
      chatId = msg.chat?.id;
      const text = msg.text;
      const displayName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || msg.from.username || '';

      const replyText = await handleBotAction(c.env.DB, 'telegram', tgUserId, text, displayName);

      // 如果設定了 TELEGRAM_BOT_TOKEN 則呼叫 Telegram sendMessage
      if (c.env.TELEGRAM_BOT_TOKEN && chatId) {
        await fetch(`https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: replyText }),
        }).catch(err => console.error('Telegram reply error:', err));
      }
    }

    return c.json({ ok: true });
  } catch (err: any) {
    console.error('Telegram webhook err:', err);
    if (c.env.TELEGRAM_BOT_TOKEN && chatId) {
      await fetch(`https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `記帳處理發生異常：${err.message || '未知錯誤'}，請稍後再試。`,
        }),
      }).catch(e => console.error('Telegram fallback error reply failed:', e));
    }
    return c.json({ ok: true, error: err.message });
  }
});

// 測試用模擬訊息發送端點（方便使用者在前端或開發測試 Bot 對話）
bot.post('/test-simulate', authMiddleware, async (c) => {
  try {
    const userId = c.get('userId');
    const user = await c.env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(userId).first<{ name: string }>();
    const userName = user?.name || '模擬測試助手';
    const { text, platform = 'line' } = await c.req.json();
    if (!text) return c.json({ success: false, error: '請輸入測試訊息' }, 400);

    // 直接以認證通過之 userId 處理，不向 bot_bindings 寫入任何模擬假綁定資料
    const reply = await handleBotAction(c.env.DB, platform as any, `sim_${userId}`, text, userName, userId);
    return c.json({ success: true, data: { input: text, reply } });
  } catch (err: any) {
    console.error('Bot test-simulate err:', err);
    return c.json({ success: false, error: err.message || '模擬對話執行失敗' }, 500);
  }
});

export default bot;

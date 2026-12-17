import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import { sendSmtpMail } from './smtp-client.mjs';
import { normalizePlanPricing } from './plan-pricing.mjs';

const scryptAsync = promisify(scrypt);

class AccountError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details && typeof details === 'object' ? details : null;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECKIN_REWARD_DAYS = 1;
const SHARE_REWARD_DAYS = 7;
const REWARD_TIMEZONE_OFFSET_MS = 8 * 60 * 60 * 1000;
const USER_LEVELS_V1 = true;
const USER_LEVEL_CODES = new Set(['normal', 'deep', 'heavy']);
const USER_LEVEL_RANK = { normal: 0, deep: 1, heavy: 2 };
const DEFAULT_PLANS = [
  {
    code: 'deep', name: '深度用户', priceCents: 1900, durationDays: 30,
    maxDevices: 1, maxWindows: 3, sortOrder: 20,
    benefits: ['1 台设备', '最多 3 个同时窗口', '完整 GPTWork 功能'],
  },
  {
    code: 'heavy', name: '重度用户', priceCents: 4900, durationDays: 30,
    maxDevices: 5, maxWindows: 5, sortOrder: 30,
    benefits: ['最多 5 台设备', '最多 5 个同时窗口', '完整 GPTWork 功能'],
  },
];

function nowIso() { return new Date().toISOString(); }
function sha256(value) { return createHash('sha256').update(String(value)).digest('hex'); }
function normalizeEmail(value) { return String(value || '').trim().toLowerCase(); }
function isEmail(value) {
  const email = normalizeEmail(value);
  return email.length >= 5 && email.length <= 254 && /^[^\s@]{1,64}@[^\s@]{1,189}$/.test(email);
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
function validId(value, max = 180) {
  return typeof value === 'string' && value.length >= 8 && value.length <= max && /^[A-Za-z0-9._:-]+$/.test(value);
}
function clampInt(value, min, max, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}
function parseIso(value) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
function normalizeHttpsUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.length > 2048) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null;
    parsed.hash = '';
    return parsed.toString();
  } catch { return null; }
}
function bearer(req) {
  const value = String(req.headers.authorization || '');
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}
function extensionIdFromOrigin(value) {
  const match = String(value || '').match(/^chrome-extension:\/\/([a-z]{32})$/i);
  return match ? match[1].toLowerCase() : null;
}
function passwordValid(value) {
  return typeof value === 'string' && value.length >= 10 && value.length <= 128;
}
async function encodePassword(password) {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$v1$16384$8$1$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}
async function verifyPassword(password, encoded) {
  try {
    const [algo, version, nText, rText, pText, saltText, hashText] = String(encoded || '').split('$');
    if (algo !== 'scrypt' || version !== 'v1') return false;
    const salt = Buffer.from(saltText, 'base64url');
    const expected = Buffer.from(hashText, 'base64url');
    const derived = await scryptAsync(String(password || ''), salt, expected.length, {
      N: Number(nText), r: Number(rText), p: Number(pText), maxmem: 64 * 1024 * 1024,
    });
    return expected.length === derived.length && timingSafeEqual(expected, derived);
  } catch { return false; }
}

export function createAccountSystem({
  db,
  env,
  secret,
  publicOrigin,
  allowedExtensionIds,
  windowTtlSeconds,
  json,
  bodyJson,
  clientIp,
  paymentSystem = null,
}) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','disabled')),
    email_verified_at TEXT,
    email_verification_exempt INTEGER NOT NULL DEFAULT 0 CHECK(email_verification_exempt IN (0,1)),
    free_expires_at TEXT,
    user_level TEXT NOT NULL DEFAULT 'normal',
    max_devices_override INTEGER CHECK(max_devices_override IS NULL OR max_devices_override >= 1),
    max_windows_override INTEGER CHECK(max_windows_override IS NULL OR max_windows_override >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS user_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT '',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    UNIQUE(user_id, device_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS user_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL,
    browser_instance_id TEXT NOT NULL,
    extension_id TEXT NOT NULL,
    extension_version TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    UNIQUE(user_id, device_id, browser_instance_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS user_window_leases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES user_sessions(id) ON DELETE CASCADE,
    window_key TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    UNIQUE(session_id, window_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS email_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK(purpose IN ('verify_email','reset_password')),
    code_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    consumed_at TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS membership_plans (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0),
    duration_days INTEGER NOT NULL CHECK(duration_days >= 1),
    max_devices INTEGER NOT NULL CHECK(max_devices >= 1),
    max_windows INTEGER NOT NULL CHECK(max_windows >= 1),
    benefits_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memberships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_code TEXT NOT NULL REFERENCES membership_plans(code),
    starts_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
    source TEXT NOT NULL DEFAULT 'admin',
    order_id INTEGER,
    plan_snapshot_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS payment_methods (
    code TEXT PRIMARY KEY CHECK(code IN ('wechat','alipay')),
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
    pay_url TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS membership_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_code TEXT NOT NULL REFERENCES membership_plans(code),
    payment_method TEXT NOT NULL REFERENCES payment_methods(code),
    amount_cents INTEGER NOT NULL CHECK(amount_cents >= 0),
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','cancelled','expired')),
    pay_url TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    paid_at TEXT,
    membership_id INTEGER,
    plan_snapshot_json TEXT NOT NULL DEFAULT '{}'
  ) STRICT;
  CREATE TABLE IF NOT EXISTS secure_settings (
    key TEXT PRIMARY KEY,
    ciphertext TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS account_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL,
    user_id INTEGER,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shared_model_catalog (
    model_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    picker_mode TEXT,
    native_request_model TEXT,
    native_response_model TEXT,
    chat_transport_model TEXT,
    chat_response_model TEXT,
    verified_count INTEGER NOT NULL DEFAULT 0 CHECK(verified_count >= 0),
    chat_lock_verified_count INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_verified_count >= 0),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    verification_status_override TEXT NOT NULL DEFAULT 'auto'
      CHECK(verification_status_override IN ('auto','verified','pending','failed')),
    catalog_source TEXT NOT NULL DEFAULT 'discovered'
      CHECK(catalog_source IN ('discovered','manual','mixed'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shared_model_catalog_state (
    id INTEGER PRIMARY KEY CHECK(id=1),
    generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0),
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shared_model_catalog_trash (
    model_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    picker_mode TEXT,
    native_request_model TEXT,
    native_response_model TEXT,
    chat_transport_model TEXT,
    chat_response_model TEXT,
    verified_count INTEGER NOT NULL DEFAULT 0 CHECK(verified_count >= 0),
    chat_lock_verified_count INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_verified_count >= 0),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    discovered_count INTEGER NOT NULL DEFAULT 0 CHECK(discovered_count >= 0),
    verification_status_override TEXT NOT NULL DEFAULT 'auto'
      CHECK(verification_status_override IN ('auto','verified','pending','failed')),
    catalog_source TEXT NOT NULL DEFAULT 'discovered'
      CHECK(catalog_source IN ('discovered','manual','mixed')),
    deleted_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shared_model_account_seen_trash (
    user_id INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    request_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(request_confirmed IN (0,1)),
    response_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(response_confirmed IN (0,1)),
    native_request_model TEXT,
    native_response_model TEXT,
    chat_transport_model TEXT,
    chat_response_model TEXT,
    chat_lock_request_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_request_confirmed IN (0,1)),
    chat_lock_response_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_response_confirmed IN (0,1)),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY(user_id, model_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shared_model_account_seen (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL REFERENCES shared_model_catalog(model_id) ON DELETE CASCADE,
    request_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(request_confirmed IN (0,1)),
    response_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(response_confirmed IN (0,1)),
    native_request_model TEXT,
    native_response_model TEXT,
    chat_transport_model TEXT,
    chat_response_model TEXT,
    chat_lock_request_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_request_confirmed IN (0,1)),
    chat_lock_response_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_response_confirmed IN (0,1)),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY(user_id, model_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS account_daily_checkins (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day_key TEXT NOT NULL,
    reward_days INTEGER NOT NULL DEFAULT 1 CHECK(reward_days >= 1),
    created_at TEXT NOT NULL,
    PRIMARY KEY(user_id, day_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS account_invite_codes (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS account_invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inviter_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    invitee_user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    invite_code TEXT NOT NULL,
    reward_days INTEGER NOT NULL DEFAULT 7 CHECK(reward_days >= 1),
    created_at TEXT NOT NULL,
    rewarded_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_user_sessions_token ON user_sessions(token_hash);
  CREATE INDEX IF NOT EXISTS idx_user_windows_seen ON user_window_leases(last_seen_at);
  CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id,purpose);
  CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id,expires_at);
  CREATE INDEX IF NOT EXISTS idx_orders_user ON membership_orders(user_id,created_at);
  `);

  function ensureColumn(table, column, definition) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (columns.some((item) => item.name === column)) return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    return true;
  }
  ensureColumn('users', 'email_verification_exempt', 'email_verification_exempt INTEGER NOT NULL DEFAULT 0 CHECK(email_verification_exempt IN (0,1))');
  ensureColumn('users', 'user_level', "user_level TEXT NOT NULL DEFAULT 'normal'");
  ensureColumn('shared_model_catalog', 'enabled', 'enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))');
  ensureColumn('shared_model_catalog', 'verification_status_override',
    "verification_status_override TEXT NOT NULL DEFAULT 'auto' CHECK(verification_status_override IN ('auto','verified','pending','failed'))");
  ensureColumn('shared_model_catalog', 'catalog_source',
    "catalog_source TEXT NOT NULL DEFAULT 'discovered' CHECK(catalog_source IN ('discovered','manual','mixed'))");
  ensureColumn('shared_model_catalog_trash', 'catalog_source',
    "catalog_source TEXT NOT NULL DEFAULT 'discovered' CHECK(catalog_source IN ('discovered','manual','mixed'))");
  ensureColumn('shared_model_catalog_trash', 'verification_status_override',
    "verification_status_override TEXT NOT NULL DEFAULT 'auto' CHECK(verification_status_override IN ('auto','verified','pending','failed'))");
  ensureColumn('shared_model_catalog', 'discovered_count', 'discovered_count INTEGER NOT NULL DEFAULT 0 CHECK(discovered_count >= 0)');
  ensureColumn('shared_model_catalog', 'native_request_model', 'native_request_model TEXT');
  ensureColumn('shared_model_catalog', 'native_response_model', 'native_response_model TEXT');
  ensureColumn('shared_model_catalog', 'chat_transport_model', 'chat_transport_model TEXT');
  ensureColumn('shared_model_catalog', 'chat_response_model', 'chat_response_model TEXT');
  ensureColumn('shared_model_catalog', 'chat_lock_verified_count', 'chat_lock_verified_count INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_verified_count >= 0)');
  const responseConfirmedAdded = ensureColumn(
    'shared_model_account_seen',
    'response_confirmed',
    'response_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(response_confirmed IN (0,1))',
  );
  ensureColumn('shared_model_account_seen', 'native_request_model', 'native_request_model TEXT');
  ensureColumn('shared_model_account_seen', 'native_response_model', 'native_response_model TEXT');
  ensureColumn('shared_model_account_seen', 'chat_transport_model', 'chat_transport_model TEXT');
  ensureColumn('shared_model_account_seen', 'chat_response_model', 'chat_response_model TEXT');
  ensureColumn('shared_model_account_seen', 'chat_lock_request_confirmed', 'chat_lock_request_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_request_confirmed IN (0,1))');
  ensureColumn('shared_model_account_seen', 'chat_lock_response_confirmed', 'chat_lock_response_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_response_confirmed IN (0,1))');
  // Completion is per stage, per account and per model. Unlike the server
  // shared-model eligibility flag, a completed unsuccessful Chat-lock test is
  // still history that does not need to be blindly repeated. Old rows default
  // to 0: never invent completion for tests run by earlier protocol versions.
  const nativeStageCompletionAdded = ensureColumn(
    'shared_model_account_seen',
    'native_stage_complete',
    'native_stage_complete INTEGER NOT NULL DEFAULT 0 CHECK(native_stage_complete IN (0,1))',
  );
  ensureColumn('shared_model_account_seen', 'chat_lock_stage_complete', 'chat_lock_stage_complete INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_stage_complete IN (0,1))');
  ensureColumn('shared_model_account_seen', 'last_chat_attempt_transport', 'last_chat_attempt_transport TEXT');
  ensureColumn('shared_model_account_seen', 'last_chat_attempt_response', 'last_chat_attempt_response TEXT');
  // The recycle bin is a representation of the same per-account verification
  // record, not an older reduced schema. A restored model must retain stage
  // completion and the exact negative Chat-lock attempt, or discovery restarts
  // already-finished work after restore.
  ensureColumn('shared_model_account_seen_trash', 'native_stage_complete', 'native_stage_complete INTEGER NOT NULL DEFAULT 0 CHECK(native_stage_complete IN (0,1))');
  ensureColumn('shared_model_account_seen_trash', 'chat_lock_stage_complete', 'chat_lock_stage_complete INTEGER NOT NULL DEFAULT 0 CHECK(chat_lock_stage_complete IN (0,1))');
  ensureColumn('shared_model_account_seen_trash', 'last_chat_attempt_transport', 'last_chat_attempt_transport TEXT');
  ensureColumn('shared_model_account_seen_trash', 'last_chat_attempt_response', 'last_chat_attempt_response TEXT');
  if (nativeStageCompletionAdded) {
    // One-time migration from historical native verification results. Only
    // account rows with both a confirmed request and completed response *plus*
    // an actual native transport ID are safe to reuse. Picker A additionally
    // requires an exposed served-model ID; Picker B's existing native-stage
    // contract accepts a completed response stream without one. Do not infer
    // any past negative Chat-lock completion (its attempted protocol was not
    // stored before v0.5.198).
    db.prepare(`UPDATE shared_model_account_seen SET native_stage_complete=1
      WHERE request_confirmed=1 AND response_confirmed=1 AND native_request_model LIKE 'gpt-%'
        AND EXISTS (
          SELECT 1 FROM shared_model_catalog c WHERE c.model_id=shared_model_account_seen.model_id
            AND (
              (c.picker_mode='A' AND shared_model_account_seen.native_response_model LIKE 'gpt-%')
              OR c.picker_mode='B'
            )
        )`).run();
  }
  db.prepare("UPDATE users SET user_level='normal' WHERE user_level NOT IN ('normal','deep','heavy') OR user_level IS NULL").run();
  db.prepare('UPDATE shared_model_catalog SET discovered_count=verified_count WHERE discovered_count=0 AND verified_count>0').run();
  db.prepare('INSERT OR IGNORE INTO shared_model_catalog_state(id,generation,updated_at) VALUES(1,0,?)').run(nowIso());
  if (responseConfirmedAdded) {
    // v0.5.174 and earlier counted request rewrite confirmation as model verification.
    // Reset that legacy counter: from v0.5.175 onward verified_count is derived only
    // from strict backend response confirmation.
    db.prepare(`UPDATE shared_model_catalog
      SET verified_count=(
        SELECT COUNT(*) FROM shared_model_account_seen s
        WHERE s.model_id=shared_model_catalog.model_id AND s.response_confirmed=1
      )`).run();
    db.prepare('UPDATE shared_model_catalog_state SET generation=generation+1,updated_at=? WHERE id=1').run(nowIso());
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_shared_model_account_seen_model ON shared_model_account_seen(model_id,last_seen_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_shared_model_account_seen_trash_model ON shared_model_account_seen_trash(model_id,last_seen_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_shared_model_catalog_trash_deleted ON shared_model_catalog_trash(deleted_at)');
  ensureColumn('memberships', 'plan_snapshot_json', "plan_snapshot_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn('membership_orders', 'plan_snapshot_json', "plan_snapshot_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn('membership_plans', 'original_price_cents', 'original_price_cents INTEGER NOT NULL DEFAULT 0 CHECK(original_price_cents >= 0)');
  ensureColumn('membership_plans', 'promo_price_cents', 'promo_price_cents INTEGER CHECK(promo_price_cents IS NULL OR promo_price_cents >= 0)');
  ensureColumn('membership_plans', 'promo_ends_at', 'promo_ends_at TEXT');
  db.prepare('UPDATE membership_plans SET original_price_cents=price_cents WHERE original_price_cents=0 AND price_cents>0').run();

  const insertPlan = db.prepare(`INSERT OR IGNORE INTO membership_plans
    (code,name,price_cents,duration_days,max_devices,max_windows,benefits_json,enabled,sort_order,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  for (const plan of DEFAULT_PLANS) {
    insertPlan.run(plan.code, plan.name, plan.priceCents, plan.durationDays, plan.maxDevices, plan.maxWindows,
      JSON.stringify(plan.benefits), 1, plan.sortOrder, nowIso());
  }
  // Legacy month/quarter/year products remain in the database only so historical
  // orders keep their foreign-key targets. They are no longer a public entitlement model.
  db.prepare("UPDATE membership_plans SET enabled=0 WHERE code IN ('monthly','quarterly','yearly')").run();
  const levelMigration = db.prepare("SELECT value FROM app_settings WHERE key='account_user_level_migration_v1'").get();
  if (!levelMigration) {
    const legacyRows = db.prepare(`SELECT m.user_id,m.expires_at,p.max_devices,p.max_windows
      FROM memberships m JOIN membership_plans p ON p.code=m.plan_code
      WHERE m.status='active' AND m.expires_at>? ORDER BY m.expires_at DESC`).all(nowIso());
    const migratedUsers = new Set();
    for (const row of legacyRows) {
      if (migratedUsers.has(row.user_id)) continue;
      migratedUsers.add(row.user_id);
      const level = Number(row.max_devices) >= 5 || Number(row.max_windows) >= 5 ? 'heavy' : 'deep';
      const user = db.prepare('SELECT free_expires_at FROM users WHERE id=?').get(row.user_id);
      const currentExpiry = Date.parse(user?.free_expires_at || '') || 0;
      const legacyExpiry = Date.parse(row.expires_at || '') || 0;
      db.prepare('UPDATE users SET user_level=?,free_expires_at=?,updated_at=? WHERE id=?')
        .run(level, legacyExpiry > currentExpiry ? row.expires_at : user?.free_expires_at, nowIso(), row.user_id);
    }
    db.prepare(`INSERT INTO app_settings(key,value,updated_at) VALUES('account_user_level_migration_v1','1',?)
      ON CONFLICT(key) DO UPDATE SET value='1',updated_at=excluded.updated_at`).run(nowIso());
  }
  const insertPayment = db.prepare(`INSERT OR IGNORE INTO payment_methods(code,name,enabled,pay_url,instructions,updated_at) VALUES(?,?,?,?,?,?)`);
  insertPayment.run('wechat', '微信支付 / WeChat Pay', 0, '', '', nowIso());
  insertPayment.run('alipay', '支付宝 / Alipay', 0, '', '', nowIso());

  function planSnapshotFromRow(plan) {
    let benefits = [];
    try { benefits = Array.isArray(plan?.benefits) ? plan.benefits : JSON.parse(plan?.benefits_json || '[]'); } catch {}
    return {
      code: String(plan?.code || plan?.plan_code || ''),
      name: String(plan?.name || ''),
      priceCents: clampInt(plan?.price_cents ?? plan?.priceCents, 0, 100000000, 0),
      durationDays: clampInt(plan?.duration_days ?? plan?.durationDays, 1, 3650, 1),
      maxDevices: clampInt(plan?.max_devices ?? plan?.maxDevices, 1, 1000, 1),
      maxWindows: clampInt(plan?.max_windows ?? plan?.maxWindows, 1, 1000, 1),
      benefits: benefits.map((item) => String(item).slice(0, 160)).slice(0, 20),
    };
  }
  function normalizePlanSnapshot(value, fallback) {
    let parsed = value;
    if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed || '{}'); } catch { parsed = null; } }
    if (!parsed || typeof parsed !== 'object' || !parsed.code || !parsed.name) return planSnapshotFromRow(fallback);
    return planSnapshotFromRow({
      code: parsed.code, name: parsed.name, priceCents: parsed.priceCents, durationDays: parsed.durationDays,
      maxDevices: parsed.maxDevices, maxWindows: parsed.maxWindows, benefits: parsed.benefits,
    });
  }
  function freezeLegacyPlanSnapshots() {
    const memberships = db.prepare(`SELECT m.id,m.plan_code,m.plan_snapshot_json,p.* FROM memberships m JOIN membership_plans p ON p.code=m.plan_code`).all();
    const saveMembership = db.prepare('UPDATE memberships SET plan_snapshot_json=? WHERE id=?');
    for (const row of memberships) {
      let parsed = null;
      try { parsed = JSON.parse(row.plan_snapshot_json || '{}'); } catch {}
      if (!parsed?.code) saveMembership.run(JSON.stringify(planSnapshotFromRow(row)), row.id);
    }
    const orders = db.prepare(`SELECT o.id,o.plan_code,o.plan_snapshot_json,p.* FROM membership_orders o JOIN membership_plans p ON p.code=o.plan_code`).all();
    const saveOrder = db.prepare('UPDATE membership_orders SET plan_snapshot_json=? WHERE id=?');
    for (const row of orders) {
      let parsed = null;
      try { parsed = JSON.parse(row.plan_snapshot_json || '{}'); } catch {}
      if (!parsed?.code) saveOrder.run(JSON.stringify(planSnapshotFromRow(row)), row.id);
    }
  }
  freezeLegacyPlanSnapshots();

  const CONFIG_KEY = createHmac('sha256', secret).update('gptlock-account-secure-settings:v1').digest();
  const CODE_KEY = createHmac('sha256', secret).update('gptlock-account-email-code:v1').digest();
  const rate = new Map();
  const LOGIN_MAX = Math.max(3, Number(env.GPTLOCK_ACCOUNT_LOGIN_MAX_ATTEMPTS || 10));
  const LOGIN_WINDOW_MS = Math.max(60_000, Number(env.GPTLOCK_ACCOUNT_LOGIN_WINDOW_MS || 15 * 60 * 1000));
  const LOGIN_IP_MAX = Math.max(LOGIN_MAX, Number(env.GPTLOCK_ACCOUNT_LOGIN_IP_MAX_ATTEMPTS || 30));
  const EMAIL_MAX = Math.max(2, Number(env.GPTLOCK_ACCOUNT_EMAIL_MAX_ATTEMPTS || 5));
  const EMAIL_WINDOW_MS = Math.max(60_000, Number(env.GPTLOCK_ACCOUNT_EMAIL_WINDOW_MS || 10 * 60 * 1000));
  const EMAIL_IP_MAX = Math.max(EMAIL_MAX, Number(env.GPTLOCK_ACCOUNT_EMAIL_IP_MAX_ATTEMPTS || 15));
  const EMAIL_CODE_TTL_MINUTES = Math.max(5, Number(env.GPTLOCK_ACCOUNT_EMAIL_CODE_TTL_MINUTES || 15));
  const EMAIL_CODE_MAX_ATTEMPTS = Math.max(3, Number(env.GPTLOCK_ACCOUNT_EMAIL_CODE_MAX_ATTEMPTS || 6));
  const TEST_EMAIL_MODE = env.GPTLOCK_ACCOUNT_EMAIL_TEST_MODE === '1';
  const testOutbox = TEST_EMAIL_MODE ? [] : null;
  const dummyPasswordHashPromise = encodePassword(randomBytes(24).toString('base64url'));

  function getSetting(key, fallback = '') {
    const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
    return row ? row.value : fallback;
  }
  function setSetting(key, value) {
    db.prepare(`INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(key, String(value), nowIso());
  }
  function getIntSetting(key, fallback, min, max) {
    return clampInt(getSetting(key, String(fallback)), min, max, fallback);
  }
  function encryptSetting(value, keyName) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', CONFIG_KEY, iv);
    cipher.setAAD(Buffer.from(`gptlock-account-setting:v1:${keyName}`));
    const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ciphertext.toString('base64url')}`;
  }
  function decryptSetting(value, keyName) {
    if (!value) return '';
    try {
      const [version, ivText, tagText, dataText] = String(value).split('.');
      if (version !== 'v1') return '';
      const decipher = createDecipheriv('aes-256-gcm', CONFIG_KEY, Buffer.from(ivText, 'base64url'));
      decipher.setAAD(Buffer.from(`gptlock-account-setting:v1:${keyName}`));
      decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64url')), decipher.final()]).toString('utf8');
    } catch { return ''; }
  }
  function setSecureSetting(key, value) {
    if (!value) {
      db.prepare('DELETE FROM secure_settings WHERE key=?').run(key);
      return;
    }
    db.prepare(`INSERT INTO secure_settings(key,ciphertext,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET ciphertext=excluded.ciphertext,updated_at=excluded.updated_at`)
      .run(key, encryptSetting(value, key), nowIso());
  }
  function getSecureSetting(key) {
    const row = db.prepare('SELECT ciphertext FROM secure_settings WHERE key=?').get(key);
    return row ? decryptSetting(row.ciphertext, key) : '';
  }

  function normalizeSharedModelId(value) {
    const model = String(value || '').trim().toLowerCase();
    return /^[a-z0-9._:-]{1,128}$/.test(model) && model !== 'auto' ? model : null;
  }
  function sharedModelCatalogGeneration() {
    const row = db.prepare('SELECT generation FROM shared_model_catalog_state WHERE id=1').get();
    return Math.max(0, Number(row?.generation || 0));
  }
  function bumpSharedModelCatalogGeneration() {
    const stamp = nowIso();
    db.prepare('UPDATE shared_model_catalog_state SET generation=generation+1,updated_at=? WHERE id=1').run(stamp);
    return sharedModelCatalogGeneration();
  }
  function sharedModelCatalog({ includeDisabled = false, clientEligibleOnly = false } = {}) {
    const filters = [];
    if (!includeDisabled) filters.push('c.enabled=1');
    // Administrative enablement alone determines whether the model is
    // published as a lock choice; verification evidence remains diagnostic.
    if (clientEligibleOnly) filters.push('c.enabled=1');
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    return db.prepare(`SELECT
        c.model_id,c.display_name,c.picker_mode,c.enabled,c.verification_status_override,c.catalog_source,c.discovered_count,c.verified_count,c.chat_lock_verified_count,
        c.native_request_model,c.native_response_model,c.chat_transport_model,c.chat_response_model,
        c.first_seen_at,c.last_seen_at,
        (SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=c.model_id) AS account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=c.model_id AND s.request_confirmed=1) AS request_confirmed_account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=c.model_id AND s.response_confirmed=1) AS verified_account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=c.model_id AND s.chat_lock_request_confirmed=1) AS chat_lock_request_confirmed_account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=c.model_id AND s.chat_lock_response_confirmed=1) AS chat_lock_verified_account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen s
          WHERE s.model_id=c.model_id
            AND s.request_confirmed=1
            AND s.response_confirmed=1
            AND s.chat_lock_request_confirmed=1
            AND s.chat_lock_response_confirmed=1) AS client_eligible_account_count
      FROM shared_model_catalog c ${where}
      ORDER BY c.enabled DESC,c.chat_lock_verified_count DESC,c.verified_count DESC,c.discovered_count DESC,c.last_seen_at DESC,c.model_id ASC LIMIT 256`).all()
      .map((row) => ({
        model: row.model_id,
        label: row.display_name || row.model_id,
        pickerMode: row.picker_mode || null,
        nativeRequestModel: row.native_request_model || null,
        nativeResponseModel: row.native_response_model || null,
        chatTransportModel: row.chat_transport_model || null,
        chatResponseModel: row.chat_response_model || null,
        enabled: Boolean(row.enabled),
        discoveredCount: Number(row.discovered_count || 0),
        verifiedCount: Number(row.verified_count || 0),
        chatLockVerifiedCount: Number(row.chat_lock_verified_count || 0),
        accountCount: Number(row.account_count || 0),
        requestConfirmedAccountCount: Number(row.request_confirmed_account_count || 0),
        verifiedAccountCount: Number(row.verified_account_count || 0),
        chatLockRequestConfirmedAccountCount: Number(row.chat_lock_request_confirmed_account_count || 0),
        chatLockVerifiedAccountCount: Number(row.chat_lock_verified_account_count || 0),
        clientEligibleAccountCount: Number(row.client_eligible_account_count || 0),
        clientEligible: Number(row.discovered_count || 0) > 0
          && Number(row.client_eligible_account_count || 0) > 0,
        // Manual status is an administrative annotation, never fabricated
        // account proof or a second gate on the front-end lockable catalog.
        verificationStatusOverride: row.verification_status_override || 'auto',
        catalogSource: row.catalog_source || 'discovered',
        verificationStatus: row.verification_status_override !== 'auto'
          ? row.verification_status_override
          : (Number(row.client_eligible_account_count || 0) > 0 ? 'verified' : 'pending'),
        verificationStatusSource: row.verification_status_override !== 'auto' ? 'manual' : 'automatic',
        lockSelectable: Boolean(row.enabled),
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
      }));
  }

  function sharedModelCatalogTrash() {
    return db.prepare(`SELECT
        c.model_id,c.display_name,c.picker_mode,c.enabled,c.verification_status_override,c.catalog_source,c.discovered_count,c.verified_count,c.chat_lock_verified_count,
        c.native_request_model,c.native_response_model,c.chat_transport_model,c.chat_response_model,
        c.first_seen_at,c.last_seen_at,c.deleted_at,
        (SELECT COUNT(*) FROM shared_model_account_seen_trash s WHERE s.model_id=c.model_id) AS account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen_trash s WHERE s.model_id=c.model_id AND s.request_confirmed=1) AS request_confirmed_account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen_trash s WHERE s.model_id=c.model_id AND s.response_confirmed=1) AS verified_account_count,
        (SELECT COUNT(*) FROM shared_model_account_seen_trash s WHERE s.model_id=c.model_id AND s.chat_lock_response_confirmed=1) AS chat_lock_verified_account_count
      FROM shared_model_catalog_trash c
      ORDER BY c.deleted_at DESC,c.model_id ASC LIMIT 256`).all()
      .map((row) => ({
        model: row.model_id,
        label: row.display_name || row.model_id,
        pickerMode: row.picker_mode || null,
        nativeRequestModel: row.native_request_model || null,
        nativeResponseModel: row.native_response_model || null,
        chatTransportModel: row.chat_transport_model || null,
        chatResponseModel: row.chat_response_model || null,
        enabled: Boolean(row.enabled),
        discoveredCount: Number(row.discovered_count || 0),
        verifiedCount: Number(row.verified_count || 0),
        chatLockVerifiedCount: Number(row.chat_lock_verified_count || 0),
        accountCount: Number(row.account_count || 0),
        requestConfirmedAccountCount: Number(row.request_confirmed_account_count || 0),
        verifiedAccountCount: Number(row.verified_account_count || 0),
        chatLockVerifiedAccountCount: Number(row.chat_lock_verified_account_count || 0),
        verificationStatusOverride: row.verification_status_override || 'auto',
        catalogSource: row.catalog_source || 'discovered',
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        deletedAt: row.deleted_at,
      }));
  }

  function accountModelVerificationLedger(userId) {
    return db.prepare(`SELECT
      s.model_id,s.request_confirmed,s.response_confirmed,s.native_request_model,s.native_response_model,
      s.chat_lock_request_confirmed,s.chat_lock_response_confirmed,s.chat_transport_model,s.chat_response_model,
      s.native_stage_complete,s.chat_lock_stage_complete,
      s.last_chat_attempt_transport,s.last_chat_attempt_response,
      s.last_seen_at,c.picker_mode
      FROM shared_model_account_seen s
      INNER JOIN shared_model_catalog c ON c.model_id=s.model_id
      WHERE s.user_id=? AND c.enabled=1
      ORDER BY s.last_seen_at DESC,s.model_id ASC LIMIT 256`).all(Number(userId))
      .map((item) => ({
        model: item.model_id,
        pickerMode: item.picker_mode || null,
        nativeStageComplete: item.native_stage_complete === 1,
        chatLockStageComplete: item.chat_lock_stage_complete === 1,
        requestConfirmed: item.request_confirmed === 1,
        responseConfirmed: item.response_confirmed === 1,
        nativeRequestModel: item.native_request_model || null,
        nativeResponseModel: item.native_response_model || null,
        chatLockRequestConfirmed: item.chat_lock_request_confirmed === 1,
        chatLockResponseConfirmed: item.chat_lock_response_confirmed === 1,
        chatTransportModel: item.chat_transport_model || null,
        chatResponseModel: item.chat_response_model || null,
        chatAttemptTransport: item.last_chat_attempt_transport || null,
        chatAttemptResponseModel: item.last_chat_attempt_response || null,
        lastSeenAt: item.last_seen_at,
      }));
  }

  function mergeSharedModelCatalog(inputModels, userId) {
    const now = nowIso();
    const rows = Array.isArray(inputModels) ? inputModels.slice(0, 128) : [];
    const select = db.prepare('SELECT * FROM shared_model_catalog WHERE model_id=?');
    const insert = db.prepare(`INSERT INTO shared_model_catalog
      (model_id,display_name,picker_mode,native_request_model,native_response_model,chat_transport_model,chat_response_model,
       verified_count,chat_lock_verified_count,first_seen_at,last_seen_at,enabled,discovered_count)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1,1)`);
    const update = db.prepare(`UPDATE shared_model_catalog SET
      display_name=?,picker_mode=?,
      native_request_model=COALESCE(?,native_request_model),
      native_response_model=COALESCE(?,native_response_model),
      chat_transport_model=COALESCE(?,chat_transport_model),
      chat_response_model=COALESCE(?,chat_response_model),
      discovered_count=discovered_count+1,last_seen_at=?,
      catalog_source=CASE WHEN catalog_source='manual' THEN 'mixed' ELSE catalog_source END
      WHERE model_id=?`);
    const seenSelect = db.prepare(`SELECT
      request_confirmed,response_confirmed,chat_lock_request_confirmed,chat_lock_response_confirmed,
      native_stage_complete,chat_lock_stage_complete
      FROM shared_model_account_seen WHERE user_id=? AND model_id=?`);
    const seen = db.prepare(`INSERT INTO shared_model_account_seen(
        user_id,model_id,request_confirmed,response_confirmed,
        native_request_model,native_response_model,chat_transport_model,chat_response_model,
        chat_lock_request_confirmed,chat_lock_response_confirmed,native_stage_complete,chat_lock_stage_complete,
        last_chat_attempt_transport,last_chat_attempt_response,first_seen_at,last_seen_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id,model_id) DO UPDATE SET
        request_confirmed=MAX(shared_model_account_seen.request_confirmed,excluded.request_confirmed),
        response_confirmed=MAX(shared_model_account_seen.response_confirmed,excluded.response_confirmed),
        native_request_model=COALESCE(excluded.native_request_model,shared_model_account_seen.native_request_model),
        native_response_model=COALESCE(excluded.native_response_model,shared_model_account_seen.native_response_model),
        native_stage_complete=MAX(shared_model_account_seen.native_stage_complete,excluded.native_stage_complete),
        chat_lock_stage_complete=MAX(shared_model_account_seen.chat_lock_stage_complete,excluded.chat_lock_stage_complete),
        last_chat_attempt_transport=CASE WHEN excluded.chat_lock_stage_complete=1
          THEN excluded.last_chat_attempt_transport ELSE shared_model_account_seen.last_chat_attempt_transport END,
        last_chat_attempt_response=CASE WHEN excluded.chat_lock_stage_complete=1
          THEN excluded.last_chat_attempt_response ELSE shared_model_account_seen.last_chat_attempt_response END,
        chat_transport_model=CASE WHEN excluded.chat_lock_stage_complete=1
          THEN excluded.chat_transport_model ELSE shared_model_account_seen.chat_transport_model END,
        chat_response_model=CASE WHEN excluded.chat_lock_stage_complete=1
          THEN excluded.chat_response_model ELSE shared_model_account_seen.chat_response_model END,
        chat_lock_request_confirmed=CASE WHEN excluded.chat_lock_stage_complete=1
          THEN excluded.chat_lock_request_confirmed ELSE shared_model_account_seen.chat_lock_request_confirmed END,
        chat_lock_response_confirmed=CASE WHEN excluded.chat_lock_stage_complete=1
          THEN excluded.chat_lock_response_confirmed ELSE shared_model_account_seen.chat_lock_response_confirmed END,
        last_seen_at=excluded.last_seen_at`);
    const recomputeCounts = db.prepare(`UPDATE shared_model_catalog SET
      verified_count=(SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=? AND s.response_confirmed=1),
      chat_lock_verified_count=(SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=? AND s.chat_lock_response_confirmed=1)
      WHERE model_id=?`);

    const clearUnprovenChatTransport = db.prepare(`UPDATE shared_model_catalog SET
      chat_transport_model=NULL,
      chat_response_model=NULL
      WHERE model_id=? AND chat_lock_verified_count=0`);

    let accepted = 0;
    let verifiedAccepted = 0;
    let chatLockVerifiedAccepted = 0;
    let catalogChanged = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of rows) {
        const model = normalizeSharedModelId(item?.model || item?.rawId);
        if (!model) continue;
        const label = String(item?.label || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        const pickerMode = ['A', 'B'].includes(item?.pickerMode) ? item.pickerMode : null;
        const requestConfirmed = item?.requestConfirmed === true;
        const responseConfirmed = item?.nativeResponseConfirmed === true || item?.responseConfirmed === true;
        const nativeStageComplete = item?.nativeStageComplete === true;
        const chatLockStageComplete = item?.chatLockStageComplete === true;
        const chatLockRequestConfirmed = item?.chatLockRequestConfirmed === true;
        const chatLockResponseConfirmed = item?.chatLockResponseConfirmed === true || item?.chatLockSupported === true;
        const nativeRequestModel = normalizeSharedModelId(item?.nativeRequestModel);
        const nativeResponseModel = normalizeSharedModelId(item?.nativeResponseModel);
        const chatAttemptTransport = chatLockStageComplete
          ? normalizeSharedModelId(item?.chatAttemptTransport || item?.chatTransportModel)
          : null;
        const chatAttemptResponseModel = chatLockStageComplete
          ? normalizeSharedModelId(item?.chatAttemptResponseModel || item?.chatResponseModel)
          : null;
        const chatTransportModel = chatLockResponseConfirmed
          ? normalizeSharedModelId(item?.chatTransportModel)
          : null;
        const chatResponseModel = chatLockResponseConfirmed
          ? normalizeSharedModelId(item?.chatResponseModel)
          : null;
        const current = select.get(model);
        const seenBefore = seenSelect.get(Number(userId), model);

        if (!current) {
          insert.run(
            model,label,pickerMode,nativeRequestModel,nativeResponseModel,chatTransportModel,chatResponseModel,
            0,0,now,now,
          );
          catalogChanged = true;
        } else {
          const preserveManualMetadata = ['manual', 'mixed'].includes(current.catalog_source);
          const nextLabel = preserveManualMetadata ? current.display_name : (label || current.display_name || '');
          const nextPickerMode = preserveManualMetadata ? (current.picker_mode || null) : (pickerMode || current.picker_mode || null);
          if (current.catalog_source === 'manual') catalogChanged = true;
          if (
            nextLabel !== current.display_name
            || nextPickerMode !== (current.picker_mode || null)
            || (nativeRequestModel && nativeRequestModel !== current.native_request_model)
            || (nativeResponseModel && nativeResponseModel !== current.native_response_model)
            || (chatTransportModel && chatTransportModel !== current.chat_transport_model)
            || (chatResponseModel && chatResponseModel !== current.chat_response_model)
          ) catalogChanged = true;
          update.run(
            nextLabel,nextPickerMode,nativeRequestModel,nativeResponseModel,chatTransportModel,chatResponseModel,now,model,
          );
        }

        seen.run(
          Number(userId),model,requestConfirmed ? 1 : 0,responseConfirmed ? 1 : 0,
          nativeRequestModel,nativeResponseModel,chatTransportModel,chatResponseModel,
          chatLockRequestConfirmed ? 1 : 0,chatLockResponseConfirmed ? 1 : 0,
          nativeStageComplete ? 1 : 0,chatLockStageComplete ? 1 : 0,
          chatAttemptTransport,chatAttemptResponseModel,now,now,
        );
        recomputeCounts.run(model,model,model);
        clearUnprovenChatTransport.run(model);

        if (
          (!seenBefore?.request_confirmed && requestConfirmed)
          || (!seenBefore?.response_confirmed && responseConfirmed)
          || (nativeStageComplete && !seenBefore?.native_stage_complete)
          || (chatLockStageComplete && !seenBefore?.chat_lock_stage_complete)
          || (chatLockStageComplete && Boolean(seenBefore?.chat_lock_request_confirmed) !== chatLockRequestConfirmed)
          || (chatLockStageComplete && Boolean(seenBefore?.chat_lock_response_confirmed) !== chatLockResponseConfirmed)
        ) catalogChanged = true;
        accepted += 1;
        if (responseConfirmed) verifiedAccepted += 1;
        if (chatLockResponseConfirmed) chatLockVerifiedAccepted += 1;
      }
      if (catalogChanged) bumpSharedModelCatalogGeneration();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return {
      accepted,
      verifiedAccepted,
      chatLockVerifiedAccepted,
      generation: sharedModelCatalogGeneration(),
      models: sharedModelCatalog({ clientEligibleOnly: true }),
    };
  }
  function updateSharedModelCatalog(modelValue, input = {}) {
    const model = normalizeSharedModelId(modelValue);
    if (!model) fail(400, 'INVALID_MODEL', '模型 ID 无效');
    const current = db.prepare('SELECT * FROM shared_model_catalog WHERE model_id=?').get(model);
    if (!current) fail(404, 'MODEL_NOT_FOUND', '模型不存在');
    const label = input.label === undefined
      ? current.display_name
      : String(input.label || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const pickerMode = input.pickerMode === undefined
      ? (current.picker_mode || null)
      : (['A', 'B'].includes(input.pickerMode) ? input.pickerMode : null);
    const enabled = input.enabled === undefined ? Boolean(current.enabled) : input.enabled !== false;
    const verificationStatusOverride = input.verificationStatusOverride === undefined
      ? (current.verification_status_override || 'auto')
      : input.verificationStatusOverride;
    if (typeof verificationStatusOverride !== 'string'
      || !['auto', 'verified', 'pending', 'failed'].includes(verificationStatusOverride)) {
      fail(400, 'INVALID_MODEL_VERIFICATION_STATUS', '模型验证状态必须为自动、人工已验证、待验证或验证失败');
    }
    const changed = label !== current.display_name
      || pickerMode !== (current.picker_mode || null)
      || Number(enabled) !== Number(current.enabled)
      || verificationStatusOverride !== (current.verification_status_override || 'auto');
    if (changed) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE shared_model_catalog SET display_name=?,picker_mode=?,enabled=?,verification_status_override=? WHERE model_id=?')
          .run(label, pickerMode, enabled ? 1 : 0, verificationStatusOverride, model);
        bumpSharedModelCatalogGeneration();
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    }
    return {
      generation: sharedModelCatalogGeneration(),
      models: sharedModelCatalog({ includeDisabled: true }),
      trash: sharedModelCatalogTrash(),
    };
  }

  function createManualSharedModelCatalog(input = {}) {
    const model = normalizeSharedModelId(input.model);
    if (!model) fail(400, 'INVALID_MODEL', '模型 ID 只能包含字母、数字、点、下划线、冒号或连字符，且不能为 auto');
    const rawLabel = String(input.label ?? '').replace(/\s+/g, ' ').trim();
    if (rawLabel.length > 120) fail(400, 'INVALID_MODEL_LABEL', '显示名称不能超过 120 个字符');
    const label = rawLabel || model;
    const pickerMode = input.pickerMode === undefined || input.pickerMode === '' || input.pickerMode === null
      ? null
      : input.pickerMode;
    if (pickerMode !== null && !['A', 'B'].includes(pickerMode)) {
      fail(400, 'INVALID_PICKER_MODE', 'Picker 必须选择 A、B 或不指定');
    }
    const enabled = input.enabled !== false;
    const stamp = nowIso();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 FROM shared_model_catalog WHERE model_id=?').get(model)) {
        fail(409, 'MODEL_ALREADY_EXISTS', '该模型已存在于活动目录');
      }
      if (db.prepare('SELECT 1 FROM shared_model_catalog_trash WHERE model_id=?').get(model)) {
        fail(409, 'MODEL_IN_TRASH', '该模型已在回收站，请先还原后再编辑');
      }
      db.prepare(`INSERT INTO shared_model_catalog(
        model_id,display_name,picker_mode,first_seen_at,last_seen_at,enabled,discovered_count,catalog_source
      ) VALUES(?,?,?,?,?,?,0,'manual')`).run(model,label,pickerMode,stamp,stamp,enabled?1:0);
      bumpSharedModelCatalogGeneration();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return {
      model,
      generation: sharedModelCatalogGeneration(),
      models: sharedModelCatalog({ includeDisabled: true }),
      trash: sharedModelCatalogTrash(),
    };
  }
  function normalizeSharedModelList(values) {
    const raw = Array.isArray(values) ? values : [values];
    return [...new Set(raw.slice(0, 256).map(normalizeSharedModelId).filter(Boolean))];
  }

  function deleteSharedModelCatalogBatch(modelValues) {
    const models = normalizeSharedModelList(modelValues);
    if (!models.length) fail(400, 'INVALID_MODELS', '请选择至少一个有效模型');
    const selectCatalog = db.prepare('SELECT * FROM shared_model_catalog WHERE model_id=?');
    const selectEvidence = db.prepare('SELECT * FROM shared_model_account_seen WHERE model_id=? ORDER BY user_id');
    const saveTrash = db.prepare(`INSERT INTO shared_model_catalog_trash(
        model_id,display_name,picker_mode,native_request_model,native_response_model,chat_transport_model,chat_response_model,
        verified_count,chat_lock_verified_count,first_seen_at,last_seen_at,enabled,discovered_count,verification_status_override,catalog_source,deleted_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(model_id) DO UPDATE SET
        display_name=excluded.display_name,picker_mode=excluded.picker_mode,
        native_request_model=excluded.native_request_model,native_response_model=excluded.native_response_model,
        chat_transport_model=excluded.chat_transport_model,chat_response_model=excluded.chat_response_model,
        verified_count=excluded.verified_count,chat_lock_verified_count=excluded.chat_lock_verified_count,
        first_seen_at=excluded.first_seen_at,last_seen_at=excluded.last_seen_at,enabled=excluded.enabled,
        discovered_count=excluded.discovered_count,
        verification_status_override=excluded.verification_status_override,
        catalog_source=excluded.catalog_source,
        deleted_at=excluded.deleted_at`);
    const clearTrashEvidence = db.prepare('DELETE FROM shared_model_account_seen_trash WHERE model_id=?');
    const saveTrashEvidence = db.prepare(`INSERT OR REPLACE INTO shared_model_account_seen_trash(
        user_id,model_id,request_confirmed,response_confirmed,native_request_model,native_response_model,
        chat_transport_model,chat_response_model,chat_lock_request_confirmed,chat_lock_response_confirmed,
        native_stage_complete,chat_lock_stage_complete,last_chat_attempt_transport,last_chat_attempt_response,
        first_seen_at,last_seen_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const deleteActive = db.prepare('DELETE FROM shared_model_catalog WHERE model_id=?');
    const deleted = [];
    const missing = [];
    const deletedAt = nowIso();

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const model of models) {
        const current = selectCatalog.get(model);
        if (!current) { missing.push(model); continue; }
        saveTrash.run(
          current.model_id,current.display_name,current.picker_mode,current.native_request_model,current.native_response_model,
          current.chat_transport_model,current.chat_response_model,current.verified_count,current.chat_lock_verified_count,
          current.first_seen_at,current.last_seen_at,current.enabled,current.discovered_count,
          current.verification_status_override || 'auto',current.catalog_source || 'discovered',deletedAt,
        );
        clearTrashEvidence.run(model);
        for (const row of selectEvidence.all(model)) {
          saveTrashEvidence.run(
            row.user_id,row.model_id,row.request_confirmed,row.response_confirmed,row.native_request_model,row.native_response_model,
            row.chat_transport_model,row.chat_response_model,row.chat_lock_request_confirmed,row.chat_lock_response_confirmed,
            row.native_stage_complete,row.chat_lock_stage_complete,row.last_chat_attempt_transport,row.last_chat_attempt_response,
            row.first_seen_at,row.last_seen_at,
          );
        }
        deleteActive.run(model);
        deleted.push(model);
      }
      if (deleted.length) bumpSharedModelCatalogGeneration();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return {
      deleted, missing,
      generation: sharedModelCatalogGeneration(),
      models: sharedModelCatalog({ includeDisabled: true }),
      trash: sharedModelCatalogTrash(),
    };
  }

  function deleteSharedModelCatalog(modelValue) {
    const result = deleteSharedModelCatalogBatch([modelValue]);
    if (!result.deleted.length) fail(404, 'MODEL_NOT_FOUND', '模型不存在');
    return result;
  }

  function restoreSharedModelCatalogBatch(modelValues) {
    const models = normalizeSharedModelList(modelValues);
    if (!models.length) fail(400, 'INVALID_MODELS', '请选择至少一个有效模型');
    const selectTrash = db.prepare('SELECT * FROM shared_model_catalog_trash WHERE model_id=?');
    const selectActive = db.prepare('SELECT model_id FROM shared_model_catalog WHERE model_id=?');
    const selectTrashEvidence = db.prepare('SELECT * FROM shared_model_account_seen_trash WHERE model_id=? ORDER BY user_id');
    const userExists = db.prepare('SELECT id FROM users WHERE id=?');
    const restoreCatalog = db.prepare(`INSERT INTO shared_model_catalog(
        model_id,display_name,picker_mode,native_request_model,native_response_model,chat_transport_model,chat_response_model,
        verified_count,chat_lock_verified_count,first_seen_at,last_seen_at,enabled,discovered_count,verification_status_override,catalog_source
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const restoreEvidence = db.prepare(`INSERT OR REPLACE INTO shared_model_account_seen(
        user_id,model_id,request_confirmed,response_confirmed,native_request_model,native_response_model,
        chat_transport_model,chat_response_model,chat_lock_request_confirmed,chat_lock_response_confirmed,
        native_stage_complete,chat_lock_stage_complete,last_chat_attempt_transport,last_chat_attempt_response,
        first_seen_at,last_seen_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const recomputeCounts = db.prepare(`UPDATE shared_model_catalog SET
      verified_count=(SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=? AND s.response_confirmed=1),
      chat_lock_verified_count=(SELECT COUNT(*) FROM shared_model_account_seen s WHERE s.model_id=? AND s.chat_lock_response_confirmed=1)
      WHERE model_id=?`);
    const deleteTrashEvidence = db.prepare('DELETE FROM shared_model_account_seen_trash WHERE model_id=?');
    const deleteTrash = db.prepare('DELETE FROM shared_model_catalog_trash WHERE model_id=?');
    const restored = [];
    const missing = [];
    const skippedActive = [];

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const model of models) {
        const trash = selectTrash.get(model);
        if (!trash) { missing.push(model); continue; }
        if (selectActive.get(model)) { skippedActive.push(model); continue; }
        restoreCatalog.run(
          trash.model_id,trash.display_name,trash.picker_mode,trash.native_request_model,trash.native_response_model,
          trash.chat_transport_model,trash.chat_response_model,trash.verified_count,trash.chat_lock_verified_count,
          trash.first_seen_at,trash.last_seen_at,trash.enabled,trash.discovered_count,
          trash.verification_status_override || 'auto',trash.catalog_source || 'discovered',
        );
        for (const row of selectTrashEvidence.all(model)) {
          if (!userExists.get(row.user_id)) continue;
          restoreEvidence.run(
            row.user_id,row.model_id,row.request_confirmed,row.response_confirmed,row.native_request_model,row.native_response_model,
            row.chat_transport_model,row.chat_response_model,row.chat_lock_request_confirmed,row.chat_lock_response_confirmed,
            row.native_stage_complete,row.chat_lock_stage_complete,row.last_chat_attempt_transport,row.last_chat_attempt_response,
            row.first_seen_at,row.last_seen_at,
          );
        }
        recomputeCounts.run(model,model,model);
        deleteTrashEvidence.run(model);
        deleteTrash.run(model);
        restored.push(model);
      }
      if (restored.length) bumpSharedModelCatalogGeneration();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return {
      restored, missing, skippedActive,
      generation: sharedModelCatalogGeneration(),
      models: sharedModelCatalog({ includeDisabled: true }),
      trash: sharedModelCatalogTrash(),
    };
  }

  function audit(event, userId = null, detail = {}) {
    const sanitized = {};
    for (const [key, value] of Object.entries(detail || {})) {
      if (/password|token|code|secret/i.test(key)) continue;
      sanitized[key] = value;
    }
    db.prepare('INSERT INTO account_audit_log(event,user_id,detail,created_at) VALUES(?,?,?,?)')
      .run(event, userId, JSON.stringify(sanitized).slice(0, 4000), nowIso());
  }

  function replyError(res, status, code, message, headers = {}, details = null) {
    const error = { code, message };
    if (details && typeof details === 'object') error.details = details;
    json(res, status, { ok: false, error }, headers);
  }
  function fail(status, code, message, details = null) { throw new AccountError(status, code, message, details); }

  function extensionAllowed(req, extensionId) {
    const claimed = String(extensionId || '').trim().toLowerCase();
    if (!allowedExtensionIds.has(claimed)) return false;
    const origin = String(req.headers.origin || '');
    if (!origin) return true;
    const originId = extensionIdFromOrigin(origin);
    return Boolean(originId && originId === claimed && allowedExtensionIds.has(originId));
  }

  function rateKey(scope, req, subject = '') {
    const suffix = subject ? `:${sha256(subject).slice(0, 24)}` : '';
    return `${scope}:${clientIp(req)}${suffix}`;
  }
  function rateCheck(scope, req, max, windowMs, subject = '') {
    const key = rateKey(scope, req, subject);
    const now = Date.now();
    const row = rate.get(key);
    if (!row || row.resetAt <= now) {
      if (row) rate.delete(key);
      return { key, count: 0, resetAt: now + windowMs };
    }
    if (row.count >= max) fail(429, 'RATE_LIMITED', '操作过于频繁，请稍后再试 / Too many attempts');
    return { key, ...row };
  }
  function rateFailure(scope, req, max, windowMs, subject = '') {
    const row = rateCheck(scope, req, max, windowMs, subject);
    rate.set(row.key, { count: row.count + 1, resetAt: row.resetAt });
    if (rate.size > 8192) {
      const now = Date.now();
      for (const [key, value] of rate) if (value.resetAt <= now) rate.delete(key);
    }
  }
  function rateClear(scope, req, subject = '') { rate.delete(rateKey(scope, req, subject)); }

  function freeConfig() {
    return {
      days: getIntSetting('account_free_days', 7, 0, 3650),
      maxDevices: getIntSetting('account_free_max_devices', 1, 1, 1000),
      maxWindows: getIntSetting('account_free_max_windows', 1, 1, 1000),
    };
  }
  function normalLevelConfig() {
    const free = freeConfig();
    return {
      code: 'normal', name: '普通用户', priceCents: 0, originalPriceCents: 0, promoPriceCents: null,
      promoEndsAt: null, promoActive: false, savingsCents: 0, durationDays: free.days,
      limits: { devices: free.maxDevices, windows: free.maxWindows },
      benefits: [`${free.maxDevices} 台设备`, `最多 ${free.maxWindows} 个同时窗口`, '完整 GPTWork 功能'],
      enabled: true, sortOrder: 10,
    };
  }
  function planLevelPublic(row) {
    if (!row) return null;
    let benefits = [];
    try { benefits = JSON.parse(row.benefits_json || '[]'); } catch {}
    return {
      code: row.code, name: row.name, ...normalizePlanPricing(row), durationDays: row.duration_days,
      limits: { devices: row.max_devices, windows: row.max_windows }, benefits,
      enabled: Boolean(row.enabled), sortOrder: row.sort_order,
    };
  }
  function levelDefinitions({ publicOnly = false } = {}) {
    const paid = db.prepare("SELECT * FROM membership_plans WHERE code IN ('deep','heavy') ORDER BY sort_order,code").all()
      .filter((row) => !publicOnly || row.enabled).map(planLevelPublic);
    return [normalLevelConfig(), ...paid];
  }
  function userLevelCode(user) {
    const value = String(user?.user_level || 'normal').toLowerCase();
    return USER_LEVEL_CODES.has(value) ? value : 'normal';
  }
  function userLevel(user) {
    const code = userLevelCode(user);
    return levelDefinitions().find((item) => item.code === code) || normalLevelConfig();
  }
  function entitlementLimitsEnabled() { return getSetting('account_entitlement_limits_enabled', '1') !== '0'; }
  function sessionDays() { return getIntSetting('account_session_days', 30, 1, 365); }
  function emailVerificationRequired() { return getSetting('account_email_verification_required', '1') !== '0'; }
  function emailAccessSatisfied(user) { return Boolean(user?.email_verified_at || user?.email_verification_exempt); }

  function purgeWindowLeases() {
    const cutoff = new Date(Date.now() - Math.max(60, windowTtlSeconds) * 1000).toISOString();
    db.prepare('DELETE FROM user_window_leases WHERE last_seen_at < ?').run(cutoff);
  }
  function userByEmail(email) { return db.prepare('SELECT * FROM users WHERE email=?').get(normalizeEmail(email)); }
  function userById(id) { return db.prepare('SELECT * FROM users WHERE id=?').get(Number(id)); }
  function hydrateMembership(row) {
    if (!row) return null;
    const fallback = planSnapshotFromRow({
      code: row.plan_code, name: row.current_plan_name, price_cents: row.current_price_cents, duration_days: row.current_duration_days,
      max_devices: row.current_max_devices, max_windows: row.current_max_windows, benefits_json: row.current_benefits_json,
    });
    const terms = normalizePlanSnapshot(row.plan_snapshot_json, fallback);
    return { ...row, name: terms.name, price_cents: terms.priceCents, duration_days: terms.durationDays,
      max_devices: terms.maxDevices, max_windows: terms.maxWindows, benefits_json: JSON.stringify(terms.benefits) };
  }
  const MEMBERSHIP_SELECT = `SELECT m.*,p.name AS current_plan_name,p.price_cents AS current_price_cents,
      p.duration_days AS current_duration_days,p.max_devices AS current_max_devices,p.max_windows AS current_max_windows,
      p.benefits_json AS current_benefits_json FROM memberships m JOIN membership_plans p ON p.code=m.plan_code`;
  function currentMembership(userId) {
    const now = nowIso();
    return hydrateMembership(db.prepare(`${MEMBERSHIP_SELECT}
      WHERE m.user_id=? AND m.status='active' AND m.starts_at<=? AND m.expires_at>?
      ORDER BY m.expires_at DESC LIMIT 1`).get(userId, now, now));
  }
  function nextMembership(userId) {
    const now = nowIso();
    return hydrateMembership(db.prepare(`${MEMBERSHIP_SELECT}
      WHERE m.user_id=? AND m.status='active' AND m.starts_at>?
      ORDER BY m.starts_at ASC LIMIT 1`).get(userId, now));
  }
  function entitlementFor(user) {
    const level = userLevel(user);
    let active = false;
    const expiresAt = user?.free_expires_at || null;
    let maxDevices = level.limits.devices;
    let maxWindows = level.limits.windows;
    if (user && user.status === 'active' && emailAccessSatisfied(user)
        && user.free_expires_at && Date.parse(user.free_expires_at) > Date.now()) {
      active = true;
    }
    if (!entitlementLimitsEnabled()) {
      // This is the administrator's explicit global entitlement bypass, not an
      // authentication or account-status bypass. Active, verified accounts may
      // use GPTWork without expiry, tier or quota enforcement.
      active = Boolean(user && user.status === 'active' && emailAccessSatisfied(user));
    }
    if (user?.max_devices_override !== null && user?.max_devices_override !== undefined) maxDevices = user.max_devices_override;
    if (user?.max_windows_override !== null && user?.max_windows_override !== undefined) maxWindows = user.max_windows_override;
    purgeWindowLeases();
    const usageDevices = user ? db.prepare('SELECT COUNT(*) AS count FROM user_devices WHERE user_id=?').get(user.id).count : 0;
    const usageWindows = user ? db.prepare(`SELECT COUNT(*) AS count FROM user_window_leases wl
      JOIN user_sessions s ON s.id=wl.session_id WHERE s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>?`).get(user.id, nowIso()).count : 0;
    return {
      active,
      limitsEnabled: entitlementLimitsEnabled(),
      source: 'level',
      expiresAt,
      level: { code: level.code, name: level.name, rank: USER_LEVEL_RANK[level.code] ?? 0 },
      limits: { devices: maxDevices, windows: maxWindows },
      usage: { devices: usageDevices, windows: usageWindows },
    };
  }
  function membershipPublic(row) {
    if (!row) return null;
    let benefits = [];
    try { benefits = JSON.parse(row.benefits_json || '[]'); } catch {}
    return {
      id: row.id,
      planCode: row.plan_code,
      name: row.name,
      startsAt: row.starts_at,
      expiresAt: row.expires_at,
      benefits,
      limits: { devices: row.max_devices, windows: row.max_windows },
    };
  }
  function accountSummary(user, session = null) {
    if (!user) return { authenticated: false };
    const entitlement = entitlementFor(user);
    return {
      authenticated: true,
      user: {
        id: user.id,
        email: user.email,
        status: user.status,
        emailVerified: Boolean(user.email_verified_at),
        emailVerifiedAt: user.email_verified_at,
        emailVerificationExempt: Boolean(user.email_verification_exempt),
        freeExpiresAt: user.free_expires_at,
        createdAt: user.created_at,
      },
      level: entitlement.level,
      // Legacy fields are kept for old clients/order history only. New clients use level.
      membership: membershipPublic(currentMembership(user.id)),
      nextMembership: membershipPublic(nextMembership(user.id)),
      entitlement,
      session: session ? { expiresAt: session.expires_at, deviceId: session.device_id } : null,
    };
  }

  function sessionFromToken(token) {
    if (!token) return null;
    const row = db.prepare(`SELECT s.*,u.email,u.password_hash,u.status AS user_status,u.email_verified_at,u.email_verification_exempt,u.free_expires_at,u.user_level,
      u.max_devices_override,u.max_windows_override,u.created_at AS user_created_at,u.updated_at AS user_updated_at
      FROM user_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.revoked_at IS NULL`).get(sha256(token));
    if (!row) return null;
    if (Date.parse(row.expires_at) <= Date.now()) {
      db.prepare('UPDATE user_sessions SET revoked_at=? WHERE id=?').run(nowIso(), row.id);
      return null;
    }
    row.user = {
      id: row.user_id,
      email: row.email,
      password_hash: row.password_hash,
      status: row.user_status,
      email_verified_at: row.email_verified_at,
      email_verification_exempt: row.email_verification_exempt,
      free_expires_at: row.free_expires_at,
      user_level: row.user_level,
      max_devices_override: row.max_devices_override,
      max_windows_override: row.max_windows_override,
      created_at: row.user_created_at,
      updated_at: row.user_updated_at,
    };
    return row;
  }
  function requireSession(req) {
    const session = sessionFromToken(bearer(req));
    if (!session) fail(401, 'AUTH_REQUIRED', '登录已失效，请重新登录 / Sign in again');
    return session;
  }

  function emailCodeHash(userId, purpose, code) {
    return createHmac('sha256', CODE_KEY).update(`${purpose}:${userId}:${code}`).digest('hex');
  }
  function createEmailToken(user, purpose) {
    const code = String(randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + EMAIL_CODE_TTL_MINUTES * 60 * 1000).toISOString();
    db.prepare('UPDATE email_tokens SET consumed_at=? WHERE user_id=? AND purpose=? AND consumed_at IS NULL')
      .run(nowIso(), user.id, purpose);
    db.prepare('INSERT INTO email_tokens(user_id,purpose,code_hash,expires_at,attempts,created_at) VALUES(?,?,?,?,0,?)')
      .run(user.id, purpose, emailCodeHash(user.id, purpose, code), expiresAt, nowIso());
    return { code, expiresAt };
  }
  function consumeEmailToken(user, purpose, code) {
    const row = db.prepare(`SELECT * FROM email_tokens WHERE user_id=? AND purpose=? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1`)
      .get(user.id, purpose);
    if (!row || Date.parse(row.expires_at) <= Date.now()) fail(400, 'CODE_EXPIRED', '验证码已过期，请重新获取');
    if (row.attempts >= EMAIL_CODE_MAX_ATTEMPTS) fail(429, 'CODE_LOCKED', '验证码尝试次数过多，请重新获取');
    const expected = emailCodeHash(user.id, purpose, String(code || '').trim());
    if (!safeEqual(expected, row.code_hash)) {
      db.prepare('UPDATE email_tokens SET attempts=attempts+1 WHERE id=?').run(row.id);
      fail(400, 'CODE_INVALID', '验证码错误');
    }
    db.prepare('UPDATE email_tokens SET consumed_at=? WHERE id=?').run(nowIso(), row.id);
    return true;
  }

  function smtpConfig() {
    return {
      host: getSetting('smtp_host', ''),
      port: getIntSetting('smtp_port', 465, 1, 65535),
      secure: getSetting('smtp_secure', '1') !== '0',
      username: getSetting('smtp_username', ''),
      password: getSecureSetting('smtp_password'),
      fromEmail: getSetting('smtp_from_email', ''),
      fromName: getSetting('smtp_from_name', 'GPTWork'),
    };
  }
  function smtpConfigured() {
    const smtp = smtpConfig();
    return Boolean(smtp.host && smtp.fromEmail && (!smtp.username || smtp.password));
  }
  async function deliverCode(user, purpose, code) {
    const subject = purpose === 'verify_email' ? 'GPTWork 邮箱验证' : 'GPTWork 找回密码';
    const action = purpose === 'verify_email' ? '完成邮箱验证' : '重置 GPTWork 密码';
    const text = `您好，\n\n您正在${action}。\n验证码：${code}\n\n验证码 ${EMAIL_CODE_TTL_MINUTES} 分钟内有效，请勿转发给任何人。\n如果不是您本人操作，请忽略本邮件。\n\nGPTWork`;
    if (TEST_EMAIL_MODE) {
      testOutbox.push({ to: user.email, purpose, subject, text, code, createdAt: nowIso() });
      return;
    }
    if (!smtpConfigured()) fail(503, 'EMAIL_NOT_CONFIGURED', '服务端尚未配置发信邮箱，请联系管理员');
    try {
      await sendSmtpMail(smtpConfig(), { to: user.email, subject, text });
    } catch (error) {
      audit('email_send_failed', user.id, { purpose, error: String(error?.message || error).slice(0, 240) });
      fail(502, 'EMAIL_SEND_FAILED', '验证码邮件发送失败，请稍后重试');
    }
  }
  async function issueCode(user, purpose) {
    const token = createEmailToken(user, purpose);
    await deliverCode(user, purpose, token.code);
    audit('email_code_sent', user.id, { purpose, expiresAt: token.expiresAt });
    return token.expiresAt;
  }

  function publicPlans() {
    return levelDefinitions({ publicOnly: true }).filter((level) => level.code !== 'normal');
  }
  function publicPaymentMethods() {
    if (paymentSystem?.list) return paymentSystem.list(true);
    return db.prepare('SELECT * FROM payment_methods WHERE enabled=1 ORDER BY code').all().map((row) => ({
      code: row.code,
      name: row.name,
      payUrl: normalizeHttpsUrl(row.pay_url) || '',
      instructions: row.instructions,
    }));
  }

  function securitySnapshot(userId, currentSession = null) {
    const now = nowIso();
    const devices = db.prepare(`SELECT d.*,COUNT(CASE WHEN s.revoked_at IS NULL AND s.expires_at>? THEN 1 END) AS active_sessions
      FROM user_devices d LEFT JOIN user_sessions s ON s.user_id=d.user_id AND s.device_id=d.device_id
      WHERE d.user_id=? GROUP BY d.id ORDER BY d.last_seen_at DESC,d.id DESC`).all(now, userId).map((row) => ({
        id: row.id,
        platform: row.platform || 'unknown',
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        activeSessions: Number(row.active_sessions || 0),
        current: Boolean(currentSession && row.device_id === currentSession.device_id),
      }));
    const sessions = db.prepare(`SELECT s.*,d.id AS device_record_id,d.platform AS device_platform
      FROM user_sessions s LEFT JOIN user_devices d ON d.user_id=s.user_id AND d.device_id=s.device_id
      WHERE s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>? ORDER BY s.last_seen_at DESC,s.id DESC`).all(userId, now).map((row) => ({
        id: row.id,
        deviceRecordId: row.device_record_id || null,
        platform: row.device_platform || row.platform || 'unknown',
        extensionVersion: row.extension_version || '',
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        expiresAt: row.expires_at,
        current: Boolean(currentSession && row.id === currentSession.id),
        currentDevice: Boolean(currentSession && row.device_id === currentSession.device_id),
      }));
    return { devices, sessions };
  }

  function revokeSessionsForDevice(userId, deviceId, revokedAt = nowIso()) {
    const sessionRows = db.prepare('SELECT id FROM user_sessions WHERE user_id=? AND device_id=? AND revoked_at IS NULL').all(userId, deviceId);
    for (const row of sessionRows) db.prepare('DELETE FROM user_window_leases WHERE session_id=?').run(row.id);
    db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND device_id=? AND revoked_at IS NULL').run(revokedAt, userId, deviceId);
    return sessionRows.length;
  }

  function releaseDeviceRecord(userId, deviceRecordId, { currentSession = null, reason = 'self_service' } = {}) {
    const id = Number(deviceRecordId);
    if (!Number.isInteger(id) || id <= 0) fail(400, 'INVALID_DEVICE_RECORD', '设备记录无效');
    const device = db.prepare('SELECT * FROM user_devices WHERE id=? AND user_id=?').get(id, userId);
    if (!device) fail(404, 'DEVICE_NOT_FOUND', '设备不存在或已释放');
    if (currentSession && device.device_id === currentSession.device_id) {
      fail(409, 'CURRENT_DEVICE', '不能从当前会话释放当前设备；如需退出当前设备请使用退出登录');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      revokeSessionsForDevice(userId, device.device_id);
      db.prepare('DELETE FROM user_devices WHERE id=? AND user_id=?').run(id, userId);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    audit('device_released_by_user', userId, { deviceRecordId: id, platform: device.platform, reason });
    return device;
  }

  function ensureDevice(user, input) {
    const deviceId = String(input.deviceId || '');
    if (!validId(deviceId)) fail(400, 'INVALID_DEVICE', '设备标识无效');
    const existing = db.prepare('SELECT * FROM user_devices WHERE user_id=? AND device_id=?').get(user.id, deviceId);
    if (existing) {
      db.prepare('UPDATE user_devices SET last_seen_at=?,platform=? WHERE id=?')
        .run(nowIso(), String(input.platform || '').slice(0, 80), existing.id);
      return existing;
    }
    const entitlement = entitlementFor(user);
    const limit = Math.max(1, entitlement.limits.devices);
    let count = Number(db.prepare('SELECT COUNT(*) AS count FROM user_devices WHERE user_id=?').get(user.id).count || 0);
    if (entitlementLimitsEnabled() && count >= limit) {
      const requested = [...new Set((Array.isArray(input.replaceDeviceRecordIds) ? input.replaceDeviceRecordIds : [])
        .map(Number).filter((id) => Number.isInteger(id) && id > 0).slice(0, 128))];
      const requiredReleaseCount = Math.max(1, count - limit + 1);
      if (requested.length < requiredReleaseCount) {
        fail(409, 'DEVICE_LIMIT', `设备数量已达到上限 ${limit}，请选择至少 ${requiredReleaseCount} 台旧设备释放后登录`, {
          limit, requiredReleaseCount, devices: securitySnapshot(user.id).devices,
        });
      }
      const owned = requested.map((id) => db.prepare('SELECT * FROM user_devices WHERE id=? AND user_id=?').get(id, user.id));
      if (owned.some((row) => !row)) fail(400, 'INVALID_REPLACEMENT_DEVICE', '选择的旧设备无效，请刷新后重试');
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of owned) {
          revokeSessionsForDevice(user.id, row.device_id);
          db.prepare('DELETE FROM user_devices WHERE id=? AND user_id=?').run(row.id, user.id);
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      audit('devices_replaced_on_login', user.id, { deviceRecordIds: owned.map((row) => row.id), releasedCount: owned.length });
      count = Number(db.prepare('SELECT COUNT(*) AS count FROM user_devices WHERE user_id=?').get(user.id).count || 0);
      if (count >= limit) {
        fail(409, 'DEVICE_LIMIT', `仍有 ${count} 台已绑定设备，当前上限 ${limit}，请继续释放旧设备`, {
          limit, requiredReleaseCount: Math.max(1, count - limit + 1), devices: securitySnapshot(user.id).devices,
        });
      }
    }
    const result = db.prepare('INSERT INTO user_devices(user_id,device_id,platform,first_seen_at,last_seen_at) VALUES(?,?,?,?,?)')
      .run(user.id, deviceId, String(input.platform || '').slice(0, 80), nowIso(), nowIso());
    audit('device_bound', user.id, { deviceId, platform: String(input.platform || '').slice(0, 80) });
    return { id: Number(result.lastInsertRowid), device_id: deviceId };
  }
  function issueSession(user, input) {
    ensureDevice(user, input);
    const browserInstanceId = String(input.browserInstanceId || '');
    if (!validId(browserInstanceId)) fail(400, 'INVALID_BROWSER_INSTANCE', '浏览器实例标识无效');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + sessionDays() * DAY_MS).toISOString();
    const existing = db.prepare('SELECT * FROM user_sessions WHERE user_id=? AND device_id=? AND browser_instance_id=?')
      .get(user.id, input.deviceId, browserInstanceId);
    if (existing) {
      db.prepare(`UPDATE user_sessions SET token_hash=?,extension_id=?,extension_version=?,platform=?,last_seen_at=?,expires_at=?,revoked_at=NULL WHERE id=?`)
        .run(sha256(token), String(input.extensionId).slice(0, 80), String(input.extensionVersion || '').slice(0, 40),
          String(input.platform || '').slice(0, 80), nowIso(), expiresAt, existing.id);
      db.prepare('DELETE FROM user_window_leases WHERE session_id=?').run(existing.id);
    } else {
      db.prepare(`INSERT INTO user_sessions(user_id,token_hash,device_id,browser_instance_id,extension_id,extension_version,platform,created_at,last_seen_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(user.id, sha256(token), input.deviceId, browserInstanceId,
          String(input.extensionId).slice(0, 80), String(input.extensionVersion || '').slice(0, 40), String(input.platform || '').slice(0, 80),
          nowIso(), nowIso(), expiresAt);
    }
    db.prepare('UPDATE users SET last_login_at=?,updated_at=? WHERE id=?').run(nowIso(), nowIso(), user.id);
    const session = sessionFromToken(token);
    audit('login_succeeded', user.id, { deviceId: input.deviceId, extensionVersion: String(input.extensionVersion || '') });
    return { token, account: accountSummary(userById(user.id), session), heartbeatSeconds: 60 };
  }

  function grantMembership(userId, planCode, source = 'admin', orderId = null, frozenTerms = null) {
    const plan = db.prepare("SELECT * FROM membership_plans WHERE code IN ('deep','heavy') AND code=?").get(String(planCode || ''));
    if (!plan) fail(404, 'PLAN_NOT_FOUND', '升级等级不存在');
    const terms = normalizePlanSnapshot(frozenTerms, plan);
    if (terms.code !== plan.code) fail(409, 'PLAN_SNAPSHOT_MISMATCH', '订单等级快照与升级等级不匹配');
    const user = userById(userId);
    const latest = db.prepare(`SELECT expires_at FROM memberships WHERE user_id=? AND status='active' ORDER BY expires_at DESC LIMIT 1`).get(userId);
    const baseMs = Math.max(Date.now(), Date.parse(user?.free_expires_at || '') || 0, Date.parse(latest?.expires_at || '') || 0);
    const startsAt = new Date(baseMs).toISOString();
    const expiresAt = new Date(baseMs + terms.durationDays * DAY_MS).toISOString();
    const result = db.prepare(`INSERT INTO memberships(user_id,plan_code,starts_at,expires_at,status,source,order_id,plan_snapshot_json,created_at) VALUES(?,?,?,?, 'active',?,?,?,?)`)
      .run(userId, plan.code, startsAt, expiresAt, source, orderId, JSON.stringify(terms), nowIso());
    db.prepare('UPDATE users SET user_level=?,free_expires_at=?,updated_at=? WHERE id=?')
      .run(plan.code, expiresAt, nowIso(), userId);
    audit('level_upgraded', userId, { membershipId: Number(result.lastInsertRowid), level: plan.code, startsAt, expiresAt, source });
    return hydrateMembership(db.prepare(`${MEMBERSHIP_SELECT} WHERE m.id=?`).get(Number(result.lastInsertRowid)));
  }

  function orderPublic(row) {
    if (!row) return null;
    return {
      id: row.id,
      planCode: row.plan_code,
      paymentMethod: row.payment_method,
      amountCents: row.amount_cents,
      status: row.status,
      payUrl: normalizeHttpsUrl(row.pay_url) || '',
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      paidAt: row.paid_at,
      membershipId: row.membership_id,
      planSnapshot: normalizePlanSnapshot(row.plan_snapshot_json, db.prepare('SELECT * FROM membership_plans WHERE code=?').get(row.plan_code)),
      payment: paymentSystem ? (row.payment_method === 'usdt' ? paymentSystem.orderPaymentDetails(row.id) : paymentSystem.zpayOrderDetails(row.id)) : null,
    };
  }
  function markOrderPaid(row, { allowExpiredPending = false } = {}) {
    if (!row) fail(404, 'ORDER_NOT_FOUND', '订单不存在');
    if (row.status === 'paid') return row;
    if (row.status !== 'pending') fail(409, 'ORDER_NOT_PENDING', '订单当前状态无法确认付款');
    if (!allowExpiredPending && Date.parse(row.expires_at) <= Date.now()) {
      db.prepare(`UPDATE membership_orders SET status='expired' WHERE id=? AND status='pending'`).run(row.id);
      fail(409, 'ORDER_EXPIRED', '订单已过期，请让用户重新创建订单');
    }
    const frozenTerms = normalizePlanSnapshot(row.plan_snapshot_json, db.prepare('SELECT * FROM membership_plans WHERE code=?').get(row.plan_code));
    const membership = grantMembership(row.user_id, row.plan_code, 'order', row.id, frozenTerms);
    db.prepare(`UPDATE membership_orders SET status='paid',paid_at=?,membership_id=? WHERE id=?`)
      .run(nowIso(), membership.id, row.id);
    audit('order_marked_paid', row.user_id, { orderId: row.id, membershipId: membership.id });
    return db.prepare('SELECT * FROM membership_orders WHERE id=?').get(row.id);
  }

  function rewardDayKey(at = Date.now()) {
    return new Date(at + REWARD_TIMEZONE_OFFSET_MS).toISOString().slice(0, 10);
  }
  function ensureShareCode(userId) {
    const existing = db.prepare('SELECT code FROM account_invite_codes WHERE user_id=?').get(userId);
    if (existing?.code) return existing.code;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const code = `GW-${randomBytes(6).toString('base64url').toUpperCase()}`;
      try {
        db.prepare('INSERT INTO account_invite_codes(user_id,code,created_at) VALUES(?,?,?)').run(userId, code, nowIso());
        return code;
      } catch (error) {
        if (!String(error?.message || '').includes('UNIQUE')) throw error;
      }
    }
    fail(500, 'SHARE_CODE_UNAVAILABLE', '暂时无法生成分享链接，请稍后重试');
  }
  function extendRewardDays(userId, days) {
    const rewardDays = clampInt(days, 1, 3650, 1);
    const user = userById(userId);
    if (!user) fail(404, 'ACCOUNT_NOT_FOUND', '账户不存在');
    const baseMs = Math.max(Date.now(), Date.parse(user.free_expires_at || '') || 0);
    const expiresAt = new Date(baseMs + rewardDays * DAY_MS).toISOString();
    db.prepare('UPDATE users SET free_expires_at=?,updated_at=? WHERE id=?').run(expiresAt, nowIso(), userId);
    return expiresAt;
  }
  function rewardSnapshot(userId) {
    const code = ensureShareCode(userId);
    const checked = db.prepare('SELECT created_at FROM account_daily_checkins WHERE user_id=? AND day_key=?').get(userId, rewardDayKey());
    const checkins = db.prepare('SELECT COUNT(*) AS count FROM account_daily_checkins WHERE user_id=?').get(userId);
    const shares = db.prepare('SELECT COUNT(*) AS count FROM account_invites WHERE inviter_user_id=?').get(userId);
    const user = userById(userId);
    return {
      checkin: { checkedInToday: Boolean(checked), checkedInAt: checked?.created_at || null, rewardDays: CHECKIN_REWARD_DAYS, totalCheckins: Number(checkins?.count || 0) },
      share: {
        code,
        url: `${String(publicOrigin || '').replace(/\/$/, '')}/account?invite=${encodeURIComponent(code)}`,
        rewardDays: SHARE_REWARD_DAYS,
        successfulShares: Number(shares?.count || 0),
      },
      bonusExpiresAt: user?.free_expires_at || null,
    };
  }
  function checkIn(userId) {
    const dayKey = rewardDayKey();
    const existing = db.prepare('SELECT created_at FROM account_daily_checkins WHERE user_id=? AND day_key=?').get(userId, dayKey);
    if (existing) return { alreadyCheckedIn: true, rewards: rewardSnapshot(userId) };
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO account_daily_checkins(user_id,day_key,reward_days,created_at) VALUES(?,?,?,?)')
        .run(userId, dayKey, CHECKIN_REWARD_DAYS, nowIso());
      extendRewardDays(userId, CHECKIN_REWARD_DAYS);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    audit('daily_checkin', userId, { rewardDays: CHECKIN_REWARD_DAYS });
    return { alreadyCheckedIn: false, rewards: rewardSnapshot(userId) };
  }

  async function handleApi(req, res, url, cors = {}) {
    const path = url.pathname;
    const isAccountPath = path.startsWith('/api/v1/account/') || path.startsWith('/api/v1/auth/');
    if (!isAccountPath) return false;
    try {
      if (path === '/api/v1/account/config' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          accountRequired: true,
          entitlementLimitsEnabled: entitlementLimitsEnabled(),
          emailVerificationRequired: emailVerificationRequired(),
          free: freeConfig(),
          levels: levelDefinitions({ publicOnly: true }),
          plans: publicPlans(),
          paymentMethods: publicPaymentMethods(),
        }, cors), true;
      }

      if (path === '/api/v1/auth/register' && req.method === 'POST') {
        const input = await bodyJson(req);
        if (!extensionAllowed(req, input.extensionId)) fail(403, 'EXTENSION_NOT_ALLOWED', '只允许官方 GPTWork 扩展注册');
        const email = normalizeEmail(input.email);
        if (!isEmail(email) || !passwordValid(input.password)) fail(400, 'INVALID_REGISTRATION', '请输入有效邮箱，密码至少 10 位');
        rateCheck('register-ip', req, EMAIL_IP_MAX, EMAIL_WINDOW_MS);
        rateCheck('register', req, EMAIL_MAX, EMAIL_WINDOW_MS, email);
        const verificationRequired = emailVerificationRequired();
        let user = userByEmail(email);
        if (user && (emailAccessSatisfied(user) || user.status === 'disabled')) {
          fail(409, 'ACCOUNT_EXISTS', '该邮箱已注册，请直接登录或找回密码');
        }
        const passwordHash = await encodePassword(input.password);
        if (verificationRequired) {
          if (user) {
            db.prepare(`UPDATE users SET password_hash=?,status='pending',email_verification_exempt=0,updated_at=? WHERE id=?`)
              .run(passwordHash, nowIso(), user.id);
          } else {
            const result = db.prepare(`INSERT INTO users(email,password_hash,status,email_verification_exempt,created_at,updated_at) VALUES(?,?,'pending',0,?,?)`)
              .run(email, passwordHash, nowIso(), nowIso());
            user = userById(Number(result.lastInsertRowid));
          }
          rateFailure('register-ip', req, EMAIL_IP_MAX, EMAIL_WINDOW_MS);
          rateFailure('register', req, EMAIL_MAX, EMAIL_WINDOW_MS, email);
          const expiresAt = await issueCode(user, 'verify_email');
          audit('account_registered', user.id, { emailDomain: email.split('@')[1], verificationRequired: true, expiresAt });
          return json(res, 201, { ok: true, verificationRequired: true, email, codeExpiresAt: expiresAt }, cors), true;
        }

        const free = freeConfig();
        const freeExpiresAt = new Date(Date.now() + free.days * DAY_MS).toISOString();
        if (user) {
          db.prepare(`UPDATE users SET password_hash=?,status='active',email_verification_exempt=1,free_expires_at=COALESCE(free_expires_at,?),updated_at=? WHERE id=?`)
            .run(passwordHash, freeExpiresAt, nowIso(), user.id);
        } else {
          const result = db.prepare(`INSERT INTO users(email,password_hash,status,email_verification_exempt,free_expires_at,created_at,updated_at) VALUES(?,?,'active',1,?,?,?)`)
            .run(email, passwordHash, freeExpiresAt, nowIso(), nowIso());
          user = userById(Number(result.lastInsertRowid));
        }
        rateFailure('register-ip', req, EMAIL_IP_MAX, EMAIL_WINDOW_MS);
        rateFailure('register', req, EMAIL_MAX, EMAIL_WINDOW_MS, email);
        audit('account_registered', user.id, { emailDomain: email.split('@')[1], verificationRequired: false, freeExpiresAt });
        return json(res, 201, { ok: true, verificationRequired: false, email, freeExpiresAt }, cors), true;
      }

      if (path === '/api/v1/auth/resend-verification' && req.method === 'POST') {
        const input = await bodyJson(req);
        if (!extensionAllowed(req, input.extensionId)) fail(403, 'EXTENSION_NOT_ALLOWED', '只允许官方 GPTWork 扩展使用');
        const email = normalizeEmail(input.email);
        rateCheck('email-ip', req, EMAIL_IP_MAX, EMAIL_WINDOW_MS);
        rateCheck('email', req, EMAIL_MAX, EMAIL_WINDOW_MS, email);
        const user = userByEmail(email);
        if (user && !user.email_verified_at) await issueCode(user, 'verify_email');
        rateFailure('email-ip', req, EMAIL_IP_MAX, EMAIL_WINDOW_MS);
        rateFailure('email', req, EMAIL_MAX, EMAIL_WINDOW_MS, email);
        return json(res, 200, { ok: true, message: '如果邮箱待验证，验证码已发送' }, cors), true;
      }

      if (path === '/api/v1/auth/verify-email' && req.method === 'POST') {
        const input = await bodyJson(req);
        if (!extensionAllowed(req, input.extensionId)) fail(403, 'EXTENSION_NOT_ALLOWED', '只允许官方 GPTWork 扩展使用');
        const user = userByEmail(input.email);
        if (!user) fail(400, 'CODE_INVALID', '验证码错误或已失效');
        consumeEmailToken(user, 'verify_email', input.code);
        const free = freeConfig();
        const freeExpiresAt = new Date(Date.now() + free.days * DAY_MS).toISOString();
        db.prepare(`UPDATE users SET email_verified_at=COALESCE(email_verified_at,?),status='active',free_expires_at=COALESCE(free_expires_at,?),updated_at=? WHERE id=?`)
          .run(nowIso(), freeExpiresAt, nowIso(), user.id);
        audit('email_verified', user.id, { freeExpiresAt });
        return json(res, 200, { ok: true, verified: true, freeExpiresAt }, cors), true;
      }

      if (path === '/api/v1/auth/login' && req.method === 'POST') {
        const input = await bodyJson(req);
        if (!extensionAllowed(req, input.extensionId)) fail(403, 'EXTENSION_NOT_ALLOWED', '只允许官方 GPTWork 扩展登录');
        const email = normalizeEmail(input.email);
        rateCheck('login-ip', req, LOGIN_IP_MAX, LOGIN_WINDOW_MS);
        rateCheck('login', req, LOGIN_MAX, LOGIN_WINDOW_MS, email);
        const user = userByEmail(email);
        const verificationHash = user?.password_hash || await dummyPasswordHashPromise;
        const passwordMatches = await verifyPassword(input.password, verificationHash);
        const valid = Boolean(user && passwordMatches);
        if (!valid) {
          rateFailure('login-ip', req, LOGIN_IP_MAX, LOGIN_WINDOW_MS);
          rateFailure('login', req, LOGIN_MAX, LOGIN_WINDOW_MS, email);
          audit('login_failed', user?.id || null, { emailHash: sha256(email).slice(0, 16), ip: clientIp(req) });
          fail(401, 'LOGIN_FAILED', '邮箱或密码错误');
        }
        if (!emailAccessSatisfied(user)) fail(403, 'EMAIL_NOT_VERIFIED', '邮箱尚未验证');
        if (user.status === 'disabled') fail(403, 'ACCOUNT_DISABLED', '账号已被停用');
        rateClear('login', req, email);
        const issued = issueSession(user, input);
        return json(res, 200, { ok: true, sessionToken: issued.token, account: issued.account, heartbeatSeconds: issued.heartbeatSeconds }, cors), true;
      }

      if (path === '/api/v1/auth/forgot-password' && req.method === 'POST') {
        const input = await bodyJson(req);
        if (!extensionAllowed(req, input.extensionId)) fail(403, 'EXTENSION_NOT_ALLOWED', '只允许官方 GPTWork 扩展使用');
        const email = normalizeEmail(input.email);
        rateCheck('reset-email-ip', req, EMAIL_IP_MAX, EMAIL_WINDOW_MS);
        rateCheck('reset-email', req, EMAIL_MAX, EMAIL_WINDOW_MS, email);
        const user = userByEmail(email);
        if (user && user.status !== 'disabled') await issueCode(user, 'reset_password');
        rateFailure('reset-email-ip', req, EMAIL_IP_MAX, EMAIL_WINDOW_MS);
        rateFailure('reset-email', req, EMAIL_MAX, EMAIL_WINDOW_MS, email);
        return json(res, 200, { ok: true, message: '如果该邮箱已注册，重置验证码已发送' }, cors), true;
      }

      if (path === '/api/v1/auth/reset-password' && req.method === 'POST') {
        const input = await bodyJson(req);
        if (!extensionAllowed(req, input.extensionId)) fail(403, 'EXTENSION_NOT_ALLOWED', '只允许官方 GPTWork 扩展使用');
        if (!passwordValid(input.newPassword)) fail(400, 'WEAK_PASSWORD', '新密码至少 10 位');
        const user = userByEmail(input.email);
        if (!user || user.status === 'disabled') fail(400, 'CODE_INVALID', '验证码错误或已失效');
        consumeEmailToken(user, 'reset_password', input.code);
        const newPasswordHash = await encodePassword(input.newPassword);
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(newPasswordHash, nowIso(), user.id);
          db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(nowIso(), user.id);
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
        audit('password_reset', user.id);
        return json(res, 200, { ok: true, reset: true }, cors), true;
      }

      if (path === '/api/v1/account/me' && req.method === 'GET') {
        const session = requireSession(req);
        db.prepare('UPDATE user_sessions SET last_seen_at=? WHERE id=?').run(nowIso(), session.id);
        return json(res, 200, { ok: true, account: accountSummary(userById(session.user_id), session) }, cors), true;
      }

      if (path === '/api/v1/account/model-catalog' && req.method === 'GET') {
        requireSession(req);
        return json(res, 200, {
          ok: true,
          generation: sharedModelCatalogGeneration(),
          models: sharedModelCatalog({ clientEligibleOnly: true }),
        }, cors), true;
      }

      if (path === '/api/v1/account/model-verifications' && req.method === 'GET') {
        const session = requireSession(req);
        return json(res, 200, {
          ok: true,
          generation: sharedModelCatalogGeneration(),
          models: accountModelVerificationLedger(session.user_id),
        }, cors), true;
      }

      if (path === '/api/v1/account/model-catalog' && req.method === 'POST') {
        const session = requireSession(req);
        const input = await bodyJson(req);
        const merged = mergeSharedModelCatalog(input.models, session.user_id);
        audit('shared_model_catalog_published', session.user_id, {
          accepted: merged.accepted,
          verifiedAccepted: merged.verifiedAccepted,
          generation: merged.generation,
        });
        return json(res, 200, { ok: true, ...merged }, cors), true;
      }

      if (path === '/api/v1/account/rewards' && req.method === 'GET') {
        const session = requireSession(req);
        return json(res, 200, { ok: true, rewards: rewardSnapshot(session.user_id) }, cors), true;
      }

      if (path === '/api/v1/account/checkin' && req.method === 'POST') {
        const session = requireSession(req);
        const result = checkIn(session.user_id);
        return json(res, 200, { ok: true, ...result, account: accountSummary(userById(session.user_id), session) }, cors), true;
      }

      if (path === '/api/v1/account/logout' && req.method === 'POST') {
        const session = sessionFromToken(bearer(req));
        if (session) {
          db.prepare('UPDATE user_sessions SET revoked_at=? WHERE id=?').run(nowIso(), session.id);
          db.prepare('DELETE FROM user_window_leases WHERE session_id=?').run(session.id);
          audit('logout', session.user_id, { sessionId: session.id });
        }
        return json(res, 200, { ok: true }, cors), true;
      }

      if (path === '/api/v1/account/security' && req.method === 'GET') {
        const session = requireSession(req);
        return json(res, 200, { ok: true, security: securitySnapshot(session.user_id, session) }, cors), true;
      }

      if (path === '/api/v1/account/devices/release' && req.method === 'POST') {
        const session = requireSession(req);
        const input = await bodyJson(req);
        releaseDeviceRecord(session.user_id, input.deviceRecordId, { currentSession: session });
        return json(res, 200, { ok: true, security: securitySnapshot(session.user_id, session) }, cors), true;
      }

      if (path === '/api/v1/account/sessions/revoke' && req.method === 'POST') {
        const session = requireSession(req);
        const input = await bodyJson(req);
        const targetId = Number(input.sessionId);
        if (!Number.isInteger(targetId) || targetId <= 0) fail(400, 'INVALID_SESSION', '登录会话无效');
        if (targetId === session.id) fail(409, 'CURRENT_SESSION', '不能从此入口注销当前会话，请使用退出登录');
        const target = db.prepare('SELECT * FROM user_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL').get(targetId, session.user_id);
        if (!target) fail(404, 'SESSION_NOT_FOUND', '登录会话不存在或已经失效');
        db.prepare('DELETE FROM user_window_leases WHERE session_id=?').run(target.id);
        db.prepare('UPDATE user_sessions SET revoked_at=? WHERE id=?').run(nowIso(), target.id);
        audit('session_revoked_by_user', session.user_id, { sessionId: target.id });
        return json(res, 200, { ok: true, security: securitySnapshot(session.user_id, session) }, cors), true;
      }

      if (path === '/api/v1/account/sessions/revoke-others' && req.method === 'POST') {
        const session = requireSession(req);
        const others = db.prepare('SELECT id FROM user_sessions WHERE user_id=? AND id<>? AND revoked_at IS NULL').all(session.user_id, session.id);
        for (const row of others) db.prepare('DELETE FROM user_window_leases WHERE session_id=?').run(row.id);
        db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND id<>? AND revoked_at IS NULL').run(nowIso(), session.user_id, session.id);
        audit('other_sessions_revoked_by_user', session.user_id, { revokedCount: others.length });
        return json(res, 200, { ok: true, revokedCount: others.length, security: securitySnapshot(session.user_id, session) }, cors), true;
      }

      if (path === '/api/v1/account/change-password' && req.method === 'POST') {
        const session = requireSession(req);
        const input = await bodyJson(req);
        if (!await verifyPassword(input.currentPassword, session.user.password_hash)) fail(401, 'PASSWORD_MISMATCH', '当前密码错误');
        if (!passwordValid(input.newPassword)) fail(400, 'WEAK_PASSWORD', '新密码至少 10 位');
        const newPasswordHash = await encodePassword(input.newPassword);
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(newPasswordHash, nowIso(), session.user_id);
          db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND id<>? AND revoked_at IS NULL').run(nowIso(), session.user_id, session.id);
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
        audit('password_changed', session.user_id, { currentSessionKept: true });
        return json(res, 200, { ok: true }, cors), true;
      }

      if (path === '/api/v1/account/heartbeat' && req.method === 'POST') {
        const session = requireSession(req);
        const input = await bodyJson(req);
        const user = userById(session.user_id);
        const entitlement = entitlementFor(user);
        const requested = [...new Set(Array.isArray(input.windowKeys)
          ? input.windowKeys.filter((key) => validId(key, 220)).slice(0, 128) : [])];
        purgeWindowLeases();
        const now = nowIso();
        db.prepare('DELETE FROM user_window_leases WHERE session_id=?').run(session.id);
        const occupiedByOtherSessions = Number(db.prepare(`SELECT COUNT(*) AS count FROM user_window_leases wl
          JOIN user_sessions s ON s.id=wl.session_id
          WHERE s.user_id=? AND s.id<>? AND s.revoked_at IS NULL AND s.expires_at>?`)
          .get(session.user_id, session.id, now).count || 0);
        const remaining = Math.max(0, Number(entitlement.limits.windows || 1) - occupiedByOtherSessions);
        const allowed = entitlement.active
          ? entitlementLimitsEnabled() ? requested.slice(0, remaining) : requested
          : [];
        const insert = db.prepare('INSERT INTO user_window_leases(session_id,window_key,first_seen_at,last_seen_at) VALUES(?,?,?,?)');
        for (const key of allowed) insert.run(session.id, key, now, now);
        db.prepare('UPDATE user_sessions SET last_seen_at=?,extension_version=? WHERE id=?')
          .run(now, String(input.extensionVersion || session.extension_version).slice(0, 40), session.id);
        db.prepare('UPDATE user_devices SET last_seen_at=? WHERE user_id=? AND device_id=?').run(now, session.user_id, session.device_id);
        const account = accountSummary(userById(session.user_id), sessionFromToken(bearer(req)));
        return json(res, 200, {
          ok: true,
          authorized: Boolean(account.entitlement.active),
          allowedWindowKeys: allowed,
          deniedWindowKeys: requested.filter((key) => !allowed.includes(key)),
          account,
          heartbeatSeconds: 60,
          windowLeaseTtlSeconds: windowTtlSeconds,
        }, cors), true;
      }

      if (path === '/api/v1/account/orders' && req.method === 'POST') {
        const session = requireSession(req);
        const input = await bodyJson(req);
        const plan = db.prepare('SELECT * FROM membership_plans WHERE code=? AND enabled=1').get(String(input.planCode || ''));
        if (!plan) fail(404, 'PLAN_NOT_FOUND', '会员套餐不存在或已下架');
        const method = db.prepare('SELECT * FROM payment_methods WHERE code=? AND enabled=1').get(String(input.paymentMethod || ''));
        if (!method) fail(400, 'PAYMENT_METHOD_UNAVAILABLE', '支付方式未启用');
        const payUrl = normalizeHttpsUrl(method.pay_url) || '';
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        const pricing = normalizePlanPricing(plan);
        const frozenTerms = planSnapshotFromRow({ ...plan, price_cents: pricing.priceCents });
        const result = db.prepare(`INSERT INTO membership_orders(user_id,plan_code,payment_method,amount_cents,status,pay_url,created_at,expires_at,plan_snapshot_json)
          VALUES(?,?,?,?, 'pending',?,?,?,?)`).run(session.user_id, plan.code, method.code, pricing.priceCents, payUrl, nowIso(), expiresAt, JSON.stringify(frozenTerms));
        let order = db.prepare('SELECT * FROM membership_orders WHERE id=?').get(Number(result.lastInsertRowid));
        if (paymentSystem) order = await paymentSystem.prepareOrder(order, { clientIp: clientIp(req), userAgent: req.headers['user-agent'] || '' });
        audit('order_created', session.user_id, { orderId: order.id, planCode: plan.code, paymentMethod: method.code, amountCents: pricing.priceCents });
        return json(res, 201, { ok: true, order: orderPublic(order), instructions: method.instructions }, cors), true;
      }

      const orderMatch = path.match(/^\/api\/v1\/account\/orders\/(\d+)$/);
      if (orderMatch && req.method === 'GET') {
        const session = requireSession(req);
        const order = db.prepare('SELECT * FROM membership_orders WHERE id=? AND user_id=?').get(Number(orderMatch[1]), session.user_id);
        if (!order) fail(404, 'ORDER_NOT_FOUND', '订单不存在');
        if (order.status === 'pending' && order.payment_method !== 'usdt' && Date.parse(order.expires_at) <= Date.now()) {
          db.prepare(`UPDATE membership_orders SET status='expired' WHERE id=? AND status='pending'`).run(order.id);
        }
        return json(res, 200, { ok: true, order: orderPublic(db.prepare('SELECT * FROM membership_orders WHERE id=?').get(order.id)) }, cors), true;
      }

      return false;
    } catch (error) {
      if (error instanceof AccountError) {
        replyError(res, error.status, error.code, error.message, cors, error.details);
        return true;
      }
      throw error;
    }
  }

  function adminSettingsPublic() {
    const smtp = smtpConfig();
    return {
      free: freeConfig(),
      sessionDays: sessionDays(),
      entitlementLimitsEnabled: entitlementLimitsEnabled(),
      emailVerificationRequired: emailVerificationRequired(),
      smtp: {
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        username: smtp.username,
        fromEmail: smtp.fromEmail,
        fromName: smtp.fromName,
        passwordConfigured: Boolean(smtp.password),
      },
      paymentMethods: db.prepare('SELECT * FROM payment_methods ORDER BY code').all().map((row) => ({
        code: row.code, name: row.name, enabled: Boolean(row.enabled), payUrl: row.pay_url, instructions: row.instructions,
      })),
    };
  }

  function adminUserRow(user) {
    const membership = currentMembership(user.id);
    const entitlement = entitlementFor(user);
    return {
      id: user.id,
      email: user.email,
      status: user.status,
      emailVerified: Boolean(user.email_verified_at),
      emailVerificationExempt: Boolean(user.email_verification_exempt),
      freeExpiresAt: user.free_expires_at,
      membership: membershipPublic(membership),
      level: entitlement.level,
      entitlement,
      overrides: { devices: user.max_devices_override, windows: user.max_windows_override },
      createdAt: user.created_at,
      lastLoginAt: user.last_login_at,
    };
  }

  async function handleAdmin(req, res, url) {
    const path = url.pathname;
    if (!path.startsWith('/admin/api/account/')) return false;
    try {
      if (path === '/admin/api/account/model-catalog' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          generation: sharedModelCatalogGeneration(),
          models: sharedModelCatalog({ includeDisabled: true }),
          trash: sharedModelCatalogTrash(),
        }), true;
      }
      if (path === '/admin/api/account/model-catalog' && req.method === 'POST') {
        const input = await bodyJson(req);
        const result = createManualSharedModelCatalog(input);
        audit('admin_shared_model_created_manual', null, {
          model: result.model, enabled: input.enabled !== false,
          pickerMode: input.pickerMode || null, generation: result.generation,
        });
        return json(res, 201, { ok: true, ...result }), true;
      }
      if (path === '/admin/api/account/model-catalog' && req.method === 'PUT') {
        const input = await bodyJson(req);
        const result = updateSharedModelCatalog(input.model, input);
        audit('admin_shared_model_updated', null, {
          model: normalizeSharedModelId(input.model),
          enabled: input.enabled,
          pickerMode: input.pickerMode ?? null,
          verificationStatusOverride: input.verificationStatusOverride,
          generation: result.generation,
        });
        return json(res, 200, { ok: true, ...result }), true;
      }
      if (path === '/admin/api/account/model-catalog' && req.method === 'DELETE') {
        const input = await bodyJson(req);
        const requested = Array.isArray(input.models) ? input.models : [input.model];
        const result = deleteSharedModelCatalogBatch(requested);
        if (!result.deleted.length && requested.length === 1) fail(404, 'MODEL_NOT_FOUND', '模型不存在');
        audit('admin_shared_models_deleted', null, {
          models: result.deleted, missing: result.missing, generation: result.generation,
        });
        return json(res, 200, { ok: true, ...result }), true;
      }
      if (path === '/admin/api/account/model-catalog/restore' && req.method === 'POST') {
        const input = await bodyJson(req);
        const requested = Array.isArray(input.models) ? input.models : [input.model];
        const result = restoreSharedModelCatalogBatch(requested);
        audit('admin_shared_models_restored', null, {
          models: result.restored, missing: result.missing, skippedActive: result.skippedActive, generation: result.generation,
        });
        return json(res, 200, { ok: true, ...result }), true;
      }

      if (path === '/admin/api/account/dashboard' && req.method === 'GET') {
        const total = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
        const verified = db.prepare('SELECT COUNT(*) AS count FROM users WHERE email_verified_at IS NOT NULL').get().count;
        const disabled = db.prepare(`SELECT COUNT(*) AS count FROM users WHERE status='disabled'`).get().count;
        const activeMemberships = db.prepare(`SELECT COUNT(*) AS count FROM memberships WHERE status='active' AND starts_at<=? AND expires_at>?`).get(nowIso(), nowIso()).count;
        const pendingOrders = db.prepare(`SELECT COUNT(*) AS count FROM membership_orders WHERE status='pending' AND expires_at>?`).get(nowIso()).count;
        return json(res, 200, { ok: true, stats: { totalUsers: total, verifiedUsers: verified, disabledUsers: disabled, activeMemberships, pendingOrders } }), true;
      }

      if (path === '/admin/api/account/users' && req.method === 'POST') {
        const input = await bodyJson(req);
        const email = normalizeEmail(input.email);
        if (!isEmail(email)) fail(400, 'INVALID_EMAIL', '请输入有效邮箱');
        if (!passwordValid(input.password)) fail(400, 'WEAK_PASSWORD', '初始密码至少 10 位');
        if (userByEmail(email)) fail(409, 'ACCOUNT_EXISTS', '该邮箱已存在');

        const emailAccess = ['verified', 'exempt', 'pending'].includes(input.emailAccess) ? input.emailAccess : 'verified';
        const freeDays = clampInt(input.freeDays, 0, 3650, freeConfig().days);
        const optionalLimit = (value, code, label) => {
          if (value === undefined || value === null || value === '') return null;
          const parsed = Number(value);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) fail(400, code, `${label}必须是 1–1000 的整数`);
          return parsed;
        };
        const maxDevicesOverride = optionalLimit(input.maxDevicesOverride, 'INVALID_DEVICE_LIMIT', '设备上限');
        const maxWindowsOverride = optionalLimit(input.maxWindowsOverride, 'INVALID_WINDOW_LIMIT', '窗口上限');
        const passwordHash = await encodePassword(input.password);
        const createdAt = nowIso();
        const active = emailAccess !== 'pending';
        const freeExpiresAt = active ? new Date(Date.now() + freeDays * DAY_MS).toISOString() : null;
        const emailVerifiedAt = emailAccess === 'verified' ? createdAt : null;
        const emailVerificationExempt = emailAccess === 'exempt' ? 1 : 0;
        const status = active ? 'active' : 'pending';

        const result = db.prepare(`INSERT INTO users(
          email,password_hash,status,email_verified_at,email_verification_exempt,free_expires_at,
          max_devices_override,max_windows_override,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
          email, passwordHash, status, emailVerifiedAt, emailVerificationExempt, freeExpiresAt,
          maxDevicesOverride, maxWindowsOverride, createdAt, createdAt,
        );
        const user = userById(Number(result.lastInsertRowid));
        audit('admin_user_created', user.id, {
          emailDomain: email.split('@')[1], emailAccess, freeDays, freeExpiresAt,
          maxDevicesOverride, maxWindowsOverride,
        });
        return json(res, 201, { ok: true, user: adminUserRow(user) }), true;
      }

      if (path === '/admin/api/account/users' && req.method === 'GET') {
        const query = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 120);
        const limit = clampInt(url.searchParams.get('limit'), 1, 1000, 300);
        const rows = query
          ? db.prepare('SELECT * FROM users WHERE email LIKE ? ORDER BY id DESC LIMIT ?').all(`%${query.replace(/[%_]/g, '')}%`, limit)
          : db.prepare('SELECT * FROM users ORDER BY id DESC LIMIT ?').all(limit);
        return json(res, 200, { ok: true, users: rows.map(adminUserRow) }), true;
      }

      const userMatch = path.match(/^\/admin\/api\/account\/users\/(\d+)$/);
      if (userMatch && req.method === 'GET') {
        const user = userById(Number(userMatch[1]));
        if (!user) fail(404, 'USER_NOT_FOUND', '用户不存在');
        const memberships = db.prepare(`${MEMBERSHIP_SELECT} WHERE m.user_id=? ORDER BY m.id DESC LIMIT 50`).all(user.id)
          .map(hydrateMembership).map(membershipPublic);
        const devices = db.prepare('SELECT id,device_id,platform,first_seen_at,last_seen_at FROM user_devices WHERE user_id=? ORDER BY last_seen_at DESC').all(user.id);
        return json(res, 200, { ok: true, user: adminUserRow(user), memberships, devices }), true;
      }
      if (userMatch && req.method === 'PATCH') {
        const user = userById(Number(userMatch[1]));
        if (!user) fail(404, 'USER_NOT_FOUND', '用户不存在');
        const input = await bodyJson(req);
        let email = user.email;
        if (input.email !== undefined) {
          email = normalizeEmail(input.email);
          if (!isEmail(email)) fail(400, 'INVALID_EMAIL', '请输入有效邮箱');
          const duplicate = userByEmail(email);
          if (duplicate && duplicate.id !== user.id) fail(409, 'ACCOUNT_EXISTS', '该邮箱已被其他用户使用');
        }
        const status = ['active', 'disabled', 'pending'].includes(input.status) ? input.status : user.status;
        const requestedLevel = input.userLevel === undefined ? userLevelCode(user) : String(input.userLevel || '').toLowerCase();
        if (!USER_LEVEL_CODES.has(requestedLevel)) fail(400, 'INVALID_USER_LEVEL', '用户等级必须是普通、深度或重度');
        let freeExpiresAt = input.freeExpiresAt === null ? null : (parseIso(input.freeExpiresAt) || user.free_expires_at);
        const membership = currentMembership(user.id);
        let membershipExpiresAt = membership?.expires_at || null;
        let updateMembershipExpiry = false;
        if (Object.prototype.hasOwnProperty.call(input, 'entitlementExpiresAt')) {
          if (membership) {
            const parsed = parseIso(input.entitlementExpiresAt);
            if (!parsed) fail(400, 'INVALID_ENTITLEMENT_EXPIRY', '会员有效期不能为空且必须是有效日期');
            if (Date.parse(parsed) <= Date.parse(membership.starts_at)) fail(400, 'INVALID_ENTITLEMENT_EXPIRY', '会员有效期必须晚于会员开始时间');
            membershipExpiresAt = parsed;
            updateMembershipExpiry = true;
          } else {
            freeExpiresAt = input.entitlementExpiresAt === null ? null : parseIso(input.entitlementExpiresAt);
            if (input.entitlementExpiresAt !== null && !freeExpiresAt) fail(400, 'INVALID_ENTITLEMENT_EXPIRY', '免费权益有效期格式无效');
          }
        }
        const maxDevicesOverride = input.maxDevicesOverride === null ? null : clampInt(input.maxDevicesOverride, 1, 1000, user.max_devices_override ?? 1);
        const maxWindowsOverride = input.maxWindowsOverride === null ? null : clampInt(input.maxWindowsOverride, 1, 1000, user.max_windows_override ?? 1);
        const changedAt = nowIso();
        db.exec('BEGIN IMMEDIATE');
        try {
          if (updateMembershipExpiry) {
            db.prepare('UPDATE memberships SET expires_at=? WHERE id=?').run(membershipExpiresAt, membership.id);
          }
          db.prepare(`UPDATE users SET email=?,status=?,free_expires_at=?,user_level=?,max_devices_override=?,max_windows_override=?,updated_at=? WHERE id=?`)
            .run(email, status, freeExpiresAt, requestedLevel, maxDevicesOverride, maxWindowsOverride, changedAt, user.id);
          if (status === 'disabled') {
            db.prepare('DELETE FROM user_window_leases WHERE session_id IN (SELECT id FROM user_sessions WHERE user_id=?)').run(user.id);
            db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(changedAt, user.id);
          }
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
        audit('admin_user_updated', user.id, {
          emailChanged: email !== user.email, status, userLevel: requestedLevel, freeExpiresAt, membershipId: membership?.id || null,
          membershipExpiresAt, maxDevicesOverride, maxWindowsOverride,
        });
        return json(res, 200, { ok: true, user: adminUserRow(userById(user.id)) }), true;
      }

      const adminPasswordMatch = path.match(/^\/admin\/api\/account\/users\/(\d+)\/password$/);
      if (adminPasswordMatch && req.method === 'POST') {
        const user = userById(Number(adminPasswordMatch[1]));
        if (!user) fail(404, 'USER_NOT_FOUND', '用户不存在');
        const input = await bodyJson(req);
        if (!passwordValid(input.password)) fail(400, 'WEAK_PASSWORD', '新密码至少 10 位，最多 128 位');
        const passwordHash = await encodePassword(input.password);
        const changedAt = nowIso();
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(passwordHash, changedAt, user.id);
          db.prepare('DELETE FROM user_window_leases WHERE session_id IN (SELECT id FROM user_sessions WHERE user_id=?)').run(user.id);
          db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(changedAt, user.id);
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
        audit('admin_user_password_changed', user.id, { allSessionsRevoked: true });
        return json(res, 200, { ok: true, user: adminUserRow(userById(user.id)), sessionsRevoked: true }), true;
      }

      const resetDevicesMatch = path.match(/^\/admin\/api\/account\/users\/(\d+)\/reset-devices$/);
      if (resetDevicesMatch && req.method === 'POST') {
        const user = userById(Number(resetDevicesMatch[1]));
        if (!user) fail(404, 'USER_NOT_FOUND', '用户不存在');
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('DELETE FROM user_sessions WHERE user_id=?').run(user.id);
          db.prepare('DELETE FROM user_devices WHERE user_id=?').run(user.id);
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
        audit('admin_devices_reset', user.id);
        return json(res, 200, { ok: true }), true;
      }

      const grantMatch = path.match(/^\/admin\/api\/account\/users\/(\d+)\/grant-membership$/);
      if (grantMatch && req.method === 'POST') {
        const user = userById(Number(grantMatch[1]));
        if (!user) fail(404, 'USER_NOT_FOUND', '用户不存在');
        const input = await bodyJson(req);
        const membership = grantMembership(user.id, input.planCode, 'admin');
        return json(res, 201, { ok: true, membership: membershipPublic(membership), user: adminUserRow(userById(user.id)) }), true;
      }

      const revokeMembershipMatch = path.match(/^\/admin\/api\/account\/memberships\/(\d+)\/revoke$/);
      if (revokeMembershipMatch && req.method === 'POST') {
        const row = db.prepare('SELECT * FROM memberships WHERE id=?').get(Number(revokeMembershipMatch[1]));
        if (!row) fail(404, 'MEMBERSHIP_NOT_FOUND', '会员记录不存在');
        db.prepare(`UPDATE memberships SET status='revoked' WHERE id=?`).run(row.id);
        audit('admin_membership_revoked', row.user_id, { membershipId: row.id });
        return json(res, 200, { ok: true }), true;
      }

      if (path === '/admin/api/account/plans' && req.method === 'GET') {
        return json(res, 200, { ok: true, plans: levelDefinitions() }), true;
      }
      const planMatch = path.match(/^\/admin\/api\/account\/plans\/([a-z0-9_-]{2,32})$/);
      if (planMatch && req.method === 'PUT') {
        const input = await bodyJson(req);
        if (planMatch[1] === 'normal') {
          const current = freeConfig();
          setSetting('account_free_days', clampInt(input.durationDays, 0, 3650, current.days));
          setSetting('account_free_max_devices', clampInt(input.maxDevices, 1, 1000, current.maxDevices));
          setSetting('account_free_max_windows', clampInt(input.maxWindows, 1, 1000, current.maxWindows));
          audit('admin_level_updated', null, { level: 'normal', ...freeConfig() });
          return json(res, 200, { ok: true }), true;
        }
        const plan = db.prepare("SELECT * FROM membership_plans WHERE code IN ('deep','heavy') AND code=?").get(planMatch[1]);
        if (!plan) fail(404, 'PLAN_NOT_FOUND', '用户等级不存在');
        const name = String(input.name || plan.name).slice(0, 120);
        const currentPricing = normalizePlanPricing(plan);
        const originalPriceCents = clampInt(input.originalPriceCents ?? input.priceCents, 0, 100000000, currentPricing.originalPriceCents);
        let promoPriceCents = input.promoPriceCents;
        promoPriceCents = promoPriceCents === null || promoPriceCents === undefined || promoPriceCents === '' ? null : Number(promoPriceCents);
        if (promoPriceCents !== null && (!Number.isInteger(promoPriceCents) || promoPriceCents < 0 || promoPriceCents > 100000000)) fail(400, 'INVALID_PROMO_PRICE', '促销价必须是有效金额');
        const promoEndsAt = input.promoEndsAt ? parseIso(input.promoEndsAt) : null;
        if (promoPriceCents !== null) {
          if (promoPriceCents >= originalPriceCents) fail(400, 'INVALID_PROMO_PRICE', '促销价必须低于原价');
          if (!promoEndsAt || Date.parse(promoEndsAt) <= Date.now()) fail(400, 'INVALID_PROMO_END', '促销结束时间必须晚于当前时间');
        }
        const durationDays = clampInt(input.durationDays, 1, 3650, plan.duration_days);
        const maxDevices = clampInt(input.maxDevices, 1, 1000, plan.max_devices);
        const maxWindows = clampInt(input.maxWindows, 1, 1000, plan.max_windows);
        const benefits = Array.isArray(input.benefits) ? input.benefits.map((item) => String(item).slice(0, 160)).slice(0, 20) : JSON.parse(plan.benefits_json || '[]');
        const enabled = input.enabled === undefined ? plan.enabled : (input.enabled ? 1 : 0);
        db.prepare(`UPDATE membership_plans SET name=?,price_cents=?,original_price_cents=?,promo_price_cents=?,promo_ends_at=?,duration_days=?,max_devices=?,max_windows=?,benefits_json=?,enabled=?,updated_at=? WHERE code=?`)
          .run(name, originalPriceCents, originalPriceCents, promoPriceCents, promoPriceCents === null ? null : promoEndsAt, durationDays, maxDevices, maxWindows, JSON.stringify(benefits), enabled, nowIso(), plan.code);
        audit('admin_plan_updated', null, { planCode: plan.code, originalPriceCents, promoPriceCents, promoEndsAt, durationDays, maxDevices, maxWindows, enabled: Boolean(enabled) });
        return json(res, 200, { ok: true }), true;
      }

      if (path === '/admin/api/account/settings' && req.method === 'GET') {
        return json(res, 200, { ok: true, settings: adminSettingsPublic() }), true;
      }
      if (path === '/admin/api/account/settings' && req.method === 'PUT') {
        const input = await bodyJson(req);
        const free = input.free || {};
        setSetting('account_free_days', clampInt(free.days, 0, 3650, freeConfig().days));
        setSetting('account_free_max_devices', clampInt(free.maxDevices, 1, 1000, freeConfig().maxDevices));
        setSetting('account_free_max_windows', clampInt(free.maxWindows, 1, 1000, freeConfig().maxWindows));
        setSetting('account_session_days', clampInt(input.sessionDays, 1, 365, sessionDays()));
        if (input.emailVerificationRequired !== undefined) {
          setSetting('account_email_verification_required', input.emailVerificationRequired ? '1' : '0');
        }
        if (input.entitlementLimitsEnabled !== undefined) {
          if (typeof input.entitlementLimitsEnabled !== 'boolean') {
            fail(400, 'INVALID_ENTITLEMENT_LIMITS_GATE', '权益限制开关必须是布尔值');
          }
          setSetting('account_entitlement_limits_enabled', input.entitlementLimitsEnabled ? '1' : '0');
        }

        const smtp = input.smtp || {};
        if (smtp.host !== undefined) {
          const host = String(smtp.host || '').trim();
          if (host && (!/^[A-Za-z0-9.-]{1,253}$/.test(host) || host.startsWith('.') || host.endsWith('.'))) fail(400, 'INVALID_SMTP_HOST', 'SMTP 主机格式无效');
          setSetting('smtp_host', host);
        }
        if (smtp.port !== undefined) setSetting('smtp_port', clampInt(smtp.port, 1, 65535, smtpConfig().port));
        if (smtp.secure !== undefined) setSetting('smtp_secure', smtp.secure ? '1' : '0');
        if (smtp.username !== undefined) setSetting('smtp_username', String(smtp.username || '').trim().slice(0, 254));
        if (smtp.fromEmail !== undefined) {
          const fromEmail = normalizeEmail(smtp.fromEmail);
          if (fromEmail && !isEmail(fromEmail)) fail(400, 'INVALID_SMTP_FROM', '发件邮箱格式无效');
          setSetting('smtp_from_email', fromEmail);
        }
        if (smtp.fromName !== undefined) setSetting('smtp_from_name', String(smtp.fromName || 'GPTWork').replace(/[\r\n]/g, ' ').slice(0, 120));
        if (smtp.password !== undefined && String(smtp.password)) setSecureSetting('smtp_password', String(smtp.password).slice(0, 512));
        if (smtp.clearPassword === true) setSecureSetting('smtp_password', '');

        if (Array.isArray(input.paymentMethods)) {
          for (const method of input.paymentMethods) {
            if (!['wechat', 'alipay'].includes(method.code)) continue;
            const payUrl = normalizeHttpsUrl(method.payUrl);
            if (payUrl === null) fail(400, 'INVALID_PAYMENT_URL', '支付跳转地址必须为空或 HTTPS 地址');
            db.prepare(`UPDATE payment_methods SET enabled=?,pay_url=?,instructions=?,updated_at=? WHERE code=?`)
              .run(method.enabled ? 1 : 0, payUrl, String(method.instructions || '').slice(0, 500), nowIso(), method.code);
          }
        }
        audit('admin_account_settings_updated', null, {
          smtpConfigured: smtpConfigured(), free: freeConfig(), sessionDays: sessionDays(),
          emailVerificationRequired: emailVerificationRequired(),
          entitlementLimitsEnabled: entitlementLimitsEnabled(),
        });
        return json(res, 200, { ok: true, settings: adminSettingsPublic() }), true;
      }

      if (path === '/admin/api/account/settings/test-email' && req.method === 'POST') {
        const input = await bodyJson(req);
        const email = normalizeEmail(input.email);
        if (!isEmail(email)) fail(400, 'INVALID_EMAIL', '请输入有效测试邮箱');
        if (TEST_EMAIL_MODE) {
          testOutbox.push({ to: email, purpose: 'test', subject: 'GPTWork 邮箱配置测试', text: 'SMTP 配置测试成功。', createdAt: nowIso() });
        } else {
          if (!smtpConfigured()) fail(503, 'EMAIL_NOT_CONFIGURED', 'SMTP 尚未完整配置');
          await sendSmtpMail(smtpConfig(), { to: email, subject: 'GPTWork 邮箱配置测试', text: '如果您收到这封邮件，说明 GPTWork SMTP 配置工作正常。' });
        }
        return json(res, 200, { ok: true }), true;
      }

      if (path === '/admin/api/account/orders' && req.method === 'GET') {
        const rows = db.prepare(`SELECT o.*,u.email,p.name AS plan_name,pm.name AS payment_name FROM membership_orders o
          JOIN users u ON u.id=o.user_id JOIN membership_plans p ON p.code=o.plan_code JOIN payment_methods pm ON pm.code=o.payment_method
          ORDER BY o.id DESC LIMIT 500`).all();
        return json(res, 200, { ok: true, orders: rows.map((row) => {
          const order = orderPublic(row);
          return { ...order, email: row.email, planName: order.planSnapshot.name, paymentName: row.payment_name };
        }) }), true;
      }
      const paidMatch = path.match(/^\/admin\/api\/account\/orders\/(\d+)\/mark-paid$/);
      if (paidMatch && req.method === 'POST') {
        const order = markOrderPaid(db.prepare('SELECT * FROM membership_orders WHERE id=?').get(Number(paidMatch[1])));
        return json(res, 200, { ok: true, order: orderPublic(order) }), true;
      }
      const cancelMatch = path.match(/^\/admin\/api\/account\/orders\/(\d+)\/cancel$/);
      if (cancelMatch && req.method === 'POST') {
        const order = db.prepare('SELECT * FROM membership_orders WHERE id=?').get(Number(cancelMatch[1]));
        if (!order) fail(404, 'ORDER_NOT_FOUND', '订单不存在');
        if (order.status !== 'pending') fail(409, 'ORDER_NOT_PENDING', '只有待支付订单可以取消');
        db.prepare(`UPDATE membership_orders SET status='cancelled' WHERE id=?`).run(order.id);
        audit('admin_order_cancelled', order.user_id, { orderId: order.id });
        return json(res, 200, { ok: true }), true;
      }

      if (path === '/admin/api/account/audit' && req.method === 'GET') {
        const rows = db.prepare('SELECT * FROM account_audit_log ORDER BY id DESC LIMIT 500').all();
        return json(res, 200, { ok: true, audit: rows }), true;
      }

      if (TEST_EMAIL_MODE && path === '/admin/api/account/test-outbox' && req.method === 'GET') {
        return json(res, 200, { ok: true, messages: testOutbox.slice(-50) }), true;
      }

      return false;
    } catch (error) {
      if (error instanceof AccountError) {
        replyError(res, error.status, error.code, error.message);
        return true;
      }
      throw error;
    }
  }

  return {
    handleApi,
    handleAdmin,
    accountSummary,
    testOutbox,
    markOrderPaidById(orderId, context = {}) {
      const autoSource = context?.source === 'okx_auto' || context?.source === 'zpay_auto';
      const paid = markOrderPaid(db.prepare('SELECT * FROM membership_orders WHERE id=?').get(Number(orderId)), { allowExpiredPending: autoSource });
      if (context?.source === 'okx_auto') {
        audit('order_auto_paid_okx', paid.user_id, {
          orderId: paid.id, depositId: context.depositId || '', txId: context.txId || '',
          amount: context.amount || '', chain: context.chain || '', depositTs: context.depositTs || '',
        });
      }
      if (context?.source === 'zpay_auto') {
        audit('order_auto_paid_zpay', paid.user_id, {
          orderId: paid.id, tradeNo: context.tradeNo || '', merchantTradeNo: context.merchantTradeNo || '',
          channel: context.channel || '', amount: context.amount || '',
        });
      }
      return orderPublic(paid);
    },
  };
}

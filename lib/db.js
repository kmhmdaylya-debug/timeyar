'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, generateSessionToken, SESSION_DAYS } = require('./auth');
const { ensureHolidaysSeeded } = require('./holidays');

// Data location can be overridden for tests / deployments without changing
// the default (data/timeyar.db next to the project root).
const DATA_DIR = process.env.TIMEYAR_DATA_DIR
  ? path.resolve(process.env.TIMEYAR_DATA_DIR)
  : process.env.TIMEYAR_DB_PATH
    ? path.dirname(path.resolve(process.env.TIMEYAR_DB_PATH))
    : path.join(__dirname, '..', 'data');
const DB_PATH = process.env.TIMEYAR_DB_PATH
  ? path.resolve(process.env.TIMEYAR_DB_PATH)
  : path.join(DATA_DIR, 'timeyar.db');

// Pre-existing (single-company) data is moved into this company. The slug is
// reserved, so public registration can never claim it.
const DEFAULT_COMPANY_SLUG = 'timeyar';
const DEFAULT_COMPANY_NAME = 'شرکت پیش‌فرض';

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  dbInstance = new DatabaseSync(DB_PATH);
  dbInstance.exec('PRAGMA foreign_keys = ON;');
  dbInstance.exec('PRAGMA journal_mode = WAL;');

  migrate(dbInstance);
  ensureHolidaysSeeded(dbInstance, 1405);
  seedIfEmpty(dbInstance);

  return dbInstance;
}

function columnNames(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
}

function addColumnIfMissing(db, table, column, definition) {
  if (!columnNames(db, table).has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('employee', 'manager')) DEFAULT 'employee',
      department TEXT NOT NULL DEFAULT '',
      job_title TEXT NOT NULL DEFAULT '',
      overtime_mode TEXT NOT NULL CHECK(overtime_mode IN ('daily', 'monthly')) DEFAULT 'daily',
      daily_target_minutes INTEGER NOT NULL DEFAULT 240,
      monthly_target_minutes INTEGER NOT NULL DEFAULT 5280,
      hourly_rate INTEGER NOT NULL DEFAULT 0,
      overtime_multiplier REAL NOT NULL DEFAULT 1.4,
      company_id INTEGER REFERENCES companies(id),
      is_active INTEGER NOT NULL DEFAULT 1,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      legacy_username TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS attendance_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      work_date TEXT NOT NULL,
      check_in TEXT NOT NULL,
      check_out TEXT,
      check_out_next_day INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      manager_note TEXT NOT NULL DEFAULT '',
      approved INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'clock',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_logs_user_date ON attendance_logs(user_id, work_date);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    -- Official Iranian holidays, shared by every company.
    CREATE TABLE IF NOT EXISTS holidays (
      work_date TEXT PRIMARY KEY,
      jalali_date TEXT NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'official-1405',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_holidays_jalali ON holidays(jalali_date);

    -- Per-company holiday overrides: is_holiday=1 adds a company holiday,
    -- is_holiday=0 marks an official holiday as a working day for this
    -- company only. Official rows are never modified by a company.
    CREATE TABLE IF NOT EXISTS company_holidays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      work_date TEXT NOT NULL,
      jalali_date TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      is_holiday INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      UNIQUE(company_id, work_date)
    );
    CREATE INDEX IF NOT EXISTS idx_company_holidays_company_date
      ON company_holidays(company_id, work_date);

    -- Site creator (owner) account: separate from every company user.
    CREATE TABLE IF NOT EXISTS creator_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS creator_sessions (
      token TEXT PRIMARY KEY,
      creator_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (creator_id) REFERENCES creator_accounts(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_creator_sessions_creator
      ON creator_sessions(creator_id);

    CREATE TABLE IF NOT EXISTS app_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  // Columns added to pre-existing users tables.
  addColumnIfMissing(db, 'companies', 'is_active', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'users', 'company_id', 'INTEGER REFERENCES companies(id)');
  addColumnIfMissing(db, 'users', 'is_active', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'users', 'legacy_username', 'TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_legacy_username
      ON users(legacy_username) WHERE legacy_username IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id);
  `);

  migrateToMultiCompany(db);
}

function ensureDefaultCompany(db) {
  const existing = db
    .prepare('SELECT * FROM companies WHERE slug = ?')
    .get(DEFAULT_COMPANY_SLUG);
  if (existing) return existing;
  const info = db
    .prepare('INSERT INTO companies (name, slug, is_active, created_at) VALUES (?, ?, 1, ?)')
    .run(DEFAULT_COMPANY_NAME, DEFAULT_COMPANY_SLUG, new Date().toISOString());
  return db.prepare('SELECT * FROM companies WHERE id = ?').get(info.lastInsertRowid);
}

function backupDb(db, prefix) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const backupPath = path.join(DATA_DIR, `${prefix}-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  return backupPath;
}

/**
 * One-time migration of a pre-existing single-company database:
 * - every existing user joins the default company (slug "timeyar"),
 * - usernames become <local>.timeyar; the old username is kept in
 *   legacy_username and still works for login, so nobody is locked out,
 * - global custom holidays move to the default company's holidays.
 * A timestamped backup is written before anything is transformed.
 */
function migrateToMultiCompany(db) {
  const name = 'multi-company-v1';
  if (db.prepare('SELECT 1 FROM app_migrations WHERE name = ?').get(name)) return;

  const orphanUsers = db
    .prepare('SELECT * FROM users WHERE company_id IS NULL ORDER BY id ASC')
    .all();
  const customHolidays = db
    .prepare("SELECT * FROM holidays WHERE source = 'custom' ORDER BY work_date ASC")
    .all();

  if (orphanUsers.length === 0 && customHolidays.length === 0) {
    // Fresh database: nothing to transform (seed creates the default company).
    db.prepare('INSERT INTO app_migrations (name, applied_at) VALUES (?, ?)').run(
      name, new Date().toISOString()
    );
    return;
  }

  backupDb(db, 'before-multi-company');

  db.exec('BEGIN IMMEDIATE');
  try {
    const company = ensureDefaultCompany(db);
    const taken = new Set(
      db.prepare('SELECT username FROM users').all().map((r) => r.username)
    );
    const takenLegacy = new Set(
      db.prepare('SELECT legacy_username FROM users WHERE legacy_username IS NOT NULL')
        .all().map((r) => r.legacy_username)
    );

    for (const user of orphanUsers) {
      const oldUsername = String(user.username).toLowerCase();
      let local = oldUsername.split('.')[0].replace(/[^a-z0-9_-]/g, '') || 'user';
      if (!/^[a-z]/.test(local)) local = `u${local}`;
      let candidate = `${local}.${DEFAULT_COMPANY_SLUG}`;
      let suffix = 2;
      while (taken.has(candidate) && candidate !== oldUsername) {
        candidate = `${local}${suffix}.${DEFAULT_COMPANY_SLUG}`;
        suffix += 1;
      }
      taken.delete(oldUsername);
      taken.add(candidate);
      const legacy =
        candidate !== oldUsername && !takenLegacy.has(oldUsername) ? oldUsername : null;
      if (legacy) takenLegacy.add(legacy);
      db.prepare(
        'UPDATE users SET company_id = ?, username = ?, legacy_username = ? WHERE id = ?'
      ).run(company.id, candidate, legacy, user.id);
    }

    const insertCompanyHoliday = db.prepare(`
      INSERT OR IGNORE INTO company_holidays
        (company_id, work_date, jalali_date, title, is_holiday, created_at)
      VALUES (?, ?, ?, ?, 1, ?)
    `);
    for (const h of customHolidays) {
      insertCompanyHoliday.run(company.id, h.work_date, h.jalali_date, h.title, h.created_at);
    }
    db.prepare("DELETE FROM holidays WHERE source = 'custom'").run();

    db.prepare('INSERT INTO app_migrations (name, applied_at) VALUES (?, ?)').run(
      name, new Date().toISOString()
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function sanitizeCompany(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    is_active: row.is_active === undefined ? true : Boolean(row.is_active),
    created_at: row.created_at || null,
  };
}

// Rows are expected to carry company_name/company_slug (joined) when available.
function sanitizeUser(row) {
  if (!row) return null;
  const company =
    row.company_id != null
      ? {
          id: row.company_id,
          name: row.company_name || '',
          slug: row.company_slug || '',
          is_active: row.company_is_active === undefined ? true : Boolean(row.company_is_active),
        }
      : null;
  return {
    id: row.id,
    username: row.username,
    username_local: company && row.username.endsWith(`.${company.slug}`)
      ? row.username.slice(0, -(company.slug.length + 1))
      : row.username.split('.')[0],
    full_name: row.full_name,
    role: row.role,
    department: row.department,
    job_title: row.job_title,
    overtime_mode: row.overtime_mode,
    daily_target_minutes: row.daily_target_minutes,
    monthly_target_minutes: row.monthly_target_minutes,
    hourly_rate: row.hourly_rate,
    overtime_multiplier: row.overtime_multiplier,
    company_id: row.company_id ?? null,
    company,
    is_active: row.is_active === undefined ? true : Boolean(row.is_active),
    must_change_password: Boolean(row.must_change_password),
    created_at: row.created_at,
  };
}

const USER_WITH_COMPANY_SELECT = `
  SELECT u.*, c.name AS company_name, c.slug AS company_slug,
         c.is_active AS company_is_active
  FROM users u LEFT JOIN companies c ON c.id = u.company_id
`;

function getUserRowById(id) {
  const db = getDb();
  return db.prepare(`${USER_WITH_COMPANY_SELECT} WHERE u.id = ?`).get(id) || null;
}

function seedIfEmpty(db) {
  const count = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (count > 0) return;

  // Fresh install keeps the documented seed manager, now inside the default
  // company as manager.timeyar; the old "manager" name still logs in.
  const company = ensureDefaultCompany(db);
  db.prepare(`
    INSERT INTO users (
      username, legacy_username, full_name, password_hash, role, department, job_title,
      overtime_mode, daily_target_minutes, monthly_target_minutes,
      hourly_rate, overtime_multiplier, company_id, is_active,
      must_change_password, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
  `).run(
    `manager.${DEFAULT_COMPANY_SLUG}`,
    'manager',
    'سارا رضایی',
    hashPassword('admin1234'),
    'manager',
    'مدیریت',
    'مدیر منابع انسانی و تیم',
    'daily',
    480,
    10560,
    250000,
    1.4,
    company.id,
    new Date().toISOString()
  );
}

function createSession(userId) {
  const db = getDb();
  const token = generateSessionToken();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_DAYS * 86400000);
  db.prepare(
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  ).run(token, userId, now.toISOString(), expires.toISOString());
  return token;
}

function getUserBySession(token) {
  if (!token) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT u.*, c.name AS company_name, c.slug AS company_slug,
              c.is_active AS company_is_active, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN companies c ON c.id = u.company_id
       WHERE s.token = ?`
    )
    .get(token);
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  // Deactivated users / companies lose access immediately.
  if (!row.is_active || (row.company_id != null && !row.company_is_active)) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return sanitizeUser(row);
}

function deleteSession(token) {
  if (!token) return;
  const db = getDb();
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

function getLogsForUserRange(userId, startDate, endDate) {
  const db = getDb();
  return db
    .prepare(
      `SELECT * FROM attendance_logs
       WHERE user_id = ? AND work_date >= ? AND work_date <= ?
       ORDER BY work_date DESC, check_in DESC, id DESC`
    )
    .all(userId, startDate, endDate);
}

function getOpenLogForUser(userId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT * FROM attendance_logs
       WHERE user_id = ? AND check_out IS NULL
       ORDER BY id DESC LIMIT 1`
    )
    .get(userId);
}

function sanitizeCreator(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    full_name: row.full_name,
    created_at: row.created_at,
  };
}

function createCreatorSession(creatorId) {
  const db = getDb();
  const token = generateSessionToken();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_DAYS * 86400000);
  db.prepare(
    'INSERT INTO creator_sessions (token, creator_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  ).run(token, creatorId, now.toISOString(), expires.toISOString());
  return token;
}

function getCreatorBySession(token) {
  if (!token) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT ca.*, cs.expires_at
       FROM creator_sessions cs
       JOIN creator_accounts ca ON ca.id = cs.creator_id
       WHERE cs.token = ?`
    )
    .get(token);
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM creator_sessions WHERE token = ?').run(token);
    return null;
  }
  return sanitizeCreator(row);
}

function deleteCreatorSession(token) {
  if (!token) return;
  const db = getDb();
  db.prepare('DELETE FROM creator_sessions WHERE token = ?').run(token);
}

module.exports = {
  DATA_DIR,
  DB_PATH,
  DEFAULT_COMPANY_SLUG,
  DEFAULT_COMPANY_NAME,
  USER_WITH_COMPANY_SELECT,
  getDb,
  sanitizeUser,
  sanitizeCompany,
  getUserRowById,
  createSession,
  getUserBySession,
  deleteSession,
  sanitizeCreator,
  createCreatorSession,
  getCreatorBySession,
  deleteCreatorSession,
  getLogsForUserRange,
  getOpenLogForUser,
};

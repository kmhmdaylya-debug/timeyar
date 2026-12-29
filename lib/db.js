'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, generateSessionToken, SESSION_DAYS } = require('./auth');
const { ensureHolidaysSeeded } = require('./holidays');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'timeyar.db');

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
  removeExistingNonManagerAccounts(dbInstance);

  return dbInstance;
}

function migrate(db) {
  db.exec(`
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

    CREATE TABLE IF NOT EXISTS holidays (
      work_date TEXT PRIMARY KEY,
      jalali_date TEXT NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'official-1405',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_holidays_jalali ON holidays(jalali_date);
  `);
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    full_name: row.full_name,
    role: row.role,
    department: row.department,
    job_title: row.job_title,
    overtime_mode: row.overtime_mode,
    daily_target_minutes: row.daily_target_minutes,
    monthly_target_minutes: row.monthly_target_minutes,
    hourly_rate: row.hourly_rate,
    overtime_multiplier: row.overtime_multiplier,
    created_at: row.created_at,
  };
}

function seedIfEmpty(db) {
  const count = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (count > 0) return;

  const nowIso = new Date().toISOString();
  const insertUser = db.prepare(`
    INSERT INTO users (
      username, full_name, password_hash, role, department, job_title,
      overtime_mode, daily_target_minutes, monthly_target_minutes,
      hourly_rate, overtime_multiplier, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Initial manager account
  insertUser.run(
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
    nowIso
  );

}

// Run once so employees added by the manager afterwards survive restarts.
function removeExistingNonManagerAccounts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const name = 'remove-existing-non-manager-accounts-v1';
  if (db.prepare('SELECT 1 FROM app_migrations WHERE name = ?').get(name)) return;

  const hasEmployees = db.prepare("SELECT 1 FROM users WHERE role <> 'manager' LIMIT 1").get();
  if (hasEmployees) {
    if (!db.prepare("SELECT 1 FROM users WHERE role = 'manager' LIMIT 1").get()) {
      throw new Error('Cannot remove accounts without an existing manager.');
    }
    const backupPath = path.join(DATA_DIR, `before-account-cleanup-${Date.now()}.db`);
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    // Foreign keys cascade to the removed accounts' sessions and attendance logs.
    db.prepare("DELETE FROM users WHERE role <> 'manager'").run();
    db.prepare('INSERT INTO app_migrations (name, applied_at) VALUES (?, ?)').run(
      name, new Date().toISOString()
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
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
      `SELECT u.*, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`
    )
    .get(token);
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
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

module.exports = {
  DB_PATH,
  getDb,
  sanitizeUser,
  createSession,
  getUserBySession,
  deleteSession,
  getLogsForUserRange,
  getOpenLogForUser,
};

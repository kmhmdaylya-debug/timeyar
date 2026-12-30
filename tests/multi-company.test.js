'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');

async function startServer(t, dataDir) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'timeyar-multi-'));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', TIMEYAR_DATA_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  server.stderr.on('data', (c) => { stderr += c; });
  const base = await new Promise((resolve, reject) => {
    let out = '';
    server.stdout.on('data', (chunk) => {
      out += chunk;
      const m = out.match(/http:\/\/[^\s]+/);
      if (m) resolve(m[0]);
    });
    server.on('error', reject);
    server.on('exit', (code) => reject(new Error(`Server exited ${code}: ${stderr}`)));
  });
  const stop = async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
  };
  t.after(async () => {
    await stop();
    if (!dataDir) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { base, dir, stop };
}

function client(base) {
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* CSV etc. */ }
    return { status: res.status, body: json, text };
  };
  return {
    get: (url) => call('GET', url),
    post: (url, body) => call('POST', url, body ?? {}),
    patch: (url, body) => call('PATCH', url, body),
    del: (url) => call('DELETE', url),
  };
}

async function registerCompany(base, slug, local = 'sara') {
  const c = client(base);
  const res = await c.post('/api/auth/register-company', {
    company_name: `شرکت ${slug}`,
    company_slug: slug,
    full_name: 'مدیر شرکت',
    username: local,
    password: 'secret1',
    password_confirm: 'secret1',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { client: c, user: res.body.user, company: res.body.company };
}

test('company registration: slug rules, duplicates, same local in two companies', async (t) => {
  const { base } = await startServer(t);
  const anon = client(base);

  for (const slug of ['timeyar', 'admin', 'Bad Slug', 'ab', '-abc', 'abc-']) {
    const res = await anon.post('/api/auth/register-company', {
      company_name: 'شرکت تست', company_slug: slug, full_name: 'مدیر تست',
      username: 'sara', password: 'secret1',
    });
    assert.equal(res.status, 400, `${slug}: ${JSON.stringify(res.body)}`);
  }

  const a = await registerCompany(base, 'telegram');
  assert.equal(a.user.username, 'sara.telegram');
  assert.equal(a.user.must_change_password, false);
  assert.equal(a.company.slug, 'telegram');

  const dupSlug = await anon.post('/api/auth/register-company', {
    company_name: 'شرکت دیگر', company_slug: 'telegram', full_name: 'مدیر دیگر',
    username: 'mina', password: 'secret1',
  });
  assert.equal(dupSlug.status, 409);

  const b = await registerCompany(base, 'digikala');
  assert.equal(b.user.username, 'sara.digikala');

  // Same employee local name in both companies is fine.
  const empA = await a.client.post('/api/manager/users', {
    username: 'ali', full_name: 'علی تلگرام', password: 'temp123',
  });
  assert.equal(empA.status, 201);
  assert.equal(empA.body.user.username, 'ali.telegram');
  assert.equal(empA.body.user.must_change_password, true);

  const empB = await b.client.post('/api/manager/users', {
    username: 'ali.digikala', full_name: 'علی دیجی‌کالا', password: 'temp123',
  });
  assert.equal(empB.status, 201, 'full username with matching suffix is accepted');
  assert.equal(empB.body.user.username, 'ali.digikala');

  const dupLocal = await a.client.post('/api/manager/users', {
    username: 'ali', full_name: 'علی دوم', password: 'temp123',
  });
  assert.equal(dupLocal.status, 409);

  const wrongSuffix = await a.client.post('/api/manager/users', {
    username: 'reza.digikala', full_name: 'رضا', password: 'temp123',
  });
  assert.equal(wrongSuffix.status, 400);

  // Client-supplied company_id is ignored.
  const sneaky = await a.client.post('/api/manager/users', {
    username: 'mina', full_name: 'مینا', password: 'temp123', company_id: b.company.id,
  });
  assert.equal(sneaky.status, 201);
  assert.equal(sneaky.body.user.company_id, a.company.id);
  assert.equal(sneaky.body.user.username, 'mina.telegram');
});

test('tenant isolation: manager A cannot touch company B data', async (t) => {
  const { base } = await startServer(t);
  const a = await registerCompany(base, 'alpha');
  const b = await registerCompany(base, 'beta');

  const empB = (await b.client.post('/api/manager/users', {
    username: 'ali', full_name: 'کارمند بتا', password: 'temp123',
  })).body.user;
  await a.client.post('/api/manager/users', {
    username: 'ali', full_name: 'کارمند آلفا', password: 'temp123',
  });

  const overviewB = await b.client.get('/api/manager/overview');
  const today = overviewB.body.now.workDate;
  const month = overviewB.body.month.monthKey;
  const log = await b.client.post('/api/attendance/logs', {
    user_id: empB.id, work_date: today, check_in: '08:00', check_out: '12:00', approved: true,
  });
  assert.equal(log.status, 201);
  const logId = log.body.log.id;

  // Overview / export of A contain no B data.
  const overviewA = await a.client.get('/api/manager/overview');
  assert.equal(overviewA.status, 200);
  assert.ok(!JSON.stringify(overviewA.body).includes('کارمند بتا'));
  assert.ok(overviewA.body.employees.every((e) => e.user.company_id === a.company.id));
  const exportAllA = await a.client.get(`/api/manager/export?month=${month}`);
  assert.equal(exportAllA.status, 200);
  assert.ok(!exportAllA.text.includes('کارمند بتا'));

  // Every cross-company operation is a 404.
  const attempts = [
    await a.client.get(`/api/manager/users/${empB.id}/summary`),
    await a.client.patch(`/api/manager/users/${empB.id}`, { full_name: 'هک شده' }),
    await a.client.del(`/api/manager/users/${empB.id}`),
    await a.client.post(`/api/manager/users/${empB.id}/active`, { is_active: false }),
    await a.client.post(`/api/manager/users/${empB.id}/approve-month`, { month }),
    await a.client.get(`/api/manager/export?month=${month}&userId=${empB.id}`),
    await a.client.patch(`/api/attendance/logs/${logId}`, { check_in: '09:00' }),
    await a.client.del(`/api/attendance/logs/${logId}`),
    await a.client.post('/api/attendance/logs', {
      user_id: empB.id, work_date: today, check_in: '13:00', check_out: '14:00',
    }),
    await a.client.post('/api/attendance/logs/batch', {
      user_id: empB.id,
      entries: [{ work_date: today, check_in: '13:00', check_out: '14:00' }],
    }),
  ];
  for (const res of attempts) assert.equal(res.status, 404, JSON.stringify(res.body));

  // B's employee is untouched.
  const summaryB = await b.client.get(`/api/manager/users/${empB.id}/summary`);
  assert.equal(summaryB.status, 200);
  assert.equal(summaryB.body.user.full_name, 'کارمند بتا');
  assert.equal(summaryB.body.user.is_active, true);
  assert.equal(summaryB.body.summary.totals.entries_count, 1);

  // Employee cannot use manager endpoints.
  const empClient = client(base);
  const login = await empClient.post('/api/auth/login', {
    username: 'ali.beta', password: 'temp123',
  });
  assert.equal(login.status, 200);
  await empClient.post('/api/auth/change-password', {
    current_password: 'temp123', new_password: 'newpass1',
  });
  assert.equal((await empClient.get('/api/manager/overview')).status, 403);
  assert.equal((await empClient.post('/api/manager/users', {
    username: 'x1', full_name: 'ایکس', password: 'temp123',
  })).status, 403);
  assert.equal((await empClient.get(`/api/manager/users/${empB.id}/summary`)).status, 403);
});

test('company holidays are isolated; official holidays stay shared', async (t) => {
  const { base } = await startServer(t);
  const a = await registerCompany(base, 'alpha');
  const b = await registerCompany(base, 'beta');

  const overview = await a.client.get('/api/manager/overview');
  const month = overview.body.month.monthKey;
  const calA = await a.client.get(`/api/holidays/calendar?month=${month}`);
  const workingDay = calA.body.days.find((d) => !d.is_holiday);
  const officialDay = calA.body.days.find(
    (d) => d.is_official_holiday && d.holiday_source !== 'custom'
  );
  assert.ok(workingDay, 'a working day exists in the month');

  // A adds a company holiday; B does not see it.
  const added = await a.client.post('/api/holidays', {
    work_date: workingDay.work_date, title: 'تعطیلی شرکت آلفا',
  });
  assert.equal(added.status, 201);
  const listA = await a.client.get(`/api/holidays?month=${month}`);
  const listB = await b.client.get(`/api/holidays?month=${month}`);
  assert.ok(listA.body.holidays.some((h) => h.title === 'تعطیلی شرکت آلفا'));
  assert.ok(!listB.body.holidays.some((h) => h.title === 'تعطیلی شرکت آلفا'));

  // B cannot delete A's override; A deleting it does not affect B/official.
  assert.equal((await b.client.del(`/api/holidays/${workingDay.work_date}`)).status, 404);
  assert.equal((await a.client.del(`/api/holidays/${workingDay.work_date}`)).status, 200);
  const listA2 = await a.client.get(`/api/holidays?month=${month}`);
  assert.ok(!listA2.body.holidays.some((h) => h.work_date === workingDay.work_date));

  if (officialDay) {
    // A marks the official holiday as a working day for A only.
    await a.client.post('/api/holidays', {
      work_date: officialDay.work_date, is_holiday: false,
    });
    const afterA = await a.client.get(`/api/holidays?month=${month}`);
    const afterB = await b.client.get(`/api/holidays?month=${month}`);
    assert.ok(!afterA.body.holidays.some((h) => h.work_date === officialDay.work_date));
    assert.ok(afterB.body.holidays.some((h) => h.work_date === officialDay.work_date));
    // Removing A's override brings the official holiday back for A.
    assert.equal((await a.client.del(`/api/holidays/${officialDay.work_date}`)).status, 200);
    const restored = await a.client.get(`/api/holidays?month=${month}`);
    const row = restored.body.holidays.find((h) => h.work_date === officialDay.work_date);
    assert.ok(row && row.source !== 'custom');
  }
});

test('forced password change, manager reset, deactivation', async (t) => {
  const { base } = await startServer(t);
  const a = await registerCompany(base, 'alpha');
  const emp = (await a.client.post('/api/manager/users', {
    username: 'ali', full_name: 'علی', password: 'temp123',
  })).body.user;

  const empClient = client(base);
  const login = await empClient.post('/api/auth/login', {
    username: 'ali.alpha', password: 'temp123',
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.must_change_password, true);

  // Server blocks everything except me/logout/change-password.
  const blocked = await empClient.get('/api/dashboard');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'must_change_password');
  assert.equal((await empClient.post('/api/attendance/check-in', {})).status, 403);
  assert.equal((await empClient.get('/api/auth/me')).status, 200);

  assert.equal((await empClient.post('/api/auth/change-password', {
    current_password: 'wrong', new_password: 'newpass1',
  })).status, 403);
  assert.equal((await empClient.post('/api/auth/change-password', {
    current_password: 'temp123', new_password: 'temp123',
  })).status, 400);
  const changed = await empClient.post('/api/auth/change-password', {
    current_password: 'temp123', new_password: 'newpass1',
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.user.must_change_password, false);
  assert.equal((await empClient.get('/api/dashboard')).status, 200);
  assert.equal((await empClient.post('/api/attendance/check-in', {})).status, 201);

  // Manager reset: old session dies, new temp password forces a change again.
  const reset = await a.client.patch(`/api/manager/users/${emp.id}`, { password: 'temp456' });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.user.must_change_password, true);
  assert.equal((await empClient.get('/api/auth/me')).status, 401);
  const relogin = await empClient.post('/api/auth/login', {
    username: 'ali.alpha', password: 'temp456',
  });
  assert.equal(relogin.status, 200);
  assert.equal(relogin.body.user.must_change_password, true);
  await empClient.post('/api/auth/change-password', {
    current_password: 'temp456', new_password: 'finalpass1',
  });

  // Deactivation: session dies, login blocked, records preserved.
  const off = await a.client.post(`/api/manager/users/${emp.id}/active`, { is_active: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.user.is_active, false);
  assert.equal((await empClient.get('/api/auth/me')).status, 401);
  assert.equal((await empClient.post('/api/auth/login', {
    username: 'ali.alpha', password: 'finalpass1',
  })).status, 403);
  const overview = await a.client.get('/api/manager/overview');
  const listed = overview.body.employees.find((e) => e.user.id === emp.id);
  assert.ok(listed && listed.user.is_active === false);
  assert.equal(listed.totals.entries_count, 1, 'attendance records are preserved');

  // Reactivation restores login. Self/last-manager protections hold.
  await a.client.post(`/api/manager/users/${emp.id}/active`, { is_active: true });
  assert.equal((await empClient.post('/api/auth/login', {
    username: 'ali.alpha', password: 'finalpass1',
  })).status, 200);
  assert.equal((await a.client.post(`/api/manager/users/${a.user.id}/active`, {
    is_active: false,
  })).status, 400);
  assert.equal((await a.client.del(`/api/manager/users/${a.user.id}`)).status, 400);
});

test('migration: legacy DB keeps users/logs/holidays, legacy username still logs in', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeyar-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Build a pre-multi-company database with the old schema.
  const { hashPassword } = require('../lib/auth');
  const db = new DatabaseSync(path.join(dir, 'timeyar.db'));
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'employee', department TEXT NOT NULL DEFAULT '',
      job_title TEXT NOT NULL DEFAULT '', overtime_mode TEXT NOT NULL DEFAULT 'daily',
      daily_target_minutes INTEGER NOT NULL DEFAULT 240,
      monthly_target_minutes INTEGER NOT NULL DEFAULT 5280,
      hourly_rate INTEGER NOT NULL DEFAULT 0,
      overtime_multiplier REAL NOT NULL DEFAULT 1.4, created_at TEXT NOT NULL
    );
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE attendance_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      work_date TEXT NOT NULL, check_in TEXT NOT NULL, check_out TEXT,
      check_out_next_day INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '',
      manager_note TEXT NOT NULL DEFAULT '', approved INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'clock', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE holidays (work_date TEXT PRIMARY KEY, jalali_date TEXT NOT NULL,
      title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'official-1405', created_at TEXT NOT NULL);
    CREATE TABLE app_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO app_migrations VALUES ('remove-existing-non-manager-accounts-v1', 'now');
  `);
  const ins = db.prepare(
    'INSERT INTO users (username, full_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  ins.run('manager', 'مدیر قدیمی', hashPassword('admin1234'), 'manager', 'now');
  const empId = ins.run('ali', 'علی قدیمی', hashPassword('temp123'), 'employee', 'now').lastInsertRowid;
  db.prepare(
    "INSERT INTO attendance_logs (user_id, work_date, check_in, check_out, created_at, updated_at) VALUES (?, '2026-12-29', '08:00', '12:00', 'now', 'now')"
  ).run(empId);
  db.prepare(
    "INSERT INTO holidays VALUES ('2026-12-31', '1405-10-10', 'تعطیلی قدیمی شرکت', 'custom', 'now')"
  ).run();
  db.close();

  const first = await startServer(t, dir);
  const mgr = client(first.base);
  const login = await mgr.post('/api/auth/login', { username: 'manager', password: 'admin1234' });
  assert.equal(login.status, 200, 'legacy username still works');
  assert.equal(login.body.user.username, 'manager.timeyar');
  assert.equal(login.body.company.slug, 'timeyar');

  const overview = await mgr.get('/api/manager/overview');
  const ali = overview.body.employees.find((e) => e.user.full_name === 'علی قدیمی');
  assert.ok(ali, 'legacy employee preserved');
  assert.equal(ali.user.username, 'ali.timeyar');

  const holidays = await mgr.get('/api/holidays?month=1405-10');
  assert.ok(holidays.body.holidays.some((h) => h.title === 'تعطیلی قدیمی شرکت' && h.source === 'custom'));

  const backups = fs.readdirSync(dir).filter((n) => n.startsWith('before-multi-company-'));
  assert.equal(backups.length, 1, 'timestamped backup written before migration');
  await first.stop();

  // Restart is idempotent: no second backup, data unchanged.
  const second = await startServer(t, dir);
  const mgr2 = client(second.base);
  assert.equal((await mgr2.post('/api/auth/login', {
    username: 'ali.timeyar', password: 'temp123',
  })).status, 200, 'canonical username works too');
  assert.equal(
    fs.readdirSync(dir).filter((n) => n.startsWith('before-multi-company-')).length,
    1
  );
  await second.stop();
});

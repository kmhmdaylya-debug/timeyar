'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const ROOT = path.join(__dirname, '..');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeyar-creator-'));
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
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { base, dir };
}

// Cookie-jar client that keeps every cookie (user + creator sessions apart).
function client(base) {
  const jar = new Map();
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(jar.size ? { Cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        if (value) jar.set(name, value); else jar.delete(name);
      }
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, body: json, text };
  };
  return {
    get: (url) => call('GET', url),
    post: (url, body) => call('POST', url, body ?? {}),
  };
}

async function registerCompany(base, slug) {
  const c = client(base);
  const res = await c.post('/api/auth/register-company', {
    company_name: `شرکت ${slug}`,
    company_slug: slug,
    full_name: 'مدیر شرکت',
    username: 'sara',
    password: 'secret1',
    password_confirm: 'secret1',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { client: c, user: res.body.user, company: res.body.company };
}

test('creator panel: setup once, auth separation, overview/detail, deactivate, reset', async (t) => {
  const { base } = await startServer(t);
  const anon = client(base);
  const creator = client(base);

  // Page is served at /creator.
  const page = await anon.get('/creator');
  assert.equal(page.status, 200);
  assert.match(page.text, /پنل سازنده تایم‌یار/);
  const pageSlash = await anon.get('/creator/');
  assert.equal(pageSlash.status, 200);
  assert.match(pageSlash.text, /پنل سازنده تایم‌یار/);

  // Unauthenticated creator APIs are closed.
  let status = await anon.get('/api/creator/status');
  assert.equal(status.body.setup_required, true);
  assert.equal(status.body.authenticated, false);
  assert.equal((await anon.get('/api/creator/overview')).status, 401);
  assert.equal((await anon.get('/api/creator/me')).status, 401);

  // Setup validation + one-time setup.
  assert.equal((await creator.post('/api/creator/setup', {
    full_name: 'ایلیا کریمی', username: 'creator', password: 'short',
  })).status, 400);
  const setup = await creator.post('/api/creator/setup', {
    full_name: 'ایلیا کریمی', username: 'creator', password: 'creator-pass-1',
  });
  assert.equal(setup.status, 201, JSON.stringify(setup.body));
  assert.equal(setup.body.creator.username, 'creator');
  assert.equal((await client(base).post('/api/creator/setup', {
    full_name: 'شخص دیگر', username: 'other', password: 'other-pass-1',
  })).status, 409, 'second setup is rejected');

  status = await creator.get('/api/creator/status');
  assert.equal(status.body.setup_required, false);
  assert.equal(status.body.authenticated, true);

  // Wrong / right creator login.
  assert.equal((await client(base).post('/api/creator/login', {
    username: 'creator', password: 'wrong-pass',
  })).status, 401);
  const creator2 = client(base);
  assert.equal((await creator2.post('/api/creator/login', {
    username: 'creator', password: 'creator-pass-1',
  })).status, 200);

  // Two companies with employees; one employee checks in.
  const a = await registerCompany(base, 'telegram');
  const b = await registerCompany(base, 'digikala');
  const empA = await a.client.post('/api/manager/users', {
    username: 'ali', full_name: 'علی تلگرام', password: 'temp123',
  });
  assert.equal(empA.status, 201);
  const empB = await b.client.post('/api/manager/users', {
    username: 'ali', full_name: 'علی دیجی‌کالا', password: 'temp123',
  });
  assert.equal(empB.status, 201);

  const ali = client(base);
  assert.equal((await ali.post('/api/auth/login', {
    username: 'ali.telegram', password: 'temp123',
  })).status, 200);
  assert.equal((await ali.post('/api/auth/change-password', {
    current_password: 'temp123', new_password: 'ali-pass-1',
  })).status, 200);
  assert.equal((await ali.post('/api/attendance/check-in', {})).status, 201);

  // A company manager session does NOT grant creator access.
  assert.equal((await a.client.get('/api/creator/overview')).status, 401);
  assert.equal((await ali.get('/api/creator/overview')).status, 401);

  // Overview: KPIs + both companies with managers/counts (plus default company).
  const overview = await creator.get('/api/creator/overview');
  assert.equal(overview.status, 200);
  assert.equal(overview.body.kpis.total_companies, 3);
  assert.equal(overview.body.kpis.active_companies, 3);
  assert.equal(overview.body.kpis.total_employees, 2);
  assert.ok(overview.body.kpis.total_managers >= 3);
  assert.equal(overview.body.kpis.present_now, 1);
  assert.ok(overview.body.kpis.total_logs >= 1);
  assert.ok(overview.body.kpis.checkins_today >= 1);
  const telegram = overview.body.companies.find((c) => c.slug === 'telegram');
  const digikala = overview.body.companies.find((c) => c.slug === 'digikala');
  assert.ok(telegram && digikala);
  assert.equal(telegram.employee_count, 1);
  assert.equal(telegram.managers[0].username, 'sara.telegram');
  assert.equal(telegram.present_now, 1);
  assert.ok(telegram.last_activity_at);

  // Detail: subordinates + recent log.
  const detail = await creator.get(`/api/creator/companies/${telegram.id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(
    detail.body.users.map((u) => u.username).sort(),
    ['ali.telegram', 'sara.telegram']
  );
  const aliRow = detail.body.users.find((u) => u.username === 'ali.telegram');
  assert.equal(aliRow.present_now, true);
  assert.equal(aliRow.logs_count, 1);
  assert.equal(detail.body.recent_logs.length, 1);
  assert.equal(detail.body.recent_logs[0].username, 'ali.telegram');
  assert.ok(detail.body.recent_logs[0].jalali_label);
  assert.equal((await creator.get('/api/creator/companies/99999')).status, 404);

  // Default company cannot be deactivated.
  const def = overview.body.companies.find((c) => c.slug === 'timeyar');
  assert.equal((await creator.post(`/api/creator/companies/${def.id}/active`, {
    is_active: false,
  })).status, 400);

  // Deactivate company: employee login + existing session blocked, data kept.
  assert.equal((await creator.post(`/api/creator/companies/${telegram.id}/active`, {
    is_active: false,
  })).status, 200);
  assert.equal((await ali.get('/api/dashboard')).status, 401, 'existing session stops working');
  assert.equal((await client(base).post('/api/auth/login', {
    username: 'ali.telegram', password: 'ali-pass-1',
  })).status, 403);
  const detailOff = await creator.get(`/api/creator/companies/${telegram.id}`);
  assert.equal(detailOff.body.users.length, 2, 'no data deleted on deactivate');
  assert.equal(detailOff.body.recent_logs.length, 1);

  // Reactivate restores login.
  assert.equal((await creator.post(`/api/creator/companies/${telegram.id}/active`, {
    is_active: true,
  })).status, 200);
  const aliAgain = client(base);
  assert.equal((await aliAgain.post('/api/auth/login', {
    username: 'ali.telegram', password: 'ali-pass-1',
  })).status, 200);

  // Creator user deactivate/reactivate.
  assert.equal((await creator.post(`/api/creator/users/${empA.body.user.id}/active`, {
    is_active: false,
  })).status, 200);
  assert.equal((await aliAgain.get('/api/dashboard')).status, 401);
  assert.equal((await creator.post(`/api/creator/users/${empA.body.user.id}/active`, {
    is_active: true,
  })).status, 200);

  // Last active manager of a company cannot be deactivated by creator.
  assert.equal((await creator.post(`/api/creator/users/${a.user.id}/active`, {
    is_active: false,
  })).status, 400);

  // Creator reset-password: temporary + forced change on next login.
  assert.equal((await creator.post(`/api/creator/users/${empA.body.user.id}/reset-password`, {
    password: '123',
  })).status, 400);
  assert.equal((await creator.post(`/api/creator/users/${empA.body.user.id}/reset-password`, {
    password: 'reset123',
  })).status, 200);
  const aliReset = client(base);
  const relogin = await aliReset.post('/api/auth/login', {
    username: 'ali.telegram', password: 'reset123',
  });
  assert.equal(relogin.status, 200);
  assert.equal(relogin.body.user.must_change_password, true);
  assert.equal((await aliReset.get('/api/dashboard')).status, 403);

  // Creator change-password invalidates other creator sessions.
  assert.equal((await creator.post('/api/creator/change-password', {
    current_password: 'wrong-pass', new_password: 'creator-pass-2',
  })).status, 403);
  assert.equal((await creator.post('/api/creator/change-password', {
    current_password: 'creator-pass-1', new_password: 'creator-pass-2',
  })).status, 200);
  assert.equal((await creator2.get('/api/creator/overview')).status, 401);
  assert.equal((await creator.get('/api/creator/overview')).status, 200);

  // Logout closes creator access.
  assert.equal((await creator.post('/api/creator/logout', {})).status, 200);
  assert.equal((await creator.get('/api/creator/overview')).status, 401);
});

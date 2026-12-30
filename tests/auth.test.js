'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

function fixture(t, cleanup = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeyar-test-'));
  for (const name of ['lib', 'public', 'server.js']) {
    fs.cpSync(path.join(__dirname, '..', name), path.join(dir, name), { recursive: true });
  }
  if (cleanup) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(dir, code) {
  return execFileSync(process.execPath, ['-e', code], { cwd: dir, encoding: 'utf8' });
}

test('cleanup backs up existing accounts, preserves manager data and runs only once', (t) => {
  const dir = fixture(t);
  run(dir, `
    const db = require('./lib/db').getDb();
    db.prepare('DELETE FROM app_migrations').run();
    const manager = db.prepare('SELECT * FROM users').get();
    db.prepare("UPDATE users SET password_hash = 'existing-manager-password' WHERE id = ?").run(manager.id);
    for (const username of ['ali', 'mina', 'other']) {
      db.prepare("INSERT INTO users (username, full_name, password_hash, role, created_at) VALUES (?, ?, 'hash', 'employee', 'now')").run(username, username);
    }
    for (const { id } of db.prepare('SELECT id FROM users').all()) {
      db.prepare("INSERT INTO sessions VALUES (?, ?, 'now', '2099-01-01')").run('session-' + id, id);
      db.prepare("INSERT INTO attendance_logs (user_id,work_date,check_in,created_at,updated_at) VALUES (?, '2026-12-01', '09:00', 'now', 'now')").run(id);
    }
    db.close();
  `);
  run(dir, "require('./lib/db').getDb().close()");
  let db = new DatabaseSync(path.join(dir, 'data/timeyar.db'));
  assert.deepEqual(db.prepare('SELECT username FROM users').all().map(r => r.username), ['manager.timeyar']);
  assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash, 'existing-manager-password');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attendance_logs').get().n, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.prepare("INSERT INTO users (username,full_name,password_hash,role,created_at) VALUES ('newemployee','New Employee','hash','employee','now')").run();
  db.close();
  const backups = fs.readdirSync(path.join(dir, 'data')).filter(n => n.startsWith('before-account-cleanup-'));
  assert.equal(backups.length, 1);
  const backup = new DatabaseSync(path.join(dir, 'data', backups[0]));
  assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM users').get().n, 4);
  assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM attendance_logs').get().n, 4);
  backup.close();
  run(dir, "require('./lib/db').getDb().close()");
  db = new DatabaseSync(path.join(dir, 'data/timeyar.db'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 2);
  db.close();
});

test('fresh install only has seed manager in default company; legacy login works, individual registration blocked', async (t) => {
  const dir = fixture(t, false);
  const server = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, HOST: '127.0.0.1', PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit'); server.kill(); await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const output = await new Promise((resolve, reject) => {
    let output = '';
    server.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('server running')) resolve(output);
    });
    server.on('error', reject);
    server.on('exit', code => reject(new Error('Server exited: ' + code)));
  });
  const base = output.match(/http:\/\/[^\s]+/)[0];
  const page = await (await fetch(base)).text();
  assert.doesNotMatch(page, /data-demo-user/);
  assert.match(page, /ساخت پنل شرکت/);
  assert.match(page, /company-register-form/);
  const post = (url, body, cookie) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const denied = await post('/api/auth/register', { username: 'testuser', full_name: 'Test User', password: '123456', role: 'manager' });
  assert.equal(denied.status, 403);
  const login = await post('/api/auth/login', { username: 'manager', password: 'admin1234' });
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  assert.equal(loginBody.user.role, 'manager');
  assert.equal(loginBody.user.username, 'manager.timeyar');
  assert.equal(loginBody.company.slug, 'timeyar');
  assert.equal((await post('/api/auth/login', { username: 'ali', password: '123456' })).status, 401);
  const db = new DatabaseSync(path.join(dir, 'data/timeyar.db'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
  db.close();
  const created = await post('/api/manager/users', { username: 'employee', full_name: 'New Employee', password: '123456' }, login.headers.get('set-cookie').split(';')[0]);
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.user.username, 'employee.timeyar');
  assert.equal(createdBody.user.must_change_password, true);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const patch = body => fetch(base + '/api/settings/manager-profile', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
  const profile = { username: 'newmanager', full_name: 'Updated Manager', department: 'Team', job_title: 'Lead', new_password: 'newpass123' };
  assert.equal((await patch({ ...profile, current_password: 'wrong' })).status, 403);
  assert.equal((await patch({ ...profile, current_password: 'admin1234', username: 'employee' })).status, 409);
  const updated = await patch({ ...profile, current_password: 'admin1234' });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).user.username, 'newmanager.timeyar');
  assert.equal((await post('/api/auth/login', { username: 'manager', password: 'admin1234' })).status, 401);
  assert.equal((await post('/api/auth/login', { username: 'newmanager', password: 'newpass123' })).status, 401);
  assert.equal((await post('/api/auth/login', { username: 'newmanager.timeyar', password: 'newpass123' })).status, 200);

});

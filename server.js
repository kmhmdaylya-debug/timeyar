'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const {
  getDb,
  sanitizeUser,
  sanitizeCompany,
  getUserRowById,
  USER_WITH_COMPANY_SELECT,
  createSession,
  getUserBySession,
  deleteSession,
  DEFAULT_COMPANY_SLUG,
  sanitizeCreator,
  createCreatorSession,
  getCreatorBySession,
  deleteCreatorSession,
  getLogsForUserRange,
  getOpenLogForUser,
} = require('./lib/db');
const { validateSlug, parseLocalUsername, fullUsername } = require('./lib/companies');
const {
  SESSION_COOKIE,
  CREATOR_SESSION_COOKIE,
  hashPassword,
  verifyPassword,
  parseCookies,
  buildSessionCookie,
  clearSessionCookie,
  buildCreatorSessionCookie,
  clearCreatorSessionCookie,
} = require('./lib/auth');
const {
  getTehranNowParts,
  getJalaliMonthRange,
  parseIsoDate,
  shiftJalaliMonth,
  formatJalaliFromIso,
} = require('./lib/jalali');
const { parseHHMM, formatMinutesHHMM, buildMonthSummary } = require('./lib/calc');
const {
  ensureHolidaysSeeded,
  getHolidayMapForRange,
  listHolidays,
  syncMonthHolidaysFromApi,
} = require('./lib/holidays');

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, statusCode, message, extra = {}) {
  sendJson(res, statusCode, { ok: false, error: message, ...extra });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    const maxBytes = 1024 * 1024; // 1MB
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('حجم درخواست بیش از حد مجاز است.'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('فرمت JSON نامعتبر است.'));
      }
    });
    req.on('error', reject);
  });
}

function getAuthenticatedUser(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const user = getUserBySession(token);
  return user ? { user, token } : null;
}

function requireAuth(req, res, { allowMustChangePassword = false } = {}) {
  const auth = getAuthenticatedUser(req);
  if (!auth) {
    sendError(res, 401, 'لطفاً ابتدا وارد حساب کاربری خود شوید.');
    return null;
  }
  // Temporary-password users may only see themselves, log out, and change
  // their password; every other API is blocked server-side.
  if (auth.user.must_change_password && !allowMustChangePassword) {
    sendError(
      res,
      403,
      'برای ادامه ابتدا رمز عبور موقت خود را تغییر دهید.',
      { code: 'must_change_password' }
    );
    return null;
  }
  return auth;
}

// A user row (with company) only if it belongs to the given company.
function getCompanyUserRow(db, userId, companyId) {
  if (!Number.isInteger(userId) || companyId == null) return null;
  return (
    db
      .prepare(`${USER_WITH_COMPANY_SELECT} WHERE u.id = ? AND u.company_id = ?`)
      .get(userId, companyId) || null
  );
}

function countActiveManagers(db, companyId) {
  return db
    .prepare(
      "SELECT COUNT(*) AS c FROM users WHERE company_id = ? AND role = 'manager' AND is_active = 1"
    )
    .get(companyId).c;
}

function usernameTaken(db, username, excludeUserId = null) {
  const row = db
    .prepare(
      'SELECT id FROM users WHERE (username = ? OR legacy_username = ?) AND id <> ?'
    )
    .get(username, username, excludeUserId ?? -1);
  return Boolean(row);
}

function requireManager(req, res) {
  const auth = requireAuth(req, res);
  if (!auth) return null;
  if (auth.user.role !== 'manager') {
    sendError(res, 403, 'دسترسی به این بخش فقط برای مدیر مجاز است.');
    return null;
  }
  return auth;
}

// Creator (site owner) auth is fully separate from company user sessions:
// a manager/employee cookie never grants creator access.
function getAuthenticatedCreator(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[CREATOR_SESSION_COOKIE];
  if (!token) return null;
  const creator = getCreatorBySession(token);
  return creator ? { creator, token } : null;
}

function requireCreator(req, res) {
  const auth = getAuthenticatedCreator(req);
  if (!auth) {
    sendError(res, 401, 'برای دسترسی به پنل سازنده ابتدا وارد حساب سازنده شوید.');
    return null;
  }
  return auth;
}

function normalizePolicyInput(body, current) {
  const overtime_mode =
    body.overtime_mode === 'monthly'
      ? 'monthly'
      : body.overtime_mode === 'daily'
        ? 'daily'
        : current.overtime_mode;

  let daily_target_minutes = current.daily_target_minutes;
  if (body.daily_target_minutes !== undefined) {
    const val = Number(body.daily_target_minutes);
    if (!Number.isFinite(val) || val < 15 || val > 1440) {
      return { error: 'ساعت کار روزانه باید بین ۱۵ دقیقه تا ۲۴ ساعت باشد.' };
    }
    daily_target_minutes = Math.round(val);
  }

  let monthly_target_minutes = current.monthly_target_minutes;
  if (body.monthly_target_minutes !== undefined) {
    const val = Number(body.monthly_target_minutes);
    if (!Number.isFinite(val) || val < 60 || val > 44640) {
      return { error: 'ساعت کار ماهانه باید بین ۱ ساعت تا ۷۴۴ ساعت باشد.' };
    }
    monthly_target_minutes = Math.round(val);
  }

  let hourly_rate = current.hourly_rate;
  if (body.hourly_rate !== undefined) {
    const val = Number(body.hourly_rate);
    if (!Number.isFinite(val) || val < 0 || val > 100000000) {
      return { error: 'نرخ ساعتی نامعتبر است.' };
    }
    hourly_rate = Math.round(val);
  }

  let overtime_multiplier = current.overtime_multiplier;
  if (body.overtime_multiplier !== undefined) {
    const val = Number(body.overtime_multiplier);
    if (!Number.isFinite(val) || val < 1 || val > 5) {
      return { error: 'ضریب اضافه‌کاری باید بین ۱ تا ۵ باشد.' };
    }
    overtime_multiplier = Math.round(val * 100) / 100;
  }

  return {
    overtime_mode,
    daily_target_minutes,
    monthly_target_minutes,
    hourly_rate,
    overtime_multiplier,
  };
}

function getSummaryForUser(userRow, monthKey) {
  const db = getDb();
  const nowParts = getTehranNowParts();
  const range = getJalaliMonthRange(monthKey || nowParts.jalaliMonthKey);
  const logs = getLogsForUserRange(userRow.id, range.startDate, range.endDate);
  const holidayMap = getHolidayMapForRange(db, range.startDate, range.endDate, range.jy, userRow.company_id);

  // Ensure an open shift started slightly outside the range is still surfaced if current month
  const openLog = getOpenLogForUser(userRow.id);
  const summary = buildMonthSummary(userRow, logs, range.monthKey, nowParts, holidayMap);
  if (openLog && !summary.active_log) {
    summary.active_log = {
      id: openLog.id,
      user_id: openLog.user_id,
      work_date: openLog.work_date,
      jalali: formatJalaliFromIso(openLog.work_date),
      check_in: openLog.check_in,
      check_out: null,
      check_out_next_day: false,
      duration_minutes: 0,
      is_active: true,
      note: openLog.note || '',
      manager_note: openLog.manager_note || '',
      approved: Boolean(openLog.approved),
      source: openLog.source || 'clock',
    };
  }
  return summary;
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvForSummaries(items, monthLabel) {
  const headers = [
    'نام کارمند',
    'واحد',
    'ماه',
    'تاریخ شمسی',
    'روز هفته',
    'نوع روز',
    'تاریخ میلادی',
    'ساعت ورود',
    'ساعت خروج',
    'مدت شیفت (ساعت:دقیقه)',
    'جمع روز (ساعت:دقیقه)',
    'ساعت عادی روز',
    'اضافه‌کاری روز',
    'وضعیت تأیید',
    'یادداشت کارمند',
    'یادداشت مدیر',
  ];

  const rows = [headers.map(csvEscape).join(',')];

  for (const { user, summary } of items) {
    for (const day of summary.days) {
      if (day.entries.length === 0) continue;
      const dayType = day.is_official_holiday
        ? `تعطیل رسمی: ${day.holiday_title}`
        : day.is_weekend
          ? 'جمعه (تعطیل هفتگی)'
          : 'روز کاری';
      for (const e of day.entries) {
        rows.push(
          [
            user.full_name,
            user.department || '-',
            monthLabel,
            day.jalali_date,
            day.weekday_fa,
            dayType,
            day.work_date,
            e.check_in,
            e.check_out || 'در حال انجام',
            formatMinutesHHMM(e.duration_minutes),
            formatMinutesHHMM(day.total_minutes),
            formatMinutesHHMM(day.regular_minutes),
            formatMinutesHHMM(day.overtime_minutes),
            e.approved ? 'تأیید شده' : 'در انتظار تأیید',
            e.note || '',
            e.manager_note || '',
          ]
            .map(csvEscape)
            .join(',')
        );
      }
    }
    rows.push(
      [
        `جمع ماهانه: ${user.full_name}`,
        user.overtime_mode === 'daily'
          ? `روزانه (${formatMinutesHHMM(user.daily_target_minutes)})`
          : `ماهانه (${formatMinutesHHMM(user.monthly_target_minutes)})`,
        monthLabel,
        '',
        '',
        `تعطیل‌کاری: ${formatMinutesHHMM(summary.totals.holiday_overtime_minutes || 0)}`,
        '',
        '',
        '',
        '',
        formatMinutesHHMM(summary.totals.total_minutes),
        formatMinutesHHMM(summary.totals.regular_minutes),
        formatMinutesHHMM(summary.totals.overtime_minutes),
        `${summary.totals.attended_days} روز حضور`,
        '',
        '',
      ]
        .map(csvEscape)
        .join(',')
    );
  }

  return '\uFEFF' + rows.join('\r\n');
}

function serveStatic(req, res, pathname) {
  let target =
    pathname === '/' ? '/index.html'
    : pathname === '/creator' || pathname === '/creator/' ? '/creator.html'
    : pathname;
  target = path.normalize(target).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, target);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      const indexPath = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(indexPath, (iErr, content) => {
        if (iErr) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ['.html', '.js', '.mjs', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=3600',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleApi(req, res, urlObj) {
  const db = getDb();
  const method = req.method || 'GET';
  const pathname = urlObj.pathname;

  // --- Server Time ---
  if (method === 'GET' && pathname === '/api/now') {
    const now = getTehranNowParts();
    return sendJson(res, 200, {
      ok: true,
      now,
      iso: new Date().toISOString(),
      month: getJalaliMonthRange(now.jalaliMonthKey),
    });
  }


  // --- Creator (site owner) panel: separate account, separate session ---
  if (method === 'GET' && pathname === '/api/creator/status') {
    const count = db.prepare('SELECT COUNT(*) AS c FROM creator_accounts').get().c;
    const auth = getAuthenticatedCreator(req);
    return sendJson(res, 200, {
      ok: true,
      setup_required: count === 0,
      authenticated: Boolean(auth),
      creator: auth ? auth.creator : null,
    });
  }

  if (method === 'POST' && pathname === '/api/creator/setup') {
    const body = await readJsonBody(req);
    const fullName = String(body.full_name || '').trim();
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (fullName.length < 2 || fullName.length > 80) {
      return sendError(res, 400, 'نام و نام خانوادگی سازنده را وارد کنید.');
    }
    if (!/^[a-z][a-z0-9_.-]{2,29}$/.test(username)) {
      return sendError(res, 400, 'نام کاربری سازنده باید ۳ تا ۳۰ کاراکتر انگلیسی باشد و با حرف شروع شود.');
    }
    if (password.length < 8) {
      return sendError(res, 400, 'رمز عبور سازنده باید حداقل ۸ کاراکتر باشد.');
    }
    let creatorRow = null;
    db.exec('BEGIN IMMEDIATE');
    try {
      const count = db.prepare('SELECT COUNT(*) AS c FROM creator_accounts').get().c;
      if (count > 0) {
        db.exec('ROLLBACK');
        return sendError(res, 409, 'حساب سازنده قبلاً ساخته شده است؛ از بخش ورود سازنده وارد شوید.');
      }
      const info = db
        .prepare('INSERT INTO creator_accounts (username, full_name, password_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(username, fullName, hashPassword(password), new Date().toISOString());
      creatorRow = db.prepare('SELECT * FROM creator_accounts WHERE id = ?').get(info.lastInsertRowid);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }
    const token = createCreatorSession(creatorRow.id);
    return sendJson(
      res, 201,
      { ok: true, creator: sanitizeCreator(creatorRow) },
      { 'Set-Cookie': buildCreatorSessionCookie(token) }
    );
  }

  if (method === 'POST' && pathname === '/api/creator/login') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!username || !password) {
      return sendError(res, 400, 'نام کاربری و رمز عبور سازنده الزامی است.');
    }
    const row = db.prepare('SELECT * FROM creator_accounts WHERE username = ?').get(username);
    if (!row || !verifyPassword(password, row.password_hash)) {
      return sendError(res, 401, 'نام کاربری یا رمز عبور سازنده اشتباه است.');
    }
    const token = createCreatorSession(row.id);
    return sendJson(
      res, 200,
      { ok: true, creator: sanitizeCreator(row) },
      { 'Set-Cookie': buildCreatorSessionCookie(token) }
    );
  }

  if (method === 'POST' && pathname === '/api/creator/logout') {
    const auth = getAuthenticatedCreator(req);
    if (auth) deleteCreatorSession(auth.token);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCreatorSessionCookie() });
  }

  if (method === 'GET' && pathname === '/api/creator/me') {
    const auth = requireCreator(req, res);
    if (!auth) return;
    return sendJson(res, 200, { ok: true, creator: auth.creator });
  }

  if (method === 'POST' && pathname === '/api/creator/change-password') {
    const auth = requireCreator(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const current = db.prepare('SELECT * FROM creator_accounts WHERE id = ?').get(auth.creator.id);
    if (!verifyPassword(String(body.current_password || ''), current.password_hash)) {
      return sendError(res, 403, 'رمز عبور فعلی سازنده اشتباه است.');
    }
    const newPassword = String(body.new_password || '');
    if (newPassword.length < 8) {
      return sendError(res, 400, 'رمز عبور جدید سازنده باید حداقل ۸ کاراکتر باشد.');
    }
    db.prepare('UPDATE creator_accounts SET password_hash = ? WHERE id = ?')
      .run(hashPassword(newPassword), current.id);
    db.prepare('DELETE FROM creator_sessions WHERE creator_id = ? AND token <> ?')
      .run(current.id, auth.token);
    return sendJson(res, 200, { ok: true, creator: sanitizeCreator(current) });
  }

  if (method === 'GET' && pathname === '/api/creator/overview') {
    const auth = requireCreator(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const range = getJalaliMonthRange(now.jalaliMonthKey);
    const one = (sql, ...args) => db.prepare(sql).get(...args).c;
    const kpis = {
      total_companies: one('SELECT COUNT(*) AS c FROM companies'),
      active_companies: one('SELECT COUNT(*) AS c FROM companies WHERE is_active = 1'),
      total_managers: one("SELECT COUNT(*) AS c FROM users WHERE role = 'manager'"),
      total_employees: one("SELECT COUNT(*) AS c FROM users WHERE role = 'employee'"),
      present_now: one(
        'SELECT COUNT(DISTINCT user_id) AS c FROM attendance_logs WHERE check_out IS NULL'
      ),
      total_logs: one('SELECT COUNT(*) AS c FROM attendance_logs'),
      checkins_today: one(
        'SELECT COUNT(*) AS c FROM attendance_logs WHERE work_date = ?', now.workDate
      ),
      companies_this_jalali_month: one(
        'SELECT COUNT(*) AS c FROM companies WHERE date(created_at) >= ? AND date(created_at) <= ?',
        range.startDate, range.endDate
      ),
    };
    const companies = db
      .prepare('SELECT * FROM companies ORDER BY created_at DESC, id DESC')
      .all()
      .map((company) => {
        const managers = db
          .prepare(
            `SELECT id, full_name, username, is_active, created_at FROM users
             WHERE company_id = ? AND role = 'manager' ORDER BY created_at ASC, id ASC`
          )
          .all(company.id)
          .map((m) => ({ ...m, is_active: Boolean(m.is_active) }));
        const lastLog = db
          .prepare(
            `SELECT MAX(COALESCE(l.updated_at, l.created_at)) AS at
             FROM attendance_logs l JOIN users u ON u.id = l.user_id
             WHERE u.company_id = ?`
          )
          .get(company.id).at;
        const lastUser = db
          .prepare('SELECT MAX(created_at) AS at FROM users WHERE company_id = ?')
          .get(company.id).at;
        const lastActivity = [company.created_at, lastUser, lastLog]
          .filter(Boolean).sort().pop() || company.created_at;
        return {
          ...sanitizeCompany(company),
          managers,
          manager_count: managers.length,
          employee_count: one(
            "SELECT COUNT(*) AS c FROM users WHERE company_id = ? AND role = 'employee'",
            company.id
          ),
          present_now: one(
            `SELECT COUNT(DISTINCT l.user_id) AS c FROM attendance_logs l
             JOIN users u ON u.id = l.user_id
             WHERE u.company_id = ? AND l.check_out IS NULL`,
            company.id
          ),
          logs_count: one(
            `SELECT COUNT(*) AS c FROM attendance_logs l
             JOIN users u ON u.id = l.user_id WHERE u.company_id = ?`,
            company.id
          ),
          custom_holidays_count: one(
            'SELECT COUNT(*) AS c FROM company_holidays WHERE company_id = ?', company.id
          ),
          last_activity_at: lastActivity,
        };
      });
    return sendJson(res, 200, { ok: true, creator: auth.creator, now, kpis, companies });
  }

  const creatorCompanyMatch = /^\/api\/creator\/companies\/(\d+)$/.exec(pathname);
  if (method === 'GET' && creatorCompanyMatch) {
    const auth = requireCreator(req, res);
    if (!auth) return;
    const company = db.prepare('SELECT * FROM companies WHERE id = ?').get(Number(creatorCompanyMatch[1]));
    if (!company) return sendError(res, 404, 'شرکت پیدا نشد.');
    const users = db
      .prepare(
        `SELECT u.*,
           (SELECT COUNT(*) FROM attendance_logs l WHERE l.user_id = u.id) AS logs_count,
           (SELECT MAX(l.work_date) FROM attendance_logs l WHERE l.user_id = u.id) AS last_work_date,
           (SELECT l.check_in FROM attendance_logs l
             WHERE l.user_id = u.id AND l.check_out IS NULL ORDER BY l.id DESC LIMIT 1) AS open_check_in,
           (SELECT l.work_date FROM attendance_logs l
             WHERE l.user_id = u.id AND l.check_out IS NULL ORDER BY l.id DESC LIMIT 1) AS open_work_date
         FROM users u WHERE u.company_id = ?
         ORDER BY CASE u.role WHEN 'manager' THEN 0 ELSE 1 END, u.full_name ASC, u.id ASC`
      )
      .all(company.id)
      .map((row) => ({
        id: row.id,
        full_name: row.full_name,
        username: row.username,
        role: row.role,
        department: row.department,
        job_title: row.job_title,
        is_active: Boolean(row.is_active),
        must_change_password: Boolean(row.must_change_password),
        created_at: row.created_at,
        present_now: Boolean(row.open_check_in),
        open_shift: row.open_check_in
          ? { work_date: row.open_work_date, check_in: row.open_check_in }
          : null,
        logs_count: row.logs_count,
        last_work_date: row.last_work_date,
        last_work_date_jalali: row.last_work_date
          ? formatJalaliFromIso(row.last_work_date)?.jalaliLabel || null
          : null,
      }));
    const recentLogs = db
      .prepare(
        `SELECT l.*, u.full_name AS user_full_name, u.username AS user_username, u.role AS user_role
         FROM attendance_logs l JOIN users u ON u.id = l.user_id
         WHERE u.company_id = ? ORDER BY l.id DESC LIMIT 50`
      )
      .all(company.id)
      .map((l) => ({
        id: l.id,
        user_id: l.user_id,
        full_name: l.user_full_name,
        username: l.user_username,
        role: l.user_role,
        work_date: l.work_date,
        jalali_label: formatJalaliFromIso(l.work_date)?.jalaliLabel || l.work_date,
        check_in: l.check_in,
        check_out: l.check_out,
        check_out_next_day: Boolean(l.check_out_next_day),
        approved: Boolean(l.approved),
        source: l.source,
        note: l.note || '',
        manager_note: l.manager_note || '',
        created_at: l.created_at,
        updated_at: l.updated_at,
      }));
    const holidays = db
      .prepare('SELECT * FROM company_holidays WHERE company_id = ? ORDER BY work_date DESC')
      .all(company.id)
      .map((h) => ({
        id: h.id,
        work_date: h.work_date,
        jalali_date: h.jalali_date,
        jalali_label: formatJalaliFromIso(h.work_date)?.jalaliLabel || h.jalali_date,
        title: h.title,
        is_holiday: Boolean(h.is_holiday),
        created_at: h.created_at,
      }));
    return sendJson(res, 200, {
      ok: true,
      company: sanitizeCompany(company),
      users,
      recent_logs: recentLogs,
      holidays,
    });
  }

  const creatorCompanyActiveMatch = /^\/api\/creator\/companies\/(\d+)\/active$/.exec(pathname);
  if (method === 'POST' && creatorCompanyActiveMatch) {
    const auth = requireCreator(req, res);
    if (!auth) return;
    const company = db
      .prepare('SELECT * FROM companies WHERE id = ?')
      .get(Number(creatorCompanyActiveMatch[1]));
    if (!company) return sendError(res, 404, 'شرکت پیدا نشد.');
    const body = await readJsonBody(req);
    const isActive = body.is_active === true || body.is_active === 1;
    if (!isActive && company.slug === DEFAULT_COMPANY_SLUG) {
      return sendError(res, 400, 'شرکت پیش‌فرض تایم‌یار را نمی‌توان غیرفعال کرد.');
    }
    // Deactivate only: every record of the company is preserved.
    db.prepare('UPDATE companies SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, company.id);
    if (!isActive) {
      db.prepare(
        'DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE company_id = ?)'
      ).run(company.id);
    }
    const updated = db.prepare('SELECT * FROM companies WHERE id = ?').get(company.id);
    return sendJson(res, 200, { ok: true, company: sanitizeCompany(updated) });
  }

  const creatorUserActiveMatch = /^\/api\/creator\/users\/(\d+)\/active$/.exec(pathname);
  if (method === 'POST' && creatorUserActiveMatch) {
    const auth = requireCreator(req, res);
    if (!auth) return;
    const target = getUserRowById(Number(creatorUserActiveMatch[1]));
    if (!target) return sendError(res, 404, 'کاربر پیدا نشد.');
    const body = await readJsonBody(req);
    const isActive = body.is_active === true || body.is_active === 1;
    if (
      !isActive && target.role === 'manager' && target.is_active &&
      target.company_id != null && countActiveManagers(db, target.company_id) <= 1
    ) {
      return sendError(res, 400, 'آخرین مدیر فعال شرکت را نمی‌توان غیرفعال کرد.');
    }
    db.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, target.id);
    if (!isActive) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    return sendJson(res, 200, { ok: true, user: sanitizeUser(getUserRowById(target.id)) });
  }

  const creatorResetMatch = /^\/api\/creator\/users\/(\d+)\/reset-password$/.exec(pathname);
  if (method === 'POST' && creatorResetMatch) {
    const auth = requireCreator(req, res);
    if (!auth) return;
    const target = getUserRowById(Number(creatorResetMatch[1]));
    if (!target) return sendError(res, 404, 'کاربر پیدا نشد.');
    const body = await readJsonBody(req);
    const password = String(body.password || '');
    if (password.length < 6) {
      return sendError(res, 400, 'رمز عبور موقت باید حداقل ۶ کاراکتر باشد.');
    }
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
      .run(hashPassword(password), target.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    return sendJson(res, 200, { ok: true, user: sanitizeUser(getUserRowById(target.id)) });
  }

  // --- Auth ---
  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!username || !password) {
      return sendError(res, 400, 'نام کاربری و رمز عبور الزامی است.');
    }
    // Canonical username (ali.telegram) or a pre-migration legacy alias.
    const row = db
      .prepare(`${USER_WITH_COMPANY_SELECT} WHERE u.username = ? OR u.legacy_username = ?`)
      .get(username, username);
    if (!row || !verifyPassword(password, row.password_hash)) {
      return sendError(res, 401, 'نام کاربری یا رمز عبور اشتباه است.');
    }
    if (!row.is_active || (row.company_id != null && !row.company_is_active)) {
      return sendError(res, 403, 'حساب کاربری شما غیرفعال است؛ با مدیر شرکت تماس بگیرید.');
    }
    const token = createSession(row.id);
    const user = sanitizeUser(row);
    return sendJson(
      res,
      200,
      { ok: true, user, company: user.company },
      { 'Set-Cookie': buildSessionCookie(token) }
    );
  }

  // Public company registration: creates the company and its manager account.
  if (method === 'POST' && pathname === '/api/auth/register-company') {
    const body = await readJsonBody(req);
    const companyName = String(body.company_name || '').trim();
    const managerName = String(body.full_name || body.manager_name || '').trim();
    const password = String(body.password || '');
    if (companyName.length < 2 || companyName.length > 80) {
      return sendError(res, 400, 'نام شرکت باید بین ۲ تا ۸۰ کاراکتر باشد.');
    }
    const slugCheck = validateSlug(body.company_slug || body.slug);
    if (slugCheck.error) return sendError(res, 400, slugCheck.error);
    const slug = slugCheck.slug;
    if (managerName.length < 2 || managerName.length > 80) {
      return sendError(res, 400, 'نام و نام خانوادگی مدیر معتبر وارد کنید.');
    }
    const localCheck = parseLocalUsername(body.username || body.manager_username, slug);
    if (localCheck.error) return sendError(res, 400, localCheck.error);
    if (password.length < 6) {
      return sendError(res, 400, 'رمز عبور باید حداقل ۶ کاراکتر باشد.');
    }
    if (body.password_confirm !== undefined && String(body.password_confirm) !== password) {
      return sendError(res, 400, 'رمز عبور و تکرار آن یکسان نیستند.');
    }
    if (db.prepare('SELECT id FROM companies WHERE slug = ?').get(slug)) {
      return sendError(res, 409, 'این شناسهٔ شرکت قبلاً ثبت شده است؛ شناسهٔ دیگری انتخاب کنید.');
    }
    const username = fullUsername(localCheck.local, slug);
    if (usernameTaken(db, username)) {
      return sendError(res, 409, 'این نام کاربری قبلاً ثبت شده است.');
    }

    const nowIso = new Date().toISOString();
    let companyRow;
    let managerRow;
    db.exec('BEGIN IMMEDIATE');
    try {
      const companyInfo = db
        .prepare('INSERT INTO companies (name, slug, is_active, created_at) VALUES (?, ?, 1, ?)')
        .run(companyName, slug, nowIso);
      const managerInfo = db
        .prepare(
          `INSERT INTO users (
            username, full_name, password_hash, role, department, job_title,
            overtime_mode, daily_target_minutes, monthly_target_minutes,
            hourly_rate, overtime_multiplier, company_id, is_active,
            must_change_password, created_at
          ) VALUES (?, ?, ?, 'manager', 'مدیریت', 'مدیر شرکت', 'daily', 480, 10560, 0, 1.4, ?, 1, 0, ?)`
        )
        .run(username, managerName, hashPassword(password), companyInfo.lastInsertRowid, nowIso);
      companyRow = db.prepare('SELECT * FROM companies WHERE id = ?').get(companyInfo.lastInsertRowid);
      managerRow = getUserRowById(Number(managerInfo.lastInsertRowid));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (String(err.message || '').includes('UNIQUE')) {
        return sendError(res, 409, 'این شناسهٔ شرکت یا نام کاربری قبلاً ثبت شده است.');
      }
      throw err;
    }
    const token = createSession(managerRow.id);
    const user = sanitizeUser(managerRow);
    return sendJson(
      res,
      201,
      { ok: true, user, company: sanitizeCompany(companyRow) },
      { 'Set-Cookie': buildSessionCookie(token) }
    );
  }

  if (method === 'POST' && pathname === '/api/auth/register') {
    return sendError(
      res,
      403,
      'ثبت‌نام فردی غیرفعال است؛ مدیر شرکت از «ساخت پنل شرکت» ثبت‌نام می‌کند و برای کارمندان حساب می‌سازد.'
    );
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    const auth = getAuthenticatedUser(req);
    if (auth) deleteSession(auth.token);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
  }

  if (method === 'GET' && pathname === '/api/auth/me') {
    const auth = requireAuth(req, res, { allowMustChangePassword: true });
    if (!auth) return;
    const now = getTehranNowParts();
    return sendJson(res, 200, {
      ok: true,
      user: auth.user,
      company: auth.user.company,
      now,
      current_month: getJalaliMonthRange(now.jalaliMonthKey),
    });
  }

  // Change own password (also the forced first-login change for temp passwords).
  if (method === 'POST' && pathname === '/api/auth/change-password') {
    const auth = requireAuth(req, res, { allowMustChangePassword: true });
    if (!auth) return;
    const body = await readJsonBody(req);
    const currentPassword = String(body.current_password || '');
    const newPassword = String(body.new_password || '');
    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(auth.user.id);
    if (!verifyPassword(currentPassword, current.password_hash)) {
      return sendError(res, 403, 'رمز عبور فعلی اشتباه است.');
    }
    if (newPassword.length < 6) {
      return sendError(res, 400, 'رمز عبور جدید باید حداقل ۶ کاراکتر باشد.');
    }
    if (newPassword === currentPassword) {
      return sendError(res, 400, 'رمز عبور جدید باید با رمز فعلی متفاوت باشد.');
    }
    if (body.password_confirm !== undefined && String(body.password_confirm) !== newPassword) {
      return sendError(res, 400, 'رمز عبور جدید و تکرار آن یکسان نیستند.');
    }
    db.prepare(
      'UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?'
    ).run(hashPassword(newPassword), current.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(current.id, auth.token);
    const user = sanitizeUser(getUserRowById(current.id));
    return sendJson(res, 200, { ok: true, user, company: user.company });
  }

  // --- Employee Dashboard ---
  if (method === 'GET' && pathname === '/api/dashboard') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthParam = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const userRow = getUserRowById(auth.user.id);
    const summary = getSummaryForUser(userRow, monthParam);
    return sendJson(res, 200, {
      ok: true,
      user: sanitizeUser(userRow),
      company: sanitizeUser(userRow).company,
      now,
      prev_month: shiftJalaliMonth(summary.month.monthKey, -1),
      next_month: shiftJalaliMonth(summary.month.monthKey, 1),
      summary,
    });
  }

  // --- Quick Clock Check-In / Check-Out ---
  if (method === 'POST' && pathname === '/api/attendance/check-in') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const existingOpen = getOpenLogForUser(auth.user.id);
    if (existingOpen) {
      return sendError(res, 409, 'شما هم‌اکنون یک ورود باز دارید. ابتدا خروج خود را ثبت کنید.');
    }

    const nowParts = getTehranNowParts();
    const nowIso = new Date().toISOString();
    const note = String(body.note || '').trim().slice(0, 200);

    const info = db
      .prepare(
        `INSERT INTO attendance_logs (
          user_id, work_date, check_in, check_out, check_out_next_day,
          note, manager_note, approved, source, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, 0, ?, '', 0, 'clock', ?, ?)`
      )
      .run(auth.user.id, nowParts.workDate, nowParts.timeHHMM, note, nowIso, nowIso);

    const created = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(info.lastInsertRowid);
    return sendJson(res, 201, { ok: true, log: created, now: nowParts });
  }

  if (method === 'POST' && pathname === '/api/attendance/check-out') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const open = getOpenLogForUser(auth.user.id);
    if (!open) {
      return sendError(res, 409, 'هیچ ورود فعالی برای ثبت خروج پیدا نشد.');
    }

    const nowParts = getTehranNowParts();
    const nowIso = new Date().toISOString();
    const inMin = parseHHMM(open.check_in);
    const outMin = parseHHMM(nowParts.timeHHMM);
    const nextDay = nowParts.workDate > open.work_date || outMin < inMin ? 1 : 0;
    const appendedNote = String(body.note || '').trim().slice(0, 200);
    const finalNote = appendedNote
      ? open.note
        ? `${open.note} | ${appendedNote}`
        : appendedNote
      : open.note;

    db.prepare(
      `UPDATE attendance_logs
       SET check_out = ?, check_out_next_day = ?, note = ?, updated_at = ?
       WHERE id = ?`
    ).run(nowParts.timeHHMM, nextDay, finalNote, nowIso, open.id);

    const updated = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(open.id);
    return sendJson(res, 200, { ok: true, log: updated, now: nowParts });
  }

  // --- Batch Create Entries (Backfill Previous Days) ---
  if (method === 'POST' && pathname === '/api/attendance/logs/batch') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const items = Array.isArray(body.entries) ? body.entries : [];
    if (items.length === 0) {
      return sendError(res, 400, 'هیچ روزی برای ثبت ارسال نشده است.');
    }
    if (items.length > 62) {
      return sendError(res, 400, 'در هر مرحله حداکثر ۶۲ رکورد قابل ثبت است.');
    }

    let targetUserId = auth.user.id;
    if (body.user_id !== undefined && Number(body.user_id) !== auth.user.id) {
      if (auth.user.role !== 'manager') {
        return sendError(res, 403, 'اجازه ثبت تردد برای کاربر دیگر را ندارید.');
      }
      targetUserId = Number(body.user_id);
      if (!getCompanyUserRow(db, targetUserId, auth.user.company_id)) {
        return sendError(res, 404, 'کاربر مورد نظر یافت نشد.');
      }
    }

    const validated = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] || {};
      const workDate = String(item.work_date || '').trim();
      const checkIn = String(item.check_in || '').trim();
      const checkOut = String(item.check_out || '').trim();
      if (!parseIsoDate(workDate)) {
        return sendError(res, 400, `تاریخ ردیف ${i + 1} نامعتبر است.`);
      }
      if (parseHHMM(checkIn) === null || parseHHMM(checkOut) === null) {
        return sendError(res, 400, `ساعت ورود یا خروج ردیف ${i + 1} نامعتبر است.`);
      }
      let nextDay = item.check_out_next_day ? 1 : 0;
      if (parseHHMM(checkOut) < parseHHMM(checkIn)) {
        nextDay = 1;
      } else if (parseHHMM(checkOut) === parseHHMM(checkIn) && !nextDay) {
        return sendError(res, 400, `ساعت ورود و خروج ردیف ${i + 1} نمی‌تواند برابر باشد.`);
      }
      validated.push({
        work_date: workDate,
        check_in: checkIn,
        check_out: checkOut,
        check_out_next_day: nextDay,
        note: String(item.note || '').trim().slice(0, 200),
      });
    }

    const nowIso = new Date().toISOString();
    const insertStmt = db.prepare(
      `INSERT INTO attendance_logs (
        user_id, work_date, check_in, check_out, check_out_next_day,
        note, manager_note, approved, source, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '', ?, 'manual', ?, ?)`
    );
    const approvedFlag = auth.user.role === 'manager' && body.approved ? 1 : 0;

    db.exec('BEGIN TRANSACTION;');
    try {
      for (const v of validated) {
        insertStmt.run(
          targetUserId,
          v.work_date,
          v.check_in,
          v.check_out,
          v.check_out_next_day,
          v.note,
          approvedFlag,
          nowIso,
          nowIso
        );
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    return sendJson(res, 201, { ok: true, count: validated.length });
  }

  // --- Manual Create Entry ---
  if (method === 'POST' && pathname === '/api/attendance/logs') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);

    let targetUserId = auth.user.id;
    if (body.user_id !== undefined && Number(body.user_id) !== auth.user.id) {
      if (auth.user.role !== 'manager') {
        return sendError(res, 403, 'اجازه ثبت تردد برای کاربر دیگر را ندارید.');
      }
      targetUserId = Number(body.user_id);
      const targetUser = getCompanyUserRow(db, targetUserId, auth.user.company_id);
      if (!targetUser) return sendError(res, 404, 'کاربر مورد نظر یافت نشد.');
    }

    const workDate = String(body.work_date || '').trim();
    if (!parseIsoDate(workDate)) {
      return sendError(res, 400, 'تاریخ انتخاب‌شده نامعتبر است.');
    }

    const checkIn = String(body.check_in || '').trim();
    if (parseHHMM(checkIn) === null) {
      return sendError(res, 400, 'ساعت ورود باید به فرمت HH:MM باشد.');
    }

    const rawCheckOut = body.check_out ? String(body.check_out).trim() : '';
    let checkOut = null;
    let nextDay = body.check_out_next_day ? 1 : 0;
    if (rawCheckOut) {
      if (parseHHMM(rawCheckOut) === null) {
        return sendError(res, 400, 'ساعت خروج باید به فرمت HH:MM باشد.');
      }
      checkOut = rawCheckOut;
      if (parseHHMM(checkOut) < parseHHMM(checkIn)) {
        nextDay = 1;
      } else if (parseHHMM(checkOut) === parseHHMM(checkIn) && !nextDay) {
        return sendError(res, 400, 'ساعت خروج نمی‌تواند دقیقاً برابر ساعت ورود باشد.');
      }
    }

    const note = String(body.note || '').trim().slice(0, 200);
    const managerNote =
      auth.user.role === 'manager' ? String(body.manager_note || '').trim().slice(0, 200) : '';
    const approved = auth.user.role === 'manager' && body.approved ? 1 : 0;
    const nowIso = new Date().toISOString();

    const info = db
      .prepare(
        `INSERT INTO attendance_logs (
          user_id, work_date, check_in, check_out, check_out_next_day,
          note, manager_note, approved, source, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`
      )
      .run(
        targetUserId,
        workDate,
        checkIn,
        checkOut,
        nextDay,
        note,
        managerNote,
        approved,
        nowIso,
        nowIso
      );

    const created = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(info.lastInsertRowid);
    return sendJson(res, 201, { ok: true, log: created });
  }

  // --- Update / Delete Entry ---
  const logMatch = /^\/api\/attendance\/logs\/(\d+)$/.exec(pathname);
  if (logMatch) {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const logId = Number(logMatch[1]);
    const existing = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(logId);
    if (!existing) return sendError(res, 404, 'رکورد تردد پیدا نشد.');

    const isOwner = existing.user_id === auth.user.id;
    const logOwner = getUserRowById(existing.user_id);
    const isManager =
      auth.user.role === 'manager' &&
      logOwner &&
      logOwner.company_id === auth.user.company_id;
    if (!isOwner && !isManager) {
      return sendError(res, 404, 'رکورد تردد پیدا نشد.');
    }

    if (method === 'DELETE') {
      db.prepare('DELETE FROM attendance_logs WHERE id = ?').run(logId);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      const workDate =
        body.work_date !== undefined ? String(body.work_date).trim() : existing.work_date;
      if (!parseIsoDate(workDate)) {
        return sendError(res, 400, 'تاریخ نامعتبر است.');
      }

      const checkIn =
        body.check_in !== undefined ? String(body.check_in).trim() : existing.check_in;
      if (parseHHMM(checkIn) === null) {
        return sendError(res, 400, 'ساعت ورود نامعتبر است.');
      }

      let checkOut = existing.check_out;
      if (body.check_out !== undefined) {
        const trimmed = body.check_out ? String(body.check_out).trim() : '';
        if (!trimmed) {
          checkOut = null;
        } else {
          if (parseHHMM(trimmed) === null) {
            return sendError(res, 400, 'ساعت خروج نامعتبر است.');
          }
          checkOut = trimmed;
        }
      }

      let nextDay =
        body.check_out_next_day !== undefined
          ? body.check_out_next_day
            ? 1
            : 0
          : existing.check_out_next_day;
      if (checkOut) {
        if (parseHHMM(checkOut) < parseHHMM(checkIn)) {
          nextDay = 1;
        } else if (parseHHMM(checkOut) === parseHHMM(checkIn) && !nextDay) {
          return sendError(res, 400, 'ساعت خروج نمی‌تواند دقیقاً برابر ساعت ورود باشد.');
        }
      } else {
        nextDay = 0;
      }

      const note =
        body.note !== undefined ? String(body.note).trim().slice(0, 200) : existing.note;
      const managerNote =
        isManager && body.manager_note !== undefined
          ? String(body.manager_note).trim().slice(0, 200)
          : existing.manager_note;
      const approved =
        isManager && body.approved !== undefined
          ? body.approved
            ? 1
            : 0
          : existing.approved;

      db.prepare(
        `UPDATE attendance_logs
         SET work_date = ?, check_in = ?, check_out = ?, check_out_next_day = ?,
             note = ?, manager_note = ?, approved = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        workDate,
        checkIn,
        checkOut,
        nextDay,
        note,
        managerNote,
        approved,
        new Date().toISOString(),
        logId
      );

      const updated = db.prepare('SELECT * FROM attendance_logs WHERE id = ?').get(logId);
      return sendJson(res, 200, { ok: true, log: updated });
    }
  }

  // --- Self Policy Settings (disabled for employees; manager configures per employee) ---
  if (method === 'PATCH' && pathname === '/api/settings/policy') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    return sendError(res, 403, 'تنظیم ساعت کاری و نحوه محاسبه اضافه‌کاری فقط از طریق پنل مدیر انجام می‌شود.');
  }

  // --- Manager account + company settings ---
  if (method === 'PATCH' && pathname === '/api/settings/manager-profile') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const current = getUserRowById(auth.user.id);
    const slug = current.company_slug;
    // Username local part is editable; the .<slug> suffix is fixed by the company.
    const localCheck = parseLocalUsername(
      body.username !== undefined ? body.username : current.username,
      slug
    );
    if (localCheck.error) return sendError(res, 400, localCheck.error);
    const username = fullUsername(localCheck.local, slug);
    const fullName = String(body.full_name || '').trim();
    const department = String(body.department || '').trim().slice(0, 60);
    const jobTitle = String(body.job_title || '').trim().slice(0, 60);
    const newPassword = String(body.new_password || '');
    const companyName =
      body.company_name !== undefined ? String(body.company_name).trim() : current.company_name;
    if (body.company_slug !== undefined && String(body.company_slug).trim().toLowerCase() !== slug) {
      return sendError(res, 400, 'شناسهٔ شرکت قابل تغییر نیست.');
    }
    if (companyName.length < 2 || companyName.length > 80) {
      return sendError(res, 400, 'نام شرکت باید بین ۲ تا ۸۰ کاراکتر باشد.');
    }
    if (fullName.length < 2 || fullName.length > 80) return sendError(res, 400, 'نام و نام خانوادگی معتبر وارد کنید.');
    if (newPassword && newPassword.length < 6) return sendError(res, 400, 'رمز عبور جدید باید حداقل ۶ کاراکتر باشد.');
    if ((username !== current.username || newPassword) && !verifyPassword(String(body.current_password || ''), current.password_hash)) {
      return sendError(res, 403, 'رمز عبور فعلی اشتباه است.');
    }
    if (usernameTaken(db, username, current.id)) {
      return sendError(res, 409, 'این نام کاربری قبلاً ثبت شده است.');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      // Renaming drops the pre-migration legacy alias for the old name.
      db.prepare(
        `UPDATE users SET username = ?, legacy_username = ?, full_name = ?,
           department = ?, job_title = ?, password_hash = ? WHERE id = ?`
      ).run(
        username,
        username === current.username ? current.legacy_username : null,
        fullName,
        department,
        jobTitle,
        newPassword ? hashPassword(newPassword) : current.password_hash,
        current.id
      );
      db.prepare('UPDATE companies SET name = ? WHERE id = ?').run(companyName, current.company_id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (newPassword) db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(current.id, auth.token);
    const user = sanitizeUser(getUserRowById(current.id));
    return sendJson(res, 200, { ok: true, user, company: user.company });
  }

  // --- Profile Update (name / department / job_title) ---
  if (method === 'PATCH' && pathname === '/api/settings/profile') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const current = getUserRowById(auth.user.id);
    const fullName =
      body.full_name !== undefined ? String(body.full_name).trim() : current.full_name;
    const department =
      body.department !== undefined ? String(body.department).trim().slice(0, 60) : current.department;
    const jobTitle =
      body.job_title !== undefined ? String(body.job_title).trim().slice(0, 60) : current.job_title;

    if (fullName.length < 2) {
      return sendError(res, 400, 'نام و نام خانوادگی معتبر وارد کنید.');
    }

    db.prepare('UPDATE users SET full_name = ?, department = ?, job_title = ? WHERE id = ?').run(
      fullName,
      department,
      jobTitle,
      auth.user.id
    );
    const user = sanitizeUser(getUserRowById(auth.user.id));
    return sendJson(res, 200, { ok: true, user, company: user.company });
  }

  // --- Self CSV Export ---
  if (method === 'GET' && pathname === '/api/export') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const userRow = getUserRowById(auth.user.id);
    const summary = getSummaryForUser(userRow, monthKey);
    const csv = buildCsvForSummaries([{ user: sanitizeUser(userRow), summary }], summary.month.monthLabel);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="timeyar-${userRow.username}-${summary.month.monthKey}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.end(csv);
    return;
  }

  // --- Official (shared) & company holidays ---
  if (method === 'GET' && pathname === '/api/holidays/calendar') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const range = getJalaliMonthRange(monthKey);
    const holidayMap = getHolidayMapForRange(
      db, range.startDate, range.endDate, range.jy, auth.user.company_id
    );
    const WEEKDAY_ORDER = {
      'شنبه': 0,
      'یکشنبه': 1,
      'دوشنبه': 2,
      'سه‌شنبه': 3,
      'چهارشنبه': 4,
      'پنج‌شنبه': 5,
      'جمعه': 6,
    };

    const days = [];
    for (let i = 0; i < range.daysInMonth; i += 1) {
      const workDate = require('./lib/jalali').addDaysIso(range.startDate, i);
      const j = formatJalaliFromIso(workDate);
      const h = holidayMap.get(workDate) || null;
      const isWeekend = j.weekdayFa === 'جمعه';
      days.push({
        work_date: workDate,
        jalali_date: j.jalaliDate,
        jalali_label: j.jalaliLabel,
        short_label: j.shortLabel,
        day_number: j.jd,
        weekday_fa: j.weekdayFa,
        weekday_index: WEEKDAY_ORDER[j.weekdayFa] ?? 0,
        is_weekend: isWeekend,
        is_official_holiday: Boolean(h),
        holiday_title: h ? h.title : null,
        holiday_source: h ? h.source : null,
        is_holiday: isWeekend || Boolean(h),
        is_today: workDate === now.workDate,
      });
    }

    return sendJson(res, 200, {
      ok: true,
      month: range,
      prev_month: shiftJalaliMonth(range.monthKey, -1),
      next_month: shiftJalaliMonth(range.monthKey, 1),
      days,
    });
  }

  if (method === 'GET' && pathname === '/api/holidays') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthParam = urlObj.searchParams.get('month');
    const yearParam = Number(urlObj.searchParams.get('year')) || (monthParam ? Number(monthParam.split('-')[0]) : now.jy);
    ensureHolidaysSeeded(db, yearParam);

    let rows;
    if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
      const range = getJalaliMonthRange(monthParam);
      rows = listHolidays(db, {
        startDate: range.startDate,
        endDate: range.endDate,
        companyId: auth.user.company_id,
      });
    } else {
      rows = listHolidays(db, { year: yearParam, companyId: auth.user.company_id });
    }
    const holidays = rows.map((r) => ({
      ...r,
      jalali: formatJalaliFromIso(r.work_date),
    }));
    return sendJson(res, 200, { ok: true, year: yearParam, holidays });
  }

  if (method === 'POST' && pathname === '/api/holidays/sync') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const now = getTehranNowParts();
    const monthKey = body.month || now.jalaliMonthKey;
    const result = await syncMonthHolidaysFromApi(db, monthKey);
    const range = getJalaliMonthRange(monthKey);
    const rows = listHolidays(db, { year: range.jy, companyId: auth.user.company_id });
    return sendJson(res, 200, {
      ok: true,
      result,
      holidays: rows.map((r) => ({ ...r, jalali: formatJalaliFromIso(r.work_date) })),
    });
  }

  // Add a company holiday, or (is_holiday=false) mark an official holiday as
  // a working day for this company only.
  if (method === 'POST' && pathname === '/api/holidays') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const workDate = String(body.work_date || '').trim();
    const isHoliday = body.is_holiday !== false;
    const title = String(body.title || '').trim().slice(0, 120);
    if (!parseIsoDate(workDate)) {
      return sendError(res, 400, 'تاریخ تعطیلی نامعتبر است.');
    }
    if (isHoliday && title.length < 2) {
      return sendError(res, 400, 'عنوان مناسبت/تعطیلی را وارد کنید.');
    }
    const j = formatJalaliFromIso(workDate);
    db.prepare(`
      INSERT INTO company_holidays (company_id, work_date, jalali_date, title, is_holiday, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(company_id, work_date) DO UPDATE SET
        jalali_date = excluded.jalali_date,
        title = excluded.title,
        is_holiday = excluded.is_holiday
    `).run(
      auth.user.company_id,
      workDate,
      j.jalaliDate,
      isHoliday ? title : '',
      isHoliday ? 1 : 0,
      new Date().toISOString()
    );
    return sendJson(res, 201, {
      ok: true,
      holiday: {
        work_date: workDate,
        jalali_date: j.jalaliDate,
        title: isHoliday ? title : '',
        source: 'custom',
        is_holiday: isHoliday,
        company_id: auth.user.company_id,
        jalali: j,
      },
    });
  }

  // Removes only this company's override for the day; official holidays and
  // other companies are untouched (an official holiday becomes visible again).
  const holidayDelMatch = /^\/api\/holidays\/(\d{4}-\d{2}-\d{2})$/.exec(pathname);
  if (method === 'DELETE' && holidayDelMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const info = db
      .prepare('DELETE FROM company_holidays WHERE company_id = ? AND work_date = ?')
      .run(auth.user.company_id, holidayDelMatch[1]);
    if (info.changes === 0) {
      return sendError(res, 404, 'تعطیلی سازمانی برای این روز در شرکت شما ثبت نشده است.');
    }
    return sendJson(res, 200, { ok: true });
  }

  // --- Manager Overview (own company only) ---
  if (method === 'GET' && pathname === '/api/manager/overview') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const range = getJalaliMonthRange(monthKey);
    const users = db
      .prepare(
        `${USER_WITH_COMPANY_SELECT}
         WHERE u.company_id = ?
         ORDER BY CASE u.role WHEN 'manager' THEN 0 ELSE 1 END, u.full_name ASC`
      )
      .all(auth.user.company_id);

    let teamTotalMinutes = 0;
    let teamRegularMinutes = 0;
    let teamOvertimeMinutes = 0;
    let presentNowCount = 0;
    let pendingApprovalsCount = 0;

    const employees = users.map((u) => {
      const summary = getSummaryForUser(u, range.monthKey);
      const openLog = getOpenLogForUser(u.id);
      const isPresent = Boolean(openLog) && Boolean(u.is_active);
      if (isPresent) presentNowCount += 1;

      teamTotalMinutes += summary.totals.total_minutes;
      teamRegularMinutes += summary.totals.regular_minutes;
      teamOvertimeMinutes += summary.totals.overtime_minutes;
      pendingApprovalsCount +=
        summary.totals.entries_count - summary.totals.approved_entries_count;

      return {
        user: sanitizeUser(u),
        is_present: isPresent,
        active_log: openLog
          ? {
              id: openLog.id,
              work_date: openLog.work_date,
              check_in: openLog.check_in,
              note: openLog.note || '',
            }
          : null,
        today: summary.today,
        totals: summary.totals,
        policy: summary.policy,
      };
    });

    return sendJson(res, 200, {
      ok: true,
      company: auth.user.company,
      now,
      month: range,
      prev_month: shiftJalaliMonth(range.monthKey, -1),
      next_month: shiftJalaliMonth(range.monthKey, 1),
      kpis: {
        users_count: employees.filter((e) => e.user.role === 'employee').length,
        present_now: presentNowCount,
        team_total_minutes: teamTotalMinutes,
        team_regular_minutes: teamRegularMinutes,
        team_overtime_minutes: teamOvertimeMinutes,
        pending_approvals: pendingApprovalsCount,
      },
      employees,
    });
  }

  // --- Manager Create Employee (own company; suffix added server-side) ---
  if (method === 'POST' && pathname === '/api/manager/users') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const slug = auth.user.company.slug;
    const localCheck = parseLocalUsername(body.username, slug);
    if (localCheck.error) return sendError(res, 400, localCheck.error);
    const username = fullUsername(localCheck.local, slug);
    const fullName = String(body.full_name || '').trim();
    const password = String(body.password || '');
    const role = body.role === 'manager' ? 'manager' : 'employee';
    const department = String(body.department || '').trim().slice(0, 60);
    const jobTitle = String(body.job_title || '').trim().slice(0, 60);

    if (fullName.length < 2) {
      return sendError(res, 400, 'نام و نام خانوادگی الزامی است.');
    }
    if (password.length < 6) {
      return sendError(res, 400, 'رمز عبور موقت باید حداقل ۶ کاراکتر باشد.');
    }
    if (usernameTaken(db, username)) {
      return sendError(res, 409, `نام کاربری ${username} در شرکت شما قبلاً ثبت شده است.`);
    }

    const base = {
      overtime_mode: 'daily',
      daily_target_minutes: 240,
      monthly_target_minutes: 5280,
      hourly_rate: 0,
      overtime_multiplier: 1.4,
    };
    const policy = normalizePolicyInput(body, base);
    if (policy.error) return sendError(res, 400, policy.error);

    // company_id always comes from the manager's session, never the client.
    // The password is temporary: the user must change it on first login.
    const info = db
      .prepare(
        `INSERT INTO users (
          username, full_name, password_hash, role, department, job_title,
          overtime_mode, daily_target_minutes, monthly_target_minutes,
          hourly_rate, overtime_multiplier, company_id, is_active,
          must_change_password, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?)`
      )
      .run(
        username,
        fullName,
        hashPassword(password),
        role,
        department,
        jobTitle,
        policy.overtime_mode,
        policy.daily_target_minutes,
        policy.monthly_target_minutes,
        policy.hourly_rate,
        policy.overtime_multiplier,
        auth.user.company_id,
        new Date().toISOString()
      );

    const created = getUserRowById(Number(info.lastInsertRowid));
    return sendJson(res, 201, { ok: true, user: sanitizeUser(created) });
  }

  // --- Manager Employee Summary ---
  const mgrSummaryMatch = /^\/api\/manager\/users\/(\d+)\/summary$/.exec(pathname);
  if (method === 'GET' && mgrSummaryMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const userRow = getCompanyUserRow(db, Number(mgrSummaryMatch[1]), auth.user.company_id);
    if (!userRow) return sendError(res, 404, 'کاربر پیدا نشد.');
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const summary = getSummaryForUser(userRow, monthKey);
    return sendJson(res, 200, {
      ok: true,
      user: sanitizeUser(userRow),
      now,
      prev_month: shiftJalaliMonth(summary.month.monthKey, -1),
      next_month: shiftJalaliMonth(summary.month.monthKey, 1),
      summary,
    });
  }

  // --- Manager Bulk Approve Month ---
  const mgrApproveMatch = /^\/api\/manager\/users\/(\d+)\/approve-month$/.exec(pathname);
  if (method === 'POST' && mgrApproveMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const userRow = getCompanyUserRow(db, Number(mgrApproveMatch[1]), auth.user.company_id);
    if (!userRow) return sendError(res, 404, 'کاربر پیدا نشد.');
    const body = await readJsonBody(req);
    const range = getJalaliMonthRange(body.month);
    const approved = body.approved === false ? 0 : 1;

    const info = db
      .prepare(
        `UPDATE attendance_logs
         SET approved = ?, updated_at = ?
         WHERE user_id = ? AND work_date >= ? AND work_date <= ?`
      )
      .run(approved, new Date().toISOString(), userRow.id, range.startDate, range.endDate);

    return sendJson(res, 200, { ok: true, updated: info.changes });
  }

  // --- Manager Activate / Deactivate Employee ---
  const mgrActiveMatch = /^\/api\/manager\/users\/(\d+)\/active$/.exec(pathname);
  if (method === 'POST' && mgrActiveMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const target = getCompanyUserRow(db, Number(mgrActiveMatch[1]), auth.user.company_id);
    if (!target) return sendError(res, 404, 'کاربر پیدا نشد.');
    const body = await readJsonBody(req);
    const isActive = body.is_active === true || body.is_active === 1;
    if (!isActive) {
      if (target.id === auth.user.id) {
        return sendError(res, 400, 'امکان غیرفعال‌کردن حساب خودتان وجود ندارد.');
      }
      if (
        target.role === 'manager' &&
        target.is_active &&
        countActiveManagers(db, auth.user.company_id) <= 1
      ) {
        return sendError(res, 400, 'آخرین مدیر فعال شرکت را نمی‌توان غیرفعال کرد.');
      }
    }
    db.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, target.id);
    if (!isActive) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    }
    return sendJson(res, 200, { ok: true, user: sanitizeUser(getUserRowById(target.id)) });
  }

  // --- Manager Update Employee ---
  const mgrUserMatch = /^\/api\/manager\/users\/(\d+)$/.exec(pathname);
  if (method === 'PATCH' && mgrUserMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const current = getCompanyUserRow(db, Number(mgrUserMatch[1]), auth.user.company_id);
    if (!current) return sendError(res, 404, 'کاربر پیدا نشد.');
    const body = await readJsonBody(req);

    const policy = normalizePolicyInput(body, current);
    if (policy.error) return sendError(res, 400, policy.error);

    const fullName =
      body.full_name !== undefined ? String(body.full_name).trim() : current.full_name;
    const department =
      body.department !== undefined ? String(body.department).trim().slice(0, 60) : current.department;
    const jobTitle =
      body.job_title !== undefined ? String(body.job_title).trim().slice(0, 60) : current.job_title;
    const role =
      body.role === 'manager' || body.role === 'employee' ? body.role : current.role;

    if (fullName.length < 2) return sendError(res, 400, 'نام معتبر وارد کنید.');
    if (body.password !== undefined && body.password !== '' && String(body.password).length < 6) {
      return sendError(res, 400, 'رمز عبور موقت باید حداقل ۶ کاراکتر باشد.');
    }
    if (current.role === 'manager' && role === 'employee') {
      if (current.id === auth.user.id) {
        return sendError(res, 400, 'نقش خودتان را نمی‌توانید به کارمند تغییر دهید.');
      }
      if (current.is_active && countActiveManagers(db, auth.user.company_id) <= 1) {
        return sendError(res, 400, 'آخرین مدیر فعال شرکت را نمی‌توان به کارمند تبدیل کرد.');
      }
    }

    db.prepare(
      `UPDATE users
       SET full_name = ?, department = ?, job_title = ?, role = ?,
           overtime_mode = ?, daily_target_minutes = ?, monthly_target_minutes = ?,
           hourly_rate = ?, overtime_multiplier = ?
       WHERE id = ? AND company_id = ?`
    ).run(
      fullName,
      department,
      jobTitle,
      role,
      policy.overtime_mode,
      policy.daily_target_minutes,
      policy.monthly_target_minutes,
      policy.hourly_rate,
      policy.overtime_multiplier,
      current.id,
      auth.user.company_id
    );

    if (body.password) {
      const isSelf = current.id === auth.user.id;
      // A manager-reset password is temporary and forces a change at next
      // login; existing sessions of that user are invalidated.
      db.prepare(
        'UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?'
      ).run(hashPassword(String(body.password)), isSelf ? 0 : 1, current.id);
      if (isSelf) {
        db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(current.id, auth.token);
      } else {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(current.id);
      }
    }

    const updated = getUserRowById(current.id);
    return sendJson(res, 200, { ok: true, user: sanitizeUser(updated) });
  }

  // --- Manager Delete Employee ---
  if (method === 'DELETE' && mgrUserMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const target = getCompanyUserRow(db, Number(mgrUserMatch[1]), auth.user.company_id);
    if (!target) return sendError(res, 404, 'کاربر پیدا نشد.');
    if (target.id === auth.user.id) {
      return sendError(res, 400, 'امکان حذف حساب کاربری فعلی خودتان وجود ندارد.');
    }
    if (
      target.role === 'manager' &&
      target.is_active &&
      countActiveManagers(db, auth.user.company_id) <= 1
    ) {
      return sendError(res, 400, 'آخرین مدیر فعال شرکت را نمی‌توان حذف کرد.');
    }
    db.prepare('DELETE FROM users WHERE id = ? AND company_id = ?').run(
      target.id,
      auth.user.company_id
    );
    return sendJson(res, 200, { ok: true });
  }

  // --- Manager CSV Export (own company only) ---
  if (method === 'GET' && pathname === '/api/manager/export') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const range = getJalaliMonthRange(monthKey);
    const userIdParam = urlObj.searchParams.get('userId');

    let users;
    if (userIdParam && /^\d+$/.test(userIdParam)) {
      const row = getCompanyUserRow(db, Number(userIdParam), auth.user.company_id);
      if (!row) return sendError(res, 404, 'کاربر پیدا نشد.');
      users = [row];
    } else {
      users = db
        .prepare(
          `${USER_WITH_COMPANY_SELECT}
           WHERE u.company_id = ? AND u.role = 'employee' ORDER BY u.full_name ASC`
        )
        .all(auth.user.company_id);
    }

    const items = users.map((u) => ({
      user: sanitizeUser(u),
      summary: getSummaryForUser(u, range.monthKey),
    }));
    const csv = buildCsvForSummaries(items, range.monthLabel);
    const suffix = userIdParam ? users[0].username : 'all-team';
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="timeyar-${suffix}-${range.monthKey}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.end(csv);
    return;
  }

  return sendError(res, 404, 'مسیر درخواستی یافت نشد.');
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
      return;
    }
    serveStatic(req, res, urlObj.pathname);
  } catch (err) {
    console.error('[TimeYar error]', err);
    if (!res.headersSent) {
      sendError(res, 500, err.message || 'خطای داخلی سرور رخ داد.');
    }
  }
});

// Initialize database eagerly on boot
getDb();

server.listen(PORT, HOST, () => {
  console.log(`TimeYar server running at http://${HOST}:${server.address().port}`);
});

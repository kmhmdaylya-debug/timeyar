'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const {
  getDb,
  sanitizeUser,
  createSession,
  getUserBySession,
  deleteSession,
  getLogsForUserRange,
  getOpenLogForUser,
} = require('./lib/db');
const {
  SESSION_COOKIE,
  hashPassword,
  verifyPassword,
  parseCookies,
  buildSessionCookie,
  clearSessionCookie,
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

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { ok: false, error: message });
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

function requireAuth(req, res) {
  const auth = getAuthenticatedUser(req);
  if (!auth) {
    sendError(res, 401, 'لطفاً ابتدا وارد حساب کاربری خود شوید.');
    return null;
  }
  return auth;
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
  const holidayMap = getHolidayMapForRange(db, range.startDate, range.endDate, range.jy);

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
  let target = pathname === '/' ? '/index.html' : pathname;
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
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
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

  // --- Auth ---
  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!username || !password) {
      return sendError(res, 400, 'نام کاربری و رمز عبور الزامی است.');
    }
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!row || !verifyPassword(password, row.password_hash)) {
      return sendError(res, 401, 'نام کاربری یا رمز عبور اشتباه است.');
    }
    const token = createSession(row.id);
    return sendJson(
      res,
      200,
      { ok: true, user: sanitizeUser(row) },
      { 'Set-Cookie': buildSessionCookie(token) }
    );
  }

  if (method === 'POST' && pathname === '/api/auth/register') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const fullName = String(body.full_name || '').trim();
    const password = String(body.password || '');
    const role = body.role === 'manager' ? 'manager' : 'employee';
    const department = String(body.department || '').trim().slice(0, 60);
    const jobTitle = String(body.job_title || '').trim().slice(0, 60);

    if (!/^[a-z0-9_.-]{3,30}$/.test(username)) {
      return sendError(
        res,
        400,
        'نام کاربری باید بین ۳ تا ۳۰ کاراکتر انگلیسی، عدد، نقطه یا خط زیر باشد.'
      );
    }
    if (fullName.length < 2 || fullName.length > 80) {
      return sendError(res, 400, 'نام و نام خانوادگی را به‌درستی وارد کنید.');
    }
    if (password.length < 6) {
      return sendError(res, 400, 'رمز عبور باید حداقل ۶ کاراکتر باشد.');
    }
    const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (exists) {
      return sendError(res, 409, 'این نام کاربری قبلاً ثبت شده است.');
    }

    const mode = body.overtime_mode === 'monthly' ? 'monthly' : 'daily';
    const dailyTarget = Math.min(1440, Math.max(15, Number(body.daily_target_minutes) || 240));
    const monthlyTarget = Math.min(44640, Math.max(60, Number(body.monthly_target_minutes) || 5280));
    const nowIso = new Date().toISOString();

    const info = db
      .prepare(
        `INSERT INTO users (
          username, full_name, password_hash, role, department, job_title,
          overtime_mode, daily_target_minutes, monthly_target_minutes,
          hourly_rate, overtime_multiplier, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1.4, ?)`
      )
      .run(
        username,
        fullName,
        hashPassword(password),
        role,
        department,
        jobTitle,
        mode,
        Math.round(dailyTarget),
        Math.round(monthlyTarget),
        nowIso
      );

    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    const token = createSession(row.id);
    return sendJson(
      res,
      201,
      { ok: true, user: sanitizeUser(row) },
      { 'Set-Cookie': buildSessionCookie(token) }
    );
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    const auth = getAuthenticatedUser(req);
    if (auth) deleteSession(auth.token);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
  }

  if (method === 'GET' && pathname === '/api/auth/me') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    return sendJson(res, 200, {
      ok: true,
      user: auth.user,
      now,
      current_month: getJalaliMonthRange(now.jalaliMonthKey),
    });
  }

  // --- Employee Dashboard ---
  if (method === 'GET' && pathname === '/api/dashboard') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthParam = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(auth.user.id);
    const summary = getSummaryForUser(userRow, monthParam);
    return sendJson(res, 200, {
      ok: true,
      user: sanitizeUser(userRow),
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
      if (!db.prepare('SELECT id FROM users WHERE id = ?').get(targetUserId)) {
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
      const targetUser = db.prepare('SELECT id FROM users WHERE id = ?').get(targetUserId);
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
    const isManager = auth.user.role === 'manager';
    if (!isOwner && !isManager) {
      return sendError(res, 403, 'دسترسی غیرمجاز به این رکورد.');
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

  // --- Profile Update (name / department / job_title) ---
  if (method === 'PATCH' && pathname === '/api/settings/profile') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(auth.user.id);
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
    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(auth.user.id);
    return sendJson(res, 200, { ok: true, user: sanitizeUser(updated) });
  }

  // --- Self CSV Export ---
  if (method === 'GET' && pathname === '/api/export') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(auth.user.id);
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

  // --- Official & Custom Holidays ---
  if (method === 'GET' && pathname === '/api/holidays/calendar') {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const range = getJalaliMonthRange(monthKey);
    const holidayMap = getHolidayMapForRange(db, range.startDate, range.endDate, range.jy);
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
      rows = db
        .prepare('SELECT * FROM holidays WHERE work_date >= ? AND work_date <= ? ORDER BY work_date ASC')
        .all(range.startDate, range.endDate);
    } else {
      rows = db
        .prepare('SELECT * FROM holidays WHERE jalali_date LIKE ? ORDER BY jalali_date ASC')
        .all(`${yearParam}-%`);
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
    const rows = db
      .prepare('SELECT * FROM holidays WHERE jalali_date LIKE ? ORDER BY jalali_date ASC')
      .all(`${range.jy}-%`);
    return sendJson(res, 200, {
      ok: true,
      result,
      holidays: rows.map((r) => ({ ...r, jalali: formatJalaliFromIso(r.work_date) })),
    });
  }

  if (method === 'POST' && pathname === '/api/holidays') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const workDate = String(body.work_date || '').trim();
    const title = String(body.title || '').trim().slice(0, 120);
    if (!parseIsoDate(workDate)) {
      return sendError(res, 400, 'تاریخ تعطیلی نامعتبر است.');
    }
    if (title.length < 2) {
      return sendError(res, 400, 'عنوان مناسبت/تعطیلی را وارد کنید.');
    }
    const j = formatJalaliFromIso(workDate);
    db.prepare(`
      INSERT INTO holidays (work_date, jalali_date, title, source, created_at)
      VALUES (?, ?, ?, 'custom', ?)
      ON CONFLICT(work_date) DO UPDATE SET
        title = excluded.title,
        source = 'custom'
    `).run(workDate, j.jalaliDate, title, new Date().toISOString());
    return sendJson(res, 201, {
      ok: true,
      holiday: { work_date: workDate, jalali_date: j.jalaliDate, title, source: 'custom', jalali: j },
    });
  }

  const holidayDelMatch = /^\/api\/holidays\/(\d{4}-\d{2}-\d{2})$/.exec(pathname);
  if (method === 'DELETE' && holidayDelMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    db.prepare('DELETE FROM holidays WHERE work_date = ?').run(holidayDelMatch[1]);
    return sendJson(res, 200, { ok: true });
  }

  // --- Manager Overview ---
  if (method === 'GET' && pathname === '/api/manager/overview') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const range = getJalaliMonthRange(monthKey);
    const users = db
      .prepare("SELECT * FROM users WHERE role = 'employee' ORDER BY full_name ASC")
      .all();

    let teamTotalMinutes = 0;
    let teamRegularMinutes = 0;
    let teamOvertimeMinutes = 0;
    let presentNowCount = 0;
    let pendingApprovalsCount = 0;

    const employees = users.map((u) => {
      const summary = getSummaryForUser(u, range.monthKey);
      const openLog = getOpenLogForUser(u.id);
      const isPresent = Boolean(openLog);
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
      now,
      month: range,
      prev_month: shiftJalaliMonth(range.monthKey, -1),
      next_month: shiftJalaliMonth(range.monthKey, 1),
      kpis: {
        users_count: employees.length,
        present_now: presentNowCount,
        team_total_minutes: teamTotalMinutes,
        team_regular_minutes: teamRegularMinutes,
        team_overtime_minutes: teamOvertimeMinutes,
        pending_approvals: pendingApprovalsCount,
      },
      employees,
    });
  }

  // --- Manager Create Employee ---
  if (method === 'POST' && pathname === '/api/manager/users') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const fullName = String(body.full_name || '').trim();
    const password = String(body.password || '');
    const role = body.role === 'manager' ? 'manager' : 'employee';
    const department = String(body.department || '').trim().slice(0, 60);
    const jobTitle = String(body.job_title || '').trim().slice(0, 60);

    if (!/^[a-z0-9_.-]{3,30}$/.test(username)) {
      return sendError(res, 400, 'نام کاربری باید بین ۳ تا ۳۰ کاراکتر انگلیسی یا عدد باشد.');
    }
    if (fullName.length < 2) {
      return sendError(res, 400, 'نام و نام خانوادگی الزامی است.');
    }
    if (password.length < 6) {
      return sendError(res, 400, 'رمز عبور باید حداقل ۶ کاراکتر باشد.');
    }
    if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
      return sendError(res, 409, 'این نام کاربری قبلاً ثبت شده است.');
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

    const info = db
      .prepare(
        `INSERT INTO users (
          username, full_name, password_hash, role, department, job_title,
          overtime_mode, daily_target_minutes, monthly_target_minutes,
          hourly_rate, overtime_multiplier, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        new Date().toISOString()
      );

    const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    return sendJson(res, 201, { ok: true, user: sanitizeUser(created) });
  }

  // --- Manager Employee Summary ---
  const mgrSummaryMatch = /^\/api\/manager\/users\/(\d+)\/summary$/.exec(pathname);
  if (method === 'GET' && mgrSummaryMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const userId = Number(mgrSummaryMatch[1]);
    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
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
    const userId = Number(mgrApproveMatch[1]);
    const userRow = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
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
      .run(approved, new Date().toISOString(), userId, range.startDate, range.endDate);

    return sendJson(res, 200, { ok: true, updated: info.changes });
  }

  // --- Manager Update Employee ---
  const mgrUserMatch = /^\/api\/manager\/users\/(\d+)$/.exec(pathname);
  if (method === 'PATCH' && mgrUserMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const userId = Number(mgrUserMatch[1]);
    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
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

    db.prepare(
      `UPDATE users
       SET full_name = ?, department = ?, job_title = ?, role = ?,
           overtime_mode = ?, daily_target_minutes = ?, monthly_target_minutes = ?,
           hourly_rate = ?, overtime_multiplier = ?
       WHERE id = ?`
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
      userId
    );

    if (body.password && String(body.password).length >= 6) {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
        hashPassword(String(body.password)),
        userId
      );
    }

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    return sendJson(res, 200, { ok: true, user: sanitizeUser(updated) });
  }

  // --- Manager Delete Employee ---
  if (method === 'DELETE' && mgrUserMatch) {
    const auth = requireManager(req, res);
    if (!auth) return;
    const userId = Number(mgrUserMatch[1]);
    if (userId === auth.user.id) {
      return sendError(res, 400, 'امکان حذف حساب کاربری فعلی خودتان وجود ندارد.');
    }
    const existing = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!existing) return sendError(res, 404, 'کاربر پیدا نشد.');
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    return sendJson(res, 200, { ok: true });
  }

  // --- Manager CSV Export ---
  if (method === 'GET' && pathname === '/api/manager/export') {
    const auth = requireManager(req, res);
    if (!auth) return;
    const now = getTehranNowParts();
    const monthKey = urlObj.searchParams.get('month') || now.jalaliMonthKey;
    const range = getJalaliMonthRange(monthKey);
    const userIdParam = urlObj.searchParams.get('userId');

    let users;
    if (userIdParam && /^\d+$/.test(userIdParam)) {
      const row = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userIdParam));
      if (!row) return sendError(res, 404, 'کاربر پیدا نشد.');
      users = [row];
    } else {
      users = db.prepare("SELECT * FROM users WHERE role = 'employee' ORDER BY full_name ASC").all();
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
  console.log(`TimeYar server running at http://${HOST}:${PORT}`);
});

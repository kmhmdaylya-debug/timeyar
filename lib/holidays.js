'use strict';

const { jalaliToGregorian, jalaliMonthLength, pad2, getJalaliMonthRange } = require('./jalali');

// Official Iranian public holidays for 1405 (source: Supreme Council of Cultural Revolution / ISNA)
const OFFICIAL_HOLIDAYS_1405 = [
  ['1405-01-01', 'آغاز نوروز و عید سعید فطر'],
  ['1405-01-02', 'عید نوروز و تعطیل به مناسبت عید سعید فطر'],
  ['1405-01-03', 'عید نوروز'],
  ['1405-01-04', 'عید نوروز'],
  ['1405-01-12', 'روز جمهوری اسلامی ایران'],
  ['1405-01-13', 'روز طبیعت (سیزده‌به‌در)'],
  ['1405-03-06', 'عید سعید قربان'],
  ['1405-03-14', 'رحلت حضرت امام خمینی (ره) و عید سعید غدیر خم'],
  ['1405-03-15', 'قیام ۱۵ خرداد'],
  ['1405-04-03', 'تاسوعای حسینی'],
  ['1405-04-04', 'عاشورای حسینی'],
  ['1405-05-13', 'اربعین حسینی'],
  ['1405-05-21', 'رحلت حضرت رسول اکرم (ص) و شهادت امام حسن مجتبی (ع)'],
  ['1405-05-22', 'شهادت امام رضا (ع)'],
  ['1405-05-30', 'شهادت امام حسن عسکری (ع)'],
  ['1405-06-08', 'ولادت حضرت رسول اکرم (ص) و امام جعفر صادق (ع)'],
  ['1405-08-22', 'شهادت حضرت فاطمه زهرا (س)'],
  ['1405-10-02', 'ولادت امام علی (ع) و روز پدر'],
  ['1405-10-16', 'مبعث حضرت رسول اکرم (ص)'],
  ['1405-11-04', 'ولادت حضرت قائم (عج) و نیمه شعبان'],
  ['1405-11-22', 'پیروزی انقلاب اسلامی ایران'],
  ['1405-12-09', 'شهادت حضرت علی (ع)'],
  ['1405-12-19', 'عید سعید فطر'],
  ['1405-12-20', 'تعطیل به مناسبت عید سعید فطر'],
  ['1405-12-29', 'روز ملی شدن صنعت نفت ایران'],
];

// Permanent solar Iranian public holidays (valid in every Jalali year as fallback)
const FIXED_SOLAR_HOLIDAYS = [
  ['01-01', 'جشن نوروز'],
  ['01-02', 'عید نوروز'],
  ['01-03', 'عید نوروز'],
  ['01-04', 'عید نوروز'],
  ['01-12', 'روز جمهوری اسلامی ایران'],
  ['01-13', 'روز طبیعت (سیزده‌به‌در)'],
  ['03-14', 'رحلت حضرت امام خمینی (ره)'],
  ['03-15', 'قیام ۱۵ خرداد'],
  ['11-22', 'پیروزی انقلاب اسلامی ایران'],
  ['12-29', 'روز ملی شدن صنعت نفت ایران'],
];

function jalaliKeyToIso(jDateKey) {
  const [jy, jm, jd] = String(jDateKey).split('-').map(Number);
  const g = jalaliToGregorian(jy, jm, jd);
  return `${g.gy}-${pad2(g.gm)}-${pad2(g.gd)}`;
}

function getBuiltInHolidaysForYear(jy) {
  if (jy === 1405) {
    return OFFICIAL_HOLIDAYS_1405.map(([jDate, title]) => ({
      work_date: jalaliKeyToIso(jDate),
      jalali_date: jDate,
      title,
      source: 'official-1405',
    }));
  }
  return FIXED_SOLAR_HOLIDAYS.map(([mmdd, title]) => {
    const jDate = `${jy}-${mmdd}`;
    return {
      work_date: jalaliKeyToIso(jDate),
      jalali_date: jDate,
      title,
      source: 'fixed-solar',
    };
  });
}

function ensureHolidaysSeeded(db, jy = 1405) {
  const existingCount = db
    .prepare("SELECT COUNT(*) AS c FROM holidays WHERE jalali_date LIKE ? AND source <> 'custom'")
    .get(`${jy}-%`).c;
  if (existingCount > 0) return;

  const list = getBuiltInHolidaysForYear(jy);
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO holidays (work_date, jalali_date, title, source, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const nowIso = new Date().toISOString();
  for (const h of list) {
    stmt.run(h.work_date, h.jalali_date, h.title, h.source, nowIso);
  }
}

/**
 * Holiday map for a range: official holidays (shared) merged with the given
 * company's overrides. A company holiday overrides the official title for
 * that company; a company working-day override (is_holiday=0) removes the
 * official holiday for that company only.
 */
function getHolidayMapForRange(db, startDate, endDate, jy = null, companyId = null) {
  if (jy) {
    ensureHolidaysSeeded(db, jy);
  }
  const rows = db
    .prepare(
      "SELECT * FROM holidays WHERE work_date >= ? AND work_date <= ? AND source <> 'custom' ORDER BY work_date ASC"
    )
    .all(startDate, endDate);
  const map = new Map();
  for (const row of rows) {
    map.set(row.work_date, {
      work_date: row.work_date,
      jalali_date: row.jalali_date,
      title: row.title,
      source: row.source,
    });
  }
  if (companyId != null) {
    const overrides = db
      .prepare(
        'SELECT * FROM company_holidays WHERE company_id = ? AND work_date >= ? AND work_date <= ? ORDER BY work_date ASC'
      )
      .all(companyId, startDate, endDate);
    for (const row of overrides) {
      if (row.is_holiday) {
        map.set(row.work_date, {
          work_date: row.work_date,
          jalali_date: row.jalali_date,
          title: row.title,
          source: 'custom',
          company_id: row.company_id,
        });
      } else {
        map.delete(row.work_date);
      }
    }
  }
  return map;
}

/** Merged official + own-company holiday list for a Jalali year or date range. */
function listHolidays(db, { year = null, startDate = null, endDate = null, companyId = null } = {}) {
  let official;
  if (startDate && endDate) {
    official = db
      .prepare(
        "SELECT * FROM holidays WHERE work_date >= ? AND work_date <= ? AND source <> 'custom' ORDER BY work_date ASC"
      )
      .all(startDate, endDate);
  } else {
    official = db
      .prepare(
        "SELECT * FROM holidays WHERE jalali_date LIKE ? AND source <> 'custom' ORDER BY jalali_date ASC"
      )
      .all(`${year}-%`);
  }
  const byDate = new Map(official.map((r) => [r.work_date, { ...r }]));
  if (companyId != null) {
    let overrides;
    if (startDate && endDate) {
      overrides = db
        .prepare(
          'SELECT * FROM company_holidays WHERE company_id = ? AND work_date >= ? AND work_date <= ? ORDER BY work_date ASC'
        )
        .all(companyId, startDate, endDate);
    } else {
      overrides = db
        .prepare(
          'SELECT * FROM company_holidays WHERE company_id = ? AND jalali_date LIKE ? ORDER BY jalali_date ASC'
        )
        .all(companyId, `${year}-%`);
    }
    for (const row of overrides) {
      if (row.is_holiday) {
        byDate.set(row.work_date, {
          work_date: row.work_date,
          jalali_date: row.jalali_date,
          title: row.title,
          source: 'custom',
          company_id: row.company_id,
          created_at: row.created_at,
        });
      } else {
        byDate.delete(row.work_date);
      }
    }
  }
  return [...byDate.values()].sort((a, b) => a.work_date.localeCompare(b.work_date));
}

/**
 * Attempts to sync official Iranian holidays for a given Jalali month from holidayapi.ir
 * (time.ir-backed public JSON endpoint). Falls back gracefully to built-in official data
 * if offline or rate-limited.
 */
async function syncMonthHolidaysFromApi(db, monthKey) {
  const range = getJalaliMonthRange(monthKey);
  const { jy, jm, daysInMonth } = range;

  // Always ensure built-in seed exists first as reliable baseline
  ensureHolidaysSeeded(db, jy);

  const fetched = [];
  let apiSucceeded = 0;

  // Fetch days of the selected month in bounded parallel batches with short timeout
  const dayNumbers = Array.from({ length: daysInMonth }, (_, i) => i + 1);
  const batchSize = 6;
  for (let i = 0; i < dayNumbers.length; i += batchSize) {
    const batch = dayNumbers.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (jd) => {
        const url = `https://holidayapi.ir/jalali/${jy}/${pad2(jm)}/${pad2(jd)}`;
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3500);
          const res = await fetch(url, { signal: controller.signal });
          clearTimeout(timer);
          if (!res.ok) return null;
          const json = await res.json();
          if (!json || typeof json.is_holiday !== 'boolean') return null;
          apiSucceeded += 1;
          if (!json.is_holiday) return null;
          const events = Array.isArray(json.events) ? json.events : [];
          const holidayEvent =
            events.find((ev) => ev && ev.is_holiday && ev.description) ||
            events.find((ev) => ev && ev.description);
          const g = jalaliToGregorian(jy, jm, jd);
          const workDate = `${g.gy}-${pad2(g.gm)}-${pad2(g.gd)}`;
          const jDate = `${jy}-${pad2(jm)}-${pad2(jd)}`;
          return {
            work_date: workDate,
            jalali_date: jDate,
            title: holidayEvent ? String(holidayEvent.description).trim() : 'تعطیل رسمی',
          };
        } catch {
          return null;
        }
      })
    );
    for (const item of results) {
      if (item) fetched.push(item);
    }
  }

  if (apiSucceeded > 0) {
    const nowIso = new Date().toISOString();
    const upsert = db.prepare(`
      INSERT INTO holidays (work_date, jalali_date, title, source, created_at)
      VALUES (?, ?, ?, 'holidayapi.ir', ?)
      ON CONFLICT(work_date) DO UPDATE SET
        title = excluded.title,
        source = excluded.source
      WHERE holidays.source <> 'custom'
    `);
    for (const h of fetched) {
      // Skip plain Friday-only generic entries so UI labels real occasions accurately
      if (h.title === 'تعطیل رسمی' && h.source !== 'custom') {
        const existing = db.prepare('SELECT work_date FROM holidays WHERE work_date = ?').get(h.work_date);
        if (existing) continue;
      }
      upsert.run(h.work_date, h.jalali_date, h.title, nowIso);
    }
    return {
      source: 'holidayapi.ir',
      synced_days: apiSucceeded,
      holidays_found: fetched.length,
    };
  }

  return {
    source: 'builtin',
    synced_days: 0,
    holidays_found: db
      .prepare('SELECT COUNT(*) AS c FROM holidays WHERE jalali_date LIKE ?')
      .get(`${jy}-${pad2(jm)}-%`).c,
  };
}

module.exports = {
  OFFICIAL_HOLIDAYS_1405,
  FIXED_SOLAR_HOLIDAYS,
  getBuiltInHolidaysForYear,
  ensureHolidaysSeeded,
  getHolidayMapForRange,
  listHolidays,
  syncMonthHolidaysFromApi,
};

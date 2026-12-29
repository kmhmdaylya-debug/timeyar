'use strict';

const {
  addDaysIso,
  formatJalaliFromIso,
  getJalaliMonthRange,
  getTehranNowParts,
  isWeekendIso,
} = require('./jalali');

function parseHHMM(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function formatMinutesHHMM(minutes) {
  const safe = Math.max(0, Math.round(Number(minutes) || 0));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function computeEntryDuration(entry, nowParts = null) {
  const startMin = parseHHMM(entry.check_in);
  if (startMin === null) return 0;

  if (entry.check_out) {
    const endMin = parseHHMM(entry.check_out);
    if (endMin === null) return 0;
    let diff = endMin - startMin;
    if (entry.check_out_next_day) {
      diff += 1440;
    } else if (diff < 0) {
      diff += 1440;
    }
    return Math.max(0, diff);
  }

  // Open (active) shift: calculate elapsed minutes up to Tehran "now"
  if (!nowParts) nowParts = getTehranNowParts();
  const nowMin = nowParts.hour * 60 + nowParts.minute;
  if (entry.work_date === nowParts.workDate) {
    return Math.max(0, nowMin - startMin);
  }
  // If started on a previous day (overnight shift), compute day gap
  const startDayMs = Date.parse(`${entry.work_date}T00:00:00Z`);
  const nowDayMs = Date.parse(`${nowParts.workDate}T00:00:00Z`);
  const dayGap = Math.round((nowDayMs - startDayMs) / 86400000);
  if (dayGap > 0 && dayGap <= 2) {
    return Math.max(0, dayGap * 1440 + nowMin - startMin);
  }
  return 0;
}

/**
 * Computes full monthly attendance & overtime summary for one user.
 * Supports both requested modes:
 * - 'daily': Each day compares worked minutes against `daily_target_minutes`.
 *            Anything above becomes daily overtime; monthly totals sum each day.
 * - 'monthly': All worked minutes in the Jalali month accumulate toward
 *              `monthly_target_minutes`. Once the cumulative total passes the
 *              monthly target, every additional minute becomes overtime.
 */
function buildMonthSummary(user, logs, monthKey, nowParts = getTehranNowParts(), holidayMap = new Map()) {
  const range = getJalaliMonthRange(monthKey);
  const mode = user.overtime_mode === 'monthly' ? 'monthly' : 'daily';
  const dailyTargetMinutes = Math.max(15, Number(user.daily_target_minutes) || 240);
  const monthlyTargetMinutes = Math.max(60, Number(user.monthly_target_minutes) || 5280);
  const hourlyRate = Math.max(0, Number(user.hourly_rate) || 0);
  const overtimeMultiplier = Math.max(1, Number(user.overtime_multiplier) || 1.4);

  const logsByDate = new Map();
  let activeLog = null;

  for (const raw of logs) {
    const durationMinutes = computeEntryDuration(raw, nowParts);
    const enriched = {
      id: raw.id,
      user_id: raw.user_id,
      work_date: raw.work_date,
      jalali: formatJalaliFromIso(raw.work_date),
      check_in: raw.check_in,
      check_out: raw.check_out,
      check_out_next_day: Boolean(raw.check_out_next_day),
      duration_minutes: durationMinutes,
      is_active: !raw.check_out,
      note: raw.note || '',
      manager_note: raw.manager_note || '',
      approved: Boolean(raw.approved),
      source: raw.source || 'clock',
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    };

    if (enriched.is_active) {
      activeLog = enriched;
    }

    if (!logsByDate.has(raw.work_date)) {
      logsByDate.set(raw.work_date, []);
    }
    logsByDate.get(raw.work_date).push(enriched);
  }

  // Sort entries within each day chronologically by check_in
  for (const dayEntries of logsByDate.values()) {
    dayEntries.sort((a, b) => a.check_in.localeCompare(b.check_in) || a.id - b.id);
  }

  const days = [];
  let totalMinutes = 0;
  let totalRegularMinutes = 0;
  let totalOvertimeMinutes = 0;
  let totalHolidayOvertimeMinutes = 0;
  let totalDeficitMinutes = 0;
  let attendedDays = 0;
  let attendedWorkingDays = 0;
  let cumulativeRegularEligibleMinutes = 0;
  let cumulativeMinutes = 0;
  let overtimeStartDate = null;
  let approvedEntriesCount = 0;
  let totalEntriesCount = 0;
  let holidaysCount = 0;

  for (let i = 0; i < range.daysInMonth; i += 1) {
    const isoDate = addDaysIso(range.startDate, i);
    const jalali = formatJalaliFromIso(isoDate);
    const entries = logsByDate.get(isoDate) || [];
    const dayWorked = entries.reduce((sum, e) => sum + e.duration_minutes, 0);
    const hasActive = entries.some((e) => e.is_active);
    const allApproved = entries.length > 0 && entries.every((e) => e.approved);
    const someApproved = entries.some((e) => e.approved);
    const isToday = isoDate === nowParts.workDate;
    const isFuture = isoDate > nowParts.workDate;
    const weekend = isWeekendIso(isoDate);
    const officialHoliday = holidayMap.get(isoDate) || null;
    const isOfficialHoliday = Boolean(officialHoliday);
    const isHoliday = weekend || isOfficialHoliday;
    if (isHoliday) holidaysCount += 1;

    totalEntriesCount += entries.length;
    approvedEntriesCount += entries.filter((e) => e.approved).length;

    let dayRegular = 0;
    let dayOvertime = 0;
    let dayHolidayOvertime = 0;
    let dayDeficit = 0;
    let startsMonthlyOvertime = false;

    const prevCumulativeEligible = cumulativeRegularEligibleMinutes;
    cumulativeMinutes += dayWorked;
    totalMinutes += dayWorked;

    if (entries.length > 0) {
      attendedDays += 1;
      if (!isHoliday) attendedWorkingDays += 1;
    }

    // Fridays & official Iranian public holidays are NEVER normal working days:
    // 100% of hours worked on them count directly as overtime, with 0 deficit!
    if (isHoliday) {
      dayRegular = 0;
      dayOvertime = dayWorked;
      dayHolidayOvertime = dayWorked;
      dayDeficit = 0;
      totalHolidayOvertimeMinutes += dayWorked;
      totalOvertimeMinutes += dayWorked;
    } else if (mode === 'daily') {
      if (entries.length > 0) {
        dayRegular = Math.min(dayWorked, dailyTargetMinutes);
        dayOvertime = Math.max(0, dayWorked - dailyTargetMinutes);
        if (!hasActive && !isFuture) {
          dayDeficit = Math.max(0, dailyTargetMinutes - dayWorked);
        }
        totalRegularMinutes += dayRegular;
        totalOvertimeMinutes += dayOvertime;
        totalDeficitMinutes += dayDeficit;
      }
    } else {
      // Monthly mode: ONLY normal (non-holiday) working days accumulate toward monthly_target_minutes
      cumulativeRegularEligibleMinutes += dayWorked;
      if (prevCumulativeEligible >= monthlyTargetMinutes) {
        dayRegular = 0;
        dayOvertime = dayWorked;
      } else if (cumulativeRegularEligibleMinutes > monthlyTargetMinutes) {
        dayRegular = monthlyTargetMinutes - prevCumulativeEligible;
        dayOvertime = cumulativeRegularEligibleMinutes - monthlyTargetMinutes;
        startsMonthlyOvertime = true;
        if (!overtimeStartDate) overtimeStartDate = isoDate;
      } else {
        dayRegular = dayWorked;
        dayOvertime = 0;
      }
      totalRegularMinutes += dayRegular;
      totalOvertimeMinutes += dayOvertime;
    }

    days.push({
      work_date: isoDate,
      jalali_date: jalali.jalaliDate,
      jalali_label: jalali.jalaliLabel,
      short_label: jalali.shortLabel,
      day_number: jalali.jd,
      weekday_fa: jalali.weekdayFa,
      is_weekend: weekend,
      is_official_holiday: isOfficialHoliday,
      holiday_title: officialHoliday ? officialHoliday.title : null,
      holiday_source: officialHoliday ? officialHoliday.source : null,
      is_holiday: isHoliday,
      is_today: isToday,
      is_future: isFuture,
      has_active: hasActive,
      entries,
      total_minutes: dayWorked,
      regular_minutes: dayRegular,
      overtime_minutes: dayOvertime,
      holiday_overtime_minutes: dayHolidayOvertime,
      deficit_minutes: dayDeficit,
      cumulative_minutes: cumulativeMinutes,
      cumulative_regular_eligible_minutes: cumulativeRegularEligibleMinutes,
      starts_monthly_overtime: startsMonthlyOvertime,
      approval_state:
        entries.length === 0 ? 'empty' : allApproved ? 'approved' : someApproved ? 'partial' : 'pending',
    });
  }

  let monthlyRemainingMinutes = 0;
  let targetReferenceMinutes = 0;

  if (mode === 'monthly') {
    monthlyRemainingMinutes = Math.max(0, monthlyTargetMinutes - cumulativeRegularEligibleMinutes);
    totalDeficitMinutes = monthlyRemainingMinutes;
    targetReferenceMinutes = monthlyTargetMinutes;
  } else {
    targetReferenceMinutes = attendedWorkingDays * dailyTargetMinutes;
    monthlyRemainingMinutes = totalDeficitMinutes;
  }

  const todayEntry = days.find((d) => d.work_date === nowParts.workDate) || null;
  const regularPay = hourlyRate > 0 ? Math.round((totalRegularMinutes / 60) * hourlyRate) : 0;
  const overtimePay =
    hourlyRate > 0 ? Math.round((totalOvertimeMinutes / 60) * hourlyRate * overtimeMultiplier) : 0;

  return {
    month: range,
    policy: {
      overtime_mode: mode,
      daily_target_minutes: dailyTargetMinutes,
      monthly_target_minutes: monthlyTargetMinutes,
      hourly_rate: hourlyRate,
      overtime_multiplier: overtimeMultiplier,
    },
    totals: {
      total_minutes: totalMinutes,
      regular_minutes: totalRegularMinutes,
      overtime_minutes: totalOvertimeMinutes,
      holiday_overtime_minutes: totalHolidayOvertimeMinutes,
      deficit_minutes: totalDeficitMinutes,
      remaining_minutes: monthlyRemainingMinutes,
      target_reference_minutes: targetReferenceMinutes,
      attended_days: attendedDays,
      attended_working_days: attendedWorkingDays,
      holidays_count: holidaysCount,
      progress_percent:
        targetReferenceMinutes > 0
          ? Math.min(100, Math.round((totalRegularMinutes / targetReferenceMinutes) * 100))
          : totalRegularMinutes > 0
            ? 100
            : 0,
      overtime_start_date: overtimeStartDate,
      regular_pay: regularPay,
      overtime_pay: overtimePay,
      total_pay: regularPay + overtimePay,
      entries_count: totalEntriesCount,
      approved_entries_count: approvedEntriesCount,
    },
    today: todayEntry
      ? {
          work_date: todayEntry.work_date,
          total_minutes: todayEntry.total_minutes,
          regular_minutes: todayEntry.regular_minutes,
          overtime_minutes: todayEntry.overtime_minutes,
          is_holiday: todayEntry.is_holiday,
          holiday_title: todayEntry.holiday_title,
          has_active: todayEntry.has_active,
          entries_count: todayEntry.entries.length,
        }
      : null,
    active_log: activeLog,
    days,
  };
}

module.exports = {
  parseHHMM,
  formatMinutesHHMM,
  computeEntryDuration,
  buildMonthSummary,
};

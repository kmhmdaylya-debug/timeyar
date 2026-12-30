import {
  escapeHtml,
  formatCurrency,
  formatElapsedSeconds,
  formatHHMM,
  formatHoursText,
  formatJalaliDateDisplay,
  formatLiveClockTehran,
  parseHHMM,
  parseQuickEntryText,
  toFa,
} from './jalali-client.js?v=2';

// ================== State ==================
const state = {
  user: null,
  serverNow: null,
  currentMonthKey: null,
  selectedMonthKey: null,
  activeNavTab: 'dashboard',
  logFilter: 'recorded',
  dashboardData: null,
  managerOverview: null,
  selectedEmployeeId: null,
  selectedEmployeeData: null,
  managerSearch: '',
  editingLog: null, // { id, userId, isManagerMode }
  editingEmployee: null, // user object or null
  timerInterval: null,
  clockInterval: null,
  serverOffsetMs: 0,
};

// ================== DOM Helpers ==================
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function showToast(message, type = 'default') {
  const region = $('#toast-region');
  const el = document.createElement('div');
  el.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, 3200);
}

async function api(url, options = {}) {
  const init = {
    method: options.method || 'GET',
    headers: { ...(options.headers || {}) },
    credentials: 'same-origin',
  };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(url, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: 'پاسخ نامعتبر از سرور دریافت شد.' };
  }
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.error || 'خطا در ارتباط با سرور');
    err.status = res.status;
    throw err;
  }
  return data;
}

function showInlineError(el, message) {
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = message;
  el.hidden = false;
}

// ================== Theme ==================
function initTheme() {
  const saved = localStorage.getItem('timeyar_theme');
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  applyTheme(theme);

  $('#theme-toggle').addEventListener('click', () => {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    localStorage.setItem('timeyar_theme', next);
    applyTheme(next);
  });
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const isDark = theme === 'dark';
  $('#theme-icon-moon').hidden = isDark;
  $('#theme-icon-sun').hidden = !isDark;
}

// ================== Dialog Light-Dismiss Fallback ==================
function initDialogHelpers() {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of $$('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }

  for (const btn of $$('[data-close-dialog]')) {
    btn.addEventListener('click', () => {
      const dialog = document.getElementById(btn.dataset.closeDialog);
      if (dialog?.open) dialog.close();
    });
  }

  for (const dialog of $$('dialog')) {
    if (dialog.id === 'confirm-modal') continue;
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });
  }
}

function askConfirm(title, message) {
  const modal = $('#confirm-modal');
  $('#confirm-modal-title').textContent = title;
  $('#confirm-modal-message').textContent = message;
  return new Promise((resolve) => {
    const onClose = () => {
      const result = modal.returnValue === 'confirm';
      modal.returnValue = '';
      modal.removeEventListener('close', onClose);
      resolve(result);
    };
    modal.addEventListener('close', onClose);
    modal.showModal();
  });
}

// ================== Live Header Clock & Shift Timer ==================
function startClocks() {
  stopClocks();
  const updateClock = () => {
    const now = new Date(Date.now() + state.serverOffsetMs);
    $('#header-time').textContent = formatLiveClockTehran(now);
    const dateStr = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
      timeZone: 'Asia/Tehran',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(now);
    $('#header-date').textContent = dateStr;

    updateLiveShiftTimer(now);
  };
  updateClock();
  state.clockInterval = setInterval(updateClock, 1000);
}

function stopClocks() {
  if (state.clockInterval) {
    clearInterval(state.clockInterval);
    state.clockInterval = null;
  }
}

function getTehranSecondsSinceMidnight(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tehran',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return {
    workDate: `${map.year}-${map.month}-${map.day}`,
    seconds: Number(map.hour) * 3600 + Number(map.minute) * 60 + Number(map.second),
  };
}

function updateLiveShiftTimer(nowDate = new Date(Date.now() + state.serverOffsetMs)) {
  const summary = state.dashboardData?.summary;
  const active = summary?.active_log;
  const timerEl = $('#live-timer');
  if (!timerEl) return;

  if (!active) {
    const todayMins = summary?.today?.total_minutes || 0;
    timerEl.textContent = formatElapsedSeconds(todayMins * 60);
    return;
  }

  const startMin = parseHHMM(active.check_in);
  if (startMin === null) {
    timerEl.textContent = '۰۰:۰۰:۰۰';
    return;
  }
  const nowTeh = getTehranSecondsSinceMidnight(nowDate);
  const startDayMs = Date.parse(`${active.work_date}T00:00:00Z`);
  const nowDayMs = Date.parse(`${nowTeh.workDate}T00:00:00Z`);
  const dayGap = Math.round((nowDayMs - startDayMs) / 86400000);
  const elapsed = Math.max(0, dayGap * 86400 + nowTeh.seconds - startMin * 60);
  timerEl.textContent = formatElapsedSeconds(elapsed);
}

// ================== Tabs Helper (RTL aware) ==================
function setupTabGroup(tabButtons, onSelect) {
  tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => onSelect(btn));
    btn.addEventListener('keydown', (e) => {
      const visibleTabs = tabButtons.filter((b) => !b.hidden);
      const vIdx = visibleTabs.indexOf(btn);
      if (vIdx === -1) return;
      let targetIdx = null;
      // In RTL: ArrowLeft goes forward, ArrowRight goes backward
      if (e.key === 'ArrowLeft') targetIdx = (vIdx + 1) % visibleTabs.length;
      if (e.key === 'ArrowRight') targetIdx = (vIdx - 1 + visibleTabs.length) % visibleTabs.length;
      if (e.key === 'Home') targetIdx = 0;
      if (e.key === 'End') targetIdx = visibleTabs.length - 1;
      if (targetIdx !== null) {
        e.preventDefault();
        const target = visibleTabs[targetIdx];
        target.focus();
        onSelect(target);
      }
    });
  });
}

// ================== Auth Flow ==================
const SLUG_RE = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;
const LOCAL_RE = /^[a-z][a-z0-9_-]{1,29}$/;

function usernamePreviewText(localRaw, slugRaw) {
  const slug = String(slugRaw || '').trim().toLowerCase();
  let local = String(localRaw || '').trim().toLowerCase();
  if (slug && local.endsWith(`.${slug}`)) local = local.slice(0, -(slug.length + 1));
  if (!local && !slug) return 'نام کاربری نهایی: —';
  if (!LOCAL_RE.test(local)) return 'نام کاربری نهایی: بخش اول باید انگلیسی و بدون نقطه باشد (مثل ali)';
  if (!SLUG_RE.test(slug)) return 'نام کاربری نهایی: شناسهٔ شرکت معتبر نیست (مثل telegram)';
  return `نام کاربری نهایی: ${local}.${slug}`;
}

function setUsernamePreview(el, localRaw, slugRaw) {
  if (!el) return;
  const text = usernamePreviewText(localRaw, slugRaw);
  const match = text.match(/: ([a-z0-9_-]+\.[a-z0-9-]+)$/);
  el.innerHTML = match
    ? `نام کاربری نهایی: <bdi>${escapeHtml(match[1])}</bdi>`
    : escapeHtml(text);
}

function switchAuthTab(tabName) {
  for (const btn of $$('[data-auth-tab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.authTab === tabName));
  }
  $('#auth-panel-login').hidden = tabName !== 'login';
  $('#auth-panel-company').hidden = tabName !== 'company';
  $('#auth-login-title').textContent =
    tabName === 'company' ? 'ساخت پنل شرکت' : 'ورود به حساب';
  showInlineError($('#auth-error'), '');
}

function initAuthUI() {
  setupTabGroup($$('[data-auth-tab]'), (btn) => switchAuthTab(btn.dataset.authTab));

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await handleLogin($('#login-username').value.trim(), $('#login-password').value);
  });

  const updateRegPreview = () =>
    setUsernamePreview(
      $('#reg-username-preview'),
      $('#reg-manager-username').value,
      $('#reg-company-slug').value
    );
  $('#reg-manager-username').addEventListener('input', updateRegPreview);
  $('#reg-company-slug').addEventListener('input', updateRegPreview);

  $('#company-register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showInlineError($('#auth-error'), '');
    const password = $('#reg-password').value;
    if (password !== $('#reg-password-confirm').value) {
      showInlineError($('#auth-error'), 'رمز عبور و تکرار آن یکسان نیستند.');
      return;
    }
    try {
      const res = await api('/api/auth/register-company', {
        method: 'POST',
        body: {
          company_name: $('#reg-company-name').value.trim(),
          company_slug: $('#reg-company-slug').value.trim().toLowerCase(),
          full_name: $('#reg-manager-name').value.trim(),
          username: $('#reg-manager-username').value.trim().toLowerCase(),
          password,
          password_confirm: $('#reg-password-confirm').value,
        },
      });
      showToast(
        `پنل شرکت «${res.company.name}» ساخته شد؛ نام کاربری شما ${res.user.username} است.`,
        'success'
      );
      await bootstrapAuthenticated();
    } catch (err) {
      showInlineError($('#auth-error'), err.message);
    }
  });

  $('#change-password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showInlineError($('#change-password-error'), '');
    const newPassword = $('#change-new-password').value;
    if (newPassword !== $('#change-password-confirm').value) {
      showInlineError($('#change-password-error'), 'رمز عبور جدید و تکرار آن یکسان نیستند.');
      return;
    }
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: {
          current_password: $('#change-current-password').value,
          new_password: newPassword,
          password_confirm: $('#change-password-confirm').value,
        },
      });
      $('#change-password-modal').close();
      showToast('رمز عبور شما تغییر کرد.', 'success');
      await bootstrapAuthenticated();
    } catch (err) {
      showInlineError($('#change-password-error'), err.message);
    }
  });
  $('#change-password-logout-btn').addEventListener('click', async () => {
    $('#change-password-modal').close();
    await handleLogout();
  });
  // The forced-change dialog cannot be dismissed with Esc.
  $('#change-password-modal').addEventListener('cancel', (e) => e.preventDefault());
}

async function handleLogin(username, password) {
  showInlineError($('#auth-error'), '');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: { username, password },
    });
    showToast('با موفقیت وارد شدید.', 'success');
    await bootstrapAuthenticated();
  } catch (err) {
    showInlineError($('#auth-error'), err.message);
  }
}

async function handleLogout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  state.user = null;
  state.dashboardData = null;
  state.managerOverview = null;
  state.selectedEmployeeId = null;
  state.selectedEmployeeData = null;
  state.activeNavTab = 'dashboard';
  for (const btn of $$('[data-nav-tab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.navTab === 'dashboard'));
  }
  $('#panel-dashboard').hidden = false;
  $('#panel-policy').hidden = true;
  $('#panel-manager').hidden = true;
  stopClocks();
  $('#app-shell').hidden = true;
  $('#auth-screen').hidden = false;
  showToast('از حساب کاربری خارج شدید.');
}

// ================== Navigation & Month Switching ==================
function initAppShellUI() {
  const navTabs = $$('[data-nav-tab]');
  setupTabGroup(navTabs, (btn) => switchNavTab(btn.dataset.navTab));

  $('#logout-btn').addEventListener('click', handleLogout);

  $('#month-prev-btn').addEventListener('click', async () => {
    const prev = state.dashboardData?.prev_month || state.managerOverview?.prev_month;
    if (!prev) return;
    state.selectedMonthKey = prev;
    await refreshActiveView();
  });

  $('#month-next-btn').addEventListener('click', async () => {
    const next = state.dashboardData?.next_month || state.managerOverview?.next_month;
    if (!next) return;
    state.selectedMonthKey = next;
    await refreshActiveView();
  });

  $('#month-today-btn').addEventListener('click', async () => {
    state.selectedMonthKey = state.currentMonthKey;
    await refreshActiveView();
  });

  // Clock In / Out
  $('#clock-action-btn').addEventListener('click', handleClockAction);

  // Quick manual range entry ("از 8 تا 10")
  initQuickEntryBar({
    formId: 'quick-entry-form',
    inputId: 'quick-entry-input',
    dateId: 'quick-entry-date',
    previewId: 'quick-entry-preview',
    getTargetUserId: () => state.user?.id,
    onSaved: async () => {
      await loadDashboard();
    },
  });
  for (const chip of $$('[data-quick-sample]')) {
    chip.addEventListener('click', () => {
      const input = $('#quick-entry-input');
      input.value = chip.dataset.quickSample;
      input.dispatchEvent(new Event('input'));
      input.focus();
    });
  }

  // Quick Edit Policy (removed for employees/managers; managed per employee inside Manager Panel)
  const quickEditBtn = $('#quick-edit-policy-btn');
  if (quickEditBtn) {
    quickEditBtn.hidden = true;
  }

  // Filters
  for (const pill of $$('[data-log-filter]')) {
    pill.addEventListener('click', () => {
      state.logFilter = pill.dataset.logFilter;
      for (const p of $$('[data-log-filter]')) {
        p.setAttribute('aria-pressed', String(p === pill));
      }
      renderDashboardTable();
    });
  }

  // Self manual entry & exports
  $('#add-manual-entry-btn').addEventListener('click', () => {
    openEntryModal({
      userId: state.user.id,
      isManagerMode: state.user.role === 'manager',
      defaultDate: state.serverNow?.workDate,
    });
  });

  $('#open-backfill-btn').addEventListener('click', () => {
    openBackfillModal({
      userId: state.user.id,
      summary: state.dashboardData?.summary,
      isManagerMode: state.user.role === 'manager',
      onSaved: () => loadDashboard(),
    });
  });
  $('#dash-backfill-btn').addEventListener('click', () => {
    openBackfillModal({
      userId: state.user.id,
      summary: state.dashboardData?.summary,
      isManagerMode: state.user.role === 'manager',
      onSaved: () => loadDashboard(),
    });
  });

  $('#export-self-csv-btn').addEventListener('click', () => {
    const month = state.selectedMonthKey || state.currentMonthKey;
    window.location.href = `/api/export?month=${encodeURIComponent(month)}`;
  });

  $('#print-self-btn').addEventListener('click', () => window.print());

  // Policy Form
  initPolicyForm();

  // Manager Actions
  initManagerUI();

  // Modals
  initEntryModal();
  initBackfillModal();
  initHolidaysModal();
  initEmployeeModal();
}

async function switchNavTab(tabName) {
  const isManager = state.user?.role === 'manager';
  const target = isManager ? 'manager' : 'dashboard';
  state.activeNavTab = target;
  for (const btn of $$('[data-nav-tab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.navTab === target));
  }
  $('#panel-dashboard').hidden = target !== 'dashboard';
  const policyPanel = $('#panel-policy');
  if (policyPanel) policyPanel.hidden = true;
  $('#panel-manager').hidden = target !== 'manager';
  await refreshActiveView();
}

async function refreshActiveView() {
  if (state.user?.role === 'manager') {
    await loadManagerOverview();
    if (state.selectedEmployeeId) {
      await loadManagerEmployeeDetail(state.selectedEmployeeId);
    }
  } else {
    await loadDashboard();
  }
}

// ================== Bootstrapping ==================
async function bootstrapAuthenticated() {
  try {
    const me = await api('/api/auth/me');
    state.user = me.user;
    state.serverNow = me.now;
    state.currentMonthKey = me.current_month.monthKey;
    if (!state.selectedMonthKey) state.selectedMonthKey = me.current_month.monthKey;

    if (state.user.must_change_password) {
      $('#auth-screen').hidden = true;
      $('#app-shell').hidden = true;
      const modal = $('#change-password-modal');
      if (!modal.open) modal.showModal();
      return;
    }

    $('#auth-screen').hidden = true;
    $('#app-shell').hidden = false;

    updateHeaderUser();
    populateManagerProfile();
    startClocks();

    const isManager = state.user.role === 'manager';
    $('#nav-tab-dashboard').hidden = isManager;
    $('#nav-tab-manager').hidden = !isManager;
    const policyPanel = $('#panel-policy');
    if (policyPanel) policyPanel.hidden = true;

    await switchNavTab(isManager ? 'manager' : 'dashboard');
  } catch (err) {
    if (err.status === 401) {
      $('#app-shell').hidden = true;
      $('#auth-screen').hidden = false;
    } else {
      showToast(err.message, 'error');
    }
  }
}

function updateHeaderUser() {
  const u = state.user;
  if (!u) return;
  const avatar = $('#header-avatar');
  avatar.textContent = (u.full_name || u.username || '؟').trim().charAt(0);
  avatar.classList.toggle('avatar-manager', u.role === 'manager');
  $('#header-user-name').textContent = u.full_name;
  $('#header-user-role').textContent = u.role === 'manager' ? 'مدیر' : u.job_title || u.department || 'کارمند';
  $('#header-company-name').textContent = u.company?.name
    ? `${u.company.name} • ثبت تردد و اضافه‌کاری`
    : 'ثبت تردد و اضافه‌کاری';
}

// ================== Employee Dashboard ==================
async function loadDashboard() {
  const month = state.selectedMonthKey || state.currentMonthKey;
  const data = await api(`/api/dashboard?month=${encodeURIComponent(month)}`);
  state.dashboardData = data;
  state.user = data.user;
  state.serverNow = data.now;
  updateHeaderUser();
  renderDashboard();
}

function renderDashboard() {
  const data = state.dashboardData;
  if (!data) return;
  const { summary } = data;
  const { policy, totals, active_log: activeLog, today, month } = summary;

  $('#month-label').textContent = month.monthLabel;

  // Clock Card
  const clockCard = $('#clock-card');
  const statusBadge = $('#live-status-badge');
  const actionBtn = $('#clock-action-btn');
  const sinceEl = $('#live-since');

  if (activeLog) {
    clockCard.classList.add('is-clocked-in');
    statusBadge.className = 'badge badge-success';
    statusBadge.innerHTML = `<span class="badge-dot pulse-dot"></span>حاضر (در حال کار)`;
    const dayLabel = activeLog.jalali?.jalaliLabel || '';
    sinceEl.textContent = `شروع شیفت فعال: ${dayLabel} ساعت ${toFa(activeLog.check_in)}${activeLog.note ? ` — ${activeLog.note}` : ''}`;
    actionBtn.className = 'btn btn-danger btn-clock';
    actionBtn.innerHTML = `
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
        <rect x="6" y="6" width="12" height="12" rx="2"></rect>
      </svg>
      ثبت خروج
    `;
  } else {
    clockCard.classList.remove('is-clocked-in');
    statusBadge.className = 'badge badge-neutral';
    statusBadge.innerHTML = `<span class="badge-dot"></span>خارج از شیفت`;
    sinceEl.textContent =
      today && today.entries_count > 0
        ? `امروز ${toFa(today.entries_count)} شیفت ثبت شده است. برای شروع شیفت بعدی دکمه ثبت ورود را بزنید.`
        : today?.is_holiday
          ? `امروز ${today.holiday_title ? `تعطیل رسمی (${today.holiday_title})` : 'جمعه'} است — تمام ساعات امروز ۱۰۰٪ اضافه‌کاری محسوب می‌شود.`
          : 'امروز هنوز ورودی ثبت نشده است. با یک کلیک شروع کنید.';
    actionBtn.className = 'btn btn-success btn-clock';
    actionBtn.innerHTML = `
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
        <polygon points="5 3 19 12 5 21 5 3"></polygon>
      </svg>
      ثبت ورود
    `;
  }
  updateLiveShiftTimer();

  // Today Mini Stats
  $('#today-total').textContent = formatHHMM(today?.total_minutes || 0);
  if (policy.overtime_mode === 'daily') {
    $('#today-regular').textContent = formatHHMM(today?.regular_minutes || 0);
    $('#today-overtime').textContent = formatHHMM(today?.overtime_minutes || 0);
  } else {
    // In monthly mode show today's worked vs monthly remaining context
    $('#today-regular').textContent = formatHHMM(today?.regular_minutes || 0);
    $('#today-overtime').textContent = formatHHMM(today?.overtime_minutes || 0);
  }

  // Policy Card
  const isDaily = policy.overtime_mode === 'daily';
  $('#dash-policy-badge').textContent = isDaily ? 'حالت روزانه' : 'حالت ماهانه';
  $('#dash-policy-value').textContent = formatHHMM(
    isDaily ? policy.daily_target_minutes : policy.monthly_target_minutes
  );
  $('#dash-policy-desc').textContent = isDaily
    ? `هر روز ${formatHoursText(policy.daily_target_minutes)} عادی؛ مازاد روز به اضافه‌کاری می‌رود.`
    : `سقف موظفی کل ماه ${formatHoursText(policy.monthly_target_minutes)}؛ مازاد ماه اضافه‌کاری می‌شود.`;

  // Progress bar
  const totalRef = Math.max(1, totals.target_reference_minutes);
  const regPct = Math.min(100, Math.round((totals.regular_minutes / totalRef) * 100));
  const otBarPct =
    totals.total_minutes > 0
      ? Math.min(100 - regPct, Math.round((totals.overtime_minutes / totalRef) * 100))
      : 0;
  $('#dash-progress-label').textContent = isDaily ? 'نسبت کارکرد به موظفی روزهای حضور' : 'پیشرفت تکمیل موظفی ماهانه';
  $('#dash-progress-pct').textContent = `${toFa(totals.progress_percent)}٪`;
  $('#dash-progress-bar').setAttribute('aria-valuenow', String(totals.progress_percent));
  $('#dash-progress-regular').style.width = `${totals.overtime_minutes > 0 && totals.target_reference_minutes <= totals.total_minutes ? Math.round((totals.regular_minutes / totals.total_minutes) * 100) : regPct}%`;
  $('#dash-progress-overtime').style.width = `${totals.overtime_minutes > 0 && totals.target_reference_minutes <= totals.total_minutes ? Math.round((totals.overtime_minutes / totals.total_minutes) * 100) : otBarPct}%`;

  $('#dash-progress-detail').textContent = `${formatHHMM(totals.total_minutes)} از ${formatHHMM(totals.target_reference_minutes)}`;
  if (!isDaily && totals.overtime_start_date) {
    const otDay = summary.days.find((d) => d.work_date === totals.overtime_start_date);
    $('#dash-overtime-start').textContent = otDay ? `شروع اضافه‌کاری: ${otDay.short_label}` : '';
  } else if (!isDaily && totals.remaining_minutes > 0) {
    $('#dash-overtime-start').textContent = `باقی‌مانده: ${formatHHMM(totals.remaining_minutes)}`;
  } else if (isDaily && totals.deficit_minutes > 0) {
    $('#dash-overtime-start').textContent = `کسری روزهای قبل: ${formatHHMM(totals.deficit_minutes)}`;
  } else {
    $('#dash-overtime-start').textContent = 'بدون کسری';
  }

  // 4 KPI Cards
  $('#kpi-total').textContent = formatHHMM(totals.total_minutes);
  $('#kpi-total-foot').textContent = formatHoursText(totals.total_minutes);

  $('#kpi-regular').textContent = formatHHMM(totals.regular_minutes);
  $('#kpi-regular-foot').textContent = isDaily
    ? `بر مبنای ${formatHHMM(policy.daily_target_minutes)} در روز`
    : `سقف ماهانه: ${formatHHMM(policy.monthly_target_minutes)}`;

  $('#kpi-overtime').textContent = formatHHMM(totals.overtime_minutes);
  const holidayOtNote =
    totals.holiday_overtime_minutes > 0
      ? ` (شامل ${formatHHMM(totals.holiday_overtime_minutes)} تعطیل‌کاری)`
      : '';
  $('#kpi-overtime-foot').textContent =
    policy.hourly_rate > 0 && totals.overtime_pay > 0
      ? `برآورد: ${formatCurrency(totals.overtime_pay)}${holidayOtNote}`
      : totals.overtime_minutes > 0
        ? `${formatHoursText(totals.overtime_minutes)}${holidayOtNote}`
        : 'بدون اضافه‌کاری ثبت‌شده';

  $('#kpi-4-label').textContent = isDaily ? 'روزهای حضور' : 'باقی‌مانده تا سقف ماه';
  if (isDaily) {
    $('#kpi-days').textContent = `${toFa(totals.attended_days)} روز`;
    $('#kpi-days-foot').textContent =
      totals.deficit_minutes > 0
        ? `کسری روزها: ${formatHHMM(totals.deficit_minutes)}`
        : `${toFa(totals.entries_count)} نوبت ورود و خروج`;
  } else {
    $('#kpi-days').textContent = formatHHMM(totals.remaining_minutes);
    $('#kpi-days-foot').textContent = `${toFa(totals.attended_days)} روز حضور ثبت‌شده`;
  }

  // Chart
  $('#chart-target-legend').hidden = !isDaily;
  renderBarChart($('#dash-chart'), summary);

  populateJalaliDaySelect($('#quick-entry-date'), summary, data.now?.workDate);

  // Table
  renderDashboardTable();
}

function populateJalaliDaySelect(selectEl, summary, todayIso) {
  if (!selectEl || !summary?.days) return;
  const prevValue = selectEl.value;
  // Show past days up to today (newest first), or all days if viewing another month
  let days = [...summary.days].filter((d) => !d.is_future);
  if (days.length === 0) days = [...summary.days];
  days.reverse();

  selectEl.innerHTML = days
    .map((d) => {
      const tags = [];
      if (d.is_today) tags.push('امروز');
      if (d.is_official_holiday) tags.push('تعطیل رسمی');
      else if (d.is_weekend) tags.push('جمعه');
      const tagStr = tags.length > 0 ? ` (${tags.join('، ')})` : '';
      return `<option value="${d.work_date}">${escapeHtml(d.short_label)} — ${escapeHtml(d.weekday_fa)}${tagStr}</option>`;
    })
    .join('');

  if (prevValue && days.some((d) => d.work_date === prevValue)) {
    selectEl.value = prevValue;
  } else if (todayIso && days.some((d) => d.work_date === todayIso)) {
    selectEl.value = todayIso;
  } else if (days.length > 0) {
    selectEl.value = days[0].work_date;
  }
}

function initQuickEntryBar({ formId, inputId, dateId, previewId, getTargetUserId, getContextMonth, onSaved, isManager = false }) {
  const form = document.getElementById(formId);
  const input = document.getElementById(inputId);
  const dateEl = document.getElementById(dateId);
  const preview = document.getElementById(previewId);
  if (!form || !input || !dateEl || !preview) return;

  const updatePreview = () => {
    const raw = input.value.trim();
    if (!raw) {
      preview.hidden = true;
      preview.textContent = '';
      preview.className = 'quick-entry-preview';
      return null;
    }
    const baseDate = dateEl.value || state.serverNow?.workDate;
    const ctxMonth = getContextMonth ? getContextMonth() : state.dashboardData?.summary?.month;
    const parsed = parseQuickEntryText(raw, baseDate, ctxMonth);
    if (!parsed) {
      preview.hidden = false;
      preview.className = 'quick-entry-preview is-invalid';
      preview.textContent = 'فرمت قابل تشخیص نیست — مثلاً بنویسید: از 8 تا 10 یا 9:30 تا 14:15 دورکاری';
      return null;
    }
    const dateLabel = parsed.day_label || formatJalaliDateDisplay(parsed.work_date);
    const nextDayTxt = parsed.check_out_next_day ? ' (+۱ روز بعد)' : '';
    const noteTxt = parsed.note ? ` • یادداشت: ${parsed.note}` : '';
    preview.hidden = false;
    preview.className = 'quick-entry-preview is-valid';
    preview.textContent = `تشخیص: ${dateLabel} • از ${toFa(parsed.check_in)} تا ${toFa(parsed.check_out)}${nextDayTxt} (مدت: ${formatHHMM(parsed.duration_minutes)})${noteTxt}`;
    return parsed;
  };

  input.addEventListener('input', updatePreview);
  dateEl.addEventListener('change', updatePreview);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const parsed = updatePreview();
    if (!parsed) {
      if (!input.value.trim()) {
        showToast('ابتدا بازه زمانی را بنویسید، مثلاً: از 8 تا 10', 'error');
      }
      input.focus();
      return;
    }
    const userId = getTargetUserId();
    if (!userId) return;

    const btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      const payload = {
        user_id: userId,
        work_date: parsed.work_date,
        check_in: parsed.check_in,
        check_out: parsed.check_out,
        check_out_next_day: parsed.check_out_next_day,
        note: parsed.note || '',
      };
      if (isManager) {
        payload.approved = true;
      }
      await api('/api/attendance/logs', { method: 'POST', body: payload });
      input.value = '';
      preview.hidden = true;
      preview.textContent = '';
      showToast(
        `ثبت شد: ${toFa(parsed.check_in)} تا ${toFa(parsed.check_out)} (${formatHHMM(parsed.duration_minutes)})`,
        'success'
      );
      if (onSaved) await onSaved();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

async function handleClockAction() {
  const active = state.dashboardData?.summary?.active_log;
  const noteInput = $('#clock-note-input');
  const note = noteInput.value.trim();
  const btn = $('#clock-action-btn');
  btn.disabled = true;
  try {
    if (active) {
      await api('/api/attendance/check-out', { method: 'POST', body: { note } });
      showToast('خروج شما با موفقیت ثبت شد.', 'success');
    } else {
      await api('/api/attendance/check-in', { method: 'POST', body: { note } });
      showToast('ورود شما ثبت شد. روز کاری خوبی داشته باشید!', 'success');
    }
    noteInput.value = '';
    await loadDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

// ================== SVG Stacked Bar Chart ==================
function renderBarChart(container, summary) {
  const { days, policy } = summary;
  const isDaily = policy.overtime_mode === 'daily';
  const targetH = isDaily ? policy.daily_target_minutes / 60 : 0;

  const maxDayHours = Math.max(
    isDaily ? targetH * 1.25 : 4,
    ...days.map((d) => d.total_minutes / 60),
    2
  );
  const niceMax = Math.ceil(maxDayHours / 2) * 2;

  const W = 860;
  const H = 225;
  const padTop = 20;
  const padBottom = 34;
  const padLeft = 40;
  const padRight = 16;
  const plotW = W - padLeft - padRight;
  const plotH = H - padTop - padBottom;
  const n = days.length;
  const step = plotW / n;
  const barW = Math.max(8, Math.min(20, step * 0.62));

  const yFor = (hours) => padTop + plotH - (hours / niceMax) * plotH;

  let gridLines = '';
  const ticks = 4;
  for (let i = 0; i <= ticks; i += 1) {
    const val = (niceMax / ticks) * i;
    const y = yFor(val);
    gridLines += `
      <line x1="${padLeft}" y1="${y}" x2="${W - padRight}" y2="${y}" stroke="var(--border)" stroke-width="1" />
      <text x="${padLeft - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="var(--text-subtle)">${toFa(val)}</text>
    `;
  }

  let bars = '';
  for (let i = 0; i < n; i += 1) {
    const d = days[i];
    // Draw from left to right (day 1 -> end)
    const cx = padLeft + i * step + step / 2;
    const x = cx - barW / 2;
    const regH = d.regular_minutes / 60;
    const otH = d.overtime_minutes / 60;
    const regPx = (regH / niceMax) * plotH;
    const otPx = (otH / niceMax) * plotH;

    const holidayTag = d.is_official_holiday
      ? ` [تعطیل رسمی: ${d.holiday_title}]`
      : d.is_weekend
        ? ' [جمعه]'
        : '';
    const tip = `${d.jalali_label} (${d.weekday_fa})${holidayTag} — کل: ${formatHHMM(d.total_minutes)} | عادی: ${formatHHMM(d.regular_minutes)} | اضافه‌کاری: ${formatHHMM(d.overtime_minutes)}`;

    if (d.total_minutes > 0) {
      const regY = padTop + plotH - regPx;
      const otY = regY - otPx;
      bars += `<g>
        <title>${escapeHtml(tip)}</title>
        <rect x="${x}" y="${regY}" width="${barW}" height="${Math.max(0, regPx)}" rx="${otPx > 0 ? 0 : 4}" fill="var(--primary)" opacity="${d.has_active ? '0.78' : '1'}" />
        ${
          otPx > 0
            ? `<rect x="${x}" y="${otY}" width="${barW}" height="${Math.max(0, otPx)}" rx="4" fill="var(--overtime-solid)" />`
            : ''
        }
      </g>`;
    } else {
      bars += `<rect x="${x}" y="${padTop + plotH - 3}" width="${barW}" height="3" rx="1.5" fill="${d.is_holiday ? 'var(--danger)' : 'var(--border)'}" opacity="${d.is_holiday ? '0.42' : '0.6'}" />`;
    }

    const showLabel = n <= 31 && (i === 0 || i === n - 1 || (i + 1) % 2 === 1 || d.is_today || d.is_official_holiday);
    if (showLabel) {
      bars += `<text x="${cx}" y="${H - 12}" text-anchor="middle" font-size="10.5" font-weight="${d.is_today || d.is_official_holiday ? '700' : '400'}" fill="${d.is_today ? 'var(--primary)' : d.is_holiday ? 'var(--danger)' : 'var(--text-subtle)'}">${toFa(d.day_number)}</text>`;
    }
  }

  let targetLine = '';
  if (isDaily && targetH > 0 && targetH <= niceMax) {
    const ty = yFor(targetH);
    const labelText = `سقف روزانه: ${formatHHMM(policy.daily_target_minutes)}`;
    const badgeW = 128;
    const badgeX = padLeft + 8;
    const badgeY = Math.max(2, ty - 22);
    targetLine = `
      <line x1="${padLeft}" y1="${ty}" x2="${W - padRight}" y2="${ty}" stroke="var(--success-solid)" stroke-width="1.8" stroke-dasharray="6 5" />
      <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="18" rx="6" fill="var(--bg-elevated)" stroke="var(--success-border)" stroke-width="1" />
      <text x="${badgeX + badgeW / 2}" y="${badgeY + 13}" text-anchor="middle" direction="rtl" font-size="10.5" font-weight="700" fill="var(--success)">${labelText}</text>
    `;
  }

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" dir="ltr" role="img" aria-label="نمودار میله‌ای ساعات کار و اضافه‌کاری روزانه">
      ${gridLines}
      ${bars}
      ${targetLine}
    </svg>
  `;
}

// ================== Attendance Table Renderer ==================
function buildAttendanceTableHtml(summary, { filter = 'recorded', isManagerMode = false, targetUserId }) {
  let rows = [...summary.days].reverse();
  if (filter === 'recorded') {
    rows = rows.filter((d) => d.entries.length > 0 || d.is_today);
  } else if (filter === 'overtime') {
    rows = rows.filter((d) => d.overtime_minutes > 0);
  }

  if (rows.length === 0) {
    return `
      <div class="empty-state">
        <svg class="icon-lg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
          <rect x="3" y="4" width="18" height="18" rx="2"></rect>
          <line x1="16" y1="2" x2="16" y2="6"></line>
          <line x1="8" y1="2" x2="8" y2="6"></line>
          <line x1="3" y1="10" x2="21" y2="10"></line>
        </svg>
        <strong>رکوردی برای نمایش با این فیلتر وجود ندارد.</strong>
        <span>می‌توانید فیلتر را تغییر دهید یا یک تردد دستی ثبت کنید.</span>
      </div>
    `;
  }

  const captionId = isManagerMode ? 'mgr-detail-table-caption' : 'dash-table-caption';
  const isDaily = summary.policy.overtime_mode === 'daily';

  const bodyHtml = rows
    .map((day) => {
      const rowCls = [
        day.is_today ? 'row-today' : '',
        day.is_holiday ? 'row-holiday' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const sessionsHtml =
        day.entries.length === 0
          ? `<span class="session-meta">بدون ثبت ورود و خروج</span>`
          : day.entries
              .map((e) => {
                const statusTxt = e.is_active ? 'در حال انجام' : toFa(e.check_out) + (e.check_out_next_day ? ' (+۱)' : '');
                return `
                  <div class="session-chip ${e.is_active ? 'is-active' : ''}">
                    <div>
                      <div class="session-time">
                        <span dir="ltr" class="tabular-nums">${toFa(e.check_in)}</span>
                        <span class="session-sep" aria-hidden="true">تا</span>
                        <span ${e.is_active ? '' : 'dir="ltr"'} class="tabular-nums">${statusTxt}</span>
                      </div>
                      ${e.note ? `<div class="session-meta">${escapeHtml(e.note)}</div>` : ''}
                      ${e.manager_note ? `<div class="session-meta text-primary">مدیر: ${escapeHtml(e.manager_note)}</div>` : ''}
                    </div>
                    <div class="session-actions no-print">
                      <span class="badge ${e.approved ? 'badge-success' : 'badge-neutral'}" style="font-size:0.72rem; padding: 0.1rem 0.45rem">${e.approved ? 'تأیید' : 'در انتظار'}</span>
                      ${
                        isManagerMode
                          ? `<button type="button" class="btn btn-icon btn-ghost btn-sm" data-toggle-approve="${e.id}" data-approved="${e.approved ? '1' : '0'}" title="${e.approved ? 'لغو تأیید' : 'تأیید رکورد'}" aria-label="${e.approved ? 'لغو تأیید' : 'تأیید رکورد'}">
                              <svg class="icon icon-sm ${e.approved ? 'text-success' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"></polyline></svg>
                            </button>`
                          : ''
                      }
                      <button type="button" class="btn btn-icon btn-ghost btn-sm" data-edit-log="${e.id}" data-user-id="${targetUserId}" data-mgr="${isManagerMode ? '1' : '0'}" title="ویرایش" aria-label="ویرایش تردد">
                        <svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
                      </button>
                      <button type="button" class="btn btn-icon btn-ghost btn-sm" data-delete-log="${e.id}" title="حذف" aria-label="حذف تردد">
                        <svg class="icon icon-sm text-danger" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path></svg>
                      </button>
                    </div>
                  </div>
                `;
              })
              .join('');

      const otBadge =
        day.overtime_minutes > 0
          ? `<span class="badge badge-overtime tabular-nums" dir="ltr">+${formatHHMM(day.overtime_minutes)}</span>`
          : `<span class="session-meta">—</span>`;

      const statusCol = day.is_holiday
        ? day.total_minutes > 0
          ? `<span class="badge badge-overtime">${day.is_official_holiday ? 'تعطیل‌کاری رسمی' : 'جمعه‌کاری'}</span>`
          : `<span class="badge badge-danger">${day.is_official_holiday ? 'تعطیل رسمی' : 'تعطیل هفتگی'}</span>`
        : isDaily
          ? day.deficit_minutes > 0
            ? `<span class="badge badge-danger tabular-nums">کسری ${formatHHMM(day.deficit_minutes)}</span>`
            : day.entries.length > 0
              ? `<span class="badge badge-success">تکمیل</span>`
              : '—'
          : day.starts_monthly_overtime
            ? `<span class="badge badge-overtime">شروع اضافه‌کاری ماه</span>`
            : day.entries.length > 0
              ? `<span class="session-meta tabular-nums">جمع کل: ${formatHHMM(day.cumulative_minutes)}</span>`
              : '—';

      return `
        <tr class="${rowCls}">
          <th>
            <div class="date-cell-inner">
              <span>
                ${escapeHtml(day.short_label)}
                ${day.is_today ? '<span class="badge badge-primary" style="font-size:0.7rem;padding:0.08rem 0.4rem">امروز</span>' : ''}
                ${day.is_official_holiday ? '<span class="badge badge-danger" style="font-size:0.68rem;padding:0.06rem 0.38rem">تعطیل رسمی</span>' : day.is_weekend ? '<span class="badge badge-danger" style="font-size:0.68rem;padding:0.06rem 0.38rem">جمعه</span>' : ''}
              </span>
              <small>${escapeHtml(day.weekday_fa)}</small>
              ${day.is_official_holiday && day.holiday_title ? `<span class="holiday-title-hint">${escapeHtml(day.holiday_title)}</span>` : ''}
            </div>
          </th>
          <td data-label="ورود و خروج" class="sessions-td">
            <div class="sessions-cell">${sessionsHtml}</div>
          </td>
          <td data-label="جمع روز" class="tabular-nums"><strong>${formatHHMM(day.total_minutes, { showEmptyDash: true })}</strong></td>
          <td data-label="ساعت عادی" class="tabular-nums">${formatHHMM(day.regular_minutes, { showEmptyDash: true })}</td>
          <td data-label="اضافه‌کاری">${otBadge}</td>
          <td data-label="${isDaily ? 'وضعیت روز' : 'جمع تجمعی ماه'}">${statusCol}</td>
          <td data-label="افزودن" class="no-print">
            <button type="button" class="btn btn-sm btn-ghost" data-add-date="${day.work_date}" data-user-id="${targetUserId}" data-mgr="${isManagerMode ? '1' : '0'}" title="افزودن شیفت در این روز">+ شیفت</button>
          </td>
        </tr>
      `;
    })
    .join('');

  return `
    <div tabindex="0" role="region" aria-labelledby="${captionId}" class="table-wrapper">
      <table class="data-table">
        <thead>
          <tr>
            <th>تاریخ</th>
            <th>ورود و خروج</th>
            <th>جمع روز</th>
            <th>ساعت عادی</th>
            <th>اضافه‌کاری</th>
            <th>${isDaily ? 'وضعیت روز' : 'جمع تجمعی ماه'}</th>
            <th class="no-print">عملیات</th>
          </tr>
        </thead>
        <tbody>${bodyHtml}</tbody>
      </table>
    </div>
  `;
}

function renderDashboardTable() {
  const summary = state.dashboardData?.summary;
  if (!summary) return;
  const container = $('#dash-table-container');
  container.innerHTML = buildAttendanceTableHtml(summary, {
    filter: state.logFilter,
    isManagerMode: state.user?.role === 'manager',
    targetUserId: state.user.id,
  });
  bindLogTableEvents(container, summary, () => loadDashboard());
}

function bindLogTableEvents(container, summary, onChanged) {
  const allLogs = new Map();
  for (const d of summary.days) {
    for (const e of d.entries) allLogs.set(e.id, e);
  }

  for (const btn of container.querySelectorAll('[data-add-date]')) {
    btn.addEventListener('click', () => {
      openEntryModal({
        userId: Number(btn.dataset.userId),
        isManagerMode: btn.dataset.mgr === '1',
        defaultDate: btn.dataset.addDate,
        onSaved: onChanged,
      });
    });
  }

  for (const btn of container.querySelectorAll('[data-edit-log]')) {
    btn.addEventListener('click', () => {
      const log = allLogs.get(Number(btn.dataset.editLog));
      if (!log) return;
      openEntryModal({
        log,
        userId: Number(btn.dataset.userId),
        isManagerMode: btn.dataset.mgr === '1',
        onSaved: onChanged,
      });
    });
  }

  for (const btn of container.querySelectorAll('[data-delete-log]')) {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.deleteLog);
      const ok = await askConfirm('حذف رکورد تردد', 'آیا مطمئن هستید که می‌خواهید این ثبت ورود و خروج را حذف کنید؟');
      if (!ok) return;
      try {
        await api(`/api/attendance/logs/${id}`, { method: 'DELETE' });
        showToast('رکورد با موفقیت حذف شد.', 'success');
        await onChanged();
        if (state.activeNavTab === 'manager') await loadManagerOverview();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  for (const btn of container.querySelectorAll('[data-toggle-approve]')) {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.toggleApprove);
      const next = btn.dataset.approved !== '1';
      try {
        await api(`/api/attendance/logs/${id}`, { method: 'PATCH', body: { approved: next } });
        showToast(next ? 'رکورد تأیید شد.' : 'تأیید رکورد لغو شد.', 'success');
        await onChanged();
        if (state.activeNavTab === 'manager') await loadManagerOverview();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
}

// ================== Policy & Profile Settings ==================
function initPolicyForm() {
  const form = $('#policy-form');
  const updateSim = () => {
    const mode = form.querySelector('input[name="overtime_mode"]:checked')?.value || 'daily';
    const dMins = (Number($('#policy-daily-hours').value) || 0) * 60 + (Number($('#policy-daily-mins').value) || 0);
    const mMins = (Number($('#policy-monthly-hours').value) || 0) * 60 + (Number($('#policy-monthly-mins').value) || 0);
    const rate = Math.max(0, Number($('#policy-hourly-rate').value) || 0);
    const mult = Math.max(1, Number($('#policy-multiplier').value) || 1.4);

    $('#policy-daily-group').style.opacity = mode === 'daily' ? '1' : '0.6';
    $('#policy-monthly-group').style.opacity = mode === 'monthly' ? '1' : '0.6';

    const simInput = $('#sim-hours');
    if (mode === 'daily') {
      $('#sim-input-label').textContent = 'ساعت کار فرضی در یک روز:';
      if (Number(simInput.value) > 24) simInput.value = '6';
    } else {
      $('#sim-input-label').textContent = 'مجموع ساعت کار فرضی در یک ماه:';
      if (Number(simInput.value) < 20) simInput.value = String(Math.round(mMins / 60) + 12);
    }

    const workedMins = Math.max(0, Number(simInput.value) || 0) * 60;
    const target = mode === 'daily' ? Math.max(15, dMins) : Math.max(60, mMins);
    const reg = Math.min(workedMins, target);
    const ot = Math.max(0, workedMins - target);
    $('#sim-regular').textContent = formatHHMM(reg);
    $('#sim-overtime').textContent = formatHHMM(ot);
    $('#sim-pay').textContent = rate > 0 ? formatCurrency((ot / 60) * rate * mult) : 'نرخ وارد نشده';
  };

  form.addEventListener('input', updateSim);
  form.addEventListener('change', updateSim);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const mode = form.querySelector('input[name="overtime_mode"]:checked')?.value || 'daily';
    const dailyMinutes = (Number($('#policy-daily-hours').value) || 0) * 60 + (Number($('#policy-daily-mins').value) || 0);
    const monthlyMinutes = (Number($('#policy-monthly-hours').value) || 0) * 60 + (Number($('#policy-monthly-mins').value) || 0);
    const hourlyRate = Number($('#policy-hourly-rate').value) || 0;
    const mult = Number($('#policy-multiplier').value) || 1.4;

    try {
      const res = await api('/api/settings/policy', {
        method: 'PATCH',
        body: {
          overtime_mode: mode,
          daily_target_minutes: dailyMinutes,
          monthly_target_minutes: monthlyMinutes,
          hourly_rate: hourlyRate,
          overtime_multiplier: mult,
        },
      });
      state.user = res.user;
      await loadDashboard();
      showToast('تنظیمات ساعت کاری ذخیره و کل گزارش‌ها بازمحاسبه شد.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/settings/profile', {
        method: 'PATCH',
        body: {
          full_name: $('#profile-fullname').value.trim(),
          department: $('#profile-department').value.trim(),
          job_title: $('#profile-jobtitle').value.trim(),
        },
      });
      state.user = res.user;
      updateHeaderUser();
      showToast('مشخصات حساب کاربری به‌روزرسانی شد.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function populatePolicyForm() {
  const u = state.user;
  if (!u) return;
  const radio = $(`#policy-form input[name="overtime_mode"][value="${u.overtime_mode}"]`);
  if (radio) radio.checked = true;

  $('#policy-daily-hours').value = Math.floor(u.daily_target_minutes / 60);
  $('#policy-daily-mins').value = u.daily_target_minutes % 60;
  $('#policy-monthly-hours').value = Math.floor(u.monthly_target_minutes / 60);
  $('#policy-monthly-mins').value = u.monthly_target_minutes % 60;
  $('#policy-hourly-rate').value = u.hourly_rate || 0;
  $('#policy-multiplier').value = u.overtime_multiplier || 1.4;

  $('#profile-fullname').value = u.full_name || '';
  $('#profile-department').value = u.department || '';
  $('#profile-jobtitle').value = u.job_title || '';

  $('#policy-form').dispatchEvent(new Event('change'));
}

function populateManagerProfile() {
  const u = state.user;
  if (!u || u.role !== 'manager') return;
  $('#manager-company-name').value = u.company?.name || '';
  $('#manager-company-slug').value = u.company?.slug || '';
  $('#manager-name').value = u.full_name || '';
  $('#manager-username').value = u.username_local || u.username || '';
  setUsernamePreview($('#manager-username-preview'), $('#manager-username').value, u.company?.slug);
  $('#manager-department').value = u.department || '';
  $('#manager-jobtitle').value = u.job_title || '';
  $('#manager-current-password').value = '';
  $('#manager-new-password').value = '';
}

// ================== Manager Panel ==================
function initManagerUI() {
  $('#manager-profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/settings/manager-profile', { method: 'PATCH', body: {
        company_name: $('#manager-company-name').value.trim(),
        full_name: $('#manager-name').value.trim(), username: $('#manager-username').value.trim(),
        department: $('#manager-department').value.trim(), job_title: $('#manager-jobtitle').value.trim(),
        current_password: $('#manager-current-password').value, new_password: $('#manager-new-password').value,
      }});
      state.user = res.user;
      updateHeaderUser();
      populateManagerProfile();
      showToast('مشخصات مدیر ذخیره شد.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
  $('#manager-username').addEventListener('input', () =>
    setUsernamePreview(
      $('#manager-username-preview'),
      $('#manager-username').value,
      state.user?.company?.slug
    )
  );
  $('#mgr-search').addEventListener('input', (e) => {
    state.managerSearch = e.target.value.trim().toLowerCase();
    renderManagerTeamTable();
  });

  $('#mgr-add-user-btn').addEventListener('click', () => openEmployeeModal(null));
  $('#mgr-holidays-btn').addEventListener('click', () => openHolidaysModal());

  $('#mgr-export-all-btn').addEventListener('click', () => {
    const month = state.selectedMonthKey || state.currentMonthKey;
    window.location.href = `/api/manager/export?month=${encodeURIComponent(month)}`;
  });

  $('#mgr-detail-close').addEventListener('click', () => {
    state.selectedEmployeeId = null;
    state.selectedEmployeeData = null;
    $('#mgr-detail-card').hidden = true;
  });

  $('#mgr-detail-export').addEventListener('click', () => {
    if (!state.selectedEmployeeId) return;
    const month = state.selectedMonthKey || state.currentMonthKey;
    window.location.href = `/api/manager/export?month=${encodeURIComponent(month)}&userId=${state.selectedEmployeeId}`;
  });

  $('#mgr-detail-add-entry').addEventListener('click', () => {
    if (!state.selectedEmployeeId) return;
    openEntryModal({
      userId: state.selectedEmployeeId,
      isManagerMode: true,
      defaultDate: state.serverNow?.workDate,
      onSaved: async () => {
        await loadManagerOverview();
        await loadManagerEmployeeDetail(state.selectedEmployeeId);
      },
    });
  });

  $('#mgr-detail-edit-user').addEventListener('click', () => {
    if (!state.selectedEmployeeData) return;
    openEmployeeModal(state.selectedEmployeeData.user);
  });

  $('#mgr-detail-approve-all').addEventListener('click', async () => {
    if (!state.selectedEmployeeId) return;
    const month = state.selectedMonthKey || state.currentMonthKey;
    try {
      const res = await api(`/api/manager/users/${state.selectedEmployeeId}/approve-month`, {
        method: 'POST',
        body: { month, approved: true },
      });
      showToast(`${toFa(res.updated)} رکورد تردد تأیید شد.`, 'success');
      await loadManagerOverview();
      await loadManagerEmployeeDetail(state.selectedEmployeeId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Manager quick manual entry ("از 8 تا 10")
  initQuickEntryBar({
    formId: 'mgr-quick-entry-form',
    inputId: 'mgr-quick-entry-input',
    dateId: 'mgr-quick-entry-date',
    previewId: 'mgr-quick-entry-preview',
    getTargetUserId: () => state.selectedEmployeeId,
    getContextMonth: () => state.selectedEmployeeData?.summary?.month,
    isManager: true,
    onSaved: async () => {
      await loadManagerOverview();
      if (state.selectedEmployeeId) {
        await loadManagerEmployeeDetail(state.selectedEmployeeId);
      }
    },
  });

  $('#mgr-open-backfill-btn').addEventListener('click', () => {
    if (!state.selectedEmployeeData) return;
    openBackfillModal({
      userId: state.selectedEmployeeData.user.id,
      userName: state.selectedEmployeeData.user.full_name,
      summary: state.selectedEmployeeData.summary,
      isManagerMode: true,
      onSaved: async () => {
        await loadManagerOverview();
        await loadManagerEmployeeDetail(state.selectedEmployeeData.user.id);
      },
    });
  });
}

async function loadManagerOverview() {
  if (state.user?.role !== 'manager') return;
  const month = state.selectedMonthKey || state.currentMonthKey;
  const data = await api(`/api/manager/overview?month=${encodeURIComponent(month)}`);
  state.managerOverview = data;
  $('#month-label').textContent = data.month.monthLabel;

  $('#mgr-kpi-users').textContent = toFa(data.kpis.users_count);
  $('#mgr-kpi-present').textContent = toFa(data.kpis.present_now);
  $('#mgr-kpi-total').textContent = formatHHMM(data.kpis.team_total_minutes);
  $('#mgr-kpi-regular').textContent = `ساعت عادی: ${formatHHMM(data.kpis.team_regular_minutes)}`;
  $('#mgr-kpi-overtime').textContent = formatHHMM(data.kpis.team_overtime_minutes);
  $('#mgr-kpi-pending').textContent =
    data.kpis.pending_approvals > 0
      ? `${toFa(data.kpis.pending_approvals)} رکورد در انتظار تأیید`
      : 'همه رکوردها تأیید شده‌اند';

  renderManagerTeamTable();
}

function renderManagerTeamTable() {
  const data = state.managerOverview;
  if (!data) return;
  const q = state.managerSearch;
  const list = data.employees.filter((item) => {
    if (!q) return true;
    const hay = `${item.user.full_name} ${item.user.username} ${item.user.department} ${item.user.job_title}`.toLowerCase();
    return hay.includes(q);
  });

  if (list.length === 0) {
    $('#mgr-team-container').innerHTML = `<div class="empty-state"><strong>کارمندی با این مشخصات پیدا نشد.</strong></div>`;
    return;
  }

  const rowsHtml = list
    .map((item) => {
      const { user: u, is_present: present, active_log: active, totals, policy } = item;
      const modeLabel =
        policy.overtime_mode === 'daily'
          ? `روزانه (${formatHHMM(policy.daily_target_minutes)})`
          : `ماهانه (${formatHHMM(policy.monthly_target_minutes)})`;

      const statusBadge = !u.is_active
        ? `<span class="badge badge-danger">غیرفعال</span>`
        : present
        ? `<span class="badge badge-success"><span class="badge-dot pulse-dot"></span>حاضر از ${toFa(active?.check_in || '')}</span>`
        : item.today && item.today.entries_count > 0
          ? `<span class="badge badge-neutral">خارج شده (${formatHHMM(item.today.total_minutes)})</span>`
          : `<span class="badge badge-danger">ثبت نشده امروز</span>`;

      const pendingCount = totals.entries_count - totals.approved_entries_count;
      return `
        <tr class="${u.is_active ? '' : 'is-inactive-user'}">
          <th>
            <div style="display:flex;align-items:center;gap:0.65rem">
              <span class="avatar ${u.role === 'manager' ? 'avatar-manager' : ''}" style="inline-size:34px;block-size:34px;font-size:0.84rem">${escapeHtml((u.full_name || '؟').charAt(0))}</span>
              <div class="date-cell-inner">
                <span>${escapeHtml(u.full_name)} ${u.role === 'manager' ? '<span class="badge badge-primary" style="font-size:0.68rem;padding:0.06rem 0.4rem">مدیر</span>' : ''} ${u.is_active ? '' : '<span class="badge badge-danger" style="font-size:0.68rem;padding:0.06rem 0.4rem">غیرفعال</span>'}</span>
                <small><bdi dir="ltr">${escapeHtml(u.username)}</bdi>${u.department || u.job_title ? ` • ${escapeHtml(u.department || u.job_title)}` : ''}</small>
              </div>
            </div>
          </th>
          <td data-label="وضعیت امروز">${statusBadge}</td>
          <td data-label="قانون کاری"><span class="badge badge-neutral">${modeLabel}</span></td>
          <td data-label="جمع کل" class="tabular-nums"><strong>${formatHHMM(totals.total_minutes)}</strong></td>
          <td data-label="عادی" class="tabular-nums text-success">${formatHHMM(totals.regular_minutes)}</td>
          <td data-label="اضافه‌کاری">
            ${
              totals.overtime_minutes > 0
                ? `<span class="badge badge-overtime tabular-nums" dir="ltr">+${formatHHMM(totals.overtime_minutes)}</span>`
                : `<span class="session-meta">۰۰:۰۰</span>`
            }
          </td>
          <td data-label="وضعیت تأیید">
            ${
              pendingCount > 0
                ? `<span class="badge badge-primary">${toFa(pendingCount)} در انتظار</span>`
                : totals.entries_count > 0
                  ? `<span class="badge badge-success">تأیید شده</span>`
                  : `<span class="session-meta">—</span>`
            }
          </td>
          <td data-label="عملیات" class="no-print">
            <div class="row-actions">
              <button type="button" class="btn btn-sm btn-primary" data-view-emp="${u.id}">مشاهده گزارش</button>
              <button type="button" class="btn btn-sm btn-ghost" data-edit-emp="${u.id}" title="ویرایش سیاست کاری">ویرایش</button>
              ${u.id === state.user.id ? '' : `<button type="button" class="btn btn-sm btn-ghost" data-toggle-active="${u.id}" data-next-active="${u.is_active ? '0' : '1'}">${u.is_active ? 'غیرفعال‌کردن' : 'فعال‌کردن'}</button>`}
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  $('#mgr-team-container').innerHTML = `
    <div tabindex="0" role="region" aria-labelledby="mgr-team-caption" class="table-wrapper">
      <table class="data-table">
        <thead>
          <tr>
            <th>نام کارمند</th>
            <th>وضعیت امروز</th>
            <th>قانون کاری</th>
            <th>جمع کل ماه</th>
            <th>ساعت عادی</th>
            <th>اضافه‌کاری</th>
            <th>تأییدیه</th>
            <th class="no-print">عملیات</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;

  for (const btn of $$('#mgr-team-container [data-view-emp]')) {
    btn.addEventListener('click', () => loadManagerEmployeeDetail(Number(btn.dataset.viewEmp)));
  }
  for (const btn of $$('#mgr-team-container [data-edit-emp]')) {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.editEmp);
      const item = data.employees.find((e) => e.user.id === id);
      if (item) openEmployeeModal(item.user);
    });
  }
  for (const btn of $$('#mgr-team-container [data-toggle-active]')) {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.toggleActive);
      const nextActive = btn.dataset.nextActive === '1';
      const item = data.employees.find((e) => e.user.id === id);
      if (!nextActive) {
        const ok = await askConfirm(
          'غیرفعال‌کردن کارمند',
          `«${item?.user.full_name || ''}» دیگر نمی‌تواند وارد شود؛ سوابق ترددش حفظ می‌شود. ادامه می‌دهید؟`
        );
        if (!ok) return;
      }
      try {
        await api(`/api/manager/users/${id}/active`, {
          method: 'POST',
          body: { is_active: nextActive },
        });
        showToast(nextActive ? 'حساب کارمند فعال شد.' : 'حساب کارمند غیرفعال شد.', 'success');
        await loadManagerOverview();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
}

async function loadManagerEmployeeDetail(userId) {
  state.selectedEmployeeId = userId;
  const month = state.selectedMonthKey || state.currentMonthKey;
  const data = await api(`/api/manager/users/${userId}/summary?month=${encodeURIComponent(month)}`);
  state.selectedEmployeeData = data;

  const card = $('#mgr-detail-card');
  card.hidden = false;

  const u = data.user;
  const { summary } = data;
  $('#mgr-detail-avatar').textContent = (u.full_name || '؟').charAt(0);
  $('#mgr-detail-avatar').classList.toggle('avatar-manager', u.role === 'manager');
  $('#mgr-detail-name').textContent = `${u.full_name} — ${summary.month.monthLabel}`;
  const modeStr =
    summary.policy.overtime_mode === 'daily'
      ? `حالت روزانه: ${formatHHMM(summary.policy.daily_target_minutes)}`
      : `حالت ماهانه: ${formatHHMM(summary.policy.monthly_target_minutes)}`;
  $('#mgr-detail-meta').innerHTML = `${escapeHtml(u.department || 'بدون واحد')} • <span>${modeStr}</span> • <span class="tabular-nums">${toFa(summary.totals.attended_days)}</span> روز حضور`;

  $('#mgr-d-total').textContent = formatHHMM(summary.totals.total_minutes);
  $('#mgr-d-regular').textContent = formatHHMM(summary.totals.regular_minutes);
  $('#mgr-d-overtime').textContent = formatHHMM(summary.totals.overtime_minutes);
  $('#mgr-d-rem-label').textContent =
    summary.policy.overtime_mode === 'daily' ? 'کسری روزهای حضور' : 'باقی‌مانده تا سقف ماه';
  $('#mgr-d-rem').textContent = formatHHMM(summary.totals.deficit_minutes);

  $('#mgr-detail-chart').innerHTML = '';
  renderBarChart($('#mgr-detail-chart'), summary);
  populateJalaliDaySelect($('#mgr-quick-entry-date'), summary, data.now?.workDate);

  const tableEl = $('#mgr-detail-table');
  tableEl.innerHTML = buildAttendanceTableHtml(summary, {
    filter: 'recorded',
    isManagerMode: true,
    targetUserId: u.id,
  });
  bindLogTableEvents(tableEl, summary, async () => {
    await loadManagerOverview();
    await loadManagerEmployeeDetail(u.id);
  });

  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ================== Entry Modal ==================
function initEntryModal() {
  const dateInput = $('#entry-date');
  const jalaliHint = $('#entry-date-jalali');
  const quickText = $('#entry-quick-text');
  const quickStatus = $('#entry-quick-status');
  const updateHint = () => {
    jalaliHint.textContent = dateInput.value ? `معادل شمسی: ${formatJalaliDateDisplay(dateInput.value)}` : '—';
  };
  dateInput.addEventListener('input', updateHint);
  dateInput.addEventListener('change', updateHint);

  if (quickText) {
    quickText.addEventListener('input', () => {
      const raw = quickText.value.trim();
      if (!raw) {
        quickStatus.textContent = 'با تایپ بازه زمانی، فیلدهای تاریخ و ساعت پایین خودکار پر می‌شوند.';
        quickStatus.style.color = '';
        return;
      }
      const parsed = parseQuickEntryText(
        raw,
        dateInput.value || state.serverNow?.workDate,
        state.selectedEmployeeData?.summary?.month || state.dashboardData?.summary?.month
      );
      if (!parsed) {
        quickStatus.textContent = 'فرمت قابل تشخیص نیست — مثال: از 8 تا 10 یا 9:30 تا 14 دورکاری';
        quickStatus.style.color = 'var(--danger)';
        return;
      }
      dateInput.value = parsed.work_date;
      $('#entry-checkin').value = parsed.check_in;
      $('#entry-checkout').value = parsed.check_out;
      $('#entry-next-day').checked = parsed.check_out_next_day;
      if (parsed.note) $('#entry-note').value = parsed.note;
      updateHint();
      quickStatus.textContent = `پر شد: ${toFa(parsed.check_in)} تا ${toFa(parsed.check_out)} (مدت: ${formatHHMM(parsed.duration_minutes)})`;
      quickStatus.style.color = 'var(--success)';
    });
  }

  $('#entry-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#entry-modal-error');
    showInlineError(errEl, '');
    const ctx = state.editingLog;
    if (!ctx) return;

    const payload = {
      work_date: $('#entry-date').value,
      check_in: $('#entry-checkin').value,
      check_out: $('#entry-checkout').value || null,
      check_out_next_day: $('#entry-next-day').checked,
      note: $('#entry-note').value.trim(),
    };
    if (ctx.isManagerMode) {
      payload.manager_note = $('#entry-manager-note').value.trim();
      payload.approved = $('#entry-approved').checked;
    }

    try {
      if (ctx.log) {
        await api(`/api/attendance/logs/${ctx.log.id}`, { method: 'PATCH', body: payload });
        showToast('رکورد تردد ویرایش شد.', 'success');
      } else {
        payload.user_id = ctx.userId;
        await api('/api/attendance/logs', { method: 'POST', body: payload });
        showToast('تردد جدید ثبت شد.', 'success');
      }
      $('#entry-modal').close();
      if (ctx.onSaved) {
        await ctx.onSaved();
      } else {
        await loadDashboard();
      }
    } catch (err) {
      showInlineError(errEl, err.message);
    }
  });
}

function openEntryModal({ log = null, userId, isManagerMode = false, defaultDate = null, onSaved = null }) {
  state.editingLog = { log, userId, isManagerMode, onSaved };
  showInlineError($('#entry-modal-error'), '');
  $('#entry-modal-title').textContent = log ? 'ویرایش ورود و خروج' : 'ثبت دستی ورود و خروج';
  if ($('#entry-quick-text')) {
    $('#entry-quick-text').value = '';
    $('#entry-quick-status').textContent = 'با تایپ بازه زمانی، فیلدهای تاریخ و ساعت پایین خودکار پر می‌شوند.';
    $('#entry-quick-status').style.color = '';
  }

  $('#entry-date').value = log?.work_date || defaultDate || state.serverNow?.workDate || '';
  $('#entry-checkin').value = log?.check_in || '09:00';
  $('#entry-checkout').value = log?.check_out || '';
  $('#entry-next-day').checked = Boolean(log?.check_out_next_day);
  $('#entry-note').value = log?.note || '';

  $('#entry-manager-fields').hidden = !isManagerMode;
  $('#entry-manager-note').value = log?.manager_note || '';
  $('#entry-approved').checked = Boolean(log?.approved);

  $('#entry-date-jalali').textContent = $('#entry-date').value
    ? `معادل شمسی: ${formatJalaliDateDisplay($('#entry-date').value)}`
    : '—';

  $('#entry-modal').showModal();
}

// ================== Backfill Past Days Modal ==================
let backfillCtx = null;

function initBackfillModal() {
  const listEl = $('#backfill-list');
  const form = $('#backfill-form');

  const recomputeSummary = () => {
    const inputs = [...listEl.querySelectorAll('[data-backfill-date]')];
    let readyCount = 0;
    let invalidCount = 0;
    let totalMins = 0;
    const entries = [];

    for (const input of inputs) {
      const row = input.closest('.backfill-row');
      const durEl = row.querySelector('.backfill-dur');
      const raw = input.value.trim();
      row.classList.remove('is-valid', 'is-invalid');

      if (!raw) {
        const existingMins = Number(row.dataset.existingMinutes) || 0;
        durEl.textContent = existingMins > 0 ? `ثبت: ${formatHHMM(existingMins)}` : '—';
        durEl.style.color = existingMins > 0 ? 'var(--success)' : '';
        continue;
      }

      const parsed = parseQuickEntryText(raw, input.dataset.backfillDate, backfillCtx?.summary?.month);
      if (!parsed) {
        row.classList.add('is-invalid');
        durEl.textContent = 'نامعتبر';
        durEl.style.color = 'var(--danger)';
        invalidCount += 1;
        continue;
      }

      row.classList.add('is-valid');
      durEl.textContent = `+${formatHHMM(parsed.duration_minutes)}`;
      durEl.style.color = 'var(--primary)';
      readyCount += 1;
      totalMins += parsed.duration_minutes;
      entries.push({
        work_date: input.dataset.backfillDate,
        check_in: parsed.check_in,
        check_out: parsed.check_out,
        check_out_next_day: parsed.check_out_next_day,
        note: parsed.note || '',
      });
    }

    const summaryEl = $('#backfill-summary');
    if (invalidCount > 0) {
      summaryEl.textContent = `${toFa(invalidCount)} ردیف فرمت نامعتبر دارد`;
      summaryEl.style.color = 'var(--danger)';
    } else if (readyCount > 0) {
      summaryEl.textContent = `${toFa(readyCount)} روز آماده ثبت • جمع: ${formatHHMM(totalMins)}`;
      summaryEl.style.color = 'var(--primary)';
    } else {
      summaryEl.textContent = '۰ روز آماده ثبت';
      summaryEl.style.color = 'var(--text-muted)';
    }

    $('#backfill-submit-btn').disabled = readyCount === 0 || invalidCount > 0;
    return entries;
  };

  listEl.addEventListener('input', recomputeSummary);

  $('#backfill-fill-empty-btn').addEventListener('click', () => {
    const val = $('#backfill-fill-value').value.trim();
    if (!val) return;
    if (!parseQuickEntryText(val, state.serverNow?.workDate)) {
      showInlineError($('#backfill-modal-error'), 'الگوی پر کردن نامعتبر است — مثال: 8 تا 12');
      return;
    }
    showInlineError($('#backfill-modal-error'), '');
    let filled = 0;
    for (const input of listEl.querySelectorAll('[data-backfill-date]')) {
      const row = input.closest('.backfill-row');
      if (row.dataset.weekend === '1') continue;
      if (Number(row.dataset.existingMinutes) > 0) continue;
      if (input.value.trim()) continue;
      input.value = val;
      filled += 1;
    }
    recomputeSummary();
    showToast(
      filled > 0
        ? `${toFa(filled)} روز خالی با «${val}» پر شد. در صورت نیاز هر روز را اصلاح کنید.`
        : 'روز کاری خالی برای پر کردن وجود نداشت.',
      filled > 0 ? 'success' : 'default'
    );
  });

  $('#backfill-clear-btn').addEventListener('click', () => {
    for (const input of listEl.querySelectorAll('[data-backfill-date]')) {
      input.value = '';
    }
    showInlineError($('#backfill-modal-error'), '');
    recomputeSummary();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!backfillCtx) return;
    const entries = recomputeSummary();
    if (entries.length === 0) return;

    const btn = $('#backfill-submit-btn');
    btn.disabled = true;
    showInlineError($('#backfill-modal-error'), '');
    try {
      const res = await api('/api/attendance/logs/batch', {
        method: 'POST',
        body: {
          user_id: backfillCtx.userId,
          approved: Boolean(backfillCtx.isManagerMode),
          entries,
        },
      });
      $('#backfill-modal').close();
      showToast(`${toFa(res.count)} روز کاری با موفقیت ثبت شد!`, 'success');
      if (backfillCtx.onSaved) await backfillCtx.onSaved();
    } catch (err) {
      showInlineError($('#backfill-modal-error'), err.message);
      btn.disabled = false;
    }
  });
}

function openBackfillModal({ userId, userName = null, summary, isManagerMode = false, onSaved = null }) {
  if (!summary?.days) return;
  backfillCtx = { userId, summary, isManagerMode, onSaved };
  showInlineError($('#backfill-modal-error'), '');

  $('#backfill-modal-title').textContent = userName
    ? `ثبت گروهی روزهای قبل — ${userName} (${summary.month.monthLabel})`
    : `ثبت گروهی روزهای قبل — ${summary.month.monthLabel}`;

  const defaultDailyH = Math.round((summary.policy.daily_target_minutes / 60) * 10) / 10;
  const endHour = Math.min(23, Math.round(8 + defaultDailyH));
  $('#backfill-fill-value').value = `8 تا ${endHour}`;

  // Show all days up to today (or all days if viewing a past month)
  let days = summary.days.filter((d) => !d.is_future);
  if (days.length === 0) days = [...summary.days];

  const listEl = $('#backfill-list');
  listEl.innerHTML = days
    .map((d) => {
      const cls = [
        'backfill-row',
        d.is_holiday ? 'is-weekend' : '',
        d.total_minutes > 0 ? 'is-recorded' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const existingTxt = d.total_minutes > 0 ? `ثبت: ${formatHHMM(d.total_minutes)}` : '—';
      const holidayBadge = d.is_official_holiday
        ? '<span class="badge badge-danger" style="font-size:0.68rem;padding:0.05rem 0.35rem">تعطیل رسمی</span>'
        : d.is_weekend
          ? '<span class="badge badge-danger" style="font-size:0.68rem;padding:0.05rem 0.35rem">جمعه</span>'
          : '';
      return `
        <div class="${cls}" data-weekend="${d.is_holiday ? '1' : '0'}" data-existing-minutes="${d.total_minutes}">
          <div class="backfill-date">
            <strong>
              ${escapeHtml(d.short_label)}
              ${d.is_today ? '<span class="badge badge-primary" style="font-size:0.68rem;padding:0.05rem 0.35rem">امروز</span>' : ''}
              ${holidayBadge}
            </strong>
            <small>${escapeHtml(d.weekday_fa)}${d.is_official_holiday && d.holiday_title ? ` • ${escapeHtml(d.holiday_title)}` : ''}${d.total_minutes > 0 ? ` • ${d.entries.length} نوبت قبلی` : ''}</small>
          </div>
          <input
            type="text"
            class="input backfill-input"
            data-backfill-date="${d.work_date}"
            placeholder="${d.is_holiday ? 'تعطیل — کار در این روز اضافه‌کاری می‌شود' : d.total_minutes > 0 ? 'افزودن شیفت جدید، مثلاً: 17 تا 19' : 'مثلاً: 8 تا 12 یا 9:30 تا 14 دورکاری'}"
            autocomplete="off"
          />
          <div class="backfill-dur tabular-nums" dir="ltr" style="color:${d.total_minutes > 0 ? 'var(--success)' : ''}">${existingTxt}</div>
        </div>
      `;
    })
    .join('');

  $('#backfill-summary').textContent = '۰ روز آماده ثبت';
  $('#backfill-summary').style.color = 'var(--text-muted)';
  $('#backfill-submit-btn').disabled = true;
  $('#backfill-modal').showModal();
}

// ================== Holidays Calendar Modal (Manager) ==================
const calState = {
  monthKey: null,
  prevMonth: null,
  nextMonth: null,
  days: [],
  selectedDay: null,
  editIsHoliday: false,
};

function initHolidaysModal() {
  $('#cal-prev-btn').addEventListener('click', () => {
    if (calState.prevMonth) openHolidaysModal(calState.prevMonth);
  });
  $('#cal-next-btn').addEventListener('click', () => {
    if (calState.nextMonth) openHolidaysModal(calState.nextMonth);
  });

  $('#cal-mode-working').addEventListener('click', () => setCalEditorMode(false));
  $('#cal-mode-holiday').addEventListener('click', () => setCalEditorMode(true));

  $('#cal-day-editor').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!calState.selectedDay) return;
    showInlineError($('#holidays-modal-error'), '');
    const d = calState.selectedDay;
    const btn = $('#cal-save-day-btn');
    btn.disabled = true;
    try {
      if (calState.editIsHoliday) {
        const title = $('#cal-holiday-title').value.trim() || 'تعطیلی سازمانی';
        await api('/api/holidays', {
          method: 'POST',
          body: { work_date: d.work_date, title, is_holiday: true },
        });
        showToast(`${d.short_label} به‌عنوان تعطیل شرکت شما ثبت شد.`, 'success');
      } else if (d.holiday_source === 'custom') {
        await api(`/api/holidays/${d.work_date}`, { method: 'DELETE' });
        showToast(`تعطیلی سازمانی ${d.short_label} حذف شد.`, 'success');
      } else {
        // Official holiday -> working day for this company only.
        await api('/api/holidays', {
          method: 'POST',
          body: { work_date: d.work_date, is_holiday: false },
        });
        showToast(`${d.short_label} برای شرکت شما روز کاری تنظیم شد.`, 'success');
      }
      await openHolidaysModal(calState.monthKey, d.work_date);
      await loadManagerOverview();
      if (state.selectedEmployeeId) await loadManagerEmployeeDetail(state.selectedEmployeeId);
    } catch (err) {
      showInlineError($('#holidays-modal-error'), err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('#holidays-sync-btn').addEventListener('click', async () => {
    const btn = $('#holidays-sync-btn');
    btn.disabled = true;
    btn.textContent = 'در حال همگام‌سازی...';
    showInlineError($('#holidays-modal-error'), '');
    try {
      const month = calState.monthKey || state.selectedMonthKey || state.currentMonthKey;
      const res = await api('/api/holidays/sync', { method: 'POST', body: { month } });
      if (res.result.source === 'holidayapi.ir') {
        showToast('تعطیلات ماه از تقویم آنلاین به‌روزرسانی شد.', 'success');
      } else {
        showToast('اتصال به تقویم آنلاین برقرار نشد؛ تعطیلات رسمی داخلی فعال است.', 'default');
      }
      await openHolidaysModal(month, calState.selectedDay?.work_date || null);
      await loadManagerOverview();
      if (state.selectedEmployeeId) await loadManagerEmployeeDetail(state.selectedEmployeeId);
    } catch (err) {
      showInlineError($('#holidays-modal-error'), err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'به‌روزرسانی از تقویم آنلاین';
    }
  });
}

function setCalEditorMode(isHoliday) {
  calState.editIsHoliday = isHoliday;
  $('#cal-mode-working').setAttribute('aria-pressed', String(!isHoliday));
  $('#cal-mode-holiday').setAttribute('aria-pressed', String(isHoliday));
  $('#cal-title-wrap').hidden = !isHoliday;
  if (isHoliday) $('#cal-holiday-title').focus();
}

function selectCalendarDay(day) {
  calState.selectedDay = day;
  for (const btn of $$('#cal-grid .cal-day')) {
    btn.classList.toggle('is-selected', btn.dataset.calDate === day.work_date);
  }
  const editor = $('#cal-day-editor');
  editor.hidden = false;
  $('#cal-selected-label').textContent = `${day.weekday_fa} ${day.jalali_label}`;
  const hint = $('#cal-selected-hint');
  if (day.is_official_holiday) {
    hint.className = day.holiday_source === 'custom' ? 'badge badge-overtime' : 'badge badge-danger';
    hint.textContent = day.holiday_source === 'custom' ? 'تعطیل سازمانی' : 'تعطیل رسمی';
  } else if (day.is_weekend) {
    hint.className = 'badge badge-danger';
    hint.textContent = 'جمعه (تعطیل هفتگی)';
  } else {
    hint.className = 'badge badge-success';
    hint.textContent = 'روز کاری عادی';
  }

  $('#cal-holiday-title').value = day.holiday_title || '';
  setCalEditorMode(Boolean(day.is_official_holiday));
}

async function openHolidaysModal(targetMonthKey = null, keepSelectedDate = null) {
  showInlineError($('#holidays-modal-error'), '');
  const month = targetMonthKey || calState.monthKey || state.selectedMonthKey || state.currentMonthKey;
  calState.monthKey = month;
  const year = Number(String(month || '1405-10').split('-')[0]) || 1405;

  try {
    const [calRes, listRes] = await Promise.all([
      api(`/api/holidays/calendar?month=${encodeURIComponent(month)}`),
      api(`/api/holidays?year=${year}`),
    ]);
    calState.prevMonth = calRes.prev_month;
    calState.nextMonth = calRes.next_month;
    calState.days = calRes.days;
    $('#cal-month-label').textContent = calRes.month.monthLabel;
    $('#holidays-modal-title').textContent = `تقویم ماهانه و تنظیم روزها — ${calRes.month.monthLabel}`;

    renderCalendarGrid(calRes.days);
    renderHolidaysList(listRes.holidays);

    const pick =
      (keepSelectedDate && calRes.days.find((d) => d.work_date === keepSelectedDate)) ||
      calRes.days.find((d) => d.is_today) ||
      calRes.days[0];
    if (pick) selectCalendarDay(pick);
  } catch (err) {
    showInlineError($('#holidays-modal-error'), err.message);
  }

  const modal = $('#holidays-modal');
  if (!modal.open) modal.showModal();
}

function renderCalendarGrid(days) {
  const grid = $('#cal-grid');
  if (!days || days.length === 0) {
    grid.innerHTML = '';
    return;
  }

  const firstOffset = days[0].weekday_index || 0;
  let html = '';
  for (let i = 0; i < firstOffset; i += 1) {
    html += `<div class="cal-cell-empty" aria-hidden="true"></div>`;
  }

  html += days
    .map((d) => {
      const cls = [
        'cal-day',
        d.is_weekend ? 'is-friday' : '',
        d.is_official_holiday
          ? d.holiday_source === 'custom'
            ? 'is-custom-holiday'
            : 'is-holiday'
          : '',
        d.is_today ? 'is-today' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const tag = d.is_official_holiday
        ? d.holiday_title || 'تعطیل'
        : d.is_weekend
          ? 'جمعه'
          : d.is_today
            ? 'امروز'
            : '';
      return `
        <button type="button" class="${cls}" data-cal-date="${d.work_date}" title="${escapeHtml(d.jalali_label + (d.holiday_title ? ` — ${d.holiday_title}` : ''))}">
          <span class="cal-num tabular-nums">${toFa(d.day_number)}</span>
          ${tag ? `<span class="cal-tag">${escapeHtml(tag)}</span>` : ''}
        </button>
      `;
    })
    .join('');

  grid.innerHTML = html;

  for (const btn of grid.querySelectorAll('[data-cal-date]')) {
    btn.addEventListener('click', () => {
      const day = calState.days.find((d) => d.work_date === btn.dataset.calDate);
      if (day) selectCalendarDay(day);
    });
  }
}

function renderHolidaysList(holidays) {
  const listEl = $('#holidays-list');
  if (!holidays || holidays.length === 0) {
    listEl.innerHTML = `<div class="empty-state"><strong>تعطیلی ثبت نشده است.</strong></div>`;
    return;
  }

  listEl.innerHTML = holidays
    .map((h) => {
      const label = h.jalali?.jalaliLabel || h.jalali_date;
      const weekday = h.jalali?.weekdayFa || '';
      const srcLabel = h.source === 'custom' ? 'سازمانی' : h.source === 'holidayapi.ir' ? 'آنلاین' : 'رسمی';
      return `
        <div class="backfill-row" style="grid-template-columns: 150px minmax(0, 1fr) auto auto">
          <div class="backfill-date">
            <strong>${escapeHtml(label)}</strong>
            <small>${escapeHtml(weekday)}</small>
          </div>
          <div style="font-size: 0.88rem; font-weight: 500">${escapeHtml(h.title)}</div>
          <span class="badge ${h.source === 'custom' ? 'badge-overtime' : 'badge-danger'}">${srcLabel}</span>
          ${h.source === 'custom' ? `<button type="button" class="btn btn-icon btn-ghost btn-sm" data-del-holiday="${h.work_date}" aria-label="حذف تعطیلی سازمانی" title="حذف تعطیلی سازمانی">
            <svg class="icon icon-sm text-danger" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path></svg>
          </button>` : '<span></span>'}
        </div>
      `;
    })
    .join('');

  for (const btn of listEl.querySelectorAll('[data-del-holiday]')) {
    btn.addEventListener('click', async () => {
      const dateStr = btn.dataset.delHoliday;
      try {
        await api(`/api/holidays/${dateStr}`, { method: 'DELETE' });
        showToast('تعطیلی حذف شد.', 'success');
        await openHolidaysModal(calState.monthKey, dateStr);
        await loadManagerOverview();
        if (state.selectedEmployeeId) await loadManagerEmployeeDetail(state.selectedEmployeeId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
}

// ================== Employee Modal (Manager) ==================
function initEmployeeModal() {
  $('#emp-username').addEventListener('input', () =>
    setUsernamePreview(
      $('#emp-username-preview'),
      $('#emp-username').value,
      state.user?.company?.slug
    )
  );
  $('#emp-active-btn').addEventListener('click', async () => {
    const editing = state.editingEmployee;
    if (!editing) return;
    const nextActive = !editing.is_active;
    if (!nextActive) {
      const ok = await askConfirm(
        'غیرفعال‌کردن کارمند',
        `«${editing.full_name}» دیگر نمی‌تواند وارد شود؛ سوابق ترددش حفظ می‌شود. ادامه می‌دهید؟`
      );
      if (!ok) return;
    }
    try {
      await api(`/api/manager/users/${editing.id}/active`, {
        method: 'POST',
        body: { is_active: nextActive },
      });
      $('#employee-modal').close();
      showToast(nextActive ? 'حساب کارمند فعال شد.' : 'حساب کارمند غیرفعال شد.', 'success');
      await loadManagerOverview();
    } catch (err) {
      showInlineError($('#employee-modal-error'), err.message);
    }
  });
  $('#employee-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#employee-modal-error');
    showInlineError(errEl, '');
    const editing = state.editingEmployee;

    const payload = {
      full_name: $('#emp-fullname').value.trim(),
      username: $('#emp-username').value.trim(),
      role: $('#emp-role').value,
      department: $('#emp-dept').value.trim(),
      job_title: $('#emp-title').value.trim(),
      overtime_mode: $('#emp-mode').value,
      daily_target_minutes: Math.round((Number($('#emp-daily-hours').value) || 4) * 60),
      monthly_target_minutes: Math.round((Number($('#emp-monthly-hours').value) || 88) * 60),
      hourly_rate: Math.round(Number($('#emp-rate').value) || 0),
      overtime_multiplier: Number($('#emp-mult').value) || 1.4,
    };
    const pw = $('#emp-password').value;
    if (!editing || pw.length > 0) {
      payload.password = pw;
    }

    try {
      if (editing) {
        await api(`/api/manager/users/${editing.id}`, { method: 'PATCH', body: payload });
        showToast('اطلاعات و تنظیمات کارمند ذخیره شد.', 'success');
      } else {
        const res = await api('/api/manager/users', { method: 'POST', body: payload });
        showToast(
          `کارمند با نام کاربری ${res.user.username} اضافه شد؛ رمز موقت را به او بدهید تا در اولین ورود عوضش کند.`,
          'success'
        );
      }
      $('#employee-modal').close();
      await loadManagerOverview();
      if (editing && state.selectedEmployeeId === editing.id) {
        await loadManagerEmployeeDetail(editing.id);
      }
      if (editing && editing.id === state.user.id) {
        await loadDashboard();
      }
    } catch (err) {
      showInlineError(errEl, err.message);
    }
  });

  $('#emp-delete-btn').addEventListener('click', async () => {
    const editing = state.editingEmployee;
    if (!editing) return;
    const ok = await askConfirm(
      'حذف حساب کارمند',
      `آیا از حذف «${editing.full_name}» و تمام سوابق ورود و خروج او مطمئن هستید؟`
    );
    if (!ok) return;
    try {
      await api(`/api/manager/users/${editing.id}`, { method: 'DELETE' });
      $('#employee-modal').close();
      showToast('حساب کارمند حذف شد.', 'success');
      if (state.selectedEmployeeId === editing.id) {
        state.selectedEmployeeId = null;
        $('#mgr-detail-card').hidden = true;
      }
      await loadManagerOverview();
    } catch (err) {
      showInlineError($('#employee-modal-error'), err.message);
    }
  });
}

function openEmployeeModal(user = null) {
  state.editingEmployee = user;
  showInlineError($('#employee-modal-error'), '');
  $('#employee-modal-title').textContent = user ? `ویرایش: ${user.full_name}` : 'افزودن کارمند جدید';
  $('#emp-fullname').value = user?.full_name || '';
  $('#emp-username').value = user?.username_local || '';
  $('#emp-username').disabled = Boolean(user);
  setUsernamePreview(
    $('#emp-username-preview'),
    $('#emp-username').value,
    state.user?.company?.slug
  );
  $('#emp-password').value = '';
  $('#emp-password').required = !user;
  $('#emp-password-hint').textContent = user
    ? '(اختیاری — رمز موقت جدید؛ کارمند در ورود بعدی عوضش می‌کند)'
    : '(حداقل ۶ کاراکتر — کارمند در اولین ورود عوضش می‌کند)';
  $('#emp-role').value = user?.role || 'employee';
  $('#emp-dept').value = user?.department || '';
  $('#emp-title').value = user?.job_title || '';
  $('#emp-mode').value = user?.overtime_mode || 'daily';
  $('#emp-daily-hours').value = user ? Math.round((user.daily_target_minutes / 60) * 100) / 100 : 4;
  $('#emp-monthly-hours').value = user ? Math.round((user.monthly_target_minutes / 60) * 100) / 100 : 88;
  $('#emp-rate').value = user?.hourly_rate || 0;
  $('#emp-mult').value = user?.overtime_multiplier || 1.4;
  $('#emp-delete-btn').hidden = !user || user.id === state.user.id;
  const activeBtn = $('#emp-active-btn');
  activeBtn.hidden = !user || user.id === state.user.id;
  activeBtn.textContent = user?.is_active ? 'غیرفعال‌کردن کارمند' : 'فعال‌کردن کارمند';
  $('#employee-modal').showModal();
}

// ================== Init ==================
async function init() {
  initTheme();
  initDialogHelpers();
  initAuthUI();
  initAppShellUI();

  // Sync server offset
  try {
    const nowRes = await api('/api/now');
    state.serverOffsetMs = Date.parse(nowRes.iso) - Date.now();
    state.serverNow = nowRes.now;
    state.currentMonthKey = nowRes.month.monthKey;
  } catch {
    // ignore
  }

  await bootstrapAuthenticated();
}

init();

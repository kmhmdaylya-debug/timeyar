'use strict';

const $ = (id) => document.getElementById(id);
const faNum = (n) => Number(n || 0).toLocaleString('fa-IR');
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

let overview = null;
let detail = null;

function showAlert(message, type = 'error') {
  const box = $('creator-alert');
  box.textContent = message;
  box.className = `alert alert-${type}`;
  box.hidden = !message;
  if (message) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'خطایی رخ داد؛ دوباره تلاش کنید.');
  return data;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return d.toLocaleDateString('fa-IR', { year: 'numeric', month: 'long', day: 'numeric' });
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return d.toLocaleString('fa-IR', {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function activeBadge(isActive) {
  return isActive
    ? '<span class="badge badge-success">فعال</span>'
    : '<span class="badge badge-danger">غیرفعال</span>';
}

function showView(name) {
  $('auth-view').hidden = name !== 'auth';
  $('password-view').hidden = name !== 'password';
  $('overview-view').hidden = name !== 'overview';
  $('detail-view').hidden = name !== 'detail';
  $('creator-actions').hidden = name === 'auth';
}

async function init() {
  showAlert('');
  try {
    const status = await api('GET', '/api/creator/status');
    if (status.authenticated) {
      $('creator-name').textContent = status.creator.full_name;
      await loadOverview();
      return;
    }
    $('setup-box').hidden = !status.setup_required;
    $('login-box').hidden = status.setup_required;
    showView('auth');
  } catch (err) {
    showAlert(err.message);
    showView('auth');
    $('login-box').hidden = false;
  }
}

async function loadOverview() {
  overview = await api('GET', '/api/creator/overview');
  $('creator-name').textContent = overview.creator.full_name;
  renderKpis(overview.kpis);
  renderCompanies();
  showView('overview');
}

function renderKpis(k) {
  const cards = [
    ['کل شرکت‌ها', k.total_companies, `${faNum(k.active_companies)} فعال · ${faNum(k.companies_this_jalali_month)} شرکت در ماه جاری`],
    ['مدیران شرکت‌ها', k.total_managers, 'همهٔ شرکت‌ها'],
    ['کارمندان', k.total_employees, 'همهٔ شرکت‌ها'],
    ['حاضر الان', k.present_now, 'شیفت باز دارند'],
    ['ورودهای امروز', k.checkins_today, 'ثبت‌شده در امروز'],
    ['کل رکوردهای تردد', k.total_logs, 'از ابتدا تا امروز'],
    ['شرکت فعال', k.active_companies, `از ${faNum(k.total_companies)} شرکت`],
    ['ثبت‌نام ماه جاری', k.companies_this_jalali_month, 'شرکت تازه در این ماه شمسی'],
  ];
  $('kpi-grid').innerHTML = cards
    .map(([label, value, foot]) => `
      <article class="kpi-card">
        <div class="kpi-top"><span class="kpi-label">${esc(label)}</span></div>
        <div class="kpi-value">${faNum(value)}</div>
        <div class="kpi-foot">${esc(foot)}</div>
      </article>`)
    .join('');
}

function renderCompanies() {
  const q = $('company-search').value.trim().toLowerCase();
  const list = (overview?.companies || []).filter((c) => {
    if (!q) return true;
    const hay = [c.name, c.slug, ...c.managers.map((m) => `${m.full_name} ${m.username}`)]
      .join(' ').toLowerCase();
    return hay.includes(q);
  });
  $('companies-empty').hidden = list.length > 0;
  $('companies-table-wrap').hidden = list.length === 0;
  $('companies-body').innerHTML = list
    .map((c) => `
      <tr>
        <td>
          <button type="button" class="creator-company-link" data-company="${c.id}">${esc(c.name)}</button>
          <span class="creator-slug">${esc(c.slug)}</span>
          <span class="creator-slug">ثبت: ${fmtDate(c.created_at)}</span>
        </td>
        <td><div class="creator-managers">${
          c.managers.length
            ? c.managers.map((m) => `<span>${esc(m.full_name)} <span class="creator-slug">${esc(m.username)}</span>${m.is_active ? '' : ' (غیرفعال)'}</span>`).join('')
            : '—'
        }</div></td>
        <td>${faNum(c.employee_count)}</td>
        <td>${faNum(c.present_now)}</td>
        <td>${faNum(c.logs_count)}</td>
        <td>${faNum(c.custom_holidays_count)}</td>
        <td>${fmtDateTime(c.last_activity_at)}</td>
        <td>${activeBadge(c.is_active)}</td>
        <td><div class="creator-row-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-company="${c.id}">مشاهده</button>
          ${c.slug === 'timeyar'
            ? ''
            : `<button type="button" class="btn ${c.is_active ? 'btn-soft-danger' : 'btn-soft-success'} btn-sm" data-company-active="${c.id}" data-next="${c.is_active ? '0' : '1'}">${c.is_active ? 'غیرفعال‌کردن' : 'فعال‌کردن'}</button>`}
        </div></td>
      </tr>`)
    .join('');
}

async function openCompany(id) {
  detail = await api('GET', `/api/creator/companies/${id}`);
  renderDetail();
  showView('detail');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderDetail() {
  const c = detail.company;
  $('detail-title').textContent = c.name;
  $('detail-subtitle').textContent =
    `شناسه: ${c.slug} · ثبت‌نام: ${fmtDate(c.created_at)} · وضعیت: ${c.is_active ? 'فعال' : 'غیرفعال'} · ${faNum(detail.users.length)} زیرمجموعه`;
  const btn = $('btn-company-active');
  btn.hidden = c.slug === 'timeyar';
  btn.textContent = c.is_active ? 'غیرفعال‌کردن شرکت' : 'فعال‌کردن شرکت';
  btn.className = `btn btn-sm ${c.is_active ? 'btn-soft-danger' : 'btn-soft-success'}`;

  $('users-empty').hidden = detail.users.length > 0;
  $('users-table-wrap').hidden = detail.users.length === 0;
  $('users-body').innerHTML = detail.users
    .map((u) => `
      <tr>
        <td><strong>${esc(u.full_name)}</strong>${u.must_change_password ? ' <span class="badge badge-overtime">رمز موقت</span>' : ''}</td>
        <td><span class="creator-slug">${esc(u.username)}</span></td>
        <td>${u.role === 'manager' ? 'مدیر' : 'کارمند'}</td>
        <td>${esc([u.department, u.job_title].filter(Boolean).join(' / ') || '—')}</td>
        <td>${activeBadge(u.is_active)}</td>
        <td>${u.present_now ? `<span class="badge badge-success">حاضر از ${esc(u.open_shift.check_in)}</span>` : '—'}</td>
        <td>${faNum(u.logs_count)}</td>
        <td>${esc(u.last_work_date_jalali || '—')}</td>
        <td><div class="creator-row-actions">
          <button type="button" class="btn ${u.is_active ? 'btn-soft-danger' : 'btn-soft-success'} btn-sm" data-user-active="${u.id}" data-next="${u.is_active ? '0' : '1'}">${u.is_active ? 'غیرفعال‌کردن' : 'فعال‌کردن'}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-user-reset="${u.id}" data-username="${esc(u.username)}">بازنشانی رمز</button>
        </div></td>
      </tr>`)
    .join('');

  $('logs-empty').hidden = detail.recent_logs.length > 0;
  $('logs-table-wrap').hidden = detail.recent_logs.length === 0;
  $('logs-body').innerHTML = detail.recent_logs
    .map((l) => `
      <tr>
        <td><strong>${esc(l.full_name)}</strong><span class="creator-slug">${esc(l.username)}</span></td>
        <td>${esc(l.jalali_label)}</td>
        <td>${esc(l.check_in)}</td>
        <td>${l.check_out ? esc(l.check_out) + (l.check_out_next_day ? ' (روز بعد)' : '') : '<span class="badge badge-success">در حال انجام</span>'}</td>
        <td>${l.approved ? '<span class="badge badge-success">تأیید شده</span>' : '<span class="badge badge-neutral">در انتظار</span>'}</td>
        <td>${esc([l.note, l.manager_note].filter(Boolean).join(' | ') || '—')}</td>
      </tr>`)
    .join('');

  $('holidays-empty').hidden = detail.holidays.length > 0;
  $('holidays-list').innerHTML = detail.holidays
    .map((h) => `<li>${esc(h.jalali_label)} — ${esc(h.title || (h.is_holiday ? 'تعطیلی سازمانی' : 'روز کاری'))}${h.is_holiday ? '' : ' (روز کاری)'}</li>`)
    .join('');
}

async function refreshDetailAndOverview() {
  const id = detail?.company?.id;
  overview = await api('GET', '/api/creator/overview');
  renderKpis(overview.kpis);
  renderCompanies();
  if (id && !$('detail-view').hidden) {
    detail = await api('GET', `/api/creator/companies/${id}`);
    renderDetail();
  }
}

document.addEventListener('click', async (event) => {
  const companyBtn = event.target.closest('[data-company]');
  const companyActiveBtn = event.target.closest('[data-company-active]');
  const userActiveBtn = event.target.closest('[data-user-active]');
  const resetBtn = event.target.closest('[data-user-reset]');
  try {
    if (companyBtn) {
      showAlert('');
      await openCompany(companyBtn.dataset.company);
    } else if (companyActiveBtn) {
      const next = companyActiveBtn.dataset.next === '1';
      const company = overview.companies.find((c) => c.id === Number(companyActiveBtn.dataset.companyActive));
      if (!confirm(next
        ? `شرکت «${company?.name || ''}» دوباره فعال شود؟`
        : `شرکت «${company?.name || ''}» غیرفعال شود؟ کاربرانش دیگر نمی‌توانند وارد شوند، ولی هیچ داده‌ای پاک نمی‌شود.`)) return;
      await api('POST', `/api/creator/companies/${companyActiveBtn.dataset.companyActive}/active`, { is_active: next });
      showAlert(next ? 'شرکت فعال شد.' : 'شرکت غیرفعال شد؛ داده‌هایش حفظ شده است.', 'success');
      await refreshDetailAndOverview();
    } else if (userActiveBtn) {
      const next = userActiveBtn.dataset.next === '1';
      if (!confirm(next ? 'این کاربر دوباره فعال شود؟' : 'این کاربر غیرفعال شود؟ سوابقش حفظ می‌شود.')) return;
      await api('POST', `/api/creator/users/${userActiveBtn.dataset.userActive}/active`, { is_active: next });
      showAlert(next ? 'کاربر فعال شد.' : 'کاربر غیرفعال شد؛ سوابقش حفظ شده است.', 'success');
      await refreshDetailAndOverview();
    } else if (resetBtn) {
      const password = prompt(`رمز موقت جدید برای ${resetBtn.dataset.username} را وارد کنید (حداقل ۶ کاراکتر). کاربر در ورود بعدی مجبور به تغییر آن می‌شود:`);
      if (password === null) return;
      if (password.length < 6) { showAlert('رمز موقت باید حداقل ۶ کاراکتر باشد.'); return; }
      await api('POST', `/api/creator/users/${resetBtn.dataset.userReset}/reset-password`, { password });
      showAlert('رمز موقت ثبت شد و نشست‌های قبلی کاربر باطل شد.', 'success');
      await refreshDetailAndOverview();
    }
  } catch (err) {
    showAlert(err.message);
  }
});

$('company-search').addEventListener('input', renderCompanies);
$('btn-back').addEventListener('click', async () => {
  showAlert('');
  try { await loadOverview(); } catch (err) { showAlert(err.message); }
});
$('btn-company-active').addEventListener('click', async () => {
  if (!detail) return;
  const next = !detail.company.is_active;
  if (!confirm(next
    ? `شرکت «${detail.company.name}» دوباره فعال شود؟`
    : `شرکت «${detail.company.name}» غیرفعال شود؟ کاربرانش دیگر نمی‌توانند وارد شوند، ولی هیچ داده‌ای پاک نمی‌شود.`)) return;
  try {
    await api('POST', `/api/creator/companies/${detail.company.id}/active`, { is_active: next });
    showAlert(next ? 'شرکت فعال شد.' : 'شرکت غیرفعال شد؛ داده‌هایش حفظ شده است.', 'success');
    await refreshDetailAndOverview();
  } catch (err) { showAlert(err.message); }
});
$('btn-logout').addEventListener('click', async () => {
  try { await api('POST', '/api/creator/logout', {}); } catch { /* session already gone */ }
  overview = null; detail = null;
  await init();
});
$('btn-change-password').addEventListener('click', () => { showAlert(''); showView('password'); });
$('btn-password-cancel').addEventListener('click', async () => {
  try { await loadOverview(); } catch (err) { showAlert(err.message); }
});

$('setup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = $('setup-password').value;
  if (password !== $('setup-password-confirm').value) {
    showAlert('رمز عبور و تکرار آن یکسان نیست.');
    return;
  }
  try {
    await api('POST', '/api/creator/setup', {
      full_name: $('setup-full-name').value,
      username: $('setup-username').value,
      password,
    });
    showAlert('حساب سازنده ساخته شد. خوش آمدید!', 'success');
    await loadOverview();
  } catch (err) { showAlert(err.message); }
});

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await api('POST', '/api/creator/login', {
      username: $('login-username').value,
      password: $('login-password').value,
    });
    showAlert('');
    await loadOverview();
  } catch (err) { showAlert(err.message); }
});

$('password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await api('POST', '/api/creator/change-password', {
      current_password: $('current-password').value,
      new_password: $('new-password').value,
    });
    $('password-form').reset();
    showAlert('رمز سازنده تغییر کرد و نشست‌های دیگر باطل شد.', 'success');
    await loadOverview();
  } catch (err) { showAlert(err.message); }
});

init();

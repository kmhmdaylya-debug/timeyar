'use strict';

// Company slug / username rules for multi-company (multi-tenant) support.
// Full username format: <local>.<company-slug>  e.g. ali.telegram

const RESERVED_SLUGS = new Set([
  'admin', 'manager', 'support', 'timeyar', 'api', 'www', 'login', 'register',
  'system', 'root', 'app', 'dashboard', 'auth', 'static', 'public', 'help',
  'about', 'settings', 'account', 'company', 'companies', 'employee',
  'employees', 'user', 'users', 'null', 'undefined', 'test', 'demo',
]);

// 3-30 chars, starts with a letter, lowercase letters/digits/hyphens, no trailing hyphen.
const SLUG_RE = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;
// 2-30 chars, starts with a letter, lowercase letters/digits/underscore/hyphen, no dot.
const LOCAL_RE = /^[a-z][a-z0-9_-]{1,29}$/;

function validateSlug(raw) {
  const slug = String(raw || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return {
      error:
        'شناسهٔ شرکت باید ۳ تا ۳۰ کاراکتر انگلیسی باشد، با حرف شروع شود و فقط شامل حروف کوچک، عدد و خط تیره باشد (مثل telegram).',
    };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return { error: 'این شناسهٔ شرکت رزرو شده است و قابل استفاده نیست؛ شناسهٔ دیگری انتخاب کنید.' };
  }
  return { slug };
}

/**
 * Normalizes a typed local username for a company.
 * Accepts "ali" and also the full "ali.telegram" when the suffix matches the
 * company's slug (it is stripped). Any other dotted value is rejected so a
 * client can never smuggle another company's suffix.
 */
function parseLocalUsername(raw, companySlug) {
  let local = String(raw || '').trim().toLowerCase();
  if (companySlug && local.endsWith(`.${companySlug}`)) {
    local = local.slice(0, -(companySlug.length + 1));
  }
  if (local.includes('.')) {
    return {
      error: companySlug
        ? `نام کاربری را بدون پسوند وارد کنید؛ پسوند .${companySlug} خودکار اضافه می‌شود.`
        : 'بخش اول نام کاربری نباید نقطه داشته باشد.',
    };
  }
  if (!LOCAL_RE.test(local)) {
    return {
      error:
        'نام کاربری باید ۲ تا ۳۰ کاراکتر انگلیسی باشد، با حرف شروع شود و فقط شامل حروف کوچک، عدد، خط تیره و زیرخط باشد (مثل ali).',
    };
  }
  return { local };
}

function fullUsername(local, companySlug) {
  return `${local}.${companySlug}`;
}

module.exports = {
  RESERVED_SLUGS,
  SLUG_RE,
  LOCAL_RE,
  validateSlug,
  parseLocalUsername,
  fullUsername,
};

'use strict';

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';

function normalizePhone(raw) {
  let s = String(raw || '')
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[^\d+]/g, '');
  if (s.startsWith('+20')) s = '0' + s.slice(3);
  else if (s.startsWith('0020')) s = '0' + s.slice(4);
  else if (s.startsWith('20') && s.length === 12) s = '0' + s.slice(2);
  else if (s.startsWith('1') && s.length === 10) s = '0' + s;
  return s;
}

// Egyptian mobiles (010/011/012/015 + 8 digits) and landlines (0 + area code).
const MOBILE = /^01[0125]\d{8}$/;
const LANDLINE = /^0[2-9]\d{7,8}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function validateCustomer(body) {
  const raw = body && typeof body === 'object' ? body : {};
  const errors = {};

  const name = String(raw.name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2) errors.name = 'اكتب اسمك (حرفين على الأقل).';
  else if (name.length > 60) errors.name = 'الاسم طويل أوي.';

  const phone = normalizePhone(raw.phone);
  if (!phone) errors.phone = 'اكتب رقم الموبايل.';
  else if (!MOBILE.test(phone) && !LANDLINE.test(phone)) {
    errors.phone = 'رقم مصري مش صحيح. موبايل زي 01012345678 أو أرضي زي 0233334444.';
  }

  const address = String(raw.address || '').trim();
  if (!address) errors.address = 'العنوان مطلوب — اكتب المحافظة والمنطقة والشارع.';
  else if (address.length < 6) errors.address = 'العنوان قصير أوي، اكتبه بالتفصيل.';
  else if (address.length > 200) errors.address = 'العنوان طويل أوي.';

  const email = String(raw.email || '').trim();
  if (email && !EMAIL.test(email)) errors.email = 'الإيميل مش صحيح (أو سيبه فاضي).';

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    value: { name, phone, address, email: email || '' },
  };
}

module.exports = { validateCustomer, normalizePhone };

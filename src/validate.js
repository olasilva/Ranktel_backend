import { COLORS, getProduct } from './products.js';
const s = (v, max) => String(v ?? '').trim().slice(0, max);
const phoneOk = (p) => /^[+\d][\d\s()-]{6,}$/.test(p);
const emailOk = (e) => /^\S+@\S+\.\S+$/.test(e);
export const FREE_DELIVERY_THRESHOLD = 160000;
const PROMO_CODES = {
  RANKTEL10: { percent: 10, label: '10% off' }
};

export function promoDiscount(code, subtotal) {
  const normalized = s(code, 40).toUpperCase();
  if (!normalized) return { data: null };
  const promo = Object.hasOwn(PROMO_CODES, normalized) ? PROMO_CODES[normalized] : null;
  if (!promo) return { error: 'Invalid promo code.' };
  const discount = Math.round(subtotal * (promo.percent / 100));
  return { data: { code: normalized, percent: promo.percent, label: promo.label, discount } };
}

export function review(b = {}) {
  const d = { name: s(b.name, 60), location: s(b.location, 60), size: Number(b.size) || null, rating: Math.round(Number(b.rating)), title: s(b.title, 80), body: s(b.body, 800) };
  if (d.name.length < 2) return { error: 'Please enter your name.' };
  if (!(d.rating >= 1 && d.rating <= 5)) return { error: 'Please choose a rating from 1 to 5.' };
  if (d.title.length < 3) return { error: 'Please add a short headline.' };
  if (d.body.length < 15) return { error: 'Please write at least a sentence about the fit and quality.' };
  return { data: d };
}

const DELIVERY_ZONES = [
  { fee: 1500, keywords: ['kurudu', 'orozo', 'karshi', 'karishi', 'jikwoyi', 'loko', 'nyanya-karshi'] },
  { fee: 2500, keywords: ['nyanya', 'karu', 'mararaba', 'maraba', 'asokoro', 'guzape', 'aya'] },
  { fee: 3500, keywords: ['wuse', 'maitama', 'garki', 'central', 'cbd', 'utako', 'jabi', 'mabushi', 'katampe', 'lifecamp', 'life camp', 'gwarinpa', 'jahii', 'jahi'] },
  { fee: 4500, keywords: ['lugbe', 'kubwa', 'lokogoma', 'apo', 'gudu', 'galadimawa', 'kaura', 'durumi', 'kado', 'bwari', 'gwagwalada', 'kuje', 'airport'] },
];

export function calculateDeliveryFee(address = '', city = '', fallbackFee = 0) {
  const combined = `${address} ${city}`.trim().toLowerCase();
  if (!combined) return Number(fallbackFee) || 0;
  for (const zone of DELIVERY_ZONES) {
    if (zone.keywords.some((kw) => combined.includes(kw))) return zone.fee;
  }
  if (combined.includes('abuja') || combined.includes('fct')) return 3500;
  return 6500;
}

// Prices always come from the server catalogue, never from the browser.
export function order(b = {}, shippingFee, freeDeliveryThreshold = FREE_DELIVERY_THRESHOLD) {
  const c = b.customer || {};
  const customer = { name: s(c.name, 100), phone: s(c.phone, 30), email: s(c.email, 150), address: s(c.address, 250), city: s(c.city, 80) };
  const delivery = b.delivery === 'ship' ? 'ship' : 'pickup';
  const pickupStore = delivery === 'pickup' ? (b.pickupStore === 'orozo' ? 'orozo' : 'kurudu') : null;
  const payment = b.payment === 'store' ? 'store' : 'paystack';
  if (customer.name.length < 2) return { error: 'Please enter your name.' };
  if (!phoneOk(customer.phone)) return { error: 'Please enter a valid phone number.' };
  if (!emailOk(customer.email)) return { error: 'Please enter a valid email address.' };
  if (delivery === 'ship' && (customer.address.length < 5 || customer.city.length < 2)) return { error: 'Please enter your delivery address and city.' };
  if (payment === 'store' && delivery !== 'pickup') return { error: 'Pay at Store is only available for store pickup.' };
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) return { error: 'Your bag is empty.' };
  const items = [];
  for (const it of b.items) {
    const p = getProduct(it.slug);
    if (!p) return { error: 'An item in your bag is no longer available.' };
    if (p.stock === 'out') return { error: `${p.name} is currently out of stock.` };
    const reqColor = String(it.color || '').trim().toLowerCase();
    const color = (reqColor && reqColor !== 'default')
      ? p.colors.find((c2) => String(c2.name || '').toLowerCase() === reqColor || String(c2.label || '').toLowerCase() === reqColor)
      : p.colors[0];
    const variant = color && Array.isArray(p.colorVariants)
      ? p.colorVariants.find((entry) => String(entry.color || '').toLowerCase() === String(color.name || '').toLowerCase())
      : null;
    const sizeSource = variant?.sizes?.length ? variant.sizes : p.sizes;
    const reqSize = String(it.size ?? '').trim().toLowerCase();
    const size = sizeSource.find((z) => String(z.size).trim().toLowerCase() === reqSize)
      || (sizeSource.length === 1 && (!reqSize || reqSize.includes('one')) ? sizeSource[0] : null);
    const qty = Math.min(Math.max(parseInt(it.qty, 10) || 1, 1), 5);
    if (!color || !size) return { error: `Invalid option for ${p.name}.` };
    const availableStock = pickupStore === 'orozo' && size.orozoStock !== undefined
      ? size.orozoStock
      : pickupStore === 'kurudu' && size.kuruduStock !== undefined
        ? size.kuruduStock
        : size.stock;
    if (availableStock < qty) {
      const where = pickupStore ? ` at the ${pickupStore === 'orozo' ? 'Orozo' : 'Kurudu'} store` : '';
      return { error: `${p.name} (${color.label}, size ${size.size}) is out of stock or low on stock${where}.` };
    }
    items.push({ slug: p.slug, name: p.name, color: color.label, size: size.size, qty, unitPrice: p.price });
  }
  const subtotal = items.reduce((n, i) => n + i.unitPrice * i.qty, 0);
  const promoResult = promoDiscount(b.promoCode, subtotal);
  if (promoResult.error) return { error: promoResult.error };
  const promo = promoResult.data;
  const discount = promo?.discount || 0;
  const calculatedShip = Number(shippingFee) > 0
    ? Number(shippingFee)
    : calculateDeliveryFee(customer.address, customer.city, shippingFee);
  const shipping = delivery === 'ship' && subtotal < freeDeliveryThreshold ? calculatedShip : 0;
  return {
    data: {
      customer,
      delivery,
      ...(pickupStore ? { pickupStore } : {}),
      payment,
      items,
      subtotal,
      discount,
      ...(promo ? { promoCode: promo.code } : {}),
      shipping,
      total: Math.max(subtotal - discount, 0) + shipping
    }
  };
}

const PRODUCT_CATEGORIES = ['clothing', 'shoes', 'bags', 'accessories'];
const PRODUCT_SIZE_TYPES = ['alpha', 'waist', 'shoe', 'belt', 'one'];
const FULFILLMENT_STATUSES = new Set(['processing', 'ready_for_pickup', 'shipped', 'in_transit', 'out_for_delivery', 'completed']);

function imageUrl(value) {
  const url = s(value, 2048);
  if (url && (
    (!/^https?:\/\/\S+$/i.test(url) && !/^\/?[A-Za-z0-9._/-]+$/.test(url))
    || url.includes('..')
  )) return { error: 'Image must be an HTTP(S) URL or an image path.' };
  return { data: url || null };
}

function sanitizeSizeRows(rawSizes) {
  return rawSizes.map((row) => {
    const hasStoreCounts = row?.kuruduStock !== undefined || row?.orozoStock !== undefined;
    const kuruduStock = row?.kuruduStock !== undefined ? Math.max(0, Math.round(Number(row.kuruduStock) || 0)) : Math.max(0, Math.round(Number(row?.stock) || 0));
    const orozoStock = row?.orozoStock !== undefined ? Math.max(0, Math.round(Number(row.orozoStock) || 0)) : Math.max(0, Math.round(Number(row?.stock) || 0));
    const stock = hasStoreCounts ? kuruduStock + orozoStock : Math.max(0, Math.round(Number(row?.stock) || 0));
    return {
      size: s(row?.size, 20),
      stock,
      kuruduStock,
      orozoStock,
      pickup2h: row?.pickup2h !== false,
    };
  }).filter((row) => row.size);
}

function productFields(body = {}, partial = false) {
  const data = {};
  const has = (key) => body[key] !== undefined;
  if (!partial || has('name')) {
    data.name = s(body.name, 120);
    if (data.name.length < 2) return { error: 'Product name must be at least 2 characters.' };
  }
  if (!partial || has('category')) {
    data.category = s(body.category || 'clothing', 30).toLowerCase();
    if (!PRODUCT_CATEGORIES.includes(data.category)) return { error: 'Choose a valid product category.' };
  }
  if (!partial || has('price')) {
    if (body.price === '' || body.price === null || body.price === undefined) return { error: 'Product price is required.' };
    data.price = Number(body.price);
    if (!Number.isFinite(data.price) || data.price < 0) return { error: 'Product price must be a non-negative number.' };
  }
  if (!partial || has('compareAt')) {
    if (body.compareAt === '' || body.compareAt === null || body.compareAt === undefined) {
      if (!partial || has('compareAt')) data.compareAt = null;
    } else {
      data.compareAt = Number(body.compareAt);
      if (!Number.isFinite(data.compareAt) || data.compareAt < 0) return { error: 'Compare-at price must be a non-negative number.' };
    }
  }
  if (!partial || has('stock')) {
    data.stock = s(body.stock || 'in', 10);
    if (!['in', 'low', 'out'].includes(data.stock)) return { error: 'Stock must be in, low or out.' };
  }
  for (const [field, max, fallback] of [
    ['kicker', 80, 'Ranktel collection'],
    ['spec', 200, ''],
    ['blurb', 1000, '']
  ]) {
    if (!partial || has(field)) data[field] = s(body[field] ?? fallback, max);
  }
  if (!partial || has('image_url')) {
    const result = imageUrl(body.image_url);
    if (result.error) return result;
    data.image_url = result.data;
    data.img = result.data || 'clothes.png';
  }
  if (!partial || has('colors')) {
    const rawColors = Array.isArray(body.colors) ? body.colors : String(body.colors || 'black').split(',');
    const colors = [...new Set(rawColors.map((color) => s(color, 24).toLowerCase()).filter(Boolean))];
    if (!colors.length) {
      return { error: 'Choose at least one product colour.' };
    }
    data.colors = colors;
  }
  if (has('sizes') && Array.isArray(body.sizes)) {
    data.sizes = sanitizeSizeRows(body.sizes);
  }
  if (has('colorVariants') && Array.isArray(body.colorVariants)) {
    const variants = [];
    for (const vItem of body.colorVariants) {
      const color = s(vItem?.color, 24).toLowerCase();
      if (!color) continue;
      const imgs = [];
      for (const rawImg of (Array.isArray(vItem.images) ? vItem.images : [])) {
        const res = imageUrl(rawImg);
        if (res.error) return res;
        if (res.data) imgs.push(res.data);
      }
      variants.push({
        color,
        images: imgs,
        ...(Array.isArray(vItem.sizes) ? { sizes: sanitizeSizeRows(vItem.sizes) } : {}),
      });
    }
    data.colorVariants = variants;
  }
  if (!partial || has('sizeType')) {
    const category = data.category || s(body.category, 30) || 'clothing';
    const defaultSizeType = { clothing: 'alpha', shoes: 'shoe', bags: 'one', accessories: 'belt' }[category];
    data.sizeType = s(body.sizeType || defaultSizeType, 20);
    if (!PRODUCT_SIZE_TYPES.includes(data.sizeType)) return { error: 'Choose a valid size type.' };
  }
  const rangeStart = body.rangeStart ?? body.range?.[0];
  const rangeEnd = body.rangeEnd ?? body.range?.[1];
  if (data.sizeType === 'shoe' || (partial && has('rangeStart')) || (partial && has('rangeEnd'))) {
    const start = Number(rangeStart ?? 36);
    const end = Number(rangeEnd ?? 46);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end <= start || end > 100) {
      return { error: 'Shoe size range must contain valid ascending whole numbers.' };
    }
    data.range = [start, end];
  }
  return { data };
}

export const adminProduct = (body) => productFields(body);
export const adminProductPatch = (body) => productFields(body, true);
function updateFields(body = {}, partial = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Update data must be an object.' };
  const data = {};
  const has = (key) => body[key] !== undefined;
  if (!partial || has('title')) {
    data.title = s(body.title, 120);
    if (data.title.length < 2) return { error: 'Update title must be at least 2 characters.' };
  }
  if (!partial || has('body')) {
    data.body = s(body.body, 3000);
    if (data.body.length < 2) return { error: 'Update body must be at least 2 characters.' };
  }
  if (!partial || has('image_url')) {
    const result = imageUrl(body.image_url);
    if (result.error) return result;
    data.image_url = result.data;
  }
  if (partial && !Object.keys(data).length) return { error: 'Provide a title, body, or image_url to update.' };
  return { data };
}
export const latestUpdate = (body) => updateFields(body);
export const latestUpdatePatch = (body) => updateFields(body, true);
export const orderPaymentStatusError = (order, status) => {
  if (status === 'paid' && order.status !== 'paid') return 'Confirm payment through Paystack verification or the store-payment confirmation action.';
  if (['pending_payment', 'awaiting_store_payment'].includes(status) && order.status !== status) return 'Payment status can only be changed through the payment confirmation flow.';
  if (FULFILLMENT_STATUSES.has(status) && !['paid', ...FULFILLMENT_STATUSES].includes(order.status)) return 'Payment must be confirmed before fulfillment.';
  return null;
};

export const email = (e) => { const x = s(e, 150).toLowerCase(); return emailOk(x) ? { data: x } : { error: 'Please enter a valid email address.' }; };

export function authCredentials(b = {}) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Account details are required.' };
  const emailResult = email(b.email);
  const password = String(b.password || '');
  const name = s(b.name ?? b.full_name ?? b.fullName, 100);
  const phone = s(b.phone ?? b.phone_number, 30);
  if (emailResult.error) return { error: emailResult.error };
  if (password.length < 8) return { error: 'Password must be at least 8 characters.' };
  if (name.length < 2) return { error: 'Please enter your name.' };
  if (phone && !phoneOk(phone)) return { error: 'Please enter a valid phone number.' };
  return { data: { email: emailResult.data, password, name, phone } };
}

export function emailCodeRequest(b = {}) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Email address is required.' };
  const emailResult = email(b.email);
  if (emailResult.error) return { error: emailResult.error };
  const mode = b.mode === 'signup' ? 'signup' : 'signin';
  const name = s(b.name ?? b.full_name ?? b.fullName, 100);
  const phone = s(b.phone ?? b.phone_number, 30);
  if (mode === 'signup') {
    if (name.length < 2) return { error: 'Please enter your name.' };
    if (phone && !phoneOk(phone)) return { error: 'Please enter a valid phone number.' };
  }
  return { data: { email: emailResult.data, mode, name, phone } };
}

export function emailCodeVerify(b = {}) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Email and verification code are required.' };
  const emailResult = email(b.email);
  if (emailResult.error) return { error: emailResult.error };
  const code = String(b.code ?? b.token ?? '').replace(/\s+/g, '');
  if (!/^\d{6,8}$/.test(code)) return { error: 'Enter the 6-digit verification code sent to your email.' };
  const mode = b.mode === 'signup' ? 'signup' : 'signin';
  return { data: { email: emailResult.data, code, mode } };
}

export function forgotPassword(b = {}) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Email address is required.' };
  return email(b.email);
}

export function resetPassword(b = {}) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Reset token and new password are required.' };
  const token = s(b.token ?? b.tokenHash ?? b.token_hash ?? b.accessToken ?? b.access_token, 4096);
  const password = String(b.password || '');
  if (!token) return { error: 'Reset token is missing or invalid.' };
  if (password.length < 8) return { error: 'Password must be at least 8 characters.' };
  if (password.length > 128) return { error: 'Password must be 128 characters or fewer.' };
  return { data: { token, password } };
}

export function isJwt(token) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(token || ''));
}

export function hasRecoveryMethod(jwt) {
  if (!isJwt(jwt)) return false;
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    if (!Array.isArray(payload.amr) || !payload.amr.length) return false;
    return payload.amr.some((entry) => ['recovery', 'otp'].includes(entry?.method));
  } catch {
    return false;
  }
}

export function trackingChanges(body = {}) {
  const { location, eta, note } = body;
  if (location !== undefined && location !== null && (
    typeof location !== 'object'
    || Array.isArray(location)
    || typeof location.label !== 'string'
    || !location.label.trim()
    || location.label.trim().length > 120
  )) return { error: 'location must be null or an object with a label of 1 to 120 characters.' };
  if (eta !== undefined && eta !== null && (typeof eta !== 'string' || Number.isNaN(Date.parse(eta)))) {
    return { error: 'eta must be an ISO date or null.' };
  }
  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 300)) {
    return { error: 'note must be 300 characters or fewer.' };
  }
  return {
    data: {
      ...(location !== undefined ? { location: location === null ? null : { label: location.label.trim() } } : {}),
      ...(eta !== undefined ? { eta } : {}),
      ...(note !== undefined ? { note: typeof note === 'string' ? note.trim() || null : note } : {})
    }
  };
}

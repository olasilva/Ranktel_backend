import assert from 'node:assert/strict';
import test from 'node:test';
import { MAIN, registerProduct } from './products.js';
import {
  adminProduct,
  adminProductPatch,
  authCredentials,
  calculateDeliveryFee,
  emailCodeRequest,
  emailCodeVerify,
  forgotPassword,
  FREE_DELIVERY_THRESHOLD,
  hasRecoveryMethod,
  isJwt,
  latestUpdate,
  latestUpdatePatch,
  order,
  orderPaymentStatusError,
  promoDiscount,
  resetPassword,
  trackingChanges
} from './validate.js';
import { initialTracking, updateTracking } from './tracking.js';
import { paystackEnabled } from './paystack.js';

const customer = {
  name: 'Ranktel Buyer',
  phone: '+234 800 123 4567',
  email: 'buyer@example.com',
  address: '12 Sample Street',
  city: 'Abuja'
};
const item = { slug: MAIN.slug, color: MAIN.colors[0].name, size: MAIN.sizes[0].size, qty: 1 };

test('shipping is free at and above the configured threshold', () => {
  const belowThreshold = order({ items: [item], customer, delivery: 'ship' }, 5000);
  assert.equal(belowThreshold.data.shipping, 5000);

  const qualifyingItems = [
    { ...item, qty: 2 },
    { ...item, qty: 2 }
  ];
  assert.ok(qualifyingItems.reduce((sum, product) => sum + product.qty * MAIN.price, 0) >= FREE_DELIVERY_THRESHOLD);
  const aboveThreshold = order({ items: qualifyingItems, customer, delivery: 'ship' }, 5000);
  assert.equal(aboveThreshold.data.shipping, 0);
});

test('registration credentials preserve a valid phone and reject malformed input', () => {
  const valid = authCredentials({ ...customer, password: 'secure-password' });
  assert.equal(valid.data.phone, customer.phone);
  assert.equal(authCredentials({ full_name: 'Ranktel Buyer', email: customer.email, password: 'secure-password' }).data.name, 'Ranktel Buyer');

  const invalid = authCredentials({ ...customer, phone: 'call me', password: 'secure-password' });
  assert.match(invalid.error, /valid phone number/i);
});

test('tracking updates accept clearing fields and reject invalid locations', () => {
  assert.deepEqual(trackingChanges({ location: null, eta: null, note: '' }).data, {
    location: null,
    eta: null,
    note: null
  });
  assert.match(trackingChanges({ location: { label: '   ' } }).error, /location must be null/i);
});

test('admin product validation accepts supported details and rejects invalid product data', () => {
  const product = adminProduct({
    name: 'Canvas Weekender',
    category: 'bags',
    price: '42000',
    stock: 'in',
    colors: 'black, indigo',
    sizeType: 'one',
    blurb: 'A durable travel bag.'
  });
  assert.equal(product.data.price, 42000);
  assert.deepEqual(product.data.colors, ['black', 'indigo']);
  assert.equal(product.data.blurb, 'A durable travel bag.');
  assert.deepEqual(adminProductPatch({ colors: 'cream, camo, burgundy' }).data.colors, ['cream', 'camo', 'burgundy']);
  const customSizes = adminProduct({
    name: 'Multi Color Hoodie',
    category: 'clothing',
    price: 55000,
    colors: ['cream', 'camo', 'terracotta', 'midnight'],
    sizes: [{ size: 'M', stock: 10, kuruduStock: 0, orozoStock: 0, pickup2h: false }],
    colorVariants: [{ color: 'cream', images: ['https://example.com/cream.jpg'], sizes: [{ size: 'M', stock: 9, kuruduStock: 2, orozoStock: 0, pickup2h: true }] }],
  });
  assert.equal(customSizes.data.sizes[0].stock, 0);
  assert.equal(customSizes.data.sizes[0].pickup2h, false);
  assert.equal(customSizes.data.colorVariants[0].sizes[0].stock, 2);
  assert.match(adminProductPatch({ colors: '   ' }).error, /at least one product colour/i);
  assert.match(adminProduct({ name: 'Bad Price', price: -1 }).error, /non-negative/i);
  assert.match(adminProduct({ name: 'Bad Range', category: 'shoes', price: 100, sizeType: 'shoe', rangeStart: 45, rangeEnd: 36 }).error, /ascending/i);
});

test('delivery zones and per-store variant stock are enforced on orders', () => {
  assert.equal(calculateDeliveryFee('Shop 12 Kurudu', 'Abuja'), 1500);
  assert.equal(calculateDeliveryFee('Wuse 2', 'Abuja'), 3500);
  assert.equal(calculateDeliveryFee('Victoria Island', 'Lagos'), 6500);

  const slug = 'test-variant-tee-check';
  registerProduct({
    slug,
    name: 'Test Variant Tee',
    category: 'clothing',
    price: 30000,
    stock: 'in',
    colors: ['cream'],
    sizes: [{ size: 'M', stock: 5, kuruduStock: 5, orozoStock: 0, pickup2h: true }],
    colorVariants: [{ color: 'cream', images: [], sizes: [{ size: 'M', stock: 2, kuruduStock: 2, orozoStock: 0, pickup2h: true }] }],
  });
  const okKurudu = order({ items: [{ slug, color: 'cream', size: 'M', qty: 1 }], customer, delivery: 'pickup', pickupStore: 'kurudu', payment: 'store' }, 0);
  assert.equal(okKurudu.error, undefined);
  assert.equal(okKurudu.data.pickupStore, 'kurudu');

  const outOrozo = order({ items: [{ slug, color: 'cream', size: 'M', qty: 1 }], customer, delivery: 'pickup', pickupStore: 'orozo', payment: 'store' }, 0);
  assert.match(outOrozo.error, /orozo/i);

  const shipFee = order({ items: [{ slug, color: 'cream', size: 'M', qty: 1 }], customer: { ...customer, address: 'Wuse 2, Abuja', city: 'Abuja' }, delivery: 'ship', payment: 'paystack' }, 0);
  assert.equal(shipFee.data.shipping, 3500);
  assert.equal(shipFee.data.total, 33500);
});

test('latest update validation supports create, partial edits, and image removal', () => {
  const created = latestUpdate({ title: 'Holiday hours', body: 'We are open this weekend.', image_url: 'https://example.com/holiday.jpg' });
  assert.equal(created.data.title, 'Holiday hours');
  assert.equal(created.data.image_url, 'https://example.com/holiday.jpg');
  assert.deepEqual(latestUpdatePatch({ image_url: '' }).data, { image_url: null });
  assert.match(latestUpdatePatch({}).error, /provide a title, body, or image_url/i);
  assert.match(latestUpdate({ title: 'Short', body: 'News', image_url: '../private.jpg' }).error, /image must be/i);
});

test('fulfillment status cannot bypass payment confirmation', () => {
  assert.match(orderPaymentStatusError({ status: 'pending_payment' }, 'paid'), /confirm payment/i);
  assert.match(orderPaymentStatusError({ status: 'awaiting_store_payment' }, 'processing'), /payment must be confirmed/i);
  assert.match(orderPaymentStatusError({ status: 'paid' }, 'awaiting_store_payment'), /payment status can only be changed/i);
  assert.equal(orderPaymentStatusError({ status: 'paid' }, 'processing'), null);
});

test('ETA changes are recorded in order tracking history', () => {
  const eta = '2026-12-03T10:00:00.000Z';
  const tracking = updateTracking(initialTracking('paid'), 'paid', { eta });
  assert.equal(tracking.eta, eta);
  assert.equal(tracking.history.length, 2);
  assert.equal(tracking.history.at(-1).eta, eta);
});

test('promo code RANKTEL10 applies 10% off the server product price', () => {
  const withPromo = order({ items: [{ ...item, price: 1, discount: 99999 }], customer, delivery: 'pickup', payment: 'store', promoCode: ' ranktel10 ' }, 5000);
  const expectedDiscount = Math.round(MAIN.price * 0.1);
  assert.equal(withPromo.data.promoCode, 'RANKTEL10');
  assert.equal(withPromo.data.subtotal, MAIN.price);
  assert.equal(withPromo.data.discount, expectedDiscount);
  assert.equal(withPromo.data.total, MAIN.price - expectedDiscount);

  const withoutPromo = order({ items: [item], customer, delivery: 'pickup', payment: 'store' }, 5000);
  assert.equal(withoutPromo.data.discount, 0);
  assert.equal(withoutPromo.data.total, MAIN.price);

  const invalidPromo = order({ items: [item], customer, delivery: 'pickup', payment: 'store', promoCode: 'FAKE50' }, 5000);
  assert.match(invalidPromo.error, /invalid promo code/i);

  assert.equal(promoDiscount('', 50000).data, null);
  assert.equal(promoDiscount('RANKTEL10', 65000).data.discount, 6500);
});

test('email code request and verify enforce valid email, signup name, and 6-digit code', () => {
  assert.match(emailCodeRequest({ email: 'bad' }).error, /valid email/i);
  assert.match(emailCodeRequest({ email: 'a@b.com', mode: 'signup', name: '' }).error, /name/i);
  assert.equal(emailCodeRequest({ email: 'a@b.com', mode: 'signin' }).data.mode, 'signin');
  assert.match(emailCodeVerify({ email: 'a@b.com', code: '12' }).error, /6-digit/i);
  assert.equal(emailCodeVerify({ email: 'a@b.com', code: '123 456' }).data.code, '123456');
});

test('password reset validation checks email, token, password, and recovery JWT claims', () => {
  assert.equal(forgotPassword({ email: ' Buyer@Example.com ' }).data, 'buyer@example.com');
  assert.match(forgotPassword({ email: 'not-an-email' }).error, /valid email/i);
  assert.match(forgotPassword(null).error, /email address is required/i);

  assert.deepEqual(resetPassword({ token: ' token-hash-123 ', password: 'new-password' }).data, {
    token: 'token-hash-123',
    password: 'new-password'
  });
  assert.deepEqual(resetPassword({ token_hash: 'hash-456', password: 'new-password' }).data, {
    token: 'hash-456',
    password: 'new-password'
  });
  assert.match(resetPassword({ token: '', password: 'new-password' }).error, /token/i);
  assert.match(resetPassword({ token: 'hash-123', password: 'short' }).error, /at least 8/i);

  const makeJwt = (payload) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
  const recoveryJwt = makeJwt({ sub: 'u1', amr: [{ method: 'recovery', timestamp: 1700000000 }] });
  const otpJwt = makeJwt({ sub: 'u1', amr: [{ method: 'otp', timestamp: 1700000000 }] });
  const passwordJwt = makeJwt({ sub: 'u1', amr: [{ method: 'password', timestamp: 1700000000 }] });
  const noAmrJwt = makeJwt({ sub: 'u1' });

  assert.equal(isJwt(recoveryJwt), true);
  assert.equal(isJwt('token-hash-123'), false);
  assert.equal(hasRecoveryMethod(recoveryJwt), true);
  assert.equal(hasRecoveryMethod(otpJwt), true);
  assert.equal(hasRecoveryMethod(passwordJwt), false);
  assert.equal(hasRecoveryMethod(noAmrJwt), false);
  assert.equal(hasRecoveryMethod('token-hash-123'), false);
});

test('Paystack is enabled only with a test or live secret key', () => {
  const previous = process.env.PAYSTACK_SECRET_KEY;
  try {
    delete process.env.PAYSTACK_SECRET_KEY;
    assert.equal(paystackEnabled(), false);
    process.env.PAYSTACK_SECRET_KEY = 'pk_test_public';
    assert.equal(paystackEnabled(), false);
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_example';
    assert.equal(paystackEnabled(), true);
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_example';
    assert.equal(paystackEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = previous;
  }
});

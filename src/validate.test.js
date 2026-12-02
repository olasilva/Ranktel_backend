import assert from 'node:assert/strict';
import test from 'node:test';
import { MAIN } from './products.js';
import { authCredentials, FREE_DELIVERY_THRESHOLD, order, trackingChanges } from './validate.js';
import { initialTracking, updateTracking } from './tracking.js';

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

test('ETA changes are recorded in order tracking history', () => {
  const eta = '2026-12-03T10:00:00.000Z';
  const tracking = updateTracking(initialTracking('paid'), 'paid', { eta });
  assert.equal(tracking.eta, eta);
  assert.equal(tracking.history.length, 2);
  assert.equal(tracking.history.at(-1).eta, eta);
});

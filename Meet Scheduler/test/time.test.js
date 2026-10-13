'use strict';
const test = require('node:test');
const assert = require('node:assert');
const T = require('../src/time');

test('converts host wall-clock time to UTC', () => {
  assert.equal(new Date(T.zonedToUtc('2026-09-24', 600, 'Asia/Kolkata')).toISOString(), '2026-09-24T04:30:00.000Z');
  assert.equal(new Date(T.zonedToUtc('2026-07-01', 540, 'America/New_York')).toISOString(), '2026-07-01T13:00:00.000Z');
  assert.equal(new Date(T.zonedToUtc('2026-12-01', 540, 'America/New_York')).toISOString(), '2026-12-01T14:00:00.000Z');
});

test('reads dates and minutes back in a zone', () => {
  const u = Date.parse('2026-09-24T20:00:00Z');
  assert.equal(T.dateInTz(u, 'Asia/Kolkata'), '2026-09-25');
  assert.equal(T.minutesInTz(u, 'Asia/Kolkata'), 90);
});

test('validates dates, time zones and HH:MM', () => {
  assert.ok(T.isDateStr('2026-02-28'));
  assert.ok(!T.isDateStr('2026-02-30'));
  assert.ok(T.isValidTimeZone('Europe/London'));
  assert.ok(!T.isValidTimeZone('Mars/Base'));
  assert.equal(T.fromHHMM('09:30'), 570);
  assert.equal(T.fromHHMM('25:00'), null);
});

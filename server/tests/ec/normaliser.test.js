import test from 'node:test';
import assert from 'node:assert/strict';
import { normaliseServices, splitVisit } from '../../services/ec/serviceNormaliser.js';
import { parseRows, normaliseMobile, parseTimestamp } from '../../services/ec/sheet.js';

const cats = (t) => normaliseServices(t).categories;

test('threading spelling variants', () => {
  for (const t of ['Thread', 'threadwork', 'Threading', 'treding', 'Tredding', 'trading', 'upper lips', 'UpperLips', 'uperlips', 'uprlips', 'upr lip']) {
    assert.deepEqual(cats(t), ['threading'], t);
  }
});

test('wax spelling variants', () => {
  for (const t of ['wax', 'Waxing', 'wex', 'WX', 'face wax', 'facewax', 'arms wax', 'chin wax', 'full arms wx']) {
    assert.deepEqual(cats(t), ['wax'], t);
  }
});

test('the other categories and their spellings', () => {
  assert.deepEqual(cats('Facial'), ['facial']);
  assert.deepEqual(cats('bleach'), ['bleach']);
  assert.deepEqual(cats('Pedicure'), ['pedicure']);
  assert.deepEqual(cats('pedi'), ['pedicure']);
  assert.deepEqual(cats('Hair Spa'), ['hair spa']);
  assert.deepEqual(cats('hairspa'), ['hair spa']);
  assert.deepEqual(cats('Colour'), ['colour']);
  assert.deepEqual(cats('color'), ['colour']);
  assert.deepEqual(cats('cleanup'), ['cleanup']);
  assert.deepEqual(cats('clean up'), ['cleanup']);
  for (const t of ['haircut', 'Hair Cut', 'cut', 'cutting']) assert.deepEqual(cats(t), ['haircut'], t);
  for (const t of ['hair wash', 'hairwash', 'head wash', 'headwash', 'wash']) assert.deepEqual(cats(t), ['hair wash'], t);
  assert.deepEqual(cats('makeup'), ['makeup']);
  assert.deepEqual(cats('Pre Bridal'), ['makeup']);
});

test('matching is case-insensitive and tolerant of extra spaces', () => {
  assert.deepEqual(cats('  HAIR   SPA '), ['hair spa']);
});

test('a visit is split on commas, &, /, + and "and"', () => {
  assert.deepEqual(splitVisit('a, b & c / d + e and f'), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(cats('Threading, wax & facial'), ['threading', 'wax', 'facial']);
  assert.deepEqual(cats('threading/wx + bleach and pedi'), ['threading', 'wax', 'bleach', 'pedicure']);
});

test('a word that merely contains a keyword does not match', () => {
  assert.deepEqual(cats('undercut'), ['other']); // "cut" does not start a word here; unknown stays unknown
});

test('the same category twice is listed once', () => {
  assert.deepEqual(cats('threading, upper lips'), ['threading']);
});

test('a package is split on its keywords where possible', () => {
  const r = normaliseServices('pkg wax facial');
  assert.deepEqual(r.categories, ['wax', 'facial']);
  assert.equal(r.hasPackage, true);
  assert.deepEqual(cats('Bridal package, threading'), ['package', 'threading']);
  assert.deepEqual(cats('pkge'), ['package']);
});

test('anything unrecognised is "other", reported, never guessed', () => {
  const r = normaliseServices('threading, nail art, 500');
  assert.deepEqual(r.categories, ['threading', 'other']);
  assert.deepEqual(r.unknown, ['nail art']); // the bare number carries no service
});

test('empty text has no services', () => {
  assert.deepEqual(normaliseServices('').categories, []);
  assert.deepEqual(normaliseServices(null).categories, []);
});

/* ---------- the sheet's own quirks ---------- */

test('mobile numbers reduce to the last 10 digits', () => {
  assert.equal(normaliseMobile('98765 43210'), '9876543210');
  assert.equal(normaliseMobile('+91 98765 43210'), '9876543210');
  assert.equal(normaliseMobile('919876543210'), '9876543210');
  assert.equal(normaliseMobile('12345'), null);
  assert.equal(normaliseMobile(''), null);
  assert.equal(normaliseMobile('1234567890'), null); // not an Indian mobile
});

test('timestamps are M/D/YYYY H:MM:SS', () => {
  assert.deepEqual(parseTimestamp('12/3/2026 14:05:09'), { date: '2026-12-03', time: '14:05:09' });
  assert.equal(parseTimestamp('13/40/2026 1:00:00'), null);
  assert.equal(parseTimestamp('nonsense'), null);
});

test('parseRows reads the header (with its trailing space) and skips rows with no mobile', () => {
  const { visits, stats, unmapped } = parseRows([
    ['Timestamp', 'Name', 'Mobile ', 'Customer type', 'Card Customer', 'Service Taken', 'Billing Amount'],
    ['12/1/2026 10:00:00', 'Asha', '98765 43210', 'Old', 'Yes', 'Threading & wex', '₹1,200'],
    ['12/2/2026 11:00:00', 'No Phone', '', 'New', 'No', 'Facial', '500'],
    ['12/3/2026 11:00:00', 'Meena', '+91 91234 56789', 'New', 'No', 'nail art', '300']
  ]);
  assert.equal(stats.noMobile, 1);
  assert.equal(visits.length, 2);
  assert.equal(visits[0].mobile, '9876543210');
  assert.deepEqual(visits[0].categories, ['threading', 'wax']);
  assert.equal(visits[0].amount, 1200);
  assert.equal(visits[0].card, true);
  assert.deepEqual([...unmapped], [['nail art', 1]]);
});

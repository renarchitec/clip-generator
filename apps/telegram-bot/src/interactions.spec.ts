import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCallbackMap, formatTemplateList, matchTemplate, parseClipArgs, parseJobId, parseScheduleTime } from './interactions.ts';

test('parseClipArgs: url only', () => {
  assert.deepEqual(parseClipArgs('https://youtu.be/abc'), {
    url: 'https://youtu.be/abc', mode: 'auto', clipCount: undefined, description: undefined,
  });
});

test('parseClipArgs: count, "klip" word and brief', () => {
  assert.deepEqual(parseClipArgs('  https://youtu.be/abc 3 klip momen lucu saja '), {
    url: 'https://youtu.be/abc', mode: 'auto', clipCount: 3, description: 'momen lucu saja',
  });
  assert.equal(parseClipArgs('https://youtu.be/abc tips investasi')?.description, 'tips investasi');
});

test('parseClipArgs: t: template name, quoted or underscored, stays out of the brief', () => {
  assert.deepEqual(parseClipArgs('https://youtu.be/abc 3 t:gaming_facecam momen lucu'), {
    url: 'https://youtu.be/abc', mode: 'auto', clipCount: 3, description: 'momen lucu', template: 'gaming facecam',
  });
  assert.deepEqual(parseClipArgs('t:"My_Template" https://youtu.be/abc tips'), {
    url: 'https://youtu.be/abc', mode: 'auto', clipCount: undefined, description: 'tips', template: 'My_Template',
  });
  assert.deepEqual(parseClipArgs('https://youtu.be/abc t:gaming 4 klip momen'), {
    url: 'https://youtu.be/abc', mode: 'auto', clipCount: 4, description: 'momen', template: 'gaming',
  });
  assert.equal(parseClipArgs('https://youtu.be/abc t:""'), null);
  const queryTime = parseClipArgs('https://youtu.be/abc?t=30');
  assert.equal(queryTime !== null && 'template' in queryTime, false);
  assert.equal(parseClipArgs('https://youtu.be/abc t:'), null);
});

test('matchTemplate: case-insensitive exact, then a unique prefix', () => {
  const templates = [
    { id: '1', name: 'Podcast Harian', isDefault: true },
    { id: '2', name: 'Gaming Facecam', isDefault: false },
    { id: '3', name: 'Gaming', isDefault: false },
  ];
  const exact = matchTemplate(templates, 'GAMING');
  assert.equal(exact.ok && exact.template.id, '3');
  const prefix = matchTemplate(templates, 'podcast');
  assert.equal(prefix.ok && prefix.template.id, '1');
  const ambiguous = matchTemplate(templates, 'gami');
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.equal(ambiguous.reason, 'ambiguous');
    assert.deepEqual(ambiguous.candidates.map((t) => t.id), ['2', '3']);
  }
  const unknown = matchTemplate(templates, 'news');
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.equal(unknown.reason, 'unknown');
    assert.equal(unknown.candidates.length, 3);
  }
  assert.match(formatTemplateList(templates), /Podcast Harian \(default\)/);
});

test('parseClipArgs: rejects bad input', () => {
  assert.equal(parseClipArgs(''), null);
  assert.equal(parseClipArgs('bukan-link'), null);
  assert.equal(parseClipArgs('ftp://x.com/a'), null);
  assert.equal(parseClipArgs('https://u:p@x.com/a'), null);
  assert.equal(parseClipArgs('https://youtu.be/abc 0'), null);
  assert.equal(parseClipArgs('https://youtu.be/abc 11'), null);
  assert.equal(parseClipArgs('https://youtu.be/abc 2.5'), null);
  assert.equal(parseClipArgs(`https://youtu.be/abc ${'x'.repeat(2001)}`), null);
});

test('parseJobId', () => {
  assert.equal(parseJobId(' abc-123 '), 'abc-123');
  assert.equal(parseJobId(''), null);
  assert.equal(parseJobId('a b'), null);
  assert.equal(parseJobId('x'.repeat(65)), null);
});

// 2026-12-02 10:00 WIB == 03:00Z
const now = new Date('2026-12-02T03:00:00Z');

test('parseScheduleTime: besok / hari ini in Asia/Jakarta', () => {
  assert.equal(parseScheduleTime('besok 19:00', now), '2026-12-03T12:00:00.000Z');
  assert.equal(parseScheduleTime('Hari ini 21:30', now), '2026-12-02T14:30:00.000Z');
  assert.equal(parseScheduleTime('hari ini 9:00', now), null, 'past time rejected');
});

test('parseScheduleTime: date boundary uses WIB day, not UTC day', () => {
  // 2026-12-02 23:30 WIB == 16:30Z; "besok" must be 2026-12-03 WIB.
  const late = new Date('2026-12-02T16:30:00Z');
  assert.equal(parseScheduleTime('besok 08:00', late), '2026-12-03T01:00:00.000Z');
});

test('parseScheduleTime: relative hours', () => {
  assert.equal(parseScheduleTime('+3j', now), '2026-12-02T06:00:00.000Z');
  assert.equal(parseScheduleTime('+ 3j', now), null);
});

test('parseScheduleTime: ISO with and without offset', () => {
  assert.equal(parseScheduleTime('2026-12-24T19:00', now), '2026-12-24T12:00:00.000Z');
  assert.equal(parseScheduleTime('2026-12-24T19:00:00Z', now), '2026-12-24T19:00:00.000Z');
  assert.equal(parseScheduleTime('2026-12-24T19:00+09:00', now), '2026-12-24T10:00:00.000Z');
  assert.equal(parseScheduleTime('2026-02-30T10:00', now), null);
  assert.equal(parseScheduleTime('2026-12-24T25:00', now), null);
  assert.equal(parseScheduleTime('2020-01-01T10:00', now), null);
  assert.equal(parseScheduleTime('kapan-kapan', now), null);
});

test('callback map: short keys, owner scoping, expiry, cap', () => {
  let clock = 1000;
  const map = createCallbackMap<string>(() => clock, 3);
  const key = map.add('42', 'value', 100);
  assert.ok(Buffer.byteLength(key) < 64);
  assert.match(key, /^[\w-]+$/);
  assert.equal(map.get(key, '42'), 'value');
  assert.equal(map.get(key, '43'), undefined, 'other user cannot use the button');
  clock += 100;
  assert.equal(map.get(key, '42'), undefined, 'expired');

  const keys = ['a', 'b', 'c', 'd'].map((value) => map.add('42', value, 1000));
  assert.equal(map.get(keys[0], '42'), undefined, 'oldest evicted past limit');
  assert.equal(map.get(keys[3], '42'), 'd');
  map.delete(keys[3]);
  assert.equal(map.get(keys[3], '42'), undefined);
});

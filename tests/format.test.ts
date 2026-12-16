import assert from 'node:assert/strict'
import test from 'node:test'

import {
  absoluteUrl,
  dueSummary,
  formatLocalDate,
  humanizeDuration,
  parseTimestamp,
  stripHtml,
  truncateText,
  zonedDayNumber,
} from '../src/format.js'

const SHANGHAI = 'Asia/Shanghai'
const NEW_YORK = 'America/New_York'

test('dueSummary phrases a due date that falls later today', () => {
  // 2026-12-16 15:30 in Shanghai; due 23:59:59 the same local day.
  const now = Date.parse('2026-12-16T07:30:00Z')
  const due = dueSummary('2026-12-16T15:59:59Z', now, SHANGHAI)
  assert.ok(due !== undefined)
  assert.equal(due.local, '2026-12-16 23:59')
  assert.equal(due.dayDelta, 0)
  assert.equal(due.phrase, 'due today')
})

test('dueSummary uses the configured zone, not UTC, to pick the day', () => {
  // 00:30 on 2026-12-17 in Shanghai, still 16:30 on 12-16 in UTC.
  const now = Date.parse('2026-12-16T16:30:00Z')
  const due = dueSummary('2026-12-17T15:59:59Z', now, SHANGHAI)
  assert.ok(due !== undefined)
  assert.equal(due.dayDelta, 0)
  assert.equal(due.phrase, 'due today')
  assert.equal(formatLocalDate(now, SHANGHAI), '2026-12-17')
})

test('dueSummary says tomorrow and counts calendar days', () => {
  const now = Date.parse('2026-12-16T07:30:00Z')
  const due = dueSummary('2026-12-17T15:59:59Z', now, SHANGHAI)
  assert.ok(due !== undefined)
  assert.equal(due.dayDelta, 1)
  assert.equal(due.phrase, 'due tomorrow')
})

test('dueSummary reports overdue work', () => {
  const now = Date.parse('2026-12-16T07:00:00Z')
  const due = dueSummary('2026-12-14T15:59:59Z', now, SHANGHAI)
  assert.ok(due !== undefined)
  assert.equal(due.dayDelta, -2)
  assert.match(due.phrase, /^overdue by /)
})

test('dueSummary is DST-safe across a spring transition', () => {
  // US DST starts 2027-03-14; 12:00 both days must still be two days apart.
  const now = Date.parse('2027-03-13T17:00:00Z')
  const due = dueSummary('2027-03-15T16:00:00Z', now, NEW_YORK)
  assert.ok(due !== undefined)
  assert.equal(due.dayDelta, 2)
  assert.equal(due.local, '2027-03-15 12:00')
})

test('dueSummary yields nothing for a missing or unparsable date', () => {
  assert.equal(dueSummary(null, Date.now(), SHANGHAI), undefined)
  assert.equal(dueSummary('not-a-date', Date.now(), SHANGHAI), undefined)
  assert.equal(parseTimestamp(''), undefined)
})

test('humanizeDuration picks the largest natural unit', () => {
  assert.equal(humanizeDuration(20_000), 'less than a minute')
  assert.equal(humanizeDuration(5 * 60_000), '5 minutes')
  assert.equal(humanizeDuration(9 * 3_600_000), '9 hours')
  assert.equal(humanizeDuration(3 * 86_400_000), '3 days')
  assert.equal(humanizeDuration(1 * 86_400_000), '1 day')
})

test('zonedDayNumber compares calendar dates, not elapsed time', () => {
  // 23:59 and 00:01 Shanghai time, two minutes apart but different days.
  const a = zonedDayNumber(Date.parse('2026-12-16T15:59:00Z'), SHANGHAI)
  const b = zonedDayNumber(Date.parse('2026-12-16T16:01:00Z'), SHANGHAI)
  assert.equal(b - a, 1)
})

test('stripHtml turns a Canvas fragment into readable text', () => {
  assert.equal(stripHtml('<p>Do &amp; die</p><ul><li>a</li><li>b</li></ul>'), 'Do & die\n- a\n- b')
  assert.equal(stripHtml('<p>one<br>two</p>'), 'one\ntwo')
  assert.equal(stripHtml('<script>evil()</script>safe'), 'safe')
  assert.equal(stripHtml('&#20320;&#22909;'), '你好')
  assert.equal(stripHtml(null), '')
  assert.equal(stripHtml(''), '')
})

test('stripHtml bounds long descriptions and marks the cut', () => {
  const text = stripHtml(`<p>${'x'.repeat(200)}</p>`, 50)
  assert.ok(text.length < 80)
  assert.match(text, /\.\.\.|\u2026 \(\+\d+ chars\)$/)
})

test('truncateText reports how much was dropped', () => {
  assert.equal(truncateText('abc', 10), 'abc')
  assert.equal(truncateText('abcdef', 3), 'abc… (+3 chars)')
})

test('absoluteUrl handles both shapes Canvas returns', () => {
  assert.equal(absoluteUrl('https://oc.sjtu.edu.cn', '/courses/1/assignments/2'), 'https://oc.sjtu.edu.cn/courses/1/assignments/2')
  assert.equal(absoluteUrl('https://oc.sjtu.edu.cn', 'https://oc.sjtu.edu.cn/courses/9'), 'https://oc.sjtu.edu.cn/courses/9')
  assert.equal(absoluteUrl('https://oc.sjtu.edu.cn', null), undefined)
  assert.equal(absoluteUrl('https://oc.sjtu.edu.cn', '   '), undefined)
})
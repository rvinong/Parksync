// Run with: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeStepMetrics, type Sample } from './metrics.ts'

const run = (fn: (t: number) => number, seconds = 30, target = 2500): Sample[] =>
  Array.from({ length: seconds * 4 + 1 }, (_, i) => ({ timestamp: i * 250, target, actual: fn(i * 0.25), pwm: 150 }))

test('first-order step: rise, no overshoot, settles, stable', () => {
  const m = computeStepMetrics(run(t => 2500 * (1 - Math.exp(-t / 2))))
  assert.ok(m.rise !== null && Math.abs(m.rise - 4.4) < 0.4, `rise ${m.rise}`) // 2·ln(9) ≈ 4.39 s
  assert.equal(m.overshoot, 0)
  assert.ok(m.settling !== null && Math.abs(m.settling - 6) < 0.5, `settling ${m.settling}`) // 2·ln(20) ≈ 5.99 s
  assert.equal(m.stability, 'STABLE')
  assert.ok((m.sse ?? 99) < 5)
})

test('underdamped step reports overshoot', () => {
  const m = computeStepMetrics(run(t => 2500 * (1 - Math.exp(-0.5 * t) * Math.cos(2 * t))))
  assert.ok((m.overshoot ?? 0) > 20, `overshoot ${m.overshoot}`)
  assert.equal(m.stability, 'STABLE')
})

test('sustained oscillation is flagged and never settles', () => {
  const m = computeStepMetrics(run(t => 2500 + 400 * Math.sin(2 * t)))
  assert.equal(m.stability, 'OSCILLATING')
  assert.equal(m.settling, null)
})

test('too few samples yields no metrics instead of invented ones', () => {
  const m = computeStepMetrics(run(() => 2500, 1))
  assert.equal(m.rise, null)
  assert.equal(m.samples, 5)
})

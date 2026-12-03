// Run with: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { downsample } from './downsample.ts'
import type { TelemetryPoint } from '../types.ts'

const pts = (n: number, actual: (i: number) => number): TelemetryPoint[] =>
  Array.from({ length: n }, (_, i) => ({ timestamp: i * 250, time: '', target: 2500, actual: actual(i), error: 0, pwm: 150, temperature: 29 }))

test('small windows pass through untouched (same array)', () => {
  const p = pts(100, i => i)
  assert.equal(downsample(p, 'actual', 360), p)
})

test('large windows are bounded, ordered, keep the last sample and every spike', () => {
  const p = pts(2400, i => (i === 1234 ? 9999 : i === 777 ? -50 : 2500))
  const out = downsample(p, 'actual', 360)
  assert.ok(out.length <= 361, `length ${out.length}`)
  assert.ok(out.every((x, i) => i === 0 || x.timestamp > out[i - 1].timestamp), 'timestamps strictly increase')
  assert.equal(out.at(-1), p.at(-1))
  assert.ok(out.some(x => x.actual === 9999) && out.some(x => x.actual === -50), 'spikes preserved')
})

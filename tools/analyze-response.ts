// Response analysis for the Arduino Uno USB log. Save the Serial Monitor output to a file, then:
//   node --experimental-strip-types tools/analyze-response.ts run1.csv
// Each stretch with a constant target is reported as one step. Settling uses a ±2 % band.
import { readFileSync } from 'node:fs'
import { computeStepMetrics } from '../src/lib/metrics.ts'

const BAND = 0.02
const file = process.argv[2]
if (!file) { console.error('usage: node --experimental-strip-types tools/analyze-response.ts <log.csv>'); process.exit(1) }

// Columns: t_ms,mode,target,rpm,error,pwm_pct,temp_c,...  Comment (#) and header lines are skipped.
const rows = readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.slice(Math.max(0, l.search(/\d+,[APM],/))).split(','))
  .filter(f => f.length >= 13 && /^\d+$/.test(f[0]) && /^[APM]$/.test(f[1]))
  .map(f => ({ timestamp: Number(f[0]), mode: f[1], target: Number(f[2]), actual: Number(f[3]), pwm: Number(f[5]), temp: Number(f[6]) }))
if (!rows.length) { console.error('no data rows found'); process.exit(1) }

const segments: (typeof rows)[] = []
for (const row of rows) {
  const last = segments.at(-1)?.at(-1)
  if (!last || last.target !== row.target || last.mode !== row.mode || row.timestamp < last.timestamp) segments.push([row]); else segments.at(-1)!.push(row)
}
console.log(`${rows.length} rows, ${segments.length} segment(s)\n`)
for (const s of segments) {
  const seconds = (s.at(-1)!.timestamp - s[0].timestamp) / 1000
  if (s[0].target === 0 || seconds < 5) continue
  const m = computeStepMetrics(s, BAND)
  const temps = s.map(r => r.temp).filter(Number.isFinite)
  console.log(`mode ${s[0].mode}  target ${s[0].target} rpm  from ${s[0].actual} rpm  (${seconds.toFixed(1)} s, ${m.samples} samples)`)
  console.log(`  rise ${m.rise ?? '-'} s | overshoot ${m.overshoot ?? '-'} % | settling(±2%) ${m.settling ?? 'not settled'} s | steady-state error ${m.sse} rpm | mean abs error ${m.mae} rpm | mean PWM ${m.meanPwm} % | ${m.stability}`)
  // Disturbance rejection: once first inside the band, how far did it leave and how long until it was back for good?
  const inBand = (r: typeof s[number]) => Math.abs(r.target - r.actual) <= r.target * BAND
  const first = s.findIndex(inBand)
  const after = first < 0 ? [] : s.slice(first)
  const outside = after.filter(r => !inBand(r))
  if (outside.length) {
    const worst = Math.max(...after.map(r => Math.abs(r.target - r.actual)))
    console.log(`  after first reaching the band: max deviation ${worst} rpm | left the band at ${((outside[0].timestamp - s[0].timestamp) / 1000).toFixed(1)} s | last outside at ${((outside.at(-1)!.timestamp - s[0].timestamp) / 1000).toFixed(1)} s`)
  }
  if (temps.length) console.log(`  temperature ${Math.min(...temps)} -> ${Math.max(...temps)} C`)
}

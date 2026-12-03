import { supabase } from '../lib/supabase'
import { computeStepMetrics } from '../lib/metrics'
import { demo, demoOps } from './demo'
import { fetchTelemetry, hardwareSource } from './hardware'
import type { Experiment, TelemetryPoint } from '../types'

interface Row { id: string; experiment_name: string; controller_type: Experiment['controller']; kp: number; ki: number; kd: number; target_rpm: number; status: Experiment['status']; start_time: string | null; end_time: string | null; notes: string | null; created_at: string; rise_time_s: number | null; overshoot_pct: number | null; settling_time_s: number | null; steady_state_error_rpm: number | null; mae_rpm: number | null; mean_pwm: number | null; sample_count: number | null; stability: 'STABLE' | 'OSCILLATING' | 'UNSTABLE' | null; finalized_at: string | null }
const COLUMNS = 'id, experiment_name, controller_type, kp, ki, kd, target_rpm, status, start_time, end_time, notes, created_at, rise_time_s, overshoot_pct, settling_time_s, steady_state_error_rpm, mae_rpm, mean_pwm, sample_count, stability, finalized_at'
const n = (v: number | null) => v === null ? null : Number(v)
const toExperiment = (r: Row): Experiment => ({
  id: r.id, name: r.experiment_name, controller: r.controller_type, kp: Number(r.kp), ki: Number(r.ki), kd: Number(r.kd), target: r.target_rpm, status: r.status,
  startTime: r.start_time, endTime: r.end_time, notes: r.notes, createdAt: r.created_at, finalized: !!r.finalized_at,
  metrics: r.sample_count === null ? null : { rise: n(r.rise_time_s), overshoot: n(r.overshoot_pct), settling: n(r.settling_time_s), sse: n(r.steady_state_error_rpm), mae: n(r.mae_rpm), meanPwm: n(r.mean_pwm), stability: r.stability, samples: r.sample_count },
})

// Simulated runs keep their samples in this browser; live runs read telemetry the gateway tagged with the experiment.
const SIM_KEY = 'parksync:demo:experiment-samples'
const simSamples = (): Record<string, TelemetryPoint[]> => { try { return JSON.parse(localStorage.getItem(SIM_KEY) ?? '{}') } catch { return {} } }
export function recordSimulatedSample(experimentId: string, point: TelemetryPoint) {
  const all = simSamples(); (all[experimentId] ??= []).push(point); all[experimentId].splice(0, Math.max(0, all[experimentId].length - 2400))
  try { localStorage.setItem(SIM_KEY, JSON.stringify(all)) } catch { /* in-memory runs only */ }
}
export async function fetchExperimentSamples(experiment: Experiment): Promise<TelemetryPoint[]> {
  if (hardwareSource === 'simulated') return simSamples()[experiment.id] ?? []
  return fetchTelemetry({ experimentId: experiment.id, limit: 5000 })
}

const live = () => hardwareSource === 'live' && supabase
export async function fetchExperiments(): Promise<Experiment[]> {
  if (!live()) return demo.get().experiments
  const { data, error } = await supabase!.from('pid_experiments').select(COLUMNS).order('created_at', { ascending: false })
  if (error) throw new Error(error.message)
  return (data as Row[]).map(toExperiment)
}
export async function createExperiment(input: { name: string; controller: Experiment['controller']; target: number; kp: number; ki: number; kd: number; notes: string }) {
  if (!live()) { demoOps.saveExperiment({ id: crypto.randomUUID(), name: input.name, controller: input.controller, target: input.target, kp: input.kp, ki: input.ki, kd: input.kd, status: 'DRAFT', startTime: null, endTime: null, notes: input.notes || null, metrics: null, finalized: false, createdAt: new Date().toISOString() }); return }
  const { error } = await supabase!.from('pid_experiments').insert({ experiment_name: input.name, controller_type: input.controller, target_rpm: input.target, kp: input.kp, ki: input.ki, kd: input.kd, notes: input.notes || null, status: 'DRAFT' })
  if (error) throw new Error(error.message)
}
async function patch(experiment: Experiment, changes: Partial<Experiment>, row: Record<string, unknown>) {
  if (!live()) return demoOps.saveExperiment({ ...experiment, ...changes })
  const { error } = await supabase!.from('pid_experiments').update(row).eq('id', experiment.id)
  if (error) throw new Error(error.message)
}
export async function startExperiment(experiment: Experiment, all: Experiment[]) {
  if (all.some(e => e.status === 'RUNNING')) throw new Error('Stop the experiment that is already recording first.')
  const now = new Date().toISOString()
  await patch(experiment, { status: 'RUNNING', startTime: now }, { status: 'RUNNING', start_time: now })
}
// Stopping computes provisional metrics from the recorded samples; they become final only when an operator finalizes.
export async function stopExperiment(experiment: Experiment) {
  const now = new Date().toISOString()
  const samples = await fetchExperimentSamples({ ...experiment, endTime: now })
  const m = computeStepMetrics(samples)
  await patch(experiment, { status: 'COMPLETED', endTime: now, metrics: m }, { status: 'COMPLETED', end_time: now, duration_seconds: experiment.startTime ? (Date.parse(now) - Date.parse(experiment.startTime)) / 1000 : null, rise_time_s: m.rise, overshoot_pct: m.overshoot, settling_time_s: m.settling, steady_state_error_rpm: m.sse, mae_rpm: m.mae, mean_pwm: m.meanPwm, sample_count: m.samples, stability: m.stability })
}
export async function finalizeExperiment(experiment: Experiment) {
  if (!experiment.metrics || experiment.metrics.samples < 10) throw new Error('At least 10 recorded samples are needed to finalize results.')
  const now = new Date().toISOString()
  await patch(experiment, { finalized: true }, { finalized_at: now })
}
export async function deleteExperiment(experiment: Experiment) {
  if (experiment.finalized) throw new Error('Finalized results are kept for comparison and cannot be deleted.')
  if (!live()) return demoOps.deleteExperiment(experiment.id)
  const { error } = await supabase!.from('pid_experiments').delete().eq('id', experiment.id)
  if (error) throw new Error(error.message)
}

// PARKSYNC UI kit. Every customer and console page composes these; styles live in src/styles/app.css (.ui-*) and
// reuse the landing tokens (.ps, .ps-btn, .ps-chip, .tone-*). Do not restyle pages ad hoc — extend this file instead.
import { useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, Info, Loader2, WifiOff, X, XCircle } from 'lucide-react'
import { useToasts } from './toast'
import { RESERVATION_STATUS } from '../lib/format'
import type { ReservationStatus } from '../types'

export type Tone = 'ok' | 'busy' | 'held' | 'off' | 'demo' | 'live' | 'sync' | 'connecting' | 'error' | 'restricted' | 'unknown'

export function Button({ variant = 'primary', size = 'md', icon, loading = false, children, className = '', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' | 'subtle'; size?: 'sm' | 'md' | 'lg'; icon?: ReactNode; loading?: boolean }) {
  return <button {...rest} disabled={rest.disabled || loading} aria-busy={loading || undefined} className={`ps-btn ps-btn-${variant} ${size === 'sm' ? 'ps-btn-sm' : size === 'lg' ? 'ps-btn-lg' : ''} ${className}`}>
    {loading ? <Loader2 size={16} className="ui-spin" /> : icon}{children}
  </button>
}

export function Chip({ tone, children, pulse = false }: { tone: Tone; children: ReactNode; pulse?: boolean }) {
  return <span className={`ps-chip tone-${tone} ${pulse ? 'is-pulse' : ''}`}><i />{children}</span>
}
export function ReservationBadge({ status }: { status: ReservationStatus }) { const m = RESERVATION_STATUS[status]; return <Chip tone={m.tone as Tone}>{m.label}</Chip> }

export function PageHeader({ eyebrow, title, body, actions }: { eyebrow: string; title: ReactNode; body?: ReactNode; actions?: ReactNode }) {
  return <header className="ui-page-head"><div><p className="ps-eyebrow">{eyebrow}</p><h1>{title}</h1>{body && <p className="ui-page-body">{body}</p>}</div>{actions && <div className="ui-page-actions">{actions}</div>}</header>
}

export function Card({ title, subtitle, actions, children, className = '', tone }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; tone?: Tone }) {
  return <section className={`ui-card ${tone ? `tone-${tone} has-tone` : ''} ${className}`}>
    {(title || actions) && <header className="ui-card-head"><div>{title && <h2>{title}</h2>}{subtitle && <p>{subtitle}</p>}</div>{actions && <div className="ui-card-actions">{actions}</div>}</header>}
    {children}
  </section>
}

export function Stat({ label, value, unit, tone, hint, icon }: { label: string; value: ReactNode; unit?: string; tone?: Tone; hint?: ReactNode; icon?: ReactNode }) {
  return <div className={`ui-stat ${tone ? `tone-${tone} has-tone` : ''}`}>
    <span className="ui-stat-label">{icon}{label}</span>
    <strong className="ui-stat-value">{value}{unit && <small>{unit}</small>}</strong>
    {hint && <span className="ui-stat-hint">{hint}</span>}
  </div>
}

export function Field({ label, hint, error, children, optional = false }: { label: string; hint?: ReactNode; error?: string | null; children: (id: string) => ReactNode; optional?: boolean }) {
  const id = useId()
  return <div className={`ui-field ${error ? 'has-error' : ''}`}>
    <label htmlFor={id}>{label}{optional && <span className="ui-optional">Optional</span>}</label>
    {children(id)}
    {error ? <span className="ui-field-error" role="alert">{error}</span> : hint && <span className="ui-field-hint">{hint}</span>}
  </div>
}

export function Segmented<T extends string>({ label, options, value, onChange }: { label: string; options: readonly (readonly [T, string])[]; value: T; onChange: (v: T) => void }) {
  return <div className="ps-seg" role="group" aria-label={label}>{options.map(([v, text]) => <button key={v} type="button" aria-pressed={value === v} onClick={() => onChange(v)}>{text}</button>)}</div>
}

export function EmptyState({ icon, title, body, action }: { icon?: ReactNode; title: string; body?: ReactNode; action?: ReactNode }) {
  return <div className="ui-empty">{icon && <span className="ui-empty-icon">{icon}</span>}<strong>{title}</strong>{body && <p>{body}</p>}{action}</div>
}

const NOTICE_ICON = { info: Info, success: CheckCircle2, warning: AlertTriangle, error: XCircle, offline: WifiOff }
export function Notice({ tone = 'info', title, children, action }: { tone?: keyof typeof NOTICE_ICON; title?: string; children?: ReactNode; action?: ReactNode }) {
  const Icon = NOTICE_ICON[tone]
  return <div className={`ui-notice is-${tone}`} role={tone === 'error' ? 'alert' : 'status'}><Icon size={18} aria-hidden="true" /><div>{title && <strong>{title}</strong>}{children && <span>{children}</span>}</div>{action}</div>
}

export function Loading({ label = 'Loading…' }: { label?: string }) { return <div className="ui-loading" role="status"><Loader2 size={18} className="ui-spin" />{label}</div> }

// Native <dialog>: focus trap, Escape and inert background come from the platform.
export function Dialog({ open, title, children, onClose, footer }: { open: boolean; title: string; children: ReactNode; onClose: () => void; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { const d = ref.current; if (!d) return; if (open && !d.open) d.showModal(); if (!open && d.open) d.close() }, [open])
  return <dialog ref={ref} className="ui-dialog" onClose={onClose} onCancel={e => { e.preventDefault(); onClose() }}>
    <header><h2>{title}</h2><button type="button" className="ui-icon-btn" aria-label="Close" onClick={onClose}><X size={18} /></button></header>
    <div className="ui-dialog-body">{children}</div>
    {footer && <footer>{footer}</footer>}
  </dialog>
}
export function ConfirmDialog({ open, title, body, confirmLabel, danger = false, busy = false, onConfirm, onClose }: { open: boolean; title: string; body: ReactNode; confirmLabel: string; danger?: boolean; busy?: boolean; onConfirm: () => void; onClose: () => void }) {
  return <Dialog open={open} title={title} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>Keep as is</Button><Button variant={danger ? 'danger' : 'primary'} loading={busy} onClick={onConfirm}>{confirmLabel}</Button></>}><div>{body}</div></Dialog>
}

export function Toaster() {
  const toasts = useToasts()
  return <div className="ui-toasts" aria-live="polite">{toasts.map(t => <div key={t.id} className={`ui-toast is-${t.tone}`}>{t.tone === 'error' ? <XCircle size={16} /> : t.tone === 'warning' ? <AlertTriangle size={16} /> : t.tone === 'success' ? <CheckCircle2 size={16} /> : <Info size={16} />}{t.message}</div>)}</div>
}

// Recharts theme so every chart in the app reads as one system.
export const chartTheme = {
  grid: 'rgba(190, 170, 255, .09)',
  axis: { fill: '#8a84a0', fontSize: 11 },
  tooltip: { contentStyle: { background: '#141021', border: '1px solid rgba(190, 170, 255, .22)', borderRadius: 12, color: '#f3f0fb', fontSize: 12 }, labelStyle: { color: '#a49eb6' } },
  colors: { target: '#f4b350', actual: '#a78bfa', error: '#f2607a', pwm: '#5eead4', temperature: '#fb923c' },
}

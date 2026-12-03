// Operator console shell. Loaded lazily so customers never download the console or its charts.
import { useState, type ReactNode } from 'react'
import { Activity, BarChart3, CalendarClock, Cpu, DoorOpen, Fan, LayoutDashboard, LogOut, Menu, ParkingSquare, ScrollText, Settings, X } from 'lucide-react'
import { BrandMark } from '../Landing'
import { navigate } from '../hooks/useRoute'
import { signOut } from '../services/auth'
import { hardwareSource } from '../services/hardware'
import { Chip } from '../ui'
import { notify } from '../ui/toast'
import { CONSOLE_SECTIONS, type ConsoleContext, type ConsoleSection } from './context'
import Overview from './sections/Overview'
import Parking from './sections/Parking'
import Reservations from './sections/Reservations'
import Access from './sections/Access'
import Iot from './sections/Iot'
import Ventilation from './sections/Ventilation'
import Analytics from './sections/Analytics'
import Logs from './sections/Logs'
import SettingsSection from './sections/Settings'

const ICONS: Record<ConsoleSection, typeof Activity> = { overview: LayoutDashboard, parking: ParkingSquare, reservations: CalendarClock, access: DoorOpen, iot: Cpu, ventilation: Fan, analytics: BarChart3, logs: ScrollText, settings: Settings }
const VIEWS: Record<ConsoleSection, (ctx: ConsoleContext) => ReactNode> = {
  overview: ctx => <Overview ctx={ctx} />, parking: ctx => <Parking ctx={ctx} />, reservations: ctx => <Reservations ctx={ctx} />, access: ctx => <Access ctx={ctx} />,
  iot: ctx => <Iot ctx={ctx} />, ventilation: ctx => <Ventilation ctx={ctx} />, analytics: ctx => <Analytics ctx={ctx} />, logs: ctx => <Logs ctx={ctx} />, settings: ctx => <SettingsSection ctx={ctx} />,
}

export default function ConsoleApp({ section, ctx }: { section: string | undefined; ctx: Omit<ConsoleContext, 'go'> }) {
  const [open, setOpen] = useState(false)
  const current = (CONSOLE_SECTIONS.find(s => s.id === section)?.id ?? 'overview') as ConsoleSection
  const full: ConsoleContext = { ...ctx, go: s => navigate(`/console/${s}`) }
  const groups = [...new Set(CONSOLE_SECTIONS.map(s => s.group))]
  const initials = ctx.session.email.slice(0, 2).toUpperCase()
  const leave = async () => { await signOut(); notify('Signed out of the operator console.', 'info'); navigate('/') }
  return <div className={`ps cx ${open ? 'is-open' : ''}`}>
    <a className="ps-skip" href="#cx-main">Skip to content</a>
    <aside className="cx-side" aria-label="Console navigation">
      <div className="ui-row"><a className="ps-brand" href="#/" aria-label="PARKSYNC public site"><BrandMark /><span>PARK<b>SYNC</b></span></a><span className="ui-spacer" /><button className="ui-icon-btn cx-menu" aria-label="Close menu" onClick={() => setOpen(false)}><X size={18} /></button></div>
      <p className="cx-scope">Operations console</p>
      <nav className="cx-nav">{groups.map(group => <div key={group}>
        <p className="cx-nav-group">{group}</p>
        {CONSOLE_SECTIONS.filter(s => s.group === group).map(s => { const Icon = ICONS[s.id]; return <a key={s.id} href={`#/console/${s.id}`} aria-current={current === s.id ? 'page' : undefined} onClick={() => setOpen(false)}><Icon size={18} />{s.label}</a> })}
      </div>)}</nav>
      <div className="cx-side-foot">
        <div className="cx-user"><span className="cx-avatar" aria-hidden="true">{initials}</span><div><strong>{ctx.session.email}</strong><span>{ctx.session.demo ? 'Demo operator' : 'Administrator'}</span></div><button className="ui-icon-btn" aria-label="Sign out" title="Sign out" onClick={() => void leave()}><LogOut size={16} /></button></div>
      </div>
    </aside>
    <div className="cx-scrim" onClick={() => setOpen(false)} />
    <div className="cx-main">
      <header className="cx-top">
        <button className="ui-icon-btn cx-menu" aria-label="Open menu" aria-expanded={open} onClick={() => setOpen(true)}><Menu size={20} /></button>
        <span className="cx-top-title">{CONSOLE_SECTIONS.find(s => s.id === current)?.label}</span>
        <span className="ui-spacer" />
        <Chip tone={ctx.feed.tone} pulse={ctx.feed.tone === 'live'}>Parking · {ctx.feed.chip}</Chip>
        <Chip tone={hardwareSource === 'live' ? 'live' : 'held'}>{hardwareSource === 'live' ? 'Hardware data' : 'Simulated hardware'}</Chip>
      </header>
      <main id="cx-main" className="cx-body">{VIEWS[current](full)}</main>
    </div>
  </div>
}

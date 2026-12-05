import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import {
  Activity, ArrowDown, ArrowRight, BarChart3, Bell, Check, CircleDot, Cpu, Fan, Gauge, KeyRound, Lock, Menu,
  ParkingSquare, QrCode, Search, Settings, Thermometer, Ticket, Wifi, X,
} from 'lucide-react'
import { useDemoTelemetry } from './hooks/useDemoTelemetry'
import type { RealtimeState } from './hooks/useSupabaseParking'
import type { ParkingSlot, SlotStatus } from './types'
import pkg from '../package.json'
import { navigate } from './hooks/useRoute'
import './landing.css'

export type Target = 'home' | 'availability' | 'reserve' | 'lookup' | 'about'
export type BackendStatus = 'demo' | 'connecting' | 'connected' | 'error'
type FeedTone = 'live' | 'sync' | 'demo' | 'connecting' | 'error'
export interface Feed { tone: FeedTone; chip: string; detail: string; syncedLabel: string }

export const STATUS: Record<SlotStatus, { label: string; tone: string; icon: typeof Check }> = {
  AVAILABLE: { label: 'Available', tone: 'ok', icon: Check },
  OCCUPIED: { label: 'Occupied', tone: 'busy', icon: CircleDot },
  RESERVED: { label: 'Reserved', tone: 'held', icon: Ticket },
  UNAVAILABLE: { label: 'Offline', tone: 'off', icon: Lock },
}
const DEMO_GAINS = { kp: 0.0015, ki: 0.00005, kd: 0 }

export function summarize(slots: ParkingSlot[]) {
  const count = (status: SlotStatus) => slots.filter(slot => slot.status === status).length
  const available = count('AVAILABLE'), occupied = count('OCCUPIED'), reserved = count('RESERVED'), offline = count('UNAVAILABLE')
  const inService = slots.length - offline
  // Physical occupancy: sensor-detected vehicles over in-service spaces. Reservations are counted separately.
  return { total: slots.length, available, occupied, reserved, offline, inService, occupancy: inService ? Math.round(occupied / inService * 100) : null }
}

export function describeFeed(status: BackendStatus, realtime: RealtimeState, syncedAt: Date | null): Feed {
  const syncedLabel = syncedAt ? syncedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'
  if (status === 'demo') return { tone: 'demo', chip: 'Demo mode', detail: 'Simulated data. Supabase is not configured, so nothing here is live.', syncedLabel: 'Simulated' }
  if (status === 'connecting') return { tone: 'connecting', chip: 'Connecting', detail: 'Connecting to the parking service…', syncedLabel }
  if (status === 'error') return { tone: 'error', chip: 'Offline', detail: 'Live parking data is unavailable. Figures are hidden rather than shown out of date.', syncedLabel }
  if (realtime === 'live') return { tone: 'live', chip: 'Live', detail: `Realtime updates on · synced ${syncedLabel}`, syncedLabel }
  return { tone: 'sync', chip: realtime === 'lost' ? 'Delayed' : 'Synced', detail: `Last synced ${syncedLabel} · realtime ${realtime === 'lost' ? 'reconnecting' : 'connecting'}`, syncedLabel }
}

export function useReducedMotion() {
  const query = '(prefers-reduced-motion: reduce)'
  const [reduce, setReduce] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
  useEffect(() => { const mq = window.matchMedia(query); const on = () => setReduce(mq.matches); mq.addEventListener('change', on); return () => mq.removeEventListener('change', on) }, [])
  return reduce
}

function useInView<T extends Element>(ref: RefObject<T | null>, rootMargin = '0px', initial = false) {
  const [inView, setInView] = useState(initial)
  useEffect(() => {
    const el = ref.current
    if (!el || !('IntersectionObserver' in window)) { setInView(true); return }
    const io = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { rootMargin })
    io.observe(el); return () => io.disconnect()
  }, [ref, rootMargin])
  return inView
}

function useAnimatedNumber(value: number, reduce: boolean) {
  const [shown, setShown] = useState(value)
  const current = useRef(value)
  useEffect(() => {
    if (reduce || current.current === value) { current.current = value; setShown(value); return }
    const from = current.current, start = performance.now()
    let raf = 0
    const tick = (now: number) => { const p = Math.min(1, (now - start) / 650); current.current = from + (value - from) * (1 - Math.pow(1 - p, 3)); setShown(current.current); if (p < 1) raf = requestAnimationFrame(tick) }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [value, reduce])
  return Math.round(shown)
}
export function Num({ value, reduce }: { value: number; reduce: boolean }) { return <>{useAnimatedNumber(value, reduce)}</> }

export default function Landing({ slots, backendStatus, realtime, syncedAt, onNavigate, onLogin, loginLabel = 'Login' }: { slots: ParkingSlot[]; backendStatus: BackendStatus; realtime: RealtimeState; syncedAt: Date | null; onNavigate: (view: Target) => void; onLogin: () => void; loginLabel?: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const reduce = useReducedMotion()
  const ready = backendStatus === 'demo' || backendStatus === 'connected'
  // Until Supabase answers, App still holds local demo slots; never present those as the live facility.
  const liveSlots = ready ? slots : []
  const summary = summarize(liveSlots)
  const feed = describeFeed(backendStatus, realtime, syncedAt)
  const [active, setActive] = useState('ps-home')

  const go = (view: Target) => { onNavigate(view); window.scrollTo(0, 0) }
  const login = () => { onLogin(); window.scrollTo(0, 0) }
  const toConsole = () => navigate('/console')
  const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })

  useEffect(() => {
    const items = rootRef.current?.querySelectorAll<HTMLElement>('[data-reveal]') ?? []
    if (reduce || !('IntersectionObserver' in window)) { items.forEach(el => el.classList.add('is-in')); return }
    const io = new IntersectionObserver(entries => entries.forEach(entry => { if (entry.isIntersecting) { entry.target.classList.add('is-in'); io.unobserve(entry.target) } }), { rootMargin: '0px 0px -8% 0px' })
    items.forEach(el => io.observe(el)); return () => io.disconnect()
  }, [reduce])

  useEffect(() => {
    if (!('IntersectionObserver' in window)) return
    const io = new IntersectionObserver(entries => entries.forEach(entry => { if (entry.isIntersecting) setActive(entry.target.id) }), { rootMargin: '-40% 0px -55% 0px' })
    ;['ps-home', 'ps-how', 'ps-features', 'ps-about'].forEach(id => { const el = document.getElementById(id); if (el) io.observe(el) })
    return () => io.disconnect()
  }, [])

  return <div className="ps" ref={rootRef}>
    <a className="ps-skip" href="#ps-main">Skip to content</a>
    <LandingNav active={active} feed={feed} onSection={scrollTo} onLive={() => go('availability')} onLookup={() => go('lookup')} onLogin={login} loginLabel={loginLabel} onStart={() => go('reserve')} />
    <main id="ps-main">
      <Hero slots={liveSlots} summary={summary} feed={feed} ready={ready} reduce={reduce} onReserve={() => go('reserve')} onExplore={() => scrollTo('ps-live')} onLive={() => go('availability')} />
      <LiveTwin slots={liveSlots} feed={feed} ready={ready} onReserve={slotId => slotId ? navigate(`/reserve?slot=${slotId}`) : go('reserve')} onExplore={() => go('availability')} />
      <HowItWorks />
      <Features slots={liveSlots} ready={ready} feed={feed} onMap={() => scrollTo('ps-live')} onVent={() => scrollTo('ps-ventilation')} onAdmin={toConsole} />
      <Ventilation reduce={reduce} onLogin={toConsole} />
      <SystemStatus feed={feed} realtime={realtime} />
      <About onAbout={() => go('about')} />
    </main>
    <LandingFooter feed={feed} onSection={scrollTo} onNavigate={go} />
  </div>
}

// `current` names the portal view being shown (outside the landing); `active` is the landing section in view.
export function LandingNav({ active, current, feed, onSection, onLive, onLookup, onLogin, onStart, loginLabel = 'Login' }: { active: string; current?: string; loginLabel?: string; feed: Feed; onSection: (id: string) => void; onLive: () => void; onLookup: () => void; onLogin: () => void; onStart: () => void }) {
  const [scrolled, setScrolled] = useState(false)
  const [open, setOpen] = useState(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { const on = () => setScrolled(window.scrollY > 24); on(); window.addEventListener('scroll', on, { passive: true }); return () => window.removeEventListener('scroll', on) }, [])
  useEffect(() => { if (!open) return; const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); toggleRef.current?.focus() } }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey) }, [open])
  const links = [['ps-home', 'Home'], ['ps-features', 'Features'], ['ps-how', 'How it works'], ['ps-about', 'About']]
  const pick = (fn: () => void) => () => { setOpen(false); toggleRef.current?.focus(); fn() }
  const sectionCurrent = (id: string) => !current && active === id ? 'location' as const : undefined
  const pageCurrent = (view: string) => current === view ? 'page' as const : undefined
  return <header className={`ps-nav ${scrolled || open ? 'is-solid' : ''}`}>
    <div className="ps-wrap ps-nav-inner">
      <button className="ps-brand" onClick={pick(() => onSection('ps-home'))} aria-label="PARKSYNC home"><BrandMark /><span>PARK<b>SYNC</b></span></button>
      <nav className="ps-nav-links" aria-label="Primary">
        {links.map(([id, label]) => <button key={id} aria-current={sectionCurrent(id)} onClick={() => onSection(id)}>{label}</button>)}
        <button aria-current={pageCurrent('availability')} onClick={onLive}>Live parking</button>
        <button aria-current={pageCurrent('lookup')} onClick={onLookup}>My reservation</button>
      </nav>
      <div className="ps-nav-actions">
        <span className={`ps-chip tone-${feed.tone}`}><i />{feed.chip}</span>
        <button className="ps-nav-login" aria-current={pageCurrent('login')} onClick={onLogin}>{loginLabel}</button>
        <button className="ps-btn ps-btn-primary ps-btn-sm" onClick={onStart}>Get started</button>
        <button ref={toggleRef} className="ps-nav-toggle" aria-expanded={open} aria-controls="ps-mobile-menu" aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen(value => !value)}>{open ? <X size={20} /> : <Menu size={20} />}</button>
      </div>
    </div>
    <div id="ps-mobile-menu" className="ps-mobile-menu" hidden={!open}>
      {links.map(([id, label]) => <button key={id} aria-current={sectionCurrent(id)} onClick={pick(() => onSection(id))}>{label}</button>)}
      <button aria-current={pageCurrent('availability')} onClick={pick(onLive)}>Live parking</button>
      <button aria-current={pageCurrent('lookup')} onClick={pick(onLookup)}>My reservation</button>
      <button aria-current={pageCurrent('login')} onClick={pick(onLogin)}>{loginLabel}</button>
      <button className="ps-btn ps-btn-primary" onClick={pick(onStart)}>Get started <ArrowRight size={16} /></button>
    </div>
  </header>
}

export function BrandMark() { return <span className="ps-mark" aria-hidden="true"><i /><i /><i /></span> }

function Hero({ slots, summary, feed, ready, reduce, onReserve, onExplore, onLive }: { slots: ParkingSlot[]; summary: ReturnType<typeof summarize>; feed: Feed; ready: boolean; reduce: boolean; onReserve: () => void; onExplore: () => void; onLive: () => void }) {
  const heroRef = useRef<HTMLElement>(null)
  const sceneRef = useRef<HTMLDivElement>(null)
  const inView = useInView(heroRef, '0px', true)
  useEffect(() => {
    const hero = heroRef.current, scene = sceneRef.current
    if (reduce || !hero || !scene || !window.matchMedia('(pointer: fine)').matches) return
    let raf = 0
    const onMove = (e: PointerEvent) => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { const r = hero.getBoundingClientRect(); scene.style.setProperty('--px', ((e.clientX - r.left) / r.width - 0.5).toFixed(3)); scene.style.setProperty('--py', ((e.clientY - r.top) / r.height - 0.5).toFixed(3)) }) }
    const onLeave = () => { scene.style.setProperty('--px', '0'); scene.style.setProperty('--py', '0') }
    hero.addEventListener('pointermove', onMove); hero.addEventListener('pointerleave', onLeave)
    return () => { cancelAnimationFrame(raf); hero.removeEventListener('pointermove', onMove); hero.removeEventListener('pointerleave', onLeave) }
  }, [reduce])
  return <section className={`ps-hero ${inView ? '' : 'is-paused'}`} id="ps-home" ref={heroRef} aria-labelledby="ps-hero-title">
    <div className="ps-hero-atmos" aria-hidden="true" />
    <div className="ps-hero-scene" aria-hidden="true"><FacilityScene slots={slots} sceneRef={sceneRef} /></div>
    <div className="ps-wrap ps-hero-grid">
      <div className="ps-hero-copy">
        <p className="ps-eyebrow">Smart parking. Smarter solutions.</p>
        <h1 id="ps-hero-title">PARKING,<br /><span>WITHOUT THE UNCERTAINTY.</span></h1>
        <p className="ps-hero-lede">Find your space. Reserve ahead. Arrive with confidence.</p>
        <p className="ps-hero-sub">Powered by intelligent sensors and real-time parking technology.</p>
        <div className="ps-cta-row">
          <button className="ps-btn ps-btn-primary ps-btn-lg" onClick={onReserve}>Reserve a spot <ArrowRight size={17} /></button>
          <button className="ps-btn ps-btn-ghost ps-btn-lg" onClick={onExplore}>Explore PARKSYNC <ArrowDown size={16} /></button>
        </div>
      </div>
      <LivePanel summary={summary} feed={feed} ready={ready} reduce={reduce} onLive={onLive} />
    </div>
  </section>
}

function FacilityScene({ slots, sceneRef }: { slots: ParkingSlot[]; sceneRef: RefObject<HTMLDivElement | null> }) {
  const north = slots.filter(slot => slot.zone === 'North')
  const south = slots.filter(slot => slot.zone !== 'North')
  // shortcut: the hero shows up to 4 bays per row; larger facilities still count fully in the panel and twin, add rows if the lot grows past 8.
  const cols = Math.min(4, Math.max(2, north.length, south.length))
  const beacon = slots.find(slot => slot.status === 'AVAILABLE')?.id
  const row = (items: ParkingSlot[], side: 'north' | 'south') => <div className={`hs-row hs-row-${side}`}>
    {Array.from({ length: cols }, (_, i) => items[i]).map((slot, i) => <SceneBay key={slot?.id ?? `${side}-${i}`} slot={slot} paint={i + (side === 'south' ? 1 : 0)} beacon={slot?.id === beacon} />)}
  </div>
  return <div className="hs" ref={sceneRef} style={{ '--cols': cols } as CSSProperties}>
    <div className="hs-world">
      <div className="hs-floor"><i className="hs-pool hs-pool-a" /><i className="hs-pool hs-pool-b" /></div>
      <div className="hs-wall hs-wall-back"><span className="hs-sign"><BrandMark />PARKSYNC</span><span className="hs-led" /><span className="hs-wall-panels" /></div>
      <div className="hs-wall hs-wall-right"><span className="hs-led" /><span className="hs-exit">EXIT</span></div>
      {row(north, 'north')}
      <div className="hs-lane"><span className="hs-lane-line" /><span className="hs-chevrons"><i /><i /><i /></span></div>
      {row(south, 'south')}
      <div className="hs-gate"><span className="hs-gate-post" /><span className="hs-gate-arm" /><span className="hs-gate-sign"><span><b>ENTRY</b>QR · PIN</span></span></div>
    </div>
  </div>
}

function SceneBay({ slot, paint, beacon }: { slot?: ParkingSlot; paint: number; beacon: boolean }) {
  const tone = slot ? STATUS[slot.status].tone : 'unknown'
  return <div className={`hs-bay tone-${tone}`}>
    <span className="hs-bay-glow" />
    <span className="hs-bay-light" />
    {slot && <span className="hs-bay-code">{slot.id}</span>}
    {slot?.status === 'RESERVED' && <span className="hs-bay-word">RESERVED</span>}
    {slot?.status === 'UNAVAILABLE' && <span className="hs-bay-word">OFFLINE</span>}
    {slot?.status === 'OCCUPIED' && <Car paint={paint} />}
    {beacon && slot && <span className="hs-beacon"><span className="hs-beacon-card"><i />{slot.id} · OPEN NOW</span><span className="hs-beacon-beam" /></span>}
  </div>
}

function Car({ paint }: { paint: number }) {
  return <span className={`hs-car paint-${paint % 3}`}><i className="c-shadow" /><i className="c-side s1" /><i className="c-side s2" /><i className="c-side s3" /><i className="c-body" /><i className="c-glass" /><i className="c-roof" /><i className="c-lights" /></span>
}

function LivePanel({ summary, feed, ready, reduce, onLive }: { summary: ReturnType<typeof summarize>; feed: Feed; ready: boolean; reduce: boolean; onLive: () => void }) {
  const { total, available, occupied, reserved, offline, occupancy } = summary
  const pct = (n: number) => `${total ? n / total * 100 : 0}%`
  return <aside className={`ps-panel tone-${feed.tone}`} aria-labelledby="ps-panel-title">
    <div className="ps-panel-head">
      <div><p className="ps-kicker">Live facility</p><h2 id="ps-panel-title">Parking right now</h2></div>
      <span className={`ps-chip tone-${feed.tone}`} role="status"><i />{feed.chip}</span>
    </div>
    {!ready ? <div className="ps-panel-blank"><strong>—</strong><span>{feed.tone === 'connecting' ? 'Waiting for the parking service.' : 'No current figures to show.'}</span></div>
      : total === 0 ? <div className="ps-panel-blank"><strong>0</strong><span>No parking spaces are configured yet.</span></div>
      : <>
        <div className="ps-panel-hero"><strong className="ps-num"><Num value={available} reduce={reduce} /></strong><span>of {total} spaces<br />{feed.tone === 'sync' ? `available at ${feed.syncedLabel}` : 'available now'}</span></div>
        <div className="ps-meter" role="img" aria-label={`${occupied} occupied, ${reserved} reserved, ${available} available${offline ? `, ${offline} offline` : ''}`}>
          <i className="busy" style={{ width: pct(occupied) }} /><i className="held" style={{ width: pct(reserved) }} /><i className="ok" style={{ width: pct(available) }} /><i className="off" style={{ width: pct(offline) }} />
        </div>
        <dl className="ps-panel-stats">
          <div><dt>Total</dt><dd><Num value={total} reduce={reduce} /></dd></div>
          <div className="busy"><dt>Occupied</dt><dd><Num value={occupied} reduce={reduce} /></dd></div>
          <div className="held"><dt>Reserved</dt><dd><Num value={reserved} reduce={reduce} /></dd></div>
          <div className="violet"><dt>Occupancy</dt><dd>{occupancy === null ? '—' : <><Num value={occupancy} reduce={reduce} />%</>}</dd></div>
        </dl>
        <p className="ps-panel-note">Occupancy counts physically occupied spaces{offline ? ` across ${summary.inService} in-service spaces` : ''}. Reservations are held separately.</p>
      </>}
    <div className="ps-panel-foot"><p>{feed.detail}</p><button onClick={onLive}>View live parking <ArrowRight size={14} /></button></div>
  </aside>
}

function SectionHead({ eyebrow, title, body, children }: { eyebrow: string; title: ReactNode; body?: string; children?: ReactNode }) {
  return <div className="ps-head" data-reveal><div><p className="ps-eyebrow">{eyebrow}</p><h2>{title}</h2>{body && <p className="ps-head-body">{body}</p>}</div>{children}</div>
}

function LiveTwin({ slots, feed, ready, onReserve, onExplore }: { slots: ParkingSlot[]; feed: Feed; ready: boolean; onReserve: (slotId?: string) => void; onExplore: () => void }) {
  return <section className="ps-section ps-live" id="ps-live" aria-labelledby="ps-live-title">
    <div className="ps-wrap">
      <SectionHead eyebrow="Live parking · digital twin" title={<span id="ps-live-title">Know the lot before you go.</span>} body="Every bay below comes from the same parking feed the reservation flow and operator console use. Hover or tap a space to inspect it.">
        <button className="ps-link" onClick={onExplore}>Explore live parking <ArrowRight size={15} /></button>
      </SectionHead>
      <Twin slots={slots} feed={feed} ready={ready} onReserve={onReserve} reveal />
    </div>
  </section>
}

// The facility map shared by the landing preview and the Live Parking page. `match` dims slots a filter excludes.
export function Twin({ slots, feed, ready, onReserve, match, reveal = false, showChip = true }: { slots: ParkingSlot[]; feed: Feed; ready: boolean; onReserve: (slotId?: string) => void; match?: (slot: ParkingSlot) => boolean; reveal?: boolean; showChip?: boolean }) {
  const [mode, setMode] = useState<'3d' | '2d'>(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches ? '2d' : '3d')
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [hoverId, setHoverId] = useState<string | undefined>()
  const visible = match ? slots.filter(match) : slots
  const north = slots.filter(slot => slot.zone === 'North'), south = slots.filter(slot => slot.zone !== 'North')
  const selected = visible.find(slot => slot.id === selectedId) ?? visible.find(slot => slot.status === 'AVAILABLE') ?? visible[0]
  const shown = visible.find(slot => slot.id === hoverId) ?? selected
  const bay = (slot: ParkingSlot, i: number) => { const meta = STATUS[slot.status]; const Icon = meta.icon; const muted = !visible.includes(slot); return <button key={slot.id} type="button" disabled={muted} className={`tw-bay tone-${meta.tone} ${slot.id === selected?.id ? 'is-selected' : ''} ${muted ? 'is-muted' : ''}`} aria-pressed={slot.id === selected?.id} aria-label={`Slot ${slot.id}, ${meta.label}${muted ? ', hidden by filter' : ''}`} onClick={() => setSelectedId(slot.id)} onPointerEnter={() => setHoverId(slot.id)} onPointerLeave={() => setHoverId(undefined)} onFocus={() => setHoverId(slot.id)} onBlur={() => setHoverId(undefined)}>
    <span className="tw-bay-code">{slot.id}</span>{slot.status === 'OCCUPIED' ? <Car paint={i} /> : <Icon size={22} className="tw-bay-icon" />}<span className="tw-bay-state">{meta.label}</span>
  </button> }
  return <div className="ps-twin" data-reveal={reveal || undefined}>
        <div className="tw-stage">
          <div className="tw-toolbar">
            <div className="tw-toggle" role="group" aria-label="Map view">{(['3d', '2d'] as const).map(value => <button key={value} aria-pressed={mode === value} onClick={() => setMode(value)}>{value.toUpperCase()}</button>)}</div>
            <ul className="tw-legend" aria-label="Legend">{(Object.keys(STATUS) as SlotStatus[]).map(status => <li key={status} className={`tone-${STATUS[status].tone}`}><i />{STATUS[status].label}</li>)}</ul>
            {showChip && <span className={`ps-chip tone-${feed.tone}`}><i />{feed.chip}</span>}
          </div>
          {!ready ? <div className="tw-empty"><Wifi size={22} /><strong>{feed.tone === 'connecting' ? 'Connecting to live parking…' : 'Live slot data is unavailable right now.'}</strong><span>{feed.tone === 'connecting' ? 'Spaces appear as soon as the parking service responds.' : 'The map stays empty instead of showing outdated spaces.'}</span></div>
            : slots.length === 0 ? <div className="tw-empty"><ParkingSquare size={22} /><strong>No parking spaces are configured yet.</strong></div>
            : <div className={`tw-viewport is-${mode}`}>
              {visible.length === 0 && <p className="tw-nomatch" role="status">No spaces match this filter.</p>}
              <div className="tw-plane">
                <p className="tw-zone">North row</p>
                {north.length > 0 && <div className="tw-row">{north.map(bay)}</div>}
                <div className="tw-lane"><b className="tw-entry">Entry · QR / PIN</b><span className="tw-arrows" aria-hidden="true"><i /><i /><i /></span><b className="tw-exit">Exit</b></div>
                {south.length > 0 && <div className="tw-row tw-row-south">{south.map((slot, i) => bay(slot, i + 1))}</div>}
                <p className="tw-zone">South row</p>
              </div>
            </div>}
        </div>
        <aside className={`tw-detail ${shown ? `tone-${STATUS[shown.status].tone}` : ''}`} aria-label="Space details">
          {shown ? <>
            <p className="ps-kicker">{hoverId ? 'Inspecting' : 'Selected space'}</p>
            <h3>Slot {shown.id}</h3>
            <span className={`tw-badge tone-${STATUS[shown.status].tone}`}><i />{STATUS[shown.status].label}</span>
            <dl>
              <div><dt>Sensor</dt><dd>{shown.status === 'UNAVAILABLE' ? '—' : shown.sensorState === 'VEHICLE_DETECTED' ? 'Vehicle detected' : 'Clear'}</dd></div>
              <div><dt>Reservation</dt><dd>{shown.status === 'RESERVED' ? 'Held for arrival' : shown.status === 'AVAILABLE' ? 'None' : '—'}</dd></div>
              <div><dt>Zone</dt><dd>{shown.zone} row</dd></div>
              <div><dt>Last change</dt><dd>{shown.updatedAt}</dd></div>
            </dl>
            {shown.status === 'AVAILABLE' ? <button className="ps-btn ps-btn-primary" onClick={() => onReserve(shown.id)}>Reserve {shown.id} <ArrowRight size={16} /></button>
              : <p className="tw-note">{shown.status === 'UNAVAILABLE' ? 'This space is out of service.' : 'This space cannot be booked right now.'}</p>}
          </> : <p className="tw-note">{ready && slots.length ? 'No space matches the current filter.' : 'Space details appear here once parking data loads.'}</p>}
        </aside>
      </div>
}

function HowItWorks() {
  const steps = [
    { n: '01', title: 'Find', body: 'Check real-time parking availability before you leave.', icon: Search },
    { n: '02', title: 'Reserve', body: 'Select a parking space and your reservation time.', icon: Ticket },
    { n: '03', title: 'Verify', body: 'Confirm your reservation at the entrance with your QR code or PIN.', icon: QrCode },
    { n: '04', title: 'Park', body: 'Drive in and park with confidence. Your space is waiting.', icon: ParkingSquare },
  ]
  return <section className="ps-section ps-how" id="ps-how" aria-labelledby="ps-how-title">
    <div className="ps-wrap">
      <SectionHead eyebrow="How PARKSYNC works" title={<span id="ps-how-title">Four steps. One certain arrival.</span>} />
      <ol className="ps-steps">{steps.map(({ n, title, body, icon: Icon }, i) => <li key={n} className="ps-step" data-reveal style={{ '--d': `${i * 90}ms` } as CSSProperties}>
        <span className="ps-step-node"><Icon size={19} /></span>
        <span className="ps-step-num">{n}</span>
        <h3>{title}</h3>
        <p>{body}</p>
      </li>)}</ol>
    </div>
  </section>
}

function Features({ slots, ready, feed, onMap, onVent, onAdmin }: { slots: ParkingSlot[]; ready: boolean; feed: Feed; onMap: () => void; onVent: () => void; onAdmin: () => void }) {
  const list: { n: string; title: string; body: string; icon: typeof Check; action?: [string, () => void] }[] = [
    { n: '03', title: 'Digital parking map', body: 'A visual layout of every bay and its current status.', icon: ParkingSquare, action: ['See the map', onMap] },
    { n: '04', title: 'Smart ventilation', body: 'Temperature monitoring with automatic, PID-controlled fan speed.', icon: Fan, action: ['How it works', onVent] },
    { n: '05', title: 'Intelligent monitoring', body: 'Sensors, gate and fan health observed from one place.', icon: Gauge },
    { n: '06', title: 'Data & analytics', body: 'Utilization history and controller performance, ready to export.', icon: BarChart3 },
    { n: '07', title: 'Smart notifications', body: 'Booking confirmations and system alerts when they matter.', icon: Bell },
    { n: '08', title: 'Admin control', body: 'Spaces, reservations, gate and fan settings in one console.', icon: Settings, action: ['Operator login', onAdmin] },
  ]
  return <section className="ps-section ps-features" id="ps-features" aria-labelledby="ps-features-title">
    <div className="ps-wrap">
      <SectionHead eyebrow="More than just parking" title={<span id="ps-features-title">One system, from sensor to space.</span>} body="PARKSYNC connects the bay, the gate, the air and the people who run them." />
      <div className="ps-feat-lead">
        <article className="ps-feat-big ps-feat-rt" data-reveal>
          <span className="ps-feat-n">01</span>
          <Activity size={22} className="ps-feat-icon" />
          <h3>Real-time parking</h3>
          <p>Sensors detect each vehicle and update availability the moment it changes.</p>
          <ul className="ps-pulse-row" aria-label="Current space status">{ready && slots.length ? slots.map(slot => <li key={slot.id} className={`tone-${STATUS[slot.status].tone}`}><b>{slot.id}</b><span>{STATUS[slot.status].label}</span></li>) : <li className="tone-unknown"><b>—</b><span>Waiting for data</span></li>}</ul>
          <small className="ps-feat-src">{feed.tone === 'demo' ? 'Demo data' : ready ? 'Same live feed as the panel above' : feed.chip}</small>
        </article>
        <article className="ps-feat-big ps-feat-res" data-reveal>
          <span className="ps-feat-n">02</span>
          <Ticket size={22} className="ps-feat-icon" />
          <h3>Smart reservations</h3>
          <p>Book online, get a QR code and a six-digit PIN, and the bay is held until you arrive.</p>
          <div className="ps-ticket" aria-hidden="true">
            <div><small>Reservation</small><b>PS-•••••</b><small>Entry PIN</small><b className="ps-ticket-pin"><KeyRound size={14} /> •••  •••</b></div>
            <span className="ps-ticket-qr"><QrCode size={58} strokeWidth={1.3} /></span>
          </div>
        </article>
      </div>
      <ul className="ps-feat-list">{list.map(({ n, title, body, icon: Icon, action }, i) => <li key={n} data-reveal style={{ '--d': `${(i % 3) * 80}ms` } as CSSProperties}>
        <span className="ps-feat-n">{n}</span><Icon size={20} className="ps-feat-icon" /><h3>{title}</h3><p>{body}</p>
        {action && <button className="ps-link" onClick={action[1]}>{action[0]} <ArrowRight size={14} /></button>}
      </li>)}</ul>
    </div>
  </section>
}

function Ventilation({ reduce, onLogin }: { reduce: boolean; onLogin: () => void }) {
  const ref = useRef<HTMLElement>(null)
  const visible = useInView(ref, '120px')
  const { points, latest } = useDemoTelemetry('AUTO', 12000, 178, DEMO_GAINS, visible)
  const duty = Math.round(latest.pwm / 255 * 100)
  const spin = latest.actual > 0 ? Math.min(3, Math.max(0.35, Math.round(8000 / latest.actual * 10) / 10)) : 0
  const recent = points.slice(-48)
  const values = recent.length ? recent.flatMap(p => [p.actual, p.target]) : [0, 16000]
  const lo = Math.min(...values) - 150, hi = Math.max(...values) + 150, w = 320, h = 90
  const line = (key: 'actual' | 'target') => recent.map((p, i) => `${(i / Math.max(1, recent.length - 1) * w).toFixed(1)},${(h - (p[key] - lo) / (hi - lo) * h).toFixed(1)}`).join(' ')
  return <section className="ps-section ps-vent" id="ps-ventilation" ref={ref} aria-labelledby="ps-vent-title">
    <div className="ps-wrap ps-vent-grid">
      <div className="ps-vent-copy" data-reveal>
        <p className="ps-eyebrow">Smart ventilation</p>
        <h2 id="ps-vent-title">The air takes care of itself.</h2>
        <p>An Arduino reads the facility temperature, picks a fan target and holds it with a local PID loop. A tachometer feeds the real RPM back, so the fan responds to the room rather than a fixed setting.</p>
        <ul className="ps-modes">
          <li><b>AUTO</b><span>Temperature sets the target: 8,000 rpm below 28 °C, up to 14,000 rpm above 35 °C.</span></li>
          <li><b>PID</b><span>Operators set a target RPM. The controller tunes PWM to hold it.</span></li>
          <li><b>MANUAL</b><span>Direct PWM output for testing and maintenance.</span></li>
        </ul>
        <button className="ps-link" onClick={onLogin}>Live telemetry lives in the operator console <ArrowRight size={14} /></button>
      </div>
      <div className="ps-vent-rig" data-reveal>
        <div className="ps-vent-flag"><i />Simulation · not live hardware data</div>
        <div className="ps-vent-flow" aria-hidden="true">
          <span className="vf-node"><span className="vf-icon"><Thermometer size={20} /></span><b>Sensor</b><small>Temperature</small></span>
          <span className="vf-link" />
          <span className="vf-node vf-core"><span className="vf-icon"><Cpu size={20} /></span><b>Arduino</b><small>PID loop</small></span>
          <span className="vf-link" />
          <span className="vf-node"><span className="vf-icon vf-fan" style={{ '--spin': reduce || !spin ? '0s' : `${spin}s` } as CSSProperties}><Fan size={24} /></span><b>Fan</b><small>PWM drive</small></span>
        </div>
        <dl className="ps-vent-read">
          <div><dt>Temperature</dt><dd>{latest.temperature.toFixed(1)}<small>°C</small></dd></div>
          <div><dt>Target</dt><dd>{latest.target.toLocaleString()}<small>rpm</small></dd></div>
          <div><dt>Fan speed</dt><dd>{latest.actual.toLocaleString()}<small>rpm</small></dd></div>
          <div><dt>PWM duty</dt><dd>{duty}<small>%</small></dd></div>
        </dl>
        <figure className="ps-vent-chart">
          <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label="Simulated fan speed tracking its target over the last few seconds">
            <polyline className="vc-target" points={line('target')} />
            <polyline className="vc-actual" points={line('actual')} />
          </svg>
          <figcaption><span className="vc-key actual" />Fan speed <span className="vc-key target" />Target · simulated PID response</figcaption>
        </figure>
      </div>
    </div>
  </section>
}

function SystemStatus({ feed, realtime }: { feed: Feed; realtime: RealtimeState }) {
  const word: Record<FeedTone, string> = { live: 'Online', sync: 'Delayed', demo: 'Simulation', connecting: 'Connecting', error: 'Error' }
  const rtTone: FeedTone = realtime === 'live' ? 'live' : realtime === 'off' ? 'demo' : realtime === 'lost' ? 'error' : 'connecting'
  const rtWord = realtime === 'live' ? 'Online' : realtime === 'off' ? 'Simulation' : realtime === 'lost' ? 'Offline' : 'Connecting'
  const rows: { label: string; tone: FeedTone | 'restricted'; state: string; detail: string }[] = [
    { label: 'Parking data', tone: feed.tone, state: word[feed.tone], detail: feed.tone === 'demo' ? 'Local simulator. No backend configured.' : feed.tone === 'error' ? 'The parking service did not respond.' : 'Slot status from Supabase.' },
    { label: 'Realtime updates', tone: rtTone, state: rtWord, detail: realtime === 'live' ? 'Changes stream in as they happen.' : realtime === 'lost' ? 'Channel dropped. Reconnecting.' : realtime === 'off' ? 'Not used in demo mode.' : 'Opening the update channel.' },
    { label: 'Sensors & ventilation', tone: 'restricted', state: 'Operators only', detail: 'Device telemetry is restricted to the operator console.' },
  ]
  return <section className="ps-section ps-status" aria-labelledby="ps-status-title">
    <div className="ps-wrap ps-status-grid" data-reveal>
      <div><p className="ps-eyebrow">System status</p><h2 id="ps-status-title">Clear signals. No guesswork.</h2><p className="ps-status-sync">Last sync <b>{feed.syncedLabel}</b></p></div>
      <ul className="ps-status-list">{rows.map(row => <li key={row.label} className={`tone-${row.tone}`}><i aria-hidden="true" /><div><strong>{row.label}</strong><span>{row.detail}</span></div><em>{row.state}</em></li>)}</ul>
    </div>
  </section>
}

function About({ onAbout }: { onAbout: () => void }) {
  const stack = [
    ['Edge control', 'Arduino Uno', 'Slot sensors, entrance barrier, temperature and the PID fan loop.'],
    ['Connectivity', 'ESP32', 'Wi-Fi bridge relaying readings and commands.'],
    ['Cloud', 'Supabase · PostgreSQL', 'Slots, reservations, realtime updates and access policies.'],
    ['Experience', 'Customer portal & console', 'Booking for drivers, control for operators.'],
  ]
  return <section className="ps-section ps-about" id="ps-about" aria-labelledby="ps-about-title">
    <div className="ps-wrap ps-about-grid">
      <div data-reveal>
        <p className="ps-eyebrow">About PARKSYNC</p>
        <h2 id="ps-about-title">Built to take the guesswork out of parking.</h2>
        <p className="ps-about-body">PARKSYNC is an IoT-enabled smart parking management system that improves parking efficiency through real-time parking detection, digital reservations, intelligent monitoring and automated environmental control.</p>
        <button className="ps-btn ps-btn-ghost" onClick={onAbout}>More about PARKSYNC <ArrowRight size={16} /></button>
      </div>
      <ol className="ps-stack" data-reveal aria-label="System architecture">{stack.map(([layer, name, body]) => <li key={layer}><small>{layer}</small><b>{name}</b><span>{body}</span></li>)}</ol>
    </div>
  </section>
}

export function LandingFooter({ feed, onSection, onNavigate }: { feed: Feed; onSection: (id: string) => void; onNavigate: (view: Target) => void }) {
  return <footer className="ps-footer">
    <div className="ps-wrap ps-footer-grid">
      <div className="ps-footer-brand">
        <span className="ps-brand"><BrandMark /><span>PARK<b>SYNC</b></span></span>
        <p>Smart parking management: real-time detection, digital reservations and automated environmental control.</p>
      </div>
      <nav aria-label="Explore"><h3>Explore</h3><button onClick={() => onSection('ps-features')}>Features</button><button onClick={() => onSection('ps-how')}>How it works</button><button onClick={() => onSection('ps-about')}>About</button></nav>
      <nav aria-label="Customer portal"><h3>Customer portal</h3><button onClick={() => onNavigate('availability')}>Live parking</button><button onClick={() => onNavigate('reserve')}>Reserve a spot</button><button onClick={() => onNavigate('lookup')}>My reservation</button></nav>
      <nav aria-label="Operators"><h3>Operators</h3><button onClick={() => navigate('/console')}>Operator console</button></nav>
    </div>
    <div className="ps-wrap ps-footer-base">
      <span>© {new Date().getFullYear()} PARKSYNC · v{pkg.version}</span>
      <span className={`ps-chip tone-${feed.tone}`}><i />Platform · {feed.chip}</span>
    </div>
  </footer>
}

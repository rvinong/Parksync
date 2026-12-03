import { useState, type ReactNode } from 'react'
import { Info, RefreshCw, Search } from 'lucide-react'
import type { RealtimeState } from './hooks/useSupabaseParking'
import type { ParkingSlot, SlotStatus } from './types'
import { describeFeed, LandingFooter, LandingNav, Num, summarize, Twin, useReducedMotion, type BackendStatus, type Target } from './Landing'

interface FeedProps { backendStatus: BackendStatus; realtime: RealtimeState; syncedAt: Date | null }

// Purple app frame for every non-landing customer view and the operator sign-in: same nav, footer and tokens as the landing.
export function PortalShell({ current, backendStatus, realtime, syncedAt, onNavigate, onLogin, loginLabel, children }: FeedProps & { current: string; onNavigate: (view: Target) => void; onLogin: () => void; loginLabel?: string; children: ReactNode }) {
  const feed = describeFeed(backendStatus, realtime, syncedAt)
  const go = (view: Target) => { onNavigate(view); window.scrollTo(0, 0) }
  const login = () => { onLogin(); window.scrollTo(0, 0) }
  // Landing sections live on the home view: switch views first, then scroll once it has rendered.
  const toSection = (id: string) => {
    onNavigate('home')
    let tries = 0
    const seek = () => { const el = document.getElementById(id); if (el && id !== 'ps-home') el.scrollIntoView(); else if (!el && tries++ < 30) requestAnimationFrame(seek) }
    requestAnimationFrame(seek)
  }
  return <div className="ps ps-portal">
    <a className="ps-skip" href="#ps-main">Skip to content</a>
    <LandingNav active="" current={current} feed={feed} onSection={toSection} onLive={() => go('availability')} onLookup={() => go('lookup')} onLogin={login} loginLabel={loginLabel} onStart={() => go('reserve')} />
    <main id="ps-main" className="ps-portal-main">{children}</main>
    <LandingFooter feed={feed} onSection={toSection} onNavigate={go} />
  </div>
}

type Filter = 'ALL' | Exclude<SlotStatus, 'UNAVAILABLE'>
const FILTERS: [Filter, string][] = [['ALL', 'All spaces'], ['AVAILABLE', 'Available'], ['RESERVED', 'Reserved'], ['OCCUPIED', 'Occupied']]

export function LiveParkingPage({ slots, backendStatus, realtime, syncedAt, onReserve }: FeedProps & { slots: ParkingSlot[]; onReserve: (slotId?: string) => void }) {
  const reduce = useReducedMotion()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('ALL')
  const ready = backendStatus === 'demo' || backendStatus === 'connected'
  // Same rule as the landing: local demo slots are never shown while the live service is connecting or down.
  const liveSlots = ready ? slots : []
  const feed = describeFeed(backendStatus, realtime, syncedAt)
  const s = summarize(liveSlots)
  const needle = query.trim().toLowerCase()
  const match = (slot: ParkingSlot) => (filter === 'ALL' || slot.status === filter) && (!needle || slot.id.toLowerCase().includes(needle))
  const shownCount = liveSlots.filter(match).length
  const stat = (value: number) => ready ? <Num value={value} reduce={reduce} /> : '—'
  return <div className="ps-wrap ps-lp">
    <header className="ps-lp-head">
      <div>
        <p className="ps-eyebrow">Live parking</p>
        <h1>Find your space.</h1>
        <p className="ps-head-body">Real-time status for every bay. Physical occupancy and reservation state are tracked separately, so the map tells the truth.</p>
      </div>
      <div className="ps-lp-sync">
        <span className={`ps-chip tone-${feed.tone}`} role="status"><i />{feed.chip}</span>
        <span><RefreshCw size={13} /> {feed.tone === 'demo' ? 'Simulated data' : `Synced ${feed.syncedLabel}`}</span>
      </div>
    </header>

    <dl className="ps-lp-stats">
      <div className="tone-ok"><dt>Available</dt><dd>{stat(s.available)}</dd></div>
      <div className="tone-held"><dt>Reserved</dt><dd>{stat(s.reserved)}</dd></div>
      <div className="tone-busy"><dt>Occupied</dt><dd>{stat(s.occupied)}</dd></div>
      <div><dt>Total spaces</dt><dd>{stat(s.total)}</dd></div>
      <div className="tone-demo"><dt>Occupancy</dt><dd>{ready && s.occupancy !== null ? <><Num value={s.occupancy} reduce={reduce} />%</> : '—'}</dd></div>
    </dl>

    <div className="ps-lp-tools">
      <label className="ps-search"><Search size={16} aria-hidden="true" /><span className="ps-sr">Find a slot</span><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Find a slot, e.g. A2" /></label>
      <div className="ps-seg" role="group" aria-label="Filter spaces">{FILTERS.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div>
      {ready && s.total > 0 && <span className="ps-lp-count" aria-live="polite">{shownCount} of {s.total} spaces shown</span>}
    </div>

    <Twin slots={liveSlots} feed={feed} ready={ready} onReserve={onReserve} match={match} showChip={false} />

    <aside className="ps-lp-note"><Info size={18} aria-hidden="true" /><div><strong>Planning a longer stay?</strong><span>Reservations can be cancelled before arrival. A 15-minute grace period applies after your selected arrival time.</span></div></aside>
  </div>
}

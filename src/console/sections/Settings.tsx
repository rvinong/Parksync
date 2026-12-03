import { useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { useLiveData } from '../../hooks/useLiveData'
import { fmtDateTime, fmtNumber } from '../../lib/format'
import { isSupabaseConfigured } from '../../lib/supabase'
import { demo } from '../../services/demo'
import { fetchControllerConfig, hardwareSource, subscribeToConfig } from '../../services/hardware'
import { Button, Card, Chip, ConfirmDialog, Loading, Notice, PageHeader } from '../../ui'
import { notify } from '../../ui/toast'
import type { ConsoleContext } from '../context'
import '../../styles/console-ops.css'

export default function Settings({ ctx }: { ctx: ConsoleContext }) {
  const config = useLiveData(fetchControllerConfig, subscribeToConfig)
  const [resetOpen, setResetOpen] = useState(false)
  const zones = [...new Set(ctx.slots.map(s => s.zone))]
  const c = config.data

  const reset = () => {
    try {
      demo.reset()
      setResetOpen(false)
      notify('Demo data reset. Sign in again with the demo operator account.', 'success')
    } catch (reason) {
      notify(`Could not reset demo data: ${reason instanceof Error ? reason.message : 'unknown error'}`, 'error')
    }
  }

  return <div className="ui-stack">
    <PageHeader eyebrow="Records" title="Settings" body="How this console is connected and the rules the platform enforces. Values here are read from the running configuration, not entered by hand." />

    <div className="ui-grid cols-2">
      <Card title="Environment">
        <dl className="co-dl">
          <div><dt>Backend</dt><dd>{isSupabaseConfigured ? <><Chip tone="live">Supabase</Chip><p className="ui-muted" style={{ marginTop: 6, fontSize: 13 }}>Data, auth and realtime come from the configured Supabase project.</p></>
            : <><Chip tone="demo">Demo backend</Chip><p className="ui-muted" style={{ marginTop: 6, fontSize: 13 }}>No Supabase project is configured. Data lives in this browser only and mirrors the database rules.</p></>}</dd></div>
          <div><dt>Parking feed</dt><dd><Chip tone={ctx.feed.tone} pulse={ctx.feed.tone === 'live'}>{ctx.feed.chip}</Chip><p className="ui-muted" style={{ marginTop: 6, fontSize: 13 }}>{ctx.feed.detail}</p></dd></div>
          <div><dt>Hardware data</dt><dd>{hardwareSource === 'live' ? <><Chip tone="live">Live devices</Chip><p className="ui-muted" style={{ marginTop: 6, fontSize: 13 }}>Telemetry, heartbeats and command acknowledgements are rows written by the ESP32 through the hardware gateway.</p></>
            : <><Chip tone="held">Simulated</Chip><p className="ui-muted" style={{ marginTop: 6, fontSize: 13 }}>An in-browser controller model stands in for the devices. Set <code className="co-code">VITE_PARKSYNC_MODE=hardware</code> with Supabase configured to read real device data.</p></>}</dd></div>
        </dl>
      </Card>

      <Card title="Signed-in operator">
        <dl className="co-dl">
          <div><dt>Email</dt><dd>{ctx.session.email}</dd></div>
          <div><dt>Role</dt><dd>{ctx.session.demo ? 'Demo operator (local demo account)' : ctx.session.isAdmin ? 'Administrator — listed in public.admin_users' : 'Signed in without administrator rights'}</dd></div>
          <div><dt>Session</dt><dd>{ctx.session.demo ? 'Stored in this browser by the demo backend' : 'Supabase Auth session'}</dd></div>
        </dl>
      </Card>

      <Card title="Controller configuration" subtitle="Read-only summary of the stored setpoint the Arduino runs locally." actions={<Button variant="subtle" size="sm" onClick={() => ctx.go('ventilation')}>Edit in Ventilation</Button>}>
        {config.loading && !c ? <Loading label="Loading configuration…" />
          : config.error && !c ? <Notice tone="error" title="Could not load controller configuration">{config.error}</Notice>
          : c && <dl className="co-dl">
            <div><dt>Mode</dt><dd className="ui-mono">{c.mode}</dd></div>
            <div><dt>Target RPM</dt><dd className="ui-mono">{fmtNumber(c.targetRpm)}</dd></div>
            <div><dt>Gains</dt><dd className="ui-mono">Kp {c.kp} · Ki {c.ki} · Kd {c.kd}</dd></div>
            <div><dt>Manual PWM</dt><dd className="ui-mono">{c.manualPwm} / 255</dd></div>
            <div><dt>Auto zones</dt><dd className="ui-mono">{c.autoZones.map(z => `≤${z.maxCelsius} °C → ${z.rpm} rpm`).join(' · ') || '—'}</dd></div>
            <div><dt>Last changed</dt><dd>{c.updatedAt ? fmtDateTime(c.updatedAt) : 'Never changed — defaults in use'}</dd></div>
            {hardwareSource === 'simulated' && <div><dt>Applies to</dt><dd>The simulator only</dd></div>}
          </dl>}
      </Card>

      <Card title="Facility rules">
        <dl className="co-dl">
          <div><dt>Spaces</dt><dd>{ctx.parkingReady ? `${ctx.slots.length} configured${zones.length ? ` · ${zones.map(z => `${z} row`).join(', ')}` : ''}` : '—'}</dd></div>
          <div><dt>Arrival grace</dt><dd>QR/PIN accepted from 15 minutes before the booked start until the booking ends</dd></div>
          <div><dt>Booking length</dt><dd>Up to 24 hours per reservation</dd></div>
          <div><dt>Per space</dt><dd>One active reservation per space at a time</dd></div>
          <div><dt>Maintenance</dt><dd>Blocks new bookings; never overwrites sensor occupancy</dd></div>
        </dl>
      </Card>
    </div>

    <Card title="Security model">
      <ul className="co-list">
        <li><b>Row Level Security</b> decides which rows each request can read: parking availability is public, customers see only their own reservations and profile, administrators see all records.</li>
        <li><b>Administrators</b> are the accounts listed in <code>public.admin_users</code>. The console's role is checked by the database, not by this page.</li>
        <li><b>Privileged actions</b> — status changes, maintenance, hardware commands, controller configuration — go through validated RPCs that check the caller, validate input and write the audit log.</li>
        <li><b>Hardware gateway token</b> is kept in Edge Function secrets. It is never sent to or stored in the browser; devices talk only to the gateway.</li>
      </ul>
    </Card>

    {!isSupabaseConfigured && <Card title="Demo data" subtitle="Restores the seeded spaces and reservations and clears logs, commands and experiments in this browser." tone="busy">
      <div className="ui-row"><Button variant="danger" icon={<RotateCcw size={16} />} onClick={() => setResetOpen(true)}>Reset demo data</Button></div>
    </Card>}

    <ConfirmDialog open={resetOpen} danger title="Reset demo data?" confirmLabel="Reset demo data" onConfirm={reset} onClose={() => setResetOpen(false)}
      body="All demo reservations, logs, commands, experiments and accounts created in this browser are replaced with the original seed. You will be signed out and need to sign in again with the demo operator account." />
  </div>
}

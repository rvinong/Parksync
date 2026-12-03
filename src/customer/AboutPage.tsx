import { ArrowRight } from 'lucide-react'
import { Card, PageHeader } from '../ui'
import '../styles/customer.css'

const STACK: [string, string, string][] = [
  ['Edge control', 'Arduino Uno', 'Reads the parking sensors, drives the entrance barrier, measures temperature with a DS18B20 and runs the local PID fan loop with tachometer feedback.'],
  ['Connectivity', 'ESP32', 'Wi-Fi gateway that relays telemetry up to the cloud and operator commands down to the controller.'],
  ['Cloud', 'Supabase', 'PostgreSQL for slots and reservations, Realtime for live updates, and Row Level Security deciding who can read or change what.'],
  ['Experience', 'Customer portal & operator console', 'Drivers find and reserve spaces; operators monitor the facility and act on it.'],
]

const PRINCIPLES: [string, string][] = [
  ['Occupancy and reservations are tracked separately', 'A reservation holds a space; only the bay sensor marks it occupied. The map never confuses a booking with a parked car.'],
  ['Local control keeps running', 'Ventilation and the barrier are controlled on the Arduino, so they keep working if the network drops.'],
  ['Tuning is measured, not guessed', 'PID gains are compared through recorded experiments — rise time, overshoot, settling time and steady-state error — rather than set by feel.'],
]

export default function AboutPage() {
  return <div className="ui-page">
    <PageHeader eyebrow="About PARKSYNC" title="Smart parking, built from the sensor up."
      body="PARKSYNC is an IoT-enabled smart parking management system that improves parking efficiency through real-time parking detection, digital reservations, intelligent monitoring, and automated environmental control." />

    <section className="cu-section" aria-labelledby="cu-arch">
      <p className="ps-eyebrow">Architecture</p>
      <h2 id="cu-arch">Four layers, one source of truth.</h2>
      <ol className="ps-stack" aria-label="System architecture">
        {STACK.map(([layer, name, body]) => <li key={layer}><small>{layer}</small><b>{name}</b><span>{body}</span></li>)}
      </ol>
    </section>

    <section className="cu-section" aria-labelledby="cu-principles">
      <p className="ps-eyebrow">Principles</p>
      <h2 id="cu-principles">How the system stays honest.</h2>
      <div className="ui-grid cols-3">
        {PRINCIPLES.map(([title, body], i) => <Card key={title} className="cu-principle"><p className="ps-kicker">0{i + 1}</p><h3>{title}</h3><p>{body}</p></Card>)}
      </div>
    </section>

    <section className="cu-section" aria-labelledby="cu-next">
      <p className="ps-eyebrow">Get started</p>
      <h2 id="cu-next">See it working.</h2>
      <div className="cu-links">
        <a className="ps-btn ps-btn-primary" href="#/live">View live parking <ArrowRight size={16} /></a>
        <a className="ps-btn ps-btn-ghost" href="#/reserve">Reserve a space</a>
      </div>
    </section>
  </div>
}

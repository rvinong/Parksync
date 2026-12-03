// Follows one queued hardware command until the Arduino (or the simulator standing in for it) acknowledges it.
// Nothing here ever reports a command as executed before its status is ACKNOWLEDGED.
import { useEffect, useRef } from 'react'
import { Button, Chip, Notice } from '../../ui'
import { notify } from '../../ui/toast'
import { useLiveData, useNow } from '../../hooks/useLiveData'
import { fetchCommands, hardwareSource, subscribeToCommands } from '../../services/hardware'
import { fmtAgo, fmtTimeSec } from '../../lib/format'
import type { HardwareCommand } from '../../types'
import { COMMAND_LABEL, COMMAND_TONE, commandTypeLabel, payloadSummary } from './util'

const device = hardwareSource === 'simulated' ? 'the simulator' : 'the Arduino'

export function CommandChip({ status }: { status: HardwareCommand['status'] }) {
  return <Chip tone={COMMAND_TONE[status]} pulse={status === 'PENDING'}>{COMMAND_LABEL[status]}</Chip>
}

export function CommandTracker({ queued, what, onOpenIot, onDismiss }: { queued: HardwareCommand; what: string; onOpenIot?: () => void; onDismiss?: () => void }) {
  const { data, refresh } = useLiveData(fetchCommands, subscribeToCommands)
  const now = useNow(2000)
  const command = data?.find(c => c.id === queued.id) ?? queued
  const pending = command.status === 'PENDING'

  // Safety net in case a realtime update is missed: re-read the queue while the command is still pending.
  useEffect(() => {
    if (!pending) return
    const id = window.setInterval(() => void refresh(), 4000)
    return () => window.clearInterval(id)
  }, [pending, refresh])

  // Toast only on transitions observed here, so re-renders never repeat or invent outcomes.
  const seen = useRef<HardwareCommand['status']>(queued.status)
  useEffect(() => {
    if (seen.current === command.status) return
    seen.current = command.status
    if (command.status === 'ACKNOWLEDGED') notify(`${what} acknowledged by ${device}.`, 'success')
    else if (command.status === 'FAILED') notify(`${what} was rejected by the device${command.error ? `: ${command.error}` : '.'}`, 'error')
    else if (command.status === 'EXPIRED') notify(`${what} expired before the gateway picked it up.`, 'warning')
  }, [command.status, command.error, what])

  const waitedMs = now - Date.parse(command.createdAt)
  const head = <span className="ci-cmd-head"><CommandChip status={command.status} /><span className="ui-mono ui-dim">#{command.id} · {commandTypeLabel(command.type)}</span></span>
  const detail = <span className="ci-cmd-detail">{payloadSummary(command.type, command.payload)}</span>
  const dismiss = onDismiss && !pending ? <Button variant="subtle" size="sm" onClick={onDismiss}>Dismiss</Button> : undefined

  if (command.status === 'ACKNOWLEDGED') return <Notice tone="success" title={`${what}: acknowledged`} action={dismiss}>{head}{detail}Acknowledged by {device} at {fmtTimeSec(command.acknowledgedAt)}. Telemetry shows whether the fan now follows it.</Notice>
  if (command.status === 'FAILED') return <Notice tone="error" title={`${what}: failed`} action={dismiss}>{head}{detail}{device === 'the Arduino' ? 'The device' : 'The simulator'} rejected the command{command.error ? `: ${command.error}` : ' without an error message'}. The previous configuration stays in effect on the device.</Notice>
  if (command.status === 'EXPIRED') return <Notice tone="warning" title={`${what}: expired`} action={dismiss}>{head}{detail}The gateway did not pick the command up in time{command.error ? ` (${command.error})` : ''}. It was never applied — check the gateway link and try again.</Notice>
  return <Notice tone="info" title={`Queued — waiting for Arduino acknowledgement${hardwareSource === 'simulated' ? ' (simulated)' : ''}`}>
    {head}{detail}
    Queued {fmtAgo(command.createdAt, now)}. The ESP32 gateway delivers it on its next poll; the setting is not in effect until {device} acknowledges it.
    {waitedMs > 30_000 && <span className="ci-cmd-wait">No acknowledgement after {Math.round(waitedMs / 1000)} s. {onOpenIot ? <button type="button" className="ci-link" onClick={onOpenIot}>Check the gateway link state</button> : 'Check the gateway link state in IoT monitoring.'}</span>}
  </Notice>
}

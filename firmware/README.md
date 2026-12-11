# PARKSYNC firmware

Temperature-responsive ventilation, parking sensors and the entrance barrier for the miniature parking enclosure.

| Board | Sketch | Role |
| --- | --- | --- |
| Arduino Uno | `arduino-uno/parksync_uno/` | **Runs the PID loop.** DHT11, tachometer, fan PWM, IR sensors, LCD, buzzer, barrier servo. Works without the ESP32. |
| ESP32-WROOM-32 | `esp32-gateway/parksync_esp32/` | Wi-Fi gateway between the Uno and the website; 4×4 keypad; asks the backend whether a PIN may open the barrier. Never computes PID output. |

Path: Uno ⇄ UART ⇄ ESP32 → HTTPS → `hardware-gateway` Edge Function → Supabase → website.

**Status:** both sketches compile (Uno 74 % flash / 66 % RAM; ESP32 86 % flash). The servo was tested on its own; the integrated firmware has not yet been run on the physical hardware.

## 1. Wiring

| Signal | Connection |
| --- | --- |
| Fan red | External +12 V (never the Arduino) |
| Fan black | 12 V supply ground, **joined to Arduino GND and ESP32 GND** |
| Fan yellow (tach) | Uno **D2**, with 5.1 kΩ pull-up to 5 V |
| Fan blue (PWM) | PN2222A collector; emitter to GND; base from Uno **D3** through your existing base resistor (inverting) |
| DHT11 data | Uno **A1** |
| Active buzzer | Uno **D9** |
| IR sensors A1–A4 | Uno **D4–D7** |
| LCD 16×2 I2C | Uno **A4 (SDA) / A5 (SCL)** |
| Uno **D11** (TX) → ESP32 **GPIO16** (RX2) | **Through a divider**: D11 — 1 kΩ — GPIO16 — 2 kΩ — GND |
| ESP32 **GPIO17** (TX2) → Uno **D10** (RX) | Direct |
| Keypad rows / columns | ESP32 GPIO13, 14, 18, 19 / GPIO21, 22, 23, 25 |
| SG90 360° servo signal (orange/yellow) | Uno **D8** |
| Servo red | **External regulated 5 V** (never the Uno 5 V pin); 470–1000 µF across it, at the servo |
| Servo brown/black | External 5 V GND, **joined to Arduino GND** |

Pin map, Uno: D2 tach · D3 fan PWM · D4–D7 IR A1–A4 · D8 servo · D9 buzzer · D10 RX / D11 TX (ESP32) · A1 DHT11 · A4/A5 LCD. Free: D12, D13, A0, A2, A3. ESP32: GPIO13/14/18/19 rows · 21/22/23/25 columns · 16 RX2 / 17 TX2.

Timers: Servo uses Timer1, the fan Timer2, `millis()` Timer0, the tach INT0 — no overlap. Servo disables `analogWrite` on D9/D10; neither uses it (buzzer is on/off, D10 is the UART). Never call `tone()`.

Settings to check at the top of the Uno sketch: `LCD_ADDRESS` (0x27 or 0x3F), `PWM_INVERTED 1`, `IR_ACTIVE_LOW 1`, `PULSES_PER_REV 2`, `FF_RPM_AT_FULL`.

## 2. Controller

**PWM.** Timer2, fast PWM with TOP = 79 → 25 kHz on D3. The PN2222A inverts, so D3 high = less fan. 25 kHz leaves 80 steps (1.25 %), so the sketch dithers between adjacent steps for a finer average. 0 % duty may not stop a 4-wire fan; many keep a minimum speed.

**RPM.** An interrupt counts tach edges (2 per revolution). Every 100 ms: rpm = pulses ÷ exact time between their edges, then a light low-pass. Windows that overlapped serial or DHT11 activity (interrupts disabled) are discarded.

**PID**, every 100 ms, output in PWM percent:

```
error  = target − rpm
output = FF + Kp·error + I − Kd·d(rpm)/dt        clamped to 0…100 %
FF     = target / FF_RPM_AT_FULL × 100           (feed-forward estimate)
I      = I + Ki·error·dt                         (skipped while saturated or faulted; clamped ±100)
```

Units: `Kp` %/rpm, `Ki` %/(rpm·s), `Kd` %·s/rpm. The derivative uses the measured rpm (no spike on setpoint changes), is low-pass filtered, and is zero on the first sample.

**Starting gains:** Kp 0.0015 and Ki 0.00005 from your earlier PI controller, Kd 0 (untuned). Your earlier sketch was not available, so its units are unknown. With these units Ki = 0.00005 integrates very slowly; expect to raise it during tuning. Nothing here is a tuned result.

**Modes**

| Mode | Behaviour |
| --- | --- |
| AUTO | Temperature picks the target from the zone table (default `<28 °C → 8000`, `<32 → 10000`, `<35 → 12000`, else `14000`; placeholders, adjust them), 0.5 °C hysteresis; PID tracks it |
| PID | Target 500–18000 rpm from website, keypad or USB; PID tracks it |
| MANUAL | Fixed PWM; PID bypassed; reported target is 0 |

**Safety and failures**

| Condition | Response |
| --- | --- |
| ≥ 40 °C | At least 80 % PWM in every mode |
| DHT11 fails 3 reads | AUTO runs the top zone; MANUAL stays ≥ 60 %; no telemetry with the bad value is uploaded |
| ≥ 30 % PWM and no tach pulses for 3 s | Fan FAULT: LCD, alarm beep, integrator frozen |
| ESP32 silent > 10 s | AUTO and PID continue unchanged |
| ESP32 silent > 30 s while MANUAL was set remotely | Reverts to AUTO |
| Reboot | Settings restored from EEPROM; saved MANUAL boots as AUTO |
| Firmware hang | 2 s watchdog |

## 3. UART protocol (9600 8N1)

`$TYPE,f1,f2,...*CS\n` — `CS` is the XOR of all bytes between `$` and `*`, two hex digits. Gains are integers × 1 000 000, temperature × 10.

| Direction | Message | Meaning |
| --- | --- | --- |
| ESP32 → Uno | `ZON,seq,idx,count,tenthsC,rpm` | Stage AUTO zone (applied by the matching `CFG`) |
| | `CFG,seq,mode,target,kp,ki,kd,pwm,nZones` | Apply settings atomically; `nZones` 0 = keep zones |
| | `FAN,seq,0/1` | Controller disable / enable |
| | `GET,seq` | Ask for current settings (sent at ESP32 boot) |
| | `LCD,seq,line,text` · `BEP,seq,pattern` | Keypad feedback |
| | `GAT,seq,OPEN\|CLOSE\|STOP\|LOCK\|UNLOCK` | Barrier command; the Uno answers `ACK` then `GST` |
| | `PNG,0,wifi` | Keep-alive every 2 s (no ACK; paused while the arm moves) |
| Uno → ESP32 | `TEL,mode,t10,hum,target,rpm,pwm255,error,fan,flags` | Every 1 s |
| | `CUR,mode,target,kp,ki,kd,pwm255,nZones,fanEnabled` | Every 5 s and after changes |
| | `SLT,bits` | IR occupancy, A1 = bit0 |
| | `GST,state,locked` | Barrier: `UNKNOWN CLOSED OPENING OPEN CLOSING FAULT`, locked 0/1. On every change, after every `GAT`, and every 5 s |
| | `ACK,seq,OK` or `ACK,seq,ERR,code` | `RANGE`, `ZONES`, `UNKNOWN`; barrier: `LOCKED`, `BUSY`, `HOME` |
| | `EVT,code,detail` | `BOOT`, `DHTOK`, `DHTFAIL`, `TACHFAIL`, `GATEFAULT` |

`fan`: `N` running, `F` off, `X` fault. `flags`: 1 DHT ok, 2 tach ok, 4 sensor failsafe, 8 enabled, 16 ESP32 link ok. PWM is sent as 0–255 (website shows percent).

Reliability: commands are resent up to 3 times without an ACK (and when a zone line was lost); an identical resend is re-ACKed, not re-applied; bad checksums are dropped. The website marks a command Acknowledged only after the Uno's ACK. Only the newest pending settings command is applied. A website `GATE` OPEN/CLOSE is acknowledged only when the Uno reports the end position (`GST OPEN` / `CLOSED`), within 6 s; gate commands older than 15 s are refused (`stale_command`), and the database expires them after 20 s.

## Barrier (SG90 360°, no limit switches)

The arm rests on the floor when closed and has no stop when open. The Uno cannot sense where it is: **Open and Closed are timed estimates.**

| Command | From | Behaviour |
| --- | --- | --- |
| OPEN | Only from `CLOSED` | Lift at `SERVO_OPEN_US` for `GATE_OPEN_MS` → `OPEN`. Already open/opening: accepted, not restarted. `CLOSING` → `BUSY`. `UNKNOWN`/`FAULT` → `HOME` (close first). Locked → `LOCKED` |
| CLOSE | From `OPEN` | Lower at `SERVO_CLOSE_US` for `GATE_CLOSE_MS`, then seat slowly at `SERVO_SEAT_US` for `GATE_SEAT_MS` → `CLOSED`. Every close re-references the arm on the floor without pushing into it for long |
| CLOSE | From `UNKNOWN`/`FAULT` | Homing: slow lowering for `GATE_HOME_MS` → `CLOSED` |
| CLOSE | Already closed/closing | Accepted, no movement (never drives into the floor) |
| STOP | Any | Immediate stop; a move in progress → `UNKNOWN` |
| LOCK / UNLOCK | Any | LOCK refuses every OPEN (keypad and website) until UNLOCK. It does not move the arm |

- Each move ends with neutral pulses for `GATE_STOP_MS`, then **no pulses at all** (the servo is detached). The arm is held only by gear friction; if it sags when open, lighten the arm.
- A move longer than `GATE_MAX_MS` stops the servo and reports `FAULT` (`EVT GATEFAULT`). Without sensors, a jammed or blocked arm is **not** detected.
- Boot state is `UNKNOWN`, with D8 held low (no pulses). A watchdog reset during a move also stops the arm.
- While the arm moves, the Uno postpones the DHT11 read and telemetry, and the ESP32 pauses keep-alives, because these block interrupts and would stretch the servo pulses.
- **Keypad entry:** the ESP32 sends the PIN to the backend; only `granted` opens the gate. A local PIN is never checked on the board, and offline means no entry. If the state is `UNKNOWN`, the ESP32 sends CLOSE (homing) before OPEN. It closes the gate `CAR_PARKED_MS` (5 s) after the booked bay newly reports a car, or after `AUTO_CLOSE_MS` (30 s). Nothing checks the gate area itself, so stand clear.

### Barrier calibration

Use the Uno USB console (115200, newline) with the ESP32 disconnected or idle. Values live at the top of `parksync_uno.ino`; re-upload after each change.

1. **Supply.** Set the LM2596 (or 5 V supply) to 5.0 V with a meter before connecting the servo. If the Uno resets or the LCD flickers when the servo starts, the supply or its capacitor is too small.
2. **Neutral.** Temporarily set `SERVO_OPEN_US` to 1500 and run `gate close` then `gate open`: the arm must not creep. If it creeps, adjust `SERVO_STOP_US` (and the servo's trim potentiometer, if it has one) until it stays still; then restore `SERVO_OPEN_US`.
3. **Direction.** Arm on the floor: `gate close` (homing) → `CLOSED`, then `gate open`. If the arm pushes down, swap `SERVO_OPEN_US` and `SERVO_CLOSE_US` (and set `SERVO_SEAT_US` on the lowering side, e.g. 1650 instead of 1350).
4. **Open time.** Raise `GATE_OPEN_MS` in 100 ms steps until the arm stops just short of upright (there is no stop: stay short of over-travel).
5. **Close time.** Set `GATE_CLOSE_MS` so the fast part ends 1–2 cm above the floor; then `GATE_SEAT_MS` so the slow seat just touches the floor. If you hear the servo strain at the end, shorten `GATE_SEAT_MS`.
6. **Homing.** `GATE_HOME_MS` must lower the arm from fully open to the floor at seat speed. Test: `gate open`, `gate stop` halfway, `gate close`.
7. **Repeatability.** Run 20 open/close cycles; the open position must not creep higher. If it does, lengthen `GATE_SEAT_MS` slightly or slow `SERVO_OPEN_US` (e.g. 1700).

## 4. Upload

1. Supabase SQL editor, in order: `20261204000100_telemetry_humidity.sql`, then `20261204000200_fan_rpm_range_and_gain_precision.sql`. (If you ever re-run `20261203000200`, re-run `20261204000200` after it.)
2. Deploy (or redeploy) `supabase/functions/hardware-gateway/index.ts` as `hardware-gateway`, JWT verification off; secret `HARDWARE_INGEST_TOKEN`.
3. Arduino IDE libraries: **LiquidCrystal I2C** (Frank de Brabander), **ArduinoJson** 7, **Servo** (bundled with the IDE; with arduino-cli: `arduino-cli lib install Servo`).
4. Uno: open `parksync_uno.ino`, board *Arduino Uno*, upload.
5. ESP32: copy `secrets.example.h` to `secrets.h`, fill in Wi-Fi (2.4 GHz) and token; board *ESP32 Dev Module*; upload (hold BOOT if it stalls at `Connecting...`).
6. Website: `VITE_PARKSYNC_MODE=hardware`, restart `npm run dev` (and redeploy Vercel once these changes are pushed).

## 5. Serial Monitor

The lines below show the **format**; the numbers are illustrations, not measurements.

Uno, 115200 (CSV, 10 rows per second):

```
# PARKSYNC Uno ready. Type help.
# mode=A target=12000 kp=0.001500 ki=0.000050 kd=0.000000 manual_pwm_pct=0 fan=1 esp_link=0
t_ms,mode,target,rpm,error,pwm_pct,temp_c,hum_pct,kp,ki,kd,fan,flags
5300,P,12000,11840,160,75.4,29.0,61,0.001500,0.000050,0.000000,N,27
```

Uno bench commands (newline ending): `mode auto|pid|manual`, `rpm 12000`, `kp 0.002`, `ki 0.001`, `kd 0`, `pwm 40` (percent), `zone 1 28 8000`, `fan 0|1`, `log 0|1`, `status`, `defaults`.

ESP32, 115200:

```
[boot] parksync-esp32-2.0.0
[wifi] connected
[tel] PID target=12000 rpm=11840 err=160 pwm=75% temp=29.0 hum=61 flags=27 wifi=1
[cmd] #12 -> OK
[gateway] heartbeat -> 401 {"error":"unauthorized"}
```

## 6. Test procedure

Record every run: in the Serial Monitor (timestamps **off**), copy the output into a `.csv` file, then:

```
node --experimental-strip-types tools/analyze-response.ts run1.csv
```

It reports, per setpoint: rise time, overshoot, settling time (±2 %), steady-state error, mean absolute error, mean PWM, and deviation after first settling (disturbance). Website experiments (Console → Analytics) record the same from live telemetry at 1 sample/s; use the USB log (10/s) for step-response figures.

**T0 Bring-up (Uno alone).** `mode manual`, then `pwm 100`, `60`, `30`: rpm must rise with PWM. If it falls, set `PWM_INVERTED 0`. Compare rpm with your known readings.

**T1 Feed-forward calibration.** `pwm 100`, wait 10 s, note rpm; put it in `FF_RPM_AT_FULL` and re-upload. Also record rpm at 80, 60, 40, 20 %.

**T2 Setpoint tracking.** `mode pid`; `rpm 8000`, wait 30 s, then `10000`, `12000`, `14000`, `16000`. If `pwm_pct` sits at 100 and rpm stays below target, that target is beyond the fan.

| Target | rpm min–max | Rise s | Overshoot % | Settling s | Steady error rpm | PWM % |
| --- | --- | --- | --- | --- | --- | --- |
| 8000 | | | | | | |
| 10000 | | | | | | |
| 12000 | | | | | | |
| 14000 | | | | | | |
| 16000 | | | | | | |

Reference only, from the **earlier PI firmware**, not results of this one: 8000 → 7890–8040; 10000 → 10230–10320; 12000 → 11850–12210; 14000 → 14370–14550; 16000 → 15690–15780.

**T3 AUTO.** `mode auto`; warm the DHT11 gently and let it cool. Check the target changes at each boundary without flicker and rpm follows. Remember the DHT11 reads whole degrees at most every 2 s.

**T4 Gains.** From the website (Ventilation) apply a new Ki; the command must go Pending → Acknowledged, and `kp,ki,kd` in the CSV must change.

**T5 MANUAL.** Set PWM 40 % from the website; `mode` = M, `pwm_pct` ≈ 40. Unplug the UART: after 30 s the Uno returns to AUTO.

**T6 ESP32 loss.** In PID, power off the ESP32: rpm regulation continues, `flags` loses 16. Power it on: IoT monitoring returns to Online within about 10 s.

**T7 Wi-Fi loss.** Switch the router or hotspot off for 1 minute: fan and keypad keep working; ESP32 prints `[wifi] disconnected`; buffered samples (up to 120) upload after reconnecting. A website command sent meanwhile becomes Expired.

**T8 Disturbance.** Hold PID 12000 (and repeat in AUTO). After 30 s steady, blow a hair dryer at the enclosure entrance for 20 s from a fixed distance, then record 60 s more. In PID this disturbs airflow and temperature; report max deviation and recovery time. In AUTO also report the target changes. Keep the dryer far enough that the enclosure stays below damaging temperatures.

## 7. PID tuning

Change one gain at a time, repeat the same step (8000 → 12000), and keep the logs.

1. Calibrate `FF_RPM_AT_FULL` (T1).
2. `ki 0`, `kd 0`. Raise `kp`: 0.0015, 0.003, 0.006, 0.012 … until rpm oscillates, then halve it.
3. Raise `ki`: 0.00005, 0.0005, 0.001, 0.002, 0.004 … until steady-state error disappears within a few seconds without overshoot you cannot accept.
4. Only if overshoot remains, try `kd`: 0.00001, 0.00005, 0.0001. If rpm or PWM becomes jittery, reduce or return to 0: tach noise limits the derivative.
5. Verify at 8000 and 16000, then repeat T8.
6. For the P / PI / PID comparison, run the same step with `ki 0 kd 0`, with `kd 0`, and with all three.

## 8. Keypad

| Keys | Action |
| --- | --- |
| 6 digits, `#` | Reservation PIN check by the backend → `ACCESS OK A2` and the barrier opens / `ACCESS DENIED` / `LOCKED - WAIT` (5 wrong PINs) / `GATE LOCKED` / `OFFLINE - RETRY` |
| `*` | Clear |
| `A` / `B` / `C` | AUTO / PID / MANUAL locally |
| `D`, digits, `#` | Set rpm (PID) or PWM percent (MANUAL) |

## Barrier tests (record the result of each)

| # | Test | Pass when |
| --- | --- | --- |
| B1 | Power-up | LCD/USB show gate `UNKNOWN`; the arm does not move |
| B2 | `gate open` before any close | Rejected: `HOME` |
| B3 | `gate close` | Slow homing, `CLOSED`, no straining sound at the end |
| B4 | `gate open` / `gate close` × 20 | Same open height each time; no creep while stopped |
| B5 | `gate open` twice quickly | Second one accepted, arm does not restart |
| B6 | `gate close` during opening | `BUSY`; the open completes |
| B7 | `gate stop` mid-move | Stops at once, `UNKNOWN`; next `gate open` → `HOME` |
| B8 | `gate lock`, `gate open` | `LOCKED`, no movement; `gate unlock` then works |
| B9 | Fan and sensors during moves | rpm keeps regulating; IR changes still reach the website; LCD keeps updating |
| B10 | Website Open / Close / Stop (console → Entrance) | Command Acknowledged after the move; barrier chip shows the state within a few seconds |
| B11 | ESP32 offline, website Open | Command expires (20 s) or is refused `stale_command`; arm does not move later |
| B12 | Keypad: valid PIN in window | `ACCESS OK`, gate opens; closes 5 s after the booked bay reports the car, or after 30 s |
| B13 | Keypad: wrong PIN ×5 | `ACCESS DENIED`, then `LOCKED - WAIT`; no movement |
| B14 | Keypad with Wi-Fi off | `OFFLINE - RETRY`; no movement |
| B15 | Unplug and replug the Uno mid-move | Arm stops; state `UNKNOWN`; keypad entry homes then opens |

## 9. Troubleshooting

| Symptom | Check |
| --- | --- |
| rpm always 0, FAN FAULT | 12 V present, common ground, yellow on D2, 5.1 kΩ to **5 V** |
| rpm about double or half | `PULSES_PER_REV`, tach wiring |
| rpm erratic | Shorten tach wire, keep it away from the PWM wire, check ground |
| Fan speed falls as PWM rises | `PWM_INVERTED` |
| Fan ignores PWM | Transistor orientation, base resistor, blue wire on collector |
| LCD blank | Try address 0x3F; adjust contrast |
| `DHT11 FAIL` | Data on A1, power, module pull-up |
| Command `arduino_no_ack` / `arduino_offline` | D10/D11 ↔ GPIO17/16 crossed correctly, divider values, common ground |
| `[gateway] -> 401` / `404` | Token mismatch / gateway not deployed |
| `[gateway] telemetry -> 400` mentioning a range | Gateway not redeployed with the new limits |
| Command rejected `invalid_range` on the website | Migration `20261204000200` not applied |
| Gains read back as 0.0001 instead of 0.00005 | Same migration missing |
| Website shows "Simulated" | `VITE_PARKSYNC_MODE=hardware`, restart / redeploy |
| Oscillation | Lower Ki, then Kp; check `FF_RPM_AT_FULL` |
| Never reaches target | `pwm_pct` at 100 → fan limit; otherwise raise Ki |

## Security

The ESP32 holds only the hardware token (`secrets.h`, git-ignored). No Supabase key is on the device. TLS is verified against GTS Root R4 (`ca_cert.h`). If the token leaks, change the secret and reflash.

# PARKSYNC firmware

Temperature-responsive ventilation for the miniature parking enclosure.

| Board | Sketch | Role |
| --- | --- | --- |
| Arduino Uno | `arduino-uno/parksync_uno/` | **Runs the PID loop.** DHT11, tachometer, fan PWM, IR sensors, LCD, buzzer. Works without the ESP32. |
| ESP32-WROOM-32 | `esp32-gateway/parksync_esp32/` | Wi-Fi gateway between the Uno and the website; 4×4 keypad. Never computes PID output. |

Path: Uno ⇄ UART ⇄ ESP32 → HTTPS → `hardware-gateway` Edge Function → Supabase → website.

**Status:** both sketches compile (Uno 66 % flash / 58 % RAM; ESP32 86 % flash). Neither has been run on the physical hardware yet.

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
| | `PNG,0,wifi` | Keep-alive every 2 s (no ACK) |
| Uno → ESP32 | `TEL,mode,t10,hum,target,rpm,pwm255,error,fan,flags` | Every 1 s |
| | `CUR,mode,target,kp,ki,kd,pwm255,nZones,fanEnabled` | Every 5 s and after changes |
| | `SLT,bits` | IR occupancy, A1 = bit0 |
| | `ACK,seq,OK` or `ACK,seq,ERR,code` | `RANGE`, `ZONES`, `UNKNOWN` |
| | `EVT,code,detail` | `BOOT`, `DHTOK`, `DHTFAIL`, `TACHFAIL` |

`fan`: `N` running, `F` off, `X` fault. `flags`: 1 DHT ok, 2 tach ok, 4 sensor failsafe, 8 enabled, 16 ESP32 link ok. PWM is sent as 0–255 (website shows percent).

Reliability: commands are resent up to 3 times without an ACK (and when a zone line was lost); an identical resend is re-ACKed, not re-applied; bad checksums are dropped. The website marks a command Acknowledged only after the Uno's ACK. Only the newest pending settings command is applied. `GATE` is refused (`no_barrier_installed`).

## 4. Upload

1. Supabase SQL editor, in order: `20261204000100_telemetry_humidity.sql`, then `20261204000200_fan_rpm_range_and_gain_precision.sql`. (If you ever re-run `20261203000200`, re-run `20261204000200` after it.)
2. Deploy (or redeploy) `supabase/functions/hardware-gateway/index.ts` as `hardware-gateway`, JWT verification off; secret `HARDWARE_INGEST_TOKEN`.
3. Arduino IDE libraries: **LiquidCrystal I2C** (Frank de Brabander), **ArduinoJson** 7.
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
| 6 digits, `#` | Reservation PIN check → `ACCESS OK A2` / `ACCESS DENIED` |
| `*` | Clear |
| `A` / `B` / `C` | AUTO / PID / MANUAL locally |
| `D`, digits, `#` | Set rpm (PID) or PWM percent (MANUAL) |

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

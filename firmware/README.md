# PARKSYNC firmware

Two sketches connect the physical system to the website:

| Board | Sketch | Role |
| --- | --- | --- |
| Arduino Uno | `arduino-uno/parksync_uno/` | **Runs the PID loop**, reads DHT11 / tachometer / IR sensors, drives fan PWM, LCD and buzzer |
| ESP32 | `esp32-gateway/parksync_esp32/` | Wi-Fi gateway: relays telemetry and commands between the Uno and the Supabase `hardware-gateway` Edge Function; reads the 4×4 keypad |

The website never talks to the boards directly and never computes control output. Data path:
Uno ⇄ UART ⇄ ESP32 → HTTPS → `hardware-gateway` → Supabase → website (Realtime).

Both sketches compile (Uno: 45 % flash / 45 % RAM; ESP32: 86 % flash with the default partition). **They have not yet been run on the physical hardware** — see the bench checklist below.

## Wiring

| Arduino Uno | Connection | ESP32 |
| --- | --- | --- |
| D3 (Timer2 OC2B) | Fan PWM → PN2222A (inverting stage; `PWM_INVERTED 1`) | |
| D2 (INT0) | Fan tachometer, 2 pulses/rev (pull-up enabled) | |
| A1 | DHT11 data | |
| D9 | Active buzzer | |
| D4, D5, D6, D7 | IR sensors for A1, A2, A3, A4 (`IR_ACTIVE_LOW 1`) | |
| A4 / A5 | LCD 16×2 I2C (address `0x27`, try `0x3F`) | |
| D10 (RX) | ← | GPIO17 (TX2) |
| D11 (TX) | → **through a 5 V → 3.3 V divider** (e.g. 1 kΩ / 2 kΩ) | GPIO16 (RX2) |
| GND | common ground | GND |
| | Keypad rows | GPIO13, 14, 18, 19 |
| | Keypad columns | GPIO21, 22, 23, 25 |

The ESP32 is not 5 V tolerant: always divide the Uno's TX before GPIO16.

## Setup, in this order

1. **Supabase** (once): apply the migrations in `supabase/migrations/` in name order (SQL editor or `supabase db push`). `20261204000100_telemetry_humidity.sql` adds humidity.
2. **Deploy the gateway**: Supabase dashboard → Edge Functions → deploy `supabase/functions/hardware-gateway/index.ts` as `hardware-gateway` with **JWT verification off** (CLI: `supabase functions deploy hardware-gateway --no-verify-jwt`).
3. **Gateway secret**: Edge Functions → Secrets → `HARDWARE_INGEST_TOKEN` = a long random value (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
4. **Test**: `curl -X POST https://<ref>.supabase.co/functions/v1/hardware-gateway -H "Content-Type: application/json" -H "x-hardware-token: <token>" -d "{\"action\":\"heartbeat\",\"arduino_link\":false}"` → `{"ok":true,...}`.
5. **Arduino IDE libraries**: *LiquidCrystal I2C* (Frank de Brabander) and *ArduinoJson* 7.x. Board packages: *Arduino AVR Boards*, *esp32*.
6. **Flash the Uno** with `parksync_uno.ino` (board *Arduino Uno*).
7. **Flash the ESP32**: copy `secrets.example.h` to `secrets.h`, fill in Wi-Fi and the token (never commit it), board *ESP32 Dev Module*, upload `parksync_esp32.ino`. Serial monitor at 115200 shows Wi-Fi, gateway and command logs.
8. **Website**: set `VITE_PARKSYNC_MODE=hardware` (local `.env.local` and Vercel) and restart / redeploy. Without it the console shows the simulator.
9. Open **Console → IoT monitoring**: ESP32 and Arduino should turn *Online*; **Ventilation** charts show real telemetry.

## Security

- The ESP32 holds **only** `HARDWARE_TOKEN`. No Supabase key of any kind is on the device; the gateway uses the service role server-side.
- TLS is verified against Google Trust Services *GTS Root R4* (`ca_cert.h`, valid to 2036), checked on 2026-12-04 to anchor the live `supabase.co` chain. If Supabase changes certificate authority, regenerate it from the issuer chain.
- If a board is lost or the token leaks, change `HARDWARE_INGEST_TOKEN` in Supabase and reflash.

## UART protocol (ESP32 ⇄ Uno, 9600 8N1)

Lines: `$TYPE,f1,f2,...*CS\n`, `CS` = XOR of the bytes between `$` and `*`, two hex digits. Lines stay under 60 bytes (Uno SoftwareSerial buffer is 64). Decimals are scaled integers: gains ×1000, temperature ×10.

| Direction | Message | Meaning |
| --- | --- | --- |
| ESP32 → Uno | `ZON,seq,idx,count,tenthsC,rpm` | Stage AUTO zone `idx` (applied with the matching `CFG`) |
| | `CFG,seq,mode,target,kp×1000,ki×1000,kd×1000,pwm` | Apply config atomically; mode `A`/`P`/`M` |
| | `FAN,seq,0\|1` | Fan enable |
| | `GET,seq` | Request current config and slots |
| | `LCD,seq,line,text` | Show ≤16 chars for 3 s |
| | `BEP,seq,pattern` | Buzzer: 1 ok, 2 deny, 3 alarm |
| Uno → ESP32 | `TEL,mode,t10,hum,target,rpm,duty,err,fan,flags` | Every 1 s; fan `N` on / `F` off / `X` fault; flags bit0 DHT ok, bit1 tach ok, bit2 failsafe, bit3 fan enabled |
| | `CUR,mode,target,kp,ki,kd,pwm,nZones,fanEnabled` | Every 10 s and after each change |
| | `SLT,bits` | IR occupancy, A1 = bit0 … A4 = bit3; on change and every 10 s |
| | `ACK,seq,OK` / `ACK,seq,ERR,code` | One per command (`RANGE`, `ZONES`, `UNKNOWN`) |
| | `EVT,code,detail` | `BOOT`, `DHTFAIL`, `DHTOK`, `TACHFAIL` |

Reliability: the ESP32 resends a command up to 3 times if no `ACK` arrives within 700 ms; the Uno re-ACKs a repeated `seq` without applying it twice. Website commands are acknowledged to Supabase only after the Uno's `ACK` (`ok:false` with a reason otherwise). Of several pending `SET_CONFIG` commands only the newest is applied; older ones are acknowledged as `superseded_by_<id>`. `GATE` commands are rejected with `no_barrier_installed` (this build has no barrier).

## Control behaviour (Uno)

- **PID**, every 100 ms: `duty = feed-forward(target) + Kp·e + I − Kd·d(rpm)/dt`, derivative on measurement (low-pass), integral clamped with conditional integration (anti-windup), output 0–255. Gains are in **PWM counts per rpm** — the website defaults (0.82/0.18/0.04) come from the simulator and are too aggressive for real hardware; tune on the bench (start around Kp 0.05, Ki 0.05, Kd 0) and then store your values from the website.
- **AUTO**: first zone whose upper bound is above the temperature, with 0.5 °C hysteresis. **MANUAL**: PWM as set, PID bypassed. **Fan off**: duty 0.
- **Safety in every mode**: ≥ 40 °C forces duty ≥ 200; DHT11 failing 3 times in a row → AUTO runs the top zone; duty ≥ 60 with no tach pulses for 3 s → fan FAULT, LCD warning and alarm beep; watchdog 2 s. Network loss does not stop control.
- PWM on Timer2 at 7.8 kHz on D3 (`OCR2B = 255 − duty` for the inverting stage). The buzzer uses `digitalWrite`, not `tone()`, which would take Timer2 from the fan.

## Keypad (ESP32)

| Keys | Action |
| --- | --- |
| `0–9` then `#` | 6-digit reservation PIN → verified by the website → `ACCESS OK A2` / `ACCESS DENIED` on the LCD + buzzer (digits are never shown) |
| `*` | Clear entry |
| `A` / `B` / `C` | Switch locally to AUTO / PID / MANUAL |
| `D` digits `#` | Set target RPM (PID, 500–4000) or PWM (MANUAL, 0–255) locally |

Local changes reach the website through telemetry (mode, target, gains); the Ventilation page's *Applied* row only tracks commands sent from the website.

## Bench checklist (to be done with the hardware)

1. Uno alone: LCD shows readings; fan follows MANUAL PWM; RPM plausible (2 pulses/rev); IR → `X` per slot on LCD line 2.
2. UART: ESP32 serial monitor shows `TEL`/`CUR`/`SLT` arriving; no checksum drops at rest.
3. Gateway: IoT monitoring shows ESP32 and Arduino *Online*; telemetry and humidity arrive.
4. Website commands: AUTO/PID/MANUAL, gains, zones and fan stop each go *Pending → Acknowledged*; unplugging the UART makes them *Failed* (`arduino_no_ack`).
5. Failsafes: disconnect DHT11 (top zone + `DHTFAIL`), stall the fan (FAULT + alarm), warm the sensor above 40 °C (duty ≥ 200 in MANUAL).
6. Parking: covering each IR sensor updates Live Parking within ~1 s.
7. Keypad: a confirmed reservation's PIN shows `ACCESS OK`; a wrong PIN shows `ACCESS DENIED`.
8. Tune PID gains, then save them from the website.

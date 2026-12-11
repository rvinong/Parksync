# PARKSYNC firmware

Temperature-responsive ventilation, parking sensors, keypad entry and the entrance barrier for the miniature parking enclosure.

**Architecture (local, v3):** the **Arduino Uno is the only hardware controller**. It talks to the laptop over **USB serial at 115200**. The laptop service (planned: `local-server/`, Phase 5) keeps the reservations and decides whether a keypad PIN may open the barrier. There is no Wi-Fi, ESP32 or cloud in the loop.

| Board | Sketch | Role |
| --- | --- | --- |
| Arduino Uno R3 | `arduino-uno/parksync_uno/` (`parksync-uno-3.0.0`) | Fan PID, DHT11, IR sensors, 4×3 keypad, LCD, buzzer, barrier servo. Keeps regulating the fan without the laptop |
| ESP32-WROOM-32 | `esp32-gateway/parksync_esp32/` | **Not used** in the local architecture. Kept for the cloud (Supabase) version; it does not speak the v3 USB protocol |

**Status:** the Uno sketch compiles (80 % flash, 52 % RAM, 983 bytes free for the stack). The servo was tested on its own; **this firmware has not yet been run on the hardware**, and the laptop service does not exist yet.

## 1. Wiring

| Signal | Connection |
| --- | --- |
| USB | Laptop. D0/D1 carry it: connect nothing else to them |
| Fan red | External +12 V (never the Arduino) |
| Fan black | 12 V supply ground, **joined to Arduino GND** |
| Fan yellow (tach) | **D2**, with 5.1 kΩ pull-up to 5 V |
| Fan blue (PWM) | PN2222A collector; emitter to GND; base from **D3** through your existing base resistor (inverting) |
| IR sensors, bays A1–A4 | **D4, D5, D6, D7** (active-low) |
| SG90 360° servo signal (orange/yellow) | **D8** |
| Servo red | **External regulated 5 V** (never the Uno 5 V pin); 470–1000 µF across it, at the servo |
| Servo brown/black | External 5 V GND, **joined to Arduino GND** |
| Active buzzer | **D9** |
| Keypad rows R1–R4 | **D10, D11, D12, D13** |
| Keypad columns C1–C3 | **A0, A2, A3** |
| Keypad column C4 (A, B, C, D) | **Not connected** |
| DHT11 data | **A1** |
| LCD 16×2 I2C (0x27) | **A4 SDA, A5 SCL**, 5 V, GND; add 100 nF + 10–47 µF across the LCD's VCC/GND |

Keypad: rows R1–R4 are the keys `1 2 3`, `4 5 6`, `7 8 9`, `* 0 #`; columns C1–C3 the first three key columns. On most 4×4 keypads the 8 header pins are R1 R2 R3 R4 C1 C2 C3 C4 from left to right (this matches your earlier ESP32 test order); **check yours** with test K1. Leave pin 8 (C4) unconnected.

Pin map: D0/D1 USB · D2 tach · D3 fan PWM · D4–D7 IR · D8 servo · D9 buzzer · D10–D13 keypad rows · A0/A2/A3 keypad columns · A1 DHT11 · A4/A5 LCD. **No pin is free.**

Timers and interrupts: Servo uses Timer1, the fan Timer2 (output on D3 only, so D11 is a plain keypad pin), `millis()` Timer0, the tachometer INT0, USB serial the hardware UART. No overlap. Servo disables `analogWrite` on D9/D10; neither uses it. **Never call `tone()`** (it takes Timer2). D13 also drives the on-board LED, which flickers during keypad scanning; this is harmless.

Grounds: fan 12 V supply, servo 5 V supply, LCD and Arduino share one ground, joined at one point. Keep the LCD's SDA/SCL wires short and away from the fan and servo wires.

Settings at the top of the sketch: `LCD_ADDRESS` (0x27; try 0x3F if blank), `PWM_INVERTED 1`, `IR_ACTIVE_LOW 1`, `PULSES_PER_REV 2`, `FF_RPM_AT_FULL`, the `SERVO_*` and `GATE_*` values.

## 2. Controller

**PWM.** Timer2, fast PWM with TOP = 79 → 25 kHz on D3. The PN2222A inverts, so D3 high = less fan. 25 kHz leaves 80 steps (1.25 %), so the sketch dithers between adjacent steps for a finer average. 0 % duty may not stop a 4-wire fan; many keep a minimum speed.

**RPM.** An interrupt counts tach edges (2 per revolution). Every 100 ms: rpm = pulses ÷ exact time between their edges, then a light low-pass. Windows that overlapped a DHT11 read (interrupts disabled) are discarded.

**PID**, every 100 ms, output in PWM percent:

```
error  = target − rpm
output = FF + Kp·error + I − Kd·d(rpm)/dt        clamped to 0…100 %
FF     = target / FF_RPM_AT_FULL × 100           (feed-forward estimate)
I      = I + Ki·error·dt                         (skipped while saturated or faulted; clamped ±100)
```

Units: `Kp` %/rpm, `Ki` %/(rpm·s), `Kd` %·s/rpm. The derivative uses the measured rpm (no spike on setpoint changes), is low-pass filtered, and is zero on the first sample.

**Starting gains:** Kp 0.0015 and Ki 0.00005 from your earlier PI controller, Kd 0 (untuned). Nothing here is a tuned result; expect to raise Ki during tuning.

**Modes**

| Mode | Behaviour |
| --- | --- |
| AUTO | Temperature picks the target from the zone table (default `<28 °C → 8000`, `<32 → 10000`, `<35 → 12000`, else `14000`; placeholders), 0.5 °C hysteresis; PID tracks it |
| PID | Target 500–18000 rpm from the laptop or the bench console; PID tracks it |
| MANUAL | Fixed PWM; PID bypassed; reported target is 0 |

**Safety and failures**

| Condition | Response |
| --- | --- |
| ≥ 40 °C | At least 80 % PWM in every mode |
| DHT11 fails 3 reads | AUTO runs the top zone; MANUAL stays ≥ 60 %; LCD shows `--.-C` |
| ≥ 30 % PWM and no tach pulses for 3 s | Fan FAULT: continuous alarm beep, LCD `FAN FAULT!`, integrator frozen |
| Laptop silent > 6 s | Fan control continues; LCD `NO PC`; keypad refuses entry (`NO LAPTOP-RETRY`) |
| Laptop silent > 30 s while MANUAL was set remotely | Reverts to AUTO |
| Reboot | Settings restored from EEPROM; saved MANUAL boots as AUTO; gate `UNKNOWN` |
| Firmware hang | 2 s watchdog |

## 3. USB protocol v1 (115200 8N1)

Frames: `$TYPE,f1,f2,...*CS\r\n`. `CS` is the XOR of every byte between `$` and `*`, as two hex digits. Frames are at most 60 bytes; bad checksums are dropped silently. Gains are integers × 1 000 000, temperature × 10.

**Only lines that start with `$` are protocol.** Other lines are the human bench console: its replies start with `#`, and the optional CSV log (`log 1`, off by default) starts with a digit. The service must ignore both.

**Laptop → Uno**

| Frame | Meaning | Reply |
| --- | --- | --- |
| `PNG,0` | Keep-alive, every 2 s. The Uno treats the laptop as gone after 6 s | none |
| `GET,seq` | (Re)connect: identify and report everything | `ACK`, `HEL`, `CUR`, `SLT`, `GST` |
| `ZON,seq,idx,count,tenthsC,rpm` | Stage an AUTO zone (applied by the `CFG` with the same seq) | none (`ACK ERR ZONES` if out of range) |
| `CFG,seq,mode,target,kp,ki,kd,pwm,nZones` | Apply settings atomically; `nZones` 0 = keep zones | `ACK`, then `CUR` |
| `FAN,seq,0/1` | Controller disable / enable | `ACK`, `CUR` |
| `GAT,seq,OPEN\|CLOSE\|STOP\|LOCK\|UNLOCK` | Barrier command | `ACK`, then `GST` |
| `SUM,seq,free,occupied,reserved` | Bay counts for the LCD (send on change and at least every 20 s; older than 30 s is ignored) | `ACK` |
| `PRS,seq,OK,A1` · `PRS,seq,DENY` · `PRS,seq,LOCK,secs` · `PRS,seq,ERR` | Answer to a keypad `PIN` request; `seq` is the request's | none |
| `LCD,seq,line,text` | 4-second message on line 0 or 1 | `ACK` |
| `BEP,seq,pattern` | Buzzer: 1 OK, 2 error, 4 click | `ACK` |

**Uno → laptop**

| Frame | When |
| --- | --- |
| `HEL,parksync-uno-3.0.0,1` | Boot and after `GET` (firmware, protocol version) |
| `TEL,mode,t10,hum,target,rpm,pwm255,error,fan,flags` | Every 1 s |
| `CUR,mode,target,kp,ki,kd,pwm255,nZones,fanEnabled` | Every 10 s and after changes |
| `SLT,bits` | IR occupancy (A1 = bit 0): on change (200 ms debounce) and every 10 s |
| `GST,state,locked` | Barrier `UNKNOWN CLOSED OPENING OPEN CLOSING FAULT`, locked 0/1: on change, after every `GAT`, every 10 s |
| `PIN,seq,123456` | Keypad entry submitted with `#` |
| `ACK,seq,OK` · `ACK,seq,ERR,code` | Codes: `RANGE`, `ZONES`, `UNKNOWN`; barrier `LOCKED`, `BUSY`, `HOME` |
| `EVT,code,detail` | `BOOT`, `DHTOK`, `DHTFAIL`, `TACHFAIL`, `GATEFAULT` |

`fan`: `N` running, `F` off, `X` fault. `flags`: 1 DHT ok, 2 tach ok, 4 sensor failsafe, 8 enabled, 16 laptop link ok.

**Reliability.**
- Commands carry a sequence number (1–255). The laptop resends a command after about 700 ms without `ACK`, up to 3 times.
- An identical resend (same seq and checksum) is re-acknowledged, not re-applied.
- `PRS` is not a command: it is accepted only for the `PIN` request still waiting, exactly once.
- The Uno resends an unanswered `PIN` once after 1.5 s, with the same seq. The laptop must answer a duplicate with the same result and count it as one attempt.
- The DHT11 read blocks interrupts for about 4 ms every 2 s, so a laptop byte arriving then can be lost. The checksum and resend cover this. The read is skipped while the arm moves or a PIN answer is due.
- Opening the port resets the Uno (DTR). The service should wait for `HEL`, then send `GET`.

**Traffic:** about 60 bytes per second from the Uno, well under 1 % of the link.

## 4. Keypad and PIN entry

| Keys | Action |
| --- | --- |
| `0`–`9` | Add a digit (click); the LCD shows `PIN: ****` (digits are never shown) |
| `*` | Clear the entry |
| `#` | Submit (exactly 6 digits) |

- **The Uno never decides who may enter.** `#` sends `PIN,seq,digits` to the laptop, and the barrier opens **only** after `PRS,seq,OK,<bay>` with the same seq. Any other reply, a late reply, or no reply within 3.5 s opens nothing.
- **Limits:** one submission every 2 s, and none while an answer is pending. A half-typed PIN is discarded after 20 s. The digits are wiped from memory right after sending. Lockout after repeated wrong PINs is the laptop's job (it answers `PRS LOCK`).
- **Without the laptop**, `#` shows `NO LAPTOP-RETRY` and sends nothing.
- **LCD results:**
  - `ACCESS OK A1` (one beep), then the gate opens.
  - `ACCESS DENIED`, `LOCKED 600s`, `NO RESPONSE`, `GATE LOCKED`, `PIN = 6 DIGITS`, `PLEASE WAIT` (two beeps).
- **After a granted PIN:**
  - Position unknown (power-up, STOP, fault): the arm is homed first (CLOSE), then opened.
  - It closes 5 s after the booked bay newly reports a car (`CAR_PARKED_MS`), or after 30 s (`AUTO_CLOSE_MS`).
  - An operator CLOSE, STOP or LOCK cancels the automatic close.
  - Nothing senses the gate area itself, so stand clear.

## 5. LCD

| Line | Normal | Overrides (timed messages win) |
| --- | --- | --- |
| 0 | `2/4 free  29.5C` (`NO PC` instead of the temperature when the laptop is silent) | `ACCESS OK A1` |
| 1 | `R 9850/10000 62%` (rpm / target / PWM) | `PIN: ****`, `CHECKING...`, gate messages (`GATE OPENING`), `FAN FAULT!`, results |

Free bays come from the laptop's `SUM` (which also counts reservations) while it is fresher than 30 s; otherwise 4 minus the occupied sensors.

**Garbage-character fix:** the LCD runs in 4-bit mode, so one glitched I2C transfer shifts every later byte and the screen fills with garbage. The firmware now:
- writes a line only when its text changed;
- re-synchronises the controller every 5 s, and immediately after an I2C timeout, with a short command sequence rather than `lcd.init()`;
- calls `lcd.init()` once, at boot.

Garbage may still flash briefly if the wiring is noisy (see section 1); it clears within 5 s.

## Barrier (SG90 360°, no limit switches)

The arm rests on the floor when closed and has no stop when open. The Uno cannot sense where it is: **Open and Closed are timed estimates.**

| Command | From | Behaviour |
| --- | --- | --- |
| OPEN | Only from `CLOSED` | Lift at `SERVO_OPEN_US` for `GATE_OPEN_MS` → `OPEN`. Already open/opening: accepted, not restarted. `CLOSING` → `BUSY`. `UNKNOWN`/`FAULT` → `HOME` (close first). Locked → `LOCKED` |
| CLOSE | From `OPEN` | Lower at `SERVO_CLOSE_US` for `GATE_CLOSE_MS`, then seat slowly at `SERVO_SEAT_US` for `GATE_SEAT_MS` → `CLOSED`. Every close re-references the arm on the floor without pushing into it for long |
| CLOSE | From `UNKNOWN`/`FAULT` | Homing: slow lowering for `GATE_HOME_MS` → `CLOSED` |
| CLOSE | Already closed/closing | Accepted, no movement (never drives into the floor) |
| STOP | Any | Immediate stop; a move in progress → `UNKNOWN` |
| LOCK / UNLOCK | Any | LOCK refuses every OPEN (keypad and laptop) until UNLOCK. It does not move the arm |

- Each move ends with neutral pulses for `GATE_STOP_MS`, then **no pulses at all** (the servo is detached). The arm is held only by gear friction; if it sags when open, lighten the arm.
- A move longer than `GATE_MAX_MS` stops the servo and reports `FAULT` (`EVT GATEFAULT`). Without sensors, a jammed or blocked arm is **not** detected.
- Boot state is `UNKNOWN`, with D8 held low (no pulses). A watchdog reset during a move also stops the arm.

### Barrier calibration

Use the Serial Monitor (115200, **Both NL & CR** or **Newline**) with the laptop service closed. Values live at the top of `parksync_uno.ino`; re-upload after each change.

1. **Supply.** Set the LM2596 (or 5 V supply) to 5.0 V with a meter before connecting the servo. If the Uno resets when the servo starts, the supply or its capacitor is too small.
2. **Neutral.** Temporarily set `SERVO_OPEN_US` to 1500 and run `gate close` then `gate open`: the arm must not creep. If it creeps, adjust `SERVO_STOP_US` (and the servo's trim potentiometer, if it has one) until it stays still; then restore `SERVO_OPEN_US`.
3. **Direction.** Arm on the floor: `gate close` (homing) → `CLOSED`, then `gate open`. If the arm pushes down, swap `SERVO_OPEN_US` and `SERVO_CLOSE_US` (and set `SERVO_SEAT_US` on the lowering side, e.g. 1650 instead of 1350).
4. **Open time.** Raise `GATE_OPEN_MS` in 100 ms steps until the arm stops just short of upright (there is no stop: stay short of over-travel).
5. **Close time.** Set `GATE_CLOSE_MS` so the fast part ends 1–2 cm above the floor; then `GATE_SEAT_MS` so the slow seat just touches the floor. If you hear the servo strain at the end, shorten `GATE_SEAT_MS`.
6. **Homing.** `GATE_HOME_MS` must lower the arm from fully open to the floor at seat speed. Test: `gate open`, `gate stop` halfway, `gate close`.
7. **Repeatability.** Run 20 open/close cycles; the open position must not creep higher. If it does, lengthen `GATE_SEAT_MS` slightly or slow `SERVO_OPEN_US` (e.g. 1700).

## 6. Upload

1. Arduino IDE libraries: **LiquidCrystal I2C** (Frank de Brabander) and **Servo** (bundled; with arduino-cli: `arduino-cli lib install Servo`).
2. Close any program that has the Uno's COM port open (Serial Monitor, later the laptop service).
3. Open `firmware/arduino-uno/parksync_uno/parksync_uno.ino`, board **Arduino Uno**, the Uno's port, **Upload**.
4. The ESP32 is not needed. If it is still wired, disconnect its UART wires from D10/D11: those pins are now keypad rows.

## 7. Serial Monitor and bench console

115200 baud, line ending **Newline** (or Both NL & CR). The numbers below are illustrations.

At boot the Uno prints protocol frames (not the old `# ready` text):

```
$HEL,parksync-uno-3.0.0,1*..
$EVT,BOOT,1*..
$CUR,A,12000,1500,50,0,0,4,1*..
$SLT,0*..
$GST,UNKNOWN,0*..
$TEL,A,295,61,10000,9850,158,150,N,11*..
```

Bench commands (replies start with `#`): `status`, `mode auto|pid|manual`, `rpm 12000`, `kp 0.002`, `ki 0.001`, `kd 0`, `pwm 40` (percent), `zone 1 28 8000`, `fan 0|1`, `gate open|close|stop|lock|unlock`, `link` (treat the Serial Monitor as the laptop for 120 s, for keypad tests), `log 0|1` (CSV at 10 rows/s for PID tuning), `defaults`.

Protocol frames can be typed too. Their checksums are already correct:

| Frame | Effect |
| --- | --- |
| `$PNG,0*45` | Keep-alive (laptop link for 6 s) |
| `$GET,1*4B` | Full report |
| `$GAT,2,CLOSE*36` · `$GAT,3,OPEN*75` · `$GAT,4,STOP*7E` · `$GAT,5,LOCK*6C` · `$GAT,6,UNLOCK*74` | Barrier |
| `$SUM,7,1,2,1*4E` | LCD shows `1/4 free` |
| `$PRS,1,OK,A1*38` | Grant the **first** keypad request after boot (seq 1), bay A1 |
| `$PRS,2,DENY*75` | Deny the second request |
| `$PRS,3,LOCK,600*73` | Answer the third request with a 600 s lockout |
| `$PRS,9,OK,A1*30` | Wrong seq: must be ignored |

## 8. Test procedure (fan and PID)

Record every run: `log 1`, Serial Monitor timestamps **off**, copy the CSV rows into a `.csv` file, then:

```
node --experimental-strip-types tools/analyze-response.ts run1.csv
```

It reports, per setpoint: rise time, overshoot, settling time (±2 %), steady-state error, mean absolute error, mean PWM, and deviation after first settling (disturbance).

**T0 Bring-up.** `mode manual`, then `pwm 100`, `60`, `30`: rpm must rise with PWM. If it falls, set `PWM_INVERTED 0`.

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

**T3 AUTO.** `mode auto`; warm the DHT11 gently and let it cool. The target must change at each boundary without flicker. The DHT11 reads whole degrees at most every 2 s.

**T8 Disturbance.** Hold PID 12000 (and repeat in AUTO). After 30 s steady, blow a hair dryer at the enclosure entrance for 20 s from a fixed distance, then record 60 s more. Report max deviation and recovery time. Keep the enclosure below damaging temperatures.

## 9. PID tuning

Change one gain at a time, repeat the same step (8000 → 12000), and keep the logs.

1. Calibrate `FF_RPM_AT_FULL` (T1).
2. `ki 0`, `kd 0`. Raise `kp`: 0.0015, 0.003, 0.006, 0.012 … until rpm oscillates, then halve it.
3. Raise `ki`: 0.00005, 0.0005, 0.001, 0.002, 0.004 … until steady-state error disappears within a few seconds without overshoot you cannot accept.
4. Only if overshoot remains, try `kd`: 0.00001, 0.00005, 0.0001. If rpm or PWM becomes jittery, reduce or return to 0.
5. Verify at 8000 and 16000, then repeat T8.

## 10. Manual hardware tests (Phase 4)

Do these with the Serial Monitor before the laptop service exists. Record pass/fail for each.

| # | Test | Pass when |
| --- | --- | --- |
| H1 | Upload, open Serial Monitor | `$HEL,parksync-uno-3.0.0,1*..` then `$CUR`, `$SLT`, `$GST,UNKNOWN,0`; `$TEL` once per second; no `#` text unless you type a command |
| H2 | Type `status` | `# parksync-uno-3.0.0 mode=…` lines; `laptop_link=0` |
| L1 | LCD at boot | `PARKSYNC` / `Starting...`, then `4/4 free  NO PC` (or fewer) and `R…` line |
| L2 | LCD over 10 minutes, fan running | No garbage; if garbage appears it clears within 5 s. Note how often |
| L3 | Type `$PNG,0*45` | Line 0 changes from `NO PC` to the temperature for 6 s |
| L4 | Type `$SUM,7,1,2,1*4E` | `ACK,7,OK`; line 0 `1/4 free` while you keep sending `$PNG,0*45` |
| K1 | Type `link`, press `1 2 3 4 5 6` | Each key clicks once; line 1 `PIN: ******`; holding a key gives one digit only |
| K2 | Press `*` | `PIN CLEARED`; entry gone |
| K3 | Press `1 2 3` then `#` | `PIN = 6 DIGITS`, two beeps, no `$PIN` frame |
| K4 | All 12 keys | Each digit appears once; if a row or column is dead or swapped, fix wiring or `KP_ROWS` / `KP_COLS` |
| P1 | Without `link` (or after 120 s), enter 6 digits + `#` | `NO LAPTOP-RETRY`, two beeps, **no** `$PIN` frame, gate does not move |
| P2 | `link`; `gate close` (wait `CLOSED`); type `$PRS,1,OK,A1*38` into the input box (do not send yet); enter 6 digits + `#`; press Enter within 3 s | `$PIN,1,<digits>*..`; then `ACCESS OK A1`, one beep, `$GST,OPENING`, `$GST,OPEN` |
| P3 | Enter a PIN + `#`, send nothing | `$PIN` frame, the same frame again after 1.5 s, then `NO RESPONSE` after 3.5 s; **gate does not move** |
| P4 | Enter a PIN + `#`, then send `$PRS,9,OK,A1*30` | Ignored (wrong seq); `NO RESPONSE`; gate does not move |
| P5 | Next request answered with the matching `$PRS,<seq>,DENY*..` (seq = the number in the `$PIN` line; compute its checksum, or reboot so it is 2 and use `$PRS,2,DENY*75`) | `ACCESS DENIED`, two beeps, no movement |
| P6 | Two `#` submissions within 2 s | Second shows `PLEASE WAIT`, no second `$PIN` frame |
| A1 | After P2 with the gate open, block IR sensor A1 | Gate closes about 5 s later (`$GST,CLOSING`, `$GST,CLOSED`) |
| A2 | After P2, leave bay A1 empty | Gate closes about 30 s after it opened |
| A3 | After P2, type `gate stop` before it closes | Auto-close cancelled; gate stays where it is |
| G1–G8 | Barrier tests below | As listed |
| I1 | Block each IR sensor in turn | `$SLT,1`, `2`, `4`, `8` in order A1–A4; LCD free count drops |
| F1 | T0 (PWM steps) | rpm rises with PWM; no `FAN FAULT!` with 12 V present |
| F2 | Unplug the tach wire at ≥ 30 % PWM | After 3 s: `FAN FAULT!`, continuous beep, `$EVT,TACHFAIL`; replug: alarm stops |
| D1 | Unplug the DHT11 | After about 6 s: `$EVT,DHTFAIL`, LCD `--.-C`, fan goes to the top zone in AUTO |
| W1 | Type `gate open` and keep the console idle for 1 minute | No reset (a `$HEL` would mean the watchdog fired) |

**Barrier tests**

| # | Test | Pass when |
| --- | --- | --- |
| G1 | Power-up | `$GST,UNKNOWN,0`; the arm does not move |
| G2 | `gate open` before any close | `# gate OPEN -> HOME`; no movement |
| G3 | `gate close` | Slow homing, `CLOSED`, no straining sound at the end |
| G4 | `gate open` / `gate close` × 20 | Same open height each time; no creep while stopped |
| G5 | `gate open` twice quickly | Second accepted, arm does not restart |
| G6 | `gate close` during opening | `BUSY`; the open completes |
| G7 | `gate stop` mid-move | Stops at once, `UNKNOWN`; next `gate open` → `HOME` |
| G8 | `gate lock`, `gate open` | `LOCKED`, no movement; `gate unlock` then works |

## 11. Troubleshooting

| Symptom | Check |
| --- | --- |
| Servo does not move but the state goes `OPENING` → `OPEN` | 5 V at the servo (meter), servo GND joined to Arduino GND, signal on D8; is the supply that feeds the LM2596 switched on? |
| Uno resets when the servo or fan starts | Supply too weak; servo must not use the Uno 5 V pin; add 470–1000 µF at the servo |
| rpm always 0, FAN FAULT | 12 V present, common ground, yellow on D2, 5.1 kΩ to **5 V** |
| rpm about double or half | `PULSES_PER_REV`, tach wiring |
| Fan speed falls as PWM rises | `PWM_INVERTED` |
| LCD blank | Address 0x3F; contrast potentiometer on the backpack |
| LCD garbage that keeps returning | Wire length and routing, decoupling capacitors at the LCD, common ground; how often it happens tells you how noisy the wiring is |
| A key gives the wrong digit or nothing | Keypad header order; swap entries in `KP_ROWS` / `KP_COLS` |
| `NO LAPTOP-RETRY` | No `PNG` received in 6 s (service not running, or use `link` on the bench) |
| `DHT11 FAIL` / `--.-C` | Data on A1, power, module pull-up |
| Oscillation | Lower Ki, then Kp; check `FF_RPM_AT_FULL` |
| Upload fails "port busy" | Close the Serial Monitor or the laptop service |

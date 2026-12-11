// PARKSYNC — Arduino Uno, the only hardware controller (local USB architecture, protocol v1).
// Fan PID loop, four parking sensors, keypad, LCD, buzzer and entrance barrier all run here. The laptop service
// (USB serial, 115200) stores reservations and DECIDES WHO MAY ENTER: a typed PIN is sent to it, and the barrier opens
// only after a matching "PRS ... OK" reply. With the laptop gone the fan keeps regulating; the keypad refuses entry.
//
// Fan PF40281BX-D08U-S99: red = external +12 V, black = GND (common with Arduino), yellow = tach, blue = PWM.
// Pins: D0/D1 USB serial (nothing else) · D2 tach (INT0, 5.1 k pull-up to 5 V, 2 pulses/rev)
//       D3 fan PWM via PN2222A (inverting), Timer2 25 kHz · D4–D7 IR sensors (bays A1–A4) · D8 SG90 360° servo
//       D9 active buzzer · D10–D13 keypad rows R1–R4 · A0/A2/A3 keypad columns C1–C3 (A–D column not connected)
//       A1 DHT11 · A4/A5 LCD 16x2 I2C (0x27)
// Serial: lines starting with '$' are protocol frames. Anything else is the human bench console (type "help");
// its replies start with '#', and the optional CSV log ("log 1") starts with a digit, so the service can ignore both.
// Libraries: LiquidCrystal I2C (Frank de Brabander), Servo (bundled with the Arduino IDE).

#include <Wire.h>
#include <EEPROM.h>
#include <LiquidCrystal_I2C.h>
#include <Servo.h>
#include <avr/wdt.h>

#define FW_VERSION   "parksync-uno-3.0.0"
#define PROTO_VER    1
#define SERIAL_BAUD  115200

// ── Hardware configuration ───────────────────────────────────────────────────────────────────────────────────────
#define PIN_TACH     2
#define PIN_FAN_PWM  3
#define PIN_SERVO    8
#define PIN_BUZZER   9
#define PIN_DHT      A1
const uint8_t PIN_IR[4] = {4, 5, 6, 7};
const uint8_t KP_ROWS[4] = {10, 11, 12, 13};                  // outputs, idle HIGH
const uint8_t KP_COLS[3] = {A0, A2, A3};                      // inputs with pull-ups
const char KP_KEYS[4][3] = {{'1', '2', '3'}, {'4', '5', '6'}, {'7', '8', '9'}, {'*', '0', '#'}};

#define LCD_ADDRESS     0x27          // try 0x3F if blank
#define PWM_INVERTED    1             // PN2222A inverts: D3 HIGH pulls the fan's PWM wire LOW
#define IR_ACTIVE_LOW   1
#define PULSES_PER_REV  2
#define PWM_TOP         79            // 16 MHz / 8 / (79 + 1) = 25 kHz

// ── Controller configuration ─────────────────────────────────────────────────────────────────────────────────────
#define RPM_SET_MIN        500
#define RPM_SET_MAX        18000
#define CONTROL_MS         100        // fixed PID sample interval
#define USE_FEEDFORWARD    1
#define FF_RPM_AT_FULL     16000.0f   // CALIBRATE: rpm your fan reaches at 100 % PWM (see firmware/README.md)
#define D_FILTER_ALPHA     0.3f       // derivative low-pass (1 = none)
#define RPM_FILTER_ALPHA   0.5f       // rpm low-pass, ≈0.15 s
#define TACH_MIN_PERIOD_US 1200UL     // shorter edges are noise (25 000 rpm)
#define TACH_STOP_US       300000UL   // no edge for this long = 0 rpm

// ── Safety (apply in every mode) ─────────────────────────────────────────────────────────────────────────────────
#define OVERTEMP_C10        400       // 40.0 °C
#define OVERTEMP_MIN_PCT    80.0f
#define NOSENSOR_MIN_PCT    60.0f     // MANUAL with a failed DHT11 never drops below this
#define FAULT_MIN_PCT       30.0f     // above this with no tach pulses for FAULT_MS = fan fault
#define FAULT_MS            3000UL
#define DHT_FAIL_LIMIT      3
#define LINK_TIMEOUT_MS     6000UL    // laptop considered gone (it sends PNG every 2 s)
#define MANUAL_FALLBACK_MS  30000UL   // remote MANUAL reverts to AUTO if the laptop stays gone

// ── Keypad and entry ─────────────────────────────────────────────────────────────────────────────────────────────
#define KP_SCAN_MS        10
#define KP_DEBOUNCE_MS    30
#define PIN_LEN           6
#define PIN_IDLE_MS       20000UL     // a half-typed PIN is discarded after this
#define PIN_MIN_GAP_MS    2000UL      // at most one submission per 2 s (the laptop also locks out after 5 failures)
#define PIN_RESEND_MS     1500UL      // no PRS yet: resend the same request once (same seq)
#define PIN_REPLY_MS      3500UL      // no PRS at all: "NO RESPONSE", nothing opens
#define AUTO_CLOSE_MS     30000UL     // after a keypad entry, close after this long at the latest...
#define CAR_PARKED_MS     5000UL      // ...or this long after the booked bay starts reporting a vehicle

#define EEPROM_MAGIC 0x5B

// ── Barrier (SG90 continuous rotation, NO limit switches) ────────────────────────────────────────────────────────
// The arm rests on the floor when closed and has no stop when open, so position is a TIMED ESTIMATE. Every close
// ends with a short slow "seat" onto the floor, which re-references the arm without pushing against it for long.
// Pulses are switched off after every move (a continuous servo needs no holding pulse; jittery pulses would creep).
// CALIBRATE every value below on the real gate — see firmware/README.md "Barrier calibration".
#define SERVO_STOP_US    1500   // neutral (sent briefly at the end of each move)
#define SERVO_OPEN_US    1800   // direction that lifts the arm
#define SERVO_CLOSE_US   1200   // direction that lowers the arm
#define SERVO_SEAT_US    1350   // slow lowering: final seat and homing
#define GATE_OPEN_MS     900    // floor -> open. No stopper when open: keep it short of over-travel
#define GATE_CLOSE_MS    700    // open -> just above the floor at full speed
#define GATE_SEAT_MS     350    // slow seat onto the floor (keep short: never keep driving into the floor)
#define GATE_HOME_MS     1200   // slow lowering from an unknown position (after power-up or STOP)
#define GATE_STOP_MS     60     // neutral pulses before the servo is released
#define GATE_MAX_MS      4000   // a single move longer than this is a fault
#if GATE_OPEN_MS > GATE_MAX_MS || GATE_CLOSE_MS + GATE_SEAT_MS > GATE_MAX_MS || GATE_HOME_MS > GATE_MAX_MS
#error "Barrier move durations must stay below GATE_MAX_MS"
#endif

struct Zone { int16_t maxC10; int16_t rpm; };      // upper temperature bound (0.1 °C) → fan rpm
struct Config {
  uint8_t magic;
  char mode;                                       // 'A' AUTO, 'P' PID, 'M' MANUAL
  int16_t target;                                  // rpm for PID mode
  int32_t kpU, kiU, kdU;                           // gains × 1 000 000
  uint8_t manualPwm;                               // 0–255
  uint8_t nZones;
  Zone zones[6];
  uint8_t sum;
};
// Kp / Ki are the values from the earlier PI controller, as a starting point only. Kd is untuned (0).
const Config DEFAULTS = {EEPROM_MAGIC, 'A', 12000, 1500, 50, 0, 0, 4, {{280, 8000}, {320, 10000}, {350, 12000}, {1250, 14000}}, 0};

enum GateState : uint8_t { G_UNKNOWN, G_CLOSED, G_OPENING, G_OPEN, G_CLOSING, G_FAULT };
const char *const GATE_NAME[] = {"UNKNOWN", "CLOSED", "OPENING", "OPEN", "CLOSING", "FAULT"};

Servo gateServo;
LiquidCrystal_I2C lcd(LCD_ADDRESS, 16, 2);

Config cfg;
Zone staged[6]; uint8_t stagedCount = 0, stagedSeq = 0, stagedMask = 0;
bool fanEnabled = true;
uint8_t lastSeq = 0, lastCs = 0;
uint32_t lastPcMs = 0; bool manualFromLink = false;

volatile uint32_t edgeCount = 0, edgeUs = 0;
uint32_t baseCount = 0, baseUs = 0; bool tachDirty = true;
float rpmF = 0, rpmPrev = 0, integ = 0, dFilt = 0, outPct = 0; bool dPrimed = false; uint32_t lastMeasUs = 0;
int16_t target = 0;

int16_t tempC10 = 0; uint8_t humidity = 0, dhtFails = DHT_FAIL_LIMIT; bool dhtOk = false;
int8_t autoZone = -1; bool fanFault = false; uint32_t noTachSince = 0;
uint8_t slotBits = 0, slotRaw = 0; uint32_t slotChangedAt = 0;
uint8_t sumFree = 0; uint32_t sumAt = 0;                       // availability from the laptop (includes reservations)
char lcdMsg[2][17]; uint32_t lcdMsgUntil[2] = {0, 0};
uint8_t beepPattern = 0; uint32_t beepStart = 0;
char rx[64]; uint8_t rxLen = 0; bool logOn = false;

GateState gate = G_UNKNOWN; bool gateLocked = false, gateSeating = false, gateHoming = false;
uint32_t gateMoveStart = 0, gatePhaseStart = 0, gateReleaseAt = 0;

char pinBuf[PIN_LEN + 1]; uint8_t pinLen = 0; uint32_t pinTouchedAt = 0;
char pinSent[PIN_LEN + 1]; bool pinPending = false, pinResent = false; uint8_t pinSeq = 0; uint32_t pinSentAt = 0, lastSubmitAt = 0;
struct { bool active = false; int8_t slot = -1; bool wasOccupied = false; uint32_t openedAt = 0, parkedAt = 0; } autoClose;
bool openPending = false; uint32_t openPendingAt = 0;

// ── Fan PWM: Timer2 fast PWM, TOP = OCR2A, output on OC2B (D3). OC2A stays disconnected, so D11 is a keypad row. ──
void pwmBegin() {
  pinMode(PIN_FAN_PWM, OUTPUT);
  TCCR2A = _BV(WGM21) | _BV(WGM20);
  TCCR2B = _BV(WGM22) | _BV(CS21);
  OCR2A = PWM_TOP;
}
// counts = number of timer ticks D3 is HIGH per period (0…80). The two ends are driven as plain pin levels because
// fast PWM cannot produce an exact 0 %.
void pwmCounts(uint8_t counts) {
  if (counts == 0) { TCCR2A &= ~_BV(COM2B1); digitalWrite(PIN_FAN_PWM, LOW); }
  else if (counts > PWM_TOP) { TCCR2A &= ~_BV(COM2B1); digitalWrite(PIN_FAN_PWM, HIGH); }
  else { OCR2B = counts - 1; TCCR2A |= _BV(COM2B1); }
}
// 25 kHz leaves only 80 steps (1.25 %, roughly 200 rpm). Dithering between adjacent steps gives finer average duty.
void pwmDither() {
  static uint32_t last = 0; static float acc = 0;
  if (micros() - last < 4000) return;
  last = micros();
  float high = (PWM_INVERTED ? 100.0f - outPct : outPct) * (PWM_TOP + 1) / 100.0f;
  acc += high;
  uint8_t n = (uint8_t)acc; acc -= n;
  pwmCounts(n > PWM_TOP + 1 ? PWM_TOP + 1 : n);
}
uint8_t duty255() { return (uint8_t)(outPct * 2.55f + 0.5f); }

// ── Tachometer ───────────────────────────────────────────────────────────────────────────────────────────────────
void onTach() {
  uint32_t now = micros();
  if (now - edgeUs < TACH_MIN_PERIOD_US) return;
  edgeUs = now; edgeCount++;
}
// rpm = whole pulses since the last step / the exact time between their edges. The DHT11 read disables interrupts,
// which skews edge timestamps, so a window that overlapped it is discarded (tachDirty).
// Returns true when rpmF holds a new measurement.
bool measureRpm() {
  noInterrupts(); uint32_t c = edgeCount, t = edgeUs; interrupts();
  if (tachDirty) { tachDirty = false; baseCount = c; baseUs = t; return false; }
  float raw;
  if (c != baseCount) {
    uint32_t n = c - baseCount, span = t - baseUs; baseCount = c; baseUs = t;
    if (span == 0 || span > 1000000UL) return false;      // first edges after standstill: just re-baseline
    raw = (float)n * 60000000.0f / ((float)PULSES_PER_REV * span);
  } else if (micros() - t > TACH_STOP_US) raw = 0;
  else return false;
  rpmF = (raw == 0 || rpmF == 0) ? raw : rpmF + RPM_FILTER_ALPHA * (raw - rpmF);
  return true;
}

// ── DHT11 ────────────────────────────────────────────────────────────────────────────────────────────────────────
bool readDht11(int16_t &t10, uint8_t &h) {
  uint8_t data[5] = {0};
  pinMode(PIN_DHT, OUTPUT); digitalWrite(PIN_DHT, LOW); delay(20);   // required start pulse
  digitalWrite(PIN_DHT, HIGH); delayMicroseconds(30); pinMode(PIN_DHT, INPUT_PULLUP);
  const uint16_t TIMEOUT = 0xFFFF;
  auto span = [](uint8_t level) -> uint16_t { uint16_t c = 0; while (digitalRead(PIN_DHT) == level) if (++c >= 2000) return 0xFFFF; return c; };
  noInterrupts();                                                     // ≈4 ms; a bit is 1 if its HIGH outlasts its LOW
  bool ok = span(HIGH) != TIMEOUT && span(LOW) != TIMEOUT && span(HIGH) != TIMEOUT;
  for (uint8_t i = 0; ok && i < 40; i++) {
    uint16_t low = span(LOW), high = span(HIGH);
    if (low == TIMEOUT || high == TIMEOUT) { ok = false; break; }
    data[i / 8] <<= 1; if (high > low) data[i / 8] |= 1;
  }
  interrupts();
  tachDirty = true;
  if (!ok || (uint8_t)(data[0] + data[1] + data[2] + data[3]) != data[4]) return false;
  if (data[0] == 0 || data[0] > 100 || data[2] > 60) return false;     // implausible
  h = data[0]; t10 = data[2] * 10 + data[3] % 10;
  return true;
}
void readSensors() {
  int16_t t; uint8_t h;
  if (readDht11(t, h)) { tempC10 = t; humidity = h; if (!dhtOk) sendEvent("DHTOK", t); dhtOk = true; dhtFails = 0; return; }
  if (dhtFails < 255) dhtFails++;
  if (dhtFails >= DHT_FAIL_LIMIT && dhtOk) { dhtOk = false; sendEvent("DHTFAIL", dhtFails); }
}

// ── Configuration ────────────────────────────────────────────────────────────────────────────────────────────────
uint8_t checksum(const Config &c) { const uint8_t *p = (const uint8_t *)&c; uint8_t s = 0; for (size_t i = 0; i + 1 < sizeof(Config); i++) s += p[i]; return s; }
const char *invalid(const Config &c) {
  if (c.mode != 'A' && c.mode != 'P' && c.mode != 'M') return "RANGE";
  if (c.target < RPM_SET_MIN || c.target > RPM_SET_MAX) return "RANGE";
  if (c.kpU < 0 || c.kiU < 0 || c.kdU < 0 || c.kpU > 100000000L || c.kiU > 100000000L || c.kdU > 100000000L) return "RANGE";
  if (c.nZones < 1 || c.nZones > 6) return "ZONES";
  for (uint8_t i = 0; i < c.nZones; i++)
    if (c.zones[i].rpm < RPM_SET_MIN || c.zones[i].rpm > RPM_SET_MAX || (i && c.zones[i].maxC10 <= c.zones[i - 1].maxC10)) return "ZONES";
  return nullptr;
}
void saveConfig() { cfg.magic = EEPROM_MAGIC; cfg.sum = checksum(cfg); EEPROM.put(0, cfg); }   // put() writes changed bytes only
void loadConfig() {
  EEPROM.get(0, cfg);
  if (cfg.magic != EEPROM_MAGIC || cfg.sum != checksum(cfg) || invalid(cfg)) cfg = DEFAULTS;
  if (cfg.mode == 'M') cfg.mode = 'A';                                 // never boot into open-loop control
}
void resetController() { integ = 0; dFilt = 0; dPrimed = false; autoZone = -1; }
const char *applyConfig(const Config &next, bool fromLink) {
  const char *err = invalid(next);
  if (err) return err;
  if (next.mode != cfg.mode) resetController();
  cfg = next; manualFromLink = fromLink && cfg.mode == 'M';
  saveConfig();
  return nullptr;
}

// ── LCD messages (drawn by updateLcd) ────────────────────────────────────────────────────────────────────────────
void lcdShow(uint8_t line, const char *text, uint16_t ms) {
  strncpy(lcdMsg[line], text, 16); lcdMsg[line][16] = 0; lcdMsgUntil[line] = millis() + ms;
}
void lcdShowP(uint8_t line, PGM_P text, uint16_t ms) {      // same, for a text kept in flash (PSTR)
  strncpy_P(lcdMsg[line], text, 16); lcdMsg[line][16] = 0; lcdMsgUntil[line] = millis() + ms;
}

// ── Barrier ──────────────────────────────────────────────────────────────────────────────────────────────────────
bool gateMoving() { return gate == G_OPENING || gate == G_CLOSING; }
void sendGate() { char b[24]; snprintf_P(b, sizeof b, PSTR("GST,%s,%u"), GATE_NAME[gate], gateLocked); sendLine(b); }
void gateSet(GateState next) {
  if (next == gate) return;
  gate = next; sendGate();
  char m[17]; snprintf_P(m, sizeof m, PSTR("GATE %s%s"), GATE_NAME[gate], gateLocked ? " L" : ""); lcdShow(1, m, 3000);
  if (gate == G_OPEN && autoClose.active && !autoClose.openedAt) {
    autoClose.openedAt = millis(); autoClose.wasOccupied = autoClose.slot >= 0 && ((slotBits >> autoClose.slot) & 1);
  }
  if (logOn) { Serial.print(F("# gate ")); Serial.println(GATE_NAME[gate]); }
}
void servoDrive(uint16_t us) {
  if (!gateServo.attached()) gateServo.attach(PIN_SERVO, 1000, 2000);
  gateServo.writeMicroseconds(us); gateReleaseAt = 0;
}
// Neutral for a few pulses, then no pulses at all (released in gateUpdate).
void servoStop() { if (gateServo.attached()) { gateServo.writeMicroseconds(SERVO_STOP_US); gateReleaseAt = millis() + GATE_STOP_MS; } }
void gateStartClose() {
  gateMoveStart = gatePhaseStart = millis();
  gateHoming = gate != G_OPEN; gateSeating = gateHoming;             // unknown position: only the slow seat
  servoDrive(gateHoming ? SERVO_SEAT_US : SERVO_CLOSE_US);
  gateSet(G_CLOSING); beep(1);
}
// Returns nullptr when accepted (including "already there"), otherwise an error code for the ACK.
const char *gateCommand(const char *action) {
  if (!strcmp_P(action, PSTR("STOP"))) { bool was = gateMoving(); servoStop(); if (was) gateSet(G_UNKNOWN); return nullptr; }
  if (!strcmp_P(action, PSTR("LOCK"))) { gateLocked = true; sendGate(); return nullptr; }
  if (!strcmp_P(action, PSTR("UNLOCK"))) { gateLocked = false; sendGate(); return nullptr; }
  if (!strcmp_P(action, PSTR("OPEN"))) {
    if (gateLocked) return "LOCKED";
    if (gate == G_OPEN || gate == G_OPENING) return nullptr;         // duplicate: never restart a move
    if (gate == G_CLOSING) return "BUSY";
    if (gate != G_CLOSED) return "HOME";                              // unknown position: CLOSE first
    gateMoveStart = gatePhaseStart = millis(); servoDrive(SERVO_OPEN_US); gateSet(G_OPENING); beep(1);
    return nullptr;
  }
  if (!strcmp_P(action, PSTR("CLOSE"))) {
    if (gate == G_CLOSED || gate == G_CLOSING) return nullptr;       // already down: do not push into the floor
    if (gate == G_OPENING) return "BUSY";
    gateStartClose();
    return nullptr;
  }
  return "UNKNOWN";
}
// Operator commands (laptop or bench console) take over from a keypad entry in progress.
const char *operatorGate(const char *action) {
  if (strcmp_P(action, PSTR("OPEN")) && strcmp_P(action, PSTR("UNLOCK"))) { autoClose.active = false; openPending = false; }
  return gateCommand(action);
}
void gateUpdate() {
  uint32_t now = millis();
  if (gateReleaseAt && (int32_t)(now - gateReleaseAt) >= 0) { gateServo.detach(); digitalWrite(PIN_SERVO, LOW); gateReleaseAt = 0; }
  if (!gateMoving()) return;
  if (now - gateMoveStart > GATE_MAX_MS) { servoStop(); gateSet(G_FAULT); sendEvent("GATEFAULT", 1); beep(3); return; }
  uint32_t phase = now - gatePhaseStart;
  if (gate == G_OPENING && phase >= GATE_OPEN_MS) { servoStop(); gateSet(G_OPEN); }
  else if (gate == G_CLOSING && !gateSeating && phase >= GATE_CLOSE_MS) { gateSeating = true; gatePhaseStart = now; servoDrive(SERVO_SEAT_US); }
  else if (gate == G_CLOSING && gateSeating && phase >= (gateHoming ? GATE_HOME_MS : GATE_SEAT_MS)) { servoStop(); gateSet(G_CLOSED); }
}

// ── Entry after a granted PIN: open (homing first if needed), then close once the car has parked ────────────────
void admit(int8_t slot) {
  if (gateLocked) { lcdShowP(1, PSTR("GATE LOCKED"), 4000); beep(2); return; }
  autoClose.active = true; autoClose.slot = slot; autoClose.parkedAt = 0;
  autoClose.openedAt = gate == G_OPEN ? millis() : 0;
  autoClose.wasOccupied = slot >= 0 && ((slotBits >> slot) & 1);
  if (gate == G_CLOSED) gateCommand("OPEN");
  else if (gate != G_OPEN && gate != G_OPENING) {                     // unknown, fault or closing: reach CLOSED first
    openPending = true; openPendingAt = millis();
    if (gate != G_CLOSING) gateCommand("CLOSE");
  }
}
void entryTick() {
  uint32_t now = millis();
  if (openPending) {
    if (gate == G_CLOSED) { openPending = false; if (gateCommand("OPEN")) { autoClose.active = false; lcdShowP(1, PSTR("GATE ERROR"), 4000); beep(2); } }
    else if (now - openPendingAt > 6000) { openPending = false; autoClose.active = false; lcdShowP(1, PSTR("GATE ERROR"), 4000); beep(2); }
  }
  if (!autoClose.active || openPending) return;
  if (!autoClose.openedAt) { if (gate != G_OPENING) autoClose.active = false; return; }     // never opened
  if (gate != G_OPEN) { autoClose.active = false; return; }                                 // someone else moved it
  bool occupied = autoClose.slot >= 0 && ((slotBits >> autoClose.slot) & 1);
  if (occupied && !autoClose.wasOccupied && !autoClose.parkedAt) autoClose.parkedAt = now;
  if ((autoClose.parkedAt && now - autoClose.parkedAt > CAR_PARKED_MS) || now - autoClose.openedAt > AUTO_CLOSE_MS) {
    autoClose.active = false; gateCommand("CLOSE");
  }
}

// ── Laptop link (protocol frames) ────────────────────────────────────────────────────────────────────────────────
uint32_t benchLinkUntil = 0;                                   // "link" bench command: Serial Monitor testing only
bool linkOk() { return (lastPcMs && millis() - lastPcMs < LINK_TIMEOUT_MS) || (benchLinkUntil && (int32_t)(benchLinkUntil - millis()) > 0); }
void sendLine(const char *body) {                       // body without '$' and '*CS'
  uint8_t cs = 0; for (const char *p = body; *p; p++) cs ^= (uint8_t)*p;
  char tail[6]; snprintf_P(tail, sizeof tail, PSTR("*%02X"), cs);
  Serial.print('$'); Serial.print(body); Serial.println(tail);
}
void ack(uint8_t seq, const char *err) {
  char b[28]; if (err) snprintf_P(b, sizeof b, PSTR("ACK,%u,ERR,%s"), seq, err); else snprintf_P(b, sizeof b, PSTR("ACK,%u,OK"), seq);
  sendLine(b);
}
void sendHello() { char b[40]; snprintf_P(b, sizeof b, PSTR("HEL,%s,%u"), FW_VERSION, PROTO_VER); sendLine(b); }
void sendCur() {
  char b[60]; snprintf_P(b, sizeof b, PSTR("CUR,%c,%d,%ld,%ld,%ld,%u,%u,%u"), cfg.mode, cfg.target, cfg.kpU, cfg.kiU, cfg.kdU, cfg.manualPwm, cfg.nZones, fanEnabled);
  sendLine(b);
}
void sendSlots() { char b[12]; snprintf_P(b, sizeof b, PSTR("SLT,%u"), slotBits); sendLine(b); }
void sendEvent(const char *code, int detail) { char b[28]; snprintf_P(b, sizeof b, PSTR("EVT,%s,%d"), code, detail); sendLine(b); }
uint8_t statusFlags() { return (dhtOk ? 1 : 0) | (fanFault ? 0 : 2) | ((!dhtOk && cfg.mode != 'P') ? 4 : 0) | (fanEnabled ? 8 : 0) | (linkOk() ? 16 : 0); }
char fanLetter() { return fanFault ? 'X' : (fanEnabled && outPct > 0) ? 'N' : 'F'; }
void sendTelemetry() {                                   // TEL,mode,t10,hum,target,rpm,duty,error,fan,flags
  int16_t rpm = (int16_t)(rpmF + 0.5f);
  char b[60]; snprintf_P(b, sizeof b, PSTR("TEL,%c,%d,%u,%d,%d,%u,%d,%c,%u"), cfg.mode, tempC10, humidity, target, rpm, duty255(), target - rpm, fanLetter(), statusFlags());
  sendLine(b);
}
void sendPin() { char b[20]; snprintf_P(b, sizeof b, PSTR("PIN,%u,%s"), pinSeq, pinSent); sendLine(b); }

uint8_t split(char *s, char *f[], uint8_t max) { uint8_t n = 0; f[n++] = s; for (char *p = s; *p && n < max; p++) if (*p == ',') { *p = 0; f[n++] = p + 1; } return n; }

// Laptop answer to a PIN request. Only a reply to the request in flight counts; anything else is ignored.
void handlePrs(uint8_t seq, char *f[], uint8_t n) {
  if (!pinPending || seq != pinSeq || n < 3) return;
  pinPending = false; memset(pinSent, 0, sizeof pinSent);
  char m[17];
  if (!strcmp_P(f[2], PSTR("OK"))) {
    const char *slot = n >= 4 ? f[3] : "";
    snprintf_P(m, sizeof m, PSTR("ACCESS OK %s"), slot); lcdShow(0, m, 5000); beep(1);
    admit(slot[0] == 'A' && slot[1] >= '1' && slot[1] <= '4' && !slot[2] ? slot[1] - '1' : -1);
  } else if (!strcmp_P(f[2], PSTR("LOCK"))) {
    snprintf_P(m, sizeof m, PSTR("LOCKED %us"), n >= 4 ? (unsigned)atoi(f[3]) : 0); lcdShow(1, m, 4000); beep(2);
  } else if (!strcmp_P(f[2], PSTR("DENY"))) { lcdShowP(1, PSTR("ACCESS DENIED"), 4000); beep(2); }
  else { lcdShowP(1, PSTR("TRY AGAIN"), 4000); beep(2); }
}

void handleLine(char *line) {
  char *star = strrchr(line, '*'); if (!star || star - line < 2) return;
  *star = 0; uint8_t cs = 0; for (char *p = line + 1; *p; p++) cs ^= (uint8_t)*p;
  if (cs != (uint8_t)strtoul(star + 1, nullptr, 16)) return;           // corrupted: the laptop resends
  lastPcMs = millis();
  char *f[10]; uint8_t n = split(line + 1, f, 10);
  const char *t = f[0];
  uint8_t seq = n > 1 ? atoi(f[1]) : 0;

  if (!strcmp_P(t, PSTR("PNG"))) return;                                       // keep-alive
  if (!strcmp_P(t, PSTR("PRS"))) { handlePrs(seq, f, n); return; }             // not a command: no ACK, no duplicate check
  if (!strcmp_P(t, PSTR("ZON")) && n >= 6) {                                   // ZON,seq,idx,count,tenthsC,rpm
    uint8_t idx = atoi(f[2]), cnt = atoi(f[3]);
    if (cnt < 1 || cnt > 6 || idx >= cnt) { ack(seq, "ZONES"); return; }
    if (stagedSeq != seq) { stagedSeq = seq; stagedMask = 0; }
    staged[idx].maxC10 = atoi(f[4]); staged[idx].rpm = atoi(f[5]); stagedCount = cnt; stagedMask |= 1 << idx;
    return;
  }
  if (!strcmp_P(t, PSTR("GET"))) { lastSeq = 0; ack(seq, nullptr); sendHello(); sendCur(); sendSlots(); sendGate(); return; }   // laptop (re)connected
  if (seq && seq == lastSeq && cs == lastCs) { ack(seq, nullptr); if (!strcmp_P(t, PSTR("GAT"))) sendGate(); return; }   // resend: do not re-apply

  const char *err = nullptr;
  if (!strcmp_P(t, PSTR("CFG")) && n >= 9) {                                   // CFG,seq,mode,target,kp,ki,kd,pwm,nZones
    long target_ = atol(f[3]), pwm = atol(f[7]); uint8_t nz = atoi(f[8]);
    Config next = cfg;
    next.mode = f[2][0]; next.kpU = atol(f[4]); next.kiU = atol(f[5]); next.kdU = atol(f[6]);
    if (target_ < RPM_SET_MIN || target_ > RPM_SET_MAX || pwm < 0 || pwm > 255) err = "RANGE";
    else { next.target = target_; next.manualPwm = pwm; }
    if (!err && nz) {                                                  // zones announced: all of them must have arrived
      if (stagedSeq != seq || nz != stagedCount || stagedMask != (1 << nz) - 1) err = "ZONES";
      else { memcpy(next.zones, staged, sizeof(Zone) * nz); next.nZones = nz; }
    }
    if (!err) err = applyConfig(next, true);
    stagedSeq = 0; stagedMask = 0;
    ack(seq, err);
    if (!err) { sendCur(); beep(1); }
  } else if (!strcmp_P(t, PSTR("FAN")) && n >= 3) {
    fanEnabled = atoi(f[2]) == 1; resetController(); ack(seq, nullptr); sendCur();
  } else if (!strcmp_P(t, PSTR("GAT")) && n >= 3) {                            // GAT,seq,OPEN|CLOSE|STOP|LOCK|UNLOCK
    err = operatorGate(f[2]); ack(seq, err); sendGate();
  } else if (!strcmp_P(t, PSTR("SUM")) && n >= 3) {                            // SUM,seq,free,occupied,reserved (for the LCD)
    long v = atol(f[2]); if (v < 0 || v > 4) err = "RANGE"; else { sumFree = v; sumAt = millis(); }
    ack(seq, err);
  } else if (!strcmp_P(t, PSTR("LCD")) && n >= 4) {                            // LCD,seq,line,text: a 4 s message
    lcdShow(atoi(f[2]) ? 1 : 0, f[3], 4000); ack(seq, nullptr);
  } else if (!strcmp_P(t, PSTR("BEP")) && n >= 3) {
    beep(atoi(f[2])); ack(seq, nullptr);
  } else { ack(seq, "UNKNOWN"); return; }
  if (!err) { lastSeq = seq; lastCs = cs; }
}

// ── USB bench console (human lines; replies start with '#') ──────────────────────────────────────────────────────
void printHeader() { Serial.println(F("t_ms,mode,target,rpm,error,pwm_pct,temp_c,hum_pct,kp,ki,kd,fan,flags")); }
void printStatus() {
  Serial.print(F("# " FW_VERSION " mode=")); Serial.print(cfg.mode); Serial.print(F(" target=")); Serial.print(cfg.target);
  Serial.print(F(" kp=")); Serial.print(cfg.kpU / 1e6, 6); Serial.print(F(" ki=")); Serial.print(cfg.kiU / 1e6, 6); Serial.print(F(" kd=")); Serial.print(cfg.kdU / 1e6, 6);
  Serial.print(F(" manual_pwm_pct=")); Serial.print(cfg.manualPwm / 2.55f, 0); Serial.print(F(" fan=")); Serial.print(fanEnabled); Serial.print(F(" laptop_link=")); Serial.println(linkOk());
  Serial.print(F("# gate=")); Serial.print(GATE_NAME[gate]); Serial.print(F(" locked=")); Serial.print(gateLocked); Serial.print(F(" bays=")); Serial.println(slotBits, BIN);
  for (uint8_t i = 0; i < cfg.nZones; i++) { Serial.print(F("# zone ")); Serial.print(i + 1); Serial.print(F(": below ")); Serial.print(cfg.zones[i].maxC10 / 10.0f, 1); Serial.print(F(" C -> ")); Serial.println(cfg.zones[i].rpm); }
}
void handleUsb(char *line) {
  char *cmd = strtok(line, " "); if (!cmd) return;
  char *a = strtok(nullptr, " "); char *b = strtok(nullptr, " "); char *c = strtok(nullptr, " ");
  Config next = cfg; const char *err = nullptr; bool change = true;
  if (!strcmp_P(cmd, PSTR("mode")) && a) next.mode = a[0] == 'a' ? 'A' : a[0] == 'p' ? 'P' : a[0] == 'm' ? 'M' : '?';
  else if (!strcmp_P(cmd, PSTR("rpm")) && a) { long v = atol(a); if (v < RPM_SET_MIN || v > RPM_SET_MAX) err = "RANGE"; else next.target = v; }
  else if ((!strcmp_P(cmd, PSTR("kp")) || !strcmp_P(cmd, PSTR("ki")) || !strcmp_P(cmd, PSTR("kd"))) && a) {
    float v = atof(a); if (v < 0 || v > 100) err = "RANGE"; else (cmd[1] == 'p' ? next.kpU : cmd[1] == 'i' ? next.kiU : next.kdU) = (int32_t)(v * 1e6f + 0.5f);
  } else if (!strcmp_P(cmd, PSTR("pwm")) && a) { float v = atof(a); if (v < 0 || v > 100) err = "RANGE"; else next.manualPwm = (uint8_t)(v * 2.55f + 0.5f); }
  else if (!strcmp_P(cmd, PSTR("zone")) && a && b && c) {                      // zone <1-6> <upper °C> <rpm>
    uint8_t i = atoi(a) - 1; if (i >= 6 || i > next.nZones) err = "ZONES"; else { next.zones[i].maxC10 = (int16_t)(atof(b) * 10); next.zones[i].rpm = atoi(c); if (i == next.nZones) next.nZones++; }
  } else if (!strcmp_P(cmd, PSTR("fan")) && a) { fanEnabled = atoi(a) == 1; resetController(); change = false; }
  else if (!strcmp_P(cmd, PSTR("log")) && a) { logOn = atoi(a) == 1; change = false; if (logOn) printHeader(); }
  else if (!strcmp_P(cmd, PSTR("defaults"))) next = DEFAULTS;
  else if (!strcmp_P(cmd, PSTR("status"))) { printStatus(); return; }
  else if (!strcmp_P(cmd, PSTR("gate")) && a) {
    for (char *p = a; *p; p++) *p = toupper(*p);
    const char *e = operatorGate(a); Serial.print(F("# gate ")); Serial.print(a); Serial.print(F(" -> ")); Serial.println(e ? e : "OK"); return;
  }
  // Treats the Serial Monitor as the laptop for 2 minutes, so keypad entries can be answered by hand with a PRS frame.
  // It grants nothing: the gate still opens only on a matching "$PRS,<seq>,OK,..." frame.
  else if (!strcmp_P(cmd, PSTR("link"))) { benchLinkUntil = millis() + 120000UL; Serial.println(F("# link held for 120 s")); return; }
  else { Serial.println(F("# commands: mode auto|pid|manual, rpm N, kp X, ki X, kd X, pwm 0-100, zone I TEMP RPM, fan 0|1, gate open|close|stop|lock|unlock, link, log 0|1, status, defaults")); return; }
  if (!err && change) err = applyConfig(next, false);
  if (err) { Serial.print(F("# rejected: ")); Serial.println(err); return; }
  lastSeq = 0; printStatus(); sendCur();
}
// One buffer for both: a line starting with '$' is a protocol frame, anything else a bench command.
void pollSerial() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') { if (rxLen) { rx[rxLen] = 0; if (rx[0] == '$') handleLine(rx); else handleUsb(rx); rxLen = 0; } continue; }
    if (c == '$') rxLen = 0;                                           // start of a frame: drop any partial line
    if (rxLen < sizeof(rx) - 1) rx[rxLen++] = c; else rxLen = 0;        // overlong: drop
  }
}
void logRow() {
  if (!logOn) return;
  int16_t rpm = (int16_t)(rpmF + 0.5f);
  Serial.print(millis()); Serial.print(','); Serial.print(cfg.mode); Serial.print(','); Serial.print(target); Serial.print(','); Serial.print(rpm); Serial.print(',');
  Serial.print(target - rpm); Serial.print(','); Serial.print(outPct, 1); Serial.print(',');
  if (dhtOk) { Serial.print(tempC10 / 10.0f, 1); Serial.print(','); Serial.print(humidity); } else Serial.print(F("nan,nan"));
  Serial.print(','); Serial.print(cfg.kpU / 1e6, 6); Serial.print(','); Serial.print(cfg.kiU / 1e6, 6); Serial.print(','); Serial.print(cfg.kdU / 1e6, 6);
  Serial.print(','); Serial.print(fanLetter()); Serial.print(','); Serial.println(statusFlags());
}

// ── Keypad and PIN entry ─────────────────────────────────────────────────────────────────────────────────────────
// Returns a key once per press (debounced), 0 otherwise. Rows are driven LOW one at a time.
char scanKeypad() {
  static char last = 0; static uint32_t since = 0; static bool reported = false;
  char key = 0;
  for (uint8_t r = 0; r < 4 && !key; r++) {
    digitalWrite(KP_ROWS[r], LOW); delayMicroseconds(5);
    for (uint8_t c = 0; c < 3; c++) if (digitalRead(KP_COLS[c]) == LOW) { key = KP_KEYS[r][c]; break; }
    digitalWrite(KP_ROWS[r], HIGH);
  }
  if (key != last) { last = key; since = millis(); reported = false; return 0; }
  if (key && !reported && millis() - since >= KP_DEBOUNCE_MS) { reported = true; return key; }
  return 0;
}
void clearEntry() { memset(pinBuf, 0, sizeof pinBuf); pinLen = 0; }
void handleKey(char k) {
  uint32_t now = millis();
  if (k >= '0' && k <= '9') {
    if (pinPending || pinLen >= PIN_LEN) { beep(2); return; }
    pinBuf[pinLen++] = k; pinTouchedAt = now; beep(4);
    return;
  }
  if (k == '*') { clearEntry(); lcdShowP(1, PSTR("PIN CLEARED"), 1500); beep(4); return; }
  if (k != '#') return;
  if (pinLen != PIN_LEN) { lcdShowP(1, PSTR("PIN = 6 DIGITS"), 3000); beep(2); }
  else if (!linkOk()) { lcdShowP(1, PSTR("NO LAPTOP-RETRY"), 4000); beep(2); }
  else if (pinPending || now - lastSubmitAt < PIN_MIN_GAP_MS) { lcdShowP(1, PSTR("PLEASE WAIT"), 2000); beep(2); }
  else {
    if (++pinSeq == 0) pinSeq = 1;
    memcpy(pinSent, pinBuf, sizeof pinSent); pinPending = true; pinResent = false; pinSentAt = lastSubmitAt = now;
    sendPin(); lcdShowP(1, PSTR("CHECKING..."), 4000);
  }
  clearEntry();                                                        // digits never linger in memory or on screen
}
void keypadTick() {
  static uint32_t tScan = 0; uint32_t now = millis();
  if (now - tScan >= KP_SCAN_MS) { tScan = now; char k = scanKeypad(); if (k) handleKey(k); }
  if (pinLen && now - pinTouchedAt > PIN_IDLE_MS) clearEntry();
  if (pinPending && !pinResent && now - pinSentAt > PIN_RESEND_MS) { pinResent = true; sendPin(); }
  if (pinPending && now - pinSentAt > PIN_REPLY_MS) { pinPending = false; memset(pinSent, 0, sizeof pinSent); lcdShowP(1, PSTR("NO RESPONSE"), 4000); beep(2); }
}

// ── Control ──────────────────────────────────────────────────────────────────────────────────────────────────────
int16_t autoTarget() {
  if (!dhtOk) return cfg.zones[cfg.nZones - 1].rpm;                    // no temperature: ventilate at the top zone
  int8_t z = 0; while (z < cfg.nZones - 1 && tempC10 >= cfg.zones[z].maxC10) z++;
  if (autoZone >= 0 && autoZone < cfg.nZones && z != autoZone) {       // 0.5 °C hysteresis
    int16_t edge = cfg.zones[z > autoZone ? autoZone : z].maxC10;
    if (abs(tempC10 - edge) < 5) z = autoZone;
  }
  autoZone = z; return cfg.zones[z].rpm;
}

// PID in PWM percent:  out = FF(target) + Kp·e + I − Kd·d(rpm)/dt
// Kp [%/rpm] · Ki [%/(rpm·s)] · Kd [%·s/rpm]. Derivative acts on the measurement, so setpoint steps cause no spike.
void controlStep(float dt) {
  bool fresh = measureRpm();
  target = !fanEnabled || cfg.mode == 'M' ? 0 : cfg.mode == 'P' ? cfg.target : autoTarget();
  if (fresh) {
    uint32_t now = micros(); float dtm = (now - lastMeasUs) / 1e6f; lastMeasUs = now;
    if (dPrimed && dtm > 0.001f && dtm < 1.0f) dFilt += D_FILTER_ALPHA * ((rpmF - rpmPrev) / dtm - dFilt); else dFilt = 0;
    rpmPrev = rpmF; dPrimed = true;
  }
  float u;
  if (!fanEnabled) { u = 0; integ = 0; }
  else if (cfg.mode == 'M') { u = cfg.manualPwm / 2.55f; integ = 0; }   // open loop
  else {
    float e = target - rpmF;
    float kp = cfg.kpU / 1e6f, ki = cfg.kiU / 1e6f, kd = cfg.kdU / 1e6f;
    float ff = USE_FEEDFORWARD ? target * 100.0f / FF_RPM_AT_FULL : 0;
    float base = ff + kp * e - kd * dFilt;
    // Anti-windup: no integration while saturated in the error's direction, or while the fan is faulted.
    float unsat = base + integ;
    if (!fanFault && !((unsat >= 100 && e > 0) || (unsat <= 0 && e < 0))) integ += ki * e * dt;
    integ = constrain(integ, -100.0f, 100.0f);
    u = base + integ;
  }
  if (dhtOk && tempC10 >= OVERTEMP_C10 && u < OVERTEMP_MIN_PCT) u = OVERTEMP_MIN_PCT;
  if (!dhtOk && cfg.mode == 'M' && fanEnabled && u < NOSENSOR_MIN_PCT) u = NOSENSOR_MIN_PCT;
  outPct = constrain(u, 0.0f, 100.0f);

  if (outPct >= FAULT_MIN_PCT && rpmF == 0) { if (!noTachSince) noTachSince = millis(); } else noTachSince = 0;
  bool fault = noTachSince && millis() - noTachSince > FAULT_MS;
  if (fault != fanFault) { fanFault = fault; if (fault) { sendEvent("TACHFAIL", duty255()); beep(3); } else if (beepPattern == 3) beepPattern = 0; }

  if (manualFromLink && cfg.mode == 'M' && millis() - lastPcMs > MANUAL_FALLBACK_MS) {
    cfg.mode = 'A'; manualFromLink = false; resetController(); saveConfig(); if (logOn) Serial.println(F("# laptop lost: MANUAL -> AUTO"));
  }
}

// ── Buzzer, IR sensors ───────────────────────────────────────────────────────────────────────────────────────────
// Patterns: 1 short OK, 2 double error, 3 continuous alarm (fan fault), 4 key click. Never tone(): it takes Timer2.
void beep(uint8_t pattern) { beepPattern = pattern; beepStart = millis(); }
void updateBuzzer() {
  if (!beepPattern && fanFault) beep(3);                               // the alarm resumes after a click or message
  uint32_t t = millis() - beepStart; bool on = false;
  if (beepPattern == 1) on = t < 80;
  else if (beepPattern == 2) on = t < 150 || (t > 250 && t < 400);
  else if (beepPattern == 3) on = (t % 600) < 300;
  else if (beepPattern == 4) on = t < 25;
  if (beepPattern && beepPattern != 3 && t > 500) beepPattern = 0;
  digitalWrite(PIN_BUZZER, on);
}
void readSlots() {
  uint8_t raw = 0;
  for (uint8_t i = 0; i < 4; i++) { bool level = digitalRead(PIN_IR[i]); if (IR_ACTIVE_LOW ? !level : level) raw |= 1 << i; }
  if (raw != slotRaw) { slotRaw = raw; slotChangedAt = millis(); }
  if (raw != slotBits && millis() - slotChangedAt > 200) { slotBits = raw; sendSlots(); }
}

// ── LCD ──────────────────────────────────────────────────────────────────────────────────────────────────────────
// 4-bit mode over I2C: one glitched transfer leaves the display showing garbage. Only changed lines are written, and
// the controller is re-synchronised every 5 s and after an I2C timeout, without lcd.init() (which blocks > 1 s).
void lcdResync() {
  lcd.command(0x33); delay(5);
  lcd.command(0x32); delay(2);
  lcd.command(0x28);                 // 4-bit, 2 lines
  lcd.display();                     // display on, cursor and blink off
  lcd.leftToRight();
  lcd.home();                        // cancels any display shift
}
void pad16(char *s) { uint8_t n = strlen(s); while (n < 16) s[n++] = ' '; s[16] = 0; }
void updateLcd() {
  uint32_t now = millis();
  char l0[17], l1[17];
  uint8_t occupied = 0; for (uint8_t i = 0; i < 4; i++) occupied += (slotBits >> i) & 1;
  uint8_t freeBays = sumAt && now - sumAt < 30000 ? sumFree : 4 - occupied;   // laptop figure also counts reservations
  if (now < lcdMsgUntil[0]) strcpy(l0, lcdMsg[0]);
  else if (!linkOk()) snprintf_P(l0, sizeof l0, PSTR("%u/4 free  NO PC"), freeBays);
  else if (dhtOk) snprintf_P(l0, sizeof l0, PSTR("%u/4 free  %2d.%dC"), freeBays, tempC10 / 10, tempC10 % 10);
  else snprintf_P(l0, sizeof l0, PSTR("%u/4 free  --.-C"), freeBays);
  if (now < lcdMsgUntil[1]) strcpy(l1, lcdMsg[1]);
  else if (pinLen) { strcpy_P(l1, PSTR("PIN: ")); for (uint8_t i = 0; i < pinLen; i++) strcat_P(l1, PSTR("*")); }
  else if (fanFault) strcpy_P(l1, PSTR("FAN FAULT!"));
  else if (gateMoving()) snprintf_P(l1, sizeof l1, PSTR("GATE %s"), GATE_NAME[gate]);
  else snprintf_P(l1, sizeof l1, PSTR("R%5d/%5d %2u%%"), (int)rpmF, target, outPct > 99 ? 99 : (uint8_t)outPct);
  pad16(l0); pad16(l1);

  static char shown0[17], shown1[17]; static uint32_t tSync = 0;
  bool resync = now - tSync >= 5000;
  if (Wire.getWireTimeoutFlag()) { Wire.clearWireTimeoutFlag(); resync = true; if (logOn) Serial.println(F("# I2C timeout")); }
  if (resync) { tSync = now; lcdResync(); shown0[0] = shown1[0] = 0; }
  if (strcmp(l0, shown0)) { lcd.setCursor(0, 0); lcd.print(l0); strcpy(shown0, l0); }
  if (strcmp(l1, shown1)) { lcd.setCursor(0, 1); lcd.print(l1); strcpy(shown1, l1); }
}

void setup() {
  wdt_disable();
  Serial.begin(SERIAL_BAUD);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_SERVO, OUTPUT); digitalWrite(PIN_SERVO, LOW);           // no pulses until a command: the arm stays still
  for (uint8_t i = 0; i < 4; i++) pinMode(PIN_IR[i], INPUT_PULLUP);
  for (uint8_t r = 0; r < 4; r++) { pinMode(KP_ROWS[r], OUTPUT); digitalWrite(KP_ROWS[r], HIGH); }
  for (uint8_t c = 0; c < 3; c++) pinMode(KP_COLS[c], INPUT_PULLUP);
  pinMode(PIN_TACH, INPUT);                                            // external 5.1 k pull-up
  attachInterrupt(digitalPinToInterrupt(PIN_TACH), onTach, FALLING);
  loadConfig();
  pwmBegin();
  lcd.init(); lcd.backlight();                                         // the only full initialisation
  Wire.setWireTimeout(3000, true);                                     // a stuck I2C bus must not stall control
  lcd.setCursor(0, 0); lcd.print(F("PARKSYNC        "));
  lcd.setCursor(0, 1); lcd.print(F("Starting...     "));
  delay(1200);                                                         // DHT11 power-up time (startup only)
  readSensors(); readSlots();
  sendHello(); sendEvent("BOOT", 1); sendCur(); sendSlots(); sendGate();
  lastMeasUs = micros();
  wdt_enable(WDTO_2S);
}

void loop() {
  static uint32_t tCtrl = 0, tCtrlUs = 0, tDht = 0, tTel = 0, tState = 0, tLcd = 0;
  uint32_t now = millis();
  wdt_reset();
  pwmDither();
  pollSerial(); readSlots(); gateUpdate(); keypadTick(); entryTick();
  if (now - tCtrl >= CONTROL_MS) {
    tCtrl = now - tCtrl > 2 * CONTROL_MS ? now : tCtrl + CONTROL_MS;   // fixed cadence, resync after a long stall
    uint32_t us = micros(); float dt = (us - tCtrlUs) / 1e6f; tCtrlUs = us;
    if (dt <= 0 || dt > 0.5f) dt = CONTROL_MS / 1000.0f;
    controlStep(dt);
    logRow();
    if (now - tTel >= 1000) { tTel = now; sendTelemetry(); }
  }
  // The DHT11 read blocks interrupts for ≈4 ms: skip it while the arm moves (servo pulses) or a PIN reply is due.
  if (now - tDht >= 2000 && !gateMoving() && !pinPending) { tDht = now; readSensors(); }
  if (now - tState >= 10000) { tState = now; sendCur(); sendSlots(); sendGate(); }
  if (now - tLcd >= 250) { tLcd = now; updateLcd(); }
  updateBuzzer();
}

// PARKSYNC — Arduino Uno: fan controller (THE PID LOOP RUNS HERE), parking sensors and entrance barrier.
// The ESP32 only relays settings from the website and telemetry back to it. With the ESP32 or Wi-Fi gone, this board
// keeps regulating the fan on its own.
//
// Fan PF40281BX-D08U-S99: red = external +12 V, black = GND (common with Arduino), yellow = tach, blue = PWM.
// Pins: D2 tach (INT0, external 5.1 k pull-up to 5 V, 2 pulses/rev) · D3 PWM via PN2222A (inverting), Timer2 ≈25 kHz
//       A1 DHT11 · D9 active buzzer · D4–D7 IR sensors (slots A1–A4) · D10 RX / D11 TX to ESP32 @ 9600
//       A4/A5 LCD 16x2 I2C · D8 SG90 360° barrier servo (external 5 V, common GND)
// USB serial 115200: live CSV log plus bench commands (type "help").
// Libraries: LiquidCrystal I2C (Frank de Brabander), Servo (bundled with the Arduino IDE).

#include <Wire.h>
#include <EEPROM.h>
#include <LiquidCrystal_I2C.h>
#include <SoftwareSerial.h>
#include <Servo.h>
#include <avr/wdt.h>

// ── Hardware configuration ───────────────────────────────────────────────────────────────────────────────────────
#define PIN_TACH     2
#define PIN_FAN_PWM  3
#define PIN_BUZZER   9
#define PIN_ESP_RX   10
#define PIN_ESP_TX   11
#define PIN_DHT      A1
const uint8_t PIN_IR[4] = {4, 5, 6, 7};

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
#define LINK_TIMEOUT_MS     10000UL   // ESP32 considered gone
#define MANUAL_FALLBACK_MS  30000UL   // remote MANUAL reverts to AUTO if the ESP32 stays gone

#define EEPROM_MAGIC 0x5B

// ── Barrier (SG90 continuous rotation, NO limit switches) ────────────────────────────────────────────────────────
// The arm rests on the floor when closed and has no stop when open, so position is a TIMED ESTIMATE. Every close
// ends with a short slow "seat" onto the floor, which re-references the arm without pushing against it for long.
// Pulses are switched off after every move (a continuous servo needs no holding pulse; jittery pulses would creep).
// CALIBRATE every value below on the real gate — see firmware/README.md "Barrier calibration".
#define PIN_SERVO        8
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

SoftwareSerial esp(PIN_ESP_RX, PIN_ESP_TX);
Servo gateServo;
LiquidCrystal_I2C lcd(LCD_ADDRESS, 16, 2);

Config cfg;
Zone staged[6]; uint8_t stagedCount = 0, stagedSeq = 0, stagedMask = 0;
bool fanEnabled = true;
uint8_t lastSeq = 0, lastCs = 0;
uint32_t lastEspMs = 0; bool manualFromLink = false;

volatile uint32_t edgeCount = 0, edgeUs = 0;
uint32_t baseCount = 0, baseUs = 0; bool tachDirty = true;
float rpmF = 0, rpmPrev = 0, integ = 0, dFilt = 0, outPct = 0; bool dPrimed = false; uint32_t lastMeasUs = 0;
int16_t target = 0;

int16_t tempC10 = 0; uint8_t humidity = 0, dhtFails = DHT_FAIL_LIMIT; bool dhtOk = false;
int8_t autoZone = -1; bool fanFault = false; uint32_t noTachSince = 0;
uint8_t slotBits = 0, slotRaw = 0; uint32_t slotChangedAt = 0;
char lcdMsg[17] = ""; uint8_t lcdMsgLine = 0; uint32_t lcdMsgUntil = 0;
uint8_t beepPattern = 0; uint32_t beepStart = 0;
char rx[64]; uint8_t rxLen = 0;
char usb[40]; uint8_t usbLen = 0; bool logOn = true;

enum GateState : uint8_t { G_UNKNOWN, G_CLOSED, G_OPENING, G_OPEN, G_CLOSING, G_FAULT };
const char *const GATE_NAME[] = {"UNKNOWN", "CLOSED", "OPENING", "OPEN", "CLOSING", "FAULT"};
GateState gate = G_UNKNOWN; bool gateLocked = false, gateSeating = false, gateHoming = false;
uint32_t gateMoveStart = 0, gatePhaseStart = 0, gateReleaseAt = 0;

// ── Fan PWM: Timer2 fast PWM, TOP = OCR2A, output on OC2B (D3). COM2A stays 0 so D11 is free for the UART. ────────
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
// rpm = whole pulses since the last step / the exact time between their edges. SoftwareSerial and the DHT11 read
// disable interrupts, which skews edge timestamps, so a window that overlapped them is discarded (tachDirty).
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

// ── Barrier ──────────────────────────────────────────────────────────────────────────────────────────────────
bool gateMoving() { return gate == G_OPENING || gate == G_CLOSING; }
void sendGate() { char b[24]; snprintf(b, sizeof b, "GST,%s,%u", GATE_NAME[gate], gateLocked); sendLine(b); }
void gateSet(GateState next) {
  if (next == gate) return;
  gate = next; sendGate();
  snprintf(lcdMsg, sizeof lcdMsg, "GATE %s%s", GATE_NAME[gate], gateLocked ? " L" : ""); lcdMsgLine = 1; lcdMsgUntil = millis() + 3000;
  Serial.print(F("# gate ")); Serial.println(GATE_NAME[gate]);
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
  if (!strcmp(action, "STOP")) { bool was = gateMoving(); servoStop(); if (was) gateSet(G_UNKNOWN); return nullptr; }
  if (!strcmp(action, "LOCK")) { gateLocked = true; sendGate(); return nullptr; }
  if (!strcmp(action, "UNLOCK")) { gateLocked = false; sendGate(); return nullptr; }
  if (!strcmp(action, "OPEN")) {
    if (gateLocked) return "LOCKED";
    if (gate == G_OPEN || gate == G_OPENING) return nullptr;         // duplicate: never restart a move
    if (gate == G_CLOSING) return "BUSY";
    if (gate != G_CLOSED) return "HOME";                              // unknown position: CLOSE first
    gateMoveStart = gatePhaseStart = millis(); servoDrive(SERVO_OPEN_US); gateSet(G_OPENING); beep(1);
    return nullptr;
  }
  if (!strcmp(action, "CLOSE")) {
    if (gate == G_CLOSED || gate == G_CLOSING) return nullptr;       // already down: do not push into the floor
    if (gate == G_OPENING) return "BUSY";
    gateStartClose();
    return nullptr;
  }
  return "UNKNOWN";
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

// ── ESP32 link ───────────────────────────────────────────────────────────────────────────────────────────────────
bool linkOk() { return lastEspMs && millis() - lastEspMs < LINK_TIMEOUT_MS; }
void sendLine(const char *body) {                       // body without '$' and '*CS'
  uint8_t cs = 0; for (const char *p = body; *p; p++) cs ^= (uint8_t)*p;
  char tail[6]; snprintf(tail, sizeof tail, "*%02X\n", cs);
  esp.print('$'); esp.print(body); esp.print(tail);
  tachDirty = true;
}
void ack(uint8_t seq, const char *err) {
  char b[28]; if (err) snprintf(b, sizeof b, "ACK,%u,ERR,%s", seq, err); else snprintf(b, sizeof b, "ACK,%u,OK", seq);
  sendLine(b);
}
void sendCur() {
  char b[60]; snprintf(b, sizeof b, "CUR,%c,%d,%ld,%ld,%ld,%u,%u,%u", cfg.mode, cfg.target, cfg.kpU, cfg.kiU, cfg.kdU, cfg.manualPwm, cfg.nZones, fanEnabled);
  sendLine(b);
}
void sendSlots() { char b[12]; snprintf(b, sizeof b, "SLT,%u", slotBits); sendLine(b); }
void sendEvent(const char *code, int detail) { char b[28]; snprintf(b, sizeof b, "EVT,%s,%d", code, detail); sendLine(b); }
uint8_t statusFlags() { return (dhtOk ? 1 : 0) | (fanFault ? 0 : 2) | ((!dhtOk && cfg.mode != 'P') ? 4 : 0) | (fanEnabled ? 8 : 0) | (linkOk() ? 16 : 0); }
char fanLetter() { return fanFault ? 'X' : (fanEnabled && outPct > 0) ? 'N' : 'F'; }
void sendTelemetry() {                                   // TEL,mode,t10,hum,target,rpm,duty,error,fan,flags
  int16_t rpm = (int16_t)(rpmF + 0.5f);
  char b[60]; snprintf(b, sizeof b, "TEL,%c,%d,%u,%d,%d,%u,%d,%c,%u", cfg.mode, tempC10, humidity, target, rpm, duty255(), target - rpm, fanLetter(), statusFlags());
  sendLine(b);
}

uint8_t split(char *s, char *f[], uint8_t max) { uint8_t n = 0; f[n++] = s; for (char *p = s; *p && n < max; p++) if (*p == ',') { *p = 0; f[n++] = p + 1; } return n; }

void handleLine(char *line) {
  char *star = strrchr(line, '*'); if (!star || star - line < 2) return;
  *star = 0; uint8_t cs = 0; for (char *p = line + 1; *p; p++) cs ^= (uint8_t)*p;
  if (cs != (uint8_t)strtoul(star + 1, nullptr, 16)) return;           // corrupted: the ESP32 resends
  lastEspMs = millis();
  char *f[10]; uint8_t n = split(line + 1, f, 10);
  const char *t = f[0];
  uint8_t seq = n > 1 ? atoi(f[1]) : 0;

  if (!strcmp(t, "PNG")) return;                                       // keep-alive
  if (!strcmp(t, "ZON") && n >= 6) {                                   // ZON,seq,idx,count,tenthsC,rpm
    uint8_t idx = atoi(f[2]), cnt = atoi(f[3]);
    if (cnt < 1 || cnt > 6 || idx >= cnt) { ack(seq, "ZONES"); return; }
    if (stagedSeq != seq) { stagedSeq = seq; stagedMask = 0; }
    staged[idx].maxC10 = atoi(f[4]); staged[idx].rpm = atoi(f[5]); stagedCount = cnt; stagedMask |= 1 << idx;
    return;
  }
  if (!strcmp(t, "GET")) { lastSeq = 0; ack(seq, nullptr); sendCur(); sendSlots(); sendGate(); return; }   // ESP32 restarted
  if (seq && seq == lastSeq && cs == lastCs) { ack(seq, nullptr); if (!strcmp(t, "GAT")) sendGate(); return; }   // resend: do not re-apply

  const char *err = nullptr;
  if (!strcmp(t, "CFG") && n >= 9) {                                   // CFG,seq,mode,target,kp,ki,kd,pwm,nZones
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
  } else if (!strcmp(t, "FAN") && n >= 3) {
    fanEnabled = atoi(f[2]) == 1; resetController(); ack(seq, nullptr); sendCur();
  } else if (!strcmp(t, "LCD") && n >= 4) {
    lcdMsgLine = atoi(f[2]) ? 1 : 0; strncpy(lcdMsg, f[3], 16); lcdMsg[16] = 0; lcdMsgUntil = millis() + 3000; ack(seq, nullptr);
  } else if (!strcmp(t, "GAT") && n >= 3) {                          // GAT,seq,OPEN|CLOSE|STOP|LOCK|UNLOCK
    err = gateCommand(f[2]); ack(seq, err); sendGate();
  } else if (!strcmp(t, "BEP") && n >= 3) {
    beep(atoi(f[2])); ack(seq, nullptr);
  } else { ack(seq, "UNKNOWN"); return; }
  if (!err) { lastSeq = seq; lastCs = cs; }
}
void pollEsp() {
  while (esp.available()) {
    char c = esp.read(); tachDirty = true;
    if (c == '$') rxLen = 0;
    if (c == '\n' || c == '\r') { if (rxLen) { rx[rxLen] = 0; if (rx[0] == '$') handleLine(rx); rxLen = 0; } continue; }
    if (rxLen < sizeof(rx) - 1) rx[rxLen++] = c; else rxLen = 0;        // overlong: drop
  }
}

// ── USB bench console ────────────────────────────────────────────────────────────────────────────────────────────
void printHeader() { Serial.println(F("t_ms,mode,target,rpm,error,pwm_pct,temp_c,hum_pct,kp,ki,kd,fan,flags")); }
void printStatus() {
  Serial.print(F("# mode=")); Serial.print(cfg.mode); Serial.print(F(" target=")); Serial.print(cfg.target);
  Serial.print(F(" kp=")); Serial.print(cfg.kpU / 1e6, 6); Serial.print(F(" ki=")); Serial.print(cfg.kiU / 1e6, 6); Serial.print(F(" kd=")); Serial.print(cfg.kdU / 1e6, 6);
  Serial.print(F(" manual_pwm_pct=")); Serial.print(cfg.manualPwm / 2.55f, 0); Serial.print(F(" fan=")); Serial.print(fanEnabled); Serial.print(F(" esp_link=")); Serial.println(linkOk());
  Serial.print(F("# gate=")); Serial.print(GATE_NAME[gate]); Serial.print(F(" locked=")); Serial.println(gateLocked);
  for (uint8_t i = 0; i < cfg.nZones; i++) { Serial.print(F("# zone ")); Serial.print(i + 1); Serial.print(F(": below ")); Serial.print(cfg.zones[i].maxC10 / 10.0f, 1); Serial.print(F(" C -> ")); Serial.println(cfg.zones[i].rpm); }
}
void handleUsb(char *line) {
  char *cmd = strtok(line, " "); if (!cmd) return;
  char *a = strtok(nullptr, " "); char *b = strtok(nullptr, " "); char *c = strtok(nullptr, " ");
  Config next = cfg; const char *err = nullptr; bool change = true;
  if (!strcmp(cmd, "mode") && a) next.mode = a[0] == 'a' ? 'A' : a[0] == 'p' ? 'P' : a[0] == 'm' ? 'M' : '?';
  else if (!strcmp(cmd, "rpm") && a) { long v = atol(a); if (v < RPM_SET_MIN || v > RPM_SET_MAX) err = "RANGE"; else next.target = v; }
  else if ((!strcmp(cmd, "kp") || !strcmp(cmd, "ki") || !strcmp(cmd, "kd")) && a) {
    float v = atof(a); if (v < 0 || v > 100) err = "RANGE"; else (cmd[1] == 'p' ? next.kpU : cmd[1] == 'i' ? next.kiU : next.kdU) = (int32_t)(v * 1e6f + 0.5f);
  } else if (!strcmp(cmd, "pwm") && a) { float v = atof(a); if (v < 0 || v > 100) err = "RANGE"; else next.manualPwm = (uint8_t)(v * 2.55f + 0.5f); }
  else if (!strcmp(cmd, "zone") && a && b && c) {                      // zone <1-6> <upper °C> <rpm>
    uint8_t i = atoi(a) - 1; if (i >= 6 || i > next.nZones) err = "ZONES"; else { next.zones[i].maxC10 = (int16_t)(atof(b) * 10); next.zones[i].rpm = atoi(c); if (i == next.nZones) next.nZones++; }
  } else if (!strcmp(cmd, "fan") && a) { fanEnabled = atoi(a) == 1; resetController(); change = false; }
  else if (!strcmp(cmd, "log") && a) { logOn = atoi(a) == 1; change = false; if (logOn) printHeader(); }
  else if (!strcmp(cmd, "defaults")) next = DEFAULTS;
  else if (!strcmp(cmd, "status")) { printStatus(); return; }
  else if (!strcmp(cmd, "gate") && a) {
    for (char *p = a; *p; p++) *p = toupper(*p);
    const char *e = gateCommand(a); Serial.print(F("# gate ")); Serial.print(a); Serial.print(F(" -> ")); Serial.println(e ? e : "OK"); return;
  }
  else { Serial.println(F("# commands: mode auto|pid|manual, rpm N, kp X, ki X, kd X, pwm 0-100, zone I TEMP RPM, fan 0|1, gate open|close|stop|lock|unlock, log 0|1, status, defaults")); return; }
  if (!err && change) err = applyConfig(next, false);
  if (err) { Serial.print(F("# rejected: ")); Serial.println(err); return; }
  lastSeq = 0; printStatus(); sendCur();
}
void pollUsb() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') { if (usbLen) { usb[usbLen] = 0; handleUsb(usb); usbLen = 0; } continue; }
    if (usbLen < sizeof(usb) - 1) usb[usbLen++] = c; else usbLen = 0;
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
  if (fault != fanFault) { fanFault = fault; if (fault) { sendEvent("TACHFAIL", duty255()); beep(3); } else beepPattern = 0; }

  if (manualFromLink && cfg.mode == 'M' && millis() - lastEspMs > MANUAL_FALLBACK_MS) {
    cfg.mode = 'A'; manualFromLink = false; resetController(); saveConfig(); Serial.println(F("# ESP32 lost: MANUAL -> AUTO"));
  }
}

// ── Buzzer, IR sensors, LCD ──────────────────────────────────────────────────────────────────────────────────────
void beep(uint8_t pattern) { beepPattern = pattern; beepStart = millis(); }
void updateBuzzer() {                                                  // never tone(): it would take Timer2
  uint32_t t = millis() - beepStart; bool on = false;
  if (beepPattern == 1) on = t < 80;
  else if (beepPattern == 2) on = t < 150 || (t > 250 && t < 400);
  else if (beepPattern == 3) on = (t % 600) < 300;
  if (beepPattern && beepPattern != 3 && t > 500) beepPattern = 0;
  digitalWrite(PIN_BUZZER, on);
}
void readSlots() {
  uint8_t raw = 0;
  for (uint8_t i = 0; i < 4; i++) { bool level = digitalRead(PIN_IR[i]); if (IR_ACTIVE_LOW ? !level : level) raw |= 1 << i; }
  if (raw != slotRaw) { slotRaw = raw; slotChangedAt = millis(); }
  if (raw != slotBits && millis() - slotChangedAt > 200) { slotBits = raw; sendSlots(); }
}
void updateLcd() {
  char l0[17], l1[17];
  uint8_t pct = outPct > 99 ? 99 : (uint8_t)outPct;
  snprintf(l0, sizeof l0, "%c %2d.%dC %2u%% %c%c%c%c", cfg.mode, tempC10 / 10, tempC10 % 10, humidity > 99 ? 99 : humidity,
           slotBits & 1 ? 'X' : '-', slotBits & 2 ? 'X' : '-', slotBits & 4 ? 'X' : '-', slotBits & 8 ? 'X' : '-');
  snprintf(l1, sizeof l1, "R%5d/%5d %2u%%", (int)rpmF, target, pct);
  if (!dhtOk) snprintf(l0, sizeof l0, "%-16s", "DHT11 FAIL");
  if (fanFault) snprintf(l1, sizeof l1, "%-16s", "FAN FAULT!");
  if (millis() < lcdMsgUntil) { if (lcdMsgLine) snprintf(l1, sizeof l1, "%-16s", lcdMsg); else snprintf(l0, sizeof l0, "%-16s", lcdMsg); }
  lcd.setCursor(0, 0); lcd.print(l0); lcd.setCursor(0, 1); lcd.print(l1);
}

void setup() {
  wdt_disable();
  Serial.begin(115200);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_SERVO, OUTPUT); digitalWrite(PIN_SERVO, LOW);           // no pulses until a command: the arm stays still
  for (uint8_t i = 0; i < 4; i++) pinMode(PIN_IR[i], INPUT_PULLUP);
  pinMode(PIN_TACH, INPUT);                                            // external 5.1 k pull-up
  attachInterrupt(digitalPinToInterrupt(PIN_TACH), onTach, FALLING);
  loadConfig();
  pwmBegin();
  esp.begin(9600);
  lcd.init(); lcd.backlight();
  Wire.setWireTimeout(3000, true);                                     // a stuck I2C bus must not stall control
  lcd.setCursor(0, 0); lcd.print(F("PARKSYNC"));
  delay(1200);                                                         // DHT11 power-up time (startup only)
  readSensors(); readSlots();
  Serial.println(F("# PARKSYNC Uno ready. Type help."));
  printStatus(); printHeader();
  sendEvent("BOOT", 1); sendCur(); sendSlots(); sendGate();
  lastMeasUs = micros();
  wdt_enable(WDTO_2S);
}

void loop() {
  static uint32_t tCtrl = 0, tCtrlUs = 0, tDht = 0, tTel = 0, tCur = 0, tLcd = 0;
  uint32_t now = millis();
  wdt_reset();
  pwmDither();
  pollEsp(); pollUsb(); readSlots(); gateUpdate();
  if (now - tCtrl >= CONTROL_MS) {
    tCtrl = now - tCtrl > 2 * CONTROL_MS ? now : tCtrl + CONTROL_MS;   // fixed cadence, resync after a long stall
    uint32_t us = micros(); float dt = (us - tCtrlUs) / 1e6f; tCtrlUs = us;
    if (dt <= 0 || dt > 0.5f) dt = CONTROL_MS / 1000.0f;
    controlStep(dt);
    logRow();
    if (now - tTel >= 1000 && !gateMoving()) { tTel = now; sendTelemetry(); }   // right after a step; paused while the arm moves
  }
  if (now - tDht >= 2000 && !gateMoving()) { tDht = now; readSensors(); }
  if (now - tCur >= 5000 && !gateMoving()) { tCur = now; sendCur(); sendSlots(); sendGate(); }
  if (now - tLcd >= 500) { tLcd = now; updateLcd(); }
  updateBuzzer();
}

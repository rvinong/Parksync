// PARKSYNC — Arduino Uno controller (fan PID, parking IR sensors, DHT11, LCD, buzzer).
// The PID loop runs HERE. The ESP32 only relays configuration from the website and telemetry back to it.
//
// Pins: fan PWM D3 (Timer2 OC2B, inverted PN2222A stage), tachometer D2 (INT0, 2 pulses/rev), DHT11 A1,
//       buzzer D9 (active buzzer, digitalWrite — tone() would steal Timer2 from the fan), IR D4–D7 (slots A1–A4),
//       ESP32 link SoftwareSerial RX D10 / TX D11 @ 9600, LCD 16x2 on I2C (A4/A5).
// Libraries: LiquidCrystal_I2C (Frank de Brabander). DHT11 and the UART protocol are implemented here.
//
// UART protocol (see firmware/README.md): ASCII lines  $TYPE,f1,f2,...*CS\n  with CS = XOR of the bytes between
// '$' and '*' as two hex digits. Lines are kept under 60 bytes for SoftwareSerial's 64-byte buffer.

#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <SoftwareSerial.h>
#include <avr/wdt.h>

// ── Hardware configuration (adjust to your build) ────────────────────────────────────────────────────────────────
#define PIN_TACH        2
#define PIN_FAN_PWM     3
#define PIN_BUZZER      9
#define PIN_ESP_RX      10
#define PIN_ESP_TX      11
#define PIN_DHT         A1
const uint8_t PIN_IR[4] = {4, 5, 6, 7};          // A1, A2, A3, A4

#define LCD_ADDRESS     0x27                      // try 0x3F if the display stays blank
#define PWM_INVERTED    1                         // 1 = transistor stage inverts the signal (OCR2B = 255 - duty)
#define IR_ACTIVE_LOW   1                         // most IR obstacle modules pull LOW when a car is present
#define PULSES_PER_REV  2
#define RPM_MAX         4000                      // website range is 500–4000 rpm
#define USE_FEEDFORWARD 1                         // duty ≈ target/RPM_MAX*255 plus PID correction

// Safety limits that hold in every mode, MANUAL included.
#define SAFETY_TEMP_C10     400                   // 40.0 °C: force at least SAFETY_MIN_DUTY
#define SAFETY_MIN_DUTY     200
#define FAULT_MIN_DUTY      60                    // duty above this with no tach pulses for 3 s = fan fault
#define DHT_FAIL_LIMIT      3                     // consecutive failed reads before failsafe

// ── State ────────────────────────────────────────────────────────────────────────────────────────────────────────
SoftwareSerial esp(PIN_ESP_RX, PIN_ESP_TX);
LiquidCrystal_I2C lcd(LCD_ADDRESS, 16, 2);

struct Zone { int16_t maxC10; int16_t rpm; };     // upper bound in tenths of °C, fan rpm
struct Config {
  char mode;                                      // 'A' AUTO, 'P' PID, 'M' MANUAL
  int16_t target;                                 // rpm (PID mode)
  int32_t kpM, kiM, kdM;                          // gains × 1000 (as received; 0–100000)
  uint8_t manualPwm;                              // 0–255 logical duty
  uint8_t nZones;
  Zone zones[6];
};
Config cfg = {'A', 2500, 80, 50, 0, 0, 4, {{280, 1200}, {320, 2500}, {350, 3000}, {1250, 3500}}};
Zone staged[6]; uint8_t stagedCount = 0, stagedSeq = 0, stagedMask = 0;
bool fanEnabled = true;
uint8_t lastSeq = 0;                              // last applied command sequence (duplicates are re-ACKed only)

volatile uint32_t pulseTimes[8]; volatile uint8_t pulseIdx = 0; volatile uint32_t lastPulseUs = 0; volatile uint8_t pulseCount = 0;
int16_t tempC10 = 0; uint8_t humidity = 0; uint8_t dhtFails = DHT_FAIL_LIMIT; bool dhtOk = false;
int16_t rpm = 0, rpmPrev = 0, target = 0; uint8_t duty = 0; float integ = 0, dFilt = 0;
int8_t autoZone = -1; bool fanFault = false, failsafe = false; uint32_t noTachSince = 0;
uint8_t slotBits = 0, slotRaw = 0; uint32_t slotChangedAt = 0;
char lcdMsg[17] = ""; uint8_t lcdMsgLine = 0; uint32_t lcdMsgUntil = 0;
uint8_t beepPattern = 0; uint32_t beepStart = 0;
char rx[64]; uint8_t rxLen = 0;

// ── Fan PWM on Timer2 / D3 ───────────────────────────────────────────────────────────────────────────────────────
void pwmBegin() {
  pinMode(PIN_FAN_PWM, OUTPUT);
  TCCR2A = _BV(COM2B1) | _BV(WGM21) | _BV(WGM20); // fast PWM, OC2B only — OC2A (D11, SoftwareSerial TX) untouched
  TCCR2B = _BV(CS21);                             // prescaler 8 → 7.8 kHz; use _BV(CS20) for 62.5 kHz if your fan whines
  pwmWrite(0);
}
void pwmWrite(uint8_t d) { OCR2B = PWM_INVERTED ? 255 - d : d; }

// ── Tachometer (INT0, falling edge) ──────────────────────────────────────────────────────────────────────────────
void onTach() {
  uint32_t now = micros();
  if (now - lastPulseUs < 1500) return;           // >20 000 rpm is noise
  lastPulseUs = now; pulseTimes[pulseIdx++ & 7] = now; if (pulseCount < 8) pulseCount++;
}
int16_t readRpm() {
  noInterrupts(); uint8_t n = pulseCount; uint8_t i = pulseIdx; uint32_t last = lastPulseUs; uint32_t first = pulseTimes[(i - n) & 7]; interrupts();
  if (n < 2 || micros() - last > 1000000UL) return 0;
  uint32_t span = last - first;                   // (n-1) periods
  return (int16_t)min(60000000UL * (n - 1) / ((uint32_t)PULSES_PER_REV * span), 20000UL);
}

// ── DHT11 (single-wire, read at most every 2 s) ──────────────────────────────────────────────────────────────────
bool readDht11(int16_t &t10, uint8_t &h) {
  uint8_t data[5] = {0};
  pinMode(PIN_DHT, OUTPUT); digitalWrite(PIN_DHT, LOW); delay(20);
  digitalWrite(PIN_DHT, HIGH); delayMicroseconds(30); pinMode(PIN_DHT, INPUT_PULLUP);
  // Pulse widths are counted in loop iterations and each bit compares its HIGH count with the LOW count before it
  // (LOW ≈ 50 µs; HIGH ≈ 27 µs = 0, 70 µs = 1), so the result does not depend on CPU speed or micros().
  const uint16_t TIMEOUT = 0xFFFF;
  auto span = [](uint8_t level) -> uint16_t { uint16_t c = 0; while (digitalRead(PIN_DHT) == level) if (++c >= 2000) return 0xFFFF; return c; };
  noInterrupts();                                 // ~4 ms; UART bytes lost here are recovered by checksum + resend
  bool ok = span(HIGH) != TIMEOUT && span(LOW) != TIMEOUT && span(HIGH) != TIMEOUT;
  for (uint8_t i = 0; ok && i < 40; i++) {
    uint16_t low = span(LOW), high = span(HIGH);
    if (low == TIMEOUT || high == TIMEOUT) { ok = false; break; }
    data[i / 8] <<= 1; if (high > low) data[i / 8] |= 1;
  }
  interrupts();
  if (!ok || ((uint8_t)(data[0] + data[1] + data[2] + data[3]) != data[4]) || data[2] > 60) return false;
  h = data[0]; t10 = data[2] * 10 + data[3];
  return true;
}

// ── UART helpers ─────────────────────────────────────────────────────────────────────────────────────────────────
void sendLine(const char *body) {                  // body without '$' and '*CS'
  uint8_t cs = 0; for (const char *p = body; *p; p++) cs ^= (uint8_t)*p;
  char tail[6]; snprintf(tail, sizeof tail, "*%02X\n", cs);
  esp.print('$'); esp.print(body); esp.print(tail);
}
void ack(uint8_t seq, const char *err) {
  char b[32]; if (err) snprintf(b, sizeof b, "ACK,%u,ERR,%s", seq, err); else snprintf(b, sizeof b, "ACK,%u,OK", seq);
  sendLine(b);
}
void sendCur() {
  char b[60]; snprintf(b, sizeof b, "CUR,%c,%d,%ld,%ld,%ld,%u,%u,%u", cfg.mode, cfg.target, cfg.kpM, cfg.kiM, cfg.kdM, cfg.manualPwm, cfg.nZones, fanEnabled ? 1 : 0);
  sendLine(b);
}
void sendSlots() { char b[12]; snprintf(b, sizeof b, "SLT,%u", slotBits); sendLine(b); }
void sendEvent(const char *code, int detail) { char b[32]; snprintf(b, sizeof b, "EVT,%s,%d", code, detail); sendLine(b); }

// Splits "TYPE,a,b,c" in place into fields; returns field count.
uint8_t split(char *s, char *f[], uint8_t max) { uint8_t n = 0; f[n++] = s; for (char *p = s; *p && n < max; p++) if (*p == ',') { *p = 0; f[n++] = p + 1; } return n; }

void handleLine(char *line) {
  char *star = strrchr(line, '*'); if (!star || star - line < 2) return;
  *star = 0; uint8_t cs = 0; for (char *p = line + 1; *p; p++) cs ^= (uint8_t)*p;
  if (cs != (uint8_t)strtoul(star + 1, nullptr, 16)) return;        // corrupted: ESP32 will resend
  char *f[10]; uint8_t n = split(line + 1, f, 10);
  uint8_t seq = n > 1 ? atoi(f[1]) : 0;
  const char *t = f[0];

  if (!strcmp(t, "ZON") && n >= 6) {             // ZON,seq,idx,count,tenthsC,rpm — staged until the matching CFG
    uint8_t idx = atoi(f[2]), cnt = atoi(f[3]);
    if (cnt < 1 || cnt > 6 || idx >= cnt) { ack(seq, "ZONES"); return; }
    if (stagedSeq != seq) { stagedSeq = seq; stagedMask = 0; }
    staged[idx].maxC10 = atoi(f[4]); staged[idx].rpm = atoi(f[5]); stagedCount = cnt; stagedMask |= (1 << idx);
    return;                                       // zones are acknowledged together with CFG
  }
  if (seq && seq == lastSeq && strcmp(t, "GET")) { ack(seq, nullptr); return; }   // duplicate: re-ACK, don't re-apply

  if (!strcmp(t, "CFG") && n >= 8) {             // CFG,seq,mode,target,kpM,kiM,kdM,pwm
    char m = f[2][0]; long tg = atol(f[3]), kp = atol(f[4]), ki = atol(f[5]), kd = atol(f[6]), pw = atol(f[7]);
    if (!(m == 'A' || m == 'P' || m == 'M') || tg < 500 || tg > RPM_MAX || kp < 0 || ki < 0 || kd < 0 || kp > 100000 || ki > 100000 || kd > 100000 || pw < 0 || pw > 255) { ack(seq, "RANGE"); return; }
    if (stagedSeq == seq && stagedCount) {        // zones sent with this command must be complete and increasing
      if (stagedMask != (1 << stagedCount) - 1) { ack(seq, "ZONES"); return; }
      for (uint8_t i = 0; i < stagedCount; i++) if (staged[i].rpm < 500 || staged[i].rpm > RPM_MAX || (i && staged[i].maxC10 <= staged[i - 1].maxC10)) { ack(seq, "ZONES"); return; }
      memcpy(cfg.zones, staged, sizeof(Zone) * stagedCount); cfg.nZones = stagedCount; stagedCount = 0;
    }
    if (m != cfg.mode) { integ = 0; autoZone = -1; }
    cfg.mode = m; cfg.target = tg; cfg.kpM = kp; cfg.kiM = ki; cfg.kdM = kd; cfg.manualPwm = pw;
    lastSeq = seq; ack(seq, nullptr); sendCur(); beep(1);
    return;
  }
  if (!strcmp(t, "FAN") && n >= 3) { fanEnabled = atoi(f[2]) == 1; if (!fanEnabled) integ = 0; lastSeq = seq; ack(seq, nullptr); sendCur(); return; }
  if (!strcmp(t, "GET")) { ack(seq, nullptr); sendCur(); sendSlots(); return; }
  if (!strcmp(t, "LCD") && n >= 4) { lcdMsgLine = atoi(f[2]) ? 1 : 0; strncpy(lcdMsg, f[3], 16); lcdMsg[16] = 0; lcdMsgUntil = millis() + 3000; lastSeq = seq; ack(seq, nullptr); return; }
  if (!strcmp(t, "BEP") && n >= 3) { beep(atoi(f[2])); lastSeq = seq; ack(seq, nullptr); return; }
  ack(seq, "UNKNOWN");
}

void pollUart() {
  while (esp.available()) {
    char c = esp.read();
    if (c == '$') rxLen = 0;
    if (c == '\n' || c == '\r') { if (rxLen) { rx[rxLen] = 0; if (rx[0] == '$') handleLine(rx); rxLen = 0; } continue; }
    if (rxLen < sizeof(rx) - 1) rx[rxLen++] = c; else rxLen = 0;      // overlong line: drop
  }
}

// ── Buzzer (non-blocking patterns: 1 ok, 2 deny, 3 alarm) ────────────────────────────────────────────────────────
void beep(uint8_t pattern) { beepPattern = pattern; beepStart = millis(); }
void updateBuzzer() {
  uint32_t t = millis() - beepStart; bool on = false;
  if (beepPattern == 1) on = t < 80;
  else if (beepPattern == 2) on = t < 150 || (t > 250 && t < 400);
  else if (beepPattern == 3) on = (t % 600) < 300;                   // repeats while a fault is active
  if (beepPattern && beepPattern != 3 && t > 500) beepPattern = 0;
  digitalWrite(PIN_BUZZER, on ? HIGH : LOW);
}

// ── Control ──────────────────────────────────────────────────────────────────────────────────────────────────────
int16_t autoTarget() {
  if (!dhtOk) return cfg.zones[cfg.nZones - 1].rpm;                 // sensor failed: ventilate at the top zone
  int8_t z = 0; while (z < cfg.nZones - 1 && tempC10 >= cfg.zones[z].maxC10) z++;
  // 0.5 °C hysteresis so a reading that flickers on a boundary does not toggle the fan speed
  if (autoZone >= 0 && z != autoZone) {
    int16_t edge = z > autoZone ? cfg.zones[autoZone].maxC10 : cfg.zones[z].maxC10;
    if (abs(tempC10 - edge) < 5) z = autoZone;
  }
  autoZone = z; return cfg.zones[z].rpm;
}

void controlStep(float dt) {
  rpm = readRpm();
  failsafe = !dhtOk && cfg.mode == 'A';
  target = !fanEnabled ? 0 : cfg.mode == 'P' ? cfg.target : cfg.mode == 'A' ? autoTarget() : 0;
  float u;
  if (!fanEnabled) { u = 0; integ = 0; }
  else if (cfg.mode == 'M') { u = cfg.manualPwm; integ = 0; }        // MANUAL: PID bypassed
  else {
    float e = target - rpm;
    float kp = cfg.kpM / 1000.0, ki = cfg.kiM / 1000.0, kd = cfg.kdM / 1000.0;
    float ff = USE_FEEDFORWARD ? (float)target * 255.0 / RPM_MAX : 0;
    float dMeas = (rpm - rpmPrev) / dt; dFilt += 0.3 * (dMeas - dFilt);  // derivative on measurement, low-pass
    float unsat = ff + kp * e + integ - kd * dFilt;
    // Anti-windup: integrate only when it would not push further into saturation.
    if (!((unsat >= 255 && e > 0) || (unsat <= 0 && e < 0))) integ += ki * e * dt;
    integ = constrain(integ, -255, 255);
    u = ff + kp * e + integ - kd * dFilt;
  }
  rpmPrev = rpm;
  if (dhtOk && tempC10 >= SAFETY_TEMP_C10 && u < SAFETY_MIN_DUTY) u = SAFETY_MIN_DUTY;   // over-temperature guard, every mode
  duty = (uint8_t)constrain(u, 0, 255);
  pwmWrite(duty);

  if (duty >= FAULT_MIN_DUTY && rpm == 0) { if (!noTachSince) noTachSince = millis(); }
  else noTachSince = 0;
  bool fault = noTachSince && millis() - noTachSince > 3000;
  if (fault != fanFault) { fanFault = fault; if (fault) { sendEvent("TACHFAIL", duty); beep(3); } else beepPattern = 0; }
}

void readSensors() {
  int16_t t; uint8_t h;
  if (readDht11(t, h)) { tempC10 = t; humidity = h; if (!dhtOk) sendEvent("DHTOK", t); dhtOk = true; dhtFails = 0; }
  else if (++dhtFails >= DHT_FAIL_LIMIT && dhtOk) { dhtOk = false; sendEvent("DHTFAIL", dhtFails); }
}

void readSlots() {
  uint8_t raw = 0;
  for (uint8_t i = 0; i < 4; i++) { bool level = digitalRead(PIN_IR[i]); if (IR_ACTIVE_LOW ? !level : level) raw |= (1 << i); }
  if (raw != slotRaw) { slotRaw = raw; slotChangedAt = millis(); }
  if (raw != slotBits && millis() - slotChangedAt > 200) { slotBits = raw; sendSlots(); }   // 200 ms debounce
}

void sendTelemetry() {                            // TEL,mode,t10,hum,target,rpm,duty,err,fan,flags
  char fan = fanFault ? 'X' : (fanEnabled && duty > 0) ? 'N' : 'F';
  uint8_t flags = (dhtOk ? 1 : 0) | (!fanFault ? 2 : 0) | (failsafe ? 4 : 0) | (fanEnabled ? 8 : 0);
  char b[60]; snprintf(b, sizeof b, "TEL,%c,%d,%u,%d,%d,%u,%d,%c,%u", cfg.mode, tempC10, humidity, target, rpm, duty, target - rpm, fan, flags);
  sendLine(b);
}

void updateLcd() {
  char l0[17], l1[17];
  snprintf(l0, sizeof l0, "%c %2d.%dC %2u%% %4d", cfg.mode, tempC10 / 10, abs(tempC10 % 10), humidity, rpm);
  snprintf(l1, sizeof l1, "T%4d P%3u %c%c%c%c", target, duty, slotBits & 1 ? 'X' : '-', slotBits & 2 ? 'X' : '-', slotBits & 4 ? 'X' : '-', slotBits & 8 ? 'X' : '-');
  if (fanFault) strncpy(l1, "FAN FAULT!      ", 17); else if (!dhtOk) strncpy(l0, "DHT11 FAIL      ", 17);
  if (millis() < lcdMsgUntil) { if (lcdMsgLine) snprintf(l1, sizeof l1, "%-16s", lcdMsg); else snprintf(l0, sizeof l0, "%-16s", lcdMsg); }
  lcd.setCursor(0, 0); lcd.print(l0); lcd.setCursor(0, 1); lcd.print(l1);
}

void setup() {
  wdt_disable();
  pinMode(PIN_BUZZER, OUTPUT); for (uint8_t i = 0; i < 4; i++) pinMode(PIN_IR[i], INPUT_PULLUP);
  pinMode(PIN_TACH, INPUT_PULLUP); attachInterrupt(digitalPinToInterrupt(PIN_TACH), onTach, FALLING);
  pwmBegin();
  esp.begin(9600);
  lcd.init(); lcd.backlight(); lcd.setCursor(0, 0); lcd.print("PARKSYNC"); lcd.setCursor(0, 1); lcd.print("controller boot");
  readSensors(); readSlots();
  sendEvent("BOOT", 1); sendCur(); sendSlots();
  wdt_enable(WDTO_2S);
}

void loop() {
  static uint32_t tCtrl = 0, tDht = 0, tTel = 0, tCur = 0, tLcd = 0;
  uint32_t now = millis();
  wdt_reset();
  pollUart();
  readSlots();
  if (now - tCtrl >= 100) { float dt = (now - tCtrl) / 1000.0; tCtrl = now; controlStep(dt > 0.5 ? 0.1 : dt); }
  if (now - tDht >= 2000) { tDht = now; readSensors(); }
  if (now - tTel >= 1000) { tTel = now; sendTelemetry(); }
  if (now - tCur >= 10000) { tCur = now; sendCur(); sendSlots(); }
  if (now - tLcd >= 500) { tLcd = now; updateLcd(); }
  updateBuzzer();
}

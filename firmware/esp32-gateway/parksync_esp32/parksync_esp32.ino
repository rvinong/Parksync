// PARKSYNC — ESP32-WROOM-32 Wi-Fi gateway. It does NOT compute PID output: the Arduino Uno controls the fan.
//
// Two tasks so the network can never stall the UART or keypad:
//   loop()  (core 1): UART to the Uno, command transactions with ACK/retry, keypad.
//   netTask (core 0): Wi-Fi, HTTPS to the Supabase `hardware-gateway` Edge Function (telemetry, parking readings,
//                     command polling, acknowledgements, PIN checks). The two talk only through FreeRTOS queues.
// A website command is acknowledged only after the Uno ACKs it. No Supabase key lives on this board.
//
// Pins: UART2 RX GPIO16 / TX GPIO17 @ 9600 to Uno D11 (through a divider!) / D10; keypad rows 13,14,18,19,
//       columns 21,22,23,25. Libraries: ArduinoJson 7. Board: ESP32 Dev Module. USB serial 115200.
//
// Keypad: 6 digits + #  reservation PIN check · * clear · A/B/C local AUTO/PID/MANUAL
//         D digits #    set rpm (PID, 500–18000) or PWM percent (MANUAL, 0–100)

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <time.h>
#include "secrets.h"
#include "ca_cert.h"

#define FW_VERSION        "parksync-esp32-2.0.0"
#define UART_BAUD         9600
#define PIN_UART_RX       16
#define PIN_UART_TX       17
#define POLL_MS           1500
#define HEARTBEAT_MS      5000
#define PING_MS           2000
#define ARDUINO_SILENT_MS 5000
#define ACK_TIMEOUT_MS    700
#define ACK_ATTEMPTS      3
#define RPM_SET_MIN       500
#define RPM_SET_MAX       18000

// ── Types (declared before any function so Arduino's auto-prototypes can use them) ───────────────────────────────
struct Sample { char ts[25]; char mode; int t10, hum, target, rpm, duty; char fan; long kpU, kiU, kdU; };
struct Command { long id; bool isFan, enabled; char mode; int target; long kpU, kiU, kdU; int pwm; uint8_t nz; int zoneC10[6], zoneRpm[6]; };
struct Result { long id; char error[40]; };
struct Report { char device[16]; char message[48]; };
struct Pin { char digits[7]; };
struct PinResult { bool online, granted, locked; char slot[4]; };
enum TxKind : uint8_t { TX_QUIET, TX_REMOTE, TX_LOCAL };
struct Tx { uint8_t kind, seq, n; long id; char lines[8][56]; };

QueueHandle_t qSample, qSlots, qCommand, qResult, qReport, qPin, qPinResult;
volatile uint32_t lastArduinoMs = 0;
volatile bool wifiUp = false;

// ── Arduino state (owned by loop) ────────────────────────────────────────────────────────────────────────────────
struct { char mode = 'A'; int target = 12000; long kpU = 0, kiU = 0, kdU = 0; int pwm = 0; bool known = false; } cur;
uint32_t lastTelPrintMs = 0;

const uint8_t ROWS[4] = {13, 14, 18, 19};
const uint8_t COLS[4] = {21, 22, 23, 25};
const char KEYS[4][4] = {{'1', '2', '3', 'A'}, {'4', '5', '6', 'B'}, {'7', '8', '9', 'C'}, {'*', '0', '#', 'D'}};

void isoNow(char *out, size_t n) { time_t t = time(nullptr); if (t < 1700000000) { out[0] = 0; return; } strftime(out, n, "%Y-%m-%dT%H:%M:%SZ", gmtime(&t)); }
const char *modeName(char m) { return m == 'P' ? "PID" : m == 'M' ? "MANUAL" : "AUTO"; }

// ═════════════════════════════════════════ UART side (loop, core 1) ══════════════════════════════════════════════
Tx txRing[4]; uint8_t txHead = 0, txCount = 0;
struct { bool active = false, waiting = false; uint8_t line = 0, attempt = 0; uint32_t at = 0; } txState;
uint8_t nextSeq = 1;
uint8_t takeSeq() { uint8_t s = nextSeq++; if (nextSeq == 0) nextSeq = 1; return s; }

void sendLine(const char *body) {
  uint8_t cs = 0; for (const char *p = body; *p; p++) cs ^= (uint8_t)*p;
  Serial2.printf("$%s*%02X\n", body, cs);
}
Tx *newTx(uint8_t kind, long id) {
  if (txCount >= 4) return nullptr;
  Tx *t = &txRing[(txHead + txCount++) % 4];
  t->kind = kind; t->id = id; t->seq = takeSeq(); t->n = 0;
  return t;
}
void lcdShow(uint8_t line, const char *text) { Tx *t = newTx(TX_QUIET, 0); if (t) snprintf(t->lines[t->n++], 56, "LCD,%u,%u,%.16s", t->seq, line, text); }
void buzz(uint8_t pattern) { Tx *t = newTx(TX_QUIET, 0); if (t) snprintf(t->lines[t->n++], 56, "BEP,%u,%u", t->seq, pattern); }

void finishTx(const char *error) {
  Tx &t = txRing[txHead]; uint8_t kind = t.kind; long id = t.id;
  txHead = (txHead + 1) % 4; txCount--; txState.active = false;
  if (kind == TX_REMOTE) {
    Result r{id, ""}; strlcpy(r.error, error, sizeof r.error);
    xQueueSend(qResult, &r, 0);
    Serial.printf("[cmd] #%ld -> %s\n", id, error[0] ? error : "OK");
  } else if (kind == TX_LOCAL) lcdShow(0, error[0] ? "LOCAL CHG FAILED" : "LOCAL CHANGE OK");
}
// Non-blocking transmit/ACK/retry. Lines are paced so the Uno's 64-byte SoftwareSerial buffer cannot overflow.
void runTx() {
  uint32_t now = millis();
  if (!txState.active) {
    if (!txCount) return;
    txState = {true, false, 0, 1, now};
  }
  Tx &t = txRing[txHead];
  if (!txState.waiting) {
    if ((int32_t)(now - txState.at) < 0) return;
    sendLine(t.lines[txState.line]);
    uint32_t onWire = (strlen(t.lines[txState.line]) + 5) * 11 / 10;
    txState.at = now + onWire + 30;
    if (++txState.line >= t.n) { txState.waiting = true; txState.at += ACK_TIMEOUT_MS; }
  } else if ((int32_t)(now - txState.at) >= 0) {
    if (txState.attempt++ >= ACK_ATTEMPTS) finishTx("arduino_no_ack");
    else { txState.waiting = false; txState.line = 0; txState.at = now; }
  }
}

bool buildConfig(Tx *t, char mode, int target, long kpU, long kiU, long kdU, int pwm, uint8_t nz, const int *zc, const int *zr) {
  if (!t) return false;
  for (uint8_t i = 0; i < nz; i++) snprintf(t->lines[t->n++], 56, "ZON,%u,%u,%u,%d,%d", t->seq, i, nz, zc[i], zr[i]);
  snprintf(t->lines[t->n++], 56, "CFG,%u,%c,%d,%ld,%ld,%ld,%d,%u", t->seq, mode, target, kpU, kiU, kdU, pwm, nz);
  return true;
}
void takeCommand() {
  if (txCount >= 3) return;                                    // leave room for LCD/keypad traffic
  Command c;
  if (xQueueReceive(qCommand, &c, 0) != pdTRUE) return;
  Tx *t = newTx(TX_REMOTE, c.id);
  if (c.isFan) snprintf(t->lines[t->n++], 56, "FAN,%u,%d", t->seq, c.enabled ? 1 : 0);
  else buildConfig(t, c.mode, c.target, c.kpU, c.kiU, c.kdU, c.pwm, c.nz, c.zoneC10, c.zoneRpm);
}

void pushSample(const Sample &s) {
  if (!wifiUp && !s.ts[0]) return;                             // offline without a clock: a timestamp cannot be trusted
  if (xQueueSend(qSample, &s, 0) != pdTRUE) { Sample drop; xQueueReceive(qSample, &drop, 0); xQueueSend(qSample, &s, 0); }
}
void report(const char *device, const char *message) {
  Report r; strlcpy(r.device, device, sizeof r.device); strlcpy(r.message, message, sizeof r.message); xQueueSend(qReport, &r, 0);
}

void handleArduinoLine(char *line) {
  char *star = strrchr(line, '*'); if (!star || star - line < 2) return;
  *star = 0; uint8_t cs = 0; for (char *p = line + 1; *p; p++) cs ^= (uint8_t)*p;
  if (cs != (uint8_t)strtoul(star + 1, nullptr, 16)) { Serial.println("[uart] checksum error"); return; }
  lastArduinoMs = millis();
  char *f[12]; uint8_t n = 0; f[n++] = line + 1;
  for (char *p = line + 1; *p && n < 12; p++) if (*p == ',') { *p = 0; f[n++] = p + 1; }
  const char *t = f[0];
  if (!strcmp(t, "TEL") && n >= 10) {
    Sample s{}; isoNow(s.ts, sizeof s.ts);
    s.mode = f[1][0]; s.t10 = atoi(f[2]); s.hum = atoi(f[3]); s.target = atoi(f[4]); s.rpm = atoi(f[5]); s.duty = atoi(f[6]); s.fan = f[8][0];
    s.kpU = cur.kpU; s.kiU = cur.kiU; s.kdU = cur.kdU;
    int flags = atoi(f[9]);
    if (millis() - lastTelPrintMs > 2000) {
      lastTelPrintMs = millis();
      Serial.printf("[tel] %s target=%d rpm=%d err=%d pwm=%d%% temp=%.1f hum=%d flags=%d wifi=%d\n", modeName(s.mode), s.target, s.rpm, atoi(f[7]), (s.duty * 100 + 127) / 255, s.t10 / 10.0, s.hum, flags, wifiUp);
    }
    if (cur.known && (flags & 1)) pushSample(s);               // never publish gains we do not know or a failed sensor's value
  } else if (!strcmp(t, "CUR") && n >= 7) {
    cur.mode = f[1][0]; cur.target = atoi(f[2]); cur.kpU = atol(f[3]); cur.kiU = atol(f[4]); cur.kdU = atol(f[5]); cur.pwm = atoi(f[6]); cur.known = true;
  } else if (!strcmp(t, "SLT") && n >= 2) {
    int bits = atoi(f[1]); xQueueOverwrite(qSlots, &bits);
  } else if (!strcmp(t, "ACK") && n >= 3) {
    if (txState.active && atoi(f[1]) == txRing[txHead].seq) {
      if (!strcmp(f[2], "OK")) finishTx("");
      else if (n >= 4 && !strcmp(f[3], "ZONES") && txState.attempt < ACK_ATTEMPTS) {
        // The Uno cannot receive while it transmits, so a ZON line can be lost: resend the whole set.
        txState.attempt++; txState.waiting = false; txState.line = 0; txState.at = millis() + 150;
      } else { char e[40]; snprintf(e, sizeof e, "arduino_rejected_%s", n >= 4 ? f[3] : "?"); finishTx(e); }
    }
  } else if (!strcmp(t, "EVT") && n >= 2) {
    Serial.printf("[uart] event %s\n", f[1]);
    if (!strcmp(f[1], "DHTFAIL")) report("arduino-uno", "dht11_read_failed");
    else if (!strcmp(f[1], "TACHFAIL")) report("arduino-uno", "fan_running_without_tach_pulses");
  }
}
void pollUart() {
  static char buf[96]; static uint8_t len = 0;
  while (Serial2.available()) {
    char c = Serial2.read();
    if (c == '$') len = 0;
    if (c == '\n' || c == '\r') { if (len && buf[0] == '$') { buf[len] = 0; handleArduinoLine(buf); } len = 0; continue; }
    if (len < sizeof buf - 1) buf[len++] = c; else len = 0;
  }
}

// ── Keypad ───────────────────────────────────────────────────────────────────────────────────────────────────────
char scanKeypad() {
  static char last = 0; static uint32_t since = 0; static bool reported = false;
  char key = 0;
  for (uint8_t r = 0; r < 4 && !key; r++) {
    digitalWrite(ROWS[r], LOW); delayMicroseconds(5);
    for (uint8_t c = 0; c < 4; c++) if (digitalRead(COLS[c]) == LOW) { key = KEYS[r][c]; break; }
    digitalWrite(ROWS[r], HIGH);
  }
  if (key != last) { last = key; since = millis(); reported = false; return 0; }
  if (key && !reported && millis() - since > 30) { reported = true; return key; }
  return 0;
}
void localConfig(char mode, int target, int pwm) {
  if (!cur.known || txCount >= 3) { lcdShow(0, "NO CTRL STATE"); buzz(2); return; }
  buildConfig(newTx(TX_LOCAL, 0), mode, target, cur.kpU, cur.kiU, cur.kdU, pwm, 0, nullptr, nullptr);
}
void handleKey(char k) {
  static char entry[8] = ""; static uint8_t len = 0; static bool setting = false;
  if (k >= '0' && k <= '9') {
    if (len < 6) { entry[len++] = k; entry[len] = 0; }
    char shown[17];
    if (setting) snprintf(shown, sizeof shown, "SET: %s", entry);
    else { strcpy(shown, "PIN: "); for (uint8_t i = 0; i < len; i++) strcat(shown, "*"); }   // never echo PIN digits
    lcdShow(1, shown);
    return;
  }
  if (k == '*') lcdShow(1, "CLEARED");
  else if (k == 'A' || k == 'B' || k == 'C') localConfig(k == 'A' ? 'A' : k == 'B' ? 'P' : 'M', cur.target, cur.pwm);
  else if (k == 'D') { setting = true; len = 0; entry[0] = 0; lcdShow(1, cur.mode == 'M' ? "SET PWM % 0-100" : "SET RPM"); return; }
  else if (k == '#') {
    if (setting) {
      long v = atol(entry);
      if (cur.mode == 'M' && v <= 100 && len) localConfig('M', cur.target, (v * 255 + 50) / 100);
      else if (cur.mode == 'P' && v >= RPM_SET_MIN && v <= RPM_SET_MAX) localConfig('P', v, cur.pwm);
      else { lcdShow(1, "OUT OF RANGE"); buzz(2); }
    } else if (len == 6) {
      Pin p; strlcpy(p.digits, entry, sizeof p.digits); xQueueOverwrite(qPin, &p); lcdShow(1, "CHECKING...");
    } else { lcdShow(1, "PIN = 6 DIGITS"); buzz(2); }
  }
  len = 0; entry[0] = 0; setting = false;
}
void showPinResult() {
  PinResult r;
  if (xQueueReceive(qPinResult, &r, 0) != pdTRUE) return;
  if (!r.online) { lcdShow(1, "OFFLINE - RETRY"); buzz(2); }
  else if (r.granted) { char m[17]; snprintf(m, sizeof m, "ACCESS OK %s", r.slot); lcdShow(1, m); buzz(1); }
  else if (r.locked) { lcdShow(1, "LOCKED - WAIT"); buzz(3); }
  else { lcdShow(1, "ACCESS DENIED"); buzz(2); }
}

// ═════════════════════════════════════════ Network side (netTask, core 0) ════════════════════════════════════════
WiFiClientSecure tls;

int gateway(JsonDocument &body, JsonDocument *reply = nullptr) {
  static HTTPClient http;                                     // static: keeps the TLS connection open between calls
  http.setReuse(true); http.setTimeout(5000); http.setConnectTimeout(5000);
  if (!http.begin(tls, GATEWAY_URL)) return -100;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-hardware-token", HARDWARE_TOKEN);
  String payload; serializeJson(body, payload);
  int code = http.POST(payload);
  if (code >= 200 && code < 300) { String r = http.getString(); if (reply) deserializeJson(*reply, r); }
  else Serial.printf("[gateway] %s -> %d %s\n", body["action"].as<const char *>(), code, code > 0 ? http.getString().c_str() : http.errorToString(code).c_str());
  http.end();
  return code;
}
bool ok2xx(int code) { return code >= 200 && code < 300; }
bool acknowledge(long id, const char *error) {
  JsonDocument b; b["action"] = "ack_command"; b["command_id"] = id; b["ok"] = error[0] == 0;
  if (error[0]) b["error"] = error; else b["result"]["applied_by"] = "arduino-uno";
  int code = gateway(b);
  return ok2xx(code) || code == 409;                          // 409: already acknowledged
}
bool inRange(JsonVariant v, double lo, double hi) { return v.is<double>() && v.as<double>() >= lo && v.as<double>() <= hi; }

const char *parseCommand(JsonObject c, Command &out) {
  const char *type = c["command_type"] | ""; JsonObject p = c["payload"];
  out = {}; out.id = c["id"];
  if (!strcmp(type, "SET_FAN")) { if (!p["enabled"].is<bool>()) return "invalid_payload"; out.isFan = true; out.enabled = p["enabled"]; return nullptr; }
  if (!strcmp(type, "GATE")) return "no_barrier_installed";
  if (strcmp(type, "SET_CONFIG")) return "unsupported_command";
  const char *mode = p["mode"] | "";
  if (strcmp(mode, "AUTO") && strcmp(mode, "PID") && strcmp(mode, "MANUAL")) return "invalid_mode";
  if (!inRange(p["target_rpm"], RPM_SET_MIN, RPM_SET_MAX) || !inRange(p["kp"], 0, 100) || !inRange(p["ki"], 0, 100) || !inRange(p["kd"], 0, 100) || !inRange(p["pwm"], 0, 255)) return "invalid_range";
  out.mode = !strcmp(mode, "PID") ? 'P' : !strcmp(mode, "MANUAL") ? 'M' : 'A';
  out.target = p["target_rpm"]; out.pwm = p["pwm"];
  out.kpU = lround(p["kp"].as<double>() * 1e6); out.kiU = lround(p["ki"].as<double>() * 1e6); out.kdU = lround(p["kd"].as<double>() * 1e6);
  JsonArray zones = p["auto_thresholds"];
  if (!zones.isNull()) {
    if (zones.size() < 1 || zones.size() > 6) return "invalid_zone_count";
    for (JsonObject z : zones) {
      if (!inRange(z["max_celsius"], -55, 125) || !inRange(z["rpm"], RPM_SET_MIN, RPM_SET_MAX)) return "invalid_zone";
      out.zoneC10[out.nz] = lround(z["max_celsius"].as<double>() * 10); out.zoneRpm[out.nz] = z["rpm"]; out.nz++;
    }
  }
  return nullptr;
}
void pollCommands() {
  static long handled[16] = {0}; static uint8_t hi = 0;       // the gateway repeats a command until it is acknowledged
  JsonDocument b, reply; b["action"] = "poll_commands";
  if (!ok2xx(gateway(b, &reply))) return;
  JsonArray cmds = reply["commands"];
  long newestConfig = 0;
  for (JsonObject c : cmds) if (!strcmp(c["command_type"] | "", "SET_CONFIG")) newestConfig = max(newestConfig, c["id"].as<long>());
  for (JsonObject c : cmds) {
    long id = c["id"]; bool seen = false; for (long h : handled) if (h == id) seen = true;
    if (seen) continue;
    Command cmd; const char *err = parseCommand(c, cmd);
    char superseded[32];
    if (!err && !cmd.isFan && id != newestConfig) { snprintf(superseded, sizeof superseded, "superseded_by_%ld", newestConfig); err = superseded; }
    if (err) { if (!acknowledge(id, err)) continue; }
    else if (!lastArduinoMs || millis() - lastArduinoMs > ARDUINO_SILENT_MS) { if (!acknowledge(id, "arduino_offline")) continue; }
    else if (xQueueSend(qCommand, &cmd, 0) != pdTRUE) continue;            // busy: take it on a later poll
    handled[hi++ % 16] = id;
  }
}
void sendSample() {
  Sample s;
  for (uint8_t i = 0; i < 3 && xQueuePeek(qSample, &s, 0) == pdTRUE; i++) {
    JsonDocument b; b["action"] = "telemetry";
    b["temperature_celsius"] = s.t10 / 10.0; b["humidity_percent"] = s.hum;
    b["target_rpm"] = s.target; b["actual_rpm"] = s.rpm; b["pwm_output"] = s.duty;
    b["kp"] = s.kpU / 1e6; b["ki"] = s.kiU / 1e6; b["kd"] = s.kdU / 1e6;
    b["control_mode"] = modeName(s.mode);
    b["fan_status"] = s.fan == 'X' ? "FAULT" : s.fan == 'N' ? "ON" : "OFF";
    if (s.ts[0]) b["timestamp"] = s.ts;
    int code = gateway(b);
    if (!ok2xx(code) && code != 400) return;                  // keep it; 400 = permanently bad sample, drop it
    xQueueReceive(qSample, &s, 0);
  }
}
void sendSlots() {
  int bits;
  if (xQueueReceive(qSlots, &bits, 0) != pdTRUE) return;
  JsonDocument b; b["action"] = "slot_reading"; JsonArray r = b["readings"].to<JsonArray>();
  for (uint8_t i = 0; i < 4; i++) { JsonObject o = r.add<JsonObject>(); char code[4]; snprintf(code, sizeof code, "A%u", i + 1); o["slot_code"] = code; o["vehicle_detected"] = (bits >> i) & 1; }
  if (!ok2xx(gateway(b)) && !uxQueueMessagesWaiting(qSlots)) xQueueSend(qSlots, &bits, 0);
}
void netTask(void *) {
  uint32_t tPoll = 0, tBeat = 0, tRetry = 0, bootMs = millis(); bool silentReported = false;
  WiFi.mode(WIFI_STA); WiFi.setAutoReconnect(true); WiFi.begin(WIFI_SSID, WIFI_PASS);
  tls.setCACert(SUPABASE_ROOT_CA);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(20));
    bool up = WiFi.status() == WL_CONNECTED;
    if (up != wifiUp) { wifiUp = up; Serial.println(up ? "[wifi] connected" : "[wifi] disconnected"); }
    if (!up) {
      if (millis() - tRetry > 10000) { tRetry = millis(); WiFi.disconnect(); WiFi.begin(WIFI_SSID, WIFI_PASS); }
      Pin p; if (xQueueReceive(qPin, &p, 0) == pdTRUE) { PinResult r{false, false, false, ""}; xQueueOverwrite(qPinResult, &r); }
      continue;
    }
    Result res; if (xQueuePeek(qResult, &res, 0) == pdTRUE && acknowledge(res.id, res.error)) xQueueReceive(qResult, &res, 0);
    Pin p;
    if (xQueueReceive(qPin, &p, 0) == pdTRUE) {
      JsonDocument b, reply; b["action"] = "verify_access"; b["pin"] = p.digits;
      PinResult r{false, false, false, ""}; r.online = ok2xx(gateway(b, &reply));
      if (r.online) { r.granted = reply["granted"] == true; r.locked = !strcmp(reply["reason"] | "", "LOCKED"); strlcpy(r.slot, reply["slot_code"] | "", sizeof r.slot); }
      xQueueOverwrite(qPinResult, &r);
    }
    Report rep; if (xQueueReceive(qReport, &rep, 0) == pdTRUE) { JsonDocument b; b["action"] = "report_error"; b["device_id"] = rep.device; b["error"] = rep.message; gateway(b); }
    sendSlots();
    sendSample();
    if (millis() - tPoll >= POLL_MS) { tPoll = millis(); pollCommands(); }
    if (millis() - tBeat >= HEARTBEAT_MS) {
      tBeat = millis();
      bool link = lastArduinoMs && millis() - lastArduinoMs < ARDUINO_SILENT_MS;
      JsonDocument b; b["action"] = "heartbeat"; b["firmware_version"] = FW_VERSION; b["rssi"] = WiFi.RSSI(); b["uptime_seconds"] = millis() / 1000; b["arduino_link"] = link;
      gateway(b);
      if (link) silentReported = false;
      else if (!silentReported && millis() - bootMs > 15000) { report("esp32-gateway", "arduino_uart_silent"); silentReported = true; }
    }
  }
}

// ═══════════════════════════════════════════════════ Setup / loop ════════════════════════════════════════════════
void setup() {
  Serial.begin(115200);
  Serial.println("\n[boot] " FW_VERSION);
  Serial2.setRxBufferSize(1024);
  Serial2.begin(UART_BAUD, SERIAL_8N1, PIN_UART_RX, PIN_UART_TX);
  for (uint8_t r = 0; r < 4; r++) { pinMode(ROWS[r], OUTPUT); digitalWrite(ROWS[r], HIGH); }
  for (uint8_t c = 0; c < 4; c++) pinMode(COLS[c], INPUT_PULLUP);
  qSample = xQueueCreate(120, sizeof(Sample)); qSlots = xQueueCreate(1, sizeof(int));
  qCommand = xQueueCreate(4, sizeof(Command)); qResult = xQueueCreate(8, sizeof(Result)); qReport = xQueueCreate(4, sizeof(Report));
  qPin = xQueueCreate(1, sizeof(Pin)); qPinResult = xQueueCreate(1, sizeof(PinResult));
  Tx *t = newTx(TX_QUIET, 0); snprintf(t->lines[t->n++], 56, "GET,%u", t->seq);   // learn the Uno's current settings
  xTaskCreatePinnedToCore(netTask, "net", 12288, nullptr, 1, nullptr, 0);
}
void loop() {
  static uint32_t tPing = 0;
  pollUart();
  takeCommand();
  runTx();
  char k = scanKeypad(); if (k) handleKey(k);
  showPinResult();
  if (!txState.active && millis() - tPing >= PING_MS) { tPing = millis(); char b[16]; snprintf(b, sizeof b, "PNG,0,%d", wifiUp ? 1 : 0); sendLine(b); }
  delay(2);                                                    // yields to the scheduler
}

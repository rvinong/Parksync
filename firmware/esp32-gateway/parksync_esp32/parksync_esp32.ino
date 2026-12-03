// PARKSYNC — ESP32 Wi-Fi gateway.
// Relays Arduino telemetry and parking-sensor readings to the Supabase `hardware-gateway` Edge Function, polls for
// operator commands, forwards them to the Arduino over UART, and acknowledges them only after the Arduino ACKs.
// The ESP32 never computes PID output and never holds a Supabase key — only the hardware token in secrets.h.
//
// Pins: UART2 RX GPIO16 / TX GPIO17 @ 9600 to the Uno (D10/D11); keypad rows GPIO13,14,18,19, columns GPIO21,22,23,25.
// Libraries: ArduinoJson 7.x (Benoit Blanchon). Board: ESP32 Dev Module.
//
// Keypad:
//   0–9 + #   enter a 6-digit reservation PIN → verified by the website → result on the LCD + buzzer
//   *         clear the entry
//   A / B / C switch the controller locally to AUTO / PID / MANUAL (keeps current values)
//   D n… #    set a value locally: target RPM in PID (500–4000) or PWM in MANUAL (0–255)
//   Local changes appear on the website through telemetry; the website's "Applied" row only tracks its own commands.

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <time.h>
#include "secrets.h"
#include "ca_cert.h"

#define FW_VERSION        "parksync-esp32-1.0.0"
#define UART_BAUD         9600
#define PIN_UART_RX       16
#define PIN_UART_TX       17
#define POLL_MS           1500
#define HEARTBEAT_MS      5000
#define ARDUINO_SILENT_MS 5000
#define ACK_TIMEOUT_MS    700
#define ACK_RETRIES       3

const uint8_t ROWS[4] = {13, 14, 18, 19};
const uint8_t COLS[4] = {21, 22, 23, 25};
const char KEYS[4][4] = {{'1', '2', '3', 'A'}, {'4', '5', '6', 'B'}, {'7', '8', '9', 'C'}, {'*', '0', '#', 'D'}};

WiFiClientSecure tls;

// Latest state reported by the Arduino ($TEL / $CUR / $SLT).
struct { char mode = 'A'; int t10 = 0, hum = 0, target = 0, rpm = 0, duty = 0; char fan = 'F'; int flags = 0; bool fresh = false; } tel;
struct { char mode = 'A'; int target = 2500; long kpM = 80, kiM = 50, kdM = 0; int pwm = 0; bool known = false; } cur;
int slotBits = -1; bool slotsDirty = false;
uint32_t lastArduinoMs = 0; bool silentReported = false;

// UART command bookkeeping
uint8_t nextSeq = 1;
volatile int ackSeq = -1; char ackErr[16] = "";

// Telemetry buffered while offline (only NTP-timestamped samples, so the timeline stays true).
struct Sample { char ts[25]; char mode; int t10, hum, target, rpm, duty; char fan; };
Sample backlog[60]; uint8_t backlogHead = 0, backlogCount = 0;

// Commands already handled (the gateway keeps returning a command until it is acknowledged).
long handled[16] = {0}; uint8_t handledIdx = 0;
bool wasHandled(long id) { for (long h : handled) if (h == id) return true; return false; }
void markHandled(long id) { handled[handledIdx++ % 16] = id; }

// ── Time ──────────────────────────────────────────────────────────────────────────────────────────────────────────
bool clockSynced() { return time(nullptr) > 1700000000; }
void isoNow(char *out, size_t n) { time_t t = time(nullptr); if (t < 1700000000) { out[0] = 0; return; } strftime(out, n, "%Y-%m-%dT%H:%M:%SZ", gmtime(&t)); }

// ── Gateway HTTP (one persistent TLS connection, verified against the Supabase root CA) ──────────────────────────
int gateway(JsonDocument &body, JsonDocument *reply = nullptr) {
  if (WiFi.status() != WL_CONNECTED) return -1;
  HTTPClient http;
  http.setReuse(true);
  http.setTimeout(5000);
  if (!http.begin(tls, GATEWAY_URL)) return -2;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-hardware-token", HARDWARE_TOKEN);
  String payload; serializeJson(body, payload);
  int code = http.POST(payload);
  if (code >= 200 && code < 300) { if (reply) deserializeJson(*reply, http.getString()); }
  else Serial.printf("[gateway] %s -> %d %s\n", body["action"].as<const char *>(), code, code > 0 ? http.getString().c_str() : http.errorToString(code).c_str());
  http.end();
  return code;
}
bool ok(int code) { return code >= 200 && code < 300; }

void reportError(const char *device, const char *message) {
  JsonDocument b; b["action"] = "report_error"; b["device_id"] = device; b["error"] = message; gateway(b);
}

// ── UART (checksummed lines: $TYPE,...*CS) ───────────────────────────────────────────────────────────────────────
void sendLine(const char *body) {
  uint8_t cs = 0; for (const char *p = body; *p; p++) cs ^= (uint8_t)*p;
  Serial2.printf("$%s*%02X\n", body, cs);
}
uint8_t takeSeq() { uint8_t s = nextSeq++; if (nextSeq == 0) nextSeq = 1; return s; }

void handleArduinoLine(char *line) {
  char *star = strrchr(line, '*'); if (!star || star - line < 2) return;
  *star = 0; uint8_t cs = 0; for (char *p = line + 1; *p; p++) cs ^= (uint8_t)*p;
  if (cs != (uint8_t)strtoul(star + 1, nullptr, 16)) return;
  lastArduinoMs = millis(); silentReported = false;
  char *f[12]; uint8_t n = 0; f[n++] = line + 1;
  for (char *p = line + 1; *p && n < 12; p++) if (*p == ',') { *p = 0; f[n++] = p + 1; }
  const char *t = f[0];
  if (!strcmp(t, "TEL") && n >= 10) {
    tel.mode = f[1][0]; tel.t10 = atoi(f[2]); tel.hum = atoi(f[3]); tel.target = atoi(f[4]); tel.rpm = atoi(f[5]);
    tel.duty = atoi(f[6]); tel.fan = f[8][0]; tel.flags = atoi(f[9]); tel.fresh = true;
  } else if (!strcmp(t, "CUR") && n >= 7) {
    cur.mode = f[1][0]; cur.target = atoi(f[2]); cur.kpM = atol(f[3]); cur.kiM = atol(f[4]); cur.kdM = atol(f[5]); cur.pwm = atoi(f[6]); cur.known = true;
  } else if (!strcmp(t, "SLT") && n >= 2) {
    slotBits = atoi(f[1]); slotsDirty = true;
  } else if (!strcmp(t, "ACK") && n >= 3) {
    strncpy(ackErr, n >= 4 ? f[3] : "", sizeof ackErr - 1);
    ackSeq = strcmp(f[2], "OK") ? -1000 - atoi(f[1]) : atoi(f[1]);   // negative encodes a rejected seq
  } else if (!strcmp(t, "EVT") && n >= 2) {
    if (!strcmp(f[1], "DHTFAIL")) reportError("arduino-uno", "dht11_read_failed");
    else if (!strcmp(f[1], "TACHFAIL")) reportError("arduino-uno", "fan_running_without_tach_pulses");
    else if (!strcmp(f[1], "BOOT")) Serial.println("[uart] Arduino booted");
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

// Sends the lines (all carrying `seq`) and waits for the Arduino's ACK; resends on timeout. Returns "" on success,
// or an error code to report back to the website.
String exchange(uint8_t seq, const String lines[], uint8_t count) {
  for (uint8_t attempt = 0; attempt < ACK_RETRIES; attempt++) {
    ackSeq = -1;
    for (uint8_t i = 0; i < count; i++) { sendLine(lines[i].c_str()); delay(15); }    // pace for SoftwareSerial
    uint32_t start = millis();
    while (millis() - start < ACK_TIMEOUT_MS) {
      pollUart();
      if (ackSeq == seq) return "";
      if (ackSeq == -1000 - seq) return String("arduino_rejected_") + ackErr;
      delay(2);
    }
  }
  return "arduino_no_ack";
}

// ── Website commands ─────────────────────────────────────────────────────────────────────────────────────────────
char modeLetter(const char *m) { return !strcmp(m, "PID") ? 'P' : !strcmp(m, "MANUAL") ? 'M' : 'A'; }
const char *modeName(char m) { return m == 'P' ? "PID" : m == 'M' ? "MANUAL" : "AUTO"; }

String applyConfig(JsonObject p) {
  uint8_t seq = takeSeq();
  String lines[8]; uint8_t n = 0;
  JsonArray zones = p["auto_thresholds"].as<JsonArray>();
  if (!zones.isNull()) {
    uint8_t count = zones.size(); if (count < 1 || count > 6) return "invalid_zone_count";
    uint8_t i = 0;
    for (JsonObject z : zones) {
      char b[48]; snprintf(b, sizeof b, "ZON,%u,%u,%u,%ld,%d", seq, i++, count, lroundf(z["max_celsius"].as<float>() * 10), z["rpm"].as<int>());
      lines[n++] = b;
    }
  }
  char b[60];
  snprintf(b, sizeof b, "CFG,%u,%c,%d,%ld,%ld,%ld,%d", seq, modeLetter(p["mode"] | "AUTO"), p["target_rpm"].as<int>(),
           lroundf(p["kp"].as<float>() * 1000), lroundf(p["ki"].as<float>() * 1000), lroundf(p["kd"].as<float>() * 1000), p["pwm"].as<int>());
  lines[n++] = b;
  return exchange(seq, lines, n);
}

void acknowledge(long id, const String &error) {
  JsonDocument b; b["action"] = "ack_command"; b["command_id"] = id; b["ok"] = error.length() == 0;
  if (error.length()) b["error"] = error; else b["result"]["applied_by"] = "arduino-uno";
  int code = gateway(b);
  if (ok(code) || code == 409) markHandled(id);                      // 409 = already acknowledged: also done
}

void pollCommands() {
  JsonDocument b, reply; b["action"] = "poll_commands";
  if (!ok(gateway(b, &reply))) return;
  JsonArray cmds = reply["commands"].as<JsonArray>();
  long newestConfig = 0;                                             // apply only the newest pending SET_CONFIG
  for (JsonObject c : cmds) if (!strcmp(c["command_type"] | "", "SET_CONFIG")) newestConfig = max(newestConfig, c["id"].as<long>());
  for (JsonObject c : cmds) {
    long id = c["id"]; const char *type = c["command_type"] | "";
    if (wasHandled(id)) continue;
    String err;
    if (!strcmp(type, "SET_CONFIG")) err = id == newestConfig ? applyConfig(c["payload"]) : String("superseded_by_") + newestConfig;
    else if (!strcmp(type, "SET_FAN")) { uint8_t seq = takeSeq(); char l[24]; snprintf(l, sizeof l, "FAN,%u,%d", seq, c["payload"]["enabled"].as<bool>() ? 1 : 0); String lines[1] = {l}; err = exchange(seq, lines, 1); }
    else if (!strcmp(type, "GATE")) err = "no_barrier_installed";
    else err = "unsupported_command";
    Serial.printf("[cmd] #%ld %s -> %s\n", id, type, err.length() ? err.c_str() : "OK");
    acknowledge(id, err);
  }
}

// ── Telemetry, slots, heartbeat ──────────────────────────────────────────────────────────────────────────────────
void fillTelemetry(JsonDocument &b, const Sample &s) {
  b["action"] = "telemetry";
  b["temperature_celsius"] = s.t10 / 10.0; b["humidity_percent"] = s.hum;
  b["target_rpm"] = s.target; b["actual_rpm"] = s.rpm; b["pwm_output"] = s.duty;
  b["kp"] = cur.kpM / 1000.0; b["ki"] = cur.kiM / 1000.0; b["kd"] = cur.kdM / 1000.0;
  b["control_mode"] = modeName(s.mode);
  b["fan_status"] = s.fan == 'X' ? "FAULT" : s.fan == 'N' ? "ON" : "OFF";
  if (s.ts[0]) b["timestamp"] = s.ts;
}
void publishTelemetry() {
  if (!tel.fresh || !cur.known) return;                              // gains come from $CUR; never invent them
  tel.fresh = false;
  Sample s; isoNow(s.ts, sizeof s.ts); s.mode = tel.mode; s.t10 = tel.t10; s.hum = tel.hum; s.target = tel.target; s.rpm = tel.rpm; s.duty = tel.duty; s.fan = tel.fan;
  JsonDocument b; fillTelemetry(b, s);
  if (ok(gateway(b))) return;
  if (s.ts[0]) { backlog[(backlogHead + backlogCount) % 60] = s; if (backlogCount < 60) backlogCount++; else backlogHead = (backlogHead + 1) % 60; }
}
void flushBacklog() {
  for (uint8_t i = 0; i < 5 && backlogCount; i++) {
    JsonDocument b; fillTelemetry(b, backlog[backlogHead]);
    if (!ok(gateway(b))) return;
    backlogHead = (backlogHead + 1) % 60; backlogCount--;
  }
}
void publishSlots() {
  if (!slotsDirty || slotBits < 0) return;
  JsonDocument b; b["action"] = "slot_reading";
  JsonArray r = b["readings"].to<JsonArray>();
  for (uint8_t i = 0; i < 4; i++) { JsonObject o = r.add<JsonObject>(); char code[4]; snprintf(code, sizeof code, "A%u", i + 1); o["slot_code"] = code; o["vehicle_detected"] = (slotBits >> i) & 1; }
  if (ok(gateway(b))) slotsDirty = false;
}
void heartbeat() {
  bool link = lastArduinoMs && millis() - lastArduinoMs < ARDUINO_SILENT_MS;
  JsonDocument b; b["action"] = "heartbeat"; b["firmware_version"] = FW_VERSION; b["rssi"] = WiFi.RSSI();
  b["uptime_seconds"] = millis() / 1000; b["arduino_link"] = link;
  gateway(b);
  if (!link && !silentReported && millis() > 15000) { reportError("esp32-gateway", "arduino_uart_silent"); silentReported = true; }
}

// ── Keypad ───────────────────────────────────────────────────────────────────────────────────────────────────────
char scanKeypad() {
  static char last = 0; static uint32_t since = 0; static bool reported = false;
  char key = 0;
  for (uint8_t r = 0; r < 4 && !key; r++) {
    digitalWrite(ROWS[r], LOW);
    delayMicroseconds(5);
    for (uint8_t c = 0; c < 4; c++) if (digitalRead(COLS[c]) == LOW) { key = KEYS[r][c]; break; }
    digitalWrite(ROWS[r], HIGH);
  }
  if (key != last) { last = key; since = millis(); reported = false; return 0; }
  if (key && !reported && millis() - since > 30) { reported = true; return key; }   // 30 ms debounce, one event per press
  return 0;
}
void lcdShow(uint8_t line, const char *text) { uint8_t seq = takeSeq(); char l[40]; snprintf(l, sizeof l, "LCD,%u,%u,%.16s", seq, line, text); String lines[1] = {l}; exchange(seq, lines, 1); }
void buzz(uint8_t pattern) { uint8_t seq = takeSeq(); char l[20]; snprintf(l, sizeof l, "BEP,%u,%u", seq, pattern); String lines[1] = {l}; exchange(seq, lines, 1); }

void localConfig(char mode, int target, int pwm) {
  if (!cur.known) { lcdShow(0, "NO CTRL STATE"); buzz(2); return; }
  uint8_t seq = takeSeq(); char b[60];
  snprintf(b, sizeof b, "CFG,%u,%c,%d,%ld,%ld,%ld,%d", seq, mode, target, cur.kpM, cur.kiM, cur.kdM, pwm);
  String lines[1] = {b};
  String err = exchange(seq, lines, 1);
  lcdShow(0, err.length() ? "LOCAL CHG FAILED" : "LOCAL CHANGE OK");
}

void handleKey(char k) {
  static char entry[8] = ""; static uint8_t len = 0; static bool setting = false;
  if (k >= '0' && k <= '9') {
    if (len < 6) { entry[len++] = k; entry[len] = 0; }
    char shown[17];
    if (setting) snprintf(shown, sizeof shown, "SET: %s", entry);
    else { strcpy(shown, "PIN: "); for (uint8_t i = 0; i < len; i++) strcat(shown, "*"); }   // never echo PIN digits
    lcdShow(1, shown);
  } else if (k == '*') { len = 0; entry[0] = 0; setting = false; lcdShow(1, "CLEARED"); }
  else if (k == 'A' || k == 'B' || k == 'C') { localConfig(k == 'A' ? 'A' : k == 'B' ? 'P' : 'M', cur.target, cur.pwm); }
  else if (k == 'D') { setting = true; len = 0; entry[0] = 0; lcdShow(1, cur.mode == 'M' ? "SET PWM 0-255" : "SET RPM 500-4000"); }
  else if (k == '#') {
    if (setting) {
      int v = atoi(entry);
      if (cur.mode == 'M' && v >= 0 && v <= 255) localConfig('M', cur.target, v);
      else if (cur.mode == 'P' && v >= 500 && v <= 4000) localConfig('P', v, cur.pwm);
      else { lcdShow(1, "OUT OF RANGE"); buzz(2); }
    } else if (len == 6) {
      lcdShow(1, "CHECKING...");
      JsonDocument b, reply; b["action"] = "verify_access"; b["pin"] = entry;
      if (!ok(gateway(b, &reply))) { lcdShow(1, "OFFLINE - RETRY"); buzz(2); }
      else if (reply["granted"] == true) { char m[17]; snprintf(m, sizeof m, "ACCESS OK %s", reply["slot_code"] | ""); lcdShow(1, m); buzz(1); }
      else { lcdShow(1, "ACCESS DENIED"); buzz(2); }
    } else { lcdShow(1, "PIN = 6 DIGITS"); buzz(2); }
    len = 0; entry[0] = 0; setting = false;
  }
}

// ── Setup / loop ─────────────────────────────────────────────────────────────────────────────────────────────────
void connectWifi() {
  WiFi.mode(WIFI_STA); WiFi.setAutoReconnect(true); WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("[wifi] connecting");
  for (uint8_t i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) { delay(250); Serial.print('.'); }
  Serial.println(WiFi.status() == WL_CONNECTED ? " connected" : " not yet (will keep retrying)");
}

void setup() {
  Serial.begin(115200);
  Serial2.setRxBufferSize(1024);
  Serial2.begin(UART_BAUD, SERIAL_8N1, PIN_UART_RX, PIN_UART_TX);
  for (uint8_t r = 0; r < 4; r++) { pinMode(ROWS[r], OUTPUT); digitalWrite(ROWS[r], HIGH); }
  for (uint8_t c = 0; c < 4; c++) pinMode(COLS[c], INPUT_PULLUP);
  tls.setCACert(SUPABASE_ROOT_CA);
  connectWifi();
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  uint8_t seq = takeSeq(); char l[16]; snprintf(l, sizeof l, "GET,%u", seq); String lines[1] = {l}; exchange(seq, lines, 1);   // learn the Arduino's config
}

void loop() {
  static uint32_t tPoll = 0, tBeat = 0, tRetry = 0;
  uint32_t now = millis();
  pollUart();
  char k = scanKeypad(); if (k) handleKey(k);
  if (WiFi.status() != WL_CONNECTED) {
    if (now - tRetry > 10000) { tRetry = now; WiFi.disconnect(); WiFi.begin(WIFI_SSID, WIFI_PASS); }
    if (tel.fresh) { tel.fresh = false; Sample s; isoNow(s.ts, sizeof s.ts); if (s.ts[0]) { s.mode = tel.mode; s.t10 = tel.t10; s.hum = tel.hum; s.target = tel.target; s.rpm = tel.rpm; s.duty = tel.duty; s.fan = tel.fan; backlog[(backlogHead + backlogCount) % 60] = s; if (backlogCount < 60) backlogCount++; else backlogHead = (backlogHead + 1) % 60; } }
    return;
  }
  publishTelemetry();
  publishSlots();
  if (now - tPoll >= POLL_MS) { tPoll = now; pollCommands(); flushBacklog(); }
  if (now - tBeat >= HEARTBEAT_MS) { tBeat = now; heartbeat(); }
}

// Copy this file to secrets.h (git-ignored) and fill in your values. Never commit secrets.h.
// The ESP32 only needs the hardware token. Do NOT put any Supabase key (service role or publishable) on the device.
#pragma once
#define WIFI_SSID       "your-wifi-name"
#define WIFI_PASS       "your-wifi-password"
#define GATEWAY_URL     "https://<project-ref>.supabase.co/functions/v1/hardware-gateway"
#define HARDWARE_TOKEN  "<same value as the HARDWARE_INGEST_TOKEN Edge Function secret>"

// Build-time constants for the ESP32 (esp32dev) firmware. Runtime sensor
// settings are changed from the dashboard (set_config) and stored in NVS.
// Network credentials are NOT here: they are provisioned over USB serial
// (net_config) and stored in NVS, so no secret is ever compiled in or
// committed. See docs/ESP32_SETUP.md.
#pragma once

#define FW_VERSION "2.0.0-esp32"
#define PROTOCOL_VERSION 1
#define DEVICE_NAME "sfu-racerbot-laptimer"
#define BOARD_NAME "esp32"

// Receiver DOUT. PROVISIONAL: GPIO 27 pending Shaunak's wiring. Override with
// build_flags = -DSENSOR_PIN=<n> in platformio.ini. Allowed: an input-capable
// GPIO that is not a strapping pin (0, 2, 5, 12, 15) and not wired to the
// module's flash (6-11). GPIO 34-39 work but have no internal pull-up.
#ifndef SENSOR_PIN
#define SENSOR_PIN 27
#endif

// Factory defaults (same as the UNO). UNVERIFIED for the purchased receiver.
#define DEFAULT_BLOCKED_LEVEL 0
#define DEFAULT_PULLUP 1
#define DEFAULT_DEBOUNCE_US 1000UL
#define DEFAULT_MIN_LAP_MS 3000UL
#define DEFAULT_BLOCK_WARN_MS 2000UL

#define DEBOUNCE_US_MAX 50000UL
#define MIN_LAP_MS_MIN 100UL
#define MIN_LAP_MS_MAX 600000UL
#define BLOCK_WARN_MS_MIN 100UL
#define BLOCK_WARN_MS_MAX 60000UL

// Race formats accepted in `start` (0 = off).
#define RACE_LAPS_MAX 10000UL
#define RACE_MS_MAX 86400000UL  // 24 h

#define HEARTBEAT_INTERVAL_MS 1000UL
#define DIAG_INTERVAL_MS 200UL
#define DIAG_NOISE_EVENTS_PER_S 20

#define EDGE_RING_SIZE 64  // power of two
#define CMD_LINE_MAX 400   // net_config carries SSID, password, URL and key

// ------------------------------------------------------------------ network
#define OUTBOX_CAPACITY 64         // undelivered events kept (also persisted)
#define SYNC_MAX_EVENTS 16         // events per request
#define SYNC_BODY_MAX 6144         // request body buffer
#define SYNC_RESPONSE_MAX 4096     // larger responses are rejected
#define POLL_MS_DEFAULT 1000UL     // server may change it (poll_ms)
#define POLL_MS_MIN 250UL
#define POLL_MS_MAX 30000UL
#define EVENT_FLUSH_MS 50UL        // send new events after at most this delay
#define HTTP_CONNECT_TIMEOUT_MS 4000
#define HTTP_TIMEOUT_MS 5000
#define BACKOFF_BASE_MS 500UL
#define BACKOFF_MAX_MS 30000UL
#define WIFI_CONNECT_TIMEOUT_MS 20000UL
#define OUTBOX_PERSIST_MS 3000UL   // at most one NVS write per 3 s
#define NET_TASK_STACK 12288
#define NET_TASK_CORE 0            // Arduino loop() (timing) runs on core 1
#define NET_CMD_QUEUE_LEN 8

// Request path that is signed (the URL prefix, if any, is not part of it).
#define SYNC_PATH "/api/v1/device/sync"

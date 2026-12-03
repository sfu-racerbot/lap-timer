// Build-time constants and factory defaults. Runtime settings are changed
// from the dashboard (set_config) and persisted in EEPROM.
#pragma once

#define FW_VERSION "1.0.0"
#define PROTOCOL_VERSION 1
#define DEVICE_NAME "sfu-racerbot-laptimer"

// Receiver DOUT. D2 is INT0 on the ATmega328P.
#define SENSOR_PIN 2

// Factory defaults. UNVERIFIED for the purchased receiver: confirm the output
// level with the beam blocked using the diagnostics view (docs/HARDWARE_TESTING.md).
#define DEFAULT_BLOCKED_LEVEL 0     // raw level that means "beam blocked" (0 = LOW)
#define DEFAULT_PULLUP 1            // enable the internal ~20-50k pull-up on D2
#define DEFAULT_DEBOUNCE_US 1000UL  // level must be stable 1 ms to count
#define DEFAULT_MIN_LAP_MS 3000UL   // ignore crossings < 3 s after the last one
#define DEFAULT_BLOCK_WARN_MS 2000UL

// Accepted ranges for set_config.
#define DEBOUNCE_US_MAX 50000UL
#define MIN_LAP_MS_MIN 100UL
#define MIN_LAP_MS_MAX 600000UL
#define BLOCK_WARN_MS_MIN 100UL
#define BLOCK_WARN_MS_MAX 60000UL

#define HEARTBEAT_INTERVAL_MS 1000UL
#define DIAG_INTERVAL_MS 200UL
#define DIAG_NOISE_EVENTS_PER_S 20

#define EDGE_RING_SIZE 32  // power of two
#define CMD_LINE_MAX 160  // longest dashboard command (set_config) is ~130 chars

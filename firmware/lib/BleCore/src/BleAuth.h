// Race-control authorisation for the Bluetooth link
// (docs/BLUETOOTH_PROTOCOL.md, "Race-control authorisation").
//
// Anyone in radio range can connect and *watch* timing. Commands that change
// what the timer does (start, stop, reset, set_config, clear_counters, diag)
// are accepted over Bluetooth only after the connection has proved knowledge
// of the operator passcode:
//
//   1. The passcode is set over USB (`ble_pass`). The device stores only
//      key = PBKDF2-HMAC-SHA256(passcode, salt, iterations, 32), never the
//      passcode itself. The passcode is never part of the dashboard build.
//   2. `auth_begin` returns salt, iterations and a fresh random nonce.
//   3. The dashboard derives the same key from the passcode the operator
//      types and replies with mac = HMAC-SHA256(key, "rb-ble-auth-v1\n" + nonce).
//   4. A correct mac authorises that connection until it disconnects. The
//      nonce is single-use. Repeated failures lock authorisation out.
//
// Portable C++ (no heap, no Arduino), unit-tested under simavr and
// cross-checked against the dashboard's WebCrypto implementation.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace blecore {

static const size_t kAuthKeyLen = 32;
static const size_t kAuthSaltLen = 16;
static const size_t kAuthNonceLen = 16;
static const size_t kPasscodeMin = 8;
static const size_t kPasscodeMax = 64;

// RFC 8018 PBKDF2 with HMAC-SHA256.
void pbkdf2Sha256(const uint8_t* pass, size_t passLen, const uint8_t* salt, size_t saltLen, uint32_t iterations,
                  uint8_t* out, size_t outLen);

// Lower-case hex HMAC-SHA256(key, "rb-ble-auth-v1\n" + nonceHex). `out` holds 65 bytes.
void authMac(const uint8_t key[kAuthKeyLen], const char* nonceHex, char out[65]);

// True when `pass` is an acceptable passcode: kPasscodeMin..kPasscodeMax
// printable ASCII characters, without '"' or '\' (the command parser has no
// escapes).
bool passcodeValid(const char* pass);

// Brute-force protection shared by all connections: the first kFreeAttempts
// failures are free, then each further failure locks authorisation for
// 30 s, doubling up to 10 minutes. A success resets it. Times are millis().
class AuthLimiter {
 public:
  static const uint8_t kFreeAttempts = 5;
  static const uint32_t kBaseLockMs = 30000UL;
  static const uint32_t kMaxLockMs = 600000UL;

  AuthLimiter() { reset(); }
  void reset();
  bool locked(uint32_t nowMs) const { return lockRemainingMs(nowMs) > 0; }
  uint32_t lockRemainingMs(uint32_t nowMs) const;
  void failure(uint32_t nowMs);
  void success() { reset(); }
  uint16_t failures() const { return failures_; }

 private:
  uint16_t failures_;
  uint32_t lockedAt_;
  uint32_t lockMs_;
};

}  // namespace blecore

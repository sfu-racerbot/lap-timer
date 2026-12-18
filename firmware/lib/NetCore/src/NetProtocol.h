// Network protocol helpers shared by the ESP32 firmware and its unit tests:
// a bounded JSON writer, event encoding, request/response signing, the sync
// response header parser, and reconnect backoff. Wire format and API contract:
// docs/NETWORK_API.md.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "Outbox.h"

namespace netcore {

// Writes a JSON document into a fixed buffer. Never overflows: once the
// buffer is full, ok() becomes false and further writes are ignored.
class JsonWriter {
 public:
  JsonWriter(char* buf, size_t cap);
  void beginObject(const char* key = nullptr);
  void endObject();
  void beginArray(const char* key);
  void endArray();
  void u32(const char* key, uint32_t v);
  void u64(const char* key, uint64_t v);
  void i32(const char* key, int32_t v);
  void boolean(const char* key, bool v);
  void str(const char* key, const char* v);  // escapes " \ and control chars
  void raw(const char* text);                // appended verbatim
  void rawMember(const char* key, const char* json);  // "key":<json verbatim>

  bool ok() const { return ok_; }
  size_t length() const { return len_; }
  const char* c_str() const { return buf_; }
  void reset();

 private:
  void put(char c);
  void puts(const char* s);
  void sep();
  void keyPrefix(const char* key);
  void putU64(uint64_t v);

  char* buf_;
  size_t cap_;
  size_t len_;
  bool ok_;
  bool first_;  // next member is the first of the current object/array
};

const char* stateNameFromCode(uint8_t st);

// Encodes one outbox event as a JSON object (protocol message fields plus
// "eid" and "boot"), e.g. {"type":"lap","eid":7,"boot":3,"sid":9,"lap":2,...}
void encodeEvent(JsonWriter& w, const OutEvent& ev);

// --------------------------------------------------------------- signing

// Canonical request string: "<METHOD>\n<path>\n<unix seconds>\n<hex sha256(body)>"
// Signature: lower-case hex HMAC-SHA256(key, canonical). `out` holds 65 bytes.
void signRequest(const char* key, const char* method, const char* path, uint32_t unixTime, const char* body,
                 size_t bodyLen, char out[65]);

// Response signature binds the response to the request that caused it:
// hex HMAC-SHA256(key, "RESP\n<request signature>\n<hex sha256(body)>").
void signResponse(const char* key, const char* requestSig, const char* body, size_t bodyLen, char out[65]);

// --------------------------------------------------------------- responses

// First line of a sync response (flat JSON). Example:
// {"type":"sync","ok":true,"epoch":81,"ack_boot":3,"ack_eid":17,"time":1765900000,"poll_ms":1000}
// Error responses use {"type":"error","error":"clock_skew","time":...}.
struct SyncHeader {
  bool ok;
  bool hasAck;
  uint32_t epoch;
  uint32_t ackBoot;
  uint32_t ackEid;
  uint32_t time;
  uint32_t pollMs;
  char error[24];
};

bool parseSyncHeader(const char* line, SyncHeader& out);

// Splits a response body into lines in place (replaces '\n' with '\0').
// Returns the next line start or nullptr; `cursor` carries the position.
char* nextLine(char*& cursor);

// --------------------------------------------------------------- backoff

// Exponential backoff with full jitter: delay = rand in [base*2^n/2, base*2^n],
// capped at `maxMs`. `random32` supplies entropy so tests are deterministic.
class Backoff {
 public:
  Backoff(uint32_t baseMs, uint32_t maxMs) : base_(baseMs), max_(maxMs), attempt_(0) {}
  uint32_t next(uint32_t random32);
  void reset() { attempt_ = 0; }
  uint8_t attempts() const { return attempt_; }

 private:
  uint32_t base_;
  uint32_t max_;
  uint8_t attempt_;
};

}  // namespace netcore

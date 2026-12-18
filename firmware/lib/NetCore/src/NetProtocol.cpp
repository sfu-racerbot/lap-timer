#include "NetProtocol.h"

#include <string.h>

#include "CommandParser.h"
#include "Sha256.h"

namespace netcore {

JsonWriter::JsonWriter(char* buf, size_t cap) : buf_(buf), cap_(cap) { reset(); }

void JsonWriter::reset() {
  len_ = 0;
  ok_ = cap_ > 0;
  first_ = true;
  if (cap_ > 0) buf_[0] = '\0';
}

void JsonWriter::put(char c) {
  if (!ok_) return;
  if (len_ + 1 >= cap_) {
    ok_ = false;
    return;
  }
  buf_[len_++] = c;
  buf_[len_] = '\0';
}

void JsonWriter::puts(const char* s) {
  while (*s) put(*s++);
}

void JsonWriter::sep() {
  if (!first_) put(',');
  first_ = false;
}

void JsonWriter::keyPrefix(const char* key) {
  sep();
  if (key) {
    put('"');
    puts(key);
    puts("\":");
  }
}

void JsonWriter::putU64(uint64_t v) {
  char tmp[21];
  char* p = tmp + sizeof(tmp) - 1;
  *p = '\0';
  do {
    *--p = (char)('0' + (uint8_t)(v % 10));
    v /= 10;
  } while (v);
  puts(p);
}

void JsonWriter::beginObject(const char* key) {
  keyPrefix(key);
  put('{');
  first_ = true;
}

void JsonWriter::endObject() {
  put('}');
  first_ = false;
}

void JsonWriter::beginArray(const char* key) {
  keyPrefix(key);
  put('[');
  first_ = true;
}

void JsonWriter::endArray() {
  put(']');
  first_ = false;
}

void JsonWriter::u32(const char* key, uint32_t v) {
  keyPrefix(key);
  putU64(v);
}

void JsonWriter::u64(const char* key, uint64_t v) {
  keyPrefix(key);
  putU64(v);
}

void JsonWriter::i32(const char* key, int32_t v) {
  keyPrefix(key);
  if (v < 0) {
    put('-');
    putU64((uint64_t)(-(int64_t)v));
  } else {
    putU64((uint64_t)v);
  }
}

void JsonWriter::boolean(const char* key, bool v) {
  keyPrefix(key);
  puts(v ? "true" : "false");
}

void JsonWriter::str(const char* key, const char* v) {
  keyPrefix(key);
  put('"');
  static const char hex[] = "0123456789abcdef";
  for (const char* p = v; *p; p++) {
    char c = *p;
    if (c == '"' || c == '\\') {
      put('\\');
      put(c);
    } else if ((uint8_t)c < 0x20) {
      puts("\\u00");
      put(hex[(c >> 4) & 15]);
      put(hex[c & 15]);
    } else {
      put(c);
    }
  }
  put('"');
}

void JsonWriter::raw(const char* text) {
  sep();
  puts(text);
}

void JsonWriter::rawMember(const char* key, const char* json) {
  keyPrefix(key);
  puts(json);
}

const char* stateNameFromCode(uint8_t st) {
  switch (st) {
    case 1: return "armed";
    case 2: return "running";
    case 3: return "stopped";
    default: return "idle";
  }
}

void encodeEvent(JsonWriter& w, const OutEvent& ev) {
  w.beginObject();
  switch (ev.type) {
    case OutType::First: w.str("type", "first"); break;
    case OutType::Lap: w.str("type", "lap"); break;
    case OutType::Reject: w.str("type", "reject"); break;
    case OutType::State: w.str("type", "state"); break;
    case OutType::Ack: w.str("type", "ack"); break;
    case OutType::Warn: w.str("type", "warn"); break;
    case OutType::Finish: w.str("type", "finish"); break;
    case OutType::Err: w.str("type", "err"); break;
    case OutType::Beam: w.str("type", "beam"); break;
    default: w.str("type", "none"); break;
  }
  w.u32("eid", ev.eid);
  w.u32("boot", ev.boot);
  switch (ev.type) {
    case OutType::First:
      w.u32("sid", ev.sid);
      w.u64("t", ev.t);
      break;
    case OutType::Lap:
      w.u32("sid", ev.sid);
      w.u32("lap", ev.lap);
      w.u64("t", ev.t);
      w.u64("us", ev.us);
      if (ev.flag) w.boolean("replay", true);
      break;
    case OutType::Reject:
      w.u32("sid", ev.sid);
      w.u32("lap", ev.lap);
      w.u64("t", ev.t);
      w.u64("us", ev.us);
      w.str("why", "min_lap");
      break;
    case OutType::State:
      w.str("st", stateNameFromCode(ev.flag));
      w.u32("sid", ev.sid);
      w.u32("laps", ev.lap);
      w.u64("t", ev.t);
      break;
    case OutType::Ack:
      w.u32("id", ev.id);
      w.str("cmd", ev.code);
      w.boolean("ok", ev.flag != 0);
      if (ev.err[0]) w.str("err", ev.err);
      break;
    case OutType::Warn:
      w.str("code", ev.code);
      if (ev.hasT) w.u64("t", ev.t);
      if (ev.hasMs) w.u64("ms", ev.us);
      break;
    case OutType::Finish:
      w.u32("sid", ev.sid);
      w.u32("laps", ev.lap);
      w.u64("t", ev.t);
      w.u64("us", ev.us);
      w.str("why", ev.code);
      break;
    case OutType::Err:
      w.str("code", ev.code);
      if (ev.hasT) {
        w.u32("from", ev.lap);
        w.u32("oldest", ev.id);
      }
      break;
    case OutType::Beam:
      w.u32("b", ev.flag ? 1 : 0);
      w.u64("t", ev.t);
      break;
    default:
      break;
  }
  w.endObject();
}

static void sha256Hex(const char* data, size_t len, char out[65]) {
  Sha256 h;
  h.update(data, len);
  uint8_t d[Sha256::kDigestLen];
  h.finish(d);
  toHex(d, sizeof(d), out);
}

static void u32ToDec(uint32_t v, char out[11]) {
  char tmp[11];
  char* p = tmp + sizeof(tmp) - 1;
  *p = '\0';
  do {
    *--p = (char)('0' + v % 10);
    v /= 10;
  } while (v);
  strcpy(out, p);
}

void signRequest(const char* key, const char* method, const char* path, uint32_t unixTime, const char* body,
                 size_t bodyLen, char out[65]) {
  char bodyHash[65];
  sha256Hex(body, bodyLen, bodyHash);
  char ts[11];
  u32ToDec(unixTime, ts);
  HmacSha256 mac(key, strlen(key));
  mac.update(method, strlen(method));
  mac.update("\n", 1);
  mac.update(path, strlen(path));
  mac.update("\n", 1);
  mac.update(ts, strlen(ts));
  mac.update("\n", 1);
  mac.update(bodyHash, 64);
  uint8_t d[Sha256::kDigestLen];
  mac.finish(d);
  toHex(d, sizeof(d), out);
}

void signResponse(const char* key, const char* requestSig, const char* body, size_t bodyLen, char out[65]) {
  char bodyHash[65];
  sha256Hex(body, bodyLen, bodyHash);
  HmacSha256 mac(key, strlen(key));
  mac.update("RESP\n", 5);
  mac.update(requestSig, strlen(requestSig));
  mac.update("\n", 1);
  mac.update(bodyHash, 64);
  uint8_t d[Sha256::kDigestLen];
  mac.finish(d);
  toHex(d, sizeof(d), out);
}

bool parseSyncHeader(const char* line, SyncHeader& out) {
  memset(&out, 0, sizeof(out));
  if (!lapcore::jsonLooksValid(line)) return false;
  char type[12];
  if (!lapcore::jsonGetString(line, "type", type, sizeof(type))) return false;
  lapcore::jsonGetUint(line, "time", out.time);
  if (strcmp(type, "error") == 0) {
    out.ok = false;
    if (!lapcore::jsonGetString(line, "error", out.error, sizeof(out.error))) strcpy(out.error, "unknown");
    return true;
  }
  if (strcmp(type, "sync") != 0) return false;
  bool ok = false;
  if (!lapcore::jsonGetBool(line, "ok", ok)) return false;
  out.ok = ok;
  lapcore::jsonGetUint(line, "epoch", out.epoch);
  out.hasAck = lapcore::jsonGetUint(line, "ack_boot", out.ackBoot) && lapcore::jsonGetUint(line, "ack_eid", out.ackEid);
  if (!lapcore::jsonGetUint(line, "poll_ms", out.pollMs)) out.pollMs = 0;
  return true;
}

char* nextLine(char*& cursor) {
  while (cursor && (*cursor == '\n' || *cursor == '\r')) cursor++;
  if (!cursor || !*cursor) return nullptr;
  char* start = cursor;
  char* nl = strchr(cursor, '\n');
  if (nl) {
    *nl = '\0';
    if (nl > start && nl[-1] == '\r') nl[-1] = '\0';
    cursor = nl + 1;
  } else {
    cursor += strlen(cursor);
  }
  return start;
}

uint32_t Backoff::next(uint32_t random32) {
  uint32_t ceiling = base_;
  for (uint8_t i = 0; i < attempt_ && ceiling < max_; i++) ceiling = ceiling > max_ / 2 ? max_ : ceiling * 2;
  if (ceiling > max_) ceiling = max_;
  if (attempt_ < 30) attempt_++;
  uint32_t half = ceiling / 2;
  uint32_t span = ceiling - half + 1;
  return half + random32 % span;
}

}  // namespace netcore

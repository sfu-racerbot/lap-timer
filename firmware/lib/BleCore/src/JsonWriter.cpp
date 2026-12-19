#include "JsonWriter.h"

namespace blecore {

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

}  // namespace blecore

// Bounded JSON writer used to render every protocol message on the ESP32.
// Portable C++ (no heap, no Arduino), unit-tested under simavr.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace blecore {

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

}  // namespace blecore

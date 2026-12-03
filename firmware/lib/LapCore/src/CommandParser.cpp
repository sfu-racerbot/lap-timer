#include "CommandParser.h"

#include <string.h>

namespace lapcore {

static const char* skipSpace(const char* p) {
  while (*p == ' ' || *p == '\t' || *p == '\r') p++;
  return p;
}

bool jsonLooksValid(const char* line) {
  const char* p = skipSpace(line);
  if (*p != '{') return false;
  const char* last = nullptr;
  bool inString = false;
  for (const char* q = p; *q; q++) {
    char c = *q;
    if (inString) {
      if (c == '\\') return false;  // escapes are never needed in commands
      if (c == '"') inString = false;
      continue;
    }
    if (c == '"') {
      inString = true;
    } else if ((c == '{' && q != p) || c == '[' || c == ']') {
      return false;
    }
    if (c != ' ' && c != '\t' && c != '\r') last = q;
  }
  return !inString && last && *last == '}';
}

// Locate the value for "key" at the top level, returning a pointer to its
// first character, or nullptr. Matches only "key" followed by ':' so that a
// string value equal to the key name is not mistaken for the key.
static const char* findValue(const char* line, const char* key) {
  size_t klen = strlen(key);
  bool inString = false;
  const char* strStart = nullptr;
  for (const char* p = line; *p; p++) {
    if (*p != '"') continue;
    if (!inString) {
      inString = true;
      strStart = p + 1;
      continue;
    }
    inString = false;
    size_t len = (size_t)(p - strStart);
    if (len == klen && strncmp(strStart, key, klen) == 0) {
      const char* v = skipSpace(p + 1);
      if (*v == ':') return skipSpace(v + 1);
    }
  }
  return nullptr;
}

bool jsonGetString(const char* line, const char* key, char* out, size_t outLen) {
  const char* v = findValue(line, key);
  if (!v || *v != '"' || outLen == 0) return false;
  v++;
  size_t i = 0;
  while (*v && *v != '"') {
    if (i + 1 >= outLen) return false;
    out[i++] = *v++;
  }
  if (*v != '"') return false;
  out[i] = '\0';
  return true;
}

bool jsonGetUint(const char* line, const char* key, uint32_t& out) {
  const char* v = findValue(line, key);
  if (!v || *v < '0' || *v > '9') return false;
  uint32_t n = 0;
  while (*v >= '0' && *v <= '9') {
    uint32_t digit = (uint32_t)(*v - '0');
    if (n > (0xFFFFFFFFUL - digit) / 10) return false;  // overflow
    n = n * 10 + digit;
    v++;
  }
  v = skipSpace(v);
  if (*v != ',' && *v != '}') return false;  // rejects 1.5, 12abc, -3
  out = n;
  return true;
}

bool jsonGetBool(const char* line, const char* key, bool& out) {
  const char* v = findValue(line, key);
  if (!v) return false;
  const char* end;
  bool value;
  if (strncmp(v, "true", 4) == 0) {
    value = true;
    end = v + 4;
  } else if (strncmp(v, "false", 5) == 0) {
    value = false;
    end = v + 5;
  } else if (*v == '0' || *v == '1') {
    value = (*v == '1');
    end = v + 1;
  } else {
    return false;
  }
  end = skipSpace(end);
  if (*end != ',' && *end != '}') return false;
  out = value;
  return true;
}

}  // namespace lapcore

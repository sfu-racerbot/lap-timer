// Minimal field extraction for the flat JSON command objects the dashboard
// sends (see docs/SERIAL_PROTOCOL.md). Not a general JSON parser: commands
// are single-level objects with string, unsigned integer or boolean values.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace lapcore {

// True when the line is a plausible flat JSON object: starts with '{', ends
// with '}', has balanced quotes and contains no nested objects or arrays.
bool jsonLooksValid(const char* line);

// Each returns false when the key is absent or its value has the wrong type.
bool jsonGetString(const char* line, const char* key, char* out, size_t outLen);
bool jsonGetUint(const char* line, const char* key, uint32_t& out);
bool jsonGetBool(const char* line, const char* key, bool& out);  // true/false/1/0

}  // namespace lapcore

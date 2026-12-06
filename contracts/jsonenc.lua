--- jsonenc.lua -- a JSON encoder that does not go through Luerl's broken `%g`.
---
--- hyper-aos's json.encode formats every number with `string.format("%.14g")`.
--- Under Luerl that is broken: `%.14g` of 100 gives "100.00000000000", so an
--- integer id goes onto the wire as `"id":5001.0000000000`. It parses back to
--- the right number, but it bloats every payload, makes published state and
--- logs unreadable, and turns a player id into something no string comparison
--- will match.
---
--- So integers are written with `%d`, which Luerl gets right, and only genuine
--- floats fall back to tostring. Decoding still uses hyper-aos's json.decode --
--- that one works, it just floats every number, which `deflate` undoes.
---
--- Bundled as:
---   local jsonx = (function() ... end)()
---   local encode, jsonObject = jsonx.encode, jsonx.object

--- COST. Every published key and every reply goes through here, and under
--- Luerl a Lua function call or a table write is ~1-2 thousand reductions, so
--- the shape of this file is a measured choice (perf/action-cost, 2026-10-11,
--- Luerl reductions on a live pair snapshot, byte-identical output):
---
---   * scalars are written inline at their parent, never through a call per
---     value -- most of what is encoded is numbers and short strings;
---   * a string with nothing to escape skips `gsub` (a `find` scan is cheaper);
---   * each table concatenates its own parts. One shared output buffer (the
---     previous `backend/native` copy) was 7-10x SLOWER on large values: a
---     long Luerl array is expensive to grow and to clear.
---
--- 25-50% fewer reductions than the plain recursive version on fills, links,
--- candles and ledgers. Keep both copies (`backend/native/jsonenc.lua` and
--- `products/orderbook/contracts/jsonenc.lua`) identical.

local escapes = {
  ['"'] = '\\"', ['\\'] = '\\\\', ['\b'] = '\\b', ['\f'] = '\\f',
  ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t',
}

local find, gsub, format, tointeger = string.find, string.gsub, string.format, math.tointeger
local mathType, floor = math.type, math.floor
local concat, sort = table.concat, table.sort
local huge = math.huge
--- 2^63 as a float: the first value a 64-bit integer cannot hold.
local INT_RANGE = 9.2233720368547758e18

local function escapeChar(c)
  return escapes[c] or format("\\u%04x", string.byte(c))
end

local SPECIAL = '[%z\1-\31\\"]'

local function encodeString(s)
  if not find(s, SPECIAL) then return '"' .. s .. '"' end
  return '"' .. gsub(s, SPECIAL, escapeChar) .. '"'
end

--- A float that is not a whole number in the 64-bit range, written the same
--- way by Luerl and by standard Lua 5.3: the integer part and up to six
--- decimals, by integer arithmetic. `tostring` is not that -- Luerl writes
--- `1.0e20` and `0.3333333333333333` where PUC Lua writes `1e+20` and
--- `0.33333333333333` -- and neither is `%g` (Luerl keeps trailing zeros).
--- Past 2^63, Luerl's `math.tointeger` answers an arbitrary-precision integer
--- and PUC's answers nil, so neither is written: it is `null`, as a NaN or an
--- infinity is.
local function encodeFloat(n)
  if n ~= n or n == huge or n == -huge or n >= INT_RANGE or n <= -INT_RANGE then
    return "null"
  end
  local sign = ""
  if n < 0 then sign, n = "-", -n end
  local whole = floor(n)
  local micros = floor((n - whole) * 1000000 + 0.5)
  if micros >= 1000000 then whole, micros = whole + 1, micros - 1000000 end
  local text = format("%d", tointeger(whole))
  if micros > 0 then
    local digits = format("%d", tointeger(micros))
    digits = string.rep("0", 6 - #digits) .. digits
    text = text .. "." .. (gsub(digits, "0+$", ""))
  end
  return sign .. text
end

local function encodeNumber(n)
  if mathType(n) == "integer" then return format("%d", n) end
  if n == floor(n) and n < INT_RANGE and n > -INT_RANGE then
    return format("%d", tointeger(n))
  end
  return encodeFloat(n)
end

--- An EMPTY table is ambiguous in Lua and not in JSON, and getting it wrong is
--- not cosmetic: `npcs_alive` encoded as `{}` instead of `[]` made
--- `npcs_alive.includes(...)` throw the moment the last enemy died, taking the
--- whole combat screen white on the winning blow.
---
--- So empty means array, which is what every list on the battle view wants,
--- and the few genuine maps say so with `jsonObject`.
local OBJECT = {}

--- Mark a table as a JSON object, so it encodes as `{}` when empty.
local function object(t)
  return setmetatable(t, OBJECT)
end

--- Already-encoded JSON, spliced in verbatim. For a value this frame has
--- encoded once and must publish again inside something larger: the caller
--- vouches that the string is exactly what `encode` would have written.
local RAW = {}
local function raw(json)
  return setmetatable({ json }, RAW)
end

--- ENCODED ONCE PER FRAME. `once(memo)` installs a table (nil removes it); a
--- table `t` with `memo[t] == true` is encoded the first time and every later
--- encode of `t` while the memo is installed reuses that JSON. For a value a
--- frame builds once and writes into two places -- a player's reply and its
--- published record share their companion projections. The caller vouches
--- that nothing changes `t`, or anything under it, until the memo is removed.
local memo = nil
local function once(m) memo = m end

local encode

--- A table is an array if its keys are exactly 1..#t. Empty counts.
local function encodeTable(t, depth)
  if depth > 32 then error("json: nesting too deep") end
  local mt = getmetatable(t)
  if mt == RAW then return t[1] end
  local kept = memo and memo[t]
  if kept and kept ~= true then return kept end
  local out = {}
  local array, count = mt ~= OBJECT, 0
  if array then
    for k in pairs(t) do
      if type(k) ~= "number" or k % 1 ~= 0 or k < 1 then array = false; break end
      count = count + 1
    end
    if array and count ~= #t then array = false end
  end
  if array then
    for i = 1, count do
      local v = t[i]
      local kind = type(v)
      if kind == "string" then out[i] = encodeString(v)
      elseif kind == "number" then
        out[i] = mathType(v) == "integer" and format("%d", v) or encodeNumber(v)
      else out[i] = encode(v, depth + 1) end
    end
    local json = "[" .. concat(out, ",") .. "]"
    if kept then memo[t] = json end
    return json
  end
  -- Sorted keys, so the same state always encodes to the same bytes and a
  -- diff of two published snapshots is readable.
  local keys, nk = {}, 0
  for k in pairs(t) do
    local kind = type(k)
    if kind == "string" then nk = nk + 1; keys[nk] = k
    elseif kind == "number" then nk = nk + 1; keys[nk] = tostring(k) end
  end
  sort(keys)
  for i = 1, nk do
    local k = keys[i]
    local v = t[k]
    if v == nil then v = t[tonumber(k)] end
    local kind = type(v)
    local ev
    if kind == "string" then ev = encodeString(v)
    elseif kind == "number" then
      ev = mathType(v) == "integer" and format("%d", v) or encodeNumber(v)
    else ev = encode(v, depth + 1) end
    out[i] = encodeString(k) .. ":" .. ev
  end
  local json = "{" .. concat(out, ",") .. "}"
  if kept then memo[t] = json end
  return json
end

encode = function(v, depth)
  depth = depth or 0
  local kind = type(v)
  if kind == "string" then return encodeString(v) end
  if kind == "number" then return encodeNumber(v) end
  if kind == "table" then return encodeTable(v, depth) end
  if v == nil then return "null" end
  if kind == "boolean" then return tostring(v) end
  -- Functions and userdata cannot be sent; dropping them silently would hide
  -- a real mistake in a handler.
  error("json: cannot encode a " .. kind)
end

return { encode = encode, object = object, raw = raw, once = once }

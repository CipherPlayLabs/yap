--- json.lua -- the JSON module every process in this repo actually uses.
---
--- Lifted VERBATIM out of `hyper-aos.lua`, which is where it used to come from.
--- Nothing here is new code: it is the same implementation, registered under
--- the same name, so `require(".json")` keeps working untouched.
---
--- Why it was lifted:
---
--- `hyper-aos.lua` is about 2,500 lines and exposes exactly ONE global the
--- ~lua@5.3a device ever calls -- `compute`. Every process in this repo
--- (game, rune, marketplace, quote) defines its own `compute`, is loaded
--- after aos, and therefore overrides it. None of them touch `Handlers`, `ao`,
--- `Send`, `Utils`, `Inbox`, `state` or `Colors`. The single thing any of them
--- needed was this module.
---
--- The rest of aos was still being compiled into the process and held in the
--- Luerl heap: a handler pipeline, a message router, a 10,000-entry `Inbox`,
--- scheduler and assignment logic, a base64 codec, a pretty-printer and a
--- colour table -- none of which can run, all of which HyperBEAM term_to_binary
--- serialises into every slot snapshot.
---
--- If a process here ever DOES need the aos pipeline, bundle `hyper-aos.lua`
--- instead of this file; it still registers `.json` the same way and the two
--- are interchangeable at that seam.

local function load_json()
  local json = {_version = "0.2.0"}

-------------------------------------------------------------------------------
-- Encode
-------------------------------------------------------------------------------

local encode

local escape_char_map = {
    ["\\"] = "\\",
    ["\""] = "\"",
    ["\b"] = "b",
    ["\f"] = "f",
    ["\n"] = "n",
    ["\r"] = "r",
    ["\t"] = "t"
}

local escape_char_map_inv = {["/"] = "/"}
for k, v in pairs(escape_char_map) do escape_char_map_inv[v] = k end

local function escape_char(c)
    return "\\" .. (escape_char_map[c] or string.format("u%04x", c:byte()))
end

local function encode_nil(val) return "null" end

local function encode_table(val, stack)
    local res = {}
    stack = stack or {}

    -- Circular reference?
    if stack[val] then error("circular reference") end

    stack[val] = true

    if rawget(val, 1) ~= nil or next(val) == nil then
        -- Treat as array -- check keys are valid and it is not sparse
        local n = 0
        for k in pairs(val) do
            if type(k) ~= "number" then
                error("invalid table: mixed or invalid key types")
            end
            n = n + 1
        end
        if n ~= #val then error("invalid table: sparse array") end
        -- Encode
        for i = 1, #val do res[i] = encode(val[i], stack) end
        stack[val] = nil
        return "[" .. table.concat(res, ",") .. "]"
    else
        -- Treat as an object
        local i = 1
        for k, v in pairs(val) do
            if type(k) ~= "string" then
                error("invalid table: mixed or invalid key types")
            end
            if type(v) ~= "function" then
                res[i] = encode(k, stack) .. ":" .. encode(v, stack)
                i = i + 1
            end
        end
        stack[val] = nil
        return "{" .. table.concat(res, ",") .. "}"
    end
end

local function encode_string(val)
    return '"' .. val:gsub('[%z\1-\31\\"]', escape_char) .. '"'
end

local function encode_number(val)
    -- Check for NaN, -inf and inf
    if val ~= val or val <= -math.huge or val >= math.huge then
        error("unexpected number value '" .. tostring(val) .. "'")
    end
    return string.format("%.14g", val)
end

local type_func_map = {
    ["nil"] = encode_nil,
    ["table"] = encode_table,
    ["string"] = encode_string,
    ["number"] = encode_number,
    ["boolean"] = tostring
}

encode = function(val, stack)
    local t = type(val)
    local f = type_func_map[t]
    if f then return f(val, stack) end
    error("unexpected type '" .. t .. "'")
end

function json.encode(val) return (encode(val)) end

-------------------------------------------------------------------------------
-- Decode
-------------------------------------------------------------------------------

local parse

local function create_set(...)
    local res = {}
    for i = 1, select("#", ...) do res[select(i, ...)] = true end
    return res
end

local space_chars = create_set(" ", "\t", "\r", "\n")
local delim_chars = create_set(" ", "\t", "\r", "\n", "]", "}", ",")
local escape_chars = create_set("\\", "/", '"', "b", "f", "n", "r", "t", "u")
local literals = create_set("true", "false", "null")

local literal_map = {["true"] = true, ["false"] = false, ["null"] = nil}

local function next_char(str, idx, set, negate)
    for i = idx, #str do if set[str:sub(i, i)] ~= negate then return i end end
    return #str + 1
end

local function decode_error(str, idx, msg)
    local line_count = 1
    local col_count = 1
    for i = 1, idx - 1 do
        col_count = col_count + 1
        if str:sub(i, i) == "\n" then
            line_count = line_count + 1
            col_count = 1
        end
    end
    error(string.format("%s at line %d col %d", msg, line_count, col_count))
end

local function codepoint_to_utf8(n)
    local f = math.floor
    if n <= 0x7f then
        return string.char(n)
    elseif n <= 0x7ff then
        return string.char(f(n / 64) + 192, n % 64 + 128)
    elseif n <= 0xffff then
        return string.char(f(n / 4096) + 224, f(n % 4096 / 64) + 128,
                           n % 64 + 128)
    elseif n <= 0x10ffff then
        return string.char(f(n / 262144) + 240, f(n % 262144 / 4096) + 128,
                           f(n % 4096 / 64) + 128, n % 64 + 128)
    end
    error(string.format("invalid unicode codepoint '%x'", n))
end

local function parse_unicode_escape(s)
    local n1 = tonumber(s:sub(1, 4), 16)
    local n2 = tonumber(s:sub(7, 10), 16)
    if n2 then
        return
            codepoint_to_utf8((n1 - 0xd800) * 0x400 + (n2 - 0xdc00) + 0x10000)
    else
        return codepoint_to_utf8(n1)
    end
end

local function parse_string(str, i)
    local res = {}
    local j = i + 1
    local k = j

    while j <= #str do
        local x = str:byte(j)

        if x < 32 then
            decode_error(str, j, "control character in string")
        elseif x == 92 then -- `\`: Escape
            res[#res + 1] = str:sub(k, j - 1)
            j = j + 1
            local c = str:sub(j, j)
            if c == "u" then
                local hex = str:match("^[dD][89aAbB]%x%x\\u%x%x%x%x", j + 1) or
                                str:match("^%x%x%x%x", j + 1) or
                                decode_error(str, j - 1,
                                             "invalid unicode escape in string")
                res[#res + 1] = parse_unicode_escape(hex)
                j = j + #hex
            else
                if not escape_chars[c] then
                    decode_error(str, j - 1,
                                 "invalid escape char '" .. c .. "' in string")
                end
                res[#res + 1] = escape_char_map_inv[c]
            end
            k = j + 1
        elseif x == 34 then -- `"`: End of string
            res[#res + 1] = str:sub(k, j - 1)
            return table.concat(res), j + 1
        end
        j = j + 1
    end

    decode_error(str, i, "expected closing quote for string")
end

local function parse_number(str, i)
    local x = next_char(str, i, delim_chars)
    local s = str:sub(i, x - 1)
    local n = tonumber(s)
    if not n then decode_error(str, i, "invalid number '" .. s .. "'") end
    return n, x
end

local function parse_literal(str, i)
    local x = next_char(str, i, delim_chars)
    local word = str:sub(i, x - 1)
    if not literals[word] then
        decode_error(str, i, "invalid literal '" .. word .. "'")
    end
    return literal_map[word], x
end

local function parse_array(str, i)
    local res = {}
    local n = 1
    i = i + 1
    while true do
        local x
        i = next_char(str, i, space_chars, true)
        if str:sub(i, i) == "]" then
            i = i + 1
            break
        end
        x, i = parse(str, i)
        res[n] = x
        n = n + 1
        i = next_char(str, i, space_chars, true)
        local chr = str:sub(i, i)
        i = i + 1
        if chr == "]" then break end
        if chr ~= "," then decode_error(str, i, "expected ']' or ','") end
    end
    return res, i
end

local function parse_object(str, i)
    local res = {}
    i = i + 1
    while true do
        local key, val
        i = next_char(str, i, space_chars, true)
        if str:sub(i, i) == "}" then
            i = i + 1
            break
        end
        if str:sub(i, i) ~= '"' then
            decode_error(str, i, "expected string for key")
        end
        key, i = parse(str, i)
        i = next_char(str, i, space_chars, true)
        if str:sub(i, i) ~= ":" then
            decode_error(str, i, "expected ':' after key")
        end
        i = next_char(str, i + 1, space_chars, true)
        val, i = parse(str, i)
        res[key] = val
        i = next_char(str, i, space_chars, true)
        local chr = str:sub(i, i)
        i = i + 1
        if chr == "}" then break end
        if chr ~= "," then decode_error(str, i, "expected '}' or ','") end
    end
    return res, i
end

local char_func_map = {
    ['"'] = parse_string,
    ["0"] = parse_number,
    ["1"] = parse_number,
    ["2"] = parse_number,
    ["3"] = parse_number,
    ["4"] = parse_number,
    ["5"] = parse_number,
    ["6"] = parse_number,
    ["7"] = parse_number,
    ["8"] = parse_number,
    ["9"] = parse_number,
    ["-"] = parse_number,
    ["t"] = parse_literal,
    ["f"] = parse_literal,
    ["n"] = parse_literal,
    ["["] = parse_array,
    ["{"] = parse_object
}

parse = function(str, idx)
    local chr = str:sub(idx, idx)
    local f = char_func_map[chr]
    if f then return f(str, idx) end
    decode_error(str, idx, "unexpected character '" .. chr .. "'")
end

function json.decode(str)
    if type(str) ~= "string" then
        error("expected argument of type string, got " .. type(str))
    end
    local res, idx = parse(str, next_char(str, 1, space_chars, true))
    idx = next_char(str, idx, space_chars, true)
    if idx <= #str then decode_error(str, idx, "trailing garbage") end
    return res
end

return json

end
_G.package.loaded[".json"] = load_json()

local jsonx = (function()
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

end)()
local encode, jsonObject = jsonx.encode, jsonx.object
local Chat = (function()
--- chat.lua -- chat rooms as a LIBRARY. It has no compute of its own: a host
--- process (a Yap DAO, the Rugless launchpad) keeps the state under its own
--- state table, decides which rooms exist, names the wallet acting, the admin
--- and the clock, and publishes `Chat.view` under keys of its choosing.
---
--- Who may speak is the HOST's rule, passed as `ctx.may(who)` (a DAO admits
--- only active stakers); without one any signed wallet may. Holdings are
--- otherwise read by the client off the token's published `balances`.
---
--- Bounded everywhere, at insertion: LINES_KEPT lines a room, the host's
--- `roomsKept` most recently active rooms (the quietest is dropped), at most
--- REACTIONS_KEPT reactions a line, and the per-wallet clocks hold only
--- wallets that posted or reacted within the last GAP.
---
--- A line publishes reaction COUNTS (`x = { fire = 3 }`), never who reacted.
--- Who reacted is kept as `<wallet>|<reaction>` in `v`, which is state, not
--- published, so a toggle is undone by exactly the wallet that made it.
---
--- Each operation takes (st, msg, ctx) and returns a reply table, or nil and
--- why. ctx = { who, now, admin, room = fn(raw) -> canonical id | nil,
--- roomsKept, touch = fn(id), may = fn(who) -> true | nil, why (optional) };
--- `touch` is called for every room changed.
---
--- Luerl-safe: no goto, no table.move, every number narrowed through `int`.
--- Bundled after json.lua and jsonenc.lua (`jsonObject`) as
--- `local Chat = (function() ... end)()`.

local Chat = {}

Chat.LINES_KEPT = 50
Chat.ROOMS_KEPT = 2000
Chat.TEXT_MAX = 280
Chat.GAP = 3000
Chat.REACTIONS_KEPT = 50
local REACTIONS = { up = true, down = true, fire = true, laugh = true, eyes = true }

local function int(v, default)
  if v == nil then return default end
  local n = tonumber(v)
  if n == nil then return default end
  return math.tointeger(n) or default
end

local function word(value)
  if type(value) ~= "string" then return nil end
  local plain = string.gsub(string.lower(value), "[%-%_%s]", "")
  if plain == "" then return nil end
  return plain
end

local function tag(msg, name)
  local want = word(name)
  for key, value in pairs(msg) do
    if word(tostring(key)) == want and value ~= nil and value ~= "" then return value end
  end
  return nil
end

--- Normalise a host's chat table (nil on the first slot) and return it.
function Chat.state(st)
  st = type(st) == "table" and st or {}
  st.rooms = type(st.rooms) == "table" and st.rooms or {}
  st.roomCount = int(st.roomCount, 0)
  st.lastPost = type(st.lastPost) == "table" and st.lastPost or {}
  st.lastReact = type(st.lastReact) == "table" and st.lastReact or {}
  st.seq = int(st.seq, 0)
  return st
end

function Chat.bucketOf(id, buckets)
  local sum = 0
  for i = 1, #id do sum = sum + string.byte(id, i) end
  return sum % buckets
end

--- Forget a room (the host retired what it was about).
function Chat.drop(st, id)
  if not st.rooms[id] then return false end
  st.rooms[id] = nil
  st.roomCount = st.roomCount - 1
  return true
end

--- A line's reaction counts. A line written before counts (x.kind was a
--- list of wallets) reads as that list's length.
local function counts(line)
  if type(line.x) ~= "table" then return nil end
  local out, any = {}, false
  for kind, value in pairs(line.x) do
    local n = type(value) == "table" and #value or int(value, 0)
    if n > 0 then out[kind] = n; any = true end
  end
  return any and out or nil
end

--- `{ <room>: [lines] }` for every non-empty room `keep(id)` accepts. Each
--- line is `{ id, a, m, at, r?, x? }`; who reacted (`v`) stays in state.
function Chat.view(st, keep)
  local out = jsonObject({})
  for id, room in pairs(st.rooms) do
    if #room.lines > 0 and (not keep or keep(id)) then
      local lines = {}
      for i, line in ipairs(room.lines) do
        lines[i] = { id = line.id, a = line.a, m = line.m, at = line.at, r = line.r, x = counts(line) }
      end
      out[id] = lines
    end
  end
  return out
end

--- One wallet's clock: nil if `who` acted within GAP; otherwise the clock is
--- pruned to the wallets still inside it and `who` is stamped.
local function paced(clock, who, now)
  if now - int(clock[who], 0) < Chat.GAP then return nil end
  for wallet, at in pairs(clock) do
    if now - int(at, 0) >= Chat.GAP then clock[wallet] = nil end
  end
  clock[who] = now
  return true
end

--- A (wallet, reaction) pair as `v` keeps it: the whole address, so two
--- wallets are never one entry. `v` once held a 32-bit hash of this string
--- instead, which a wallet could be ground to collide with (two adjacent
--- address characters trade 1 for 31 with no search at all); those numeric
--- entries still count and still fill the line, but no wallet can match one,
--- so nobody can take one back.
local function reactionKey(who, kind)
  return who .. "|" .. kind
end

local function openRoom(st, id, ctx)
  local room = st.rooms[id]
  if room then return room end
  if st.roomCount >= (ctx.roomsKept or Chat.ROOMS_KEPT) then
    local quietest, at = nil, nil
    for other, row in pairs(st.rooms) do
      local last = int(row.lastAt, 0)
      if not at or last < at or (last == at and other < quietest) then quietest, at = other, last end
    end
    Chat.drop(st, quietest)
    ctx.touch(quietest)
  end
  room = { lines = {}, lastAt = ctx.now }
  st.rooms[id] = room
  st.roomCount = st.roomCount + 1
  return room
end

local function lineIn(room, id)
  for _, line in ipairs(room.lines) do
    if line.id == id then return line end
  end
  return nil
end

--- Post a line. `ReplyTo` names a line still kept in the same room.
function Chat.post(st, msg, ctx)
  local who = ctx.who
  if not who then return nil, "Unsigned messages cannot chat" end
  if ctx.may then
    local allowed, why = ctx.may(who)
    if not allowed then return nil, why end
  end
  local id = ctx.room(tag(msg, "Room"))
  if not id then return nil, "No such room" end
  local body = tag(msg, "Text")
  if type(body) ~= "string" then return nil, "Text is required" end
  if #body > Chat.TEXT_MAX then return nil, "Text is longer than " .. Chat.TEXT_MAX .. " bytes" end
  if body:find("[%z\1-\31\127]") then return nil, "Text contains control characters" end
  local now = ctx.now
  if now - int(st.lastPost[who], 0) < Chat.GAP then return nil, "Slow down" end
  local replyTo = tag(msg, "ReplyTo")
  local room = st.rooms[id]
  if replyTo ~= nil and not (room and lineIn(room, int(replyTo, -1))) then
    return nil, "ReplyTo names no line in this room"
  end
  room = openRoom(st, id, ctx)
  -- Only wallets inside the gap can be refused, so only they are kept.
  paced(st.lastPost, who, now)
  st.seq = st.seq + 1
  room.lines[#room.lines + 1] = { id = st.seq, a = who, m = body, at = now,
    r = replyTo ~= nil and int(replyTo, 0) or nil }
  while #room.lines > Chat.LINES_KEPT do table.remove(room.lines, 1) end
  room.lastAt = now
  ctx.touch(id)
  return { Action = "Posted", Room = id, Id = st.seq }
end

--- A line written before counts kept `x.kind` as a list of wallets: turn it
--- into counts and `v` entries once, the first time it is reacted to again.
local function upgrade(line)
  if type(line.v) ~= "table" then line.v = {} end
  if type(line.x) ~= "table" then return end
  for kind, value in pairs(line.x) do
    if type(value) == "table" then
      for _, voter in ipairs(value) do line.v[#line.v + 1] = reactionKey(tostring(voter), kind) end
      line.x[kind] = #value
    end
  end
end

--- One reaction per wallet per line and kind; sending it again takes it back.
--- At most REACTIONS_KEPT a line, and one react per wallet per GAP.
function Chat.react(st, msg, ctx)
  local who = ctx.who
  if not who then return nil, "Unsigned messages cannot react" end
  if ctx.may then
    local allowed, why = ctx.may(who)
    if not allowed then return nil, why end
  end
  local id = ctx.room(tag(msg, "Room"))
  local room = id and st.rooms[id]
  local line = room and lineIn(room, int(tag(msg, "Line"), -1))
  if not line then return nil, "No such line" end
  local kind = word(tag(msg, "Reaction"))
  if not kind or not REACTIONS[kind] then return nil, "Reaction is up, down, fire, laugh or eyes" end
  upgrade(line)
  local key, at = reactionKey(who, kind), nil
  for i, seen in ipairs(line.v) do if seen == key then at = i end end
  if not at and #line.v >= Chat.REACTIONS_KEPT then
    if #line.v == 0 then line.v = nil end
    return nil, "That line has all the reactions it can take"
  end
  if not paced(st.lastReact, who, ctx.now) then
    if #line.v == 0 then line.v = nil end
    return nil, "Slow down"
  end
  line.x = type(line.x) == "table" and line.x or {}
  local n = int(line.x[kind], 0)
  if at then
    table.remove(line.v, at)
    n = n - 1
  else
    line.v[#line.v + 1] = key
    n = n + 1
  end
  line.x[kind] = n > 0 and n or nil
  if next(line.x) == nil then line.x = nil end
  if #line.v == 0 then line.v = nil end
  ctx.touch(id)
  return { Action = "Reacted", Room = id, Line = line.id, On = at == nil }
end

--- The host's admin removes a line. Nothing else is moderated here.
function Chat.remove(st, msg, ctx)
  if not ctx.who or ctx.who ~= ctx.admin or ctx.admin == "" then return nil, "Not authorised" end
  local id = ctx.room(tag(msg, "Room"))
  local room = id and st.rooms[id]
  if not room then return nil, "No such room" end
  local target = int(tag(msg, "Line"), -1)
  for i, line in ipairs(room.lines) do
    if line.id == target then
      table.remove(room.lines, i)
      ctx.touch(id)
      return { Action = "Removed", Room = id, Line = target }
    end
  end
  return nil, "No such line"
end

return Chat

end)()
--- dao.lua -- a staked, advisory DAO. One file is the standard; a spawn is one DAO.
---
--- DAO.md is the specification. In short:
---
---   * Holders stake ONE token, named at spawn, by transferring it here. The
---     token's Credit-Notice is the stake; nothing else is ever credited.
---   * A staker holding the proposal threshold, plus the deposit, may open a
---     proposal. Every staker votes Yes, No, NoWithVeto or Abstain, once, with
---     their active stake.
---   * A proposal closes by itself once its voting period has passed. With
---     quorum met, a veto above Veto-Bps of all votes sends the proposer's
---     deposit to Slash-Recipient; otherwise the deposit comes back, and the
---     proposal passes when Yes beats the pass ratio of Yes + No + NoWithVeto.
---   * A proposal MAY carry one action: a process (Exec-Process) and the tags
---     of one message to it (Exec-Tags, a JSON object of strings). When the
---     proposal closes as passed the DAO sends that message, once, in the same
---     slot. Any other outcome sends nothing. The receiver knows it came from
---     the DAO by `from-process` on the scheduler-signed push, never by a tag.
---   * There is no wallet admin. The DAO governs itself: Admin.SetRules is
---     accepted only as a scheduler-attested push from this DAO's own id, i.e.
---     a passed proposal whose action targets the DAO. A change binds only
---     proposals opened after it, the token never changes, and a vote cannot
---     cross the GOVERNED floors. No action may target the staked token: its
---     Admin.SetMinter would hand the vote the stake, so the token stays under
---     its wallet owner (a token has no Gov verbs at all).
---
--- The rules are tags on the process DEFINITION, read once at the first slot:
---
---   Dao-Name                 display name
---   Dao-Token                the only token accepted (43-character process id; never changes)
---   Dao-Ticker               the token's ticker, for display          (optional)
---   Dao-Denomination         the token's decimals, for display        (optional, 0)
---   (Dao-Admin is refused: the DAO is its own admin)
---   Proposal-Threshold       atoms of ACTIVE stake needed to propose  (optional, 0)
---   Proposal-Deposit         atoms posted on top of it, lost to a veto  (optional, 0)
---   Voting-Period            milliseconds a proposal stays open
---   Quorum-Bps               turnout needed, in basis points of the stake
---                            active when the proposal opened
---   Pass-Bps                 Yes must be STRICTLY above this share of
---                            Yes + No + NoWithVeto (5000 is a simple majority)
---   Veto-Bps                 NoWithVeto STRICTLY above this share of all votes
---                            vetoes; 10000 disables veto        (optional, 3334)
---   Slash-Recipient          where a vetoed deposit goes   (optional, the burn address)
---   Unstake-Delay            milliseconds between Unstake and withdrawal  (optional, 14 days)
---   Max-Active-Proposals     open proposals allowed at once
---   Max-Proposals-Per-Proposer  open proposals one wallet may hold   (optional, 1)
---
--- Double voting is closed by a LOCK, not by snapshots: voting on or opening a
--- proposal locks the wallet's stake until that proposal ends, and stake that
--- is cooling down has no weight. One token can therefore weigh on one proposal
--- once, and cannot be moved to a second wallet until every vote it cast is over.
--- Stake credited after a proposal opened does not vote on that proposal
--- (`recent` on the staker row), so the lock is never raced by fresh tokens.
---
--- Every DAO has a chat (products/yap/contracts/chat.lua, bundled as `Chat`):
--- one room for the DAO (`<dao>`) and one per kept proposal (`<dao>:p<id>`). A
--- proposal's room goes when the proposal falls out of the kept list.
---
--- Luerl-safe: no goto, no table.move, every number narrowed through `int`.
--- Bundled after json.lua, jsonenc.lua (`encode`, `jsonObject`) and chat.lua
--- (`Chat`).

local json = require(".json")

local STANDARD = "stake-dao/1"
local BPS = 10000
--- 2^53. Luerl reads every tag through a float, so an amount at or past this
--- cannot be read exactly.
local EXACT_LIMIT = 9007199254740992
local DAY = 24 * 3600 * 1000
local TITLE_MAX, BODY_MAX, LINK_MAX = 120, 4000, 200
--- An action's message: at most this many tags, each name and value bounded,
--- and the whole Exec-Tags text bounded so `proposals` stays bounded.
local EXEC_TAGS_MAX, EXEC_NAME_MAX, EXEC_VALUE_MAX, EXEC_TEXT_MAX = 16, 64, 512, 2048
--- Closed proposals kept in state and in the published list. Older results
--- remain in the message log; the state that every slot carries stays bounded.
local CLOSED_KEPT = 50
local QUARANTINE_KEPT = 100
--- Credit-Notice references remembered for replay protection, in all. When
--- there are more, the sender holding the most loses its lowest one, and every
--- reference of THAT sender at or below it is a replay from then on
--- (`creditFloors[sender]`). One sender's deposits never move another's floor,
--- so nobody can push a stranger's late notice under it by depositing a lot.
local CREDITS_KEPT = 256
--- Opening a proposal needs at least this share of all active stake, whatever
--- Proposal-Threshold says: otherwise Max-Active-Proposals wallets holding one
--- atom each fill every slot. Filling N slots costs N percent of the stake.
local PROPOSE_FLOOR_BPS = 100
--- The token accepts a process's payouts only within 256 sequences of the
--- last one it confirmed (rune.lua TRANSFER_WINDOW). A payout past this waits,
--- unsent, and goes out when an earlier one clears: never refused.
local PAYOUT_WINDOW = 255
--- How long a sent, unconfirmed payout waits before Resend-Payout sends it
--- again: each resend is a slot at the token.
local RESEND_GAP = 60000
--- Matched to the node's own lua@5.3b checkpoint cadence, as vault.lua is.
local CHECKPOINT_EVERY = 1000
--- AO's conventional burn address: 43 zeros. No key can sign for it, so a
--- transfer to it is gone. The default home of a vetoed deposit.
local BURN_ADDRESS = string.rep("0", 43)

-- Numbers ----------------------------------------------------------------------

local function int(v, default)
  if v == nil then return default end
  local n = tonumber(v)
  if n == nil then return default end
  return math.tointeger(n) or default
end

local function asString(n) return string.format("%d", int(n, 0)) end

-- BEGIN hypertoken int (packages/hypertoken/lua/int.lua, verbatim; checked by packages/hypertoken/test/inline-copies.test.mjs)
local HTInt = (function(...)
--- int.lua -- exact integers for hypertoken ledgers.
---
--- Every amount, sequence and watermark a ledger keeps is an integer, and it
--- must stay one. Two engines read our numbers: Luerl, whose `tonumber` returns
--- a float for every digit string (so 25 is stored as 25.0 forever, and a long
--- digit string silently loses its low digits), and the stock Lua 5.3 VM. This
--- module parses digits by hand so both give the same exact value.
---
--- Upstream fix 9803348a1 ("take a token quantity only as a whole number that
--- a number holds exactly") is this module: `7e-15`, `1e3`, `0x10`, `1.5`,
--- ` 5` and `+5` are refused, never rounded.
---
--- Loaded with no arguments. Returns a table; ASCII only.

local I = {}

--- 2^53: the first integer a double cannot tell from its neighbour. Every
--- quantity is below it, so a browser, a JSON decoder and Luerl agree on it.
I.EXACT_LIMIT = 9007199254740992

--- 18 digits always fit an int64 (max 9223372036854775807, 19 digits).
local MAX_DIGITS = 18

--- Narrowed at every step: on Luerl a library call may hand back a float,
--- and one float operand turns the whole sum into one.
local function parseDigits(s)
  local n = 0
  for i = 1, #s do
    local d = string.byte(s, i) - 48
    n = n * 10 + (math.tointeger(d) or d)
  end
  return math.tointeger(n) or n
end

--- An integer from a value that already IS one: an integral number (a JSON
--- decode floats every number, so 25.0 is accepted as 25), or a string of an
--- optional `-` and 1-18 digits. Anything else is `default`.
---
--- This is the narrowing for state we wrote ourselves and read back. For a
--- quantity a caller sends, use `quantity`, which is stricter.
function I.int(v, default)
  if type(v) == "number" then
    if v ~= v or v == math.huge or v == -math.huge then return default end
    local n = math.tointeger(v)
    if n == nil then return default end
    return n
  end
  if type(v) ~= "string" then return default end
  local sign, digits = v:match("^(%-?)(%d+)$")
  if not digits or #digits > MAX_DIGITS then return default end
  local n = parseDigits(digits)
  if sign == "-" then n = -n end
  return n
end

--- The decimal text of an integer, never `25.0` and never `2.5e+16`.
function I.str(n)
  return string.format("%d", I.int(n, 0))
end

--- A tag that must be a whole number: digits only, 1-15 of them. For settings
--- and ids where a typo must be refused rather than read generously.
function I.digits(v)
  if type(v) == "number" then
    local n = math.tointeger(v)
    if n == nil or n < 0 then return nil end
    v = string.format("%d", n)
  end
  if type(v) ~= "string" or not v:match("^%d+$") or #v > 15 then return nil end
  return parseDigits(v)
end

--- A quantity that is safe to move: a positive whole number below 2^53, given
--- as canonical decimal text (no sign, no leading zero) or an integral number.
--- Returns the integer, or nil and the reason, because "0", "-5", "abc",
--- "1.5", "1e3" and "007" all need refusing and the caller deserves to know
--- which. The messages are the ones PUSD has always answered with.
function I.quantity(v)
  if v == nil or v == "" then return nil, "Quantity is required" end
  local n
  if type(v) == "number" then
    if v ~= v or v ~= math.floor(v) then return nil, "Quantity is in atoms: use a whole number" end
    if v >= I.EXACT_LIMIT then return nil, "Quantity is out of range: at most 2^53 - 1 atoms" end
    n = math.tointeger(v)
    if n == nil then return nil, "Quantity is out of range" end
  elseif type(v) == "string" then
    if not v:match("^%d+$") then return nil, "Quantity is in atoms: use a whole number" end
    if #v > 1 and v:sub(1, 1) == "0" then
      return nil, "Quantity is in atoms: write it without leading zeros"
    end
    if #v > 16 then return nil, "Quantity is out of range: at most 2^53 - 1 atoms" end
    n = parseDigits(v)
    if n >= I.EXACT_LIMIT then return nil, "Quantity is out of range: at most 2^53 - 1 atoms" end
  else
    return nil, "Quantity must be a number"
  end
  if n <= 0 then return nil, "Quantity must be positive" end
  return n
end

--- A non-negative exact amount (0 allowed): cumulative totals and watermarks
--- arrive this way. Same text rules as `quantity`.
function I.amount(v)
  if v == "0" or v == 0 then return 0 end
  return I.quantity(v)
end

--- A positive sequence number from a tag: canonical decimal text only. Ids
--- arrive as text on every wire this code sees, so a number is refused here.
function I.sequence(v)
  if type(v) ~= "string" or not v:match("^[1-9]%d*$") or #v > 15 then return nil end
  return parseDigits(v)
end

--- a + b, or nil when the sum would leave the exact range.
function I.add(a, b)
  if a < 0 or b < 0 or a > I.EXACT_LIMIT - 1 - b then return nil end
  return a + b
end

return I
end)()
-- END hypertoken int

--- A quantity that is safe to move: canonical decimal text (no sign, exponent,
--- fraction, hex, space or leading zero) or an integral number, positive and
--- below 2^53 -- hypertoken int.lua's one rule, so Luerl and Lua 5.3 refuse
--- `1e300`, `-1e300`, `1e3` and `0x10` alike instead of reading a float.
local function quantity(v) return HTInt.quantity(v) end

--- floor(x * bps / 10000) without overflowing int64 on large x.
local function shareFloor(x, bps)
  return (x // BPS) * bps + ((x % BPS) * bps) // BPS
end

--- ceil(x * bps / 10000), the same way.
local function shareCeil(x, bps)
  local whole = (x // BPS) * bps
  local rest = (x % BPS) * bps
  return whole + (rest + BPS - 1) // BPS
end

-- Tags and identity --------------------------------------------------------------

--- Separators and case do not survive the trip (CLAUDE.md), so names are
--- compared with both stripped.
local function word(value)
  if type(value) ~= "string" then return nil end
  local plain = string.gsub(string.lower(value), "[%-%_%s]", "")
  if plain == "" then return nil end
  return plain
end

local function tag(msg, ...)
  if type(msg) ~= "table" then return nil end
  for _, name in ipairs({ ... }) do
    local want = word(name)
    for key, value in pairs(msg) do
      if word(tostring(key)) == want and value ~= nil and value ~= "" then return value end
    end
  end
  return nil
end

local function validId(v)
  return type(v) == "string" and #v == 43 and v:match("^[A-Za-z0-9_-]+$") ~= nil
end

--- Tag names an action may not set, compared after `word()` (case and
--- separators stripped). They route the message, name its sender, carry its
--- signature or body, or are set by the node on a push; letting a vote set one
--- would let it pose as someone else or reach somewhere other than it says.
local EXEC_RESERVED = {
  target = true, fromprocess = true, from = true, owner = true,
  signature = true, signatures = true, commitments = true, committer = true,
  id = true, anchor = true, data = true, body = true, device = true, path = true,
  method = true, status = true, scheduler = true, schedulerlocation = true,
  process = true, priv = true, type = true, variant = true, dataprotocol = true,
  pushedfor = true, fromscheduler = true, hashpath = true, slot = true,
  timestamp = true, blockheight = true, contenttype = true, contentdigest = true,
  aotypes = true, aoresult = true, codecdevice = true, bundle = true, epoch = true,
  -- A payout's own tags: an action naming them could pose as a DAO payout.
  xtransfersequence = true, xreference = true, cast = true,
}
--- Prefixes refused the same way: signature parts, and the DAO's own `X-Dao-*`
--- tags, which a receiver may read as the DAO speaking.
local EXEC_RESERVED_PREFIX = { "commitment", "xdao" }

local function execReserved(name)
  local w = word(name) or ""
  if EXEC_RESERVED[w] then return true end
  for _, prefix in ipairs(EXEC_RESERVED_PREFIX) do
    if w:sub(1, #prefix) == prefix then return true end
  end
  return false
end

--- Exec-Process and Exec-Tags from a Propose. Returns nil (no action), the
--- action { process, tags }, or false and the reason. `token` is the staked
--- token, which no action may reach: the DAO holds every stake there, and any
--- owner verb on it (Admin.SetMinter) can move that stake.
--- `own` is this DAO's id; an action to it may only change the rules.
local function readAction(msg, token, own)
  local process, raw = tag(msg, "Exec-Process"), tag(msg, "Exec-Tags")
  if process == nil and raw == nil then return nil end
  if not validId(process) then return false, "Exec-Process must be a 43-character process id" end
  if process == token then return false, "Exec-Process cannot be the staked token" end
  if type(raw) ~= "string" then return false, "Exec-Tags is required with Exec-Process" end
  if #raw > EXEC_TEXT_MAX then
    return false, "Exec-Tags is longer than " .. EXEC_TEXT_MAX .. " bytes"
  end
  local okd, decoded = pcall(json.decode, raw)
  if not okd or type(decoded) ~= "table" then return false, "Exec-Tags must be a JSON object" end
  -- Checked in NAME order, never `pairs` order: which name a refusal names
  -- (the second spelling of a duplicate, the first bad name) is a reply, and
  -- pairs order is the Lua build's (Luerl, PUC, wasm-lua each differ).
  local names = {}
  for name in pairs(decoded) do
    if type(name) ~= "string" then return false, "Exec-Tags must be a JSON object" end
    names[#names + 1] = name
  end
  table.sort(names)
  local tags, seen, count = {}, {}, 0
  for _, name in ipairs(names) do
    local value = decoded[name]
    if #name > EXEC_NAME_MAX or not name:match("^[A-Za-z][A-Za-z0-9_-]*$") then
      return false, "Exec-Tags name '" .. name:sub(1, EXEC_NAME_MAX) .. "' must be letters, digits, - or _"
        .. " (at most " .. EXEC_NAME_MAX .. ")"
    end
    if execReserved(name) then return false, "Exec-Tags cannot set " .. name end
    local w = word(name)
    if seen[w] then return false, "Exec-Tags names " .. name .. " twice" end
    seen[w] = true
    if type(value) ~= "string" or value == "" then
      return false, "Exec-Tags value for " .. name .. " must be a non-empty string"
    end
    if #value > EXEC_VALUE_MAX then
      return false, "Exec-Tags value for " .. name .. " is longer than " .. EXEC_VALUE_MAX .. " bytes"
    end
    if value:find("%c") then return false, "Exec-Tags value for " .. name .. " has a control character" end
    tags[name] = value
    count = count + 1
  end
  if count == 0 then return false, "Exec-Tags names no tags" end
  if count > EXEC_TAGS_MAX then return false, "Exec-Tags has more than " .. EXEC_TAGS_MAX .. " tags" end
  if process == own and word(tag(tags, "Action")) ~= word("Admin.SetRules") then
    return false, "An action addressed to this DAO can only be Admin.SetRules"
  end
  return { process = process, tags = tags }
end

local SIGNATURE_ALGS = { ["rsa-pss-sha512"] = true, ["rsa-pss-sha256"] = true, ["ed25519-sha512"] = true }

--- Only a real signature names anybody, read from `type` OR `alg`: a live node
--- writes `type`, the harness writes `alg`. An hmac names whoever it claims to,
--- and two different signers name nobody.
local function provenSigner(msg)
  local c = msg.commitments or msg.Commitments
  if type(c) ~= "table" then return nil end -- no tag ever names anybody
  local found = nil
  for _, commitment in pairs(c) do
    if type(commitment) == "table" and commitment.committer
       and SIGNATURE_ALGS[commitment.type or commitment.alg] then
      if found and found ~= commitment.committer then return nil end
      found = commitment.committer
    end
  end
  return found
end

local function schedulerAddress(base)
  if type(base) ~= "table" then return nil end
  local found = base["scheduler-location"] or base.SchedulerLocation
  if validId(found) then return found end
  local p = base.process or base.Process
  if type(p) == "table" then
    local nested = p["scheduler-location"] or p.SchedulerLocation
    if validId(nested) then return nested end
  end
  return nil
end

-- BEGIN hypertoken admission (packages/hypertoken/lua/admission.lua, verbatim; checked by packages/hypertoken/test/inline-copies.test.mjs)
local HTAdmit = (function(...)
--- admission.lua -- which PROCESS sent a message: exactly what this process's
--- own scheduler admitted for the slot being computed, and nothing else
--- (docs/FOREIGN_SCHEDULERS.md).
---
--- A process has no key, so a push names its origin in `from-*` stamps that the
--- delivering node writes. Whoever signed the body says nothing about origin:
--- a foreign node can sign anything. What counts is the Assignment (`req`)
--- that THIS process's scheduler signs for the slot. When its door admits a
--- delivery under node policy (infra/nodes/trust.json) -- its own push
--- (`local`), a trusted scheduler's (`trusted`), or one it recomputed from the
--- sender's archived schedule (`verified`) -- it writes `admit-*` keys beside
--- the body. The rule is one comparison, the same for all three:
---
---   the body's from-process, from-entry and from-slot (every spelling of each
---   agreeing, the slot narrowed to an integer) equal admit-process,
---   admit-entry and admit-slot on the Assignment.
---
--- `admit-*` keys inside a BODY are never read; only `rawget(req, ...)` is. A
--- stamped body the scheduler did not admit names no process, and is not its
--- signer's word either (a node that relays a push must not act as itself).
--- A wallet is still named by its own real signature, in each contract.
---
--- `capture(req)` runs once at every compute entry and sets the one global,
--- `Admitted`. Every copy of this module in a bundle reads that same global,
--- so the `(msg, base)` callers of each contract's `sourceProcess` stay as
--- they are.
---
--- Loaded as `(function(...) <this file> end)()`. Returns a table. ASCII only;
--- Luerl-safe: no goto, no table.move, every number narrowed.

local A = {}

--- The keys the rule reads, each as `admit-<key>` off the Assignment. The
--- scheduler writes more (`admit-outbox-key`, `-scheduler`, `-policy`,
--- `-policy-epoch`); they stay on the signed Assignment as evidence, and no
--- contract decision reads them.
A.KEYS = { "process", "slot", "entry" }

local function int(v)
  return math.tointeger(tonumber(v))
end

local function isId(s)
  return type(s) == "string" and #s == 43 and s:match("^[%w_%-]+$") ~= nil
end

--- `from-process`, `From_Process` and `FromProcess` are one name.
local function norm(name)
  return (tostring(name):lower():gsub("[-_]", ""))
end

--- The raw body under a tag view that keeps it as `__raw`, or the body itself.
local function raw(msg)
  if type(msg) ~= "table" then return {} end
  local mt = getmetatable(msg)
  if type(mt) == "table" and type(rawget(mt, "__raw")) == "table" then return rawget(mt, "__raw") end
  return msg
end

--- Every `from-*` stamp on a body by normalised name, and true when two
--- spellings of one stamp disagree, which believes nothing.
function A.stamps(msg)
  local out, clash = {}, false
  for k, v in pairs(raw(msg)) do
    if type(k) == "string" and v ~= nil and v ~= "" then
      local n = norm(k)
      if n ~= "from" and n:sub(1, 4) == "from" then
        if out[n] ~= nil and out[n] ~= v then clash = true end
        out[n] = v
      end
    end
  end
  return out, clash
end

--- Does the body carry any `from-*` stamp? Then it is a process delivery and
--- never a wallet's own word, whether or not it was admitted.
function A.pushed(msg)
  return next((A.stamps(msg))) ~= nil
end

--- Read this slot's admission off the Assignment; nil when there is none.
--- Call it first thing in compute, every slot.
function A.capture(req)
  local a = nil
  if type(req) == "table" and rawget(req, "admit-process") ~= nil then
    a = {}
    for _, k in ipairs(A.KEYS) do a[k] = rawget(req, "admit-" .. k) end
  end
  Admitted = a
  return a
end

--- The process a body came from when this slot's admission names exactly it;
--- otherwise nil and why.
function A.source(msg)
  local a = Admitted
  if type(a) ~= "table" then return nil, "Not admitted by this process's scheduler" end
  local s, clash = A.stamps(msg)
  if clash then return nil, "Conflicting from-* stamps" end
  if not isId(s.fromprocess) or s.fromprocess ~= a.process then
    return nil, "from-process is not what this slot admitted"
  end
  if type(s.fromentry) ~= "string" or s.fromentry ~= a.entry then
    return nil, "from-entry is not what this slot admitted"
  end
  local slot = int(s.fromslot)
  if slot == nil or slot ~= int(a.slot) then return nil, "from-slot is not what this slot admitted" end
  return s.fromprocess
end

--- Who acts: the admitted process for a stamped body, nobody for a stamped
--- body that was not admitted (nil and the admission's reason, so a refusal
--- can say which stamp failed), and `signer(msg)` (the contract's own: one
--- real signature, `type` OR `alg`) for an unstamped one.
function A.actor(msg, signer)
  if A.pushed(msg) then return A.source(msg) end
  return signer(msg)
end

return A
end)()
-- END hypertoken admission
--- The PROCESS a message came from: exactly what our own scheduler admitted
--- for the slot (admission.lua). A wallet cannot make the scheduler admit a lie.
local function sourceProcess(msg, base)
  return (HTAdmit.source(msg))
end

--- This DAO's own id: the lowercase ANS-104 `target` the scheduler routed
--- the message by. Never a tag (CLAUDE.md: `Target` is not a usable tag).
local function ownId(msg)
  local t = type(msg) == "table" and rawget(msg, "target") or nil
  return validId(t) and t or nil
end

--- A passed proposal's action addressed to this DAO: a scheduler-attested
--- push whose sender is this DAO itself. No wallet can produce one.
local function fromSelf(msg, base)
  local own = ownId(msg)
  return own ~= nil and sourceProcess(msg, base) == own
end

--- Does the message carry ANY push stamp (`from-process`, `From_Scheduler`,
--- `frombase`, ...; case and `-`/`_` ignored)? A push is signed by the node
--- that delivers it, so a stamped message is never that node wallet's own
--- word (HYPERTOKEN_CRITIQUE item 6).
local function pushed(msg)
  if type(msg) ~= "table" then return false end
  for k, v in pairs(msg) do
    if type(k) == "string" and v ~= nil and v ~= "" then
      local n = (k:lower():gsub("[-_]", ""))
      if n ~= "from" and n:sub(1, 4) == "from" then return true end
    end
  end
  return false
end

--- Who is acting: a process our scheduler admitted, else the signer.
--- A process may stake (the token names it as Sender) so it may also vote.
local function actor(msg, base)
  local source = sourceProcess(msg, base)
  if source then return source end
  -- Any stamp our scheduler did not attest: nobody, never the relaying wallet.
  if pushed(msg) then return nil end
  local signed = provenSigner(msg)
  if signed == schedulerAddress(base) then return nil end
  return signed
end

-- BEGIN fresh (backend/native/fresh.lua, verbatim; checked by fresh.test.mjs)
local Fresh = (function()
--- fresh.lua -- a wallet's signed message counts once, and only near the time
--- it says it was signed.
---
--- Anyone can read a signed message off a process's public schedule and post
--- the same bytes again. Our scheduler refuses a second copy (it assigns a
--- signed message at most once per process), but a contract must not depend on
--- the node it happens to run on. So a message that a WALLET's signature makes
--- count carries `Signed-At` (unix milliseconds, signed like every tag), and:
---
---   * it is refused when Signed-At is more than WINDOW away from the
---     scheduler's assignment time, either way;
---   * the ids of the signatures honoured are remembered until that window
---     closes for them, and a remembered id is refused.
---
--- A message counts once whatever its outcome: a refused action is spent too,
--- or a copy could succeed later, once the state let it.
---
--- Memory is bounded by time, not by a count: an id is dropped once no copy of
--- it could pass the window. Process pushes are their scheduler's word and are
--- never checked here.
---
--- Copied verbatim between BEGIN/END fresh markers into each contract that uses
--- it (checked by fresh.test.mjs). Loaded as `(function() <this file> end)()`;
--- returns a table. ASCII only; Luerl-safe: no goto, no table.move, every
--- number narrowed.

local F = {}

F.WINDOW = 15 * 60 * 1000

local SIG = { ["rsa-pss-sha512"] = true, ["rsa-pss-sha256"] = true, ["ed25519-sha512"] = true }

local function int(v)
  if type(v) == "number" then return math.tointeger(v) end
  if type(v) == "string" and v:match("^%d+$") and #v <= 15 then return math.tointeger(tonumber(v)) end
  return nil
end

--- Signed-At by folded name (`signed-at`, `Signed_At`, `SignedAt`); two
--- spellings that disagree are none.
local function signedAt(msg)
  local found = nil
  for k, v in pairs(msg) do
    if type(k) == "string" and (k:lower():gsub("[-_]", "")) == "signedat" then
      if found ~= nil and found ~= v then return nil end
      found = v
    end
  end
  return int(found)
end

--- The ids of a body's real signatures.
local function signatureIds(msg)
  local out = {}
  local c = msg.commitments or msg.Commitments
  if type(c) ~= "table" then return out end
  for id, s in pairs(c) do
    if type(id) == "string" and type(s) == "table" and s.committer and SIG[s.type or s.alg] then
      out[#out + 1] = id
    end
  end
  return out
end

--- A book of honoured ids: `{ ids = { [id] = expiry }, count = n }`, kept in
--- the contract's state so a restore brings it back. Cheap when it is one.
function F.book(b)
  if type(b) == "table" and type(b.ids) == "table" and math.type(b.count) == "integer" then return b end
  if type(b) ~= "table" then b = {} end
  b.ids = type(b.ids) == "table" and b.ids or {}
  local n = 0
  for id, expiry in pairs(b.ids) do
    b.ids[id] = int(expiry) or 0
    n = n + 1
  end
  b.count = n
  return b
end

local Last, LastNow, LastOk, LastWhy = nil, nil, nil, nil

local function judge(book, msg, now)
  if type(msg) ~= "table" then return nil, "Not signed" end
  now = int(now)
  if not now then return nil, "The assignment carries no time" end
  local at = signedAt(msg)
  if not at then return nil, "Signed-At (unix milliseconds) is required" end
  if now - at > F.WINDOW or at - now > F.WINDOW then
    return nil, "Signed-At is more than 15 minutes from now; check the clock"
  end
  local ids = signatureIds(msg)
  if #ids == 0 then return nil, "Not signed" end
  local expired = {}
  for id, expiry in pairs(book.ids) do
    if expiry < now then expired[#expired + 1] = id end
  end
  for _, id in ipairs(expired) do book.ids[id] = nil end
  book.count = book.count - #expired
  for _, id in ipairs(ids) do
    if book.ids[id] then return nil, "This signed message was already processed" end
  end
  for _, id in ipairs(ids) do
    book.ids[id] = at + F.WINDOW
    book.count = book.count + 1
  end
  return true
end

--- Honour `msg` at assignment time `now`: true, or nil and why. Asking again
--- about the same body at the same time (one slot) gives the same answer.
function F.accept(book, msg, now)
  if msg ~= nil and Last == msg and LastNow == now then return LastOk, LastWhy end
  local ok, why = judge(book, msg, now)
  Last, LastNow, LastOk, LastWhy = msg, now, ok, why
  return ok, why
end

return F
end)()
-- END fresh
-- State ------------------------------------------------------------------------

--- ALL state lives in this one global so a checkpoint is one encode.

local Touched, Dirty, ForceCheckpoint = {}, {}, false
--- Messages this slot sends, merged into whatever the handler replies --
--- including a refusal, because a slash queued by the sweep already happened.
local Outbox = {}
local function emit(key, message) Outbox[key] = message end
local Now = 0

local function S()
  local s = DaoState
  if type(s) ~= "table" then s = {}; DaoState = s end
  s.revision = int(s.revision, 0)
  s.config = type(s.config) == "table" and s.config or {}
  s.stakers = type(s.stakers) == "table" and s.stakers or {}
  s.stakerCount = int(s.stakerCount, 0)
  s.totalActive = int(s.totalActive, 0)
  s.totalCooling = int(s.totalCooling, 0)
  s.proposals = type(s.proposals) == "table" and s.proposals or {}
  s.openIds = type(s.openIds) == "table" and s.openIds or {}
  s.closedIds = type(s.closedIds) == "table" and s.closedIds or {}
  s.proposalSeq = int(s.proposalSeq, 0)
  s.credits = type(s.credits) == "table" and s.credits or {}
  s.creditFloor = int(s.creditFloor, 0)
  s.creditFloors = type(s.creditFloors) == "table" and s.creditFloors or {}
  if int(s.creditCount, nil) == nil then
    local n = 0
    for _ in pairs(s.credits) do n = n + 1 end
    s.creditCount = n
  end
  s.payouts = type(s.payouts) == "table" and s.payouts or {}
  s.payoutSeq = int(s.payoutSeq, 0)
  s.quarantine = type(s.quarantine) == "table" and s.quarantine or {}
  s.ignored = int(s.ignored, 0)
  s.epoch = int(s.epoch, 0)
  s.rulesVersion = int(s.rulesVersion, 0)
  s.totalDeposits = int(s.totalDeposits, 0)
  s.slashed = int(s.slashed, 0)
  s.slashQueue = type(s.slashQueue) == "table" and s.slashQueue or {}
  -- Whether the token applies X-Transfer-Sequence once: nil until known,
  -- "declared" (its own notices say so), "proven" (it answered the probe's
  -- repeat as a Duplicate) or "refused" (it paid the repeat). Stake waits in
  -- `heldStakes` until it is known.
  s.heldStakes = type(s.heldStakes) == "table" and s.heldStakes or {}
  s.chat = Chat.state(s.chat)
  s.fresh = Fresh.book(s.fresh)
  return s
end

local function markState() Dirty.state = true end

local function narrowNumbers(value)
  if type(value) == "number" then return math.tointeger(value) or value end
  if type(value) ~= "table" then return value end
  for key, child in pairs(value) do value[key] = narrowNumbers(child) end
  return value
end

local function decodedTable(value)
  if type(value) == "table" then return value end
  if type(value) ~= "string" or value == "" or value == "null" then return nil end
  local ok, decoded = pcall(json.decode, value)
  if not ok or type(decoded) ~= "table" then return nil end
  return decoded
end

--- A VM that wakes without its globals restores from the published checkpoint,
--- and only when that checkpoint is at least as new as the published commit.
--- Waking up empty would forget every stake, so a stale checkpoint refuses.
local function restore(base)
  local meta = decodedTable(base and base.daocommit)
  if not meta then return true end
  local published = int(meta.revision, 0)
  if type(DaoState) == "table" and int(DaoState.revision, 0) >= published then return true end
  local saved = decodedTable(base.daostate)
  if not saved then return nil, "Checkpoint is missing" end
  saved = narrowNumbers(saved)
  if int(saved.revision, 0) < published then
    return nil, "Checkpoint is stale: revision " .. asString(saved.revision)
      .. " is behind " .. asString(published)
  end
  DaoState = saved
  return true
end

-- Configuration --------------------------------------------------------------------

local function definitionTag(base, name)
  local p = base and (base.process or base.Process)
  if type(p) ~= "table" then return nil end
  return tag(p, name)
end

local function whole(raw, name, low, high)
  local n = int(raw, nil)
  if n == nil or tonumber(raw) ~= math.floor(tonumber(raw)) then
    return nil, name .. " must be a whole number"
  end
  if n < low or n > high then
    return nil, name .. " must be between " .. asString(low) .. " and " .. asString(high)
  end
  return n
end

--- The changeable rules: config key, tag, range, and the spawn default (nil
--- means the definition must name it).
local RULES = {
  { "threshold", "Proposal-Threshold", 0, EXACT_LIMIT - 1, 0 },
  { "deposit", "Proposal-Deposit", 0, EXACT_LIMIT - 1, 0 },
  { "votingPeriod", "Voting-Period", 60 * 1000, 365 * DAY, nil },
  { "quorumBps", "Quorum-Bps", 0, BPS, nil },
  { "passBps", "Pass-Bps", 0, BPS - 1, nil },
  { "vetoBps", "Veto-Bps", 1, BPS, 3334 },
  { "unstakeDelay", "Unstake-Delay", 0, 365 * DAY, 14 * DAY },
  { "maxActive", "Max-Active-Proposals", 1, 100, nil },
  { "maxPerProposer", "Max-Proposals-Per-Proposer", 1, 100, 1 },
}

--- Every rule change goes through here: the definition at spawn (`current`
--- nil, defaults apply) and Admin.SetRules (only the named rules move).
--- Returns the complete new rule set and how many rules were named, or nil
--- and the reason. Nothing is half-applied.
local function readRules(get, current)
  local c, named = {}, 0
  for key, value in pairs(current or {}) do c[key] = value end
  for _, rule in ipairs(RULES) do
    local raw = get(rule[2])
    if raw ~= nil then
      local n, why = whole(raw, rule[2], rule[3], rule[4])
      if not n then return nil, why end
      c[rule[1]] = n
      named = named + 1
    elseif current == nil then
      if rule[5] == nil then return nil, "The definition must name " .. rule[2] end
      c[rule[1]] = rule[5]
    end
  end
  local name = get("Dao-Name")
  if name ~= nil then c.name = tostring(name); named = named + 1 end
  local slash = get("Slash-Recipient")
  if slash ~= nil then c.slashRecipient = slash; named = named + 1
  elseif current == nil then c.slashRecipient = BURN_ADDRESS end
  if type(c.name) ~= "string" or c.name == "" then return nil, "Dao-Name is required" end
  if #c.name > 64 then return nil, "Dao-Name is longer than 64 characters" end
  if not validId(c.slashRecipient) then return nil, "Slash-Recipient must be a 43-character address" end
  if c.maxPerProposer > c.maxActive then
    return nil, "Max-Proposals-Per-Proposer cannot exceed Max-Active-Proposals"
  end
  return c, named
end

--- Install a rule set. Open proposals keep the rules they opened with: each
--- carries its own quorum, end, ratios, deposit and slash recipient.
local function applyRules(rules)
  local s = S()
  s.config = rules
  s.rulesVersion = s.rulesVersion + 1
  Dirty.info = true
  markState()
end

--- Every definition key this file reads, spelled as the spawn message carries
--- it (products/yap/contracts/yap.lua lists the same set).
local DEFINITION_KEYS = {
  "proposal-threshold", "proposal-deposit", "voting-period", "quorum-bps", "pass-bps",
  "veto-bps", "unstake-delay", "max-active-proposals", "max-proposals-per-proposer",
  "dao-name", "slash-recipient", "dao-token", "dao-ticker", "dao-denomination", "dao-admin",
}

--- This process's own spawn message, when `req` is it: the definition is
--- slot 0 (dev_scheduler assigns the spawn), and a message with one signature
--- has that signature's id as its id, which for the definition is the process
--- id (game/kernel/door.lua). Nothing else can carry that id.
local function ownSpawn(req)
  local own = req and (req.process or req.Process)
  local body = req and (req.body or req.Body)
  local c = type(body) == "table" and (body.commitments or body.Commitments) or nil
  if not validId(own) or type(c) ~= "table" then return nil end
  local n, mine = 0, false
  for id, commitment in pairs(c) do
    if type(commitment) == "table" and SIGNATURE_ALGS[commitment.type or commitment.alg] then
      n = n + 1
      if id == own then mine = true end
    end
  end
  return n == 1 and mine and body or nil
end

--- The definition reader. On lua-patch@1.0 a DAO spawned from the shared
--- Yap/Rugless module carries no definition in its bootstrap, so it reads its
--- own spawn message where the schedule hands it over: as slot 0's message,
--- key by exact lowercase name. Never through ao.resolve: a verifying node
--- replays a slot without other reads, and must configure the same. A deploy
--- that puts the rules in the bootstrap (dao53bModuleSources) is read as before.
local function definitionOf(base, req)
  for _, key in ipairs(DEFINITION_KEYS) do
    if definitionTag(base, key) ~= nil then
      return function(name) return definitionTag(base, name) end
    end
  end
  local spawn = ownSpawn(req) or {}
  return function(name)
    local value = spawn[string.lower(name)]
    return type(value) == "string" and value ~= "" and value or nil
  end
end

--- Read every rule off the definition, once. Returns a problem or nil.
local function configure(base, req)
  local s = S()
  if s.configured then return nil end
  if s.configProblem then return s.configProblem end
  local def = definitionOf(base, req)
  local c, named = readRules(def, nil)
  -- On success the second value is how many rules were named, not a problem.
  local why = c == nil and named or nil
  if c then
    c.token = def("Dao-Token")
    c.ticker = tostring(def("Dao-Ticker") or "")
    local raw = def("Dao-Denomination")
    if raw == nil then c.denomination = 0 else c.denomination, why = whole(raw, "Dao-Denomination", 0, 18) end
    if not why and not validId(c.token) then why = "Dao-Token must be a 43-character process id" end
    if not why and def("Dao-Admin") ~= nil then
      why = "Dao-Admin is not supported: the DAO is its own admin"
    end
  end
  if why then
    -- Never half-configured: a definition is immutable, so the problem is too.
    -- It is in hand (the bootstrap, or slot 0) or it never will be.
    s.configProblem = why
    return why
  end
  applyRules(c)
  s.configured = true
  s.epoch = Now
  return nil
end

-- Stakers ------------------------------------------------------------------------

local function staker(address, create)
  local s = S()
  local row = s.stakers[address]
  if row == nil and create then
    row = { active = 0, cooling = 0, releaseAt = 0, lockedUntil = 0 }
    s.stakers[address] = row
    s.stakerCount = s.stakerCount + 1
  end
  return row
end

--- Forget a wallet that holds nothing and owes nothing, so `stakers` is the
--- list of people who have something here rather than everyone who ever did.
local function tidy(address)
  local s = S()
  local row = s.stakers[address]
  if row and int(row.active, 0) == 0 and int(row.cooling, 0) == 0
     and int(row.lockedUntil, 0) <= Now then
    s.stakers[address] = nil
    s.stakerCount = math.max(0, s.stakerCount - 1)
  end
end

local function touch(address)
  Touched[address] = true
  markState()
  Dirty.info = true
end

--- When the oldest open proposal opened, or nil.
local function oldestOpen()
  local s, at = S(), nil
  for _, id in ipairs(s.openIds) do
    local p = s.proposals[id]
    local opened = p and int(p.createdAt, 0)
    if opened and (at == nil or opened < at) then at = opened end
  end
  return at
end

--- `recent` is stake credited at or after `recentAt` that may not vote on a
--- proposal opened at or before `recentAt`. Once every open proposal opened
--- after `recentAt`, it is ordinary stake. It never exceeds `active`.
local function settleRecent(row)
  if int(row.recent, 0) > 0 then
    local oldest = oldestOpen()
    if oldest ~= nil and int(row.recentAt, 0) >= oldest then return end
  end
  row.recent, row.recentAt = nil, nil
end

--- Stake arriving: a deposit, or a proposal deposit coming back.
local function addStake(row, amount)
  settleRecent(row)
  row.active = int(row.active, 0) + amount
  row.recent = int(row.recent, 0) + amount
  row.recentAt = Now
end

--- Stake leaving active: the recent part goes first.
local function takeStake(row, amount)
  row.active = int(row.active, 0) - amount
  local recent = math.max(0, int(row.recent, 0) - amount)
  if recent > 0 then row.recent = recent else row.recent, row.recentAt = nil, nil end
end

--- The stake a wallet may vote on `p` with: what it held before p opened.
local function weightOn(row, p)
  settleRecent(row)
  local weight = int(row.active, 0)
  if int(row.recent, 0) > 0 and int(row.recentAt, 0) >= int(p.createdAt, 0) then
    weight = weight - int(row.recent, 0)
  end
  return math.max(0, weight)
end

-- Proposals ------------------------------------------------------------------------

--- Judged by the rules the proposal OPENED with, never the current ones.
local function outcome(p)
  local yes, no, abstain, veto = int(p.yes, 0), int(p.no, 0), int(p.abstain, 0), int(p.veto, 0)
  local total = yes + no + abstain + veto
  if total < int(p.quorum, 0) then return "failed-quorum" end
  if veto > shareFloor(total, int(p.vetoBps, BPS)) then return "vetoed" end
  if yes > shareFloor(yes + no + veto, int(p.passBps, 0)) then return "passed" end
  return "rejected"
end

local function removeId(list, id)
  local kept = {}
  for _, value in ipairs(list) do if value ~= id then kept[#kept + 1] = value end end
  return kept
end

--- Move a proposal from open to closed, and drop the oldest closed ones.
local function close(p, status)
  local s = S()
  p.status = status
  p.closedAt = Now
  -- The deposit: lost to a veto, returned to active stake in every other case.
  local deposit = int(p.deposit, 0)
  if deposit > 0 then
    s.totalDeposits = s.totalDeposits - deposit
    if status == "vetoed" then
      s.slashed = s.slashed + deposit
      s.slashQueue[#s.slashQueue + 1] = { account = p.slashRecipient, amount = deposit }
    else
      -- Returned as recent stake: it cannot carry a vote into a proposal that
      -- opened while it was posted.
      local row = staker(p.proposer, true)
      addStake(row, deposit)
      s.totalActive = s.totalActive + deposit
      touch(p.proposer)
    end
  end
  -- A passed action is sent here, in the slot that closes the proposal, and
  -- only here. `executed` makes a second close of the same proposal a no-op.
  if status == "passed" and type(p.exec) == "table" and not p.executed then
    local message = { target = p.exec.process, ["X-Dao-Proposal"] = p.id }
    for name, value in pairs(p.exec.tags or {}) do message[name] = value end
    emit("exec-" .. p.id, message)
    p.executed = true
    p.executedAt = Now
  end
  -- Voters are republished so their `stake-` key stops listing an open vote.
  for address in pairs(p.voters or {}) do Touched[address] = true end
  p.voters = nil
  s.openIds = removeId(s.openIds, p.id)
  if status == "cancelled" then
    -- Withdrawn before any vote: nothing to keep, and it must not push a real
    -- result out of the kept list.
    s.proposals[p.id] = nil
    if Chat.drop(s.chat, p.id) then Dirty.chat = true end
  else
    s.closedIds[#s.closedIds + 1] = p.id
    while #s.closedIds > CLOSED_KEPT do
      local gone = table.remove(s.closedIds, 1)
      s.proposals[gone] = nil
      if Chat.drop(s.chat, gone) then Dirty.chat = true end
    end
  end
  Dirty.proposals = true
  Dirty.info = true
  markState()
end

local flushSlashes -- defined with the payouts below
local creditHeld, holdStake -- defined with the sequence probe below

--- Every message closes whatever has run out of time. There are at most
--- Max-Active-Proposals of them, so this is a short walk.
local function sweep()
  local s = S()
  local due = {}
  for _, id in ipairs(s.openIds) do
    local p = s.proposals[id]
    if p and Now >= int(p.endsAt, 0) then due[#due + 1] = p end
  end
  for _, p in ipairs(due) do close(p, outcome(p)) end
  flushSlashes()
end

local function openBy(address)
  local s, n = S(), 0
  for _, id in ipairs(s.openIds) do
    local p = s.proposals[id]
    if p and p.proposer == address then n = n + 1 end
  end
  return n
end

--- Active stake needed to propose, before the deposit.
local function proposeThreshold()
  local s = S()
  return math.max(int(s.config.threshold, 0), shareCeil(s.totalActive, PROPOSE_FLOOR_BPS))
end

-- Views --------------------------------------------------------------------------

local function infoView()
  local s, c = S(), S().config
  local pending = 0
  for _ in pairs(s.payouts) do pending = pending + 1 end
  return {
    Standard = STANDARD,
    Name = c.name, Token = c.token, Ticker = c.ticker,
    Denomination = c.denomination,
    Admin = "", RulesVersion = s.rulesVersion,
    ProposalThreshold = c.threshold and asString(c.threshold) or nil,
    ProposalDeposit = c.deposit and asString(c.deposit) or nil,
    ProposalFloorBps = PROPOSE_FLOOR_BPS,
    ProposalRequirement = asString(proposeThreshold() + int(c.deposit, 0)),
    VotingPeriod = c.votingPeriod, QuorumBps = c.quorumBps, PassBps = c.passBps,
    VetoBps = c.vetoBps, SlashRecipient = c.slashRecipient,
    UnstakeDelay = c.unstakeDelay,
    MaxActiveProposals = c.maxActive, MaxProposalsPerProposer = c.maxPerProposer,
    TotalStaked = asString(s.totalActive), TotalCooling = asString(s.totalCooling),
    TotalDeposits = asString(s.totalDeposits), Slashed = asString(s.slashed),
    Stakers = s.stakerCount,
    Proposals = s.proposalSeq, OpenProposals = #s.openIds,
    PendingPayouts = pending,
    Quarantined = #s.quarantine,
    TokenSequenced = s.tokenProof or (s.probe and "probing") or "unknown",
    HeldStakes = #s.heldStakes,
    Configured = s.configured == true,
    Problem = s.configProblem,
  }
end

local function proposalView(p)
  local voters = 0
  for _ in pairs(p.voters or {}) do voters = voters + 1 end
  return {
    id = p.id, proposer = p.proposer, title = p.title, body = p.body, link = p.link,
    status = p.status, createdAt = p.createdAt, endsAt = p.endsAt, closedAt = p.closedAt,
    snapshot = asString(p.snapshot), quorum = asString(p.quorum),
    yes = asString(p.yes), no = asString(p.no), abstain = asString(p.abstain),
    veto = asString(p.veto),
    deposit = asString(p.deposit), slashRecipient = p.slashRecipient,
    passBps = int(p.passBps, 0), vetoBps = int(p.vetoBps, BPS),
    rulesVersion = int(p.rulesVersion, 0),
    voters = p.status == "active" and voters or int(p.voterCount, 0),
    action = type(p.exec) == "table" and {
      process = p.exec.process, tags = jsonObject(p.exec.tags or {}),
      executed = p.executed == true, executedAt = p.executed and int(p.executedAt, 0) or nil,
    } or nil,
  }
end

--- Open proposals first (oldest first), then closed ones (newest first).
local function proposalsView()
  local s, out = S(), {}
  for _, id in ipairs(s.openIds) do
    if s.proposals[id] then out[#out + 1] = proposalView(s.proposals[id]) end
  end
  for i = #s.closedIds, 1, -1 do
    local p = s.proposals[s.closedIds[i]]
    if p then out[#out + 1] = proposalView(p) end
  end
  return out
end

local function stakeView(address)
  local s = S()
  local row = s.stakers[address] or {}
  local votes = jsonObject({})
  for _, id in ipairs(s.openIds) do
    local p = s.proposals[id]
    local vote = p and p.voters and p.voters[address]
    if vote then votes[id] = vote.side end
  end
  local recent = int(row.recent, 0)
  return {
    active = asString(row.active), cooling = asString(row.cooling),
    releaseAt = int(row.releaseAt, 0), lockedUntil = int(row.lockedUntil, 0),
    recent = recent > 0 and asString(recent) or nil,
    recentAt = recent > 0 and int(row.recentAt, 0) or nil,
    votes = votes,
  }
end

-- Replies ------------------------------------------------------------------------

local function reply(base, value)
  base.results = { output = { data = encode(value) } }
  return base
end

local function fail(base, message)
  base.results = { output = { data = encode({ error = message }) } }
  return base
end

-- Payouts ------------------------------------------------------------------------

--- Debit first, then ask the token. The token's Debit-Notice clears the row;
--- until then `Resend-Payout` re-emits the SAME sequence, which the token
--- treats as a no-op if it already paid.
local function transferOut(row)
  local s = S()
  return {
    target = s.config.token, Action = "Transfer",
    Recipient = row.account, Quantity = asString(row.amount),
    ["X-Reference"] = row.id, ["X-Transfer-Sequence"] = asString(row.sequence),
    ["X-Dao-Action"] = row.kind or "Withdraw",
  }
end

local function lowestPending()
  local lowest = nil
  for _, row in pairs(S().payouts) do
    local seq = int(row.sequence, 0)
    if lowest == nil or seq < lowest then lowest = seq end
  end
  return lowest
end

--- Emit `row` under `key` if the token's window takes it; otherwise it waits,
--- unsent, for an earlier payout to clear. Returns whether it went.
local function sendPayout(row, key)
  if int(row.sequence, 0) > (lowestPending() or row.sequence) + PAYOUT_WINDOW - 1 then
    row.sent = false
    return false
  end
  row.sent = true
  emit(key, transferOut(row))
  return true
end

--- Queue a payout and send it under `key` if the window allows. Never
--- refused: one payout the token has not confirmed cannot hold anyone else's
--- back for longer than a resend takes, and anyone may resend it.
local function payout(account, amount, kind, key)
  local s = S()
  s.payoutSeq = s.payoutSeq + 1
  local id = "w" .. asString(s.epoch) .. "-" .. asString(s.payoutSeq)
  local row = { id = id, account = account, amount = amount, sequence = s.payoutSeq, at = Now,
    kind = kind }
  s.payouts[id] = row
  markState()
  Dirty.info = true
  sendPayout(row, key(id))
  return row
end

--- Release payouts that were waiting for the window, lowest sequence first.
local function flushPayouts()
  local waiting = {}
  for _, row in pairs(S().payouts) do if row.sent == false then waiting[#waiting + 1] = row end end
  table.sort(waiting, function(a, b) return int(a.sequence, 0) < int(b.sequence, 0) end)
  for _, row in ipairs(waiting) do
    if not sendPayout(row, "payout-" .. row.id) then return end
  end
end

--- Send vetoed deposits on, oldest first.
flushSlashes = function()
  local s = S()
  while #s.slashQueue > 0 do
    local due = table.remove(s.slashQueue, 1)
    payout(due.account, int(due.amount, 0), "Slash", function(id) return "slash-" .. id end)
  end
end

--- Pay out whatever has finished cooling. Returns the payout row or nil.
local function releaseDue(address)
  local row = staker(address, false)
  if not row or int(row.cooling, 0) <= 0 or Now < int(row.releaseAt, 0) then return nil end
  local amount = int(row.cooling, 0)
  local paid = payout(address, amount, nil, function() return "payout" end)
  row.cooling = 0
  row.releaseAt = 0
  S().totalCooling = S().totalCooling - amount
  touch(address)
  tidy(address)
  return paid
end

-- Handlers -----------------------------------------------------------------------

local H = {}

-- The sequence probe ---------------------------------------------------------------
--
-- A token that does not declare sequenced-v1 on its notices is asked by
-- behaviour, once per DAO: the first held stake of at least two atoms pays
-- its staker one atom twice, under ONE X-Transfer-Sequence. A token that
-- applies a sequence once pays the first and answers the second with a
-- Debit-Notice marked Duplicate: proven, and every held stake is credited
-- (the prober's less the atom it got back). A token that pays both is
-- refused for good: its stakes stay held, returnable to their stakers on
-- their own request (Return-Stake), and nothing through it is ever resent.
-- The probe is re-sendable from state (Resend-Payout) until it is answered.
-- Nobody else's money moves: both atoms come out of the prober's own stake.

local function creditStake(sender, amount)
  local s = S()
  local row = staker(sender, true)
  addStake(row, amount)
  s.totalActive = s.totalActive + amount
  touch(sender)
  return row
end

local function probeMessage(p)
  return { target = S().config.token, Action = "Transfer", Recipient = p.account, Quantity = "1",
    ["X-Reference"] = p.id, ["X-Transfer-Sequence"] = asString(p.sequence), ["X-Dao-Action"] = "Probe" }
end

local function sendProbe(p, prefix)
  emit(prefix .. "-1", probeMessage(p))
  emit(prefix .. "-2", probeMessage(p))
end

--- Credit every held stake (the token is known to dedupe).
creditHeld = function()
  local s = S()
  for _, h in ipairs(s.heldStakes) do
    if int(h.amount, 0) > 0 then creditStake(h.sender, int(h.amount, 0)) end
  end
  s.heldStakes = {}
  Dirty.info = true
  markState()
end

holdStake = function(base, sender, amount, reference)
  local s = S()
  local h = { sender = sender, amount = amount, reference = reference, at = Now }
  s.heldStakes[#s.heldStakes + 1] = h
  markState()
  Dirty.info = true
  if s.tokenProof == nil and not s.probe and amount >= 2 then
    s.payoutSeq = s.payoutSeq + 1
    s.probe = { id = "probe-" .. asString(s.epoch) .. "-" .. asString(s.payoutSeq), sequence = s.payoutSeq,
      account = sender, reference = reference, applied = 0, at = Now }
    h.probe = true
    sendProbe(s.probe, "probe")
  end
  if s.tokenProof == "refused" then
    return fail(base, "Held: the token does not apply X-Transfer-Sequence once; Return-Stake returns it")
  end
  return reply(base, { held = asString(amount), account = sender,
    reason = "Held until the token is known to apply X-Transfer-Sequence once" })
end

--- One of the probe's Debit-Notices. `duplicate`: the token answered the
--- repeat without paying it.
local function probeNotice(duplicate)
  local s, p = S(), S().probe
  local prober = nil
  for _, h in ipairs(s.heldStakes) do if h.probe then prober = h end end
  if p.answered and s.tokenProof ~= "refused" then return "unchanged" end
  if not duplicate then
    p.applied = int(p.applied, 0) + 1
    -- Every atom the token paid came out of the prober's own stake.
    if prober then prober.amount = math.max(0, int(prober.amount, 0) - 1) end
  end
  markState()
  Dirty.info = true
  if s.tokenProof == "refused" then return "refused" end
  if duplicate then
    -- Applied once and the repeat refused: if the first notice was lost, the
    -- one atom it paid still comes out of the prober's stake.
    if prober and int(p.applied, 0) == 0 then prober.amount = math.max(0, int(prober.amount, 0) - 1) end
    p.answered = true
    if s.tokenProof == nil then s.tokenProof = "proven" end
    creditHeld()
    return "proven"
  end
  if int(p.applied, 0) >= 2 then
    p.answered = true
    if s.tokenProof == nil then s.tokenProof = "refused" end
    return "refused"
  end
  return "applied"
end

H["Info"] = function(base)
  return reply(base, infoView())
end

--- The stake itself: the configured token telling us it moved tokens here.
H["Credit-Notice"] = function(base, msg)
  local s = S()
  local from = sourceProcess(msg, base)
  if from ~= s.config.token then
    -- Another token's tokens are not stake. Nothing here can send them back
    -- on that token's own terms, so they are counted and left alone.
    if from then s.ignored = s.ignored + 1; markState() end
    return fail(base, from and "This DAO accepts only " .. s.config.token or "Not authorised")
  end
  local reference = tag(msg, "Reference") or tag(msg, "Id")
  if type(reference) ~= "string" then return fail(base, "Credit-Notice carries no Reference") end
  local sender = tag(msg, "Sender")
  local owner = type(sender) == "string" and sender or ""
  -- A sequenced-v1 token names each transfer `t<n>`, n only going up.
  -- `creditFloor` is the one shared floor DAOs kept before per-sender floors;
  -- it never moves again, and a restore keeps it.
  local seq = int(reference:match("^%a*(%d+)$"), nil)
  if s.credits[reference] or (seq and (seq <= s.creditFloor or seq <= int(s.creditFloors[owner], 0))) then
    return reply(base, { staked = "unchanged", reference = reference })
  end
  s.credits[reference] = { n = seq or 0, s = owner }
  s.creditCount = s.creditCount + 1
  while s.creditCount > CREDITS_KEPT do
    local held = {}
    for _, row in pairs(s.credits) do
      local who = type(row) == "table" and tostring(row.s or "") or ""
      held[who] = (held[who] or 0) + 1
    end
    local lowest, low, top = nil, nil, nil
    for ref, row in pairs(s.credits) do
      local who = type(row) == "table" and tostring(row.s or "") or ""
      local n = int(type(row) == "table" and row.n or row, 0)
      local better = top == nil or held[who] > held[top]
        or (held[who] == held[top] and (n < low or (n == low and ref < lowest)))
      if better then lowest, low, top = ref, n, who end
    end
    s.credits[lowest] = nil
    s.creditCount = s.creditCount - 1
    s.creditFloors[top] = math.max(int(s.creditFloors[top], 0), low)
  end
  markState()
  local amount, why = quantity(tag(msg, "Quantity"))
  if not seq and amount then why = "Reference is not a transfer sequence" end
  if why or not validId(sender) or not amount or not seq then
    -- The tokens already moved. Record why, never pretend it did not happen.
    s.quarantine[#s.quarantine + 1] = { reference = reference, sender = tostring(sender),
      quantity = tostring(tag(msg, "Quantity")), reason = why or "Sender is not an address", at = Now }
    while #s.quarantine > QUARANTINE_KEPT do table.remove(s.quarantine, 1) end
    Dirty.info = true
    return fail(base, "Quarantined: " .. (why or "Sender is not an address"))
  end
  -- Every payout is resendable by anyone, which pays once only on a token
  -- that applies X-Transfer-Sequence once. Stake is credited only once the
  -- token is known to: its own notice declares it (rune.lua, token.lua), or
  -- it answered the probe's repeat as a Duplicate. Until then stake is held.
  if tag(msg, "Process-Transfer-Protocol") == "sequenced-v1" and s.tokenProof == nil then
    s.tokenProof = "declared"
    Dirty.info = true
    if not s.probe then creditHeld() end
  end
  if s.tokenProof ~= "declared" and s.tokenProof ~= "proven" then
    return holdStake(base, sender, amount, reference)
  end
  local row = creditStake(sender, amount)
  return reply(base, { staked = asString(amount), active = asString(row.active), account = sender })
end

--- The token confirming a payout landed.
H["Debit-Notice"] = function(base, msg)
  local s = S()
  if sourceProcess(msg, base) ~= s.config.token then return fail(base, "Not authorised") end
  local id = tag(msg, "X-Reference")
  if s.probe and id == s.probe.id then
    local outcome = probeNotice(tag(msg, "Duplicate") == "true")
    return reply(base, { probe = id, outcome = outcome, token = s.tokenProof or "probing" })
  end
  local row = id and s.payouts[id]
  if not row then return reply(base, { payout = "unchanged" }) end
  s.payouts[id] = nil
  markState()
  Dirty.info = true
  flushPayouts()
  return reply(base, { payout = id, settled = true })
end

--- Start cooling down `Quantity` of the active stake. Pays at once when
--- nothing holds it (no delay, no open vote). The amount is always named: an
--- empty or absent Quantity is refused, never read as "all" (`tag` folds ""
--- to nil, so a default here turned a blank field into a full unstake).
H["Unstake"] = function(base, msg)
  local s = S()
  local who = actor(msg, base)
  if not who then return fail(base, "Unsigned messages cannot unstake") end
  local row = staker(who, false)
  local active = row and int(row.active, 0) or 0
  if active <= 0 then return fail(base, "Nothing is staked") end
  local amount, why = quantity(tag(msg, "Quantity"))
  if not amount then return fail(base, why) end
  if amount > active then return fail(base, "Only " .. asString(active) .. " is staked") end
  takeStake(row, amount)
  row.cooling = int(row.cooling, 0) + amount
  row.releaseAt = math.max(int(row.releaseAt, 0), Now + s.config.unstakeDelay,
    int(row.lockedUntil, 0))
  s.totalActive = s.totalActive - amount
  s.totalCooling = s.totalCooling + amount
  touch(who)
  local paid = releaseDue(who)
  return reply(base, {
    unstaked = asString(amount), releaseAt = row.releaseAt,
    payout = paid and paid.id or nil,
  })
end

H["Withdraw"] = function(base, msg)
  local who = actor(msg, base)
  if not who then return fail(base, "Unsigned messages cannot withdraw") end
  local row = staker(who, false)
  if not row or int(row.cooling, 0) <= 0 then return fail(base, "Nothing is cooling down") end
  if Now < int(row.releaseAt, 0) then
    return fail(base, "Locked until " .. asString(row.releaseAt))
  end
  local amount = int(row.cooling, 0)
  local paid = releaseDue(who)
  if not paid then return fail(base, "Nothing to withdraw") end
  return reply(base, { withdrawn = asString(amount), payout = paid.id, sent = paid.sent })
end

--- Re-emit a sent payout the token has not confirmed: `Payout` names one,
--- or with none, every one. Anyone may ask, and it moves nothing: stake is
--- only ever credited from a sequenced token (Credit-Notice), which applies
--- an X-Transfer-Sequence once and answers a repeat with a Debit-Notice that
--- clears the row. Each payout goes again at most once a RESEND_GAP, so no
--- absent recipient can hold every other staker's payout behind theirs.
local function resend(row, key)
  if row.sent == false then return false, "This payout is waiting for an earlier one" end
  if Now - int(row.resentAt, int(row.at, 0)) < RESEND_GAP then return false, "Resent recently; try again shortly" end
  row.resentAt = Now
  markState()
  emit(key, transferOut(row))
  return true
end

H["Resend-Payout"] = function(base, msg)
  local s = S()
  local id = tag(msg, "Payout")
  local p = s.probe
  -- The unanswered probe: the one resend allowed before the token is known,
  -- and the question it asks is whether a repeat is paid.
  local probed = 0
  if p and not p.answered and s.tokenProof ~= "refused" and (id == nil or id == p.id) then
    if Now - int(p.resentAt, int(p.at, 0)) < RESEND_GAP then
      if id ~= nil then return fail(base, "Resent recently; try again shortly") end
    else
      p.resentAt = Now
      markState()
      sendProbe(p, "probe-resend")
      probed = 1
      if id ~= nil then return reply(base, { payout = p.id, resent = true }) end
    end
  end
  if s.tokenProof ~= "proven" and s.tokenProof ~= "declared" then
    if id ~= nil then
      return fail(base, "The token is not known to apply X-Transfer-Sequence once: nothing through it is resent")
    end
    return reply(base, { resent = probed })
  end
  if id ~= nil then
    local row = S().payouts[id]
    if not row then return fail(base, "No such pending payout") end
    local sent, why = resend(row, "payout")
    if not sent then return fail(base, why) end
    return reply(base, { payout = row.id, resent = true })
  end
  local n = 0
  for _, row in pairs(S().payouts) do
    if resend(row, "payout-" .. row.id) then n = n + 1 end
  end
  return reply(base, { resent = n })
end

--- A staker takes back what is held for them while the token is not known
--- to apply X-Transfer-Sequence once (or is known not to). The stake under an
--- unanswered probe waits for its answer. Sent once, never resent.
H["Return-Stake"] = function(base, msg)
  local s = S()
  local who = actor(msg, base)
  if not who then return fail(base, "Unsigned messages cannot take stake back") end
  local keep, amount = {}, 0
  for _, h in ipairs(s.heldStakes) do
    if h.sender == who and not (h.probe and not (s.probe and s.probe.answered)) then
      amount = amount + int(h.amount, 0)
    else
      keep[#keep + 1] = h
    end
  end
  if amount <= 0 then return fail(base, "Nothing is held for you") end
  s.heldStakes = keep
  markState()
  Dirty.info = true
  local paid = payout(who, amount, "Return", function(id) return "return-" .. id end)
  return reply(base, { returned = asString(amount), payout = paid.id })
end

H["Propose"] = function(base, msg)
  local s, c = S(), S().config
  local who = actor(msg, base)
  if not who then return fail(base, "Unsigned messages cannot propose") end
  local row = staker(who, false)
  local active = row and int(row.active, 0) or 0
  local deposit = int(c.deposit, 0)
  -- With no threshold and no deposit a proposer must still be a staker.
  if active <= 0 then return fail(base, "Only stakers can propose") end
  local threshold = proposeThreshold()
  if active < threshold + deposit then
    return fail(base, "Proposing needs " .. asString(threshold + deposit)
      .. " staked (threshold " .. asString(threshold) .. " plus deposit "
      .. asString(deposit) .. "); you have " .. asString(active))
  end
  if #s.openIds >= c.maxActive then return fail(base, "Too many proposals are open") end
  if openBy(who) >= c.maxPerProposer then return fail(base, "You already have an open proposal") end
  local title = tag(msg, "Title")
  if type(title) ~= "string" or title == "" then return fail(base, "Title is required") end
  if #title > TITLE_MAX then return fail(base, "Title is longer than " .. TITLE_MAX .. " bytes") end
  local body = tag(msg, "Body") or msg.Data or msg.data or ""
  if type(body) ~= "string" then body = "" end
  if #body > BODY_MAX then return fail(base, "Body is longer than " .. BODY_MAX .. " bytes") end
  local link = tag(msg, "Link") or ""
  if type(link) ~= "string" or #link > LINK_MAX then
    return fail(base, "Link is longer than " .. LINK_MAX .. " bytes")
  end
  local action, actionProblem = readAction(msg, c.token, ownId(msg))
  if action == false then return fail(base, actionProblem) end
  -- The deposit leaves active stake: it carries no vote and cannot be unstaked
  -- until the proposal closes.
  takeStake(row, deposit)
  s.totalActive = s.totalActive - deposit
  s.totalDeposits = s.totalDeposits + deposit
  s.proposalSeq = s.proposalSeq + 1
  local p = {
    id = "p" .. asString(s.proposalSeq), proposer = who,
    title = title, body = body, link = link, status = "active",
    createdAt = Now, endsAt = Now + c.votingPeriod,
    snapshot = s.totalActive, quorum = shareCeil(s.totalActive, c.quorumBps),
    -- The rules this proposal is judged by, fixed now.
    passBps = c.passBps, vetoBps = c.vetoBps, deposit = deposit,
    slashRecipient = c.slashRecipient, rulesVersion = s.rulesVersion,
    yes = 0, no = 0, abstain = 0, veto = 0, voters = {}, voterCount = 0,
    exec = action, executed = action and false or nil,
  }
  s.proposals[p.id] = p
  s.openIds[#s.openIds + 1] = p.id
  -- The proposer's stake backs the proposal for as long as it is open.
  row.lockedUntil = math.max(int(row.lockedUntil, 0), p.endsAt)
  touch(who)
  Dirty.proposals = true
  return reply(base, { proposal = proposalView(p) })
end

local SIDES = { yes = "yes", no = "no", abstain = "abstain", nowithveto = "veto", veto = "veto" }

H["Vote"] = function(base, msg)
  local s = S()
  local who = actor(msg, base)
  if not who then return fail(base, "Unsigned messages cannot vote") end
  local p = s.proposals[tag(msg, "Proposal", "ProposalId") or ""]
  if not p then return fail(base, "No such proposal") end
  if p.status ~= "active" then return fail(base, "Voting on " .. p.id .. " has closed") end
  local side = SIDES[word(tag(msg, "Side", "Vote")) or ""]
  if not side then return fail(base, "Side must be Yes, No, NoWithVeto or Abstain") end
  if p.voters[who] then return fail(base, "You have already voted on " .. p.id) end
  local row = staker(who, false)
  if not row or int(row.active, 0) <= 0 then return fail(base, "Only active stake can vote") end
  local weight = weightOn(row, p)
  if weight <= 0 then return fail(base, "Stake credited after " .. p.id .. " opened cannot vote on it") end
  p.voters[who] = { side = side, weight = weight }
  p.voterCount = int(p.voterCount, 0) + 1
  p[side] = int(p[side], 0) + weight
  row.lockedUntil = math.max(int(row.lockedUntil, 0), p.endsAt)
  touch(who)
  Dirty.proposals = true
  return reply(base, { proposal = p.id, side = side, weight = asString(weight) })
end

--- The proposer withdraws a proposal nobody has voted on yet.
H["Cancel"] = function(base, msg)
  local s = S()
  local who = actor(msg, base)
  local p = s.proposals[tag(msg, "Proposal", "ProposalId") or ""]
  if not p then return fail(base, "No such proposal") end
  if p.proposer ~= who then return fail(base, "Only the proposer can cancel") end
  if p.status ~= "active" then return fail(base, p.id .. " is already closed") end
  if int(p.voterCount, 0) > 0 then return fail(base, "Votes have been cast; it runs to the end") end
  close(p, "cancelled")
  return reply(base, { proposal = p.id, status = "cancelled" })
end

--- Closing is automatic on every message; this is the message to send when
--- there is nothing else to say. A passed action goes out with whichever
--- message closes its proposal.
H["Finalize"] = function(base)
  return reply(base, { open = #S().openIds })
end

-- Admin -------------------------------------------------------------------------
--
-- The DAO is its own admin. A passed action addressed to this DAO arrives as a
-- scheduler-signed push from this DAO's id; nothing else may change the rules.

--- Limits a VOTE cannot cross, whatever the spawn chose: a low-turnout vote
--- must not be able to make the next vote instant, quorum-free or unwinnable
--- to leave. Only rules a SetRules names are checked.
local GOVERNED = {
  { "votingPeriod", "Voting-Period", DAY, nil },
  { "quorumBps", "Quorum-Bps", 500, nil },
  { "passBps", "Pass-Bps", 5000, nil },
  { "unstakeDelay", "Unstake-Delay", nil, 30 * DAY },
}

--- Change any rule in RULES, the name, or the slash recipient. Binds only
--- proposals opened afterwards. The token, ticker and denomination never change:
--- a new token would strand every stake.
H["Admin.SetRules"] = function(base, msg)
  if not fromSelf(msg, base) then return fail(base, "Not authorised") end
  for _, fixed in ipairs({ "Dao-Token", "Dao-Ticker", "Dao-Denomination", "Dao-Admin" }) do
    if tag(msg, fixed) ~= nil then return fail(base, fixed .. " cannot be changed by SetRules") end
  end
  local rules, named = readRules(function(name) return tag(msg, name) end, S().config)
  if not rules then return fail(base, named) end
  if named == 0 then return fail(base, "Name at least one rule to change") end
  for _, limit in ipairs(GOVERNED) do
    if tag(msg, limit[2]) ~= nil then
      local n = rules[limit[1]]
      if limit[3] and n < limit[3] then
        return fail(base, limit[2] .. " cannot be voted below " .. asString(limit[3]))
      end
      if limit[4] and n > limit[4] then
        return fail(base, limit[2] .. " cannot be voted above " .. asString(limit[4]))
      end
    end
  end
  applyRules(rules)
  return reply(base, { rulesVersion = S().rulesVersion, rules = infoView() })
end

--- The only verbs this DAO answers when it is the sender.
local SELF_VERBS = { [word("Admin.SetRules")] = true, info = true, finalize = true }

-- Chat ---------------------------------------------------------------------------

--- A chat room: `<dao>` is the DAO's own, `<dao>:p<id>` a kept proposal's.
--- The process id half is not compared -- the message is addressed to this
--- DAO -- so state and the published `chat` key use `dao` and `p<id>`.
local function chatRoom(raw)
  if type(raw) ~= "string" then return nil end
  local pid, rest = raw:match("^([A-Za-z0-9_-]+)(.*)$")
  if not validId(pid) then return nil end
  if rest == "" then return "dao" end
  local id = rest:match("^:(p%d+)$")
  if id and S().proposals[id] then return id end
  return nil
end

--- Chat is for wallets: a process delivery never posts.
local function chatter(msg, base)
  if msg["from-process"] or msg.FromProcess then return nil end
  local signed = provenSigner(msg)
  if not validId(signed) or signed == schedulerAddress(base) then return nil end
  return signed
end

--- Only wallets with active stake post or react: every line and reaction is
--- state every slot carries, so speaking costs having something at stake.
local function stakerOnly(who)
  local row = S().stakers[who]
  if row and int(row.active, 0) > 0 then return true end
  return nil, "Only stakers can chat"
end

local function chat(op)
  return function(base, msg)
    local ctx = { who = chatter(msg, base), now = Now, admin = "", room = chatRoom,
      may = stakerOnly, touch = function() Dirty.chat = true; markState() end }
    local value, why = op(S().chat, msg, ctx)
    if not value then return fail(base, why) end
    return reply(base, value)
  end
end

H["Post"] = chat(Chat.post)
H["React"] = chat(Chat.react)
-- No chat removal: the log is permanent, so moderation is the UI's to hide.

--- The revision of the last checkpoint this VM published. A forced checkpoint
--- of state that has not changed since is a no-op.
local LastCheckpoint = nil

--- A forced checkpoint encodes the whole state, so only the node that runs
--- this DAO -- its scheduler's own signature -- may ask for one (before it
--- moves or restarts the VM). Anyone else could make every second message
--- encode everything by changing a little state between two of them.
H["Checkpoint"] = function(base, msg)
  if not pushed(msg) and provenSigner(msg) ~= schedulerAddress(base) then
    return fail(base, "Only this DAO's scheduler can force a checkpoint")
  end
  local revision = S().revision
  if LastCheckpoint == revision and not Dirty.state then
    return reply(base, { checkpoint = false, revision = asString(revision) })
  end
  ForceCheckpoint = true
  return reply(base, { checkpoint = true, revision = asString(revision) })
end

-- The process --------------------------------------------------------------------

local RESOLVED = nil
local function resolveHandler(action)
  if not RESOLVED then
    RESOLVED = {}
    for name, handler in pairs(H) do RESOLVED[word(name)] = handler end
  end
  return RESOLVED[word(tostring(action or "")) or ""]
end

-- BEGIN target door (game/kernel/door.lua; copies checked by target-door.test.mjs)
function TargetRefusal(msg, req)
  local c = type(msg) == "table" and (msg.commitments or msg.Commitments) or nil
  if type(c) ~= "table" or next(c) == nil then return nil end
  local algs = { ["rsa-pss-sha512"] = true, ["rsa-pss-sha256"] = true, ["ed25519-sha512"] = true }
  local signatures, ids = {}, {}
  for id, s in pairs(c) do
    if type(s) == "table" and s.committer and algs[s.type or s.alg] then
      signatures[#signatures + 1] = s
      ids[#ids + 1] = id
    end
  end
  if #signatures == 0 then return "Refused: not signed" end
  local self = type(req) == "table" and req.process or nil
  if type(self) ~= "string" or #self ~= 43 then return "Refused: this process id is unknown" end
  if #signatures == 1 and ids[1] == self then return nil end
  local key, named = "target", msg.target == self
  if not named and type(msg["assign-to"]) == "string" then
    key = "assign-to"
    for part in msg["assign-to"]:gmatch("[^,]+") do
      if part == self then named = true end
    end
  end
  if not named then return "Refused: not signed for this process" end
  for _, s in ipairs(signatures) do
    local bound = false
    for _, k in pairs(type(s.committed) == "table" and s.committed or {}) do
      if k == key then bound = true end
    end
    if not bound then return "Refused: the signature does not commit " .. key end
  end
  return nil
end
-- END target door

function DaoCompute(base, req)
  base = type(base) == "table" and base or {}
  -- The door (game/kernel/door.lua): signed for THIS process, or refused.
  local refused = TargetRefusal((req and req.body) or {}, req)
  if refused then return fail(base, refused) end
  -- This slot's admission, before anything reads a push (admission.lua).
  HTAdmit.capture(req)
  local msg = (req and req.body) or {}
  Now = int((req and (req.timestamp or req.Timestamp)) or msg.Timestamp or msg.timestamp, 0)
  Touched, Dirty, ForceCheckpoint, Outbox = {}, {}, false, {}

  local restored, restoreProblem = restore(base)
  if not restored then return fail(base, restoreProblem) end
  local initial = base.daocommit == nil
  S()
  local configProblem = configure(base, req)

  -- A wallet's signed message counts once, near the time it was signed
  -- (fresh.lua). Pushes are their scheduler's word; the scheduler's own
  -- signature names nobody here.
  local stale = nil
  local signer = not pushed(msg) and provenSigner(msg) or nil
  if signer and signer ~= schedulerAddress(base) then
    local fresh, why = Fresh.accept(S().fresh, msg, Now)
    if fresh then markState() else stale = why end
  end

  local action = tag(msg, "Action") or "none"
  local handler = resolveHandler(action)
  local result
  if stale then
    result = fail(base, stale)
  elseif not handler then
    local names = {}
    for name in pairs(H) do names[#names + 1] = name end
    table.sort(names)
    result = fail(base, "unknown action '" .. tostring(action) .. "'. known: "
      .. table.concat(names, ", "))
  elseif configProblem and word(action) ~= "info" then
    result = fail(base, configProblem)
  elseif fromSelf(msg, base) and not SELF_VERBS[word(action) or ""] then
    result = fail(base, "This DAO acts on itself only to change its rules")
  else
    local ok, out = pcall(function()
      if not configProblem then sweep() end
      return handler(base, msg)
    end)
    result = ok and out or fail(base, tostring(out))
  end

  if next(Outbox) ~= nil then
    result.results = result.results or {}
    local outbox = result.results.outbox or {}
    for key, message in pairs(Outbox) do outbox[key] = message end
    result.results.outbox = outbox
  end

  local s = S()
  if Dirty.state then s.revision = s.revision + 1 end
  local checkpoint = initial or ForceCheckpoint
    or (Dirty.state and (Lua53bPatchMode ~= true or s.revision % CHECKPOINT_EVERY == 0))

  -- Published state. Few keys: info, the proposal list, chat, one key per
  -- staker touched this slot, and the checkpoint pair. NOT `info`: the node
  -- owns it.
  --
  -- Chat is ONE key, never a key per room: every slot pays ~2.6 us per
  -- published key (CLAUDE.md), and rooms are already bounded to 1 + the
  -- proposals kept (Max-Active-Proposals + CLOSED_KEPT), 50 lines each. A post
  -- rewrites the whole key, which costs bytes, and bytes are the cheap side.
  if initial or Dirty.info then result.daoinfo = encode(infoView()) end
  if initial or Dirty.proposals then result.proposals = encode(proposalsView()) end
  if initial or Dirty.chat then result.chat = encode(Chat.view(s.chat)) end
  for address in pairs(Touched) do
    result["stake-" .. address] = encode(stakeView(address))
  end
  if checkpoint then
    result.daostate = encode(s)
    LastCheckpoint = s.revision
  end
  if initial or Dirty.state or ForceCheckpoint then
    result.daocommit = encode({ revision = s.revision })
  end

  local _lua53b_collects_outside = true
  return result
end

compute = DaoCompute

Lua53bBootstrapBase = 
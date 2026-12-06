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

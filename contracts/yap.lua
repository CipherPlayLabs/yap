--- yap.lua -- the Yap launchpad: the on-chain directory of stake-dao/1 DAOs.
---
--- Anyone launches a DAO from the Yap site (a spawn of backend/native/dao.lua
--- with a throwaway key, an id starting with `Yap-Vanity-Prefix`) and then
--- sends `Register Dao=<id>`. This process reads that DAO's spawn message
--- itself with `ao.resolve` -- immutable, so every replay reads the same --
--- and lists it only when:
---   * its code is, byte for byte, the code of `Yap-Dao-Reference` plus one
---     `-- nonce:<id>` line (a node that has served `/<pid>/module/...` for
---     some code fails every later spawn of byte-identical code, so every
---     spawn carries a nonce, measured 2026-10-07);
---   * it is a plain process@1.0 on scheduler@1.0, run by `Yap-Dao-Device`,
---     on THIS process's scheduler, and routed nowhere else;
---   * its spawn message carries only the keys dao.lua reads, spelled the
---     way this file reads them: dao.lua matches definition tags with case
---     and separators folded, so an alias (`dao_token` beside `dao-token`)
---     would let it read a different value than the one listed here;
---   * its rules are ones dao.lua accepts, so a listed DAO is never one that
---     configured itself into a permanent problem.
--- Name, token, ticker and decimals in the directory come from that spawn
--- message, never from the Register message.
---
--- `Featured` is the owners' list: any DAO on this scheduler, registered or
--- not (the Paralith, RNG and Rugless DAOs are spawned by their own deploys).
---
--- Two equal owners (backend/native/gov.lua): the launch WALLET (the
--- spawner) and the Yap DAO (Gov.Set-Dao), believed only as a
--- scheduler-signed push from its own process id -- a passed proposal. Either
--- may Admin.Feature, Admin.Unfeature, Admin.Delist and Admin.Set-Reference,
--- and send the shared
--- gov.lua verbs (Gov.Set-Dao, Gov.Renounce-Wallet, Gov.Approve-Code,
--- Gov.Upgrade).
---
--- Definition tags (exact lowercase keys, read once):
---   Yap-Dao-Reference   the process whose code every registered DAO runs,
---                       until an owner's Admin.Set-Reference replaces it
---   Yap-Dao-Device      the DAOs' execution device        (optional, lua@5.3a)
---   Yap-Vanity-Prefix   every registered id starts with it, any case
---                       (optional, "yap"; "" accepts any id)
---
--- Published, a bounded key set: `yapinfo` (config, counts, the featured list
--- and Gov.info()), `daos-0` .. `daos-15` (the directory, bucketed by the
--- sum of the id's bytes mod 16) and `yapdelisted` (every id an owner ever
--- delisted, rewritten only by Admin.Delist). These keys ARE the state: a VM
--- that wakes without its globals rebuilds from them and refuses if they
--- disagree with `yapinfo`. NOT `info`: the node owns it (CLAUDE.md).
---
--- Luerl-safe: no goto, no table.move, every number narrowed through `int`.
--- Bundled after sha256.lua and gov.lua (`Gov`, `GovState`), json.lua and
--- jsonenc.lua (`encode`, `jsonObject`).

local json = require(".json")

local STANDARD = "yap-launchpad/1"
local BUCKETS = 16
--- The directory and the featured list are bounded where they are appended.
local MAX_DAOS = 4096
local FEATURED_MAX = 24
local NAME_MAX, TICKER_MAX, NOTE_MAX = 64, 32, 64
local BPS = 10000
local DAY = 24 * 3600 * 1000
local EXACT_LIMIT = 9007199254740992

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

-- Numbers and tags -----------------------------------------------------------------

local function int(v, default)
  if v == nil then return default end
  local n = tonumber(v)
  if n == nil then return default end
  return math.tointeger(n) or default
end

local function asString(n) return string.format("%d", int(n, 0)) end

local function word(value)
  if type(value) ~= "string" then return nil end
  local plain = string.gsub(string.lower(value), "[%-%_%s]", "")
  if plain == "" then return nil end
  return plain
end

--- A message tag by folded name. Two spellings with different values is none.
local function tag(msg, name)
  if type(msg) ~= "table" then return nil end
  local want, found = word(name), nil
  for key, value in pairs(msg) do
    if word(tostring(key)) == want and value ~= nil and value ~= "" then
      if found ~= nil and found ~= value then return nil end
      found = value
    end
  end
  return found
end

local function validId(v)
  return type(v) == "string" and #v == 43 and v:match("^[A-Za-z0-9_-]+$") ~= nil
end

--- Display text: 1..max bytes, no control characters.
local function text(value, max)
  return type(value) == "string" and #value >= 1 and #value <= max
    and not value:find("[%z\1-\31\127]")
end

--- A spawn tag's whole number, exactly: decimal digits only, in range.
local function wholeTag(raw, low, high)
  if type(raw) ~= "string" or not raw:match("^%d+$") or #raw > 16 then return nil end
  local n = math.tointeger(tonumber(raw))
  if n == nil or n < low or n > high then return nil end
  return n
end

-- Identity ---------------------------------------------------------------------------

local SIGNATURE_ALGS = { ["rsa-pss-sha512"] = true, ["rsa-pss-sha256"] = true, ["ed25519-sha512"] = true }

local function provenSigner(msg)
  local c = msg.commitments or msg.Commitments
  if type(c) ~= "table" then return nil end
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
  local found = base["scheduler-location"]
  if validId(found) then return found end
  local p = base.process
  if type(p) == "table" and validId(p["scheduler-location"]) then return p["scheduler-location"] end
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
--- A wallet acting: a real signature that is not our scheduler's (a push).
local function wallet(msg, base)
  if msg["from-process"] ~= nil then return nil end
  local signed = provenSigner(msg)
  if not validId(signed) or signed == schedulerAddress(base) then return nil end
  return signed
end

--- A definition tag by its exact lowercase key.
local function definitionTag(base, name)
  local p = base and base.process
  if type(p) ~= "table" then return nil end
  local value = p[string.lower(name)]
  if value == nil or value == "" then return nil end
  return value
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
-- State ------------------------------------------------------------------------------

local Dirty, Touched = {}, {}
local Now = 0
local SelfScheduler = nil

local function S()
  local s = YapState
  if type(s) ~= "table" then s = {}; YapState = s end
  s.revision = int(s.revision, 0)
  s.daos = type(s.daos) == "table" and s.daos or {}
  s.count = int(s.count, 0)
  s.next = int(s.next, 1)
  s.featured = type(s.featured) == "table" and s.featured or {}
  s.delisted = type(s.delisted) == "table" and s.delisted or {}
  s.delistedCount = int(s.delistedCount, 0)
  s.fresh = Fresh.book(s.fresh)
  return s
end

local function markState() Dirty.state = true; Dirty.info = true end

local function bucketOf(id)
  local sum = 0
  for i = 1, #id do sum = sum + string.byte(id, i) end
  return sum % BUCKETS
end

local function decodedTable(value)
  if type(value) == "table" then return value end
  if type(value) ~= "string" or value == "" or value:match("^%s*<") then return nil end
  local ok, decoded = pcall(json.decode, value)
  if not ok or type(decoded) ~= "table" then return nil end
  return decoded
end

--- The directory row, the one shape kept in state and published.
local function row(r)
  return {
    id = r.id, n = int(r.n, 0), name = r.name, token = r.token, ticker = r.ticker,
    denomination = int(r.denomination, 0), registrant = r.registrant, at = int(r.at, 0),
  }
end

--- A VM that wakes without its globals rebuilds from what it published.
--- `yapinfo` names the revision and how many DAOs the buckets must hold; a
--- disagreement refuses every message rather than run on a partial directory.
local function restore(base)
  local info = decodedTable(base and base.yapinfo)
  if not info then return true end
  local published = int(info.Revision, 0)
  if type(YapState) == "table" and int(YapState.revision, 0) >= published then return true end
  local daos, count, high = {}, 0, 0
  for b = 0, BUCKETS - 1 do
    local list = base["daos-" .. asString(b)]
    local rows = {}
    if list ~= nil then rows = decodedTable(list) end
    if type(rows) ~= "table" then return nil, "Directory bucket " .. asString(b) .. " is unreadable" end
    for _, r in ipairs(rows) do
      if type(r) ~= "table" or not validId(r.id) or bucketOf(r.id) ~= b or daos[r.id] then
        return nil, "Directory bucket " .. asString(b) .. " is malformed"
      end
      daos[r.id] = row(r)
      count = count + 1
      if daos[r.id].n > high then high = daos[r.id].n end
    end
  end
  if count ~= int(info.Daos, -1) then return nil, "Directory restore is incomplete" end
  -- A restore never un-delists: the list must hold exactly the count yapinfo
  -- names (0 before the list existed), or nothing runs.
  local delisted, delistedCount = {}, 0
  local list = {}
  if base.yapdelisted ~= nil then list = decodedTable(base.yapdelisted) end
  if type(list) ~= "table" then return nil, "The delisted list is unreadable" end
  for _, id in ipairs(list) do
    if not validId(id) or delisted[id] or daos[id] then return nil, "The delisted list is malformed" end
    delisted[id] = true
    delistedCount = delistedCount + 1
  end
  if delistedCount ~= int(info.Delisted, 0) then return nil, "The delisted list is incomplete" end
  local featured = {}
  for _, f in ipairs(type(info.Featured) == "table" and info.Featured or {}) do
    if type(f) == "table" and validId(f.dao) and text(f.name, NAME_MAX) then
      featured[#featured + 1] = { dao = f.dao, name = f.name }
    end
  end
  YapState = { revision = published, daos = daos, count = count,
    next = math.max(int(info.Next, 1), high + 1), featured = featured,
    delisted = delisted, delistedCount = delistedCount }
  Gov.restore(info, "Gov", true)
  return true
end

-- Configuration ---------------------------------------------------------------------

local function configure(base)
  local s = S()
  if s.configured then return nil end
  if s.problem then return s.problem end
  -- The published Reference wins over the definition's: it is the one an
  -- owner last set (Admin.Set-Reference), and a VM that wakes keeps it.
  local info = decodedTable(base and base.yapinfo)
  local published = type(info) == "table" and info.Reference or nil
  local c = {
    reference = validId(published) and published or definitionTag(base, "Yap-Dao-Reference"),
    device = tostring(definitionTag(base, "Yap-Dao-Device") or "lua@5.3a"),
    prefix = definitionTag(base, "Yap-Vanity-Prefix"),
  }
  if c.prefix == nil then
    local p = base and base.process
    c.prefix = (type(p) == "table" and p["yap-vanity-prefix"] == "") and "" or "yap"
  end
  local why
  if not validId(c.reference) then why = "Yap-Dao-Reference must be a 43-character process id"
  elseif not c.device:match("^[%w%-%.@]+$") or #c.device > 32 then why = "Yap-Dao-Device is not a device name"
  elseif #c.prefix > 8 or not c.prefix:match("^[A-Za-z0-9_-]*$") then
    why = "Yap-Vanity-Prefix is 0 to 8 id characters"
  end
  if why then s.problem = why; Dirty.info = true; return why end
  s.config = c
  s.configured = true
  Dirty.info = true
  return nil
end

-- Reading a spawn message -------------------------------------------------------------

local function canResolve() return type(ao) == "table" and type(ao.resolve) == "function" end

--- One field of a process's spawn message, read on-chain, or nil.
local function spawnField(pid, key)
  if not canResolve() then return nil end
  local ok, status, value = pcall(ao.resolve, "/" .. pid .. "/" .. key)
  if ok and status == "ok" and type(value) == "string" then return value end
  return nil
end

--- A process's Lua module, read where the node's Lua device reads it: `body`,
--- then `data`. An httpsig spawn carries the source as the module's body; an
--- ANS-104 spawn (one an explorer can open on Arweave) as its module item's data.
local function spawnCode(pid)
  return spawnField(pid, "module/body") or spawnField(pid, "module/data")
end

--- The canonical code, read once per VM. Immutable, so not state.
local ReferenceCode = {}
local function referenceCode(pid)
  if ReferenceCode[pid] == nil then
    local body = spawnCode(pid)
    ReferenceCode[pid] = body and (body:gsub("\n%-%- nonce:[A-Za-z0-9_-]+\n?$", "")) or nil
  end
  return ReferenceCode[pid]
end

--- Is `pid`'s code the reference's, plus exactly one nonce line?
local function runsReference(pid, reference)
  local want = referenceCode(reference)
  local body = spawnCode(pid)
  if not want or type(body) ~= "string" or #body <= #want then return false end
  if body:sub(1, #want) ~= want then return false end
  return body:sub(#want + 1):match("^\n%-%- nonce:[A-Za-z0-9_-]+\n?$") ~= nil
end

--- What dao.lua accepts for each rule (dao.lua RULES): the tag, its range, and
--- whether the definition must name it.
local RULES = {
  { "proposal-threshold", 0, EXACT_LIMIT - 1, false },
  { "proposal-deposit", 0, EXACT_LIMIT - 1, false },
  { "voting-period", 60 * 1000, 365 * DAY, true },
  { "quorum-bps", 0, BPS, true },
  { "pass-bps", 0, BPS - 1, true },
  { "veto-bps", 1, BPS, false },
  { "unstake-delay", 0, 365 * DAY, false },
  { "max-active-proposals", 1, 100, true },
  { "max-proposals-per-proposer", 1, 100, false },
}

--- Every key a DAO's spawn message may carry, spelled exactly. `data-protocol`,
--- `variant` and `app-name` are the labels an ANS-104 spawn carries for
--- explorers; they run nothing.
local SPAWN_KEYS = {
  ["device"] = true, ["type"] = true, ["scheduler-device"] = true, ["execution-device"] = true,
  ["scheduler-location"] = true, ["scheduler"] = true, ["authority"] = true,
  ["random-seed"] = true, ["module"] = true, ["name"] = true,
  ["data-protocol"] = true, ["variant"] = true, ["app-name"] = true,
  ["dao-name"] = true, ["dao-token"] = true, ["dao-ticker"] = true, ["dao-denomination"] = true,
  ["slash-recipient"] = true,
}
for _, rule in ipairs(RULES) do SPAWN_KEYS[rule[1]] = true end
local SPAWN_WORDS = {}
for key in pairs(SPAWN_KEYS) do SPAWN_WORDS[word(key)] = key end

--- Every key the spawn message carries, as a set (a nested message is listed
--- as `<key>+link`), or nil and why it carries one it must not.
local function spawnKeys(pid)
  if not canResolve() then return nil, "The DAO's spawn message cannot be listed" end
  local ok, status, value = pcall(ao.resolve, "/" .. pid .. "/keys")
  if not ok or status ~= "ok" or type(value) ~= "table" or next(value) == nil then
    return nil, "The DAO's spawn message cannot be listed"
  end
  local keys = {}
  for _, key in pairs(value) do
    if type(key) ~= "string" then return nil, "The DAO's spawn message cannot be listed" end
    key = key:gsub("%+link$", "")
    if not SPAWN_KEYS[key] then
      local canonical = SPAWN_WORDS[word(key) or ""]
      if canonical then return nil, "The DAO's spawn key " .. key .. " is not spelled " .. canonical end
      return nil, "The DAO's spawn message carries an unexpected key: " .. key
    end
    keys[key] = true
  end
  return keys
end

--- The keys `verify` reads as text. Each is absent from the spawn message or
--- a string: presence comes from the key listing, never from whether a value
--- happened to read as a string, so a list or a nested message under one of
--- these names is refused rather than read as "not there".
local TEXT_KEYS = {
  "scheduler-location", "scheduler", "device", "type", "scheduler-device", "execution-device",
  "dao-name", "dao-token", "dao-ticker", "dao-denomination", "slash-recipient",
}
for _, rule in ipairs(RULES) do TEXT_KEYS[#TEXT_KEYS + 1] = rule[1] end

--- The text fields of a spawn message by key, or nil and why one is not text.
local function spawnText(pid, keys)
  local fields = {}
  for _, key in ipairs(TEXT_KEYS) do
    if keys[key] then
      local ok, status, value = pcall(ao.resolve, "/" .. pid .. "/" .. key)
      if not ok or status ~= "ok" or type(value) ~= "string" then
        return nil, "The DAO's spawn key " .. key .. " is not text"
      end
      fields[key] = value
    end
  end
  return fields
end

--- The decimals a token's spawn message declares (`token-denomination`, read
--- exactly as products/rugless/contracts/token.lua reads it), or nil when it
--- declares none; false when it declares something that is not 0 to 18.
local function tokenDenomination(token)
  local ok, status, value = pcall(ao.resolve, "/" .. token .. "/token-denomination")
  if not ok or status ~= "ok" then return nil end
  return wholeTag(value, 0, 18) or false
end

--- The directory row a DAO's spawn message earns, or nil, why.
local function verify(dao)
  local c = S().config
  if not canResolve() then return nil, "This node cannot read spawn messages (no ao.resolve)" end
  if not validId(SelfScheduler) then return nil, "This process does not know its scheduler" end
  if not runsReference(dao, c.reference) then return nil, "The DAO is not the canonical stake-dao/1 code" end
  local keys, strange = spawnKeys(dao)
  if not keys then return nil, strange end
  local fields, notText = spawnText(dao, keys)
  if not fields then return nil, notText end
  local t = function(key) return fields[key] end
  -- A DAO believes `from-process` when its scheduler signs it: a scheduler the
  -- spawner chose could forge its token's Credit-Notices.
  if t("scheduler-location") ~= SelfScheduler then return nil, "The DAO is not scheduled by the launchpad's scheduler" end
  if keys["scheduler"] and t("scheduler") ~= SelfScheduler then return nil, "The DAO is routed to another scheduler" end
  if t("device") ~= "process@1.0" or t("type") ~= "Process" or t("scheduler-device") ~= "scheduler@1.0" then
    return nil, "The DAO is not a plain process@1.0 on scheduler@1.0"
  end
  if t("execution-device") ~= c.device then return nil, "The DAO does not run on " .. c.device end
  local name, token, ticker = t("dao-name"), t("dao-token"), t("dao-ticker") or ""
  if not text(name, NAME_MAX) then return nil, "Dao-Name must be 1 to 64 bytes of text" end
  if not validId(token) then return nil, "Dao-Token must be a 43-character process id" end
  if ticker ~= "" and not text(ticker, TICKER_MAX) then return nil, "Dao-Ticker must be at most 32 bytes of text" end
  local denomination = 0
  if t("dao-denomination") ~= nil then
    denomination = wholeTag(t("dao-denomination"), 0, 18)
    if not denomination then return nil, "Dao-Denomination must be 0 to 18" end
  end
  -- A token whose own spawn message declares its decimals must agree with the
  -- DAO's display decimals. A token that declares none (rune.lua keeps them in
  -- code) is checked by the site against its live tokeninfo instead.
  local declared = tokenDenomination(token)
  if declared == false or (declared ~= nil and declared ~= denomination) then
    return nil, "Dao-Denomination does not match the token's Token-Denomination"
  end
  local values = {}
  for _, rule in ipairs(RULES) do
    local raw = t(rule[1])
    if raw == nil then
      if rule[4] then return nil, "The DAO's definition must name " .. rule[1] end
    else
      values[rule[1]] = wholeTag(raw, rule[2], rule[3])
      if values[rule[1]] == nil then
        return nil, rule[1] .. " must be a whole number from " .. asString(rule[2]) .. " to " .. asString(rule[3])
      end
    end
  end
  if (values["max-proposals-per-proposer"] or 1) > values["max-active-proposals"] then
    return nil, "max-proposals-per-proposer cannot exceed max-active-proposals"
  end
  local slash = t("slash-recipient")
  if slash ~= nil and not validId(slash) then return nil, "Slash-Recipient must be a 43-character address" end
  return { name = name, token = token, ticker = ticker, denomination = denomination }
end

-- Views ----------------------------------------------------------------------------

local function bucketView(b)
  local out = {}
  for id, r in pairs(S().daos) do
    if bucketOf(id) == b then out[#out + 1] = row(r) end
  end
  table.sort(out, function(a, z) return a.n < z.n end)
  return out
end

local function infoView()
  local s = S()
  local c = s.config or {}
  local featured = {}
  for i, f in ipairs(s.featured) do featured[i] = { dao = f.dao, name = f.name } end
  return {
    Standard = STANDARD, Configured = s.configured == true, Problem = s.problem,
    Reference = c.reference, Device = c.device, VanityPrefix = c.prefix,
    Daos = s.count, Next = s.next, MaxDaos = MAX_DAOS, Buckets = BUCKETS, Delisted = s.delistedCount,
    Featured = featured, FeaturedMax = FEATURED_MAX,
    Revision = s.revision, Gov = Gov.info(),
  }
end

--- Every delisted id, sorted so a replay publishes the same bytes.
local function delistedView()
  local out = {}
  for id in pairs(S().delisted) do out[#out + 1] = id end
  table.sort(out)
  return out
end

local function reply(base, value)
  base.results = { output = { data = encode(value) } }
  return base
end

local function fail(base, message) return reply(base, { error = message }) end

-- Handlers -------------------------------------------------------------------------

local H = {}

H["Info"] = function(base) return reply(base, infoView()) end

--- List a launched DAO. Anyone signed; the spawn message decides.
H["Register"] = function(base, msg)
  local who = wallet(msg, base)
  if not who then return fail(base, "Register must be signed by a wallet") end
  local s = S()
  local dao = tag(msg, "Dao")
  if not validId(dao) then return fail(base, "Dao must be a 43-character process id") end
  local prefix = s.config.prefix
  if dao:sub(1, #prefix):lower() ~= prefix:lower() then
    return fail(base, "A Yap DAO id starts with " .. prefix)
  end
  if s.daos[dao] then return fail(base, "Already registered") end
  if s.delisted[dao] then return fail(base, "Delisted: this DAO cannot register again") end
  if dao == s.config.reference then return fail(base, "The reference process is not a DAO") end
  if s.count >= MAX_DAOS then return fail(base, "The directory is full") end
  local found, why = verify(dao)
  if not found then return fail(base, why) end
  local r = row({ id = dao, n = s.next, name = found.name, token = found.token, ticker = found.ticker,
    denomination = found.denomination, registrant = who, at = Now })
  s.daos[dao] = r
  s.count = s.count + 1
  s.next = s.next + 1
  Touched[bucketOf(dao)] = true
  markState()
  return reply(base, { Action = "Registered", Dao = dao, N = r.n, Name = r.name, Token = r.token,
    Ticker = r.ticker, Denomination = r.denomination })
end

local function owner(base, req)
  return Gov.isOwner(base, req)
end

local function featuredAt(dao)
  for i, f in ipairs(S().featured) do if f.dao == dao then return i end end
  return nil
end

--- Put a DAO on the featured list, or rename it there. Position = 1-based
--- place (optional; the end, or where it already is).
H["Admin.Feature"] = function(base, msg, req)
  if not owner(base, req) then return fail(base, "Not authorised") end
  local s = S()
  local dao = tag(msg, "Dao")
  if not validId(dao) then return fail(base, "Dao must be a 43-character process id") end
  local name = tag(msg, "Name") or (s.daos[dao] and s.daos[dao].name)
  if not text(name, NAME_MAX) then return fail(base, "Name must be 1 to 64 bytes of text") end
  local at = featuredAt(dao)
  if not at and #s.featured >= FEATURED_MAX then
    return fail(base, "The featured list holds " .. asString(FEATURED_MAX))
  end
  local list = {}
  for _, f in ipairs(s.featured) do if f.dao ~= dao then list[#list + 1] = f end end
  local position = tag(msg, "Position")
  local place = at or (#list + 1)
  if position ~= nil then
    place = wholeTag(position, 1, #list + 1)
    if not place then return fail(base, "Position must be 1 to " .. asString(#list + 1)) end
  end
  table.insert(list, math.min(place, #list + 1), { dao = dao, name = name })
  s.featured = list
  markState()
  return reply(base, { Action = "Featured", Dao = dao, Name = name, Position = featuredAt(dao),
    Featured = #s.featured })
end

H["Admin.Unfeature"] = function(base, msg, req)
  if not owner(base, req) then return fail(base, "Not authorised") end
  local s = S()
  local dao = tag(msg, "Dao")
  local at = validId(dao) and featuredAt(dao) or nil
  if not at then return fail(base, "Not featured") end
  table.remove(s.featured, at)
  markState()
  return reply(base, { Action = "Unfeatured", Dao = dao, Featured = #s.featured })
end

--- Take a DAO out of the directory (spam, a dead token), for good: its id is
--- recorded and Register refuses it from then on, so a delisted spammer pays
--- for a new spawn to take a slot again. The list grows only by owner action.
H["Admin.Delist"] = function(base, msg, req)
  if not owner(base, req) then return fail(base, "Not authorised") end
  local s = S()
  local dao = tag(msg, "Dao")
  if not validId(dao) or not s.daos[dao] then return fail(base, "Not registered") end
  s.daos[dao] = nil
  s.count = s.count - 1
  s.delisted[dao] = true
  s.delistedCount = s.delistedCount + 1
  Dirty.delisted = true
  Touched[bucketOf(dao)] = true
  local at = featuredAt(dao)
  if at then table.remove(s.featured, at) end
  markState()
  local reason = tag(msg, "Reason")
  return reply(base, { Action = "Delisted", Dao = dao, Daos = s.count,
    Reason = text(reason, NOTE_MAX) and reason or nil })
end

--- Point Register at a new reference (a redeploy of stake-dao/1). Only DAOs
--- registering from now on are checked against it; listed DAOs stay listed.
H["Admin.Set-Reference"] = function(base, msg, req)
  if not owner(base, req) then return fail(base, "Not authorised") end
  local s = S()
  local ref = tag(msg, "Reference")
  if not validId(ref) then return fail(base, "Reference must be a 43-character process id") end
  if s.daos[ref] or s.delisted[ref] then return fail(base, "A listed DAO cannot be the reference") end
  if not referenceCode(ref) then return fail(base, "The reference's code cannot be read") end
  local previous = s.config.reference
  s.config.reference = ref
  markState()
  return reply(base, { Action = "Reference-Set", Reference = ref, Previous = previous })
end

-- The process ----------------------------------------------------------------------

local RESOLVED = nil
local function resolveHandler(action)
  if not RESOLVED then
    RESOLVED = {}
    for name, handler in pairs(H) do RESOLVED[word(name)] = handler end
  end
  return RESOLVED[word(tostring(action or "")) or ""]
end

-- Any owner or code change republishes yapinfo. A global, not Dirty: after an
-- upgrade the new chunk's Dirty is not ours.
function Gov.changed() YapGovChanged = true end

function YapCompute(base, req)
  base = type(base) == "table" and base or {}
  local msg = (req and req.body) or {}
  local refused = TargetRefusal((req and req.body) or {}, req)
  if refused then return fail(base, refused) end
  -- This slot's admission, before anything reads a push (admission.lua).
  HTAdmit.capture(req)
  Now = int((req and req.timestamp) or msg.timestamp, 0)
  Dirty, Touched = {}, {}
  SelfScheduler = schedulerAddress(base)

  local restored, problem = restore(base)
  if not restored then return fail(base, problem) end
  local initial = base.yapinfo == nil
  S()
  local configProblem = configure(base)

  -- A wallet's signed message counts once, near the time it was signed
  -- (fresh.lua): Register, Admin.* and Gov.* alike, so an owner's old message
  -- posted again by anyone is spent. The book is VM heap, not published.
  local stale = nil
  if wallet(msg, base) then
    local fresh, why = Fresh.accept(S().fresh, msg, Now)
    if not fresh then stale = why end
  end

  local action = tag(msg, "Action") or "none"
  local handler = resolveHandler(action)
  local result
  YapGovChanged = false
  if stale then
    result = fail(base, stale)
  -- Gov.* (gov.lua): outside pcall, an upgrade runs a chunk.
  elseif not handler and Gov.handle(base, req) then
    result = base
    if YapGovChanged then markState() end
  elseif not handler then
    result = fail(base, "unknown action '" .. tostring(action) .. "'")
  elseif configProblem and word(action) ~= "info" then
    result = fail(base, configProblem)
  else
    local ok, out = pcall(function() return handler(base, msg, req) end)
    result = ok and out or fail(base, tostring(out))
  end

  local s = S()
  if Dirty.state then s.revision = s.revision + 1 end
  if initial or Dirty.info then result.yapinfo = encode(infoView()) end
  for b = 0, BUCKETS - 1 do
    if initial or Touched[b] then result["daos-" .. asString(b)] = encode(bucketView(b)) end
  end
  if initial or Dirty.delisted then result.yapdelisted = encode(delistedView()) end
  collectgarbage("collect")
  return result
end

compute = YapCompute

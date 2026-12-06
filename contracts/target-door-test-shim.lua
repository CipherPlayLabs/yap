--- target-door-test-shim.lua -- the suites sign every message, for the
--- process they drive.
--- Test-only. Never include this in a deployed module. Load it AFTER the
--- contract source(s) and before the suite.
---
--- Identity comes from a real signature commitment and nothing else
--- (CLAUDE.md): no contract reads `Address`, `From` or an unsigned
--- `from-process` as anybody. The suites build their messages by hand, so this
--- does for them what a wallet and a scheduler do for a real message, just
--- ahead of the real door:
---
---   * a body with NO `commitments` field is signed for its intended sender:
---     a `from-process` body is a push, signed by this process's scheduler
---     (the base's `scheduler-location`, or `TestSchedulerId`, set on the base
---     for that one compute and removed after); otherwise `Address`, then
---     `From`, signs as a wallet (rsa-pss-sha512, under `alg`). A body naming
---     none of them stays unsigned and identifies nobody.
---   * `commitments = {}` is a message the suite means to send unsigned, and
---     is left exactly as written.
---   * a signed body that does not state its own `committed` list commits
---     `target`, set to this process when the body names none, and the request
---     is the assignment for `TestProcessId`.
---
--- A test that pins the door states `committed` and/or `target` (or the
--- request's `process`), and this leaves all of them exactly as written; such
--- a request is for `TestProcessId` unless it names its own `process`. The
--- door itself and every identity rule then run unchanged.
---
--- And it does what the scheduler's admission door does for a LOCAL push
--- (docs/FOREIGN_SCHEDULERS.md): a body whose only real signer is this
--- process's own scheduler, whose `from-*` stamps agree, and whose
--- `from-scheduler` (if any) is ours, is admitted `local` -- the seven
--- `admit-*` keys are written onto the request, beside the body. The stamps a
--- live deliverer always writes (`from-slot`, `from-outbox-key`, `from-entry`)
--- are filled in first when the suite left them out. A request that already
--- carries any `admit-*` key is the suite pinning the admission (a trusted or
--- verified foreign push, a forgery) and is left exactly as written; nothing
--- else is ever admitted.
---
--- So the contract suites prove the contracts' rule against THIS stand-in,
--- which is laxer than the real door: the real one admits only when a signer
--- is a policy scheduler that the sender's definition names, and the body is
--- for this process. The door itself is proven by the HyperBEAM eunit
--- (dev_scheduler_admission, dev_scheduler_follower).

TestProcessId = TestProcessId or ("TESTPROCESS" .. string.rep("p", 32))
TestSchedulerId = TestSchedulerId or ("TESTSCHEDULER" .. string.rep("s", 30))

local function testShimScheduler(base)
  if type(base) ~= "table" then return nil end
  local found = base["scheduler-location"] or base.SchedulerLocation or base.scheduler_location
  if type(found) == "string" and #found == 43 then return found end
  local p = base.process or base.Process
  if type(p) == "table" then
    found = p["scheduler-location"] or p.SchedulerLocation or p.scheduler_location
    if type(found) == "string" and #found == 43 then return found end
  end
  return nil
end

local function testShimFromProcess(msg)
  return type(msg) == "table" and (msg["from-process"] or msg.FromProcess) or nil
end

--- The intended sender's signature, for a body with no commitments field.
local function testShimSign(msg)
  if type(msg) ~= "table" or msg.commitments ~= nil or msg.Commitments ~= nil then return end
  local committer
  if testShimFromProcess(msg) then
    committer = testShimScheduler(TargetDoorTestBase) or TestSchedulerId
  else
    committer = msg.Address or msg.From
  end
  if type(committer) ~= "string" or committer == "" then return end
  msg.commitments = { harness = { alg = "rsa-pss-sha512", committer = committer } }
end

--- What a real wallet client adds to a message it signs, for an unstamped
--- wallet-signed body: `Signed-At` (the assignment time, when the suite named
--- none), and a signature id derived from what is signed, as a real one is:
--- two different messages have different ids, the same message has the same
--- one (fresh.lua; and a contract that seeds randomness from the signature
--- sees the same seed for the same message). An id the suite gave as 43
--- characters, or one this already derived, is left alone.
local function testShimWallet(msg, req)
  if type(msg) ~= "table" or testShimFromProcess(msg) ~= nil then return end
  local c = msg.commitments or msg.Commitments
  if type(c) ~= "table" then return end
  local named = false
  for k in pairs(msg) do
    if type(k) == "string" and (k:lower():gsub("[-_]", "")) == "signedat" then named = true end
  end
  local at = type(req) == "table" and (req.timestamp or req.Timestamp) or nil
  if not named and at ~= nil then msg["signed-at"] = string.format("%d", math.tointeger(tonumber(at)) or 0) end
  local rekeyed = {}
  for id, s in pairs(c) do
    local alg = type(s) == "table" and (s.type or s.alg) or nil
    if type(id) == "string" and #id ~= 43 and id:sub(1, 4) ~= "sig:" and (alg == "rsa-pss-sha512"
        or alg == "rsa-pss-sha256" or alg == "ed25519-sha512") then
      rekeyed[#rekeyed + 1] = id
    end
  end
  if #rekeyed == 0 then return end
  table.sort(rekeyed)
  local keys = {}
  for k, v in pairs(msg) do
    if type(k) == "string" and k ~= "commitments" and k ~= "Commitments" and type(v) ~= "table" then
      keys[#keys + 1] = k
    end
  end
  table.sort(keys)
  local parts = { "for=" .. tostring(type(req) == "table" and req.process or "") }
  for _, k in ipairs(keys) do parts[#parts + 1] = k .. "=" .. tostring(msg[k]) end
  local content = table.concat(parts, "&")
  for _, id in ipairs(rekeyed) do
    local s = c[id]
    c[id] = nil
    c["sig:" .. tostring(s.committer) .. "|" .. id .. "|" .. content] = s
  end
end

TestShimDeliveries = TestShimDeliveries or 0

--- The scheduler's door for a local push, on a request the suite built bare.
--- Global so a harness that drives a process in a sandbox of its own (the
--- cross-shard lobby) can play the same door for it.
function TestShimAdmit(req, own)
  if type(req) ~= "table" or type(req.body) ~= "table" or type(own) ~= "string" then return end
  for k in pairs(req) do
    if type(k) == "string" and k:sub(1, 6) == "admit-" then return end
  end
  local body = req.body
  local stamps, clash = {}, false
  for k, v in pairs(body) do
    if type(k) == "string" and v ~= nil and v ~= "" then
      local n = (k:lower():gsub("[-_]", ""))
      if n ~= "from" and n:sub(1, 4) == "from" then
        if stamps[n] ~= nil and stamps[n] ~= v then clash = true end
        stamps[n] = v
      end
    end
  end
  if clash or stamps.fromprocess == nil then return end
  if stamps.fromscheduler ~= nil and stamps.fromscheduler ~= own then return end
  local signer = nil
  for _, c in pairs(type(body.commitments) == "table" and body.commitments or {}) do
    local alg = type(c) == "table" and (c.type or c.alg) or nil
    if alg == "rsa-pss-sha512" or alg == "rsa-pss-sha256" then
      if signer ~= nil and signer ~= c.committer then return end
      signer = c.committer
    end
  end
  if signer ~= own then return end
  if stamps.fromslot == nil or stamps.fromentry == nil or stamps.fromoutboxkey == nil then
    TestShimDeliveries = TestShimDeliveries + 1
    local n = string.format("%d", TestShimDeliveries)
    if stamps.fromslot == nil then body["from-slot"] = n; stamps.fromslot = n end
    if stamps.fromoutboxkey == nil then body["from-outbox-key"] = "1"; stamps.fromoutboxkey = "1" end
    if stamps.fromentry == nil then
      local entry = "SHIMENTRY" .. n
      entry = entry .. string.rep("e", 43 - #entry)
      body["from-entry"] = entry; stamps.fromentry = entry
    end
  end
  req["admit-process"] = stamps.fromprocess
  req["admit-slot"] = stamps.fromslot
  req["admit-outbox-key"] = stamps.fromoutboxkey
  req["admit-entry"] = stamps.fromentry
  req["admit-scheduler"] = own
  req["admit-policy"] = "local"
  req["admit-policy-epoch"] = "1"
end

TargetDoorTestWrapped = TargetDoorTestWrapped or {}
assert(type(TargetRefusal) == "function", "target-door-test-shim: no TargetRefusal loaded")
if not TargetDoorTestWrapped[TargetRefusal] then
  local realDoor = TargetRefusal
  local function wrapped(msg, req)
    testShimSign(msg)
    local c = type(msg) == "table" and (msg.commitments or msg.Commitments) or nil
    local stated = false
    for _, s in pairs(type(c) == "table" and c or {}) do
      if type(s) == "table" and s.committed ~= nil then stated = true end
    end
    if type(req) == "table" and req.process == nil then
      -- A suite that names a body's target (a DAO's SELF, a simulated
      -- network's recipient) is driving that process.
      req.process = (not stated and type(msg) == "table" and msg.target) or TestProcessId
    end
    if type(c) == "table" and type(req) == "table" and not stated then
      for _, s in pairs(c) do
        if type(s) == "table" then s.committed = { "target" } end
      end
      if msg.target == nil then msg.target = req.process end
    end
    return realDoor(msg, req)
  end
  TargetDoorTestWrapped[wrapped] = true
  TargetRefusal = wrapped
end

--- Each contract entry point: remember the base (whose scheduler signs a
--- push), and give a base that names no scheduler `TestSchedulerId` for the
--- one compute that delivers an unsigned push, so the published state is
--- exactly what it would have been.
for _, name in ipairs({ "compute", "PairCompute", "VaultCompute", "DaoCompute", "RankingCompute",
  "TokenCompute", "RuglessCompute", "YapCompute" }) do
  local real = _G[name]
  if type(real) == "function" and not TargetDoorTestWrapped[real] then
    local function entry(base, req, ...)
      if type(base) ~= "table" or type(req) ~= "table" then return real(base, req, ...) end
      local body = req.body
      local inject = type(body) == "table" and body.commitments == nil and body.Commitments == nil
        and testShimFromProcess(body) ~= nil and testShimScheduler(base) == nil
      local saved = TargetDoorTestBase
      TargetDoorTestBase = base
      if inject then base["scheduler-location"] = TestSchedulerId end
      testShimSign(body)
      testShimWallet(body, req)
      TestShimAdmit(req, testShimScheduler(base))
      -- NOT under pcall. A contract's compute ends in collectgarbage("collect"),
      -- and on Luerl a collect inside a pcall frame corrupts the state pcall
      -- restores and kills the VM: every live ~lua@5.3a suite through this shim
      -- answered 500 before its first reply. An error here ends the suite
      -- anyway, so there is nothing to restore after one.
      local out = table.pack(real(base, req, ...))
      if inject then
        base["scheduler-location"] = nil
        if type(out[1]) == "table" then out[1]["scheduler-location"] = nil end
      end
      TargetDoorTestBase = saved
      return table.unpack(out, 1, out.n)
    end
    TargetDoorTestWrapped[entry] = true
    _G[name] = entry
  end
end

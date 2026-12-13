--- yap_test.lua -- the Yap launchpad, driven the way a node drives it.
---
--- Wallet messages carry a real signature commitment that commits `target`;
--- process deliveries are scheduler-signed with `from-process` and lowercased
--- tags. Every DAO is a fake whose spawn message is served through a stub
--- `ao.resolve`, exactly the paths yap.lua reads. Numbers are asserted on the
--- RAW reply and published text: aos's json floats them.

function yaptest()
  local out = {}
  local passed, failed = 0, 0
  local function ok(label, cond, extra)
    if cond then passed = passed + 1 else failed = failed + 1 end
    out[#out + 1] = (cond and "PASS  " or "FAIL  ") .. label ..
      (extra ~= nil and ("  <- " .. tostring(extra)) or "")
  end
  local function has(haystack, needle)
    return type(haystack) == "string" and string.find(haystack, needle, 1, true) ~= nil
  end

  local json = require(".json")
  local function pid43(s) return (s .. string.rep("x", 43)):sub(1, 43) end
  local SCHED = pid43("SCHEDuler")
  local OTHERSCHED = pid43("OTHERsched")
  local ADMIN = pid43("ADMIN")
  local ALICE = pid43("ALICE")
  local BOB = pid43("BOB")
  local PAD = pid43("yapPAD")
  local REF = pid43("yapREF")
  local TOKEN = pid43("TOKEN")
  local YAPDAO = pid43("yapDAO")
  local FROG = pid43("YaPFROG")
  local OUTSIDER = pid43("OUTSIDER")
  local RNGDAO = pid43("RNGDAO")
  local DAOCODE = "-- the canonical stake-dao/1 module\nfunction compute() end"
  local nonces = 0
  local function withNonce(code) nonces = nonces + 1; return code .. "\n-- nonce:n" .. nonces .. "\n" end
  local function id(prefix)
    nonces = nonces + 1
    local s = prefix .. "x" .. tostring(nonces)
    return s .. string.rep("q", 43 - #s)
  end

  -- Fake processes: a spawn message (definition), its module and device. ------
  local procs = {}
  procs[REF] = { module = withNonce(DAOCODE), definition = { ["execution-device"] = "lua@5.3a" } }
  local function dao(pid, overrides)
    local d = {
      device = "process@1.0", type = "Process", ["scheduler-device"] = "scheduler@1.0",
      ["execution-device"] = "lua@5.3a", ["scheduler-location"] = SCHED,
      authority = { pid, SCHED }, ["random-seed"] = "7", name = "Frog DAO",
      ["dao-name"] = "Frog DAO", ["dao-token"] = TOKEN, ["dao-ticker"] = "FROG",
      ["dao-denomination"] = "6", ["proposal-threshold"] = "0", ["proposal-deposit"] = "0",
      ["voting-period"] = "604800000", ["quorum-bps"] = "1000", ["pass-bps"] = "5000",
      ["unstake-delay"] = "1209600000", ["max-active-proposals"] = "20",
    }
    local module, ans104 = withNonce(DAOCODE), false
    for k, v in pairs(overrides or {}) do
      -- `ans104`: spawned as an ANS-104 item, its code the module item's data.
      if k == "module" then module = v elseif k == "ans104" then ans104 = v else d[k] = v or nil end
    end
    procs[pid] = { module = module, definition = d, ans104 = ans104 }
    return pid
  end

  local savedAo = ao
  ao = { resolve = function(path)
    local pid, key = string.match(path, "^/([^/]+)/(.+)$")
    local p = pid and procs[pid]
    if not p then return "error", "not_found" end
    if key == "module/body" or key == "module/data" then
      if key ~= (p.ans104 and "module/data" or "module/body") then return "error", "not_found" end
      return "ok", p.module
    end
    -- message@1.0's `keys`: every key but the commitments; a nested message
    -- is listed as its cache link.
    if key == "keys" then
      local list = { "module+link" }
      for k in pairs(p.definition) do list[#list + 1] = k end
      return "ok", list
    end
    if p.definition[key] ~= nil then return "ok", p.definition[key] end
    return "error", "not_found"
  end }

  -- The launchpad ------------------------------------------------------------
  local FRESHGOV = function()
    return { dao = "", wallet = true, approved = "", code = { sha = "", version = 0 } }
  end
  local pads = {}
  local function spawnPad(pid, tags)
    local d = { commitments = { s = { committer = ADMIN, alg = "rsa-pss-sha512" } }, ["scheduler-location"] = SCHED }
    for k, v in pairs(tags) do d[k] = v end
    pads[pid] = { base = { process = d, ["scheduler-location"] = SCHED }, gov = FRESHGOV() }
    return pads[pid]
  end
  --- The scheduler's admission door for a local push (docs/FOREIGN_SCHEDULERS.md):
  --- a body whose only real signer is SCHED, its from-* stamps agreeing and
  --- naming no other scheduler, is admitted onto the request. The stamps a
  --- live deliverer writes are filled in when the test left them out.
  local deliveries = 0
  local function door(req)
    local body, stamps, clash, signer = req.body, {}, false, nil
    for k, v in pairs(body) do
      local n = type(k) == "string" and (k:lower():gsub("[-_]", "")) or ""
      if n ~= "from" and n:sub(1, 4) == "from" and v ~= "" then
        if stamps[n] ~= nil and stamps[n] ~= v then clash = true end
        stamps[n] = v
      end
    end
    for _, c in pairs(type(body.commitments) == "table" and body.commitments or {}) do
      if (c.type or c.alg) == "rsa-pss-sha512" then
        if signer ~= nil and signer ~= c.committer then clash = true end
        signer = c.committer
      end
    end
    if clash or signer ~= SCHED or stamps.fromprocess == nil
      or (stamps.fromscheduler ~= nil and stamps.fromscheduler ~= SCHED) then return req end
    deliveries = deliveries + 1
    local n = string.format("%d", deliveries)
    body["from-slot"] = stamps.fromslot or n
    body["from-outbox-key"] = stamps.fromoutboxkey or "1"
    body["from-entry"] = stamps.fromentry or ("ENTRY" .. n .. string.rep("e", 38 - #n))
    req["admit-process"], req["admit-slot"], req["admit-entry"] = stamps.fromprocess, body["from-slot"], body["from-entry"]
    req["admit-outbox-key"], req["admit-scheduler"], req["admit-policy"] = body["from-outbox-key"], SCHED, "local"
    req["admit-policy-epoch"] = "1"
    return req
  end
  local clock = 1700000000000
  local function run(pid, body)
    local p = pads[pid]
    clock = clock + 1000
    YapState, GovState = p.state, p.gov
    local res = compute(p.base, door({ body = body, timestamp = clock, process = pid }))
    p.state, p.gov = YapState, GovState
    local data = res and res.results and res.results.output and res.results.output.data
    local okd, value = pcall(json.decode, data or "null")
    return okd and value or nil, data
  end
  --- A wallet's message as a real client signs it: an id of its own, and
  --- `Signed-At` for the slot it is about to land in (fresh.lua).
  local signatures = 0
  local function signed(who, tags, target)
    signatures = signatures + 1
    local id = "c" .. string.format("%d", signatures)
    local body = { commitments = { [id] = { committer = who, alg = "rsa-pss-sha512", committed = { "target" } } },
      target = target or PAD, ["signed-at"] = string.format("%d", clock + 1000) }
    for k, v in pairs(tags) do body[k] = v end
    return body
  end
  local function send(who, tags, pid) return run(pid or PAD, signed(who, tags, pid)) end
  local function push(from, tags, pid)
    local body = signed(SCHED, {}, pid)
    body["from-process"] = from
    for k, v in pairs(tags) do body[string.lower(k)] = v end
    return run(pid or PAD, body)
  end
  local function errOf(r) return type(r) == "table" and r.error or nil end
  local function pub(key, pid) return pads[pid or PAD].base[key] end
  local function bucketOf(pid)
    local sum = 0
    for i = 1, #pid do sum = sum + string.byte(pid, i) end
    return sum % 16
  end
  local function bucket(pid) return pub("daos-" .. string.format("%d", bucketOf(pid))) end

  -- Spawn ------------------------------------------------------------------------
  spawnPad(PAD, { ["yap-dao-reference"] = REF })
  local r, raw = send(ALICE, { Action = "Info" })
  ok("Info answers with the standard", has(raw, '"Standard":"yap-launchpad/1"'), raw)
  ok("the first slot publishes yapinfo with integer counts",
    has(pub("yapinfo"), '"Daos":0') and has(pub("yapinfo"), '"Next":1') and has(pub("yapinfo"), '"Revision":0'),
    pub("yapinfo"))
  ok("the first slot configures from the definition",
    has(pub("yapinfo"), '"Configured":true') and has(pub("yapinfo"), '"Reference":"' .. REF .. '"')
    and has(pub("yapinfo"), '"Device":"lua@5.3a"') and has(pub("yapinfo"), '"VanityPrefix":"yap"'),
    pub("yapinfo"))
  local all16 = true
  for b = 0, 15 do if pub("daos-" .. b) ~= "[]" then all16 = false end end
  ok("all 16 directory buckets publish as empty JSON arrays", all16, pub("daos-0"))
  ok("the info key is never `info` (the node owns it)", pub("info") == nil)
  ok("Info publishes Gov owners: the wallet, no DAO",
    has(pub("yapinfo"), '"wallet":true') and has(pub("yapinfo"), '"dao":""'), pub("yapinfo"))

  -- A misconfigured launchpad refuses everything but Info, forever.
  local BADPAD = id("yapBAD")
  spawnPad(BADPAD, { ["yap-dao-reference"] = "short" })
  r, raw = send(ALICE, { Action = "Info" }, BADPAD)
  ok("a bad reference is a published Problem",
    has(pub("yapinfo", BADPAD), '"Problem":"Yap-Dao-Reference must be a 43-character process id"')
    and has(pub("yapinfo", BADPAD), '"Configured":false'), pub("yapinfo", BADPAD))
  r = send(ALICE, { Action = "Register", Dao = dao(id("yap")) }, BADPAD)
  ok("a misconfigured launchpad refuses Register with its problem",
    errOf(r) == "Yap-Dao-Reference must be a 43-character process id", errOf(r))
  local BADPAD2 = id("yapBAD")
  spawnPad(BADPAD2, { ["yap-dao-reference"] = REF, ["yap-vanity-prefix"] = "toolongprefix" })
  send(ALICE, { Action = "Info" }, BADPAD2)
  ok("a vanity prefix over 8 characters is a Problem",
    has(pub("yapinfo", BADPAD2), "Yap-Vanity-Prefix is 0 to 8 id characters"), pub("yapinfo", BADPAD2))
  local BADPAD3 = id("yapBAD")
  spawnPad(BADPAD3, { ["yap-dao-reference"] = REF, ["yap-dao-device"] = "lua@5.3a\n" })
  send(ALICE, { Action = "Info" }, BADPAD3)
  ok("a device name with a newline is a Problem",
    has(pub("yapinfo", BADPAD3), "Yap-Dao-Device is not a device name"), pub("yapinfo", BADPAD3))
  -- Definition keys are exact: an alias configures nothing.
  local BADPAD4 = id("yapBAD")
  spawnPad(BADPAD4, { ["yap_dao_reference"] = REF })
  send(ALICE, { Action = "Info" }, BADPAD4)
  ok("an aliased definition key (yap_dao_reference) is not read",
    has(pub("yapinfo", BADPAD4), '"Configured":false'), pub("yapinfo", BADPAD4))

  -- Register: the YAP DAO is the first DAO the launchpad lists ----------------------
  dao(YAPDAO, { ["dao-name"] = "Yap DAO", name = "Yap DAO", ["dao-ticker"] = "YAP" })
  r, raw = send(ADMIN, { Action = "Register", Dao = YAPDAO, Name = "Spoofed name", Token = OUTSIDER })
  ok("the Yap DAO registers as number 1", has(raw, '"N":1') and has(raw, '"Action":"Registered"'), raw)
  ok("Register reports the spawn message's name, token and decimals, not the message's tags",
    has(raw, '"Name":"Yap DAO"') and has(raw, '"Token":"' .. TOKEN .. '"') and has(raw, '"Denomination":6')
    and not has(raw, "Spoofed"), raw)
  ok("the row lands in its bucket with integer fields",
    has(bucket(YAPDAO), '"id":"' .. YAPDAO .. '"') and has(bucket(YAPDAO), '"n":1')
    and has(bucket(YAPDAO), '"denomination":6') and has(bucket(YAPDAO), '"registrant":"' .. ADMIN .. '"')
    and has(bucket(YAPDAO), '"at":' .. string.format("%d", clock)) and not has(bucket(YAPDAO), ".0"),
    bucket(YAPDAO))
  ok("yapinfo counts it", has(pub("yapinfo"), '"Daos":1') and has(pub("yapinfo"), '"Next":2')
    and has(pub("yapinfo"), '"Revision":1'), pub("yapinfo"))

  dao(FROG)
  r, raw = send(ALICE, { action = "register", dao = FROG })
  ok("folded tag names register (action/dao lowercase); the prefix is any case",
    has(raw, '"N":2'), raw)
  ok("a second registration of the same DAO is refused",
    errOf(send(BOB, { Action = "Register", Dao = FROG })) == "Already registered")

  -- Register: identity and the door ---------------------------------------------
  local D = dao(id("yap"))
  r = run(PAD, { Action = "Register", Dao = D })
  ok("an unsigned Register is refused", errOf(r) == "Register must be signed by a wallet", errOf(r))
  r = run(PAD, { commitments = { h = { committer = ALICE, alg = "hmac-sha256", committed = { "target" } } },
    target = PAD, Action = "Register", Dao = D })
  ok("an hmac commitment is no signature", errOf(r) == "Refused: not signed", errOf(r))
  r = run(PAD, { commitments = { h = { committer = ALICE, type = "rsa-pss-sha512", committed = { "target" } } },
    target = PAD, Action = "Register", Dao = D, ["signed-at"] = string.format("%d", clock + 1000) })
  ok("a node's commitment spelled `type` (no `alg`) is a real signature", not errOf(r), errOf(r))
  D = dao(id("yap"))
  r = push(OUTSIDER, { Action = "Register", Dao = D })
  ok("a process push cannot register", errOf(r) == "Register must be signed by a wallet", errOf(r))
  r = run(PAD, signed(ALICE, { Action = "Register", Dao = D, ["from-process"] = OUTSIDER }))
  ok("a wallet that claims from-process is not a wallet action", errOf(r) == "Register must be signed by a wallet", errOf(r))
  r = run(PAD, signed(ALICE, { Action = "Register", Dao = D }, OUTSIDER))
  ok("a message signed for another process is refused at the door",
    errOf(r) == "Refused: not signed for this process", errOf(r))
  r = run(PAD, { commitments = { c = { committer = ALICE, alg = "rsa-pss-sha512", committed = {} } },
    target = PAD, Action = "Register", Dao = D })
  ok("a signature that does not commit target is refused",
    errOf(r) == "Refused: the signature does not commit target", errOf(r))
  r = run(PAD, { commitments = { a = { committer = ALICE, alg = "rsa-pss-sha512", committed = { "target" } },
    b = { committer = BOB, alg = "rsa-pss-sha512", committed = { "target" } } }, target = PAD,
    Action = "Register", Dao = D })
  ok("two different signers name nobody", errOf(r) == "Register must be signed by a wallet", errOf(r))

  -- Register: the id ------------------------------------------------------------------
  ok("a short Dao is refused", errOf(send(ALICE, { Action = "Register", Dao = "yapshort" }))
    == "Dao must be a 43-character process id")
  ok("two spellings of Dao with different values are refused",
    errOf(send(ALICE, { Action = "Register", Dao = D, dao = FROG })) == "Dao must be a 43-character process id")
  local NOPREFIX = dao(id("abc"))
  ok("an id without the yap prefix is refused",
    errOf(send(ALICE, { Action = "Register", Dao = NOPREFIX })) == "A Yap DAO id starts with yap")
  r = send(ALICE, { Action = "Register", Dao = REF })
  ok("the reference process itself is never listed", errOf(r) == "The reference process is not a DAO", errOf(r))
  r = send(ALICE, { Action = "Register", Dao = id("yap") })
  ok("an id with no spawn message is refused",
    errOf(r) == "The DAO is not the canonical stake-dao/1 code", errOf(r))

  -- Register: the code -------------------------------------------------------------
  local function refuses(label, overrides, want)
    local pid = dao(id("yap"), overrides)
    local res = send(ALICE, { Action = "Register", Dao = pid })
    ok(label, errOf(res) == want, errOf(res))
  end
  refuses("different code is refused", { module = withNonce("-- evil\nfunction compute() end") },
    "The DAO is not the canonical stake-dao/1 code")
  refuses("the canonical code with no nonce line is refused", { module = DAOCODE },
    "The DAO is not the canonical stake-dao/1 code")
  refuses("a nonce line followed by more code is refused",
    { module = DAOCODE .. "\n-- nonce:abc\nAdminOverride = true\n" }, "The DAO is not the canonical stake-dao/1 code")
  refuses("two nonce lines are refused", { module = DAOCODE .. "\n-- nonce:a\n-- nonce:b\n" },
    "The DAO is not the canonical stake-dao/1 code")
  refuses("a nonce with a non-id character is refused", { module = DAOCODE .. "\n-- nonce:a b\n" },
    "The DAO is not the canonical stake-dao/1 code")
  refuses("code appended before the nonce line is refused",
    { module = DAOCODE .. "\nX=1\n-- nonce:abc\n" }, "The DAO is not the canonical stake-dao/1 code")

  -- Register: the spawn message's keys -------------------------------------------
  refuses("an aliased rule key (dao_token) is refused by its spelling", { ["dao_token"] = OUTSIDER },
    "The DAO's spawn key dao_token is not spelled dao-token")
  refuses("a mixed-case alias (Quorum-Bps) is refused", { ["Quorum-Bps"] = "0" },
    "The DAO's spawn key Quorum-Bps is not spelled quorum-bps")
  refuses("Dao-Admin is an unexpected key", { ["dao-admin"] = ALICE },
    "The DAO's spawn message carries an unexpected key: dao-admin")
  refuses("an Exec- key in the spawn is an unexpected key", { ["exec-process"] = TOKEN },
    "The DAO's spawn message carries an unexpected key: exec-process")

  -- An ANS-104 spawn: its code is the module item's data and it carries the
  -- labels an explorer indexes it by. Both pass, so the refusal is the next rule's.
  local LABELS = { ans104 = true, ["data-protocol"] = "ao", variant = "ao.N.1", ["app-name"] = "Yap",
    ["scheduler-location"] = OTHERSCHED }
  refuses("an ANS-104 DAO's code and explorer labels pass the launchpad's checks", LABELS,
    "The DAO is not scheduled by the launchpad's scheduler")
  refuses("an ANS-104 DAO running other code is refused",
    { ans104 = true, module = withNonce("-- evil\nfunction compute() end") }, "The DAO is not the canonical stake-dao/1 code")

  -- Register: where and how it runs ---------------------------------------------------
  refuses("another scheduler is refused", { ["scheduler-location"] = OTHERSCHED },
    "The DAO is not scheduled by the launchpad's scheduler")
  refuses("routing to another scheduler is refused", { scheduler = OTHERSCHED },
    "The DAO is routed to another scheduler")
  -- A `scheduler` that is not a string is still a `scheduler`: presence comes
  -- from the key listing, not from whether the value read as text.
  refuses("a list under scheduler is refused, not read as absent", { scheduler = { OTHERSCHED, SCHED } },
    "The DAO's spawn key scheduler is not text")
  refuses("a nested message under scheduler is refused", { scheduler = { device = "scheduler@1.0", location = OTHERSCHED } },
    "The DAO's spawn key scheduler is not text")
  refuses("a list under any key the launchpad reads is refused", { ["dao-denomination"] = { "6" } },
    "The DAO's spawn key dao-denomination is not text")
  refuses("a non-process device is refused", { device = "wasm-64@1.0" },
    "The DAO is not a plain process@1.0 on scheduler@1.0")
  refuses("a different scheduler device is refused", { ["scheduler-device"] = "arweave-scheduler@1.0" },
    "The DAO is not a plain process@1.0 on scheduler@1.0")
  refuses("another execution device is refused", { ["execution-device"] = "lua-atomic@1.0" },
    "The DAO does not run on lua@5.3a")
  refuses("a missing execution device is refused", { ["execution-device"] = false },
    "The DAO does not run on lua@5.3a")

  -- Register: the DAO's own definition --------------------------------------------
  refuses("no Dao-Name is refused", { ["dao-name"] = false }, "Dao-Name must be 1 to 64 bytes of text")
  refuses("a 65-byte Dao-Name is refused", { ["dao-name"] = string.rep("n", 65) },
    "Dao-Name must be 1 to 64 bytes of text")
  refuses("a Dao-Name with a control character is refused", { ["dao-name"] = "Frog\nDAO" },
    "Dao-Name must be 1 to 64 bytes of text")
  refuses("a bad Dao-Token is refused", { ["dao-token"] = "tok" }, "Dao-Token must be a 43-character process id")
  refuses("a 33-byte ticker is refused", { ["dao-ticker"] = string.rep("T", 33) },
    "Dao-Ticker must be at most 32 bytes of text")
  refuses("decimals 19 are refused", { ["dao-denomination"] = "19" }, "Dao-Denomination must be 0 to 18")
  refuses("decimals 6.0 are refused", { ["dao-denomination"] = "6.0" }, "Dao-Denomination must be 0 to 18")
  refuses("negative decimals are refused", { ["dao-denomination"] = "-1" }, "Dao-Denomination must be 0 to 18")
  refuses("a missing voting period is refused", { ["voting-period"] = false },
    "The DAO's definition must name voting-period")
  refuses("a voting period under a minute is refused", { ["voting-period"] = "59999" },
    "voting-period must be a whole number from 60000 to 31536000000")
  refuses("an exponent is not a whole number", { ["voting-period"] = "6e5" },
    "voting-period must be a whole number from 60000 to 31536000000")
  refuses("quorum above 100% is refused", { ["quorum-bps"] = "10001" },
    "quorum-bps must be a whole number from 0 to 10000")
  refuses("a pass ratio of 100% is refused", { ["pass-bps"] = "10000" },
    "pass-bps must be a whole number from 0 to 9999")
  refuses("a veto of 0 is refused", { ["veto-bps"] = "0" }, "veto-bps must be a whole number from 1 to 10000")
  refuses("a threshold at 2^53 is refused", { ["proposal-threshold"] = "9007199254740992" },
    "proposal-threshold must be a whole number from 0 to 9007199254740991")
  refuses("more per proposer than in total is refused",
    { ["max-active-proposals"] = "2", ["max-proposals-per-proposer"] = "3" },
    "max-proposals-per-proposer cannot exceed max-active-proposals")
  refuses("a bad Slash-Recipient is refused", { ["slash-recipient"] = "burn" },
    "Slash-Recipient must be a 43-character address")

  -- The token's own spawn message, when it declares its decimals
  -- (token.lua's Token-Denomination), must agree with Dao-Denomination.
  local function token(denomination)
    local pid = id("TOK")
    procs[pid] = { module = "-- a token", definition = { ["token-denomination"] = denomination } }
    return pid
  end
  refuses("decimals that differ from the token's Token-Denomination are refused",
    { ["dao-token"] = token("8") }, "Dao-Denomination does not match the token's Token-Denomination")
  refuses("an absent Dao-Denomination (0) against a 6-decimal token is refused",
    { ["dao-token"] = token("6"), ["dao-denomination"] = false },
    "Dao-Denomination does not match the token's Token-Denomination")
  refuses("a token whose Token-Denomination is not 0 to 18 is refused",
    { ["dao-token"] = token("6.0") }, "Dao-Denomination does not match the token's Token-Denomination")
  refuses("matching decimals pass to the next rule", { ["dao-token"] = token("6"), ["slash-recipient"] = "burn" },
    "Slash-Recipient must be a 43-character address")
  ok("no refusal changed the directory", has(pub("yapinfo"), '"Daos":3'), pub("yapinfo"))

  -- Register: no ao.resolve ----------------------------------------------------------
  local resolver = ao
  ao = nil
  r = send(ALICE, { Action = "Register", Dao = dao(id("yap")) })
  ok("a node without ao.resolve refuses Register, plainly",
    errOf(r) == "This node cannot read spawn messages (no ao.resolve)", errOf(r))
  ao = { resolve = function() error("boom") end }
  r = send(ALICE, { Action = "Register", Dao = dao(id("yap")) })
  ok("a resolver that throws refuses Register", errOf(r) == "The DAO is not the canonical stake-dao/1 code", errOf(r))
  ao = resolver

  -- A launchpad whose base names no scheduler cannot tell whose DAOs to list.
  local NOSCHED = id("yapNOS")
  pads[NOSCHED] = { base = { process = { commitments = { s = { committer = ADMIN, alg = "rsa-pss-sha512" } },
    ["yap-dao-reference"] = REF } }, gov = FRESHGOV() }
  send(ALICE, { Action = "Info" }, NOSCHED)
  local noSchedInfo = pub("yapinfo", NOSCHED)
  r, raw = send(ALICE, { Action = "Register", Dao = dao(id("yap")) }, NOSCHED)
  ok("a launchpad that does not know its scheduler registers nothing",
    errOf(r) == "This process does not know its scheduler" and pub("yapinfo", NOSCHED) == noSchedInfo
      and has(noSchedInfo, '"Daos":0'), raw)

  -- The directory is bounded where it is appended.
  local count = pads[PAD].state.count
  pads[PAD].state.count = 4096
  r = send(ALICE, { Action = "Register", Dao = dao(id("yap")) })
  ok("a full directory refuses Register", errOf(r) == "The directory is full", errOf(r))
  pads[PAD].state.count = count

  -- Owners: the wallet ---------------------------------------------------------------
  r = send(ALICE, { Action = "Admin.Feature", Dao = YAPDAO })
  ok("a stranger cannot feature", errOf(r) == "Not authorised", errOf(r))
  r = push(OUTSIDER, { Action = "Admin.Feature", Dao = YAPDAO })
  ok("a process that is not the DAO cannot feature", errOf(r) == "Not authorised", errOf(r))
  r, raw = send(ADMIN, { Action = "Admin.Feature", Dao = YAPDAO })
  ok("the wallet features a registered DAO under its registered name",
    has(raw, '"Name":"Yap DAO"') and has(raw, '"Position":1') and has(raw, '"Featured":1'), raw)
  ok("yapinfo publishes the featured list",
    has(pub("yapinfo"), '"Featured":[{"dao":"' .. YAPDAO .. '","name":"Yap DAO"}]'), pub("yapinfo"))
  -- The owner's word counts once, near when it was signed (fresh.lua): anyone
  -- can read an old Admin message off the schedule and post the same bytes.
  local unfeature = signed(ADMIN, { Action = "Admin.Unfeature", Dao = YAPDAO })
  r, raw = run(PAD, unfeature)
  ok("the wallet unfeatures", has(raw, '"Featured":0'), raw)
  send(ADMIN, { Action = "Admin.Feature", Dao = YAPDAO })
  r, raw = run(PAD, unfeature)
  ok("posting that Unfeature again is refused, and the DAO stays featured",
    raw == '{"error":"This signed message was already processed"}'
      and has(pub("yapinfo"), '"Featured":[{"dao":"' .. YAPDAO .. '","name":"Yap DAO"}]'), raw)
  local old = signed(ADMIN, { Action = "Admin.Unfeature", Dao = YAPDAO })
  old["signed-at"] = string.format("%d", clock - 15 * 60 * 1000)
  r, raw = run(PAD, old)
  ok("an owner message signed more than 15 minutes ago is refused",
    raw == '{"error":"Signed-At is more than 15 minutes from now; check the clock"}', raw)
  local undated = signed(BOB, { Action = "Register", Dao = dao(id("yap")) })
  undated["signed-at"] = nil
  r, raw = run(PAD, undated)
  ok("a wallet message without Signed-At is refused",
    raw == '{"error":"Signed-At (unix milliseconds) is required"}', raw)

  r = send(ADMIN, { Action = "Admin.Feature", Dao = RNGDAO })
  ok("an unregistered DAO needs a Name", errOf(r) == "Name must be 1 to 64 bytes of text", errOf(r))
  r, raw = send(ADMIN, { Action = "Admin.Feature", Dao = RNGDAO, Name = "RNG DAO", Position = "1" })
  ok("an unregistered DAO is featured by name, at the position asked", has(raw, '"Position":1'), raw)
  ok("the order follows Position",
    has(pub("yapinfo"), '"Featured":[{"dao":"' .. RNGDAO .. '","name":"RNG DAO"},{"dao":"' .. YAPDAO .. '"'),
    pub("yapinfo"))
  r, raw = send(ADMIN, { Action = "Admin.Feature", Dao = RNGDAO, Name = "Random DAO" })
  ok("featuring again renames in place", has(raw, '"Position":1') and has(raw, '"Featured":2')
    and has(pub("yapinfo"), '"name":"Random DAO"'), raw)
  for _, bad in ipairs({ "0", "4", "1.5", "-1", "x" }) do
    r = send(ADMIN, { Action = "Admin.Feature", Dao = FROG, Position = bad })
    ok("Position " .. bad .. " is refused", errOf(r) == "Position must be 1 to 3", errOf(r))
  end
  r = send(ADMIN, { Action = "Admin.Feature", Dao = FROG, Name = string.rep("n", 65) })
  ok("a 65-byte featured name is refused", errOf(r) == "Name must be 1 to 64 bytes of text", errOf(r))
  r = send(ADMIN, { Action = "Admin.Feature", Dao = "short", Name = "x" })
  ok("featuring a bad id is refused", errOf(r) == "Dao must be a 43-character process id", errOf(r))
  local filler = {}
  for i = 1, 22 do
    filler[i] = id("yapF")
    send(ADMIN, { Action = "Admin.Feature", Dao = filler[i], Name = "F" .. i })
  end
  ok("the featured list fills to 24", has(pub("yapinfo"), '"FeaturedMax":24')
    and #json.decode(pub("yapinfo")).Featured == 24)
  r = send(ADMIN, { Action = "Admin.Feature", Dao = FROG })
  ok("a 25th featured DAO is refused", errOf(r) == "The featured list holds 24", errOf(r))
  r, raw = send(ADMIN, { Action = "Admin.Feature", Dao = filler[22], Name = "Renamed", Position = "3" })
  ok("a full list still renames and moves a member", has(raw, '"Position":3') and has(raw, '"Featured":24'), raw)
  for i = 1, 22 do send(ADMIN, { Action = "Admin.Unfeature", Dao = filler[i] }) end
  ok("Unfeature removes", #json.decode(pub("yapinfo")).Featured == 2, pub("yapinfo"))
  r = send(ADMIN, { Action = "Admin.Unfeature", Dao = filler[1] })
  ok("unfeaturing what is not featured is refused", errOf(r) == "Not featured", errOf(r))
  r = send(BOB, { Action = "Admin.Unfeature", Dao = RNGDAO })
  ok("a stranger cannot unfeature", errOf(r) == "Not authorised", errOf(r))

  -- Owners: the DAO ----------------------------------------------------------------
  r = send(ALICE, { Action = "Gov.Set-Dao", Dao = YAPDAO })
  ok("a stranger cannot set the DAO", errOf(r) == "Not authorised", errOf(r))
  r = send(ADMIN, { Action = "Gov.Renounce-Wallet" })
  ok("the wallet cannot renounce before a DAO is set", errOf(r) == "Set a DAO first", errOf(r))
  r = send(ADMIN, { Action = "Gov.Set-Dao", Dao = "short" })
  ok("Gov.Set-Dao needs a process id", errOf(r) == "Dao must be a 43-character process id", errOf(r))
  r, raw = send(ADMIN, { Action = "Gov.Set-Dao", Dao = YAPDAO })
  ok("the wallet makes the Yap DAO the second owner", r and r.ok == true and has(raw, YAPDAO), raw)
  ok("yapinfo republishes the DAO owner", has(pub("yapinfo"), '"dao":"' .. YAPDAO .. '"'), pub("yapinfo"))

  -- The DAO is believed only when this slot's Assignment names exactly its push
  -- (gov.lua's admission copy): every from-* stamp, as the deliverer wrote it.
  do
    local ENTRY = pid43("ENTRYpinned")
    --- A scheduler-signed push from YAPDAO whose admission the test pins.
    local function pinned(stamps, admit, tags)
      local body = signed(SCHED, {})
      for k, v in pairs(stamps) do body[k] = v end
      for k, v in pairs(tags) do body[string.lower(k)] = v end
      local req = { body = body, timestamp = clock + 1000, process = PAD }
      clock = clock + 1000
      for k, v in pairs(admit) do req["admit-" .. k] = v end
      local p = pads[PAD]
      YapState, GovState = p.state, p.gov
      local res = compute(p.base, req)
      p.state, p.gov = YapState, GovState
      local data = res and res.results and res.results.output and res.results.output.data
      local okd, value = pcall(json.decode, data or "null")
      return okd and value or nil, data
    end
    local function with(t, k, v)
      local c = {}
      for kk, vv in pairs(t) do c[kk] = vv end
      c[k] = v
      return c
    end
    local good = { ["from-process"] = YAPDAO, ["from-entry"] = ENTRY, ["from-slot"] = "41" }
    local admitted = { process = YAPDAO, entry = ENTRY, slot = "41" }
    local root = string.rep("b", 64)
    local cases = {
      { "two spellings of from-process that disagree", with(good, "FromProcess", OUTSIDER), admitted },
      { "a from-process the Assignment does not name", with(good, "from-process", OUTSIDER), admitted },
      { "a from-entry the Assignment does not name", with(good, "from-entry", pid43("ENTRYother")), admitted },
      { "a from-slot the Assignment does not name", with(good, "from-slot", "42"), admitted },
    }
    local govBefore = json.encode(pads[PAD].gov)
    local infoBefore = pub("yapinfo")
    for _, c in ipairs(cases) do
      r = pinned(c[2], c[3], { Action = "Gov.Approve-Code", ["Code-Root"] = root })
      ok("the DAO's push with " .. c[1] .. " approves no code", r and r.ok == false
        and r.error == "Not authorised", json.encode(r))
    end
    ok("no unadmitted push changed the owners or the approved code",
      json.encode(pads[PAD].gov) == govBefore and pads[PAD].gov.approved == ""
        and pub("yapinfo") == infoBefore, json.encode(pads[PAD].gov))
    r, raw = pinned(good, admitted, { Action = "Admin.Feature", Dao = FROG, Position = "1" })
    ok("the same push with every stamp admitted is the DAO", has(raw, '"Action":"Featured"'), raw)
  end

  r, raw = push(YAPDAO, { Action = "Admin.Feature", Dao = FROG, Position = "1" })
  ok("a passed proposal (the DAO's push) features", has(raw, '"Action":"Featured"') and has(raw, '"Position":1'), raw)
  r = run(PAD, signed(ALICE, { Action = "Admin.Feature", Dao = FROG, ["from-process"] = YAPDAO }))
  ok("a wallet claiming from-process=DAO is not the DAO", errOf(r) == "Not authorised", errOf(r))
  local forged = signed(OTHERSCHED, { Action = "Admin.Unfeature", Dao = FROG })
  forged["from-process"] = YAPDAO
  r = run(PAD, forged)
  ok("a push signed by another scheduler is not the DAO", errOf(r) == "Not authorised", errOf(r))
  r = push(YAPDAO, { Action = "Gov.Renounce-Wallet" })
  ok("only the wallet can renounce the wallet", r and r.ok == false and r.error == "Not authorised", json.encode(r))
  r, raw = send(ADMIN, { Action = "Gov.Renounce-Wallet" })
  ok("the wallet renounces", r and r.ok == true, raw)
  ok("yapinfo shows the wallet gone", has(pub("yapinfo"), '"wallet":false'), pub("yapinfo"))
  r = send(ADMIN, { Action = "Admin.Feature", Dao = FROG })
  ok("a renounced wallet is no owner", errOf(r) == "Not authorised", errOf(r))
  r = send(ADMIN, { Action = "Gov.Set-Dao", Dao = OUTSIDER })
  ok("a renounced wallet cannot set the DAO", errOf(r) == "Not authorised", errOf(r))
  r, raw = push(YAPDAO, { Action = "Admin.Unfeature", Dao = FROG })
  ok("the DAO remains an owner", has(raw, '"Action":"Unfeatured"'), raw)

  -- Delist ---------------------------------------------------------------------------
  r = send(BOB, { Action = "Admin.Delist", Dao = FROG })
  ok("a stranger cannot delist", errOf(r) == "Not authorised", errOf(r))
  push(YAPDAO, { Action = "Admin.Feature", Dao = FROG })
  r, raw = push(YAPDAO, { Action = "Admin.Delist", Dao = FROG, Reason = "spam" })
  ok("the DAO delists", has(raw, '"Action":"Delisted"') and has(raw, '"Daos":2') and has(raw, '"Reason":"spam"'), raw)
  ok("the row leaves its bucket", not has(bucket(FROG), FROG), bucket(FROG))
  ok("delisting also unfeatures", not has(pub("yapinfo"), FROG), pub("yapinfo"))
  r = push(YAPDAO, { Action = "Admin.Delist", Dao = FROG })
  ok("delisting twice is refused", errOf(r) == "Not registered", errOf(r))
  ok("the delisted id is published, and counted in yapinfo",
    pub("yapdelisted") == '["' .. FROG .. '"]' and has(pub("yapinfo"), '"Delisted":1'), pub("yapdelisted"))
  r, raw = send(ALICE, { Action = "Register", Dao = FROG })
  ok("a delisted DAO cannot register again", errOf(r) == "Delisted: this DAO cannot register again"
    and has(pub("yapinfo"), '"Daos":2') and not has(bucket(FROG), FROG), raw)
  local D4 = dao(id("yap"))
  r, raw = send(ALICE, { Action = "Register", Dao = D4 })
  ok("the next DAO takes a new number (never reused)", has(raw, '"N":4'), raw)

  -- Restore: a VM that wakes without its globals -----------------------------------
  local before = pub("yapinfo")
  pads[PAD].state, pads[PAD].gov = nil, FRESHGOV()
  r, raw = send(ALICE, { Action = "Info" })
  ok("a cold VM rebuilds the directory from its buckets",
    has(raw, '"Daos":3') and has(raw, '"Next":5'), raw)
  ok("a cold VM keeps the featured list", has(raw, '"Featured":[{"dao":"' .. RNGDAO .. '"'), raw)
  ok("a cold VM keeps its owners: the DAO, and the wallet still renounced",
    has(raw, '"dao":"' .. YAPDAO .. '"') and has(raw, '"wallet":false'), raw)
  ok("Info changes nothing", pub("yapinfo") == before, pub("yapinfo"))
  r = send(ADMIN, { Action = "Admin.Feature", Dao = FROG })
  ok("a cold VM does not re-arm a renounced wallet", errOf(r) == "Not authorised", errOf(r))
  r = send(BOB, { Action = "Register", Dao = D4 })
  ok("a cold VM still knows what is registered", errOf(r) == "Already registered", errOf(r))
  r = send(BOB, { Action = "Register", Dao = FROG })
  ok("a cold VM keeps the delisted list: restore never un-delists",
    errOf(r) == "Delisted: this DAO cannot register again" and has(pub("yapinfo"), '"Delisted":1'), errOf(r))
  local D5 = dao(id("yap"))
  r, raw = send(BOB, { Action = "Register", Dao = D5 })
  ok("a cold VM numbers on from where it was", has(raw, '"N":5'), raw)

  -- The delisted list must be whole: an empty or missing list under a yapinfo
  -- that counts one would un-delist, so it refuses instead.
  local savedDelisted = pub("yapdelisted")
  for _, case in ipairs({
    { "[]", "The delisted list is incomplete" },
    { false, "The delisted list is incomplete" },
    { "{not json", "The delisted list is unreadable" },
    { '["' .. FROG .. '","' .. FROG .. '"]', "The delisted list is malformed" },
  }) do
    pads[PAD].base.yapdelisted = case[1] or nil
    pads[PAD].state, pads[PAD].gov = nil, FRESHGOV()
    r = send(ALICE, { Action = "Register", Dao = FROG })
    ok("a cold VM with the delisted list " .. tostring(case[1]) .. " refuses every message",
      errOf(r) == case[2], errOf(r))
  end
  pads[PAD].base.yapdelisted = savedDelisted

  local saveBucket = bucket(D4)
  local key = "daos-" .. string.format("%d", bucketOf(D4))
  pads[PAD].base[key] = "[]"
  pads[PAD].state, pads[PAD].gov = nil, FRESHGOV()
  r = send(ALICE, { Action = "Info" })
  ok("a bucket missing a row refuses every message", errOf(r) == "Directory restore is incomplete", errOf(r))
  r = send(ALICE, { Action = "Register", Dao = dao(id("yap")) })
  ok("and stays refused", errOf(r) == "Directory restore is incomplete", errOf(r))
  pads[PAD].base[key] = "{not json"
  r = send(ALICE, { Action = "Info" })
  ok("an unreadable bucket refuses", errOf(r) == "Directory bucket " .. string.format("%d", bucketOf(D4))
    .. " is unreadable", errOf(r))
  local other = (bucketOf(D4) + 1) % 16
  local otherKey = "daos-" .. string.format("%d", other)
  local otherSaved = pads[PAD].base[otherKey]
  pads[PAD].base[key] = "[]"
  pads[PAD].base[otherKey] = saveBucket
  r = send(ALICE, { Action = "Info" })
  ok("a row in the wrong bucket refuses", errOf(r) == "Directory bucket " .. string.format("%d", other)
    .. " is malformed", errOf(r))
  pads[PAD].base[key], pads[PAD].base[otherKey] = saveBucket, otherSaved
  r, raw = send(ALICE, { Action = "Info" })
  ok("the true buckets restore again", has(raw, '"Daos":4'), raw)

  -- Set-Reference: a redeployed stake-dao/1 ----------------------------------------
  local REF2 = pid43("yapREF2")
  local DAOCODE2 = "-- stake-dao/1, redeployed\nfunction compute() end"
  procs[REF2] = { module = withNonce(DAOCODE2), definition = { ["execution-device"] = "lua@5.3a" } }
  r = send(BOB, { Action = "Admin.Set-Reference", Reference = REF2 })
  ok("a stranger cannot set the reference", errOf(r) == "Not authorised", errOf(r))
  r = push(YAPDAO, { Action = "Admin.Set-Reference", Reference = "short" })
  ok("the reference must be a process id", errOf(r) == "Reference must be a 43-character process id", errOf(r))
  r = push(YAPDAO, { Action = "Admin.Set-Reference", Reference = pid43("NOCODE") })
  ok("a reference whose code cannot be read is refused", errOf(r) == "The reference's code cannot be read", errOf(r))
  r = push(YAPDAO, { Action = "Admin.Set-Reference", Reference = D4 })
  ok("a listed DAO cannot be the reference", errOf(r) == "A listed DAO cannot be the reference", errOf(r))
  ok("a refusal leaves the reference", has(pub("yapinfo"), '"Reference":"' .. REF .. '"'), pub("yapinfo"))
  r, raw = push(YAPDAO, { Action = "Admin.Set-Reference", Reference = REF2 })
  ok("an owner sets a new reference, published in yapinfo",
    has(raw, '"Action":"Reference-Set"') and has(raw, '"Previous":"' .. REF .. '"')
    and has(pub("yapinfo"), '"Reference":"' .. REF2 .. '"'), raw)
  r = send(ALICE, { Action = "Register", Dao = dao(id("yap")) })
  ok("a DAO on the old code no longer registers",
    errOf(r) == "The DAO is not the canonical stake-dao/1 code", errOf(r))
  local D6 = dao(id("yap"), { module = withNonce(DAOCODE2) })
  r, raw = send(ALICE, { Action = "Register", Dao = D6 })
  ok("a DAO on the new reference's code registers", has(raw, '"Action":"Registered"'), raw)
  ok("DAOs listed under the old reference stay listed", has(bucket(D4), D4), bucket(D4))
  pads[PAD].state, pads[PAD].gov = nil, FRESHGOV()
  r, raw = send(ALICE, { Action = "Info" })
  ok("a cold VM keeps the reference an owner set", has(raw, '"Reference":"' .. REF2 .. '"'), raw)
  r = send(ALICE, { Action = "Register", Dao = dao(id("yap"), { module = withNonce(DAOCODE2) }) })
  ok("and still registers against it", errOf(r) == nil, errOf(r))

  -- Gov verbs that are not owners' are answered by gov.lua -------------------------
  r = send(ALICE, { Action = "Gov.Approve-Code", ["Code-Root"] = string.rep("a", 64) })
  ok("a stranger cannot approve code", r and r.ok == false and r.error == "Not authorised", json.encode(r))
  r = send(ALICE, { Action = "Gov.Upgrade", Data = "compute = nil" })
  ok("a stranger cannot upgrade", r and r.ok == false and r.error == "No approved code", json.encode(r))
  ok("an unknown action is refused by name",
    errOf(send(ALICE, { Action = "Explode" })) == "unknown action 'Explode'")

  ao = savedAo
  out[#out + 1] = string.format("%d passed, %d failed", passed, failed)
  return table.concat(out, "\n")
end

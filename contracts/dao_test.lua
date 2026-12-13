--- dao_test.lua -- the staked DAO, driven the way a node drives it.
---
--- Wallet messages carry a real signature commitment; token notices arrive as
--- push deliveries (scheduler-signed, `from-process`, every tag lowercased).
--- Assertions on numbers read the RAW published text: aos's json floats them.

--- Two parts, two requests: the live node cuts a request off at ~25 s, and the
--- whole suite in one took ~21 s of Luerl compute (hundreds of simulated slots,
--- each encoding the published state) -- not one message, but close to the cap.
--- `core` is everything but chat; `chat` sets up its own DAO.
local function suite(part)
  local out = {}
  local passed, failed = 0, 0
  local function ok(label, cond, extra)
    if cond then passed = passed + 1 else failed = failed + 1 end
    out[#out + 1] = (cond and "PASS  " or "FAIL  ") .. label ..
      (extra ~= nil and ("  <- " .. tostring(extra)) or "")
  end

  local json = require(".json")
  local T = 1700000000000
  local SCHED = "SCHEDulerrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr"
  local OWNER = "OWNERoooooooooooooooooooooooooooooooooooooo"
  local TOKEN = "TOKENtttttttttttttttttttttttttttttttttttttt"
  local OTHER = "OTHERxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
  local ALICE = "ALICEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  local BOB   = "BOBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  local CAROL = "CAROLcccccccccccccccccccccccccccccccccccccc"
  local DAVE  = "DAVEddddddddddddddddddddddddddddddddddddddd"
  local TREASURY = "TREASURY" .. string.rep("y", 35)
  --- This DAO's own process id: every message's ANS-104 `target`.
  local SELF = "SELFdao" .. string.rep("s", 36)
  local HOUR = 3600 * 1000

  --- A real signature: every message its own id (fresh.lua refuses a repeat).
  local signatures = 0
  local function sig(who)
    signatures = signatures + 1
    return { ["sig" .. string.format("%d", signatures)] = { committer = who, alg = "rsa-pss-sha512" } }
  end

  local function definition(tags)
    local def = { commitments = sig(OWNER), ["scheduler-location"] = SCHED }
    for k, v in pairs(tags) do def[k] = v end
    return def
  end

  local RULES = {
    ["Dao-Name"] = "TEST-Rune DAO", ["Dao-Token"] = TOKEN, ["Dao-Ticker"] = "TEST-RUNE",
    ["Dao-Denomination"] = "6", ["Proposal-Threshold"] = "100",
    ["Voting-Period"] = tostring(HOUR), ["Quorum-Bps"] = "1000", ["Pass-Bps"] = "5000",
    ["Unstake-Delay"] = tostring(10 * 60 * 1000), ["Max-Active-Proposals"] = "3",
  }

  local base = { process = definition(RULES), ["scheduler-location"] = SCHED }

  local function call(b, body)
    T = T + 1000
    return compute(b, { body = body, timestamp = T }, {})
  end
  local function decoded(res)
    local data = res and res.results and res.results.output and res.results.output.data
    local okd, value = pcall(json.decode, data or "null")
    return okd and value or nil, data
  end
  local function send(who, tags)
    local body = { commitments = sig(who), target = SELF }
    for k, v in pairs(tags) do body[k] = v end
    local res = call(base, body)
    return decoded(res), res
  end
  --- A push delivery from another process.
  local function deliver(from, tags)
    local body = { commitments = sig(SCHED), ["from-process"] = from, target = SELF }
    for k, v in pairs(tags) do body[string.lower(k)] = v end
    local res = call(base, body)
    return decoded(res), res
  end
  local refs = 0
  --- As rune.lua and token.lua emit it: the notice declares the token applies
  --- X-Transfer-Sequence once.
  local SEQUENCED = "sequenced-v1"
  local function stake(who, amount, ref)
    refs = refs + 1
    return deliver(TOKEN, { Action = "Credit-Notice", Sender = who, ["Process-Transfer-Protocol"] = SEQUENCED,
      Quantity = tostring(amount), Reference = ref or ("t" .. refs) })
  end
  local function published(key)
    local v = base[key]
    if type(v) ~= "string" then return nil, v end
    local okd, t = pcall(json.decode, v)
    return okd and t or nil, v
  end
  local function errOf(r) return type(r) == "table" and r.error or nil end
  local function proposal(id)
    for _, p in ipairs(published("proposals") or {}) do if p.id == id then return p end end
    return nil
  end

  local r
  if part == "chat" then
    -- A DAO of its own: two stakers and one closed proposal whose room is kept.
    stake(ALICE, 300)
    stake(BOB, 300)
    r = send(BOB, { Action = "Propose", Title = "Chat room" })
    T = T + 2 * HOUR
    send(BOB, { Action = "Finalize" })
  else
  -- Configuration --------------------------------------------------------------

  r = send(ALICE, { Action = "Info" })
  ok("Info names the standard", r and r.Standard == "stake-dao/1", r and r.Standard)
  ok("no wallet is admin; veto and slash take their defaults", r and r.Admin == ""
    and r.VetoBps == 3334 and r.SlashRecipient == string.rep("0", 43)
    and r.ProposalDeposit == "0" and r.RulesVersion == 1, json.encode(r))
  ok("rules come from the definition", r and r.Token == TOKEN and r.Name == "TEST-Rune DAO"
    and r.ProposalThreshold == "100", json.encode(r))
  local _, rawInfo = published("daoinfo")
  ok("daoinfo is published", type(rawInfo) == "string")
  ok("daoinfo integers are integers", rawInfo and rawInfo:find('"VotingPeriod":3600000', 1, true)
    and not rawInfo:find("%d%.0"), rawInfo)

  do
    local saved, savedBase = DaoState, base
    DaoState = nil
    local broken = {}
    for k, v in pairs(RULES) do broken[k] = v end
    broken["Dao-Token"] = nil
    base = { process = definition(broken), ["scheduler-location"] = SCHED }
    local i = send(ALICE, { Action = "Info" })
    ok("a definition without Dao-Token says so", i and i.Problem
      and i.Problem:find("Dao-Token", 1, true) ~= nil, json.encode(i))
    local v = send(ALICE, { Action = "Vote", Proposal = "p1", Side = "Yes" })
    ok("an unconfigured DAO refuses actions", errOf(v) and errOf(v):find("Dao-Token", 1, true) ~= nil,
      errOf(v))
    broken["Dao-Token"] = TOKEN
    broken["Pass-Bps"] = "10000"
    DaoState = nil
    base = { process = definition(broken), ["scheduler-location"] = SCHED }
    i = send(ALICE, { Action = "Info" })
    ok("Pass-Bps 10000 is refused (nothing could pass)", i and i.Problem
      and i.Problem:find("Pass-Bps", 1, true) ~= nil, i and i.Problem)
    broken["Pass-Bps"] = "5000"
    broken["Unstake-Delay"] = nil
    broken["Proposal-Threshold"] = nil
    DaoState = nil
    base = { process = definition(broken), ["scheduler-location"] = SCHED }
    i = send(ALICE, { Action = "Info" })
    ok("Unstake-Delay defaults to 14 days", i and i.Configured == true
      and i.UnstakeDelay == 14 * 24 * HOUR, json.encode(i))
    ok("Proposal-Threshold defaults to 0", i and i.ProposalThreshold == "0", i and i.ProposalThreshold)
    local np = send(ALICE, { Action = "Propose", Title = "No stake" })
    ok("with no threshold, a proposer must still stake", errOf(np) == "Only stakers can propose",
      errOf(np))
    broken["Dao-Admin"] = OWNER
    DaoState = nil
    base = { process = definition(broken), ["scheduler-location"] = SCHED }
    i = send(ALICE, { Action = "Info" })
    ok("a definition naming Dao-Admin is refused: the DAO is its own admin", i and i.Configured == false
      and i.Problem and i.Problem:find("Dao-Admin", 1, true) ~= nil, json.encode(i))
    broken["Dao-Admin"] = nil
    -- Each definition below breaks one rule; a definition is immutable, so its
    -- problem is permanent and every action is refused with it.
    local definitionCases = {
      { "Voting-Period", false, "The definition must name Voting-Period" },
      { "Dao-Name", false, "Dao-Name is required" },
      { "Dao-Name", string.rep("n", 65), "Dao-Name is longer than 64 characters" },
      { "Slash-Recipient", "burn", "Slash-Recipient must be a 43-character address" },
      { "Max-Proposals-Per-Proposer", "4", "Max-Proposals-Per-Proposer cannot exceed Max-Active-Proposals" },
    }
    for _, case in ipairs(definitionCases) do
      local kept = broken[case[1]]
      broken[case[1]] = case[2] or nil
      DaoState = nil
      base = { process = definition(broken), ["scheduler-location"] = SCHED }
      i = send(ALICE, { Action = "Info" })
      local _, res = stake(ALICE, 500)
      local rawStake = res and res.results and res.results.output and res.results.output.data
      ok("a definition whose " .. case[1] .. " is wrong is refused: " .. case[3],
        i and i.Configured == false and i.Problem == case[3]
          and rawStake == '{"error":"' .. case[3] .. '"}' and DaoState.totalActive == 0
          and base["stake-" .. ALICE] == nil, tostring(rawStake) .. " " .. json.encode(i))
      broken[case[1]] = kept
    end
    DaoState, base = saved, savedBase
  end

  -- Staking ----------------------------------------------------------------------

  r = stake(ALICE, 500, "t1")
  ok("the token's Credit-Notice stakes the Sender", r and r.staked == "500" and r.account == ALICE
    and (published("daoinfo") or {}).TokenSequenced == "declared",
    json.encode(r))
  local _, rawStake = published("stake-" .. ALICE)
  ok("stake-<address> raw text is integral", rawStake and rawStake:find('"active":"500"', 1, true),
    rawStake)
  r = stake(ALICE, 500, "t1")
  ok("a repeated notice stakes once", r and r.staked == "unchanged", json.encode(r))
  ok("total staked after the repeat", (published("daoinfo") or {}).TotalStaked == "500")

  r = send(ALICE, { Action = "Credit-Notice", ["from-process"] = TOKEN, Sender = ALICE,
    Quantity = "999999", Reference = "t999" })
  ok("a wallet cannot forge the token's notice", errOf(r) == "Not authorised", errOf(r))
  r = send(ALICE, { Action = "Credit-Notice", Sender = ALICE, Quantity = "999999", Reference = "t998" })
  ok("a wallet cannot stake by saying so", errOf(r) == "Not authorised", errOf(r))
  r = deliver(OTHER, { Action = "Credit-Notice", Sender = ALICE, Quantity = "50", Reference = "t1" })
  ok("another token is not stake", errOf(r) and errOf(r):find("accepts only", 1, true) ~= nil, errOf(r))
  ok("still 500 staked", (published("daoinfo") or {}).TotalStaked == "500")

  r = stake("not-an-address", 7)
  ok("an unusable Sender is quarantined, not credited", errOf(r)
    and errOf(r):find("Quarantined", 1, true) ~= nil, errOf(r))
  ok("quarantine is counted", (published("daoinfo") or {}).Quarantined == 1,
    (published("daoinfo") or {}).Quarantined)

  stake(BOB, 300)
  stake(CAROL, 50)
  stake(DAVE, 80)
  ok("four stakers, 930 staked", (published("daoinfo") or {}).Stakers == 4
    and (published("daoinfo") or {}).TotalStaked == "930", json.encode(published("daoinfo")))

  -- Proposing ----------------------------------------------------------------------

  r = send(CAROL, { Action = "Propose", Title = "Too small" })
  ok("below the threshold cannot propose", errOf(r) and errOf(r):find("needs 100", 1, true) ~= nil,
    errOf(r))
  r = send(ALICE, { Action = "Propose" })
  ok("a title is required", errOf(r) == "Title is required", errOf(r))
  r = send(ALICE, { Action = "Propose", Title = "Add a fire region", Body = "Details",
    Link = "https://example.test/p" })
  local p1 = r and r.proposal
  ok("a staker at the threshold proposes", p1 and p1.id == "p1" and p1.status == "active", json.encode(r))
  ok("quorum is 10% of stake at opening, rounded up", p1 and p1.quorum == "93" and p1.snapshot == "930",
    p1 and p1.quorum)
  r = send(ALICE, { Action = "Propose", Title = "Second" })
  ok("one open proposal per proposer", errOf(r) == "You already have an open proposal", errOf(r))

  -- Every size limit and unknown id refuses on the raw reply and changes nothing.
  do
    local before = json.encode(published("stake-" .. BOB))
    local function rawOf(res) return res and res.results and res.results.output and res.results.output.data end
    local _, res = send(BOB, { Action = "Propose", Title = string.rep("t", 121) })
    ok("a title over 120 bytes is refused", rawOf(res) == '{"error":"Title is longer than 120 bytes"}', rawOf(res))
    _, res = send(BOB, { Action = "Propose", Title = "Long body", Body = string.rep("b", 4001) })
    ok("a body over 4000 bytes is refused", rawOf(res) == '{"error":"Body is longer than 4000 bytes"}', rawOf(res))
    _, res = send(BOB, { Action = "Propose", Title = "Long link", Link = string.rep("l", 201) })
    ok("a link over 200 bytes is refused", rawOf(res) == '{"error":"Link is longer than 200 bytes"}', rawOf(res))
    ok("a refused proposal takes no deposit", json.encode(published("stake-" .. BOB)) == before
      and DaoState.proposals.p2 == nil, json.encode(published("stake-" .. BOB)))
    _, res = send(BOB, { Action = "Vote", Proposal = "p99", Side = "Yes" })
    ok("a vote on an unknown proposal is refused", rawOf(res) == '{"error":"No such proposal"}', rawOf(res))
    _, res = send(BOB, { Action = "Cancel", Proposal = "p99" })
    ok("a cancel of an unknown proposal is refused", rawOf(res) == '{"error":"No such proposal"}', rawOf(res))
    _, res = send(TREASURY, { Action = "Unstake" })
    ok("a wallet with no stake unstakes nothing", rawOf(res) == '{"error":"Nothing is staked"}', rawOf(res))
    _, res = send(BOB, { Action = "Unstake", Quantity = "1.5" })
    ok("a fractional unstake is refused", rawOf(res) ~= nil and rawOf(res):find('"error":"Quantity', 1, true) ~= nil, rawOf(res))
    _, res = send(BOB, { Action = "Unstake", Quantity = "301" })
    ok("an unstake over the active stake is refused", rawOf(res) == '{"error":"Only 300 is staked"}', rawOf(res))
    _, res = send(TREASURY, { Action = "Withdraw" })
    ok("a wallet with nothing cooling withdraws nothing", rawOf(res) == '{"error":"Nothing is cooling down"}', rawOf(res))
    ok("and bob's stake is exactly as it was", json.encode(published("stake-" .. BOB)) == before,
      json.encode(published("stake-" .. BOB)))
    local staked = (published("daoinfo") or {}).TotalStaked
    _, res = deliver(TOKEN, { Action = "Credit-Notice", Sender = BOB, Quantity = "5" })
    ok("a Credit-Notice with no Reference stakes nothing",
      rawOf(res) == '{"error":"Credit-Notice carries no Reference"}'
        and (published("daoinfo") or {}).TotalStaked == staked, rawOf(res))
  end

  -- Voting -------------------------------------------------------------------------

  r = send(ALICE, { Action = "Vote", Proposal = "p1", Side = "Yes" })
  ok("a staker votes with active stake", r and r.side == "yes" and r.weight == "500", json.encode(r))
  r = send(ALICE, { Action = "Vote", Proposal = "p1", Side = "No" })
  ok("one vote per wallet", errOf(r) and errOf(r):find("already voted", 1, true) ~= nil, errOf(r))
  r = send(BOB, { Action = "Vote", Proposal = "p1", Side = "maybe" })
  ok("an unknown side is refused", errOf(r) == "Side must be Yes, No, NoWithVeto or Abstain", errOf(r))
  r = send(BOB, { Action = "vote", proposal = "p1", side = "no" })
  ok("lowercase tags and action still vote", r and r.side == "no" and r.weight == "300", json.encode(r))
  r = send(CAROL, { Action = "Vote", Proposal = "p1", Side = "Abstain" })
  ok("abstain counts", r and r.side == "abstain")
  local stakeA = published("stake-" .. ALICE)
  ok("stake-<address> lists the open vote", stakeA and stakeA.votes and stakeA.votes.p1 == "yes",
    json.encode(stakeA))

  r = call(base, { Action = "Vote", Proposal = "p1", Side = "Yes",
    commitments = { h = { committer = DAVE, alg = "hmac-sha256" } } })
  r = decoded(r)
  ok("an hmac commitment names nobody: refused at the door", errOf(r) == "Refused: not signed", errOf(r))

  -- A push relayed by a foreign node is signed by that node's wallet. If the
  -- node wallet stakes here, no process on that node may vote, unstake or
  -- withdraw for it (HYPERTOKEN_CRITIQUE item 6).
  local daveBefore = json.encode(published("stake-" .. DAVE))
  for _, stamp in ipairs({ "from-process", "From_Scheduler", "frombase" }) do
    local _, res = send(DAVE, { Action = "Vote", Proposal = "p1", Side = "No", [stamp] = OTHER })
    local raw = res and res.results and res.results.output and res.results.output.data
    ok("a " .. stamp .. " push signed by a staker's wallet casts no vote",
      type(raw) == "string" and raw:find('"error"', 1, true) ~= nil, raw)
    _, res = send(DAVE, { Action = "Unstake", [stamp] = OTHER })
    raw = res and res.results and res.results.output and res.results.output.data
    ok("a " .. stamp .. " push signed by a staker's wallet unstakes nothing",
      type(raw) == "string" and raw:find('"error"', 1, true) ~= nil, raw)
  end
  ok("the staker's record is untouched by relayed pushes",
    json.encode(published("stake-" .. DAVE)) == daveBefore, json.encode(published("stake-" .. DAVE)))

  -- Dave moves his stake to cooling, then tries to vote with it.
  r = send(DAVE, { Action = "Unstake", Quantity = "80" })
  ok("unstake starts the cooldown", r and r.unstaked == "80" and r.payout == nil, json.encode(r))
  r = send(DAVE, { Action = "Vote", Proposal = "p1", Side = "No" })
  ok("cooling stake has no weight", errOf(r) == "Only active stake can vote", errOf(r))

  -- Alice voted, so her stake is held until p1 ends.
  r = send(ALICE, { Action = "Unstake", Quantity = "200" })
  local p1End = p1 and p1.endsAt or 0
  ok("a voter's unstake waits for the vote to end", r and r.releaseAt >= p1End, json.encode(r))
  r = send(ALICE, { Action = "Withdraw" })
  ok("withdraw before release is refused", errOf(r) and errOf(r):find("Locked until", 1, true) ~= nil,
    errOf(r))
  ok("alice keeps 300 active, 200 cooling",
    (published("stake-" .. ALICE) or {}).active == "300"
    and (published("stake-" .. ALICE) or {}).cooling == "200")

  -- Cancel -------------------------------------------------------------------------


  r = send(BOB, { Action = "Propose", Title = "Bob's idea" })
  ok("bob proposes p2", r and r.proposal and r.proposal.id == "p2", json.encode(r))
  r = send(ALICE, { Action = "Cancel", Proposal = "p2" })
  ok("only the proposer cancels", errOf(r) == "Only the proposer can cancel", errOf(r))
  r = send(BOB, { Action = "Cancel", Proposal = "p1" })
  ok("not someone else's", errOf(r) == "Only the proposer can cancel", errOf(r))
  r = send(ALICE, { Action = "Cancel", Proposal = "p1" })
  ok("a voted proposal runs to the end", errOf(r) == "Votes have been cast; it runs to the end", errOf(r))
  r = send(BOB, { Action = "Cancel", Proposal = "p2" })
  ok("the proposer cancels an unvoted proposal", r and r.status == "cancelled", json.encode(r))
  ok("a cancelled proposal is deleted, not kept as a result", proposal("p2") == nil
    and DaoState.proposals.p2 == nil and #DaoState.closedIds == 0, json.encode(proposal("p2")))

  -- A proposal nobody votes on fails quorum.
  r = send(BOB, { Action = "Propose", Title = "Quiet one" })
  ok("bob proposes p3", r and r.proposal and r.proposal.id == "p3", json.encode(r))

  -- Closing ------------------------------------------------------------------------

  T = T + 2 * HOUR
  r = send(CAROL, { Action = "Finalize" })
  ok("finalize closes everything due", r and r.open == 0, json.encode(r))
  local closed1 = proposal("p1")
  ok("p1 passed: 500 yes against 300 no, turnout 850 >= 93",
    closed1 and closed1.status == "passed" and closed1.yes == "500" and closed1.no == "300"
    and closed1.abstain == "50" and closed1.voters == 3, json.encode(closed1))
  ok("p3 failed quorum", (proposal("p3") or {}).status == "failed-quorum")
  local _, rawList = published("proposals")
  ok("proposals raw text is integral", rawList and rawList:find('"voters":3', 1, true)
    and not rawList:find("%d%.0"), rawList)
  r = send(BOB, { Action = "Vote", Proposal = "p1", Side = "Yes" })
  ok("a closed proposal takes no votes", errOf(r) and errOf(r):find("has closed", 1, true) ~= nil, errOf(r))

  -- A tie is not a pass.
  stake(CAROL, 250)
  r = send(ALICE, { Action = "Propose", Title = "Tie" })
  local tieId = r and r.proposal and r.proposal.id
  send(ALICE, { Action = "Vote", Proposal = tieId, Side = "Yes" })
  send(CAROL, { Action = "Vote", Proposal = tieId, Side = "No" })
  ok("tie tallies 300 / 300", (proposal(tieId) or {}).yes == "300" and (proposal(tieId) or {}).no == "300",
    json.encode(proposal(tieId)))
  T = T + 2 * HOUR
  send(CAROL, { Action = "Finalize" })
  ok("a tie is rejected", (proposal(tieId) or {}).status == "rejected", json.encode(proposal(tieId)))

  -- Payouts ------------------------------------------------------------------------

  local res
  r, res = send(ALICE, { Action = "Withdraw" })
  local transfer = res and res.results and res.results.outbox and res.results.outbox.payout
  ok("withdraw after release pays out", r and r.withdrawn == "200", json.encode(r))
  ok("the payout is a sequenced Transfer to the token", transfer and transfer.target == TOKEN
    and transfer.Action == "Transfer" and transfer.Recipient == ALICE and transfer.Quantity == "200"
    and transfer["X-Transfer-Sequence"] == "1", transfer and json.encode(transfer))
  ok("a payout is pending until the token confirms", (published("daoinfo") or {}).PendingPayouts == 1)
  r, res = send(DAVE, { Action = "Resend-Payout", Payout = transfer and transfer["X-Reference"] })
  ok("a payout sent moments ago is not resent yet", errOf(r) == "Resent recently; try again shortly"
    and not (res and res.results and res.results.outbox), errOf(r))
  T = T + 60000
  -- Invariant (a): only the DAO's own row decides what a resend emits.
  local function canonOut(res_)
    local keys = {}
    for k, m in pairs(res_ and res_.results and res_.results.outbox or {}) do keys[#keys + 1] = k .. "=" .. encode(m) end
    table.sort(keys)
    return table.concat(keys, ";")
  end
  local function copy(v)
    if type(v) ~= "table" then return v end
    local t = {}
    for k, x in pairs(v) do t[k] = copy(x) end
    return t
  end
  local savedState, savedBase, savedT, keepAo = DaoState, copy(base), T, ao
  DaoState = copy(savedState)
  ao = { resolve = function() return "error", "not_found" end }
  local _, alone = send(DAVE, { Action = "Resend-Payout", Payout = transfer and transfer["X-Reference"] })
  ao, DaoState, base, T = keepAo, savedState, savedBase, savedT
  r, res = send(DAVE, { Action = "Resend-Payout", Payout = transfer and transfer["X-Reference"] })
  ok("Resend-Payout emits the same outbox with every cross-process read failing",
    canonOut(res) == canonOut(alone) and canonOut(res) ~= "", canonOut(res) .. "  vs  " .. canonOut(alone))
  local again = res and res.results and res.results.outbox and res.results.outbox.payout
  ok("a minute later anyone may resend it, the same sequence: an absent recipient pins nothing",
    r and r.resent == true and again and again["X-Transfer-Sequence"] == "1"
    and again["X-Reference"] == transfer["X-Reference"] and again.Recipient == ALICE, errOf(r))
  r = deliver(OTHER, { Action = "Resend-Payout", Payout = transfer and transfer["X-Reference"] })
  ok("and once a minute only", errOf(r) == "Resent recently; try again shortly", errOf(r))
  T = T + 60000
  r, res = send(BOB, { Action = "Resend-Payout" })
  ok("with no Payout named, every unconfirmed payout is resent", r and r.resent == 1
    and res.results.outbox and res.results.outbox["payout-" .. transfer["X-Reference"]], json.encode(r))
  r = send(ALICE, { Action = "Debit-Notice", ["X-Reference"] = transfer and transfer["X-Reference"] })
  ok("a wallet cannot confirm a payout", errOf(r) == "Not authorised", errOf(r))
  r = deliver(TOKEN, { Action = "Debit-Notice", Recipient = ALICE, Quantity = "200",
    Reference = "t50", ["X-Reference"] = transfer and transfer["X-Reference"] })
  ok("the token's Debit-Notice settles it", r and r.settled == true, json.encode(r))
  ok("nothing pending", (published("daoinfo") or {}).PendingPayouts == 0)
  r = send(ALICE, { Action = "Resend-Payout", Payout = transfer and transfer["X-Reference"] })
  ok("a settled payout cannot be resent", errOf(r) == "No such pending payout", errOf(r))

  r, res = send(DAVE, { Action = "Withdraw" })
  transfer = res and res.results and res.results.outbox and res.results.outbox.payout
  ok("dave's cooldown has passed", r and r.withdrawn == "80" and transfer
    and transfer["X-Transfer-Sequence"] == "2", json.encode(r))
  ok("an emptied wallet leaves the staker list", (published("daoinfo") or {}).Stakers == 3,
    (published("daoinfo") or {}).Stakers)

  -- Admin rules, deposits and veto -------------------------------------------------
  -- Stakes here: Alice 300, Bob 300, Carol 300.

  r = send(ALICE, { Action = "Propose", Title = "Opened under the old rules" })
  local old = r and r.proposal and r.proposal.id
  ok("a proposal opens under rules version 1", r and r.proposal and r.proposal.rulesVersion == 1
    and r.proposal.passBps == 5000, json.encode(r))

  r = send(BOB, { Action = "Admin.SetRules", ["Pass-Bps"] = "9000" })
  ok("a staker's wallet cannot set rules", errOf(r) == "Not authorised", errOf(r))
  r = send(OWNER, { Action = "Admin.SetRules", ["Pass-Bps"] = "9000" })
  ok("the spawner's wallet cannot set rules", errOf(r) == "Not authorised", errOf(r))
  r = send(OWNER, { Action = "Admin.SetRules", ["from-process"] = SELF, ["Pass-Bps"] = "9000" })
  ok("a wallet naming the DAO as from-process cannot", errOf(r) == "Not authorised", errOf(r))
  r = deliver(OTHER, { Action = "Admin.SetRules", ["Pass-Bps"] = "9000" })
  ok("another process cannot set rules", errOf(r) == "Not authorised", errOf(r))
  local gone = { "Admin.Transfer", "Admin.Renounce" }
  for _, name in ipairs(gone) do
    r = deliver(SELF, { Action = name, NewAdmin = OWNER })
    ok(name .. " no longer exists", errOf(r) and errOf(r):find("unknown action", 1, true) ~= nil, errOf(r))
  end
  r = deliver(SELF, { Action = "Admin.SetRules", ["Dao-Token"] = OTHER })
  ok("the token never changes", errOf(r) == "Dao-Token cannot be changed by SetRules", errOf(r))
  r = deliver(SELF, { Action = "Admin.SetRules", ["Pass-Bps"] = "abc" })
  ok("a bad rule is refused whole", errOf(r) == "Pass-Bps must be a whole number", errOf(r))
  r = deliver(SELF, { Action = "Admin.SetRules" })
  ok("an empty change is refused", errOf(r) == "Name at least one rule to change", errOf(r))
  -- Named lists, not inline tables in ipairs(...): see reservedNames below.
  local floors = {
    { "Voting-Period", tostring(23 * HOUR), "cannot be voted below 86400000" },
    { "Quorum-Bps", "0", "cannot be voted below 500" },
    { "Pass-Bps", "4999", "cannot be voted below 5000" },
    { "Unstake-Delay", tostring(31 * 24 * HOUR), "cannot be voted above 2592000000" },
  }
  for _, f in ipairs(floors) do
    local change = { Action = "Admin.SetRules", ["Proposal-Deposit"] = "7" }
    change[f[1]] = f[2]
    r = deliver(SELF, change)
    ok("a vote cannot move " .. f[1] .. " past its limit", errOf(r) == f[1] .. " " .. f[3], errOf(r))
  end
  ok("a refused change leaves the rules alone", (published("daoinfo") or {}).RulesVersion == 1
    and (published("daoinfo") or {}).ProposalDeposit == "0", json.encode(published("daoinfo")))
  r = deliver(SELF, { Action = "Withdraw" })
  ok("the DAO's own push cannot use any other verb",
    errOf(r) == "This DAO acts on itself only to change its rules", errOf(r))
  r = deliver(SELF, { Action = "Admin.SetRules", ["Pass-Bps"] = "9000", ["Proposal-Deposit"] = "50",
    ["Slash-Recipient"] = TREASURY })
  ok("the DAO's own push changes rules", r and r.rulesVersion == 2 and r.rules.PassBps == 9000
    and r.rules.ProposalDeposit == "50" and r.rules.SlashRecipient == TREASURY, json.encode(r))
  ok("an open proposal keeps the rules it opened with", (proposal(old) or {}).passBps == 5000,
    json.encode(proposal(old)))

  r = send(BOB, { Action = "Propose", Title = "Vetoed one" })
  local vetoed = r and r.proposal and r.proposal.id
  ok("the deposit leaves active stake", r and r.proposal and r.proposal.deposit == "50"
    and (published("stake-" .. BOB) or {}).active == "250"
    and (published("daoinfo") or {}).TotalDeposits == "50", json.encode(r))
  send(ALICE, { Action = "Vote", Proposal = old, Side = "Yes" })
  send(BOB, { Action = "Vote", Proposal = old, Side = "No" })
  send(ALICE, { Action = "Vote", Proposal = vetoed, Side = "Yes" })
  r = send(CAROL, { Action = "Vote", Proposal = vetoed, Side = "NoWithVeto" })
  ok("NoWithVeto is a side", r and r.side == "veto" and r.weight == "300", json.encode(r))

  T = T + 2 * HOUR
  r, res = send(CAROL, { Action = "Post", Room = "missing", Text = "" })
  ok("a refused chat command still sweeps due proposals", errOf(r) ~= nil, json.encode(r))
  ok("old rules decide the old proposal: 300 yes > 50% of 550", (proposal(old) or {}).status == "passed",
    json.encode(proposal(old)))
  ok("a veto above a third of all votes vetoes", (proposal(vetoed) or {}).status == "vetoed",
    json.encode(proposal(vetoed)))
  local slash
  for key, m in pairs(res and res.results and res.results.outbox or {}) do
    if key:sub(1, 6) == "slash-" then slash = m end
  end
  ok("the vetoed deposit is sent to the slash recipient", slash and slash.target == TOKEN
    and slash.Recipient == TREASURY and slash.Quantity == "50" and slash["X-Dao-Action"] == "Slash",
    slash and json.encode(slash))
  ok("the proposer does not get it back", (published("stake-" .. BOB) or {}).active == "250"
    and (published("daoinfo") or {}).Slashed == "50"
    and (published("daoinfo") or {}).TotalDeposits == "0", json.encode(published("daoinfo")))

  r = send(BOB, { Action = "Propose", Title = "Ignored" })
  ok("bob posts another deposit", (published("stake-" .. BOB) or {}).active == "200", json.encode(r))
  T = T + 2 * HOUR
  send(CAROL, { Action = "Finalize" })
  ok("a deposit comes back when nothing vetoes", (published("stake-" .. BOB) or {}).active == "250"
    and (proposal(r and r.proposal and r.proposal.id) or {}).status == "failed-quorum")
  local ignored = r
  do

  -- Executable proposals -------------------------------------------------------------
  -- Stakes here: Alice 300, Bob 250, Carol 300. Pass-Bps 9000, deposit 50.

  local LAUNCHPAD = "LAUNCHPAD" .. string.rep("l", 34)
  local function execOf(res)
    for key, m in pairs(res and res.results and res.results.outbox or {}) do
      if key:sub(1, 5) == "exec-" then return m, key end
    end
    return nil
  end
  local function proposeWith(who, process, tags, title)
    return send(who, { Action = "Propose", Title = title or "Act", ["Exec-Process"] = process,
      ["Exec-Tags"] = tags })
  end
  local seqBefore = (published("daoinfo") or {}).Proposals

  r = send(ALICE, { Action = "Propose", Title = "Half", ["Exec-Process"] = LAUNCHPAD })
  ok("Exec-Process needs Exec-Tags", errOf(r) == "Exec-Tags is required with Exec-Process", errOf(r))
  r = send(ALICE, { Action = "Propose", Title = "Half", ["Exec-Tags"] = '{"Action":"X"}' })
  ok("Exec-Tags needs Exec-Process", errOf(r) == "Exec-Process must be a 43-character process id", errOf(r))
  r = proposeWith(ALICE, "short", '{"Action":"X"}')
  ok("Exec-Process must be a process id", errOf(r) == "Exec-Process must be a 43-character process id",
    errOf(r))
  local badPayloads = {
    { "not JSON", "{" }, { "an array", '["Action"]' }, { "an empty object", "{}" },
    { "a number value", '{"Quantity":5}' }, { "an empty value", '{"Action":""}' },
    { "a control character", '{"Reason":"a\\nb"}' }, { "a name with a space", '{"Bad Name":"x"}' },
    { "a name starting with a digit", '{"1x":"x"}' },
    { "one name twice under separators", '{"Run-Id":"1","runid":"2"}' },
    { "a value over 512 bytes", '{"Reason":"' .. string.rep("x", 513) .. '"}' },
    { "a name over 64 bytes", '{"' .. string.rep("N", 65) .. '":"x"}' },
  }
  local many = {}
  for i = 1, 17 do many[#many + 1] = '"T' .. i .. '":"v"' end
  badPayloads[#badPayloads + 1] = { "17 tags", "{" .. table.concat(many, ",") .. "}" }
  local long = {}
  for i = 1, 5 do long[#long + 1] = '"L' .. i .. '":"' .. string.rep("x", 500) .. '"' end
  badPayloads[#badPayloads + 1] = { "Exec-Tags over 2048 bytes", "{" .. table.concat(long, ",") .. "}" }
  for _, case in ipairs(badPayloads) do
    r = proposeWith(ALICE, LAUNCHPAD, case[2])
    ok("Exec-Tags with " .. case[1] .. " is refused", errOf(r) ~= nil and errOf(r):find("Exec-Tags", 1, true)
      ~= nil, errOf(r) or json.encode(r))
  end
  -- Names are checked in name order, so the refusal is the same on every Lua
  -- build whatever order its `pairs` visits them in: "Run-Id" sorts before
  -- "runid", so "runid" is the second spelling.
  for _, payload in ipairs({ '{"Run-Id":"1","runid":"2"}', '{"runid":"2","Run-Id":"1"}' }) do
    r = proposeWith(ALICE, LAUNCHPAD, payload)
    ok("a duplicate is named by name order, not table order (" .. payload .. ")",
      errOf(r) == "Exec-Tags names runid twice", errOf(r) or json.encode(r))
  end
  -- A named list: the live node's Luerl failed the whole suite (HTTP 500)
  -- with this table written inline in ipairs(...).
  local reservedNames = { "Target", "target", "From-Process", "from_process", "FromProcess", "From",
    "Owner", "Signature", "Commitments", "Commitment-Sig1", "Committer", "Id", "Anchor", "Data", "Body",
    "Device", "Path", "Method", "Status", "Scheduler", "Scheduler-Location", "Process", "Type",
    "Variant", "Data-Protocol", "Pushed-For", "From-Scheduler", "Hashpath", "Timestamp", "Ao-Types",
    "Content-Type", "X-Dao-Proposal", "X-Dao-Action", "x_dao_anything", "X-Transfer-Sequence",
    "x_transfer_sequence", "X-Reference", "xreference", "Cast" }
  for _, name in ipairs(reservedNames) do
    r = proposeWith(ALICE, LAUNCHPAD, '{"Action":"Ping","' .. name .. '":"' .. ALICE .. '"}')
    ok("Exec-Tags cannot set " .. name, errOf(r) == "Exec-Tags cannot set " .. name, errOf(r))
  end
  ok("a refused action opens nothing", (published("daoinfo") or {}).Proposals == seqBefore,
    json.encode(published("daoinfo")))

  -- Passed: sent once.
  local takeover = '{"Action":"Admin.Takeover","Launch":"l7","Creator":"' .. CAROL .. '"}'
  local raw
  r, res = proposeWith(ALICE, LAUNCHPAD, takeover, "Take over l7")
  raw = res and res.results and res.results.output and res.results.output.data
  local act = r and r.proposal and r.proposal.id
  local view = r and r.proposal and r.proposal.action
  ok("a proposal carries its action", view and view.process == LAUNCHPAD
    and view.tags.Action == "Admin.Takeover" and view.tags.Creator == CAROL and view.executed == false,
    json.encode(r))
  ok("the reply's raw text says not executed", raw and raw:find('"executed":false', 1, true) ~= nil, raw)
  ok("the published proposal shows the action", ((proposal(act) or {}).action or {}).process == LAUNCHPAD,
    json.encode(proposal(act)))
  send(ALICE, { Action = "Vote", Proposal = act, Side = "Yes" })
  r, res = send(CAROL, { Action = "Vote", Proposal = act, Side = "Yes" })
  ok("nothing is sent while voting is open", execOf(res) == nil)
  T = T + 2 * HOUR
  r, res = send(BOB, { Action = "Vote", Proposal = act, Side = "Yes" })
  ok("a late vote is refused after sweeping its proposal", errOf(r) ~= nil, json.encode(r))
  local sent, key = execOf(res)
  ok("a passed action is sent when the proposal closes", (proposal(act) or {}).status == "passed"
    and key == "exec-" .. act and sent and sent.target == LAUNCHPAD and sent.Action == "Admin.Takeover"
    and sent.Launch == "l7" and sent.Creator == CAROL and sent["X-Dao-Proposal"] == act,
    sent and json.encode(sent) or json.encode(proposal(act)))
  local _, rawPassed = published("proposals")
  ok("executed and executedAt are published as integers", ((proposal(act) or {}).action or {}).executed == true
    and rawPassed:find('"executedAt":%d+[,}]') ~= nil and not rawPassed:find("%d%.0"), rawPassed)
  r, res = send(BOB, { Action = "Finalize" })
  ok("a second Finalize sends nothing", execOf(res) == nil, res and json.encode(res.results))

  -- Rejected, vetoed, no quorum, cancelled: never sent.
  r = proposeWith(BOB, LAUNCHPAD, takeover, "Rejected")
  local rej = r and r.proposal and r.proposal.id
  send(BOB, { Action = "Vote", Proposal = rej, Side = "Yes" })
  send(ALICE, { Action = "Vote", Proposal = rej, Side = "No" })
  T = T + 2 * HOUR
  r, res = send(CAROL, { Action = "Finalize" })
  ok("a rejected action is not sent", (proposal(rej) or {}).status == "rejected" and execOf(res) == nil
    and ((proposal(rej) or {}).action or {}).executed == false, json.encode(proposal(rej)))

  r = proposeWith(CAROL, LAUNCHPAD, takeover, "Vetoed")
  local vet = r and r.proposal and r.proposal.id
  send(CAROL, { Action = "Vote", Proposal = vet, Side = "Yes" })
  send(ALICE, { Action = "Vote", Proposal = vet, Side = "NoWithVeto" })
  T = T + 2 * HOUR
  r, res = send(BOB, { Action = "Finalize" })
  ok("a vetoed action is not sent", (proposal(vet) or {}).status == "vetoed" and execOf(res) == nil,
    json.encode(proposal(vet)))

  r = proposeWith(ALICE, LAUNCHPAD, takeover, "Quiet")
  local quiet = r and r.proposal and r.proposal.id
  T = T + 2 * HOUR
  r, res = send(BOB, { Action = "Finalize" })
  ok("an action without quorum is not sent", (proposal(quiet) or {}).status == "failed-quorum"
    and execOf(res) == nil, json.encode(proposal(quiet)))

  r = proposeWith(BOB, LAUNCHPAD, takeover, "Withdrawn")
  local gone = r and r.proposal and r.proposal.id
  r, res = send(BOB, { Action = "Cancel", Proposal = gone })
  local _, res2 = send(BOB, { Action = "Finalize" })
  ok("a cancelled action is not sent", r and r.status == "cancelled" and proposal(gone) == nil
    and execOf(res) == nil and execOf(res2) == nil, json.encode(r))

  -- No action reaches the staked token: Admin.SetMinter then a minter Burn, or
  -- Gov.Approve-Code then Gov.Upgrade, would hand one vote every stake.
  local TOKEN_REFUSED = "Exec-Process cannot be the staked token"
  for _, tags in ipairs({ '{"Action":"Transfer","Recipient":"' .. ALICE .. '","Quantity":"850"}',
      '{"Action":"Burn","Quantity":"850"}', '{"Recipient":"' .. ALICE .. '"}',
      '{"Action":"Admin.SetMinter","Minter":"' .. LAUNCHPAD .. '"}', '{"Action":"Admin.Checkpoint"}',
      '{"Action":"Gov.Upgrade"}', '{"Action":"gov.approve-code","Code-Root":"' .. string.rep("a", 64) .. '"}',
      '{"Action":"Gov.Set-Dao","Dao":"' .. LAUNCHPAD .. '"}' }) do
    r = proposeWith(ALICE, TOKEN, tags, "Token")
    ok("an action to the staked token is refused: " .. tags, errOf(r) == TOKEN_REFUSED, json.encode(r))
  end
  r = proposeWith(ALICE, LAUNCHPAD, '{"Action":"Admin.X","Epoch":"9"}', "Epoch")
  ok("an action cannot set the scheduler's epoch", errOf(r) == "Exec-Tags cannot set Epoch", errOf(r))
  r = proposeWith(ALICE, SELF, '{"Action":"Unstake"}', "Self unstake")
  ok("an action to the DAO itself can only be Admin.SetRules",
    errOf(r) == "An action addressed to this DAO can only be Admin.SetRules", errOf(r))

  -- A passed self-proposal: the DAO sends Admin.SetRules to itself, and the
  -- node delivers it back as a push from the DAO's own id.
  local twoDays = tostring(2 * 24 * HOUR)
  r = proposeWith(ALICE, SELF, '{"Action":"Admin.SetRules","Voting-Period":"' .. twoDays .. '"}', "Self rules")
  local selfP = r and r.proposal and r.proposal.id
  ok("a self-proposal to change the rules opens", selfP ~= nil, json.encode(r))
  local voters = { ALICE, BOB, CAROL }
  for _, who in ipairs(voters) do send(who, { Action = "Vote", Proposal = selfP, Side = "Yes" }) end
  T = T + 2 * HOUR
  r, res = send(BOB, { Action = "Finalize" })
  local selfSent = execOf(res)
  ok("a passed self-proposal sends Admin.SetRules to the DAO", (proposal(selfP) or {}).status == "passed"
    and selfSent and selfSent.target == SELF and selfSent.Action == "Admin.SetRules",
    selfSent and json.encode(selfSent) or json.encode(proposal(selfP)))
  local version = (published("daoinfo") or {}).RulesVersion
  local push = {}
  for k, v in pairs(selfSent or {}) do if k ~= "target" then push[k] = v end end
  r = deliver(SELF, push)
  local _, rawRules = published("daoinfo")
  ok("the pushed SetRules applies", r and r.rulesVersion == version + 1
    and rawRules and rawRules:find('"VotingPeriod":' .. twoDays, 1, true) ~= nil, rawRules)

  -- The proposal floor: a threshold of zero still needs 1% of all stake.
  r = deliver(SELF, { Action = "Admin.SetRules", ["Proposal-Threshold"] = "0", ["Proposal-Deposit"] = "0" })
  ok("a vote can set threshold and deposit to zero", r and r.rules and r.rules.ProposalThreshold == "0"
    and r.rules.ProposalDeposit == "0", json.encode(r))
  local SYBIL = "SYBIL" .. string.rep("s", 38)
  local ERIN = "ERIN" .. string.rep("e", 39)
  stake(SYBIL, 1)
  local info = published("daoinfo") or {}
  local floor = (math.tointeger(tonumber(info.TotalStaked)) + 99) // 100
  ok("the requirement is published: 1% of active stake", info.ProposalFloorBps == 100
    and info.ProposalRequirement == string.format("%d", floor), json.encode(info))
  r = send(SYBIL, { Action = "Propose", Title = "Slot filler" })
  ok("one atom of stake cannot take a proposal slot", errOf(r) and errOf(r):find(
    "needs " .. string.format("%d", floor) .. " staked", 1, true) ~= nil, errOf(r))

  -- Stake that arrives after a proposal opened does not vote on it.
  r = send(CAROL, { Action = "Propose", Title = "Late money" })
  local late = r and r.proposal and r.proposal.id
  stake(SYBIL, 1000)
  stake(ERIN, 500)
  r = send(SYBIL, { Action = "Vote", Proposal = late, Side = "Yes" })
  ok("only the stake held before a proposal opened votes on it", r and r.weight == "1", json.encode(r))
  r = send(ERIN, { Action = "Vote", Proposal = late, Side = "Yes" })
  ok("stake credited after a proposal opened cannot vote on it",
    errOf(r) == "Stake credited after " .. tostring(late) .. " opened cannot vote on it", errOf(r))
  local erinStake, rawErin = published("stake-" .. ERIN)
  ok("stake-<address> shows the recent stake", erinStake and erinStake.recent == "500"
    and rawErin:find('"recentAt":%d+[,}]') ~= nil, rawErin)
  T = T + 3 * 24 * HOUR
  send(CAROL, { Action = "Finalize" })
  r = send(ALICE, { Action = "Propose", Title = "Next one" })
  r = send(ERIN, { Action = "Vote", Proposal = r and r.proposal and r.proposal.id, Side = "No" })
  ok("it votes on every proposal opened after it arrived", r and r.weight == "500", json.encode(r))
  ok("and is ordinary stake once nothing older is open", (published("stake-" .. ERIN) or {}).recent == nil,
    json.encode(published("stake-" .. ERIN)))

  -- Replay protection is bounded: the oldest references give way to a floor.
  for i = 1, 256 do
    deliver(TOKEN, { Action = "Credit-Notice", Sender = ERIN, Quantity = "1", ["Process-Transfer-Protocol"] = SEQUENCED,
      Reference = "t" .. string.format("%d", 500000 + i) })
  end
  ok("at most 256 references are remembered, the busiest sender giving way",
    DaoState.creditCount == 256 and DaoState.creditFloor == 0 and (DaoState.creditFloors[ERIN] or 0) > 500000,
    tostring(DaoState.creditCount) .. " " .. tostring(DaoState.creditFloors[ERIN]))
  local staked = (published("daoinfo") or {}).TotalStaked
  r = stake(ERIN, 5, "t1")
  ok("a forgotten reference is still a replay", r and r.staked == "unchanged", json.encode(r))
  r = stake(ERIN, 5, "t500256")
  ok("a remembered one is too", r and r.staked == "unchanged"
    and (published("daoinfo") or {}).TotalStaked == staked, json.encode(r))
  r = stake(ERIN, 5, "t600000")
  ok("a new reference stakes", r and r.staked == "5", json.encode(r))
  -- One sender's deposits never move another's floor: a stranger's notice
  -- that arrives late, below the busy sender's floor, still stakes.
  r = stake(CAROL, 5, "t400001")
  ok("another sender's late notice is not pushed under the floor", r and r.staked == "5", json.encode(r))
  r = stake(ERIN, 5, "not-a-sequence")
  ok("a reference that is no transfer sequence is quarantined", errOf(r)
    and errOf(r):find("not a transfer sequence", 1, true) ~= nil, errOf(r))

  -- Refusals that change nothing ---------------------------------------------------
  -- Each asserts the raw reply and that the record it would have moved is as it was.
  do
    local function rawOf(res) return res and res.results and res.results.output and res.results.output.data end
    local function snap(who) return select(2, published("stake-" .. who)) end
    local bobBefore, infoBefore = snap(BOB), select(2, published("daoinfo"))

    -- Quantity: every way a number can be wrong.
    local quantities = {
      { "abc", "Quantity is in atoms: use a whole number" }, { "1e300", "Quantity is in atoms: use a whole number" }, { "1e3", "Quantity is in atoms: use a whole number" },
      { "9007199254740992", "Quantity is out of range: at most 2^53 - 1 atoms" }, { "0", "Quantity must be positive" },
      { "-5", "Quantity is in atoms: use a whole number" },
    }
    for _, case in ipairs(quantities) do
      local _, res = send(BOB, { Action = "Unstake", Quantity = case[1] })
      ok("an unstake of '" .. case[1] .. "' is refused: " .. case[2],
        rawOf(res) == '{"error":"' .. case[2] .. '"}' and snap(BOB) == bobBefore, rawOf(res))
    end
    -- An empty or absent Quantity names no amount: refused, never "everything".
    for label, fields in pairs({ empty = { Action = "Unstake", Quantity = "" }, absent = { Action = "Unstake" } }) do
      local _, res = send(BOB, fields)
      ok("an unstake with an " .. label .. " Quantity is refused, nothing moves",
        rawOf(res) == '{"error":"Quantity is required"}' and snap(BOB) == bobBefore
          and select(2, published("daoinfo")) == infoBefore, rawOf(res))
    end

    -- The token's notice with no Quantity: its tokens moved, so it is quarantined, never staked.
    local quarantined = (published("daoinfo") or {}).Quarantined
    local _, noQty = deliver(TOKEN, { Action = "Credit-Notice", Sender = BOB, Reference = "t650000" })
    ok("a Credit-Notice with no Quantity is quarantined, not staked",
      rawOf(noQty) == '{"error":"Quarantined: Quantity is required"}' and snap(BOB) == bobBefore
        and (published("daoinfo") or {}).Quarantined == quarantined + 1, rawOf(noQty))
    infoBefore = select(2, published("daoinfo"))

    -- A stamped message no scheduler admitted names nobody, so nobody withdraws or proposes.
    for _, verb in ipairs({ "Withdraw", "Propose" }) do
      local _, res = send(BOB, { Action = verb, Title = "Relayed", ["from-process"] = OTHER })
      ok("a relayed " .. verb .. " signed by a staker's wallet acts for nobody",
        rawOf(res) == '{"error":"Unsigned messages cannot ' .. string.lower(verb) .. '"}'
          and snap(BOB) == bobBefore, rawOf(res))
    end
    ok("no refusal above moved bob's stake or the totals", snap(BOB) == bobBefore
      and select(2, published("daoinfo")) == infoBefore, select(2, published("daoinfo")))

    -- An admitted push counts only when every from-* stamp is exactly what was admitted.
    local ENTRY = "ENTRYpinned" .. string.rep("e", 32)
    local function pinned(stamps, admit, tags)
      local body = { commitments = sig(SCHED), target = SELF }
      for k, v in pairs(stamps) do body[k] = v end
      for k, v in pairs(tags) do body[string.lower(k)] = v end
      T = T + 1000
      local req = { body = body, timestamp = T }
      for k, v in pairs(admit) do req["admit-" .. k] = v end
      local res = compute(base, req, {})
      return decoded(res), res
    end
    local good = { ["from-process"] = TOKEN, ["from-entry"] = ENTRY, ["from-slot"] = "9" }
    local admitted = { process = TOKEN, entry = ENTRY, slot = "9" }
    local function with(k, v)
      local c = {}
      for kk, vv in pairs(good) do c[kk] = vv end
      c[k] = v
      return c
    end
    local stampCases = {
      { "two spellings of from-process that disagree", with("From_Process", OTHER) },
      { "a from-process the Assignment does not name", with("from-process", OTHER) },
      { "a from-entry the Assignment does not name", with("from-entry", "ENTRYother" .. string.rep("o", 33)) },
      { "a from-slot the Assignment does not name", with("from-slot", "10") },
    }
    local staked = (published("daoinfo") or {}).TotalStaked
    local erinBefore = snap(ERIN)
    for n, case in ipairs(stampCases) do
      local _, res = pinned(case[2], admitted, { Action = "Credit-Notice", Sender = ERIN, Quantity = "40",
        ["Process-Transfer-Protocol"] = SEQUENCED,
        Reference = "t" .. string.format("%d", 700000 + n) })
      ok("the token's notice with " .. case[1] .. " stakes nothing",
        rawOf(res) ~= nil and rawOf(res):find('"error"', 1, true) ~= nil and snap(ERIN) == erinBefore
          and (published("daoinfo") or {}).TotalStaked == staked, rawOf(res))
    end
    local _, res = pinned(good, admitted, { Action = "Credit-Notice", Sender = ERIN, Quantity = "40",
      ["Process-Transfer-Protocol"] = SEQUENCED, Reference = "t700009" })
    ok("the same notice with every stamp admitted stakes", rawOf(res) ~= nil
      and rawOf(res):find('"staked":"40"', 1, true) ~= nil, rawOf(res))

    -- Too many proposals open: the fourth proposer is refused and pays no deposit.
    T = T + 3 * 24 * HOUR
    send(CAROL, { Action = "Finalize" })
    local opened = {}
    for _, who in ipairs({ CAROL, ERIN, SYBIL }) do
      local p = send(who, { Action = "Propose", Title = "Filler" })
      opened[#opened + 1] = { who, p and p.proposal and p.proposal.id }
    end
    local count = (published("daoinfo") or {}).Proposals
    bobBefore = snap(BOB)
    local _, full = send(BOB, { Action = "Propose", Title = "One too many" })
    ok("a fourth open proposal is refused", rawOf(full) == '{"error":"Too many proposals are open"}'
      and (published("daoinfo") or {}).Proposals == count and snap(BOB) == bobBefore, rawOf(full))
    for _, o in ipairs(opened) do send(o[1], { Action = "Cancel", Proposal = o[2] }) end

    -- A closed proposal cannot be cancelled by its proposer.
    local _, closed = send(ALICE, { Action = "Cancel", Proposal = "p1" })
    ok("a closed proposal cannot be cancelled", rawOf(closed) == '{"error":"p1 is already closed"}'
      and (proposal("p1") or {}).status == "passed", rawOf(closed))

    -- The payout window: with the oldest unconfirmed payout 254 sequences back,
    -- a withdrawal is booked and waits, unsent, instead of being refused.
    send(BOB, { Action = "Unstake", Quantity = "10" })
    T = T + 11 * 60 * 1000
    local seq = DaoState.payoutSeq
    DaoState.payouts.stuck = { id = "stuck", account = ALICE, amount = 1, sequence = seq - 254, at = T }
    local _, waiting = send(BOB, { Action = "Withdraw" })
    ok("a full payout window books the withdrawal and holds it back",
      rawOf(waiting) ~= nil and rawOf(waiting):find('"withdrawn":"10"', 1, true) ~= nil
        and rawOf(waiting):find('"sent":false', 1, true) ~= nil
        and not (waiting.results.outbox and next(waiting.results.outbox))
        and DaoState.payoutSeq == seq + 1, rawOf(waiting))
    local _, settled = deliver(TOKEN, { Action = "Debit-Notice", ["X-Reference"] = "stuck" })
    local released = settled.results.outbox and settled.results.outbox["payout-w" .. DaoState.epoch .. "-" .. (seq + 1)]
    ok("the oldest payout's Debit-Notice sends it, the same sequence",
      released and released.Recipient == BOB and released.Quantity == "10"
        and released["X-Transfer-Sequence"] == tostring(seq + 1), rawOf(settled))

    -- A signed message counts once, near the time it was signed (fresh.lua):
    -- anyone can read it off the schedule and post the same bytes again.
    stake(BOB, 5)
    local replayed = { commitments = sig(BOB), target = SELF, Action = "Unstake", Quantity = "1" }
    -- The same request for SELF both times: the body is signed for this DAO.
    local function post() T = T + 1000; return compute(base, { body = replayed, timestamp = T, process = SELF }, {}) end
    local once = rawOf(post())
    local cooling = snap(BOB)
    local twice = rawOf(post())
    ok("a replayed signed Unstake is refused and moves nothing",
      once ~= nil and once:find('"unstaked":"1"', 1, true) ~= nil
        and twice == '{"error":"This signed message was already processed"}'
        and snap(BOB) == cooling, tostring(once) .. " | " .. tostring(twice))
    local _, old = send(BOB, { Action = "Unstake", Quantity = "1", ["Signed-At"] = tostring(T - 16 * 60 * 1000) })
    ok("a message signed more than 15 minutes ago is refused",
      rawOf(old) == '{"error":"Signed-At is more than 15 minutes from now; check the clock"}', rawOf(old))
    local _, ahead = send(BOB, { Action = "Unstake", Quantity = "1", ["Signed-At"] = tostring(T + 17 * 60 * 1000) })
    ok("so is one dated more than 15 minutes ahead",
      rawOf(ahead) == '{"error":"Signed-At is more than 15 minutes from now; check the clock"}', rawOf(ahead))
    local _, undated = send(BOB, { Action = "Unstake", Quantity = "1", ["Signed-At"] = "" })
    ok("a wallet message without Signed-At is refused",
      rawOf(undated) == '{"error":"Signed-At (unix milliseconds) is required"}', rawOf(undated))
    local spent = DaoState.fresh.count
    T = T + 16 * 60 * 1000
    send(BOB, { Action = "Info" })
    ok("spent ids are forgotten once no copy could pass the window",
      DaoState.fresh.count == 1 and spent > 1, tostring(DaoState.fresh.count) .. " of " .. tostring(spent))

    -- A VM that wakes without its globals and finds no usable checkpoint refuses
    -- everything rather than forget every stake.
    send(SCHED, { Action = "Checkpoint" })
    local savedState, savedCheckpoint, savedCommit = DaoState, base.daostate, base.daocommit
    infoBefore = select(2, published("daoinfo"))
    DaoState, base.daostate = nil, nil
    local _, missing = send(BOB, { Action = "Info" })
    ok("a cold VM with no checkpoint refuses", rawOf(missing) == '{"error":"Checkpoint is missing"}'
      and DaoState == nil and select(2, published("daoinfo")) == infoBefore, rawOf(missing))
    base.daostate, base.daocommit = savedCheckpoint, '{"revision":999999999}'
    local _, stale = send(BOB, { Action = "Info" })
    ok("a cold VM whose checkpoint is behind the commit refuses",
      rawOf(stale) ~= nil and rawOf(stale):find('{"error":"Checkpoint is stale: revision ', 1, true) == 1
        and rawOf(stale):find(" is behind 999999999", 1, true) ~= nil and DaoState == nil, rawOf(stale))
    base.daocommit = savedCommit
    local back = send(BOB, { Action = "Info" })
    ok("the true checkpoint restores every stake", back and back.TotalStaked == json.decode(infoBefore).TotalStaked
      -- +1: the Info itself is a signed message, and spending it is state.
      and DaoState ~= nil and DaoState.revision == savedState.revision + 1, json.encode(back))
  end
  end
  r = ignored

  end

  if part == "chat" then
  -- Chat (products/yap/contracts/chat.lua, embedded) ----------------------------------

  local DAO = "yapDAO" .. string.rep("d", 37)
  local pid = r and r.proposal and r.proposal.id
  local function talk(who, tags)
    T = T + 5000
    return send(who, tags)
  end
  local function room(id)
    local rooms, raw = published("chat")
    return (rooms or {})[id] or {}, raw
  end

  local _, rawChat = published("chat")
  ok("chat is one published key", rawChat ~= nil and base["chat-0"] == nil, rawChat)
  r = talk(ALICE, { Action = "Post", Room = DAO, Text = "gm" })
  local lines, raw = room("dao")
  ok("a wallet posts to the DAO's room", #lines == 1 and lines[1].a == ALICE and lines[1].m == "gm",
    json.encode(r))
  ok("line ids and times are published as integers", raw:find('"id":%d+[,}]') ~= nil
    and raw:find('"at":%d+[,}]') ~= nil and raw:find("%d%.%d") == nil, raw)
  local first = lines[1].id

  r = talk(BOB, { Action = "Post", Room = DAO .. ":" .. pid, Text = "yes on this", ReplyTo = tostring(first) })
  ok("a reply must name a line in the same room", errOf(r) and errOf(r):find("ReplyTo") ~= nil, errOf(r))
  talk(BOB, { Action = "Post", Room = DAO, Text = "gm back", ReplyTo = tostring(first) })
  lines = room("dao")
  ok("a reply names its line", #lines == 2 and lines[2].r == first, json.encode(lines))
  r = talk(BOB, { Action = "Post", Room = DAO .. ":" .. pid, Text = "proposal room" })
  ok("a proposal is a room of its own", #room(pid) == 1, json.encode(r))
  r = send(BOB, { Action = "Post", Room = DAO, Text = "too fast" })
  ok("one line per wallet per three seconds", errOf(r) == "Slow down", errOf(r))
  r = talk(BOB, { Action = "Post", Room = DAO .. ":p999", Text = "x" })
  ok("a proposal that does not exist has no room", errOf(r) == "No such room", errOf(r))
  r = talk(ALICE, { Action = "Post", Room = "not-a-room", Text = "x" })
  ok("a room is a process id", errOf(r) ~= nil, errOf(r))
  r = talk(ALICE, { Action = "Post", Room = DAO, Text = string.rep("x", 281) })
  ok("text is at most 280 bytes", errOf(r) and errOf(r):find("280") ~= nil, errOf(r))
  r = talk(ALICE, { Action = "Post", Room = DAO, Text = "a\nb" })
  ok("control characters are refused", errOf(r) ~= nil, errOf(r))
  r = deliver(TOKEN, { Action = "Post", Room = DAO, Text = "spoof" })
  ok("a process delivery is not a wallet", errOf(r) == "Unsigned messages cannot chat", errOf(r))
  do
    local _, chatBefore = published("chat")
    local _, res = talk(ALICE, { Action = "Post", Room = DAO })
    local rawPost = res and res.results and res.results.output and res.results.output.data
    ok("a post with no Text is refused", rawPost == '{"error":"Text is required"}'
      and select(2, published("chat")) == chatBefore, rawPost)
    r = deliver(TOKEN, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "up" })
    ok("a process delivery cannot react", errOf(r) == "Unsigned messages cannot react"
      and select(2, published("chat")) == chatBefore, errOf(r))
    r = talk(BOB, { Action = "React", Room = DAO, Line = "999999", Reaction = "up" })
    ok("a reaction to a line that does not exist is refused", errOf(r) == "No such line"
      and select(2, published("chat")) == chatBefore, errOf(r))
    r = talk(BOB, { Action = "React", Room = DAO .. ":p999", Line = tostring(first), Reaction = "up" })
    ok("a reaction in a room that does not exist is refused", errOf(r) == "No such line"
      and select(2, published("chat")) == chatBefore, errOf(r))
  end
  r = talk(CAROL, { Action = "Post", Room = DAO, Text = "no stake" })
  ok("a wallet without active stake cannot post", errOf(r) == "Only stakers can chat", errOf(r))
  r = talk(CAROL, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "up" })
  ok("nor react", errOf(r) == "Only stakers can chat", errOf(r))

  r = talk(BOB, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "fire" })
  lines, raw = room("dao")
  ok("a reaction is published as a count", lines[1].x and lines[1].x.fire == 1
    and raw:find('"x":{"fire":1}', 1, true) ~= nil, raw)
  ok("who reacted stays in state, unpublished", raw:find('"v"', 1, true) == nil
    and #DaoState.chat.rooms.dao.lines[1].v == 1, raw)
  r = send(BOB, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "up" })
  ok("one reaction per wallet per three seconds", errOf(r) == "Slow down", errOf(r))
  talk(BOB, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "fire" })
  ok("reacting again takes it back", room("dao")[1].x == nil
    and DaoState.chat.rooms.dao.lines[1].v == nil, json.encode(room("dao")[1]))
  r = talk(BOB, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "rocket" })
  ok("only the fixed reactions exist", errOf(r) ~= nil, errOf(r))

  -- At most fifty reactions a line, whatever their kind.
  local crowd = {}
  for i = 1, 49 do
    crowd[i] = string.format("W%02d", i) .. string.rep("w", 40)
    stake(crowd[i], 1)
  end
  crowd[50] = ALICE
  for _, w in ipairs(crowd) do talk(w, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "up" }) end
  ok("fifty wallets react", (room("dao")[1].x or {}).up == 50, json.encode(room("dao")[1]))
  r = talk(BOB, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "eyes" })
  ok("a line takes at most fifty reactions", errOf(r) == "That line has all the reactions it can take", errOf(r))
  talk(ALICE, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "up" })
  r = talk(BOB, { Action = "React", Room = DAO, Line = tostring(first), Reaction = "eyes" })
  ok("taking one back makes room", r and r.On == true and (room("dao")[1].x or {}).up == 49
    and (room("dao")[1].x or {}).eyes == 1, json.encode(room("dao")[1]))

  -- A line written when reactions were wallet lists reads and toggles as counts.
  local second = DaoState.chat.rooms.dao.lines[2]
  second.x = { laugh = { ALICE, BOB } }
  r = talk(ALICE, { Action = "React", Room = DAO, Line = tostring(second.id), Reaction = "laugh" })
  ok("a wallet-list line becomes counts and its wallets can still take theirs back", r and r.On == false
    and (room("dao")[2].x or {}).laugh == 1 and #second.v == 1, json.encode(room("dao")[2]))

  -- Who reacted is the whole address. The old 32-bit base-31 hash let two
  -- addresses collide with no search at all: raising one character by 1 and
  -- lowering the next by 31 ("Aa" -> "BB") leaves the polynomial unchanged.
  do
    local function oldHash(who, kind)
      local h, text = 0, who .. "|" .. kind
      for i = 1, #text do h = (h * 31 + string.byte(text, i)) % 4294967291 end
      return h
    end
    local X1 = ("CollideAa" .. string.rep("c", 43)):sub(1, 43)
    local X2 = ("CollideBB" .. string.rep("c", 43)):sub(1, 43)
    stake(X1, 1)
    stake(X2, 1)
    ok("the two addresses collide under the old hash", X1 ~= X2 and oldHash(X1, "fire") == oldHash(X2, "fire"))
    talk(X1, { Action = "React", Room = DAO, Line = tostring(second.id), Reaction = "fire" })
    local _, rawRoom = room("dao")
    r = talk(X2, { Action = "React", Room = DAO, Line = tostring(second.id), Reaction = "fire" })
    _, rawRoom = room("dao")
    ok("a colliding wallet adds its own reaction instead of taking another's back", r and r.On == true
      and rawRoom:find('"fire":2', 1, true) ~= nil, rawRoom)
    r = talk(X2, { Action = "React", Room = DAO, Line = tostring(second.id), Reaction = "fire" })
    _, rawRoom = room("dao")
    ok("and takes back only its own", r and r.On == false and rawRoom:find('"fire":1', 1, true) ~= nil
      and second.v[#second.v] == X1 .. "|fire", json.encode(second.v))

    -- An entry saved in the old hash form (a checkpoint from before) still
    -- counts and still fills the line, and no wallet can match it any more.
    second.v[#second.v + 1] = oldHash(X1, "eyes")
    second.x.eyes = 1
    r = talk(X2, { Action = "React", Room = DAO, Line = tostring(second.id), Reaction = "eyes" })
    _, rawRoom = room("dao")
    ok("an old hash entry is not taken back by a colliding wallet", r and r.On == true
      and rawRoom:find('"eyes":2', 1, true) ~= nil, rawRoom)
    talk(X2, { Action = "React", Room = DAO, Line = tostring(second.id), Reaction = "eyes" })
    _, rawRoom = room("dao")
    ok("the old entry keeps counting", rawRoom:find('"eyes":1', 1, true) ~= nil
      and second.v[#second.v] == oldHash(X1, "eyes"), rawRoom)
  end

  r = talk(OWNER, { Action = "Admin.Remove", Room = DAO, Line = tostring(first) })
  ok("the contract has no chat removal", errOf(r) and errOf(r):find("unknown action", 1, true) ~= nil
    and #room("dao") == 2, errOf(r))

  for i = 1, 55 do talk(ALICE, { Action = "Post", Room = DAO, Text = "line " .. i }) end
  lines = room("dao")
  ok("a room keeps its last fifty lines", #lines == 50 and lines[50].m == "line 55"
    and lines[1].m == "line 6", tostring(#lines) .. " " .. tostring(lines[1] and lines[1].m))

  -- Cancelled proposals are deleted: fifty of them push nothing out.
  for _ = 1, 50 do
    local opened = send(BOB, { Action = "Propose", Title = "Withdrawn" })
    send(BOB, { Action = "Cancel", Proposal = opened and opened.proposal and opened.proposal.id })
  end
  ok("cancelled proposals never evict a closed result", proposal(pid) ~= nil and #room(pid) == 1
    and #DaoState.closedIds == 1, json.encode(DaoState.closedIds))
  -- Fifty more closed proposals push the first one out, and its room with it.
  for _ = 1, 50 do
    send(BOB, { Action = "Propose", Title = "Filler" })
    T = T + 2 * HOUR
    send(BOB, { Action = "Finalize" })
  end
  ok("a proposal's room goes with the proposal", proposal(pid) == nil and #room(pid) == 0
    and #room("dao") == 50, json.encode(proposal(pid)))

  r = send(OWNER, { Action = "Admin.SetRules", ["Pass-Bps"] = "6000" })
  ok("the spawner has no power", errOf(r) == "Not authorised", errOf(r))

  -- Checkpoint and restore ------------------------------------------------------------

  r = send(BOB, { Action = "Checkpoint" })
  ok("a wallet cannot force a checkpoint", errOf(r) == "Only this DAO's scheduler can force a checkpoint",
    json.encode(r))
  r = send(SCHED, { Action = "Checkpoint" })
  ok("the DAO's scheduler can", r and r.error == nil and type(r.checkpoint) == "boolean", json.encode(r))
  r = send(SCHED, { Action = "Checkpoint" })
  ok("a checkpoint of unchanged state is a no-op", r and r.checkpoint == false, json.encode(r))
  local before = published("daoinfo")
  DaoState = nil
  r = send(BOB, { Action = "Info" })
  ok("a cold VM restores every stake from the checkpoint", r and before
    and r.TotalStaked == before.TotalStaked and r.Stakers == before.Stakers, json.encode(r))
  r = send(BOB, { Action = "Unstake", Quantity = "1" })
  ok("restored stake is live", r and r.unstaked == "1", json.encode(r))
  talk(ALICE, { Action = "Post", Room = DAO, Text = "after restore" })
  local restored = room("dao")
  ok("a cold VM restores the chat", #restored == 50 and restored[1].m == "line 7"
    and restored[50].m == "after restore", json.encode(restored[1]))

  end

  if part == "core" then
    -- lua-patch@1.0: a Yap or Rugless DAO runs the shared module, whose
    -- bootstrap carries no definition. The definition is its own spawn
    -- message, which the schedule hands it as slot 0: nothing is resolved.
    local spawnMsg = { ["dao-name"] = "Frog DAO", ["dao-token"] = TOKEN, ["dao-ticker"] = "FROG",
      ["dao-denomination"] = "6", ["proposal-threshold"] = "100", ["voting-period"] = tostring(HOUR),
      ["quorum-bps"] = "1000", ["pass-bps"] = "5000", ["max-active-proposals"] = "3",
      ["unstake-delay"] = "0" }
    local keepAo, asked = ao, {}
    -- The spawn message as the node served it to a resolve, for the old reader.
    local function resolver(answers)
      return { resolve = function(path)
        asked[#asked + 1] = path
        local key = answers and path:match("^/" .. SELF .. "/(.+)$")
        if key and spawnMsg[key] then return "ok", spawnMsg[key] end
        return "error", "not_found"
      end }
    end
    local boot
    local function run(body, slot)
      T = T + 1000
      local res = compute(boot, { process = SELF, slot = slot, timestamp = T, body = body }, {})
      local value, raw = decoded(res)
      return value, raw, res
    end
    local function info() return run({ commitments = sig(ALICE), target = SELF, Action = "Info" }) end
    --- The spawn: one signature, whose id is the process id.
    local function spawnBody(def, commitments)
      local body = { commitments = commitments or { [SELF] = { committer = OWNER, alg = "rsa-pss-sha512" } },
        type = "Process" }
      for k, v in pairs(def) do body[k] = v end
      return body
    end
    --- Spawn, stake 50 and unstake it: the payout's outbox, canonical.
    local T0 = T
    local function lifecycle(answers)
      DaoState, asked, T = nil, {}, T0
      boot = { process = { commitments = sig(SCHED), ["scheduler-location"] = SCHED }, ["scheduler-location"] = SCHED }
      ao = resolver(answers)
      run(spawnBody(spawnMsg), 0)
      run({ commitments = sig(SCHED), ["from-process"] = TOKEN, target = SELF, action = "Credit-Notice",
        sender = ALICE, quantity = "50", reference = "t1", ["process-transfer-protocol"] = "sequenced-v1" }, 1)
      local _, unstaked, res = run({ commitments = sig(ALICE), target = SELF, Action = "Unstake", Quantity = "50" }, 2)
      local keys = {}
      for k, m in pairs(res and res.results and res.results.outbox or {}) do keys[#keys + 1] = k .. "=" .. encode(m) end
      table.sort(keys)
      return table.concat(keys, ";"), unstaked
    end
    local live = lifecycle(true)
    local alone, unstaked = lifecycle(false)
    ok("a bootstrap-only DAO acts the same with every cross-process read failing",
      alone == live and alone:find('"Recipient":"' .. ALICE .. '"', 1, true) ~= nil, alone .. "  vs  " .. live)
    ok("because it reads its definition from its own spawn message, resolving nothing",
      #asked == 0 and unstaked:find('"unstaked":"50"', 1, true) ~= nil, unstaked)
    local got, text = info()
    ok("a bootstrap-only module configures from slot 0",
      got and got.Configured == true and got.Name == "Frog DAO" and got.Token == TOKEN
      and string.find(text, '"Denomination":6', 1, true) ~= nil, text)
    -- A definition carried by any other message is nobody's.
    DaoState = nil
    boot = { process = { commitments = sig(SCHED), ["scheduler-location"] = SCHED }, ["scheduler-location"] = SCHED }
    local sybil = spawnBody(spawnMsg, sig(ALICE))
    sybil.target = SELF
    run(sybil, 1)
    got, text = info()
    ok("definition tags on a message that is not the spawn configure nothing, for good",
      got and got.Configured == false and DaoState.configProblem ~= nil, text)
    -- A definition that is wrong never configures.
    spawnMsg["dao-admin"] = OWNER
    lifecycle(false)
    got, text = info()
    ok("a spawn naming Dao-Admin never configures", got and got.Configured == false
      and DaoState.configProblem == "Dao-Admin is not supported: the DAO is its own admin", text)
    ao = keepAo
  end

  if part == "core" then
    -- A token that does not declare sequenced-v1 on its notices is asked by
    -- behaviour: the sequence probe. Each case is a fresh DAO on token T2,
    -- whose notices the test plays as that token's code would send them.
    local T2 = "TOKENtwo" .. string.rep("t", 35)
    local rules2 = {}
    for k, v in pairs(RULES) do rules2[k] = v end
    rules2["Dao-Token"] = T2
    local function freshDao()
      DaoState = nil
      base = { process = definition(rules2), ["scheduler-location"] = SCHED }
    end
    local n2 = 0
    local function stake2(who, amount)
      n2 = n2 + 1
      return deliver(T2, { Action = "Credit-Notice", Sender = who, Quantity = tostring(amount),
        Reference = "t" .. string.format("%d", n2) })
    end
    local function outboxOf(res)
      local list = {}
      for k, m in pairs(res and res.results and res.results.outbox or {}) do list[#list + 1] = { key = k, m = m } end
      table.sort(list, function(a, b) return a.key < b.key end)
      return list
    end
    local function info2() return published("daoinfo") or {} end
    -- As the token sends them: X- tags forwarded, lowercased in delivery.
    local function debit(m, duplicate)
      return deliver(T2, { Action = "Debit-Notice", Recipient = m.Recipient, Quantity = m.Quantity,
        ["X-Reference"] = m["X-Reference"], ["X-Transfer-Sequence"] = m["X-Transfer-Sequence"],
        ["X-Dao-Action"] = m["X-Dao-Action"], Duplicate = duplicate and "true" or nil,
        TransferSequence = duplicate and m["X-Transfer-Sequence"] or nil })
    end

    -- An RNG-like token: dedupes, declares nothing on its notices.
    freshDao()
    local r1, res1 = stake2(ALICE, 100)
    local probe = outboxOf(res1)
    ok("an undeclared stake is held, not credited, and starts the probe",
      r1 and r1.held == "100" and info2().TotalStaked == "0" and info2().TokenSequenced == "probing"
        and info2().HeldStakes == 1, json.encode(r1))
    ok("the probe pays the staker one atom twice under one X-Transfer-Sequence",
      #probe == 2 and probe[1].m.Recipient == ALICE and probe[1].m.Quantity == "1"
        and probe[1].m.target == T2 and probe[2].m.Recipient == ALICE
        and probe[1].m["X-Transfer-Sequence"] == probe[2].m["X-Transfer-Sequence"]
        and probe[1].m["X-Reference"] == probe[2].m["X-Reference"], json.encode(probe))
    local _, resB = stake2(BOB, 50)
    ok("stakes queue while the probe is out, and start no second probe",
      info2().HeldStakes == 2 and #outboxOf(resB) == 0, json.encode(outboxOf(resB)))
    local forged = deliver(OTHER, { Action = "Debit-Notice", ["X-Reference"] = probe[1].m["X-Reference"],
      Duplicate = "true" })
    ok("a Duplicate from any process but the token is ignored",
      forged and forged.error == "Not authorised" and info2().TokenSequenced == "probing", json.encode(forged))
    debit(probe[1].m, false)
    local proven = debit(probe[2].m, true)
    ok("the token's Duplicate answer to the repeat proves it, and credits every held stake",
      proven and proven.outcome == "proven" and info2().TokenSequenced == "proven"
        and info2().TotalStaked == "149" and info2().HeldStakes == 0, json.encode(info2()))
    local later = stake2(CAROL, 7)
    ok("once proven, later stakes credit directly", later and later.staked == "7"
      and info2().TotalStaked == "156", json.encode(later))

    -- A lost probe is re-sent from state until the token answers.
    freshDao()
    local _, resL = stake2(ALICE, 10)
    local lost = outboxOf(resL)
    local early = send(DAVE, { Action = "Resend-Payout", Payout = lost[1].m["X-Reference"] })
    ok("the probe is not resent inside a minute", early and early.error == "Resent recently; try again shortly",
      json.encode(early))
    T = T + 60000
    local _, resR = send(DAVE, { Action = "Resend-Payout" })
    local again = outboxOf(resR)
    ok("a minute later anyone's resend sends both again, same sequence",
      #again == 2 and again[1].m["X-Transfer-Sequence"] == lost[1].m["X-Transfer-Sequence"]
        and again[2].m["X-Reference"] == lost[1].m["X-Reference"], json.encode(again))
    -- The first send had landed: both resends are repeats.
    debit(again[1].m, true)
    ok("and its Duplicate answer proves the token, charging the prober one atom",
      info2().TokenSequenced == "proven" and info2().TotalStaked == "9", json.encode(info2()))

    -- A token that does not dedupe pays both atoms: refused for good.
    freshDao()
    local _, resN = stake2(ALICE, 100)
    local naive = outboxOf(resN)
    stake2(BOB, 30)
    debit(naive[1].m, false)
    local refused = debit(naive[2].m, false)
    ok("a token that pays the repeat is refused, and nothing is credited",
      refused and refused.outcome == "refused" and info2().TokenSequenced == "refused"
        and info2().TotalStaked == "0" and info2().HeldStakes == 2, json.encode(info2()))
    local after = stake2(CAROL, 5)
    ok("its later stakes are held too", after and after.error ~= nil and after.error:find("Return-Stake", 1, true) ~= nil
      and info2().TotalStaked == "0", json.encode(after))
    local _, resRet = send(ALICE, { Action = "Return-Stake" })
    local back = outboxOf(resRet)
    ok("a staker takes back what is held, less the two atoms the token already paid them",
      #back == 1 and back[1].m.Recipient == ALICE and back[1].m.Quantity == "98", json.encode(back))
    local none = send(ALICE, { Action = "Return-Stake" })
    ok("once", none and none.error == "Nothing is held for you", json.encode(none))
    T = T + 60000
    local noResend = send(DAVE, { Action = "Resend-Payout", Payout = back[1].m["X-Reference"] })
    ok("and nothing through a token that does not dedupe is ever resent",
      noResend and noResend.error ~= nil and noResend.error:find("not known", 1, true) ~= nil, json.encode(noResend))
    local _, resBob = send(BOB, { Action = "Return-Stake" })
    ok("every staker can take theirs back", #outboxOf(resBob) == 1
      and outboxOf(resBob)[1].m.Quantity == "30", json.encode(outboxOf(resBob)))

    -- A declaring token never needs the probe.
    freshDao()
    local _, resD = deliver(T2, { Action = "Credit-Notice", Sender = ALICE, Quantity = "10", Reference = "t1",
      ["Process-Transfer-Protocol"] = "sequenced-v1" })
    ok("a token that declares sequenced-v1 on its notice skips the probe",
      info2().TokenSequenced == "declared" and info2().TotalStaked == "10" and #outboxOf(resD) == 0,
      json.encode(info2()))
  end

  out[#out + 1] = string.format("%d passed, %d failed", passed, failed)
  return table.concat(out, "\n")
end

function daotest() return suite("core") end
function daochattest() return suite("chat") end

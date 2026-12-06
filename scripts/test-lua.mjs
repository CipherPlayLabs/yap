// Run the Yap launchpad suite offline, on the aos Lua VM (@permaweb/ao-loader),
// over the exact module deploy.mjs spawns: gov.lua, json.lua, jsonenc.lua and
// yap.lua, then the suite. Free and needs no node.
//
//   node products/yap/scripts/test-lua.mjs            the contract entry (5.3a shape)
//   node products/yap/scripts/test-lua.mjs --53b      the lua-patch bundle deploy.mjs spawns
//
// --53b loads yap53bModuleSources() (lua53b.lua wrapped round the contract) and
// drives the same suite through its two-argument entry, then a one-argument
// request, the way lua-patch@1.0 / lua-atomic@1.0 call it, checking patches.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AoLoader from '@permaweb/ao-loader';
import { yapModuleSources, yap53bModuleSources } from './bundles.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WASM = path.join(ROOT, 'vendor', 'AOS.wasm');
const suite = fs.readFileSync(path.join(HERE, '..', 'contracts', 'yap_test.lua'), 'utf8');
const OWNER = 'ADMINxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const SCHED = 'SCHEDulerxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const PAD = 'yapPADxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const REF = 'yapREFxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';

// The one-argument request round: spawn, Info, a refused Register, all as
// requests with no base, so the patches are what a node would apply.
const PATCH_ROUND = `
function yappatchtest()
  local out, passed, failed = {}, 0, 0
  local function ok(label, cond, extra)
    if cond then passed = passed + 1 else failed = failed + 1 end
    out[#out + 1] = (cond and "PASS  " or "FAIL  ") .. label .. (extra ~= nil and ("  <- " .. tostring(extra)) or "")
  end
  YapState, GovState = nil, { dao = "", wallet = true, approved = "", code = { sha = "", version = 0 } }
  local function paths(res)
    local p = {}
    for _, patch in ipairs(res.patches or {}) do p[patch.path] = patch.value end
    return p
  end
  -- As a client signs: an id of its own, and Signed-At (fresh.lua).
  local n = 0
  local signed = function(who, tags, at)
    n = n + 1
    local b = { commitments = { ["c" .. n] = { committer = who, alg = "rsa-pss-sha512", committed = { "target" } } },
      target = "${PAD}", ["signed-at"] = tostring(at) }
    for k, v in pairs(tags) do b[k] = v end
    return b
  end
  local res = compute({ body = signed("${OWNER}", { Action = "Info" }, 1), process = "${PAD}", slot = 0, timestamp = 1 })
  local p = paths(res)
  ok("slot 0 patches /yapinfo", type(p["/yapinfo"]) == "string" and p["/yapinfo"]:find('"Daos":0', 1, true) ~= nil, p["/yapinfo"])
  local all = true
  for b = 0, 15 do if p["/daos-" .. b] ~= "[]" then all = false end end
  ok("slot 0 patches all 16 buckets", all)
  ok("the bootstrap names the reference", p["/yapinfo"]:find('"Reference":"${REF}"', 1, true) ~= nil, p["/yapinfo"])
  ok("the reply is published in the replies ring", type(p["/replies-0"]) == "string", p["/replies-0"])
  res = compute({ body = signed("${OWNER}", { Action = "Register", Dao = "yapshort" }, 2), process = "${PAD}", slot = 1, timestamp = 2 })
  p = paths(res)
  ok("a refused Register patches no state", p["/yapinfo"] == nil and p["/daos-0"] == nil)
  ok("its error is the reply", res.results.output.data == '{"error":"Dao must be a 43-character process id"}', res.results.output.data)
  res = compute({ body = signed("${OWNER}", { Action = "Gov.Set-Dao", Dao = "${REF}" }, 3), process = "${PAD}", slot = 2, timestamp = 3 })
  p = paths(res)
  ok("Gov.Set-Dao from the bootstrap owner republishes yapinfo", type(p["/yapinfo"]) == "string"
    and p["/yapinfo"]:find('"dao":"${REF}"', 1, true) ~= nil, p["/yapinfo"])
  res = compute({ body = signed("${OWNER}", { Action = "Info" }, 4), process = "${PAD}", slot = 9, timestamp = 4 })
  ok("a later slot on a live VM still answers", res.results.output.data:find('"Standard":"yap-launchpad/1"', 1, true) ~= nil)
  out[#out + 1] = string.format("%d passed, %d failed", passed, failed)
  return table.concat(out, "\\n")
end
`;

async function run(label, source, entry) {
  const handle = await AoLoader(fs.readFileSync(WASM), {
    format: 'wasm32-unknown-emscripten', computeLimit: 9_000_000_000_000, memoryLimit: 512 * 1024 * 1024,
  });
  const id = `local-yap-${label}`.padEnd(43, '_');
  const result = await handle(null, {
    Id: `eval-${label}`.padEnd(43, '_'), Target: id, Owner: OWNER, From: OWNER,
    Tags: [{ name: 'Action', value: 'Eval' }], Data: `${source}\nreturn ${entry}()`,
    'Block-Height': '1', Timestamp: '1700000000000', Module: 'local-aos-module'.padEnd(43, '_'), Cron: false,
  }, { Process: { Id: id, Owner: OWNER, Tags: [
    { name: 'Data-Protocol', value: 'ao' }, { name: 'Variant', value: 'ao.TN.1' }, { name: 'Type', value: 'Process' },
  ] } });
  if (result.Error) throw new Error(`${label}: ${result.Error}`);
  const data = result.Output?.data;
  const text = typeof data === 'string' ? data : (data?.output ?? JSON.stringify(data));
  console.log(`== ${label}\n${text}`);
  if (!/\b0 failed\b/.test(text) || /^FAIL\b/m.test(text)) process.exitCode = 1;
  return text;
}

// aos defines a global `Owner`, which gov.lua would take as the wallet owner.
const pre = 'Owner = nil';

// --node <url>: the same suite on a live node's ~lua@5.3a (Luerl), free and unsigned.
const at = process.argv.indexOf('--node');
if (at !== -1) {
  const node = process.argv[at + 1].replace(/\/+$/, '');
  const res = await fetch(`${node}/~lua@5.3a/yaptest`, {
    method: 'POST', headers: { 'content-type': 'application/lua' },
    body: [pre, yapModuleSources(), suite].join('\n'), signal: AbortSignal.timeout(600_000),
  });
  const text = await res.text();
  console.log(`== yap on ${node}\n${text}`);
  if (!/(^|[^0-9])0 failed([^0-9]|$)/.test(text)) process.exitCode = 1;
  process.exit();
}

await run('yap', [pre, yapModuleSources(), suite].join('\n'), 'yaptest');
if (process.argv.includes('--53b')) {
  const patched = yap53bModuleSources({ owner: OWNER, scheduler: SCHED, definition: { 'yap-dao-reference': REF } });
  await run('yap-53b', [pre, patched, suite].join('\n'), 'yaptest');
  await run('yap-53b-request', [pre, patched, PATCH_ROUND].join('\n'), 'yappatchtest');
}

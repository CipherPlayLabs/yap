// Write the exact stake-dao/1 module a browser spawns, as two halves around its
// bootstrap (daoModuleTemplate(): prefix + bootstrap + suffix is
// daoShared53bModuleSources(), the bytes Yap compares every DAO against), so a
// DAO made here and one made by the deploy script run identical code.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { daoModuleTemplate } from './bundles.mjs';

/** A browser-spawned module must be pure ASCII: the spawn signer mishandles any
 * other character and the node answers process_not_verified (2026-10-07). */
function assertAscii(name, source) {
  const at = source.search(/[^\x00-\x7e]/);
  if (at !== -1) throw new Error(`${name} has a non-ASCII character at ${at}: ${JSON.stringify(source.slice(Math.max(0, at - 30), at + 5))}`);
  return source;
}

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'generated');
const { prefix, suffix } = daoModuleTemplate();
fs.rmSync(path.join(dir, 'dao.lua'), { force: true });
for (const [name, body] of [['dao.prefix.lua', prefix], ['dao.suffix.lua', suffix]]) {
  const out = path.join(dir, name);
  fs.writeFileSync(out, assertAscii(name, body));
  console.log(`wrote ${path.relative(process.cwd(), out)} (${fs.statSync(out).size} bytes)`);
}

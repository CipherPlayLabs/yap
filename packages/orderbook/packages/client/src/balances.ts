import { readHeldAtoms } from '../../../../../packages/sdk/src/game/token-placement.mjs';

/** An address's raw token atoms in whatever balance layout the token publishes (probed), or null. */
export async function readTokenAtoms(
  client: { readState(key: string): Promise<string | null> },
  address: string,
): Promise<string | null> {
  return (await readHeldAtoms('probe', (key: string) => client.readState(key), address)).atoms;
}

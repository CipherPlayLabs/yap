/** `@runerealm/ao/client`: the SDK's aoClient (packages/sdk/src/transport/ao-client.ts) on this package's transport. */
import { aoClient, type AoClientConfiguration } from '../../sdk/src/transport/ao-client';
import { transport } from './lib/hyperbeam';

export type { AoBrowserClient, AoClientConfiguration } from '../../sdk/src/transport/ao-client';

/** Product-neutral browser client. Every operation is bound to explicit endpoints. */
export const createAoClient = (configuration: AoClientConfiguration) => aoClient(transport, configuration);

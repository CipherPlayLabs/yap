/** The SDK's DAO client (packages/sdk/src/orderbook/dao.ts), on this app's transport unless given one. */
import { transport } from '@runerealm/ao/browser';
import * as sdk from '../../../../../packages/sdk/src/orderbook/dao';

export * from '../../../../../packages/sdk/src/orderbook/dao';

export type DaoClientOptions = Omit<sdk.DaoClientConfiguration, 'hb'> & Partial<Pick<sdk.DaoClientConfiguration, 'hb'>>;

export class DaoClient extends sdk.DaoClient {
  constructor(configuration: DaoClientOptions) {
    super({ hb: transport, ...configuration });
  }
}

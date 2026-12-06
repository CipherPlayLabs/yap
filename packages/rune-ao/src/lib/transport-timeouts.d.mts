export interface TransportTimeouts {
  publishedReadMs: number;
  computeReadMs: number;
  replyMs: number;
  replyRecoveryMs: number;
  deliveryMs: number;
}
export const PUSH_SOCKET_CAP_MS: number;
export const DEFAULT_TRANSPORT_TIMEOUTS: Readonly<TransportTimeouts>;
export function resolveTransportTimeouts(overrides?: Partial<TransportTimeouts>): Readonly<TransportTimeouts>;
export function setPushDispatcher(dispatcher: unknown): void;
export function pushRequestInit(): { dispatcher?: unknown };

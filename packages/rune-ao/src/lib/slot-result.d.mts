export declare const SLOT_RESULT_HEADERS: Readonly<{ accept: string; 'accept-bundle': string }>;
export declare function slotResultPath(pid: string, slot: number): string;
export declare function parseSlotResult(text: string | null | undefined): { reply: string | null; outbox: boolean | null };
export declare function resultKeysHaveOutbox(text: string | null | undefined): boolean | null;
export declare function shouldPushOutbox(outbox: boolean | null): boolean;
export declare const OUTBOX_DELIVERY_PATH: string;
export declare const OUTBOX_DELIVERY_VALUE: string;
export declare const OUTBOX_DELIVERY_RECHECK_MS: number;
export declare function nodeDeliversOutboxes(
  node: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number; maxAgeMs?: number },
): Promise<boolean>;
export declare function resetNodeDelivery(): void;
export interface PushReceipts {
  delivered: boolean;
  receipts: Record<string, unknown>;
  terminal: string[];
  /** Entries the node answered while still looking up whether their target is a process; it delivers them itself. */
  pending: string[];
  reply: string | null;
}
export declare function parsePushReceipts(text: string | null | undefined): PushReceipts | null;
export declare function notDeliveringAnswer(status: number, text: string | null | undefined): boolean;
export interface PushVerdict {
  /** The receipts' verdict on a delivering node; null on any other node. */
  delivered: boolean | null;
  /** A delivering node said it does not deliver this process. */
  notDelivering: boolean;
}
export declare function pushVerdict(
  node: string, status: number, text: string | null | undefined, delivers: boolean,
  options?: { fetchImpl?: typeof fetch },
): Promise<PushVerdict>;

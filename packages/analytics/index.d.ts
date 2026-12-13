/** The site's build env: `import.meta.env`, or the same names from a server. */
export interface AnalyticsEnv {
  VITE_OPENPANEL_CLIENT_ID?: string;
  VITE_OPENPANEL_API_URL?: string;
  VITE_OPENPANEL_SCRIPT_URL?: string;
  VITE_ANALYTICS_DEV?: string;
  DEV?: boolean;
}

export type EventProps = Record<string, string | number | boolean | null | undefined>;
/** Largest session-replay chunk, in bytes: half the proxy's 1 MiB, since the chunk is escaped again in the body. */
export const REPLAY_CHUNK_BYTES: number;

/** product: game, markets, trade, bridge, dao, docs, link, rugless, yap. */
export function initAnalytics(product: string, env?: AnalyticsEnv | Record<string, unknown>, options?: { replay?: boolean }): boolean;
export function track(event: string, props?: EventProps): void;
/** Hear every tracked event on this page, sent or not. Returns the unsubscribe. */
export function onTrack(listener: (event: string, props?: EventProps) => void): () => void;
export function identify(address: string | null | undefined, props?: EventProps): void;
export function resetIdentity(): void;
export function cleanProps(props?: EventProps): EventProps | undefined;
export function scrubUrl<T>(value: T): T;

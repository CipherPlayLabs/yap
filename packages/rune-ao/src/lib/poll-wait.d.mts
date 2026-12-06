/** Resolve after `ms`, sooner if the tab is shown or focused; reject if `signal` aborts first. */
export function pollWait(ms: number, signal?: AbortSignal): Promise<void>;

export { GasRequiredError, gasRequiredFrom, isGasRefusal, parseGasRequired } from './gas.mjs';
type HeaderBag = { get(name: string): string | null } | Record<string, string | undefined>;
type Refusable = { status: number; headers: HeaderBag; arrayBuffer?: () => Promise<unknown> };

export const ADMISSION_HEADER: 'hb-admission';
export const ADMISSION_BACKOFF: Readonly<{ baseMs: number; capMs: number }>;
export const ADMISSION_BUDGET_MS: number;
export function isAdmissionRefusal(res: Refusable | null | undefined): boolean;
export function retryAfterMs(value: string | null | undefined, now?: number): number;
export function admissionDelayMs(attempt: number, retryAfter: number, random?: () => number): number;
export class AdmissionWaitAborted extends Error {
  constructor(reason?: unknown);
}
export function postAdmitted<R extends Refusable>(post: () => Promise<R>, options?: {
  budgetMs?: number;
  signal?: AbortSignal;
  onRefused?: () => void;
  random?: () => number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<R>;

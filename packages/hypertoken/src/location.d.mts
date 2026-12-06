export interface NodeLocation { address: string; url: string; signedAt: number; expires: number }
export function verifyLocation(record: unknown, address: string, options?: { now?: number }): Promise<NodeLocation | null>;
export function resolveLocation(address: string, options?: { via?: string[]; fetch?: typeof fetch; now?: number; timeoutMs?: number }): Promise<NodeLocation | null>;
export function resolveLocations(addresses: string[], options?: { via?: string[]; fetch?: typeof fetch; now?: number; timeoutMs?: number }): Promise<Map<string, NodeLocation | null>>;
export function rootNodes(roots: (string | undefined | null)[], options: { node: string; fetch?: typeof fetch; now?: number; timeoutMs?: number }): Promise<{ ao: string; url: string }[]>;

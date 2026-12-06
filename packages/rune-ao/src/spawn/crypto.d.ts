// The browser build aliases `crypto` to crypto-browserify (vite-plugin-node-polyfills).
declare module 'crypto' {
  interface Hash { update(data: Uint8Array | string): Hash; digest(): Uint8Array }
  export function createHash(algorithm: string): Hash;
  export function createHmac(algorithm: string, key: string | Uint8Array): Hash;
}

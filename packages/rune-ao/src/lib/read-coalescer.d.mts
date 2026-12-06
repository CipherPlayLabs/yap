export function createReadCoalescer(): {
  read<T>(key: string, load: () => Promise<T>): Promise<T>;
  clear(): void;
};

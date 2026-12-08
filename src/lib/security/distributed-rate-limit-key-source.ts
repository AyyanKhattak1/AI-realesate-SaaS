/** Dedicated server-only HMAC key source for distributed rate-limit identifiers. */
import 'server-only';

import { decodeKeyMaterial, getServerEnv } from '../env.ts';

export interface DistributedRateLimitKeySource {
  getKey(): Promise<Buffer>;
}

export class DistributedRateLimitKeySourceError extends Error {
  constructor() {
    super('Distributed rate-limit key configuration is unavailable or invalid.');
    this.name = 'DistributedRateLimitKeySourceError';
  }
}

export function parseDistributedRateLimitHmacKey(raw: string | null | undefined): Buffer {
  if (raw === undefined || raw === null || raw.length === 0) throw new DistributedRateLimitKeySourceError();
  if (!/^hex:[0-9a-fA-F]{64}$/.test(raw)) throw new DistributedRateLimitKeySourceError();
  const key = decodeKeyMaterial(raw);
  if (!key || key.length !== 32 || new Set(key).size < 16) throw new DistributedRateLimitKeySourceError();
  const frequencies = new Map<number, number>();
  for (const byte of key) frequencies.set(byte, (frequencies.get(byte) ?? 0) + 1);
  const entropy = [...frequencies.values()].reduce((sum, count) => {
    const probability = count / key.length;
    return sum - probability * Math.log2(probability);
  }, 0);
  if (entropy < 3.5) throw new DistributedRateLimitKeySourceError();
  return Buffer.from(key);
}

/** KMS can replace this deployment source while preserving the async key-source contract. */
export function createDeploymentDistributedRateLimitKeySource(
  readValue: () => string | undefined = () => getServerEnv().DISTRIBUTED_RATE_LIMIT_HMAC_KEY,
): DistributedRateLimitKeySource {
  return {
    async getKey() {
      let raw: string | undefined;
      try { raw = readValue(); }
      catch { throw new DistributedRateLimitKeySourceError(); }
      return parseDistributedRateLimitHmacKey(raw);
    },
  };
}

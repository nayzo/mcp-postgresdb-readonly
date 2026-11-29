import { performance } from "node:perf_hooks";

export function rateLimiter(limit: number, clock = () => performance.now()): () => boolean {
  const requests: number[] = [];
  return () => {
    const now = clock();
    while (requests[0] !== undefined && requests[0] <= now - 60_000) requests.shift();
    if (requests.length >= limit) return false;
    requests.push(now);
    return true;
  };
}

import type { MiddlewareHandler } from 'hono';
import type { Env } from '../types';

/**
 * ADR-0051: 輕量 Server-Timing 可觀測性中介層（零 Proxy 開銷）
 * 記錄單次請求之 total 耗時，不包裹 D1 綁定以避免 workerd IPC 額外負擔，亦不洩漏任何 SQL 或業務資料。
 */
export function serverTimingMiddleware(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const start = performance.now();
    await next();
    const totalMs = performance.now() - start;
    c.header('Server-Timing', `total;dur=${totalMs.toFixed(1)}`);
  };
}

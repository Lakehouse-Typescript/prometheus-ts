import type { QueryExecutionContext } from '../storage/interfaces.js';
import {
  type PromQLQueryEngine,
  PromQLQueryTimeoutError,
} from '../promql/engine.js';

export function requestQueryContext(
  signal: AbortSignal,
): QueryExecutionContext {
  return Object.freeze({
    signal,
    checkTimeout: () => {
      if (signal.aborted) {
        throw (
          signal.reason ??
          new DOMException('HTTP request was cancelled', 'AbortError')
        );
      }
    },
  });
}

export async function withRequestQueryTimeout<T>(
  engine: PromQLQueryEngine,
  requestSignal: AbortSignal,
  operation: (context: QueryExecutionContext) => Promise<T>,
): Promise<T> {
  const timeoutMs = engine.getQueryDurationLimit();
  const timeoutReason = engine.getQueryDurationReason();
  const deadline = performance.now() + timeoutMs;
  const timeoutError = new PromQLQueryTimeoutError(timeoutMs, timeoutReason);
  const controller = new AbortController();
  const abortFromRequest = (): void =>
    controller.abort(
      requestSignal.reason ??
        new DOMException('HTTP request was cancelled', 'AbortError'),
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const scheduleTimeout = (): void => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      controller.abort(timeoutError);
      return;
    }
    timer = setTimeout(scheduleTimeout, Math.min(remaining, 2_147_483_647));
  };
  if (requestSignal.aborted) {
    abortFromRequest();
  } else {
    requestSignal.addEventListener('abort', abortFromRequest, { once: true });
  }
  scheduleTimeout();
  const context: QueryExecutionContext = Object.freeze({
    signal: controller.signal,
    checkTimeout: () => {
      if (controller.signal.aborted) {
        throw (
          controller.signal.reason ??
          new DOMException('HTTP request was cancelled', 'AbortError')
        );
      }
      if (performance.now() >= deadline) {
        controller.abort(timeoutError);
        throw timeoutError;
      }
    },
  });
  try {
    context.checkTimeout();
    const result = await operation(context);
    context.checkTimeout();
    return result;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    requestSignal.removeEventListener('abort', abortFromRequest);
  }
}

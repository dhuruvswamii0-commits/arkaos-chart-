// Centralized Request Manager: in-flight deduplication, TTL caching,
// AbortController timeouts, exponential backoff, auth/4xx non-retry,
// host circuit breaker, and visibility-aware singleton polling.

import { perfMonitor } from './perfMonitor';

interface CacheEntry {
  data: any;
  expiresAt: number;
}

interface CircuitState {
  failures: number;
  openUntil: number;
}

const responseCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<any>>();
const circuitBreakers = new Map<string, CircuitState>();

const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 405, 409, 422]);

function getHostKey(url: string): string {
  try {
    if (url.startsWith('http')) return new URL(url).host;
    return typeof window !== 'undefined' ? window.location.host : 'local';
  } catch {
    return 'local';
  }
}

function getCacheKey(url: string, method: string): string {
  // Strip cache-busting query params like _t=123456 when caching GETs
  const cleanUrl = url.replace(/([?&])_t=\d+(&?)/, (_, p1, p2) => (p2 ? p1 : ''));
  return `${method.toUpperCase()}:${cleanUrl}`;
}

export function invalidateRequestCache(urlPrefix?: string): void {
  if (!urlPrefix) {
    responseCache.clear();
    return;
  }
  for (const key of responseCache.keys()) {
    if (key.includes(urlPrefix)) {
      responseCache.delete(key);
    }
  }
}

export function clearAllRequestState(): void {
  responseCache.clear();
  inFlightRequests.clear();
  circuitBreakers.clear();
}

export interface ManagedFetchOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: any;
  ttlMs?: number; // For GET requests: reuse cached response within TTL
  timeoutMs?: number;
  maxRetries?: number; // Retries only for transient network/5xx errors
  caller?: string;
  signal?: AbortSignal;
  skipCircuitBreaker?: boolean;
}

export interface ManagedFetchResult<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
  fromCache?: boolean;
  error?: string;
}

export async function managedFetch<T = any>(
  url: string,
  options: ManagedFetchOptions = {}
): Promise<ManagedFetchResult<T>> {
  const method = (options.method || 'GET').toUpperCase() as NonNullable<ManagedFetchOptions['method']>;
  const caller = options.caller || 'app';
  const ttlMs = method === 'GET' ? (options.ttlMs ?? 0) : 0;
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxRetries = method === 'GET' ? (options.maxRetries ?? 1) : 0; // Never auto-retry non-idempotent writes
  const cacheKey = getCacheKey(url, method);
  const hostKey = getHostKey(url);

  // 1. Check TTL cache for GET requests
  if (method === 'GET' && ttlMs > 0) {
    const cached = responseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      perfMonitor.recordHttp({ url, method, caller, outcome: 'cache_hit' });
      return { ok: true, status: 200, data: cached.data as T, fromCache: true };
    }
  }

  // 2. Deduplicate identical concurrent GET requests
  if (method === 'GET') {
    const existing = inFlightRequests.get(cacheKey);
    if (existing) {
      perfMonitor.recordHttp({ url, method, caller, outcome: 'deduplicated' });
      return existing as Promise<ManagedFetchResult<T>>;
    }
  }

  // 3. Respect host circuit breaker (prevents hammering a challenged/down host)
  if (!options.skipCircuitBreaker) {
    const cb = circuitBreakers.get(hostKey);
    if (cb && cb.openUntil > Date.now()) {
      perfMonitor.recordHttp({ url, method, caller, status: 503, outcome: 'failure' });
      return { ok: false, status: 503, data: null, error: 'Host temporarily paused (backoff active)' };
    }
  }

  const execute = async (): Promise<ManagedFetchResult<T>> => {
    let attempt = 0;
    while (attempt <= maxRetries) {
      if (options.signal?.aborted) {
        return { ok: false, status: 0, data: null, error: 'Aborted' };
      }

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
      const onExternalAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });

      const start = Date.now();
      try {
        const res = await fetch(url, {
          method,
          headers: options.headers,
          body: options.body !== undefined ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body)) : undefined,
          signal: controller.signal
        });
        const durationMs = Date.now() - start;
        clearTimeout(timeoutHandle);
        options.signal?.removeEventListener('abort', onExternalAbort);

        if (res.ok) {
          // Reset circuit breaker on success
          circuitBreakers.delete(hostKey);

          let parsed: T | null = null;
          const text = await res.text();
          try {
            parsed = text ? (JSON.parse(text) as T) : null;
          } catch {
            parsed = null;
          }

          if (method === 'GET' && ttlMs > 0 && parsed !== null) {
            responseCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + ttlMs });
          }

          perfMonitor.recordHttp({ url, method, caller, status: res.status, durationMs, outcome: 'success' });
          return { ok: true, status: res.status, data: parsed };
        }

        // Auth / permission / validation errors: NEVER retry
        if (NON_RETRYABLE_STATUSES.has(res.status)) {
          const isAuth = res.status === 401 || res.status === 403;
          perfMonitor.recordHttp({
            url,
            method,
            caller,
            status: res.status,
            durationMs,
            outcome: isAuth ? 'auth_failure' : 'failure'
          });

          // If Hostinger HCDN returns 403 challenge, pause host calls for 30s to stop triggering anti-bot!
          if (res.status === 403) {
            const cb = circuitBreakers.get(hostKey) || { failures: 0, openUntil: 0 };
            cb.failures++;
            if (cb.failures >= 2) {
              cb.openUntil = Date.now() + Math.min(120_000, 30_000 * cb.failures);
            }
            circuitBreakers.set(hostKey, cb);
          }

          let errData: any = null;
          try { errData = await res.json(); } catch {}
          return { ok: false, status: res.status, data: errData, error: `HTTP ${res.status}` };
        }

        // Transient 5xx error -> exponential backoff
        perfMonitor.recordHttp({ url, method, caller, status: res.status, durationMs, outcome: 'failure' });
        if (attempt < maxRetries) {
          const delay = Math.min(16_000, 1500 * Math.pow(2, attempt));
          await new Promise((r) => setTimeout(r, delay));
          attempt++;
          continue;
        }

        // Trip circuit breaker after repeated 5xx
        const cb = circuitBreakers.get(hostKey) || { failures: 0, openUntil: 0 };
        cb.failures++;
        if (cb.failures >= 3) {
          cb.openUntil = Date.now() + Math.min(60_000, 15_000 * cb.failures);
        }
        circuitBreakers.set(hostKey, cb);
        return { ok: false, status: res.status, data: null, error: `HTTP ${res.status}` };
      } catch (err: any) {
        const durationMs = Date.now() - start;
        clearTimeout(timeoutHandle);
        options.signal?.removeEventListener('abort', onExternalAbort);

        if (options.signal?.aborted) {
          return { ok: false, status: 0, data: null, error: 'Aborted' };
        }

        perfMonitor.recordHttp({ url, method, caller, status: 0, durationMs, outcome: 'failure' });
        if (attempt < maxRetries) {
          const delay = Math.min(16_000, 1500 * Math.pow(2, attempt));
          await new Promise((r) => setTimeout(r, delay));
          attempt++;
          continue;
        }

        const cb = circuitBreakers.get(hostKey) || { failures: 0, openUntil: 0 };
        cb.failures++;
        if (cb.failures >= 3) {
          cb.openUntil = Date.now() + Math.min(60_000, 15_000 * cb.failures);
        }
        circuitBreakers.set(hostKey, cb);
        return { ok: false, status: 0, data: null, error: err?.message || 'Network error' };
      }
    }
    return { ok: false, status: 0, data: null, error: 'Max retries exceeded' };
  };

  const promise = execute();
  if (method === 'GET') {
    inFlightRequests.set(cacheKey, promise);
    promise.finally(() => {
      inFlightRequests.delete(cacheKey);
    });
  }
  return promise;
}

// ======================== SINGLETON VISIBILITY-AWARE POLLER ========================
interface ActivePoller {
  timerId: ReturnType<typeof setInterval>;
  inFlight: boolean;
  lastRunAt: number;
  intervalMs: number;
  pauseWhenHidden: boolean;
  onVisibilityChange?: () => void;
  cleanup: () => void;
}

const activePollers = new Map<string, ActivePoller>();

export function registerSingletonPoller(params: {
  key: string;
  component: string;
  intervalMs: number;
  runImmediately?: boolean;
  pauseWhenHidden?: boolean;
  task: () => Promise<void> | void;
}): () => void {
  // Prevent duplicate copies of the same polling timer!
  const existing = activePollers.get(params.key);
  if (existing) {
    existing.cleanup();
  }

  const pauseWhenHidden = params.pauseWhenHidden !== false;
  perfMonitor.registerJob(params.key, params.component, params.intervalMs);

  const state: ActivePoller = {
    timerId: 0 as any,
    inFlight: false,
    lastRunAt: 0,
    intervalMs: params.intervalMs,
    pauseWhenHidden,
    cleanup: () => {}
  };

  const runTask = async () => {
    if (pauseWhenHidden && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      perfMonitor.recordJobTick(params.key, 'skipped_hidden');
      return;
    }
    if (state.inFlight) {
      perfMonitor.recordJobTick(params.key, 'skipped_overlap');
      return;
    }
    state.inFlight = true;
    state.lastRunAt = Date.now();
    perfMonitor.recordJobTick(params.key, 'executed');
    try {
      await params.task();
    } catch {
      // Handled by caller / managedFetch
    } finally {
      state.inFlight = false;
    }
  };

  state.timerId = setInterval(() => {
    void runTask();
  }, params.intervalMs);

  if (pauseWhenHidden && typeof document !== 'undefined') {
    state.onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && Date.now() - state.lastRunAt >= params.intervalMs) {
        void runTask();
      }
    };
    document.addEventListener('visibilitychange', state.onVisibilityChange);
  }

  state.cleanup = () => {
    clearInterval(state.timerId);
    if (state.onVisibilityChange && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', state.onVisibilityChange);
    }
    activePollers.delete(params.key);
    perfMonitor.unregisterJob(params.key);
  };

  activePollers.set(params.key, state);

  if (params.runImmediately) {
    void runTask();
  }

  return state.cleanup;
}

export function getActivePollerKeys(): string[] {
  return Array.from(activePollers.keys());
}

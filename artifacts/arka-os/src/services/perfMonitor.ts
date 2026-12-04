// Lightweight in-memory Performance Monitoring & Request Diagnostics for ARKA OS
// Zero database writes, zero PII logged (tokens, passwords, emails are never recorded).

export interface EndpointStats {
  endpoint: string;
  target: 'hostinger' | 'firebase' | 'external' | 'local';
  totalCalls: number;
  networkCalls: number;
  successCount: number;
  failureCount: number;
  authFailureCount: number;
  deduplicatedCount: number;
  cacheHitCount: number;
  slowCount: number;
  totalDurationMs: number;
  maxDurationMs: number;
  lastCallAt: number;
  callTimestamps: number[]; // sliding 60s window for frequency calculation
  callers: Record<string, number>;
}

export interface FirestoreStats {
  reads: number;
  writes: number;
  deletes: number;
  batchWrites: number;
  skippedNoopWrites: number;
  activeListeners: Record<string, { collection: string; attachedAt: number; snapshotsReceived: number; docsRead: number; component: string }>;
}

export interface BackgroundJobStats {
  key: string;
  component: string;
  intervalMs: number;
  executions: number;
  skippedHidden: number;
  skippedOverlap: number;
  lastRunAt: number | null;
  active: boolean;
}

export interface DiagnosticEvent {
  ts: number;
  type: 'http' | 'firestore' | 'job' | 'warning' | 'auth_error' | 'slow';
  source: string;
  target: string;
  detail: string;
  durationMs?: number;
}

export interface PerfSnapshot {
  startedAt: number;
  uptimeSeconds: number;
  endpoints: Array<EndpointStats & { avgDurationMs: number; callsPerMinute: number; hasDuplicateBurst: boolean }>;
  totals: {
    hostingerNetworkCalls: number;
    firebaseReads: number;
    firebaseWrites: number;
    deduplicatedSaved: number;
    cacheHitsSaved: number;
    failedRequests: number;
    authFailures: number;
    slowOperations: number;
    activeListenersCount: number;
    activeJobsCount: number;
  };
  firestore: FirestoreStats;
  jobs: BackgroundJobStats[];
  recentEvents: DiagnosticEvent[];
}

const MAX_EVENTS = 80;
const SLOW_THRESHOLD_MS = 800;

function sanitizeEndpoint(rawUrl: string): { endpoint: string; target: EndpointStats['target'] } {
  try {
    let target: EndpointStats['target'] = 'local';
    if (rawUrl.includes('firestore.googleapis.com') || rawUrl.startsWith('firestore:')) {
      target = 'firebase';
    } else if (rawUrl.includes('arkadigitalmedia.com') || rawUrl.startsWith('/api')) {
      target = 'hostinger';
    } else if (rawUrl.startsWith('http://localhost') || rawUrl.startsWith('http://127.0.0.1')) {
      target = 'local';
    } else if (rawUrl.startsWith('http')) {
      target = 'external';
    }

    // Strip query tokens, timestamps (_t), emails, and user IDs
    let path = rawUrl;
    if (rawUrl.startsWith('http')) {
      const u = new URL(rawUrl);
      const action = u.searchParams.get('action');
      path = u.pathname + (action ? `?action=${action}` : '');
    } else {
      const [p, qs] = rawUrl.split('?');
      const actionMatch = qs?.match(/(?:^|&)action=([^&]+)/);
      path = p + (actionMatch ? `?action=${actionMatch[1]}` : '');
    }
    return { endpoint: path, target };
  } catch {
    return { endpoint: rawUrl.split('?')[0], target: 'local' };
  }
}

class ArkaPerfMonitor {
  private startedAt = Date.now();
  private endpoints = new Map<string, EndpointStats>();
  private firestore: FirestoreStats = {
    reads: 0,
    writes: 0,
    deletes: 0,
    batchWrites: 0,
    skippedNoopWrites: 0,
    activeListeners: {}
  };
  private jobs = new Map<string, BackgroundJobStats>();
  private recentEvents: DiagnosticEvent[] = [];
  private subscribers = new Set<() => void>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  private pushEvent(ev: DiagnosticEvent) {
    this.recentEvents.unshift(ev);
    if (this.recentEvents.length > MAX_EVENTS) {
      this.recentEvents.length = MAX_EVENTS;
    }
    this.scheduleNotify();
  }

  private scheduleNotify() {
    if (this.subscribers.size === 0 || this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.subscribers.forEach((fn) => {
        try { fn(); } catch {}
      });
    }, 300);
  }

  subscribe(fn: () => void): () => void {
    this.subscribers.add(fn);
    return () => { this.subscribers.delete(fn); };
  }

  recordHttp(params: {
    url: string;
    method?: string;
    caller?: string;
    status?: number;
    durationMs?: number;
    outcome: 'success' | 'failure' | 'auth_failure' | 'deduplicated' | 'cache_hit';
  }) {
    const { endpoint, target } = sanitizeEndpoint(params.url);
    const key = `${(params.method || 'GET').toUpperCase()} ${endpoint}`;
    const now = Date.now();
    const caller = params.caller || 'unknown';

    let stat = this.endpoints.get(key);
    if (!stat) {
      stat = {
        endpoint: key,
        target,
        totalCalls: 0,
        networkCalls: 0,
        successCount: 0,
        failureCount: 0,
        authFailureCount: 0,
        deduplicatedCount: 0,
        cacheHitCount: 0,
        slowCount: 0,
        totalDurationMs: 0,
        maxDurationMs: 0,
        lastCallAt: now,
        callTimestamps: [],
        callers: {}
      };
      this.endpoints.set(key, stat);
    }

    stat.totalCalls++;
    stat.lastCallAt = now;
    stat.callers[caller] = (stat.callers[caller] || 0) + 1;

    if (params.outcome === 'deduplicated') {
      stat.deduplicatedCount++;
    } else if (params.outcome === 'cache_hit') {
      stat.cacheHitCount++;
    } else {
      stat.networkCalls++;
      stat.callTimestamps.push(now);
      // Prune timestamps older than 60 seconds
      const cutoff = now - 60_000;
      while (stat.callTimestamps.length > 0 && stat.callTimestamps[0] < cutoff) {
        stat.callTimestamps.shift();
      }
      const dur = Math.max(0, Math.round(params.durationMs || 0));
      stat.totalDurationMs += dur;
      if (dur > stat.maxDurationMs) stat.maxDurationMs = dur;

      if (params.outcome === 'success') {
        stat.successCount++;
      } else if (params.outcome === 'auth_failure') {
        stat.authFailureCount++;
        stat.failureCount++;
        this.pushEvent({ ts: now, type: 'auth_error', source: caller, target: key, detail: `HTTP ${params.status || 401}`, durationMs: dur });
      } else {
        stat.failureCount++;
        this.pushEvent({ ts: now, type: 'warning', source: caller, target: key, detail: `Failed (${params.status || 'network'})`, durationMs: dur });
      }

      if (dur >= SLOW_THRESHOLD_MS) {
        stat.slowCount++;
        this.pushEvent({ ts: now, type: 'slow', source: caller, target: key, detail: `Slow request (${dur}ms)`, durationMs: dur });
      }

      // Flag unexpected repeated bursts (>10 identical network hits in 60s)
      if (stat.callTimestamps.length > 10 && stat.callTimestamps.length % 5 === 1) {
        this.pushEvent({ ts: now, type: 'warning', source: caller, target: key, detail: `High frequency: ${stat.callTimestamps.length} calls/min` });
      }
    }

    this.scheduleNotify();
  }

  recordFirestoreRead(collectionName: string, docCount: number, caller = 'firebase') {
    const count = Math.max(1, docCount);
    this.firestore.reads += count;
    this.pushEvent({
      ts: Date.now(),
      type: 'firestore',
      source: caller,
      target: `firestore:${collectionName}`,
      detail: `Read ${docCount} docs`
    });
  }

  recordFirestoreWrite(collectionName: string, caller = 'firebase', isBatch = false, ops = 1) {
    this.firestore.writes += ops;
    if (isBatch) this.firestore.batchWrites++;
    this.scheduleNotify();
  }

  recordFirestoreDelete(collectionName: string, caller = 'firebase') {
    this.firestore.deletes++;
    this.pushEvent({ ts: Date.now(), type: 'firestore', source: caller, target: `firestore:${collectionName}`, detail: 'Delete doc' });
  }

  recordFirestoreNoopWriteSkipped() {
    this.firestore.skippedNoopWrites++;
    this.scheduleNotify();
  }

  registerListener(key: string, collectionName: string, component: string) {
    this.firestore.activeListeners[key] = {
      collection: collectionName,
      attachedAt: Date.now(),
      snapshotsReceived: 0,
      docsRead: 0,
      component
    };
    this.pushEvent({ ts: Date.now(), type: 'firestore', source: component, target: `listener:${collectionName}`, detail: 'Attached listener' });
  }

  recordListenerSnapshot(key: string, docCount: number) {
    const l = this.firestore.activeListeners[key];
    if (l) {
      l.snapshotsReceived++;
      l.docsRead += docCount;
    }
    this.firestore.reads += Math.max(1, docCount);
    this.scheduleNotify();
  }

  unregisterListener(key: string) {
    if (this.firestore.activeListeners[key]) {
      const col = this.firestore.activeListeners[key].collection;
      delete this.firestore.activeListeners[key];
      this.pushEvent({ ts: Date.now(), type: 'firestore', source: 'cleanup', target: `listener:${col}`, detail: 'Detached listener' });
    }
  }

  registerJob(key: string, component: string, intervalMs: number) {
    const existing = this.jobs.get(key);
    this.jobs.set(key, {
      key,
      component,
      intervalMs,
      executions: existing?.executions || 0,
      skippedHidden: existing?.skippedHidden || 0,
      skippedOverlap: existing?.skippedOverlap || 0,
      lastRunAt: existing?.lastRunAt || null,
      active: true
    });
    this.scheduleNotify();
  }

  recordJobTick(key: string, status: 'executed' | 'skipped_hidden' | 'skipped_overlap') {
    const j = this.jobs.get(key);
    if (!j) return;
    if (status === 'executed') {
      j.executions++;
      j.lastRunAt = Date.now();
    } else if (status === 'skipped_hidden') {
      j.skippedHidden++;
    } else {
      j.skippedOverlap++;
    }
    this.scheduleNotify();
  }

  unregisterJob(key: string) {
    const j = this.jobs.get(key);
    if (j) {
      j.active = false;
      this.scheduleNotify();
    }
  }

  reset() {
    this.startedAt = Date.now();
    this.endpoints.clear();
    this.firestore.reads = 0;
    this.firestore.writes = 0;
    this.firestore.deletes = 0;
    this.firestore.batchWrites = 0;
    this.firestore.skippedNoopWrites = 0;
    this.recentEvents = [];
    this.jobs.forEach((j) => {
      j.executions = 0;
      j.skippedHidden = 0;
      j.skippedOverlap = 0;
    });
    this.scheduleNotify();
  }

  getSnapshot(): PerfSnapshot {
    const now = Date.now();
    const cutoff = now - 60_000;
    let hostingerNetworkCalls = 0;
    let deduplicatedSaved = 0;
    let cacheHitsSaved = 0;
    let failedRequests = 0;
    let authFailures = 0;
    let slowOperations = 0;

    const endpoints = Array.from(this.endpoints.values())
      .map((s) => {
        const recentCount = s.callTimestamps.filter((t) => t >= cutoff).length;
        if (s.target === 'hostinger') hostingerNetworkCalls += s.networkCalls;
        deduplicatedSaved += s.deduplicatedCount;
        cacheHitsSaved += s.cacheHitCount;
        failedRequests += s.failureCount;
        authFailures += s.authFailureCount;
        slowOperations += s.slowCount;
        return {
          ...s,
          avgDurationMs: s.networkCalls > 0 ? Math.round(s.totalDurationMs / s.networkCalls) : 0,
          callsPerMinute: recentCount,
          hasDuplicateBurst: recentCount > 10
        };
      })
      .sort((a, b) => b.networkCalls - a.networkCalls);

    return {
      startedAt: this.startedAt,
      uptimeSeconds: Math.max(1, Math.round((now - this.startedAt) / 1000)),
      endpoints,
      totals: {
        hostingerNetworkCalls,
        firebaseReads: this.firestore.reads,
        firebaseWrites: this.firestore.writes,
        deduplicatedSaved,
        cacheHitsSaved,
        failedRequests,
        authFailures,
        slowOperations,
        activeListenersCount: Object.keys(this.firestore.activeListeners).length,
        activeJobsCount: Array.from(this.jobs.values()).filter((j) => j.active).length
      },
      firestore: {
        ...this.firestore,
        activeListeners: { ...this.firestore.activeListeners }
      },
      jobs: Array.from(this.jobs.values()),
      recentEvents: [...this.recentEvents]
    };
  }
}

export const perfMonitor = new ArkaPerfMonitor();

// Expose developer diagnostic helper on window (read-only metrics, zero PII)
if (typeof window !== 'undefined') {
  (window as any).__ARKA_PERF__ = {
    snapshot: () => perfMonitor.getSnapshot(),
    reset: () => perfMonitor.reset(),
    summary: () => {
      const s = perfMonitor.getSnapshot();
      return {
        uptimeSeconds: s.uptimeSeconds,
        ...s.totals,
        topEndpoints: s.endpoints.slice(0, 10).map((e) => ({
          endpoint: e.endpoint,
          networkCalls: e.networkCalls,
          callsPerMin: e.callsPerMinute,
          cached: e.cacheHitCount,
          deduped: e.deduplicatedCount,
          failed: e.failureCount,
          avgMs: e.avgDurationMs
        }))
      };
    }
  };
}

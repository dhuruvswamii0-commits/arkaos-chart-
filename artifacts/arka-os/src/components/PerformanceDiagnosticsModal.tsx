import { useEffect, useState } from 'react';
import { Activity, AlertTriangle, Database, Radio, RefreshCw, ShieldAlert, Trash2, X, Zap } from 'lucide-react';
import { perfMonitor, type PerfSnapshot } from '../services/perfMonitor';

export function PerformanceDiagnosticsModal({ onClose }: { onClose: () => void }) {
  const [snap, setSnap] = useState<PerfSnapshot>(() => perfMonitor.getSnapshot());
  const [tab, setTab] = useState<'endpoints' | 'firestore' | 'jobs' | 'events'>('endpoints');

  useEffect(() => {
    const refresh = () => setSnap(perfMonitor.getSnapshot());
    const unsub = perfMonitor.subscribe(refresh);
    const tick = setInterval(refresh, 2000);
    return () => {
      unsub();
      clearInterval(tick);
    };
  }, []);

  const t = snap.totals;
  const hostingerPerHour = Math.round((t.hostingerNetworkCalls / Math.max(1, snap.uptimeSeconds)) * 3600);

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-[#0b1120] text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="grid size-9 place-items-center rounded-xl bg-amber-400/15 text-amber-400">
              <Activity className="size-5" />
            </div>
            <div>
              <h2 className="text-sm font-black tracking-tight text-white">ARKA OS — Performance & Request Diagnostics</h2>
              <p className="text-[11px] text-slate-400">
                In-memory telemetry (0 DB writes, 0 PII) · Uptime: {snap.uptimeSeconds}s · Shortcut: Ctrl+Shift+D
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSnap(perfMonitor.getSnapshot())}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <RefreshCw className="size-3.5" /> Refresh
            </button>
            <button
              type="button"
              onClick={() => { perfMonitor.reset(); setSnap(perfMonitor.getSnapshot()); }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <Trash2 className="size-3.5" /> Reset
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white cursor-pointer"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 gap-2.5 border-b border-slate-800 bg-slate-900/60 p-4 sm:grid-cols-5">
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Hostinger HTTP</div>
            <div className="mt-1 text-xl font-black text-emerald-400">{t.hostingerNetworkCalls}</div>
            <div className="text-[10px] text-slate-500">~{hostingerPerHour}/hr pace</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Cache + Dedup Saved</div>
            <div className="mt-1 text-xl font-black text-sky-400">{t.cacheHitsSaved + t.deduplicatedSaved}</div>
            <div className="text-[10px] text-slate-500">{t.cacheHitsSaved} cache · {t.deduplicatedSaved} dedup</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Firestore R / W</div>
            <div className="mt-1 text-xl font-black text-amber-400">{t.firebaseReads} / {t.firebaseWrites}</div>
            <div className="text-[10px] text-slate-500">{snap.firestore.skippedNoopWrites} noop writes skipped</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Listeners / Jobs</div>
            <div className="mt-1 text-xl font-black text-purple-400">{t.activeListenersCount} / {t.activeJobsCount}</div>
            <div className="text-[10px] text-slate-500">Active realtime / timers</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Errors / Slow</div>
            <div className={`mt-1 text-xl font-black ${t.failedRequests > 0 ? 'text-rose-400' : 'text-slate-300'}`}>
              {t.failedRequests} / {t.slowOperations}
            </div>
            <div className="text-[10px] text-slate-500">{t.authFailures} auth failures</div>
          </div>
        </div>

        {/* Tab Bar */}
        <div className="flex gap-1 border-b border-slate-800 px-4 pt-3 text-xs font-bold">
          {([
            ['endpoints', `Endpoints (${snap.endpoints.length})`, Zap],
            ['firestore', `Firestore Listeners (${t.activeListenersCount})`, Database],
            ['jobs', `Background Jobs (${snap.jobs.length})`, Radio],
            ['events', `Recent Events (${snap.recentEvents.length})`, AlertTriangle],
          ] as const).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-t-lg px-3 py-2 transition cursor-pointer ${
                tab === id
                  ? 'border-b-2 border-amber-400 bg-slate-800/80 text-amber-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 text-xs">
          {tab === 'endpoints' && (
            snap.endpoints.length === 0 ? (
              <div className="py-10 text-center text-slate-500">No HTTP requests recorded yet.</div>
            ) : (
              <table className="w-full text-left font-mono">
                <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                  <tr>
                    <th className="py-2 pr-3">Endpoint</th>
                    <th className="py-2 pr-3">Target</th>
                    <th className="py-2 pr-3">Net</th>
                    <th className="py-2 pr-3">Req/m</th>
                    <th className="py-2 pr-3">Cache/Dedup</th>
                    <th className="py-2 pr-3">Fail</th>
                    <th className="py-2 pr-3">Avg ms</th>
                    <th className="py-2">Caller(s)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {snap.endpoints.map((ep) => (
                    <tr key={ep.endpoint} className={ep.hasDuplicateBurst ? 'bg-rose-950/30' : ''}>
                      <td className="py-2 pr-3 text-slate-200 break-all">
                        {ep.endpoint}
                        {ep.hasDuplicateBurst && (
                          <span className="ml-2 rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-bold text-rose-300">BURST</span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-slate-400">{ep.target}</td>
                      <td className="py-2 pr-3 font-bold text-emerald-400">{ep.networkCalls}</td>
                      <td className="py-2 pr-3 text-amber-300">{ep.callsPerMinute}</td>
                      <td className="py-2 pr-3 text-sky-400">{ep.cacheHitCount}/{ep.deduplicatedCount}</td>
                      <td className={`py-2 pr-3 ${ep.failureCount > 0 ? 'text-rose-400 font-bold' : 'text-slate-500'}`}>{ep.failureCount}</td>
                      <td className="py-2 pr-3 text-slate-300">{ep.avgDurationMs}ms</td>
                      <td className="py-2 text-slate-400">{Object.keys(ep.callers).join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          )}

          {tab === 'firestore' && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-3 font-mono text-[11px]">
                <span>Reads: <strong className="text-amber-300">{snap.firestore.reads}</strong></span>
                <span>Writes: <strong className="text-emerald-300">{snap.firestore.writes}</strong></span>
                <span>Batches: <strong className="text-sky-300">{snap.firestore.batchWrites}</strong></span>
                <span>Deletes: <strong className="text-rose-300">{snap.firestore.deletes}</strong></span>
                <span>Skipped No-op Writes: <strong className="text-purple-300">{snap.firestore.skippedNoopWrites}</strong></span>
              </div>
              {Object.keys(snap.firestore.activeListeners).length === 0 ? (
                <div className="py-8 text-center text-slate-500">No active Firestore listeners.</div>
              ) : (
                <table className="w-full text-left font-mono">
                  <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                    <tr>
                      <th className="py-2 pr-3">Listener Key</th>
                      <th className="py-2 pr-3">Collection</th>
                      <th className="py-2 pr-3">Component</th>
                      <th className="py-2 pr-3">Snapshots</th>
                      <th className="py-2">Docs Read</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {Object.entries(snap.firestore.activeListeners).map(([k, l]) => (
                      <tr key={k}>
                        <td className="py-2 pr-3 text-slate-200">{k}</td>
                        <td className="py-2 pr-3 text-amber-300">{l.collection}</td>
                        <td className="py-2 pr-3 text-slate-400">{l.component}</td>
                        <td className="py-2 pr-3 text-sky-400">{l.snapshotsReceived}</td>
                        <td className="py-2 text-emerald-400">{l.docsRead}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === 'jobs' && (
            snap.jobs.length === 0 ? (
              <div className="py-10 text-center text-slate-500">No registered background jobs.</div>
            ) : (
              <table className="w-full text-left font-mono">
                <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                  <tr>
                    <th className="py-2 pr-3">Job Key</th>
                    <th className="py-2 pr-3">Component</th>
                    <th className="py-2 pr-3">Interval</th>
                    <th className="py-2 pr-3">Runs</th>
                    <th className="py-2 pr-3">Skipped (Hidden / Overlap)</th>
                    <th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {snap.jobs.map((j) => (
                    <tr key={j.key}>
                      <td className="py-2 pr-3 text-slate-200">{j.key}</td>
                      <td className="py-2 pr-3 text-slate-400">{j.component}</td>
                      <td className="py-2 pr-3 text-amber-300">{Math.round(j.intervalMs / 1000)}s</td>
                      <td className="py-2 pr-3 text-emerald-400">{j.executions}</td>
                      <td className="py-2 pr-3 text-sky-400">{j.skippedHidden} / {j.skippedOverlap}</td>
                      <td className="py-2">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${j.active ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-700 text-slate-400'}`}>
                          {j.active ? 'ACTIVE' : 'STOPPED'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          )}

          {tab === 'events' && (
            snap.recentEvents.length === 0 ? (
              <div className="py-10 text-center text-slate-500">No recent diagnostic events.</div>
            ) : (
              <div className="space-y-1.5 font-mono text-[11px]">
                {snap.recentEvents.map((ev, idx) => (
                  <div key={`${ev.ts}-${idx}`} className="flex items-center gap-2 rounded-lg border border-slate-800/70 bg-slate-900/50 px-3 py-1.5">
                    <span className="text-slate-500">{new Date(ev.ts).toLocaleTimeString()}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                      ev.type === 'auth_error' ? 'bg-rose-500/20 text-rose-300'
                      : ev.type === 'slow' ? 'bg-amber-500/20 text-amber-300'
                      : ev.type === 'warning' ? 'bg-orange-500/20 text-orange-300'
                      : 'bg-sky-500/20 text-sky-300'
                    }`}>{ev.type}</span>
                    <span className="text-slate-400">[{ev.source}]</span>
                    <span className="text-slate-200">{ev.target}</span>
                    <span className="ml-auto text-slate-400">{ev.detail}</span>
                  </div>
                ))}
              </div>
            )
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-800 bg-slate-950/60 px-5 py-2.5 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1.5">
            <ShieldAlert className="size-3.5 text-emerald-500" />
            Console API: <code className="text-slate-300">window.__ARKA_PERF__.summary()</code>
          </span>
          <span>No personal data or tokens recorded</span>
        </div>
      </div>
    </div>
  );
}

export default PerformanceDiagnosticsModal;

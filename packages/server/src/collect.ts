// The gauges on /metrics, read when Prometheus scrapes.
import { statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { App } from './app.ts';
import type { Store } from './store.ts';
import type { DriftScheduler } from './drift.ts';
import type { ServerConfig } from './config.ts';
import { Gauges } from './metrics.ts';
import { log } from './log.ts';

export interface CollectDeps {
  app: App;
  store: Store;
  ready: () => boolean;
  drift?: DriftScheduler;
  backups?: unknown;
  config?: ServerConfig;
  version: string;
}

const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();
// Fixed once: worked out at each scrape it could move by a second and look like a restart.
const STARTED = Math.floor(Date.now() / 1000 - process.uptime());
const seconds = (iso: string | null | undefined) => (iso ? Math.floor(Date.parse(iso) / 1000) : null);
const oldest = (list: string[]) => (list.length ? seconds(list.reduce((a, b) => (a < b ? a : b))) : null);

export const collect = (d: CollectDeps): Gauges => {
  const g = new Gauges();
  // One source that fails must not hide the others.
  const from = (what: string, fn: () => void) => {
    try { fn(); } catch (err) { log.warn('metrics: could not read a source', { what, err: (err as Error).message }); }
  };
  const projects = d.config?.metricsProjects === true;

  from('server', () => {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    g.set('teriac_build_info', 1, { version: d.version, node: process.version });
    g.set('teriac_ready', d.ready() ? 1 : 0);
    g.set('process_start_time_seconds', STARTED);
    g.set('process_cpu_seconds_total', (cpu.user + cpu.system) / 1e6);
    g.set('process_resident_memory_bytes', memory.rss);
    g.set('nodejs_heap_size_used_bytes', memory.heapUsed);
    g.set('nodejs_eventloop_lag_p99_seconds', loop.percentile(99) / 1e9);
    loop.reset();
  });
  from('queue', () => {
    const q = d.app.runQueue;
    g.set('teriac_run_slots', d.config?.parallelism);
    g.set('teriac_run_slots_busy', q?.active);
    g.set('teriac_run_queue_length', q?.waiting);
    g.set('teriac_applies_paused', d.app.appliesPaused?.() ? 1 : 0);
  });
  from('locks', () => {
    const locks = d.store.allLocks();
    g.set('teriac_locks', locks.length);
    g.set('teriac_oldest_lock_timestamp_seconds', oldest(locks.map(l => l.createdAt)));
    if (projects) for (const l of locks) g.set('teriac_project_locked', 1, { repo: l.repo, project: l.project, workspace: l.workspace });
    const applied = d.store.unmergedApplies();
    g.set('teriac_unmerged_applies', applied.length);
    g.set('teriac_oldest_unmerged_apply_timestamp_seconds', oldest(applied.map(a => a.at)));
    if (projects) for (const a of applied) g.set('teriac_project_unmerged_apply_timestamp_seconds', seconds(a.at), { repo: a.repo, project: a.project, workspace: a.workspace });
    g.set('teriac_emergency_grants_active', d.store.activeGrants().length);
    g.set('teriac_pending_events', d.store.pendingEventCount());
  });
  if (projects) from('projects', () => {
    for (const r of d.store.lastRunPerProject()) {
      const labels = { repo: r.repo, project: r.project, workspace: r.workspace, kind: r.kind };
      g.set('teriac_project_last_run_timestamp_seconds', seconds(r.at), labels);
      g.set('teriac_project_last_run_ok', r.status === 'success' ? 1 : 0, labels);
    }
  });
  if (d.drift) from('drift', () => {
    const schedules = d.drift!.schedules;
    g.set('teriac_drift_schedules', schedules.length);
    // Only schedules still configured: a removed one must not look drifted forever.
    const latest = d.store.latestDrift(schedules.map(s => s.key));
    for (const status of ['clean', 'drift', 'error']) g.set('teriac_drift_projects', latest.filter(r => r.status === status).length, { status });
    g.set('teriac_drift_last_check_timestamp_seconds', latest.length ? Math.max(...latest.map(r => seconds(r.at)!)) : null);
    if (projects) for (const r of latest) if (r.status !== 'error') g.set('teriac_project_drifted', r.status === 'drift' ? 1 : 0, { repo: r.repo, project: r.project, branch: r.branch });
  });
  const dir = d.config?.dataDir;
  if (dir) from('disk', () => {
    const fs = statfsSync(dir);
    g.set('teriac_data_size_bytes', fs.blocks * fs.bsize);
    g.set('teriac_data_free_bytes', fs.bavail * fs.bsize);
    g.set('teriac_database_size_bytes', statSync(join(dir, 'teriac.db')).size);
  });
  if (d.backups) from('backups', () => {
    const recent = d.store.recentBackups(50);
    const ok = recent.find(b => b.ok);
    g.set('teriac_backup_last_ok', recent[0] ? (recent[0].ok ? 1 : 0) : 1);
    g.set('teriac_backup_last_success_timestamp_seconds', ok ? seconds(ok.at) : 0);
    g.set('teriac_backup_last_size_bytes', ok?.bytes);
    g.set('teriac_backup_last_duration_seconds', recent[0]?.seconds);
  });
  return g;
};

// Prometheus text-format metrics, no client library needed. Counters and histograms are kept
// here as things happen; gauges are read at scrape time (collect.ts).
//
// /metrics can be reachable from outside, so nothing here names a repo, project or person,
// except the teriac_project_* series, which are off unless TERIAC_METRICS_PROJECTS=true. They say
// who ran something only with TERIAC_METRICS_USERS=true.
import type { Run } from './store.ts';

type Labels = Record<string, string | number>;
interface Def { type: 'counter' | 'gauge' | 'histogram'; help: string; buckets?: number[] }
interface Histogram { counts: number[]; sum: number; count: number }

const RUN = [5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
const QUEUE = [0.1, 1, 5, 15, 30, 60, 120, 300, 600, 1800, 3600];
const CALL = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const LONG = [60, 300, 900, 1800, 3600, 7200, 14_400, 28_800, 86_400, 172_800, 604_800, 1_209_600];
const MIB = 1024 * 1024;

export const METRICS: Record<string, Def> = {
  // Runs
  teriac_runs_total: { type: 'counter', help: 'Plan and apply runs by result.' },
  teriac_run_seconds: { type: 'histogram', help: 'Time spent per run.', buckets: RUN },
  teriac_run_queue_seconds: { type: 'histogram', help: 'Time a run waited for a free slot before it started.', buckets: QUEUE },
  teriac_run_cpu_seconds_total: { type: 'counter', help: 'CPU time used by Terraform, Terragrunt and providers.' },
  teriac_run_peak_memory_bytes: { type: 'histogram', help: 'Peak memory of a run, all its processes together.', buckets: [64, 128, 256, 512, 1024, 2048, 4096, 8192].map(m => m * MIB) },
  teriac_run_slots: { type: 'gauge', help: 'Runs that may go at once (TERIAC_PARALLELISM).' },
  teriac_run_slots_busy: { type: 'gauge', help: 'Run slots in use now (plans, applies, commands, drift checks).' },
  teriac_run_queue_length: { type: 'gauge', help: 'Runs waiting for a slot now.' },
  // Changes
  teriac_plan_results_total: { type: 'counter', help: 'Successful plans by outcome; destroys: it deletes or replaces something.' },
  teriac_planned_resources_total: { type: 'counter', help: 'Resource changes in successful plans.' },
  teriac_applied_resources_total: { type: 'counter', help: 'Resources changed by applies.' },
  // Delivery
  teriac_lead_time_seconds: { type: 'histogram', help: "From a PR's first run to a project's first successful apply.", buckets: LONG },
  teriac_plan_to_apply_seconds: { type: 'histogram', help: 'From a finished plan to the start of its apply: review and approval time.', buckets: LONG },
  teriac_apply_recovery_seconds: { type: 'histogram', help: "From a project's first failed apply to its next successful one.", buckets: LONG },
  // Guardrails
  teriac_plan_risk_total: { type: 'counter', help: 'Successful plans by risk level.' },
  teriac_policy_findings_total: { type: 'counter', help: 'Policy findings on plans.' },
  teriac_secrets_found_total: { type: 'counter', help: 'Runs whose output had something that looks like a secret (hidden).' },
  teriac_audit_events_total: { type: 'counter', help: 'Audit log entries: who was allowed or refused what.' },
  teriac_applies_paused: { type: 'gauge', help: '1 while all applies are paused from the dashboard.' },
  teriac_emergency_grants_active: { type: 'gauge', help: 'Emergency access grants in force.' },
  // Locks and unmerged applies
  teriac_locks: { type: 'gauge', help: 'Project locks held.' },
  teriac_oldest_lock_timestamp_seconds: { type: 'gauge', help: 'When the oldest lock was taken.' },
  teriac_unmerged_applies: { type: 'gauge', help: 'Projects applied from a PR that is not merged or closed yet.' },
  teriac_oldest_unmerged_apply_timestamp_seconds: { type: 'gauge', help: 'When the oldest unmerged apply ran.' },
  // Drift
  teriac_drift_checks_total: { type: 'counter', help: 'Drift checks of a project, by result.' },
  teriac_drift_run_failures_total: { type: 'counter', help: 'Drift schedules that failed before checking any project.' },
  teriac_drift_run_seconds: { type: 'histogram', help: 'Time a whole drift schedule took.', buckets: RUN },
  teriac_drift_schedules: { type: 'gauge', help: 'Drift schedules loaded.' },
  teriac_drift_projects: { type: 'gauge', help: "Projects by the result of their latest drift check." },
  teriac_drift_last_check_timestamp_seconds: { type: 'gauge', help: 'When a drift check last finished.' },
  // Events, commands, GitHub, chat, AI
  teriac_webhooks_total: { type: 'counter', help: 'Webhooks received.' },
  teriac_webhooks_rejected_total: { type: 'counter', help: 'Webhooks refused for a bad signature.' },
  teriac_event_seconds: { type: 'histogram', help: 'Time to handle an event, waiting included.', buckets: RUN },
  teriac_event_failures_total: { type: 'counter', help: 'Events that ended in an unexpected error.' },
  teriac_commands_total: { type: 'counter', help: 'PR commands run (teriac plan, apply, ...).' },
  teriac_github_requests_total: { type: 'counter', help: 'GitHub API requests by HTTP status; error: no answer.' },
  teriac_github_request_seconds: { type: 'histogram', help: 'GitHub API response time.', buckets: CALL },
  teriac_github_rate_limit: { type: 'gauge', help: 'GitHub API requests allowed per window.' },
  teriac_github_rate_limit_remaining: { type: 'gauge', help: 'GitHub API requests left in this window.' },
  teriac_github_rate_limit_reset_timestamp_seconds: { type: 'gauge', help: 'When the GitHub API window resets.' },
  teriac_notifications_total: { type: 'counter', help: 'Chat and webhook notifications, by channel type and result.' },
  teriac_ai_requests_total: { type: 'counter', help: 'AI requests by feature and result.' },
  teriac_ai_request_seconds: { type: 'histogram', help: 'AI response time.', buckets: [1, 2.5, 5, 10, 20, 30, 60, 120, 180] },
  teriac_ai_tokens_total: { type: 'counter', help: 'AI tokens used.' },
  // Server
  teriac_build_info: { type: 'gauge', help: 'Always 1; the version is in the labels.' },
  teriac_ready: { type: 'gauge', help: '1 when /readyz says ready.' },
  teriac_http_requests_total: { type: 'counter', help: 'HTTP requests by route and status.' },
  teriac_http_request_seconds: { type: 'histogram', help: 'HTTP response time (live output streams left out).', buckets: CALL },
  teriac_logins_total: { type: 'counter', help: 'Dashboard sign-ins.' },
  teriac_pending_events: { type: 'gauge', help: 'Events saved at shutdown, waiting to be replayed.' },
  teriac_database_size_bytes: { type: 'gauge', help: 'Size of the SQLite database.' },
  teriac_data_free_bytes: { type: 'gauge', help: 'Free space on the data volume.' },
  teriac_data_size_bytes: { type: 'gauge', help: 'Size of the data volume.' },
  process_start_time_seconds: { type: 'gauge', help: 'When the server started.' },
  process_cpu_seconds_total: { type: 'counter', help: 'CPU time used by the server itself.' },
  process_resident_memory_bytes: { type: 'gauge', help: 'Memory used by the server itself.' },
  nodejs_heap_size_used_bytes: { type: 'gauge', help: 'JavaScript heap in use.' },
  nodejs_eventloop_lag_p99_seconds: { type: 'gauge', help: 'Event loop delay since the last scrape, 99th percentile.' },
  // Backups (only when they are on)
  teriac_backup_last_ok: { type: 'gauge', help: '1 when the last backup worked.' },
  teriac_backup_last_success_timestamp_seconds: { type: 'gauge', help: 'When a backup last worked; 0: never.' },
  teriac_backup_last_size_bytes: { type: 'gauge', help: 'Size of the last good backup.' },
  teriac_backup_last_duration_seconds: { type: 'gauge', help: 'Time the last backup took.' },
  // Per project (only with TERIAC_METRICS_PROJECTS=true)
  teriac_project_runs_total: { type: 'counter', help: 'Runs per project.' },
  teriac_project_run_seconds_total: { type: 'counter', help: 'Time spent on runs per project.' },
  teriac_project_resources_total: { type: 'counter', help: 'Resource changes by resource type. kind plan: proposed by successful plans; apply: done by successful applies.' },
  teriac_project_plan_risk_total: { type: 'counter', help: 'Successful plans per project by risk level.' },
  teriac_project_policy_findings_total: { type: 'counter', help: 'Policy findings per project by rule.' },
  teriac_project_last_run_timestamp_seconds: { type: 'gauge', help: "When a project's last run of this kind started." },
  teriac_project_last_run_ok: { type: 'gauge', help: "1 when a project's last finished run of this kind worked." },
  teriac_project_locked: { type: 'gauge', help: '1 while a PR holds the project; no series otherwise.' },
  teriac_project_unmerged_apply_timestamp_seconds: { type: 'gauge', help: 'When an apply that is not merged yet ran.' },
  teriac_project_drifted: { type: 'gauge', help: '1 when the latest drift check found drift, 0 when clean; no series when it failed.' },
};

const esc = (v: string | number) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labelText = (labels: Labels) => Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`).join(',');
const sample = (name: string, labels: string, value: number) => `${name}${labels ? `{${labels}}` : ''} ${value}`;

// "module.db[\"a.b\"].aws_db_instance.main[0]" → "aws_db_instance".
export const resourceType = (address: string): string => {
  const parts = address.replace(/\["(?:[^"\\]|\\.)*"\]|\[\d+\]/g, '').split('.');
  while (parts[0] === 'module' && parts.length > 2) parts.splice(0, 2);
  return parts[0];
};

// One scrape's gauges, filled by collect.ts.
export class Gauges {
  readonly values = new Map<string, Map<string, number>>();
  set(name: string, value: number | null | undefined, labels: Labels = {}) {
    if (value === null || value === undefined || !Number.isFinite(value)) return;
    let m = this.values.get(name);
    if (!m) this.values.set(name, m = new Map());
    m.set(labelText(labels), value);
  }
}

export class Metrics {
  perProject = false;                       // TERIAC_METRICS_PROJECTS
  perUser = false;                          // TERIAC_METRICS_USERS: a user label on those series
  private counters = new Map<string, Map<string, number>>();
  private histograms = new Map<string, Map<string, Histogram>>();
  private live = new Gauges();              // gauges set as things happen (GitHub's rate limits)

  // rate() and increase() only count from a series' first sample, so one that first appears at 1
  // loses that event, and with labels like project or person most events are a first. So a new
  // counter or histogram series shows 0 for `holdMs` after its first scrape, then its real value.
  private holdMs: number;
  private firstShown = new Map<string, number>();
  private held(series: string, now: number): boolean {
    let first = this.firstShown.get(series);
    if (first === undefined) this.firstShown.set(series, first = now);
    return now - first < this.holdMs;
  }

  constructor(holdMs = 0) {
    this.holdMs = holdMs;
    // Known series start at 0, so rate() and increase() see the first event.
    for (const kind of ['plan', 'apply']) for (const status of ['success', 'failed']) this.inc('teriac_runs_total', { kind, status }, 0);
    for (const result of ['clean', 'drift', 'error']) this.inc('teriac_drift_checks_total', { result }, 0);
    for (const result of ['changes', 'no_changes', 'destroys']) this.inc('teriac_plan_results_total', { result }, 0);
    for (const action of ['added', 'changed', 'destroyed']) this.inc('teriac_applied_resources_total', { action }, 0);
    for (const kind of ['plan', 'apply']) this.inc('teriac_secrets_found_total', { kind }, 0);
    for (const kind of ['pr_opened', 'pr_updated', 'pr_closed', 'comment', 'apply_button', 'command']) this.inc('teriac_event_failures_total', { kind }, 0);
    for (const action of ['comment_edited', 'comment_deleted', 'plan_interrupted', 'apply_interrupted']) this.inc('teriac_audit_events_total', { action, allowed: 'false' }, 0);
    for (const action of ['override', 'break_glass_granted']) this.inc('teriac_audit_events_total', { action, allowed: 'true' }, 0);
    for (const via of ['password', 'oidc', 'github']) this.inc('teriac_logins_total', { via, result: 'failed' }, 0);
    this.inc('teriac_drift_run_failures_total', {}, 0);
    this.inc('teriac_webhooks_rejected_total', { platform: 'github' }, 0);
  }

  inc(name: string, labels: Labels = {}, by = 1) {
    let m = this.counters.get(name);
    if (!m) this.counters.set(name, m = new Map());
    const k = labelText(labels);
    m.set(k, (m.get(k) ?? 0) + by);
  }

  observe(name: string, labels: Labels, value: number) {
    if (!Number.isFinite(value) || value < 0) return;
    const buckets = METRICS[name].buckets!;
    let m = this.histograms.get(name);
    if (!m) this.histograms.set(name, m = new Map());
    const k = labelText(labels);
    let h = m.get(k);
    if (!h) m.set(k, h = { counts: buckets.map(() => 0), sum: 0, count: 0 });
    const i = buckets.findIndex(b => value <= b);
    if (i >= 0) h.counts[i]++;
    h.sum += value;
    h.count++;
  }

  gauge(name: string, value: number, labels: Labels = {}) { this.live.set(name, value, labels); }

  webhook(platform: string, kind: string) { this.inc('teriac_webhooks_total', { platform, kind }); }

  // A finished plan or apply, from its saved record.
  run(run: Run, seconds: number, queuedMs?: number) {
    const { kind, status } = run;
    this.inc('teriac_runs_total', { kind, status });
    this.observe('teriac_run_seconds', { kind }, seconds);
    if (queuedMs !== undefined) this.observe('teriac_run_queue_seconds', { kind }, queuedMs / 1000);
    if (run.usage && !(run.usage as { quick?: boolean }).quick) {
      this.inc('teriac_run_cpu_seconds_total', { kind }, run.usage.cpuSeconds);
      this.observe('teriac_run_peak_memory_bytes', { kind }, run.usage.peakMemory);
    }
    if (run.secrets.length) this.inc('teriac_secrets_found_total', { kind });
    if (kind === 'plan' && status === 'success') {
      this.inc('teriac_plan_results_total', { result: run.destroys ? 'destroys' : run.hasChanges ? 'changes' : 'no_changes' });
      const s = run.summary ? JSON.parse(run.summary) as Record<string, number> : {};
      for (const action of ['add', 'change', 'destroy', 'replace']) this.inc('teriac_planned_resources_total', { action }, s[action] || 0);
      if (run.risk) this.inc('teriac_plan_risk_total', { level: run.risk.level });
      const policy = run.policy ? JSON.parse(run.policy) as { mode: string; findings: { severity: string }[] } : null;
      for (const f of policy?.findings ?? []) this.inc('teriac_policy_findings_total', { severity: f.severity, mode: policy!.mode });
    }
    if (kind === 'apply' && run.applied) {
      for (const [action, n] of Object.entries(run.applied)) this.inc('teriac_applied_resources_total', { action }, n || 0);
    }
    if (this.perProject) {
      const p = { repo: run.repo, project: run.project, workspace: run.workspace, ...(this.perUser ? { user: run.user } : {}) };
      const all = { ...p, kind, status, engine: run.engine };
      this.inc('teriac_project_runs_total', all);
      this.inc('teriac_project_run_seconds_total', all, seconds);
      if (status !== 'success') return;
      const { changes = [] } = run.summary ? JSON.parse(run.summary) as { changes?: { address: string; action: string }[] } : {};
      for (const c of changes) this.inc('teriac_project_resources_total', { ...p, kind, resource_type: resourceType(c.address), action: c.action });
      if (kind !== 'plan') return;
      if (run.risk) this.inc('teriac_project_plan_risk_total', { ...p, level: run.risk.level });
      const { findings = [] } = run.policy ? JSON.parse(run.policy) as { findings?: { rule: string; severity: string }[] } : {};
      for (const f of findings) this.inc('teriac_project_policy_findings_total', { ...p, rule: f.rule, severity: f.severity });
    }
  }

  // Each metric's lines stay together under its HELP and TYPE, as the format requires.
  // Metrics with no series yet are left out.
  render(gauges: Gauges = new Gauges(), now = Date.now()): string {
    const lines: string[] = [];
    for (const [name, def] of Object.entries(METRICS)) {
      const out: string[] = [];
      for (const [labels, h] of this.histograms.get(name) ?? []) {
        let total = 0;
        const shown = this.held(`${name}{${labels}`, now) ? { counts: h.counts.map(() => 0), sum: 0, count: 0 } : h;
        const le = (b: string) => `${labels ? `${labels},` : ''}le="${b}"`;
        def.buckets!.forEach((b, i) => { total += shown.counts[i]; out.push(sample(`${name}_bucket`, le(String(b)), total)); });
        out.push(sample(`${name}_bucket`, le('+Inf'), shown.count), sample(`${name}_sum`, labels, shown.sum), sample(`${name}_count`, labels, shown.count));
      }
      for (const [labels, v] of this.counters.get(name) ?? []) out.push(sample(name, labels, this.held(`${name}{${labels}`, now) ? 0 : v));
      for (const src of [this.live.values.get(name), gauges.values.get(name)]) {
        for (const [labels, v] of src ?? []) out.push(sample(name, labels, v));
      }
      if (out.length) lines.push(`# HELP ${name} ${def.help}`, `# TYPE ${name} ${def.type}`, ...out);
    }
    return `${lines.join('\n')}\n`;
  }
}

export const metrics = new Metrics(60_000);

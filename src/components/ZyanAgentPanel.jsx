import React, { useState, useEffect, useCallback } from 'react';
import {
  Bot,
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  RefreshCw,
  CheckCircle2,
  Wrench,
  Clock,
  Activity,
  ChevronDown,
  ChevronUp,
  RotateCcw,
} from 'lucide-react';
import { supabase } from '../data/supabaseClient';

const RENDER_API_ORIGIN = import.meta.env.VITE_API_URL || 'https://movieverify-backend.onrender.com';

const ACTION_LABELS = {
  promote_due_campaigns: 'Promote Due Campaigns',
  sweep_expired_leases: 'Sweep Expired Leases',
  trigger_dispatch: 'Run Notification Dispatch',
};

function getCandidateApiBases() {
  const bases = [];
  if (typeof window !== 'undefined' && window.location?.origin) {
    // Same-origin /api/admin/* works cleanly when hosted on Cloudflare Pages (moviex.sbs)
    if (!window.location.hostname.endsWith('.vercel.app')) {
      bases.push('');
    }
  }
  if (!bases.includes(RENDER_API_ORIGIN)) {
    bases.push(RENDER_API_ORIGIN);
  }
  return bases;
}

function buildStateFromDbRows(runs = [], incidents = []) {
  const openIncidents = incidents.filter((i) => i.status === 'open');
  const openCritical = openIncidents.filter((i) => i.severity === 'critical').length;
  const openWarning = openIncidents.filter((i) => i.severity === 'warning').length;
  const latestRun = runs[0] || null;
  const overallStatus = openCritical > 0 ? 'critical' : openWarning > 0 ? 'warning' : latestRun?.overall_status || 'healthy';
  const healthScore =
    openIncidents.length > 0
      ? Math.max(0, Math.min(100, 100 - openCritical * 25 - openWarning * 10))
      : latestRun?.health_score ?? 100;

  return {
    overall_status: overallStatus,
    health_score: healthScore,
    open_critical_count: openCritical,
    open_warning_count: openWarning,
    latest_run: latestRun,
    recent_runs: runs,
    incidents,
  };
}

export default function ZyanAgentPanel({ onStatusChange }) {
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [busyActionId, setBusyActionId] = useState(null);
  const [filter, setFilter] = useState('open');
  const [scanMode, setScanMode] = useState('full');
  const [feedback, setFeedback] = useState(null);
  const [expandedEvidence, setExpandedEvidence] = useState({});

  const notifyParent = useCallback(
    (nextState) => {
      if (typeof onStatusChange === 'function' && nextState) {
        onStatusChange({
          status: nextState.overall_status || 'healthy',
          critical: nextState.open_critical_count || 0,
          warning: nextState.open_warning_count || 0,
          score: nextState.health_score ?? 100,
        });
      }
    },
    [onStatusChange]
  );

  const callRenderZyanApi = async (path, method = 'GET', body = null) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error('Admin session expired.');

    const bases = getCandidateApiBases();
    let lastErr = null;

    for (const base of bases) {
      try {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(25000),
        });
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
          lastErr = new Error(`Non-JSON response from ${base || 'origin'}`);
          continue;
        }
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || data.message || `HTTP ${res.status}`);
        }
        return data;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Render Agent Zyan API unavailable');
  };

  const loadFromSupabaseDirect = async () => {
    const [{ data: runs, error: runsErr }, { data: incidents, error: incErr }] = await Promise.all([
      supabase.from('zyan_scan_runs').select('*').order('created_at', { ascending: false }).limit(15),
      supabase.from('zyan_incidents').select('*').order('last_seen_at', { ascending: false }).limit(50),
    ]);
    if (runsErr) throw new Error(runsErr.message);
    if (incErr) throw new Error(incErr.message);
    return buildStateFromDbRows(runs || [], incidents || []);
  };

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      try {
        const data = await callRenderZyanApi('/api/admin/zyan/status');
        setScanMode('full');
        setState(data);
        notifyParent(data);
      } catch {
        const dbState = await loadFromSupabaseDirect();
        setScanMode('db_only');
        setState(dbState);
        notifyParent(dbState);
      }
    } catch (err) {
      setFeedback({ type: 'error', message: `Failed to load Agent Zyan data: ${err.message}` });
    } finally {
      setLoading(false);
    }
  }, [notifyParent]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const handleRunScan = async () => {
    setScanning(true);
    setFeedback(null);
    try {
      let nextState = null;
      try {
        nextState = await callRenderZyanApi('/api/admin/zyan/scan', 'POST', {
          triggered_by: 'admin_panel',
          auto_heal: true,
        });
        setScanMode('full');
      } catch {
        // Fallback: execute Supabase DB audit directly (works even if Render has not redeployed yet)
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('run_zyan_database_audit', {
          p_triggered_by: 'admin_panel',
          p_auto_heal: true,
        });
        if (rpcErr) throw new Error(rpcErr.message);
        nextState = await loadFromSupabaseDirect();
        nextState.last_scan = rpcRes;
        setScanMode('db_only');
      }

      setState(nextState);
      notifyParent(nextState);
      const crit = nextState.open_critical_count || 0;
      const warn = nextState.open_warning_count || 0;
      const healed = nextState.last_scan?.auto_healed_count || 0;
      setFeedback({
        type: crit > 0 ? 'error' : warn > 0 ? 'warning' : 'success',
        message:
          crit === 0 && warn === 0
            ? `Agent Zyan scan complete — Score ${nextState.health_score}/100! Sabhi systems healthy hain.${healed > 0 ? ` (${healed} issue auto-healed)` : ''}`
            : `Agent Zyan detected ${crit} critical aur ${warn} warning issue(s). Neeche details dekhein.${healed > 0 ? ` (${healed} issue auto-healed)` : ''}`,
      });
    } catch (err) {
      setFeedback({ type: 'error', message: `Scan failed: ${err.message}` });
    } finally {
      setScanning(false);
    }
  };

  const handleAction = async (action, incidentId = null) => {
    const key = `${action}:${incidentId || 'global'}`;
    setBusyActionId(key);
    setFeedback(null);
    try {
      let nextState = null;
      try {
        nextState = await callRenderZyanApi('/api/admin/zyan/action', 'POST', {
          action,
          incident_id: incidentId,
        });
      } catch {
        if (action === 'trigger_dispatch') {
          const { data: { session } } = await supabase.auth.getSession();
          const dispRes = await fetch('/api/notifications/campaigns', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${session?.access_token}`,
            },
            body: JSON.stringify({ action: 'dispatch_due' }),
          });
          if (!dispRes.ok) throw new Error('Dispatch fallback trigger failed');
        } else {
          const { error: actErr } = await supabase.rpc('resolve_zyan_incident_or_heal', {
            p_action: action,
            p_incident_id: incidentId,
          });
          if (actErr) throw new Error(actErr.message);
        }
        nextState = await loadFromSupabaseDirect();
      }
      setState(nextState);
      notifyParent(nextState);
      setFeedback({ type: 'success', message: `Action "${ACTION_LABELS[action] || action}" executed successfully.` });
    } catch (err) {
      setFeedback({ type: 'error', message: `Action failed: ${err.message}` });
    } finally {
      setBusyActionId(null);
    }
  };

  const incidents = state?.incidents || [];
  const filteredIncidents = incidents.filter((inc) => {
    if (filter === 'open') return inc.status === 'open' || inc.status === 'acknowledged';
    if (filter === 'critical') return inc.severity === 'critical' && inc.status !== 'resolved';
    if (filter === 'resolved') return inc.status === 'resolved';
    return true;
  });

  const overallStatus = state?.overall_status || 'healthy';
  const healthScore = state?.health_score ?? 100;
  const checks = state?.latest_run?.checks || [];
  const recentRuns = state?.recent_runs || [];

  const statusConfig =
    overallStatus === 'critical'
      ? {
          border: 'border-red-500/40 bg-red-950/20',
          badge: 'bg-red-500/20 text-red-300 border-red-500/40',
          scoreText: 'text-red-400',
          icon: ShieldAlert,
          label: 'CRITICAL ISSUE DETECTED',
        }
      : overallStatus === 'warning'
      ? {
          border: 'border-amber-500/40 bg-amber-950/20',
          badge: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
          scoreText: 'text-amber-400',
          icon: AlertTriangle,
          label: 'WARNINGS NEED ATTENTION',
        }
      : {
          border: 'border-emerald-500/35 bg-emerald-950/15',
          badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
          scoreText: 'text-emerald-400',
          icon: ShieldCheck,
          label: 'ALL SYSTEMS HEALTHY',
        };

  const StatusIcon = statusConfig.icon;

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className={`rounded-3xl border p-5 sm:p-6 transition-all ${statusConfig.border}`}>
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-cyan-500/30 to-blue-600/30 border border-cyan-400/40 flex items-center justify-center shrink-0 shadow-[0_0_24px_rgba(6,182,212,0.25)]">
              <Bot className="w-6 h-6 text-cyan-300" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg sm:text-xl font-black text-white tracking-tight">
                  Agent Zyan — Proactive Watchdog
                </h2>
                <span className={`text-[10px] font-extrabold uppercase px-2.5 py-0.5 rounded-full border inline-flex items-center gap-1 ${statusConfig.badge}`}>
                  <StatusIcon className="w-3 h-3" />
                  {statusConfig.label}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-gray-300 mt-1">
                24/7 automated health scanner: notifications, cron triggers, FCM queue, API proxies, download URLs & user reports ko monitor karta hai.
              </p>
              <div className="flex flex-wrap items-center gap-3 mt-2.5 text-[11px] text-gray-400">
                <span className="inline-flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5 text-cyan-400" />
                  Last scan:{' '}
                  <strong className="text-gray-200">
                    {state?.latest_run?.created_at
                      ? new Date(state.latest_run.created_at).toLocaleString()
                      : 'Not run yet'}
                  </strong>
                </span>
                <span>•</span>
                <span className="inline-flex items-center gap-1">
                  <Activity className="w-3.5 h-3.5 text-cyan-400" />
                  Mode:{' '}
                  <strong className="text-gray-200">
                    {scanMode === 'full' ? 'Full Stack (Render + DB + Edge)' : 'Supabase DB Watchdog (Redeploy Render for Edge/Telegram alerts)'}
                  </strong>
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <div className="text-right px-4 py-2 rounded-2xl bg-black/40 border border-white/10">
              <div className="text-[10px] uppercase tracking-wider text-gray-400 font-bold">Health Score</div>
              <div className={`text-2xl font-black ${statusConfig.scoreText}`}>
                {healthScore}
                <span className="text-sm text-gray-500">/100</span>
              </div>
            </div>

            <button
              type="button"
              onClick={handleRunScan}
              disabled={scanning || loading}
              className="px-4 py-3 rounded-2xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 disabled:opacity-60 text-white text-xs sm:text-sm font-bold flex items-center gap-2 shadow-[0_0_20px_rgba(8,145,178,0.4)] cursor-pointer transition active:scale-95"
            >
              <RefreshCw className={`w-4 h-4 ${scanning ? 'animate-spin' : ''}`} />
              <span>{scanning ? 'Scanning All Systems...' : 'Run Full Zyan Scan'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`rounded-2xl px-4 py-3 text-xs sm:text-sm font-medium border flex items-center justify-between gap-3 ${
            feedback.type === 'error'
              ? 'bg-red-950/40 border-red-500/40 text-red-200'
              : feedback.type === 'warning'
              ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
              : 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
          }`}
        >
          <span>{feedback.message}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-xs opacity-70 hover:opacity-100 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Subsystem Check Cards */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-xs font-extrabold uppercase tracking-wider text-gray-400">
            Monitored Subsystems ({checks.length})
          </h3>
          <button
            type="button"
            onClick={loadStatus}
            disabled={loading}
            className="text-xs text-cyan-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {loading && !state ? (
          <div className="text-center py-8 text-gray-400 text-sm">Loading Agent Zyan telemetry...</div>
        ) : checks.length === 0 ? (
          <div className="rounded-2xl border border-white/10 bg-black/30 p-5 text-sm text-gray-400">
            Abhi tak koi scan record nahi mila — upar <strong className="text-white">Run Full Zyan Scan</strong> button par click karein.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {checks.map((chk) => {
              const isCrit = chk.status === 'critical';
              const isWarn = chk.status === 'warning';
              return (
                <div
                  key={chk.key}
                  className={`rounded-2xl border p-3.5 bg-[#121218] transition ${
                    isCrit
                      ? 'border-red-500/40'
                      : isWarn
                      ? 'border-amber-500/35'
                      : 'border-white/10'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-white truncate">{chk.label}</span>
                    <span
                      className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${
                        isCrit
                          ? 'bg-red-500/20 text-red-300'
                          : isWarn
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-emerald-500/15 text-emerald-300'
                      }`}
                    >
                      {chk.status}
                    </span>
                  </div>
                  <p className="text-[11px] text-gray-400 mt-1.5 break-words">{chk.detail}</p>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Proactive Bug / Incident Feed */}
      <div className="rounded-3xl border border-white/10 bg-[#111116] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h3 className="text-sm font-black text-white">
            Detected Issues & Alert Feed
          </h3>
          <div className="flex flex-wrap gap-1.5">
            {[
              { id: 'open', label: `Open (${incidents.filter((i) => i.status !== 'resolved').length})` },
              { id: 'critical', label: `Critical (${incidents.filter((i) => i.severity === 'critical' && i.status !== 'resolved').length})` },
              { id: 'resolved', label: `Resolved (${incidents.filter((i) => i.status === 'resolved').length})` },
              { id: 'all', label: `All (${incidents.length})` },
            ].map((pill) => (
              <button
                key={pill.id}
                type="button"
                onClick={() => setFilter(pill.id)}
                className={`px-3 py-1 rounded-full text-xs font-bold border transition cursor-pointer ${
                  filter === pill.id
                    ? 'bg-cyan-600 text-white border-cyan-400/60'
                    : 'bg-white/5 text-gray-300 border-white/10 hover:bg-white/10'
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>
        </div>

        {filteredIncidents.length === 0 ? (
          <div className="rounded-2xl border border-emerald-500/20 bg-emerald-950/10 p-6 text-center">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto mb-2" />
            <p className="text-sm font-bold text-white">No issues in this view</p>
            <p className="text-xs text-gray-400 mt-1">
              Agent Zyan har 10–15 minute me check karta rahega aur problem aate hi yahin alert dikha dega.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredIncidents.map((inc) => {
              const isResolved = inc.status === 'resolved';
              const isCrit = inc.severity === 'critical';
              const isExpanded = Boolean(expandedEvidence[inc.id]);
              return (
                <div
                  key={inc.id}
                  className={`rounded-2xl border p-4 space-y-3 ${
                    isResolved
                      ? 'border-white/10 bg-black/30 opacity-75'
                      : isCrit
                      ? 'border-red-500/40 bg-red-950/15'
                      : 'border-amber-500/35 bg-amber-950/15'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${
                            isResolved
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              : isCrit
                              ? 'bg-red-500/20 text-red-300 border-red-500/40'
                              : 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                          }`}
                        >
                          {isResolved ? 'RESOLVED' : inc.severity}
                        </span>
                        <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded-full bg-white/10 text-gray-300">
                          {inc.category}
                        </span>
                        <span className="text-[11px] text-gray-400">
                          Seen {inc.occurrence_count || 1}x • Last: {new Date(inc.last_seen_at).toLocaleString()}
                        </span>
                      </div>
                      <h4 className="text-sm font-bold text-white">{inc.title}</h4>
                      <p className="text-xs text-gray-300">{inc.description}</p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {!isResolved && inc.auto_fix_action && (
                        <button
                          type="button"
                          onClick={() => handleAction(inc.auto_fix_action, inc.id)}
                          disabled={busyActionId !== null}
                          className="px-3 py-1.5 rounded-xl bg-cyan-600/80 hover:bg-cyan-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          <Wrench className="w-3.5 h-3.5" />
                          <span>{ACTION_LABELS[inc.auto_fix_action] || inc.auto_fix_action}</span>
                        </button>
                      )}
                      {isResolved ? (
                        <button
                          type="button"
                          onClick={() => handleAction('reopen', inc.id)}
                          disabled={busyActionId !== null}
                          className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-gray-200 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Reopen</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleAction('resolve', inc.id)}
                          disabled={busyActionId !== null}
                          className="px-3 py-1.5 rounded-xl bg-emerald-600/80 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Mark Resolved</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="rounded-xl bg-black/40 border border-white/10 px-3 py-2 text-xs text-cyan-200">
                    <strong className="text-cyan-400">Recommended Fix:</strong> {inc.recommendation}
                  </div>

                  {inc.evidence && Object.keys(inc.evidence).length > 0 && (
                    <div>
                      <button
                        type="button"
                        onClick={() => setExpandedEvidence((prev) => ({ ...prev, [inc.id]: !isExpanded }))}
                        className="text-[11px] text-gray-400 hover:text-white flex items-center gap-1 cursor-pointer"
                      >
                        {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        <span>{isExpanded ? 'Hide Technical Evidence' : 'View Technical Evidence'}</span>
                      </button>
                      {isExpanded && (
                        <pre className="mt-2 p-3 rounded-xl bg-black/60 border border-white/10 text-[11px] text-gray-300 overflow-x-auto">
                          {JSON.stringify(inc.evidence, null, 2)}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Recent Audit Runs */}
      {recentRuns.length > 0 && (
        <div className="rounded-3xl border border-white/10 bg-[#111116] p-4 sm:p-5">
          <h3 className="text-xs font-extrabold uppercase tracking-wider text-gray-400 mb-3">
            Recent Watchdog Scans
          </h3>
          <div className="space-y-1.5">
            {recentRuns.slice(0, 8).map((run) => (
              <div
                key={run.id}
                className="flex flex-wrap items-center justify-between gap-2 text-xs py-2 px-3 rounded-xl bg-black/35 border border-white/5"
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      run.overall_status === 'critical'
                        ? 'bg-red-400'
                        : run.overall_status === 'warning'
                        ? 'bg-amber-400'
                        : 'bg-emerald-400'
                    }`}
                  />
                  <span className="font-mono text-gray-200">{run.triggered_by}</span>
                  <span className="text-gray-400">
                    • Score {run.health_score}/100 ({run.checks_executed} checks
                    {run.auto_healed_count > 0 ? `, ${run.auto_healed_count} healed` : ''})
                  </span>
                </div>
                <span className="text-[11px] text-gray-500">
                  {run.duration_ms}ms • {new Date(run.created_at).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

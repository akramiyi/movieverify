const crypto = require('node:crypto');
const { escapeHtml } = require('./telegramPosterNotifier');

const DEFAULT_PUBLIC_SITE = 'https://moviex.sbs';
const DEFAULT_VERCEL_ORIGIN = 'https://movieverify.vercel.app';
const CRITICAL_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const WARNING_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_SAMPLE_LINK_PROBES = 8;

function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Shared Admin / Worker authentication verifier for Express endpoints.
 * Supports:
 * - Cron/Worker secret headers or query parameter (when allowCron is true)
 * - Signed HMAC session token issued by /api/admin-login
 * - Authenticated Supabase admin JWT verified via admin_users or ADMIN_EMAIL
 */
async function authorizeAdminRequest(req, supabaseClient, options = {}) {
  const { allowCron = false, env = process.env } = options;
  const headers = req?.headers || {};
  const query = req?.query || {};

  if (allowCron) {
    const cronSecret = env.CRON_SECRET || env.SITE_LOCK_KEY;
    const providedCronHeader = headers['x-cron-secret'];
    if (cronSecret) {
      if (providedCronHeader && timingSafeCompare(String(providedCronHeader), cronSecret)) {
        return { authorized: true, role: 'cron' };
      }
      if (query.secret && timingSafeCompare(String(query.secret), cronSecret)) {
        return { authorized: true, role: 'cron' };
      }
    }
  }

  const authHeader = headers.authorization;
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return { authorized: false };
  }

  const token = authHeader.slice(7).trim();
  if (!token) return { authorized: false };

  // 1. Verify custom salted HMAC admin token
  const parts = token.split('.');
  if (parts.length === 2) {
    const [tokenData, signature] = parts;
    const salt = env.ADMIN_HMAC_SALT || 'movieverify-hmac-salt-2026';
    const expectedSignature = crypto.createHmac('sha256', salt).update(tokenData).digest('base64url');
    if (timingSafeCompare(signature, expectedSignature)) {
      try {
        const payload = JSON.parse(Buffer.from(tokenData, 'base64url').toString('utf8'));
        const nowSec = Math.floor(Date.now() / 1000);
        if ((!payload.exp || payload.exp >= nowSec) && payload.role === 'admin') {
          return { authorized: true, role: 'admin_hmac' };
        }
      } catch {
        // Fall through to Supabase JWT validation
      }
    }
  }

  // 2. Verify Supabase Admin JWT
  if (supabaseClient) {
    try {
      const { data: userData, error: userErr } = await supabaseClient.auth.getUser(token);
      const user = userData?.user;
      if (!userErr && user) {
        const adminEmails = (env.ADMIN_EMAIL || 'meakramiyi@gmail.com')
          .split(',')
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean);
        if (adminEmails.includes((user.email || '').toLowerCase())) {
          return { authorized: true, role: 'supabase_admin', userId: user.id };
        }
        const { data: adminRow } = await supabaseClient
          .from('admin_users')
          .select('user_id')
          .eq('user_id', user.id)
          .maybeSingle();
        if (adminRow) {
          return { authorized: true, role: 'supabase_admin', userId: user.id };
        }
      }
    } catch (err) {
      console.warn('[AdminAuth] Error validating Supabase token:', err.message);
    }
  }

  return { authorized: false };
}

async function probeEndpoint({ key, label, category, fingerprint, url, headers = {}, expectStatuses = [200], requireJson = true, recommendation, fetchImpl }) {
  const startedAt = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });
    const latencyMs = Date.now() - startedAt;
    const statusOk = expectStatuses.includes(res.status);
    let bodyValid = true;

    if (requireJson && statusOk) {
      try {
        await res.json();
      } catch {
        bodyValid = false;
      }
    }

    if (!statusOk || !bodyValid) {
      const reason = !statusOk ? `HTTP ${res.status}` : 'Invalid JSON payload';
      return {
        fingerprint,
        category,
        severity: res.status >= 500 || res.status === 0 ? 'critical' : 'warning',
        healthy: false,
        title: `${label} Returned ${reason}`,
        description: `${url} responded with ${reason} in ${latencyMs}ms.`,
        recommendation,
        evidence: { url, status: res.status, latency_ms: latencyMs, valid_json: bodyValid },
        check: { key, label, status: res.status >= 500 ? 'critical' : 'warning', detail: `${reason} (${latencyMs}ms)` },
      };
    }

    const slow = latencyMs > 5000;
    return {
      fingerprint,
      category,
      severity: 'warning',
      healthy: !slow,
      title: slow ? `${label} High Latency (${latencyMs}ms)` : `${label} Healthy`,
      description: `${url} responded HTTP ${res.status} in ${latencyMs}ms.`,
      recommendation,
      evidence: { url, status: res.status, latency_ms: latencyMs },
      check: { key, label, status: slow ? 'warning' : 'healthy', detail: `HTTP ${res.status} (${latencyMs}ms)` },
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    return {
      fingerprint,
      category,
      severity: 'critical',
      healthy: false,
      title: `${label} Unreachable`,
      description: `Request to ${url} failed after ${latencyMs}ms: ${err.message}`,
      recommendation,
      evidence: { url, error: err.message, latency_ms: latencyMs },
      check: { key, label, status: 'critical', detail: err.message || 'Unreachable' },
    };
  }
}

async function probeSampleDownloadUrls(supabase, fetchImpl) {
  if (!supabase) {
    return {
      fingerprint: 'links:live_http_dead',
      category: 'links',
      severity: 'warning',
      healthy: true,
      title: 'Live Download URL Probe',
      description: 'Skipped (Supabase unavailable)',
      recommendation: 'Verify download links.',
      evidence: {},
      check: { key: 'live_link_urls', label: 'Live Download URLs', status: 'healthy', detail: 'Skipped' },
    };
  }

  try {
    const { data: rows, error } = await supabase
      .from('download_links')
      .select('id, title, download480p, download720p, download1080p')
      .order('updated_at', { ascending: false })
      .limit(12);

    if (error) throw new Error(error.message);

    const targets = [];
    for (const row of rows || []) {
      const candidate = [row.download1080p, row.download720p, row.download480p].find(
        (u) => typeof u === 'string' && /^https?:\/\//i.test(u.trim())
      );
      if (candidate && targets.length < MAX_SAMPLE_LINK_PROBES) {
        targets.push({ id: row.id, title: row.title || row.id, url: candidate.trim() });
      }
    }

    const deadLinks = [];
    await Promise.all(
      targets.map(async (item) => {
        try {
          const res = await fetchImpl(item.url, {
            method: 'HEAD',
            redirect: 'follow',
            signal: AbortSignal.timeout(4500),
          });
          // Only treat clear 404/410/5xx as dead (many file hosts return 403/405 for bot HEAD probes)
          if (res.status === 404 || res.status === 410 || res.status >= 500) {
            deadLinks.push({ id: item.id, title: item.title, url: item.url, status: res.status });
          }
        } catch (err) {
          if (!/abort|timeout/i.test(err.message || '')) {
            deadLinks.push({ id: item.id, title: item.title, url: item.url, error: err.message });
          }
        }
      })
    );

    const healthy = deadLinks.length === 0;
    return {
      fingerprint: 'links:live_http_dead',
      category: 'links',
      severity: 'warning',
      healthy,
      title: healthy
        ? 'Sample Download Links Reachable'
        : `${deadLinks.length} Recent Download Link(s) Returning Dead/Error HTTP`,
      description: healthy
        ? `Probed ${targets.length} recent download links cleanly.`
        : `Dead or broken download hosts detected across ${deadLinks.length} of ${targets.length} recently updated titles.`,
      recommendation: 'Check flagged titles in Downloads DB and replace broken mirror URLs.',
      evidence: { probed: targets.length, dead_count: deadLinks.length, dead_links: deadLinks.slice(0, 5) },
      check: {
        key: 'live_link_urls',
        label: 'Live Mirror Probes',
        status: healthy ? 'healthy' : 'warning',
        detail: healthy ? `${targets.length} recent URLs reachable` : `${deadLinks.length}/${targets.length} dead URLs`,
      },
    };
  } catch (err) {
    return {
      fingerprint: 'links:live_http_dead',
      category: 'links',
      severity: 'warning',
      healthy: true,
      title: 'Live Download URL Probe Skipped',
      description: err.message,
      recommendation: 'Retry link scan.',
      evidence: { error: err.message },
      check: { key: 'live_link_urls', label: 'Live Mirror Probes', status: 'healthy', detail: 'Skipped on query err' },
    };
  }
}

async function syncProbeIncidents(supabase, probeResults) {
  for (const item of probeResults) {
    const { error } = await supabase.rpc('_zyan_sync_incident', {
      p_fingerprint: item.fingerprint,
      p_is_healthy: Boolean(item.healthy),
      p_category: item.category,
      p_severity: item.severity,
      p_title: item.title,
      p_description: item.description,
      p_recommendation: item.recommendation,
      p_auto_fix_action: item.auto_fix_action || null,
      p_evidence: item.evidence || {},
    });
    if (error) {
      console.warn(`[AgentZyan] Failed to sync incident ${item.fingerprint}:`, error.message);
    }
  }
}

async function dispatchZyanTelegramAlerts({ supabase, bot, adminIds = [], openIncidents = [], nowMs = Date.now() }) {
  if (!bot || !Array.isArray(adminIds) || adminIds.length === 0 || openIncidents.length === 0) {
    return 0;
  }

  const dueIncidents = openIncidents.filter((inc) => {
    if (inc.severity !== 'critical' && inc.severity !== 'warning') return false;
    const lastAlertedMs = inc.last_alerted_at ? new Date(inc.last_alerted_at).getTime() : 0;
    const cooldownMs = inc.severity === 'critical' ? CRITICAL_ALERT_COOLDOWN_MS : WARNING_ALERT_COOLDOWN_MS;
    return !lastAlertedMs || nowMs - lastAlertedMs >= cooldownMs;
  });

  if (dueIncidents.length === 0) return 0;

  const lines = dueIncidents.slice(0, 6).map((inc) => {
    const icon = inc.severity === 'critical' ? '🚨' : '⚠️';
    return `${icon} <b>${escapeHtml(inc.title)}</b>\n   • Category: <code>${escapeHtml(inc.category)}</code> | Seen: ${inc.occurrence_count || 1}x\n   • Fix: ${escapeHtml(inc.recommendation)}`;
  });

  const message =
    `🤖 <b>Agent Zyan — Proactive Health Alert</b>\n\n` +
    `${lines.join('\n\n')}\n\n` +
    `<i>Open MovieVerify Admin Panel → 🤖 Agent Zyan for live diagnostics &amp; one-click recovery.</i>`;

  let sentAdmins = 0;
  for (const chatId of adminIds) {
    try {
      await bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
      sentAdmins += 1;
    } catch (err) {
      console.warn(`[AgentZyan] Failed sending Telegram alert to ${chatId}:`, err.message);
    }
  }

  if (sentAdmins > 0 && supabase) {
    const ids = dueIncidents.map((inc) => inc.id).filter(Boolean);
    if (ids.length > 0) {
      await supabase
        .from('zyan_incidents')
        .update({ last_alerted_at: new Date(nowMs).toISOString() })
        .in('id', ids);
    }
  }

  return dueIncidents.length;
}

/**
 * Executes a full-stack Agent Zyan scan:
 * 1. Database audit RPC (notifications, leases, cron, pg_net, links, reports, email)
 * 2. Live HTTP & edge probes (Cloudflare proxy, Vercel APIs, TMDB API, live mirror URLs, Render memory)
 * 3. Updates combined run status & sends deduplicated Telegram alerts for active bugs
 */
async function runFullZyanAudit({
  supabase,
  bot = null,
  adminIds = [],
  tmdbToken = process.env.TMDB_TOKEN,
  publicSiteUrl = process.env.PUBLIC_SITE_URL || DEFAULT_PUBLIC_SITE,
  vercelOrigin = process.env.VERCEL_APP_ORIGIN || DEFAULT_VERCEL_ORIGIN,
  triggeredBy = 'render_bot',
  autoHeal = true,
  sendTelegramAlerts = true,
  fetchImpl = fetch,
} = {}) {
  if (!supabase) {
    throw new Error('Supabase client is unavailable for Agent Zyan');
  }

  const scanStartedAt = Date.now();

  // 1. Run core SQL watchdog audit first
  const { data: dbAudit, error: dbErr } = await supabase.rpc('run_zyan_database_audit', {
    p_triggered_by: triggeredBy,
    p_auto_heal: autoHeal,
  });
  if (dbErr) {
    throw new Error(`Zyan DB audit failed: ${dbErr.message}`);
  }

  // 2. Run external network/API/link probes concurrently
  const tmdbHeaders = tmdbToken
    ? { Authorization: `Bearer ${tmdbToken}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };

  const probes = await Promise.all([
    probeEndpoint({
      key: 'edge_proxy',
      label: 'Edge Proxy (moviex.sbs)',
      category: 'api',
      fingerprint: 'api:cloudflare_edge_proxy',
      url: `${publicSiteUrl}/api/home-feed`,
      recommendation: 'Verify Cloudflare Pages function functions/api/[[path]].js and Render/Vercel upstream connectivity.',
      fetchImpl,
    }),
    probeEndpoint({
      key: 'vercel_dispatch_endpoint',
      label: 'Vercel Notifications API',
      category: 'api',
      fingerprint: 'api:vercel_notifications',
      url: `${vercelOrigin}/api/notifications/user`,
      expectStatuses: [200, 401],
      recommendation: 'Inspect Vercel Functions logs for /api/notifications/* runtime errors or env misconfiguration.',
      fetchImpl,
    }),
    probeEndpoint({
      key: 'tmdb_upstream',
      label: 'TMDB Upstream API',
      category: 'tmdb',
      fingerprint: 'api:tmdb_upstream',
      url: 'https://api.themoviedb.org/3/configuration',
      headers: tmdbHeaders,
      recommendation: 'Verify TMDB_TOKEN / VITE_TMDB_TOKEN validity and TMDB API reachability.',
      fetchImpl,
    }),
    probeSampleDownloadUrls(supabase, fetchImpl),
  ]);

  // Render process memory check
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const memoryHealthy = rssMb < 440;
  probes.push({
    fingerprint: 'worker:render_memory_high',
    category: 'api',
    severity: 'warning',
    healthy: memoryHealthy,
    title: memoryHealthy ? 'Render Worker Memory Normal' : `High Render Worker Memory Usage (${rssMb} MB)`,
    description: `Bot Express process RSS is currently ${rssMb} MB.`,
    recommendation: 'Clear large caches or restart Render service if RSS approaches the 512 MB instance limit.',
    evidence: { rss_mb: rssMb },
    check: { key: 'render_memory', label: 'Bot Server Memory', status: memoryHealthy ? 'healthy' : 'warning', detail: `${rssMb} MB RSS` },
  });

  await syncProbeIncidents(supabase, probes);

  // 3. Recompute combined health summary after syncing external probes
  const { data: openIncidentsData } = await supabase
    .from('zyan_incidents')
    .select('*')
    .eq('status', 'open')
    .order('last_seen_at', { ascending: false });

  const openIncidents = openIncidentsData || [];
  const openCritical = openIncidents.filter((i) => i.severity === 'critical').length;
  const openWarning = openIncidents.filter((i) => i.severity === 'warning').length;
  const combinedStatus = openCritical > 0 ? 'critical' : openWarning > 0 ? 'warning' : 'healthy';
  const combinedScore = Math.max(0, Math.min(100, 100 - openCritical * 25 - openWarning * 10));
  const combinedChecks = [...(Array.isArray(dbAudit?.checks) ? dbAudit.checks : []), ...probes.map((p) => p.check)];
  const totalDurationMs = Date.now() - scanStartedAt;

  if (dbAudit?.run_id) {
    await supabase
      .from('zyan_scan_runs')
      .update({
        overall_status: combinedStatus,
        health_score: combinedScore,
        checks_executed: combinedChecks.length,
        open_critical_count: openCritical,
        open_warning_count: openWarning,
        duration_ms: totalDurationMs,
        checks: combinedChecks,
      })
      .eq('id', dbAudit.run_id);
  }

  let alertsDispatched = 0;
  if (sendTelegramAlerts && openIncidents.length > 0) {
    alertsDispatched = await dispatchZyanTelegramAlerts({
      supabase,
      bot,
      adminIds,
      openIncidents,
    });
  }

  return {
    run_id: dbAudit?.run_id || null,
    triggered_by: triggeredBy,
    overall_status: combinedStatus,
    health_score: combinedScore,
    checks_executed: combinedChecks.length,
    open_critical_count: openCritical,
    open_warning_count: openWarning,
    auto_healed_count: dbAudit?.auto_healed_count || 0,
    alerts_dispatched: alertsDispatched,
    duration_ms: totalDurationMs,
    checks: combinedChecks,
    open_incidents: openIncidents,
  };
}

async function getZyanDashboardState(supabase) {
  if (!supabase) throw new Error('Supabase client unavailable');

  const [{ data: runs, error: runsErr }, { data: incidents, error: incErr }] = await Promise.all([
    supabase.from('zyan_scan_runs').select('*').order('created_at', { ascending: false }).limit(15),
    supabase.from('zyan_incidents').select('*').order('last_seen_at', { ascending: false }).limit(50),
  ]);

  if (runsErr) throw new Error(runsErr.message);
  if (incErr) throw new Error(incErr.message);

  const allIncidents = incidents || [];
  const openIncidents = allIncidents.filter((i) => i.status === 'open');
  const openCritical = openIncidents.filter((i) => i.severity === 'critical').length;
  const openWarning = openIncidents.filter((i) => i.severity === 'warning').length;
  const latestRun = (runs || [])[0] || null;
  const overallStatus = openCritical > 0 ? 'critical' : openWarning > 0 ? 'warning' : latestRun?.overall_status || 'healthy';
  const healthScore =
    openIncidents.length > 0
      ? Math.max(0, Math.min(100, 100 - openCritical * 25 - openWarning * 10))
      : latestRun?.health_score ?? 100;

  return {
    success: true,
    overall_status: overallStatus,
    health_score: healthScore,
    open_critical_count: openCritical,
    open_warning_count: openWarning,
    latest_run: latestRun,
    recent_runs: runs || [],
    incidents: allIncidents,
  };
}

async function postVercelNotificationDispatch({
  payload = { batch_size: 50, sweep_expired: true },
  vercelOrigin = process.env.VERCEL_APP_ORIGIN || DEFAULT_VERCEL_ORIGIN,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const candidates = Array.from(
    new Set(
      [env.INTERNAL_WORKER_SECRET, env.CRON_SECRET, env.SUPABASE_SERVICE_ROLE_KEY]
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean)
    )
  );

  if (candidates.length === 0) {
    throw new Error('Missing worker secret for dispatch trigger');
  }

  let lastStatus = 500;
  let lastBody = {};

  for (let i = 0; i < candidates.length; i += 1) {
    const secret = candidates[i];
    const res = await fetchImpl(`${vercelOrigin}/api/notifications/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-worker-secret': secret,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000),
    });

    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      return { ok: true, status: res.status, body };
    }

    lastStatus = res.status;
    lastBody = body;

    // Only retry next candidate secret when authorization fails (401)
    if (res.status !== 401) {
      break;
    }
  }

  return { ok: false, status: lastStatus, body: lastBody };
}

async function executeZyanRecoveryAction({
  supabase,
  action,
  incidentId = null,
  vercelOrigin = process.env.VERCEL_APP_ORIGIN || DEFAULT_VERCEL_ORIGIN,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!supabase) throw new Error('Supabase client unavailable');

  if (action === 'trigger_dispatch') {
    const dispatchRes = await postVercelNotificationDispatch({
      payload: { batch_size: 50, sweep_expired: true },
      vercelOrigin,
      env,
      fetchImpl,
    });
    if (!dispatchRes.ok) {
      throw new Error(
        dispatchRes.body?.error || dispatchRes.body?.message || `Dispatch returned HTTP ${dispatchRes.status}`
      );
    }
    await supabase.rpc('run_zyan_database_audit', { p_triggered_by: 'admin_heal', p_auto_heal: false });
    return { success: true, action, dispatch: dispatchRes.body };
  }

  const { data, error } = await supabase.rpc('resolve_zyan_incident_or_heal', {
    p_action: action,
    p_incident_id: incidentId || null,
  });

  if (error) {
    throw new Error(error.message);
  }
  return data;
}

function formatZyanTelegramReport(stateOrScan) {
  const status = stateOrScan.overall_status || 'healthy';
  const score = stateOrScan.health_score ?? 100;
  const statusIcon = status === 'critical' ? '🚨' : status === 'warning' ? '⚠️' : '✅';
  const openList =
    stateOrScan.open_incidents ||
    (stateOrScan.incidents || []).filter((i) => i.status === 'open');
  const checks = stateOrScan.checks || stateOrScan.latest_run?.checks || [];

  const checkLines = checks.slice(0, 12).map((c) => {
    const icon = c.status === 'critical' ? '🔴' : c.status === 'warning' ? '🟡' : '🟢';
    return `${icon} <b>${escapeHtml(c.label)}</b>: ${escapeHtml(c.detail)}`;
  });

  const issueLines = openList.slice(0, 5).map((i) => {
    const icon = i.severity === 'critical' ? '🚨' : '⚠️';
    return `${icon} <b>${escapeHtml(i.title)}</b> (${i.occurrence_count || 1}x)\n   <i>${escapeHtml(i.recommendation)}</i>`;
  });

  const lastChecked = stateOrScan.latest_run?.created_at
    ? new Date(stateOrScan.latest_run.created_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
    : 'Just now';

  return (
    `🤖 <b>Agent Zyan — System Health Report</b>\n\n` +
    `${statusIcon} <b>Overall Status:</b> <code>${escapeHtml(status.toUpperCase())}</code> (<b>${score}/100</b>)\n` +
    `🕒 <b>Last Audit:</b> ${escapeHtml(lastChecked)}\n\n` +
    (checkLines.length > 0 ? `<b>Subsystems:</b>\n${checkLines.join('\n')}\n\n` : '') +
    (issueLines.length > 0
      ? `<b>Active Bugs / Warnings (${openList.length}):</b>\n${issueLines.join('\n\n')}`
      : '🎉 <b>Zero active issues detected! All systems operational.</b>')
  );
}

module.exports = {
  authorizeAdminRequest,
  postVercelNotificationDispatch,
  probeEndpoint,
  probeSampleDownloadUrls,
  dispatchZyanTelegramAlerts,
  runFullZyanAudit,
  getZyanDashboardState,
  executeZyanRecoveryAction,
  formatZyanTelegramReport,
  CRITICAL_ALERT_COOLDOWN_MS,
  WARNING_ALERT_COOLDOWN_MS,
};

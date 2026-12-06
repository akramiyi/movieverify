import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const zyanAgent = require('../../telegram-bot/zyanAgent.js');

const {
  authorizeAdminRequest,
  probeEndpoint,
  dispatchZyanTelegramAlerts,
  runFullZyanAudit,
  executeZyanRecoveryAction,
  formatZyanTelegramReport,
} = zyanAgent;

function makeHmacToken(payload, salt = 'test-salt') {
  const tokenData = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', salt).update(tokenData).digest('base64url');
  return `${tokenData}.${signature}`;
}

test('Agent Zyan: authorizeAdminRequest enforces strict admin/cron privileges', async () => {
  const env = {
    ADMIN_HMAC_SALT: 'test-salt',
    CRON_SECRET: 'cron-xyz-123',
    ADMIN_EMAIL: 'boss@moviex.sbs',
  };

  // Unauthenticated request rejected
  assert.deepEqual(await authorizeAdminRequest({ headers: {} }, null, { env }), { authorized: false });

  // Cron secret rejected unless allowCron=true
  const cronReq = { headers: { 'x-cron-secret': 'cron-xyz-123' } };
  assert.deepEqual(await authorizeAdminRequest(cronReq, null, { env, allowCron: false }), { authorized: false });
  assert.deepEqual(await authorizeAdminRequest(cronReq, null, { env, allowCron: true }), { authorized: true, role: 'cron' });

  // Signed HMAC admin token accepted; expired rejected
  const validToken = makeHmacToken({ role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 }, env.ADMIN_HMAC_SALT);
  const expiredToken = makeHmacToken({ role: 'admin', exp: 1000 }, env.ADMIN_HMAC_SALT);
  assert.equal((await authorizeAdminRequest({ headers: { authorization: `Bearer ${validToken}` } }, null, { env })).authorized, true);
  assert.equal((await authorizeAdminRequest({ headers: { authorization: `Bearer ${expiredToken}` } }, null, { env })).authorized, false);

  // Supabase JWT non-admin rejected, admin_users member accepted
  const mockSupabase = {
    auth: {
      getUser: async (jwt) => {
        if (jwt === 'viewer-jwt') return { data: { user: { id: 'u-viewer', email: 'viewer@example.com' } }, error: null };
        if (jwt === 'admin-jwt') return { data: { user: { id: 'u-admin', email: 'other@example.com' } }, error: null };
        return { data: { user: null }, error: { message: 'bad jwt' } };
      },
    },
    from: () => ({
      select: () => ({
        eq: (_col, userId) => ({
          maybeSingle: async () => ({
            data: userId === 'u-admin' ? { user_id: 'u-admin' } : null,
            error: null,
          }),
        }),
      }),
    }),
  };

  assert.equal((await authorizeAdminRequest({ headers: { authorization: 'Bearer viewer-jwt' } }, mockSupabase, { env })).authorized, false);
  assert.deepEqual(
    await authorizeAdminRequest({ headers: { authorization: 'Bearer admin-jwt' } }, mockSupabase, { env }),
    { authorized: true, role: 'supabase_admin', userId: 'u-admin' }
  );
});

test('Agent Zyan: probeEndpoint detects healthy JSON vs HTTP 500 vs unreachable', async () => {
  const okProbe = await probeEndpoint({
    key: 'home_feed',
    label: 'Home Feed',
    category: 'api',
    fingerprint: 'api:home_feed',
    url: 'https://moviex.sbs/api/home-feed',
    recommendation: 'Check edge proxy.',
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
  assert.equal(okProbe.healthy, true);
  assert.equal(okProbe.check.status, 'healthy');

  const failProbe = await probeEndpoint({
    key: 'home_feed',
    label: 'Home Feed',
    category: 'api',
    fingerprint: 'api:home_feed',
    url: 'https://moviex.sbs/api/home-feed',
    recommendation: 'Check edge proxy.',
    fetchImpl: async () => new Response('Server Error', { status: 502 }),
  });
  assert.equal(failProbe.healthy, false);
  assert.equal(failProbe.severity, 'critical');

  const netErrProbe = await probeEndpoint({
    key: 'home_feed',
    label: 'Home Feed',
    category: 'api',
    fingerprint: 'api:home_feed',
    url: 'https://moviex.sbs/api/home-feed',
    recommendation: 'Check DNS.',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(netErrProbe.healthy, false);
  assert.equal(netErrProbe.severity, 'critical');
});

test('Agent Zyan: dispatchZyanTelegramAlerts respects cooldown and updates last_alerted_at', async () => {
  const sentMessages = [];
  const sentOpts = [];
  const updatedIds = [];
  const mockBot = {
    sendMessage: async (chatId, text, opts) => {
      sentMessages.push({ chatId, text });
      sentOpts.push(opts);
    },
  };
  const mockSupabase = {
    from: () => ({
      update: () => ({
        in: async (_col, ids) => {
          updatedIds.push(...ids);
          return { error: null };
        },
      }),
    }),
  };

  const now = Date.now();
  const openIncidents = [
    {
      id: 'inc-new-crit',
      severity: 'critical',
      category: 'notifications',
      title: 'Overdue Scheduled <Backlog>',
      recommendation: 'Check CRON_SECRET and movieverify_dispatch_cron_secret [urgent]',
      occurrence_count: 2,
      last_alerted_at: null,
    },
    {
      id: 'inc-recent-warn',
      severity: 'warning',
      category: 'links',
      title: 'Broken link',
      recommendation: 'Fix link',
      occurrence_count: 5,
      last_alerted_at: new Date(now - 60 * 60 * 1000).toISOString(), // 1h ago (<24h cooldown)
    },
  ];

  const alerted = await dispatchZyanTelegramAlerts({
    supabase: mockSupabase,
    bot: mockBot,
    adminIds: [111, 222],
    openIncidents,
    nowMs: now,
  });

  assert.equal(alerted, 1);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentOpts[0]?.parse_mode, 'HTML');
  assert.match(sentMessages[0].text, /Overdue Scheduled &lt;Backlog&gt;/);
  assert.match(sentMessages[0].text, /CRON_SECRET and movieverify_dispatch_cron_secret/);
  assert.doesNotMatch(sentMessages[0].text, /Broken link/);
  assert.deepEqual(updatedIds, ['inc-new-crit']);

  const htmlReport = formatZyanTelegramReport({
    overall_status: 'critical',
    health_score: 75,
    checks: [{ status: 'critical', label: 'Cron & Dispatch', detail: 'CRON_SECRET <mismatch>' }],
    open_incidents: openIncidents,
  });
  assert.match(htmlReport, /<b>Cron &amp; Dispatch<\/b>: CRON_SECRET &lt;mismatch&gt;/);
  assert.match(htmlReport, /<i>Check CRON_SECRET and movieverify_dispatch_cron_secret \[urgent\]<\/i>/);
});

test('Agent Zyan: runFullZyanAudit combines DB + external probes and detects critical outages', async () => {
  const syncedFingerprints = [];
  let updatedRunRow = null;
  const openIncidentsState = [
    {
      id: 'inc-1',
      fingerprint: 'api:cloudflare_edge_proxy',
      category: 'api',
      severity: 'critical',
      status: 'open',
      title: 'Edge Proxy (moviex.sbs) Returned HTTP 502',
      description: '502 error',
      recommendation: 'Check Cloudflare',
      occurrence_count: 1,
      last_alerted_at: null,
    },
  ];

  const mockSupabase = {
    rpc: async (fnName, params) => {
      if (fnName === 'run_zyan_database_audit') {
        return {
          data: {
            run_id: 'run-123',
            auto_healed_count: 1,
            checks: [{ key: 'notifications_schedule', label: 'Scheduled Campaigns', status: 'healthy', detail: 'OK' }],
          },
          error: null,
        };
      }
      if (fnName === '_zyan_sync_incident') {
        syncedFingerprints.push({ fp: params.p_fingerprint, healthy: params.p_is_healthy });
        return { error: null };
      }
      return { data: null, error: null };
    },
    from: (table) => {
      if (table === 'download_links') {
        return {
          select: () => ({
            order: () => ({
              limit: async () => ({
                data: [{ id: '1-movie', title: 'Test Movie', download1080p: 'https://example.com/file' }],
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'zyan_incidents') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: openIncidentsState, error: null }),
            }),
          }),
          update: () => ({
            in: async () => ({ error: null }),
          }),
        };
      }
      if (table === 'zyan_scan_runs') {
        return {
          update: (payload) => ({
            eq: async () => {
              updatedRunRow = payload;
              return { error: null };
            },
          }),
        };
      }
      return {};
    },
  };

  const botMsgs = [];
  const report = await runFullZyanAudit({
    supabase: mockSupabase,
    bot: { sendMessage: async (id, text) => botMsgs.push({ id, text }) },
    adminIds: [999],
    tmdbToken: 'tmdb-test',
    triggeredBy: 'render_bot',
    fetchImpl: async (url, init) => {
      if (url.includes('moviex.sbs')) return new Response('Bad Gateway', { status: 502 });
      if (url.includes('/api/notifications/user')) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      if (url.includes('themoviedb.org')) return new Response(JSON.stringify({ images: {} }), { status: 200 });
      if (init?.method === 'HEAD') return new Response('', { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  assert.equal(report.overall_status, 'critical');
  assert.equal(report.health_score, 75);
  assert.equal(report.open_critical_count, 1);
  assert.equal(report.auto_healed_count, 1);
  assert.equal(report.alerts_dispatched, 1);
  assert.equal(updatedRunRow?.overall_status, 'critical');
  assert.ok(syncedFingerprints.some((s) => s.fp === 'api:cloudflare_edge_proxy' && s.healthy === false));
  assert.ok(syncedFingerprints.some((s) => s.fp === 'api:vercel_notifications' && s.healthy === true));
  assert.ok(formatZyanTelegramReport(report).includes('Agent Zyan'));
});

test('Agent Zyan: executeZyanRecoveryAction & SQL migration enforce admin/service security boundaries', async () => {
  const rpcCalls = [];
  const mockSupabase = {
    rpc: async (fnName, params) => {
      rpcCalls.push({ fnName, params });
      return { data: { success: true }, error: null };
    },
  };

  await executeZyanRecoveryAction({
    supabase: mockSupabase,
    action: 'resolve',
    incidentId: 'inc-uuid-1',
  });
  assert.deepEqual(rpcCalls[0], {
    fnName: 'resolve_zyan_incident_or_heal',
    params: { p_action: 'resolve', p_incident_id: 'inc-uuid-1' },
  });

  const seenSecrets = [];
  await executeZyanRecoveryAction({
    supabase: mockSupabase,
    action: 'trigger_dispatch',
    env: { CRON_SECRET: 'stale-cron', SUPABASE_SERVICE_ROLE_KEY: 'valid-srk' },
    vercelOrigin: 'https://movieverify.vercel.app',
    fetchImpl: async (_url, init) => {
      seenSecrets.push(init.headers['x-worker-secret']);
      if (init.headers['x-worker-secret'] === 'stale-cron') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      }
      return new Response(JSON.stringify({ success: true, sent: 1 }), { status: 200 });
    },
  });
  assert.deepEqual(seenSecrets, ['stale-cron', 'valid-srk']);
  assert.equal(rpcCalls[1].fnName, 'run_zyan_database_audit');

  // Verify SQL migration & AdminPanel wiring invariants
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/20261206180000_agent_zyan_watchdog.sql'),
    'utf8'
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.zyan_scan_runs/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.zyan_incidents/);
  assert.match(sql, /public\.notifications_is_admin\(\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.run_zyan_database_audit\(text, boolean\) FROM PUBLIC, anon;/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.resolve_zyan_incident_or_heal\(text, uuid\) FROM PUBLIC, anon;/);

  const adminJsx = fs.readFileSync(path.resolve(process.cwd(), 'src/components/AdminPanel.jsx'), 'utf8');
  assert.match(adminJsx, /ZyanAgentPanel/);
  assert.match(adminJsx, /activeTab === 'zyan'/);
});

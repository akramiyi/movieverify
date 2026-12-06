import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SMART_DAYTIME_SLOTS_IST,
  MORNING_SLOTS_IST,
  MAX_DAILY_NOTIFICATIONS,
  getTodayIST,
  isQuietHoursIST,
  getScheduledSlotForRelease,
  autoIngestUpcomingReleases,
  promoteDueScheduledCampaigns,
  getAdminCategorySettings,
  updateAdminCategorySettings,
  DEFAULT_CATEGORY_SETTINGS,
} from '../../api/_lib/scheduledCampaignService.js';
import dispatchHandler from '../../api/notifications/dispatch.js';
import eventsHandler from '../../api/notifications/events.js';
import { getCountdownDetails, getMovieReleaseCountdown } from '../../src/utils/releaseSchedulerUtils.js';

function getFutureDateStrIST(daysAhead = 7) {
  const [y, m, d] = getTodayIST().split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + daysAhead)).toISOString().slice(0, 10);
}

function createMockRes() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(payload) {
      if (payload) {
        try {
          this.body = JSON.parse(payload);
        } catch {
          this.body = payload;
        }
      }
      return this;
    },
  };
}

test('1. Smart Distributed Time Slots - accurately configured for 8 daytime slots between 8:30 AM and 9:15 PM IST', () => {
  assert.equal(SMART_DAYTIME_SLOTS_IST.length, 8);
  assert.deepEqual(
    SMART_DAYTIME_SLOTS_IST.map((s) => s.timeStr),
    [
      '08:30 AM IST',
      '10:30 AM IST',
      '12:15 PM IST',
      '02:00 PM IST',
      '04:15 PM IST',
      '06:00 PM IST',
      '07:45 PM IST',
      '09:15 PM IST',
    ]
  );
  // UTC Equivalencies for IST (UTC+05:30)
  assert.equal(SMART_DAYTIME_SLOTS_IST[0].utcSlot, '03:00:00.000Z'); // 8:30 AM IST
  assert.equal(SMART_DAYTIME_SLOTS_IST[1].utcSlot, '05:00:00.000Z'); // 10:30 AM IST
  assert.equal(SMART_DAYTIME_SLOTS_IST[2].utcSlot, '06:45:00.000Z'); // 12:15 PM IST
  assert.equal(SMART_DAYTIME_SLOTS_IST[3].utcSlot, '08:30:00.000Z'); // 02:00 PM IST
  assert.equal(SMART_DAYTIME_SLOTS_IST[4].utcSlot, '10:45:00.000Z'); // 04:15 PM IST
  assert.equal(SMART_DAYTIME_SLOTS_IST[5].utcSlot, '12:30:00.000Z'); // 06:00 PM IST
  assert.equal(SMART_DAYTIME_SLOTS_IST[6].utcSlot, '14:15:00.000Z'); // 07:45 PM IST
  assert.equal(SMART_DAYTIME_SLOTS_IST[7].utcSlot, '15:45:00.000Z'); // 09:15 PM IST
});

test('2. getScheduledSlotForRelease - staggers same-day movie releases across daytime slots with max clamping', () => {
  const releaseDate = '2026-11-20';

  const slot0 = getScheduledSlotForRelease(releaseDate, 0);
  assert.equal(slot0.slot_time, '08:30 AM IST');
  assert.equal(slot0.scheduled_for, '2026-11-20T03:00:00.000Z');

  const slot1 = getScheduledSlotForRelease(releaseDate, 1);
  assert.equal(slot1.slot_time, '10:30 AM IST');
  assert.equal(slot1.scheduled_for, '2026-11-20T05:00:00.000Z');

  const slot2 = getScheduledSlotForRelease(releaseDate, 2);
  assert.equal(slot2.slot_time, '12:15 PM IST');
  assert.equal(slot2.scheduled_for, '2026-11-20T06:45:00.000Z');

  const slot3 = getScheduledSlotForRelease(releaseDate, 3);
  assert.equal(slot3.slot_time, '02:00 PM IST');
  assert.equal(slot3.scheduled_for, '2026-11-20T08:30:00.000Z');

  // Slot 8 clamps to the last slot (9:15 PM IST)
  const slot8 = getScheduledSlotForRelease(releaseDate, 8);
  assert.equal(slot8.slot_time, '09:15 PM IST');
  assert.equal(slot8.scheduled_for, '2026-11-20T15:45:00.000Z');
});

test('3. autoIngestUpcomingReleases - automatically ingests releases with zero approval required and staggers same-day releases', async () => {
  const mockInsertedCampaigns = [];

  const mockSupabase = {
    from: (table) => {
      if (table === 'notification_campaigns') {
        return {
          select: () => ({
            neq: () => ({
              limit: async () => ({ data: [...mockInsertedCampaigns], error: null }),
            }),
          }),
          insert: (row) => ({
            select: () => ({
              single: async () => {
                const inserted = { id: `camp-${mockInsertedCampaigns.length + 1}`, ...row };
                mockInsertedCampaigns.push(inserted);
                return { data: inserted, error: null };
              },
            }),
          }),
        };
      }
      return { select: () => ({ error: null }) };
    },
  };

  const targetDate = getFutureDateStrIST(7);
  const sampleReleases = [
    {
      id: 101,
      title: 'South Movie 1',
      release_date: targetDate,
      media_type: 'movie',
      industry_label: 'South Movies',
      poster_path: '/poster1.jpg',
    },
    {
      id: 102,
      title: 'South Movie 2 (Same Date)',
      release_date: targetDate,
      media_type: 'movie',
      industry_label: 'South Movies',
      backdrop_path: '/backdrop2.jpg',
    },
    {
      id: 103,
      title: 'Bollywood Movie 3 (Same Date)',
      release_date: targetDate,
      media_type: 'movie',
      industry_label: 'Bollywood',
      poster_path: '/poster3.jpg',
    },
  ];

  // Pass 1: Initial auto-ingest
  const res1 = await autoIngestUpcomingReleases(mockSupabase, { releases: sampleReleases });
  assert.equal(res1.ingested_count, 3);
  assert.equal(res1.skipped_count, 0);

  // Movie 1 assigned Slot 0 (08:30 AM IST)
  assert.equal(res1.releases[0].slot_time, '08:30 AM IST');
  assert.equal(res1.releases[0].scheduled_for, `${targetDate}T03:00:00.000Z`);

  // Movie 2 assigned Slot 1 (10:30 AM IST)
  assert.equal(res1.releases[1].slot_time, '10:30 AM IST');
  assert.equal(res1.releases[1].scheduled_for, `${targetDate}T05:00:00.000Z`);

  // Movie 3 assigned Slot 2 (12:15 PM IST)
  assert.equal(res1.releases[2].slot_time, '12:15 PM IST');
  assert.equal(res1.releases[2].scheduled_for, `${targetDate}T06:45:00.000Z`);

  // Pass 2: Replay auto-ingest (Idempotency test)
  const res2 = await autoIngestUpcomingReleases(mockSupabase, { releases: sampleReleases });
  assert.equal(res2.ingested_count, 0);
  assert.equal(res2.skipped_count, 3); // All skipped, 0 duplicates!
});

test('4. dispatchHandler - executes autoIngest and returns auto_ingested_count when autoIngest: true', async () => {
  const prevSecret = process.env.INTERNAL_WORKER_SECRET;
  const prevDispatch = process.env.NOTIFICATION_DISPATCH_ENABLED;
  process.env.INTERNAL_WORKER_SECRET = 'test-worker-secret-release';
  process.env.NOTIFICATION_DISPATCH_ENABLED = 'true';

  try {
    const mockDbCampaigns = [];
    const mockSupabase = {
      from: (table) => {
        if (table === 'notification_campaigns') {
          return {
            select: () => ({
              neq: () => ({
                limit: async () => ({ data: [...mockDbCampaigns], error: null }),
              }),
            }),
            insert: (row) => ({
              select: () => ({
                single: async () => {
                  const inserted = { id: `auto-${mockDbCampaigns.length + 1}`, ...row };
                  mockDbCampaigns.push(inserted);
                  return { data: inserted, error: null };
                },
              }),
            }),
          };
        }
        return { select: () => ({ error: null }) };
      },
      rpc: async (fn) => {
        if (fn === 'promote_due_scheduled_campaigns') {
          return { data: { promoted_count: 0, campaigns: [] }, error: null };
        }
        if (fn === 'reserve_notification_deliveries') {
          return { data: [], error: null };
        }
        return { data: null, error: null };
      },
    };

    const res = createMockRes();
    const req = {
      method: 'GET',
      headers: {
        'x-worker-secret': 'test-worker-secret-release',
      },
      url: '/api/notifications/dispatch',
    };

    await dispatchHandler(req, res, {
      supabase: mockSupabase,
      messaging: { send: async () => 'mock-msg' },
      autoIngest: true,
      releases: [
        {
          id: 555,
          title: 'Kidney - Automatic Alert',
          release_date: getFutureDateStrIST(7),
          media_type: 'movie',
          industry_label: 'Bollywood',
          poster_path: '/kidney.jpg',
        },
      ],
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.auto_ingested_count, 1);
    assert.equal(res.body.auto_ingested_releases[0].title, 'Kidney - Automatic Alert');
    assert.equal(res.body.auto_ingested_releases[0].slot_time, '08:30 AM IST');
  } finally {
    if (prevSecret === undefined) delete process.env.INTERNAL_WORKER_SECRET;
    else process.env.INTERNAL_WORKER_SECRET = prevSecret;
    if (prevDispatch === undefined) delete process.env.NOTIFICATION_DISPATCH_ENABLED;
    else process.env.NOTIFICATION_DISPATCH_ENABLED = prevDispatch;
  }
});

test('5. getCountdownDetails - live ticking countdown calculations and 1-day threshold detection', () => {
  const baseTime = new Date('2026-11-19T00:00:00.000Z').getTime();

  // Case A: Movie scheduled 14 hours away (within 24 hours -> 1-day final timer)
  const scheduledTime1 = new Date('2026-11-19T14:22:15.000Z').getTime();
  const cd1 = getCountdownDetails(new Date(scheduledTime1).toISOString(), baseTime);
  assert.equal(cd1.isDue, false);
  assert.equal(cd1.isFinalDay, true);
  assert.equal(cd1.hours, 14);
  assert.equal(cd1.mins, 22);
  assert.equal(cd1.secs, 15);
  assert.equal(cd1.formattedTime, '14:22:15');
  assert.match(cd1.label, /1-Day Final Timer: 14h 22m 15s/);

  // Case B: Movie scheduled 3 days away (> 24 hours)
  const scheduledTime2 = new Date('2026-11-22T04:30:00.000Z').getTime();
  const cd2 = getCountdownDetails(new Date(scheduledTime2).toISOString(), baseTime);
  assert.equal(cd2.isDue, false);
  assert.equal(cd2.isFinalDay, false);
  assert.equal(cd2.days, 3);
  assert.match(cd2.label, /Auto-Sends in 3d/);

  // Case C: Release slot has arrived or passed (diff <= 0 -> isDue)
  const pastTime = new Date('2026-11-18T23:59:00.000Z').getTime();
  const cd3 = getCountdownDetails(new Date(pastTime).toISOString(), baseTime);
  assert.equal(cd3.isDue, true);
  assert.match(cd3.label, /Release Time Reached/);
});

test('6. Anti-Spam Protection - Quiet Hours, Daily Cap (Max 3/Day), and Past Date Skipping', async () => {
  // Test Quiet Hours check (10:00 PM to 08:00 AM IST)
  const midnightUtc = new Date('2026-11-16T20:31:00.000Z'); // 02:01 AM IST
  assert.equal(isQuietHoursIST(midnightUtc), true);

  const daytimeUtc = new Date('2026-11-16T08:30:00.000Z'); // 02:00 PM IST
  assert.equal(isQuietHoursIST(daytimeUtc), false);

  const lateNightUtc = new Date('2026-11-16T17:00:00.000Z'); // 10:30 PM IST
  assert.equal(isQuietHoursIST(lateNightUtc), true);

  const earlyMorningUtc = new Date('2026-11-16T01:30:00.000Z'); // 07:00 AM IST
  assert.equal(isQuietHoursIST(earlyMorningUtc), true);

  // Test Past Date Skip and Daily Capping
  const mockInsertedCampaigns = [];
  const mockSupabase = {
    from: (table) => {
      if (table === 'notification_campaigns') {
        return {
          select: () => ({
            neq: () => ({
              limit: async () => ({ data: [...mockInsertedCampaigns], error: null }),
            }),
          }),
          insert: (row) => ({
            select: () => ({
              single: async () => {
                const inserted = { id: `camp-${mockInsertedCampaigns.length + 1}`, ...row };
                mockInsertedCampaigns.push(inserted);
                return { data: inserted, error: null };
              },
            }),
          }),
        };
      }
      return { select: () => ({ error: null }) };
    },
  };

  // 1 past release + 10 same-day future releases (testing max daily cap = 8)
  const futureBurstDate = getFutureDateStrIST(10);
  const burstReleases = [
    {
      id: 999,
      title: 'Past Movie (Should be Skipped)',
      release_date: '2026-11-01', // definitely past
      media_type: 'movie',
      industry_label: 'Hollywood',
    },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: 200 + i,
      title: `Blockbuster Part ${i + 1}`,
      release_date: futureBurstDate,
      media_type: 'movie',
      industry_label: 'Hollywood',
    })),
  ];

  const result = await autoIngestUpcomingReleases(mockSupabase, { releases: burstReleases });
  // Past movie skipped (1) + 2 extra movies capped (total 10 - 8 = 2 skipped) -> total skipped = 3
  assert.equal(result.ingested_count, 8); // Capped at MAX_DAILY_NOTIFICATIONS (8)
  assert.equal(result.skipped_count, 3); // 1 past + 2 capped
  assert.equal(mockInsertedCampaigns.length, 8);
});

test('7. Admin Category Access Controls - toggling categories suppresses automated alerts for muted categories', async () => {
  const mockInsertedCampaigns = [];
  const mockDbState = new Map();

  const mockSupabase = {
    from: (table) => {
      if (table === 'notification_campaigns') {
        return {
          select: () => ({
            neq: () => ({
              limit: async () => ({ data: [...mockInsertedCampaigns], error: null }),
            }),
            eq: (col, val) => ({
              maybeSingle: async () => ({
                data: mockDbState.get(val) || null,
                error: null,
              }),
            }),
            in: () => ({
              data: [...mockInsertedCampaigns],
              error: null,
            }),
          }),
          insert: (row) => ({
            select: () => ({
              single: async () => {
                const inserted = { id: `camp-${mockInsertedCampaigns.length + 1}`, ...row };
                mockInsertedCampaigns.push(inserted);
                return { data: inserted, error: null };
              },
            }),
          }),
          upsert: (row) => ({
            select: () => ({
              single: async () => {
                mockDbState.set(row.id, row);
                return { data: row, error: null };
              },
            }),
          }),
          update: () => ({
            in: async () => ({ data: [], error: null }),
          }),
        };
      }
      return { select: () => ({ error: null }) };
    },
  };

  // 1. Admin turns OFF Hindi Web Series and Hollywood Movies (User scenario)
  const updatedSettings = await updateAdminCategorySettings(mockSupabase, {
    disabledCategories: ['hindi_series', 'hollywood_movie'],
    categories: {
      ...DEFAULT_CATEGORY_SETTINGS,
      hindi_series: false,
      hollywood_movie: false,
    },
  });

  assert.equal(updatedSettings.categories.hindi_series, false);
  assert.equal(updatedSettings.categories.hollywood_movie, false);
  assert.equal(updatedSettings.categories.bollywood_movie, true);
  assert.equal(updatedSettings.categories.south_movie, true);
  assert.deepEqual(updatedSettings.disabled_categories.sort(), ['hindi_series', 'hollywood_movie'].sort());

  // 2. Incoming releases contains Bollywood, Hindi Series, Hollywood, and South releases
  const targetCategoryDate = getFutureDateStrIST(7);
  const mixedReleases = [
    {
      id: 501,
      title: 'Stree 3',
      release_date: targetCategoryDate,
      media_type: 'movie',
      release_category: 'bollywood_movie',
      industry_label: 'Bollywood',
    },
    {
      id: 502,
      title: 'Panchayat Season 4',
      release_date: targetCategoryDate,
      media_type: 'tv',
      release_category: 'hindi_series',
      industry_label: 'Hindi Web Series',
    },
    {
      id: 503,
      title: 'Avatar 3',
      release_date: targetCategoryDate,
      media_type: 'movie',
      release_category: 'hollywood_movie',
      industry_label: 'Hollywood',
    },
    {
      id: 504,
      title: 'Pushpa 3',
      release_date: targetCategoryDate,
      media_type: 'movie',
      release_category: 'south_movie',
      industry_label: 'South Movies',
    },
  ];

  // 3. Ingestion respects the disabled categories!
  const ingestResult = await autoIngestUpcomingReleases(mockSupabase, {
    releases: mixedReleases,
    disabledCategories: updatedSettings.disabled_categories,
  });

  // Only Bollywood (Stree 3) and South (Pushpa 3) should be ingested!
  // Hindi Series and Hollywood Movie must be skipped as requested!
  assert.equal(ingestResult.ingested_count, 2);
  assert.equal(ingestResult.skipped_count, 2);
  const ingestedTitles = ingestResult.releases.map((r) => r.title);
  assert.ok(ingestedTitles.includes('Stree 3'));
  assert.ok(ingestedTitles.includes('Pushpa 3'));
  assert.ok(!ingestedTitles.includes('Panchayat Season 4'));
  assert.ok(!ingestedTitles.includes('Avatar 3'));
});

test('8. getMovieReleaseCountdown - accurately classifies past, today, tomorrow, and future days without false Releases Today', () => {
  const fixedNow = new Date('2026-11-16T12:00:00Z');

  // Past release (Yesterday: 2026-11-15) - Must NOT be 'Releases Today!'
  const pastResult = getMovieReleaseCountdown('2026-11-15', fixedNow);
  assert.equal(pastResult.isPast, true);
  assert.equal(pastResult.isUrgent, false);
  assert.equal(pastResult.text, 'Released');

  // Today release (2026-11-16)
  const todayResult = getMovieReleaseCountdown('2026-11-16', fixedNow);
  assert.equal(todayResult.isPast, false);
  assert.equal(todayResult.isUrgent, true);
  assert.equal(todayResult.text, 'Releases Today!');

  // Tomorrow release (2026-11-17)
  const tomorrowResult = getMovieReleaseCountdown('2026-11-17', fixedNow);
  assert.equal(tomorrowResult.isPast, false);
  assert.equal(tomorrowResult.isUrgent, true);
  assert.equal(tomorrowResult.text, 'Releases Tomorrow!');

  // Future release (2026-11-19)
  const futureResult = getMovieReleaseCountdown('2026-11-19', fixedNow);
  assert.equal(futureResult.isPast, false);
  assert.equal(futureResult.isUrgent, false);
  assert.equal(futureResult.text, 'In 3 days');
});

test('9. Live Countdown Timer & Due Expiration - flags isDue: true when timer reaches 00:00:00', () => {
  const nowMs = new Date('2026-11-16T08:30:00.000Z').getTime();

  // Exactly due
  const dueCd = getCountdownDetails('2026-11-16T08:30:00.000Z', nowMs);
  assert.equal(dueCd.isDue, true);
  assert.equal(dueCd.formattedTime, '00:00:00');
  assert.ok(dueCd.label.includes('Release Time Reached'));

  // 1-day final timer (e.g. 5 hours left)
  const futureCd = getCountdownDetails('2026-11-16T13:30:00.000Z', nowMs);
  assert.equal(futureCd.isDue, false);
  assert.equal(futureCd.isFinalDay, true);
  assert.equal(futureCd.hours, 5);
  assert.equal(futureCd.mins, 0);
  assert.equal(futureCd.secs, 0);
  assert.equal(futureCd.formattedTime, '05:00:00');
  assert.ok(futureCd.label.includes('1-Day Final Timer'));
});

test('10. eventsHandler & Catalog Publishing - manual admin save dispatches immediately and bypasses quiet hours', async () => {
  const adminId = '11111111-1111-4111-8111-111111111111';
  let passedDispatchOptions = null;

  const mockSupabase = {
    auth: {
      getUser: async () => ({ data: { user: { id: adminId } }, error: null }),
    },
    from: (table) => {
      if (table === 'admin_users') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { user_id: adminId }, error: null }),
            }),
          }),
        };
      }
      return {};
    },
    rpc: async (fnName, params) => {
      return {
        data: {
          campaign_id: 'camp-lotr-1',
          status: 'processing',
          total_recipients: 1,
          total_deliveries: 1,
          push_deliveries: 1,
          already_exists: false,
        },
        error: null,
      };
    },
  };

  const mockDispatchFn = async (options) => {
    passedDispatchOptions = options;
    return {
      workerId: 'worker-test-1',
      processed: 1,
      sent: 1,
      failed: 0,
      rejected: 0,
      quiet_hours: false,
    };
  };

  const res = createMockRes();
  await eventsHandler(
    {
      method: 'POST',
      headers: { authorization: 'Bearer admin-token' },
      body: {
        event_type: 'content_update',
        tmdb_id: '12345',
        media_type: 'tv',
        title: 'The Lord of the Rings: The Rings of Power',
        target_type: 'all',
        broadcast_all: true,
        bypass_quiet_hours: true,
      },
    },
    res,
    {
      supabase: mockSupabase,
      runDispatchCycle: mockDispatchFn,
    }
  );

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.immediate_dispatch.dispatched, true);
  assert.equal(res.body.immediate_dispatch.sent, 1);
  assert.equal(passedDispatchOptions?.bypassQuietHours, true);
});

test('11. promoteDueScheduledCampaigns uses bounded batch limit (5) and preserves stale/failed telemetry', async () => {
  const capturedParams = [];
  const mockSupabase = {
    rpc: async (fnName, params) => {
      assert.equal(fnName, 'promote_due_scheduled_campaigns');
      capturedParams.push(params);
      if (capturedParams.length === 1) {
        return {
          data: {
            promoted_count: 1,
            stale_expired_count: 2,
            failed_count: 0,
            campaigns: [{ campaign_id: 'camp-1', status: 'queued' }],
          },
          error: null,
        };
      }
      return {
        data: { promoted_count: 2, campaigns: [{ id: 'c-1' }, { id: 'c-2' }] },
        error: null,
      };
    },
  };

  const richRes = await promoteDueScheduledCampaigns(mockSupabase);
  assert.deepEqual(capturedParams[0], { p_limit: 5 });
  assert.equal(richRes.promoted_count, 1);
  assert.equal(richRes.stale_expired_count, 2);
  assert.equal(richRes.failed_count, 0);
  assert.equal(richRes.campaigns.length, 1);

  const minimalRes = await promoteDueScheduledCampaigns(mockSupabase, 10);
  assert.deepEqual(capturedParams[1], { p_limit: 10 });
  assert.deepEqual(minimalRes, {
    promoted_count: 2,
    campaigns: [{ id: 'c-1' }, { id: 'c-2' }],
  });
});

test('12. Scheduled promotion timeout & completion SQL migration enforces fast timezone cache & service_role ACL', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const sqlPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261206120000_fix_notification_promotion_timeout_and_stale_cleanup.sql'
  );
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.cached_timezone_names/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.resolve_valid_timezone/);
  assert.match(sql, /FROM public\.cached_timezone_names/);
  assert.match(sql, /idx_deliveries_daily_budget/);
  assert.match(sql, /d\.created_at >= \(NOW\(\) - INTERVAL '48 hours'\)/);
  assert.match(sql, /pg_catalog\.set_config\('statement_timeout', '30000', true\)/);
  assert.match(sql, /campaign_stale_expired/);
  assert.match(sql, /AND channel_type IN \('fcm', 'web_push'\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.promote_due_scheduled_campaigns\(integer\) FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.promote_due_scheduled_campaigns\(integer\) TO service_role;/);
});

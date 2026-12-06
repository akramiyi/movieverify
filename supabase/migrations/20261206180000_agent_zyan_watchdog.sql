-- Forward-only migration: Agent Zyan Proactive Watchdog & Health Monitoring Engine
-- Creates persistent audit tables, database health check RPC, safe recovery RPC,
-- strict Admin/service_role RLS policies, and autonomous 10-minute pg_cron audit job.

-- ============================================================================
-- 1. Persistent Health Scan Runs & Deduplicated Incident Tables
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.zyan_scan_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    triggered_by varchar(32) NOT NULL DEFAULT 'pg_cron',
    overall_status varchar(16) NOT NULL CHECK (overall_status IN ('healthy', 'warning', 'critical')),
    health_score smallint NOT NULL DEFAULT 100 CHECK (health_score BETWEEN 0 AND 100),
    checks_executed integer NOT NULL DEFAULT 0,
    open_critical_count integer NOT NULL DEFAULT 0,
    open_warning_count integer NOT NULL DEFAULT 0,
    auto_healed_count integer NOT NULL DEFAULT 0,
    duration_ms integer NOT NULL DEFAULT 0,
    checks jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_zyan_scan_runs_created
ON public.zyan_scan_runs (created_at DESC);

CREATE TABLE IF NOT EXISTS public.zyan_incidents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    fingerprint text NOT NULL UNIQUE,
    category varchar(32) NOT NULL,
    severity varchar(16) NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
    status varchar(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
    title text NOT NULL,
    description text NOT NULL,
    recommendation text NOT NULL,
    auto_fix_action varchar(64),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurrence_count integer NOT NULL DEFAULT 1,
    first_seen_at timestamptz NOT NULL DEFAULT NOW(),
    last_seen_at timestamptz NOT NULL DEFAULT NOW(),
    last_alerted_at timestamptz,
    resolved_at timestamptz,
    resolved_by uuid,
    updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_zyan_incidents_status_sev
ON public.zyan_incidents (status, severity, last_seen_at DESC);

ALTER TABLE public.zyan_scan_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zyan_incidents ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.zyan_scan_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.zyan_scan_runs TO service_role;
GRANT SELECT ON TABLE public.zyan_scan_runs TO authenticated;

REVOKE ALL ON TABLE public.zyan_incidents FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.zyan_incidents TO service_role;
GRANT SELECT ON TABLE public.zyan_incidents TO authenticated;
GRANT UPDATE (status, resolved_at, resolved_by, updated_at) ON TABLE public.zyan_incidents TO authenticated;

DROP POLICY IF EXISTS p_zyan_runs_service_all ON public.zyan_scan_runs;
CREATE POLICY p_zyan_runs_service_all
ON public.zyan_scan_runs FOR ALL TO service_role
USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS p_zyan_runs_admin_select ON public.zyan_scan_runs;
CREATE POLICY p_zyan_runs_admin_select
ON public.zyan_scan_runs FOR SELECT TO authenticated
USING (public.notifications_is_admin());

DROP POLICY IF EXISTS p_zyan_incidents_service_all ON public.zyan_incidents;
CREATE POLICY p_zyan_incidents_service_all
ON public.zyan_incidents FOR ALL TO service_role
USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS p_zyan_incidents_admin_select ON public.zyan_incidents;
CREATE POLICY p_zyan_incidents_admin_select
ON public.zyan_incidents FOR SELECT TO authenticated
USING (public.notifications_is_admin());

DROP POLICY IF EXISTS p_zyan_incidents_admin_update ON public.zyan_incidents;
CREATE POLICY p_zyan_incidents_admin_update
ON public.zyan_incidents FOR UPDATE TO authenticated
USING (public.notifications_is_admin())
WITH CHECK (public.notifications_is_admin());

-- ============================================================================
-- 2. Internal Helper: Deduplicated Incident State Machine
--    Records open/recurring bug reports or auto-resolves them once cleared.
-- ============================================================================
CREATE OR REPLACE FUNCTION public._zyan_sync_incident(
    p_fingerprint text,
    p_is_healthy boolean,
    p_category varchar(32),
    p_severity varchar(16),
    p_title text,
    p_description text,
    p_recommendation text,
    p_auto_fix_action varchar(64) DEFAULT NULL,
    p_evidence jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
    IF p_is_healthy THEN
        UPDATE public.zyan_incidents
        SET status = 'resolved',
            resolved_at = COALESCE(resolved_at, NOW()),
            evidence = COALESCE(p_evidence, '{}'::jsonb),
            updated_at = NOW()
        WHERE fingerprint = p_fingerprint
          AND status IN ('open', 'acknowledged');
        RETURN;
    END IF;

    INSERT INTO public.zyan_incidents (
        fingerprint, category, severity, status, title, description,
        recommendation, auto_fix_action, evidence,
        occurrence_count, first_seen_at, last_seen_at, updated_at
    )
    VALUES (
        p_fingerprint, p_category, p_severity, 'open', p_title, p_description,
        p_recommendation, p_auto_fix_action, COALESCE(p_evidence, '{}'::jsonb),
        1, NOW(), NOW(), NOW()
    )
    ON CONFLICT (fingerprint) DO UPDATE
    SET category = EXCLUDED.category,
        severity = EXCLUDED.severity,
        title = EXCLUDED.title,
        description = EXCLUDED.description,
        recommendation = EXCLUDED.recommendation,
        auto_fix_action = EXCLUDED.auto_fix_action,
        evidence = EXCLUDED.evidence,
        occurrence_count = CASE
            WHEN public.zyan_incidents.status = 'resolved' THEN 1
            ELSE public.zyan_incidents.occurrence_count + 1
        END,
        first_seen_at = CASE
            WHEN public.zyan_incidents.status = 'resolved' THEN NOW()
            ELSE public.zyan_incidents.first_seen_at
        END,
        status = CASE
            WHEN public.zyan_incidents.status = 'acknowledged' THEN 'acknowledged'
            ELSE 'open'
        END,
        resolved_at = NULL,
        resolved_by = NULL,
        last_seen_at = NOW(),
        updated_at = NOW();
END;
$$;

REVOKE ALL ON FUNCTION public._zyan_sync_incident(text, boolean, varchar, varchar, text, text, text, varchar, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._zyan_sync_incident(text, boolean, varchar, varchar, text, text, text, varchar, jsonb) TO service_role;

-- ============================================================================
-- 3. Agent Zyan Database Watchdog Audit RPC
--    Inspects notifications, leases, pg_cron/pg_net, download links, reports & email.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.run_zyan_database_audit(
    p_triggered_by text DEFAULT 'pg_cron',
    p_auto_heal boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
    v_is_service boolean;
    v_is_admin boolean;
    v_started_at timestamptz := clock_timestamp();
    v_checks jsonb := '[]'::jsonb;
    v_auto_healed integer := 0;
    v_swept integer := 0;

    -- Check 1: Overdue scheduled campaigns
    v_overdue_count integer := 0;
    v_overdue_titles jsonb := '[]'::jsonb;

    -- Check 2: Failed campaigns (last 24h)
    v_failed_count integer := 0;
    v_failed_titles jsonb := '[]'::jsonb;

    -- Check 3: Expired delivery leases
    v_expired_leases integer := 0;

    -- Check 4: Push delivery failure spike (last 24h)
    v_push_total_24h integer := 0;
    v_push_failed_24h integer := 0;
    v_push_fail_pct numeric := 0;

    -- Check 5: Active FCM endpoints
    v_active_fcm integer := 0;

    -- Check 6: pg_cron & pg_net latest status
    v_cron_available boolean := false;
    v_latest_net record;
    v_cron_failed_cnt integer := 0;
    v_net_unhealthy boolean := false;
    v_net_detail text := 'OK';

    -- Check 7: Broken or missing download_links
    v_broken_links_cnt integer := 0;
    v_broken_titles jsonb := '[]'::jsonb;

    -- Check 8: Pending user movie_reports
    v_pending_reports integer := 0;
    v_oldest_report_at timestamptz;

    -- Check 9: Daily Email Digest missing after 10:30 IST
    v_email_active boolean := false;
    v_today_email_sent integer := 0;
    v_ist_now timestamp := (NOW() AT TIME ZONE 'Asia/Kolkata');

    v_open_critical integer := 0;
    v_open_warning integer := 0;
    v_health_score integer := 100;
    v_overall_status varchar(16) := 'healthy';
    v_duration_ms integer := 0;
    v_run_id uuid;
    v_open_incidents jsonb := '[]'::jsonb;
BEGIN
    v_is_service := (
        COALESCE(auth.role(), '') = 'service_role'
        OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin'))
    );
    v_is_admin := public.notifications_is_admin();

    IF NOT v_is_service AND NOT v_is_admin THEN
        RAISE EXCEPTION 'Forbidden: Admin or service_role required to invoke Agent Zyan audit' USING ERRCODE = 'MV403';
    END IF;

    -- Auto-heal safe expired delivery leases before measuring stuck backlog
    IF COALESCE(p_auto_heal, true) THEN
        SELECT count(*)::integer INTO v_expired_leases
        FROM public.notification_deliveries
        WHERE delivery_status = 'leased'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < NOW() - INTERVAL '2 minutes';

        IF v_expired_leases > 0 THEN
            BEGIN
                SELECT COALESCE(public.sweep_expired_delivery_reservations(), 0) INTO v_swept;
                v_auto_healed := v_auto_healed + GREATEST(0, v_swept);
            EXCEPTION WHEN OTHERS THEN
                v_swept := 0;
            END;
        END IF;
    END IF;

    -- 1. Overdue Scheduled Campaigns (> 20 mins past due)
    SELECT count(*)::integer, COALESCE(jsonb_agg(sub.title), '[]'::jsonb)
    INTO v_overdue_count, v_overdue_titles
    FROM (
        SELECT title
        FROM public.notification_campaigns
        WHERE status = 'scheduled'
          AND scheduled_for IS NOT NULL
          AND scheduled_for < NOW() - INTERVAL '20 minutes'
        ORDER BY scheduled_for ASC
        LIMIT 5
    ) sub;

    PERFORM public._zyan_sync_incident(
        'notifications:overdue_scheduled',
        v_overdue_count = 0,
        'notifications',
        'critical',
        format('%s Scheduled Notification(s) Stuck Past Due Time', v_overdue_count),
        format('%s scheduled notification campaign(s) are overdue by more than 20 minutes without promotion into user inboxes or FCM queue.', v_overdue_count),
        'Verify pg_cron / Vercel dispatch logs and click "Promote Due Campaigns" or run /api/notifications/dispatch.',
        'promote_due_campaigns',
        jsonb_build_object('overdue_count', v_overdue_count, 'sample_titles', v_overdue_titles)
    );
    v_checks := v_checks || jsonb_build_array(jsonb_build_object(
        'key', 'notifications_schedule',
        'label', 'Scheduled Campaigns',
        'status', CASE WHEN v_overdue_count > 0 THEN 'critical' ELSE 'healthy' END,
        'detail', CASE WHEN v_overdue_count > 0 THEN format('%s overdue >20m', v_overdue_count) ELSE 'All due campaigns promoted on time' END
    ));

    -- 2. Failed Scheduled Campaigns (last 24h)
    SELECT count(*)::integer, COALESCE(jsonb_agg(sub.title), '[]'::jsonb)
    INTO v_failed_count, v_failed_titles
    FROM (
        SELECT title
        FROM public.notification_campaigns
        WHERE status = 'failed'
          AND updated_at >= NOW() - INTERVAL '24 hours'
        ORDER BY updated_at DESC
        LIMIT 5
    ) sub;

    PERFORM public._zyan_sync_incident(
        'notifications:failed_campaigns',
        v_failed_count = 0,
        'notifications',
        'warning',
        format('%s Notification Campaign(s) Failed in Last 24h', v_failed_count),
        format('%s campaign(s) entered failed status within the last 24 hours.', v_failed_count),
        'Inspect target_criteria.promotion_error and notification_audit_log for failing SQL/FCM details.',
        NULL,
        jsonb_build_object('failed_count', v_failed_count, 'sample_titles', v_failed_titles)
    );

    -- 3. Remaining Expired Delivery Leases (> 5 mins past expiry)
    SELECT count(*)::integer INTO v_expired_leases
    FROM public.notification_deliveries
    WHERE delivery_status = 'leased'
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at < NOW() - INTERVAL '5 minutes';

    PERFORM public._zyan_sync_incident(
        'notifications:expired_leases',
        v_expired_leases = 0,
        'notifications',
        'warning',
        format('%s Delivery Lease(s) Stuck Beyond Expiry', v_expired_leases),
        format('%s leased push deliveries were not finalized after worker lease expiration.', v_expired_leases),
        'Run Sweep Expired Leases recovery action to return stalled rows back to pending.',
        'sweep_expired_leases',
        jsonb_build_object('expired_leases', v_expired_leases, 'auto_swept', v_swept)
    );

    -- 4. Push Delivery Failure Rate Spike (last 24h)
    SELECT
        count(*) FILTER (WHERE d.delivery_status IN ('sent', 'delivered', 'failed'))::integer,
        count(*) FILTER (WHERE d.delivery_status = 'failed')::integer
    INTO v_push_total_24h, v_push_failed_24h
    FROM public.notification_deliveries d
    WHERE d.channel_type IN ('fcm', 'web_push')
      AND d.updated_at >= NOW() - INTERVAL '24 hours';

    v_push_fail_pct := CASE WHEN v_push_total_24h >= 5 THEN ROUND((v_push_failed_24h::numeric / v_push_total_24h::numeric) * 100, 1) ELSE 0 END;

    PERFORM public._zyan_sync_incident(
        'notifications:high_failure_rate',
        NOT (v_push_total_24h >= 5 AND v_push_fail_pct >= 30),
        'notifications',
        'warning',
        format('High Push Failure Rate (%s%% in 24h)', v_push_fail_pct),
        format('%s out of %s FCM/WebPush attempts failed in the last 24 hours (%s%%).', v_push_failed_24h, v_push_total_24h, v_push_fail_pct),
        'Check Firebase Admin credentials (FIREBASE_PRIVATE_KEY / FIREBASE_CLIENT_EMAIL) or expired browser tokens in notification_deliveries.provider_response.',
        NULL,
        jsonb_build_object('total_24h', v_push_total_24h, 'failed_24h', v_push_failed_24h, 'failure_pct', v_push_fail_pct)
    );
    v_checks := v_checks || jsonb_build_array(jsonb_build_object(
        'key', 'push_delivery_rate',
        'label', 'Push Delivery Engine',
        'status', CASE WHEN (v_push_total_24h >= 5 AND v_push_fail_pct >= 30) OR v_expired_leases > 0 THEN 'warning' ELSE 'healthy' END,
        'detail', CASE WHEN v_push_total_24h = 0 THEN 'No push attempts in 24h' ELSE format('%s/%s sent (%s%% fail)', v_push_total_24h - v_push_failed_24h, v_push_total_24h, v_push_fail_pct) END
    ));

    -- 5. Active FCM Endpoints Check
    SELECT count(*)::integer INTO v_active_fcm
    FROM public.notification_endpoints
    WHERE is_active = true
      AND revoked_at IS NULL
      AND revocation_reason IS NULL
      AND channel_type IN ('fcm', 'web_push');

    PERFORM public._zyan_sync_incident(
        'notifications:no_active_endpoints',
        v_active_fcm > 0,
        'notifications',
        'warning',
        'Zero Active Push Subscriber Devices Registered',
        'There are currently 0 active non-revoked push endpoints in notification_endpoints.',
        'Check client NotificationPrompt / Firebase VAPID registration flow.',
        NULL,
        jsonb_build_object('active_endpoints', v_active_fcm)
    );

    -- 6. pg_cron & pg_net Scheduler Health Check (safely handles envs without pg_cron/pg_net)
    BEGIN
        SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_cron') INTO v_cron_available;
        IF v_cron_available THEN
            SELECT count(*)::integer INTO v_cron_failed_cnt
            FROM cron.job_run_details
            WHERE start_time >= NOW() - INTERVAL '90 minutes'
              AND status != 'succeeded';

            SELECT id, status_code, timed_out, error_msg, created
            INTO v_latest_net
            FROM net._http_response
            ORDER BY created DESC
            LIMIT 1;

            IF v_latest_net.id IS NOT NULL AND (
                v_latest_net.timed_out = true
                OR v_latest_net.status_code IS NULL
                OR v_latest_net.status_code >= 400
            ) THEN
                v_net_unhealthy := true;
                v_net_detail := format('Latest pg_net dispatch HTTP %s (%s)', COALESCE(v_latest_net.status_code::text, 'ERR'), COALESCE(v_latest_net.error_msg, 'timeout/error'));
            ELSIF v_cron_failed_cnt > 0 THEN
                v_net_unhealthy := true;
                v_net_detail := format('%s pg_cron job failure(s) in last 90m', v_cron_failed_cnt);
            ELSIF v_latest_net.id IS NOT NULL THEN
                v_net_detail := format('Latest dispatch HTTP %s OK', v_latest_net.status_code);
            ELSE
                v_net_detail := 'pg_cron active';
            END IF;

            PERFORM public._zyan_sync_incident(
                'cron:pg_cron_or_net_failures',
                NOT v_net_unhealthy,
                'cron',
                'critical',
                'Database Cron / Vercel Dispatch Trigger Failing',
                format('Automated cron trigger reported an error: %s.', v_net_detail),
                'Ensure CRON_SECRET in Vercel Production matches Vault secret movieverify_dispatch_cron_secret and Vercel deployment is live.',
                NULL,
                jsonb_build_object('cron_failed_90m', v_cron_failed_cnt, 'latest_status_code', v_latest_net.status_code, 'latest_error', v_latest_net.error_msg, 'latest_at', v_latest_net.created)
            );
        END IF;
    EXCEPTION WHEN OTHERS THEN
        v_net_unhealthy := false;
        v_net_detail := 'Cron telemetry check skipped (' || SQLSTATE || ')';
    END;

    v_checks := v_checks || jsonb_build_array(jsonb_build_object(
        'key', 'cron_scheduler',
        'label', 'Cron & Dispatch Trigger',
        'status', CASE WHEN v_net_unhealthy THEN 'critical' ELSE 'healthy' END,
        'detail', v_net_detail
    ));

    -- 7. Download Links Integrity Audit (empty movies or malformed URLs)
    SELECT count(*)::integer, COALESCE(jsonb_agg(sub.title), '[]'::jsonb)
    INTO v_broken_links_cnt, v_broken_titles
    FROM (
        SELECT title
        FROM public.download_links dl
        WHERE (
            (
                COALESCE(NULLIF(trim(dl.download480p), '#'), '') = ''
                AND COALESCE(NULLIF(trim(dl.download720p), '#'), '') = ''
                AND COALESCE(NULLIF(trim(dl.download1080p), '#'), '') = ''
                AND (dl.seasons IS NULL OR jsonb_array_length(COALESCE(dl.seasons, '[]'::jsonb)) = 0)
            )
            OR (NULLIF(trim(dl.download480p), '') IS NOT NULL AND trim(dl.download480p) != '#' AND trim(dl.download480p) !~ '^https?://')
            OR (NULLIF(trim(dl.download720p), '') IS NOT NULL AND trim(dl.download720p) != '#' AND trim(dl.download720p) !~ '^https?://')
            OR (NULLIF(trim(dl.download1080p), '') IS NOT NULL AND trim(dl.download1080p) != '#' AND trim(dl.download1080p) !~ '^https?://')
        )
        ORDER BY dl.updated_at DESC NULLS LAST
        LIMIT 10
    ) sub;

    PERFORM public._zyan_sync_incident(
        'links:missing_or_malformed',
        v_broken_links_cnt = 0,
        'links',
        'warning',
        format('%s Download Catalog Entry(ies) Missing or Malformed', v_broken_links_cnt),
        format('%s download_links rows have no valid quality URLs or use an invalid URL scheme.', v_broken_links_cnt),
        'Open Downloads DB tab in Admin Panel and repair or remove the listed entries.',
        NULL,
        jsonb_build_object('broken_count', v_broken_links_cnt, 'sample_titles', v_broken_titles)
    );
    v_checks := v_checks || jsonb_build_array(jsonb_build_object(
        'key', 'download_links',
        'label', 'Download Links Integrity',
        'status', CASE WHEN v_broken_links_cnt > 0 THEN 'warning' ELSE 'healthy' END,
        'detail', CASE WHEN v_broken_links_cnt > 0 THEN format('%s broken/empty rows found', v_broken_links_cnt) ELSE 'All checked download URLs valid' END
    ));

    -- 8. Unresolved User Problem Reports
    SELECT count(*)::integer, min(created_at)
    INTO v_pending_reports, v_oldest_report_at
    FROM public.movie_reports
    WHERE status = 'pending';

    PERFORM public._zyan_sync_incident(
        'reports:pending_backlog',
        NOT (v_pending_reports >= 3 OR (v_oldest_report_at IS NOT NULL AND v_oldest_report_at < NOW() - INTERVAL '48 hours')),
        'reports',
        'warning',
        format('%s User Bug Report(s) Awaiting Review', v_pending_reports),
        format('%s user-submitted movie/link problem reports remain unresolved.', v_pending_reports),
        'Review and fix pending items inside the Reports tab.',
        NULL,
        jsonb_build_object('pending_reports', v_pending_reports, 'oldest_pending_at', v_oldest_report_at)
    );
    v_checks := v_checks || jsonb_build_array(jsonb_build_object(
        'key', 'user_reports',
        'label', 'User Problem Reports',
        'status', CASE WHEN (v_pending_reports >= 3 OR (v_oldest_report_at IS NOT NULL AND v_oldest_report_at < NOW() - INTERVAL '48 hours')) THEN 'warning' ELSE 'healthy' END,
        'detail', format('%s pending report(s)', v_pending_reports)
    ));

    -- 9. Daily Email Digest Check (after 10:30 AM IST if Resend digests are active)
    SELECT EXISTS (
        SELECT 1 FROM public.notification_campaigns
        WHERE target_criteria->>'channel' = 'email'
    ) INTO v_email_active;

    IF v_email_active AND v_ist_now::time >= '10:30:00'::time THEN
        SELECT count(*)::integer INTO v_today_email_sent
        FROM public.notification_campaigns
        WHERE target_criteria->>'channel' = 'email'
          AND status = 'completed'
          AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = v_ist_now::date;

        PERFORM public._zyan_sync_incident(
            'email:daily_digest_missed',
            v_today_email_sent > 0,
            'email',
            'warning',
            'Today Daily Email Digest Not Sent Yet',
            'No completed daily release email digest was recorded today after 10:30 AM IST.',
            'Check Render cron / RESEND_API_KEY and trigger test/manual broadcast in Email Broadcast tab if needed.',
            NULL,
            jsonb_build_object('ist_date', v_ist_now::date, 'sent_today', v_today_email_sent)
        );
    END IF;
    v_checks := v_checks || jsonb_build_array(jsonb_build_object(
        'key', 'daily_email_digest',
        'label', 'Daily Email Broadcast',
        'status', CASE WHEN (v_email_active AND v_ist_now::time >= '10:30:00'::time AND v_today_email_sent = 0) THEN 'warning' ELSE 'healthy' END,
        'detail', CASE WHEN NOT v_email_active THEN 'Not configured' WHEN v_today_email_sent > 0 THEN format('%s digest sent today', v_today_email_sent) ELSE 'Scheduled / pending window' END
    ));

    -- Summarize ALL open incidents (both DB + external Render incidents)
    SELECT
        count(*) FILTER (WHERE severity = 'critical')::integer,
        count(*) FILTER (WHERE severity = 'warning')::integer,
        COALESCE(jsonb_agg(jsonb_build_object(
            'id', id,
            'fingerprint', fingerprint,
            'category', category,
            'severity', severity,
            'status', status,
            'title', title,
            'description', description,
            'recommendation', recommendation,
            'auto_fix_action', auto_fix_action,
            'evidence', evidence,
            'occurrence_count', occurrence_count,
            'first_seen_at', first_seen_at,
            'last_seen_at', last_seen_at
        ) ORDER BY CASE severity WHEN 'critical' THEN 1 WHEN 'warning' THEN 2 ELSE 3 END, last_seen_at DESC), '[]'::jsonb)
    INTO v_open_critical, v_open_warning, v_open_incidents
    FROM public.zyan_incidents
    WHERE status = 'open';

    v_overall_status := CASE
        WHEN v_open_critical > 0 THEN 'critical'
        WHEN v_open_warning > 0 THEN 'warning'
        ELSE 'healthy'
    END;
    v_health_score := GREATEST(0, LEAST(100, 100 - (v_open_critical * 25) - (v_open_warning * 10)));
    v_duration_ms := GREATEST(0, (EXTRACT(EPOCH FROM (clock_timestamp() - v_started_at)) * 1000)::integer);

    INSERT INTO public.zyan_scan_runs (
        triggered_by, overall_status, health_score, checks_executed,
        open_critical_count, open_warning_count, auto_healed_count,
        duration_ms, checks
    )
    VALUES (
        COALESCE(NULLIF(trim(p_triggered_by), ''), 'pg_cron'),
        v_overall_status,
        v_health_score,
        jsonb_array_length(v_checks),
        v_open_critical,
        v_open_warning,
        v_auto_healed,
        v_duration_ms,
        v_checks
    )
    RETURNING id INTO v_run_id;

    -- Keep scan history bounded cleanly to latest 200 runs
    DELETE FROM public.zyan_scan_runs
    WHERE id IN (
        SELECT id FROM public.zyan_scan_runs
        ORDER BY created_at DESC
        OFFSET 200
    );

    RETURN jsonb_build_object(
        'run_id', v_run_id,
        'triggered_by', COALESCE(NULLIF(trim(p_triggered_by), ''), 'pg_cron'),
        'overall_status', v_overall_status,
        'health_score', v_health_score,
        'checks_executed', jsonb_array_length(v_checks),
        'open_critical_count', v_open_critical,
        'open_warning_count', v_open_warning,
        'auto_healed_count', v_auto_healed,
        'duration_ms', v_duration_ms,
        'checks', v_checks,
        'open_incidents', v_open_incidents
    );
END;
$$;

REVOKE ALL ON FUNCTION public.run_zyan_database_audit(text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.run_zyan_database_audit(text, boolean) TO authenticated, service_role;

-- ============================================================================
-- 4. Safe Recovery & Incident Resolution RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.resolve_zyan_incident_or_heal(
    p_action text,
    p_incident_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
    v_is_service boolean;
    v_is_admin boolean;
    v_action text := lower(trim(COALESCE(p_action, '')));
    v_res jsonb := '{}'::jsonb;
    v_swept integer := 0;
BEGIN
    v_is_service := (
        COALESCE(auth.role(), '') = 'service_role'
        OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin'))
    );
    v_is_admin := public.notifications_is_admin();

    IF NOT v_is_service AND NOT v_is_admin THEN
        RAISE EXCEPTION 'Forbidden: Admin or service_role required for Zyan action' USING ERRCODE = 'MV403';
    END IF;

    IF v_action IN ('resolve', 'acknowledge', 'reopen') THEN
        IF p_incident_id IS NULL THEN
            RAISE EXCEPTION 'p_incident_id is required for action %', v_action USING ERRCODE = 'MV400';
        END IF;

        UPDATE public.zyan_incidents
        SET status = CASE
                WHEN v_action = 'resolve' THEN 'resolved'
                WHEN v_action = 'acknowledge' THEN 'acknowledged'
                ELSE 'open'
            END,
            resolved_at = CASE WHEN v_action = 'resolve' THEN NOW() ELSE NULL END,
            resolved_by = CASE WHEN v_action = 'resolve' THEN auth.uid() ELSE NULL END,
            updated_at = NOW()
        WHERE id = p_incident_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Incident % not found', p_incident_id USING ERRCODE = 'MV404';
        END IF;

        RETURN jsonb_build_object('success', true, 'action', v_action, 'incident_id', p_incident_id);
    ELSIF v_action = 'sweep_expired_leases' THEN
        SELECT COALESCE(public.sweep_expired_delivery_reservations(), 0) INTO v_swept;
        PERFORM public.run_zyan_database_audit('admin_heal', false);
        RETURN jsonb_build_object('success', true, 'action', v_action, 'swept', v_swept);
    ELSIF v_action = 'promote_due_campaigns' THEN
        SELECT public.promote_due_scheduled_campaigns(5) INTO v_res;
        PERFORM public.run_zyan_database_audit('admin_heal', false);
        RETURN jsonb_build_object('success', true, 'action', v_action, 'result', v_res);
    ELSE
        RAISE EXCEPTION 'Unsupported Zyan action: %', v_action USING ERRCODE = 'MV400';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_zyan_incident_or_heal(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_zyan_incident_or_heal(text, uuid) TO authenticated, service_role;

-- ============================================================================
-- 5. Schedule Autonomous 10-Minute DB Watchdog via pg_cron (when installed)
-- ============================================================================
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_cron') THEN
        BEGIN
            PERFORM cron.unschedule('agent-zyan-db-watchdog-10m');
        EXCEPTION WHEN OTHERS THEN NULL;
        END;

        PERFORM cron.schedule(
            'agent-zyan-db-watchdog-10m',
            '*/10 * * * *',
            $zyan$SELECT public.run_zyan_database_audit('pg_cron', true);$zyan$
        );
    END IF;
END;
$$;

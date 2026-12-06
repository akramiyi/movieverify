-- Forward-only migration: Permanently fix scheduled campaign promotion timeout,
-- stale auto-scheduled backlog flooding, and queued-forever completion state.

-- ============================================================================
-- 1. Cached timezone table + sub-millisecond resolve_valid_timezone
--    Avoids scanning pg_catalog.pg_timezone_names (~400-530ms/call) on every user.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.cached_timezone_names (
    name text PRIMARY KEY
);

INSERT INTO public.cached_timezone_names (name)
SELECT name FROM pg_catalog.pg_timezone_names
ON CONFLICT (name) DO NOTHING;

ALTER TABLE public.cached_timezone_names ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.cached_timezone_names FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.cached_timezone_names TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_valid_timezone(p_tz text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
    v_trimmed text;
    v_name text;
BEGIN
    v_trimmed := trim(COALESCE(p_tz, ''));
    IF v_trimmed = '' OR upper(v_trimmed) = 'UTC' THEN
        RETURN 'UTC';
    END IF;

    SELECT c.name INTO v_name
    FROM public.cached_timezone_names c
    WHERE c.name = v_trimmed
    LIMIT 1;

    RETURN COALESCE(v_name, 'UTC');
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_valid_timezone(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_valid_timezone(text) TO service_role;

-- ============================================================================
-- 2. Partial index for bounded daily push cap lookups
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_deliveries_daily_budget
ON public.notification_deliveries (recipient_id, created_at DESC)
WHERE channel_type IN ('fcm', 'web_push')
  AND delivery_status IN ('pending', 'leased', 'sent', 'delivered');

-- ============================================================================
-- 3. Optimized _materialize_notification_campaign
--    - Avoids repeated timezone disk scans
--    - Skips compute_quiet_hours_resume_at when quiet hours are disabled
--    - Bounds daily push count scan with created_at >= NOW() - INTERVAL '48 hours'
-- ============================================================================
CREATE OR REPLACE FUNCTION public._materialize_notification_campaign(p_campaign_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
    v_camp record;
    v_target_type text;
    v_media_type text;
    v_movie_id text;
    v_series_id text;
    v_season_number integer;
    v_idempotency_key text;
    v_recipient record;
    v_endpoint record;
    v_allow_in_app boolean;
    v_allow_push boolean;
    v_valid_tz text;
    v_resume_at timestamptz;
    v_daily_campaign_count integer;
    v_remaining_push_budget integer;
    v_push_delivery_id uuid;
    v_in_app_delivery_id uuid;
    v_user_push_queued integer;
    v_total_recipients integer := 0;
    v_push_deliveries integer := 0;
    v_in_app_deliveries integer := 0;
    v_deferred_quiet_hours integer := 0;
    v_suppressed_daily_cap integer := 0;
    v_final_status text;
    v_queue_key text;
BEGIN
    SELECT * INTO v_camp
    FROM public.notification_campaigns
    WHERE id = p_campaign_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Campaign % not found', p_campaign_id USING ERRCODE = 'MV404';
    END IF;

    v_target_type := v_camp.target_type;
    v_media_type := NULLIF(trim(COALESCE(v_camp.target_criteria->>'media_type', '')), '');
    v_movie_id := COALESCE(v_camp.target_criteria->>'movie_id', v_camp.target_criteria->>'tmdb_id');
    v_series_id := COALESCE(v_camp.target_criteria->>'series_id', v_camp.target_criteria->>'movie_id', v_camp.target_criteria->>'tmdb_id');
    v_season_number := CASE
        WHEN (v_camp.target_criteria->>'season_number') ~ '^[0-9]+$'
            THEN (v_camp.target_criteria->>'season_number')::integer
        ELSE NULL
    END;
    v_idempotency_key := NULLIF(trim(COALESCE(v_camp.target_criteria->>'idempotency_key', '')), '');

    FOR v_recipient IN
        WITH candidate_users AS (
            SELECT DISTINCT u_id AS user_id
            FROM (
                SELECT ne.user_id AS u_id
                FROM public.notification_endpoints ne
                WHERE v_target_type = 'all'
                  AND ne.is_active = true
                  AND ne.revoked_at IS NULL
                  AND ne.revocation_reason IS NULL
                  AND ne.user_id IS NOT NULL

                UNION

                SELECT up.user_id AS u_id
                FROM public.user_notification_preferences up
                WHERE v_target_type = 'all'
                  AND up.opt_in_all = true
                  AND (up.channel_in_app = true OR up.channel_push = true)

                UNION

                SELECT ns.user_id AS u_id
                FROM public.notification_subscriptions ns
                WHERE v_target_type = 'all'
                  AND ns.status = 'active'

                UNION

                SELECT ns.user_id AS u_id
                FROM public.notification_subscriptions ns
                WHERE v_target_type = 'movie'
                  AND ns.status = 'active'
                  AND ns.entity_type = 'movie'
                  AND ns.entity_id = v_movie_id

                UNION

                SELECT ns.user_id AS u_id
                FROM public.notification_subscriptions ns
                WHERE v_target_type = 'series'
                  AND ns.status = 'active'
                  AND (
                      (ns.entity_type = 'series' AND ns.entity_id = v_series_id)
                      OR (
                          ns.entity_type = 'movie'
                          AND ns.entity_id = v_series_id
                          AND COALESCE(ns.metadata->>'media_type', 'movie') IN ('tv', 'series')
                      )
                  )

                UNION

                SELECT ns.user_id AS u_id
                FROM public.notification_subscriptions ns
                WHERE v_target_type = 'season'
                  AND ns.status = 'active'
                  AND (
                      (v_season_number IS NOT NULL AND ns.entity_type = 'season' AND ns.entity_id = (v_series_id || ':s' || v_season_number::text))
                      OR (ns.entity_type = 'series' AND ns.entity_id = v_series_id)
                      OR (
                          ns.entity_type = 'movie'
                          AND ns.entity_id = v_series_id
                          AND COALESCE(ns.metadata->>'media_type', 'movie') IN ('tv', 'series')
                      )
                  )

                UNION

                SELECT ns.user_id AS u_id
                FROM public.notification_subscriptions ns
                WHERE v_target_type = 'actor'
                  AND ns.status = 'active'
                  AND ns.entity_type = 'actor'
                  AND ns.entity_id = (v_camp.target_criteria->>'actor_id')

                UNION

                SELECT ns.user_id AS u_id
                FROM public.notification_subscriptions ns
                WHERE v_target_type = 'genre'
                  AND ns.status = 'active'
                  AND ns.entity_type = 'genre'
                  AND ns.entity_id = (v_camp.target_criteria->>'genre_id')

                UNION

                SELECT (jsonb_array_elements_text(v_camp.target_criteria->'user_ids'))::uuid AS u_id
                WHERE v_target_type = 'users'
                  AND jsonb_typeof(v_camp.target_criteria->'user_ids') = 'array'
            ) raw_users
            WHERE u_id IS NOT NULL
        )
        SELECT
            cu.user_id,
            COALESCE(p.channel_in_app, true) AS channel_in_app,
            COALESCE(p.channel_push, true) AS channel_push,
            COALESCE(p.quiet_hours_enabled, false) AS quiet_hours_enabled,
            p.quiet_hours_start,
            p.quiet_hours_end,
            COALESCE(p.quiet_hours_tz, 'UTC') AS quiet_hours_tz,
            COALESCE(p.max_daily_push, 20) AS max_daily_push
        FROM candidate_users cu
        LEFT JOIN public.user_notification_preferences p ON p.user_id = cu.user_id
        WHERE public.is_category_allowed_by_preferences(cu.user_id, v_camp.category, v_target_type, v_media_type)
        ORDER BY cu.user_id ASC
    LOOP
        v_allow_in_app := v_recipient.channel_in_app;
        v_allow_push := v_recipient.channel_push;

        IF NOT v_allow_in_app AND NOT v_allow_push THEN
            CONTINUE;
        END IF;

        v_in_app_delivery_id := NULL;
        v_user_push_queued := 0;

        IF v_allow_push THEN
            PERFORM pg_advisory_xact_lock(1001, hashtext(v_recipient.user_id::text));

            IF v_recipient.quiet_hours_tz IS NULL
               OR length(trim(v_recipient.quiet_hours_tz)) = 0
               OR upper(trim(v_recipient.quiet_hours_tz)) = 'UTC' THEN
                v_valid_tz := 'UTC';
            ELSE
                v_valid_tz := public.resolve_valid_timezone(v_recipient.quiet_hours_tz);
            END IF;

            IF v_recipient.quiet_hours_enabled THEN
                v_resume_at := public.compute_quiet_hours_resume_at(
                    v_recipient.quiet_hours_enabled,
                    v_recipient.quiet_hours_start,
                    v_recipient.quiet_hours_end,
                    v_valid_tz,
                    NOW()
                );
            ELSE
                v_resume_at := NULL;
            END IF;

            SELECT count(DISTINCT d.campaign_id)::integer INTO v_daily_campaign_count
            FROM public.notification_deliveries d
            WHERE d.recipient_id = v_recipient.user_id
              AND d.channel_type IN ('fcm', 'web_push')
              AND d.delivery_status IN ('pending', 'leased', 'sent', 'delivered')
              AND d.created_at >= (NOW() - INTERVAL '48 hours')
              AND (d.created_at AT TIME ZONE v_valid_tz)::date = (NOW() AT TIME ZONE v_valid_tz)::date;

            v_remaining_push_budget := GREATEST(0, v_recipient.max_daily_push - v_daily_campaign_count);

            IF v_remaining_push_budget <= 0 THEN
                IF EXISTS (
                    SELECT 1 FROM public.notification_endpoints ne
                    WHERE ne.user_id = v_recipient.user_id
                      AND ne.is_active = true
                      AND ne.revoked_at IS NULL
                      AND ne.revocation_reason IS NULL
                      AND ne.channel_type IN ('fcm', 'web_push')
                ) THEN
                    v_suppressed_daily_cap := v_suppressed_daily_cap + 1;
                END IF;
            ELSE
                FOR v_endpoint IN
                    SELECT ne.id, ne.channel_type
                    FROM public.notification_endpoints ne
                    WHERE ne.user_id = v_recipient.user_id
                      AND ne.is_active = true
                      AND ne.revoked_at IS NULL
                      AND ne.revocation_reason IS NULL
                      AND ne.channel_type IN ('fcm', 'web_push')
                    ORDER BY ne.last_seen_at DESC NULLS LAST, ne.created_at DESC
                LOOP
                    INSERT INTO public.notification_deliveries (
                        campaign_id, recipient_type, recipient_id, endpoint_id, channel_type,
                        delivery_status, next_retry_at
                    )
                    VALUES (
                        v_camp.id, 'user', v_recipient.user_id, v_endpoint.id, v_endpoint.channel_type,
                        'pending', v_resume_at
                    )
                    ON CONFLICT (campaign_id, endpoint_id) WHERE endpoint_id IS NOT NULL DO NOTHING
                    RETURNING id INTO v_push_delivery_id;

                    IF v_push_delivery_id IS NOT NULL THEN
                        v_user_push_queued := v_user_push_queued + 1;
                        v_push_deliveries := v_push_deliveries + 1;
                        IF v_resume_at IS NOT NULL THEN
                            v_deferred_quiet_hours := v_deferred_quiet_hours + 1;
                        END IF;
                    END IF;
                END LOOP;
            END IF;
        END IF;

        IF v_allow_in_app THEN
            INSERT INTO public.notification_deliveries (
                campaign_id, recipient_type, recipient_id, endpoint_id, channel_type,
                delivery_status
            )
            VALUES (
                v_camp.id, 'user', v_recipient.user_id, NULL, 'in_app',
                'pending'
            )
            ON CONFLICT (campaign_id, recipient_id) WHERE channel_type = 'in_app' AND recipient_id IS NOT NULL DO NOTHING
            RETURNING id INTO v_in_app_delivery_id;

            IF v_in_app_delivery_id IS NULL THEN
                SELECT id INTO v_in_app_delivery_id
                FROM public.notification_deliveries
                WHERE campaign_id = v_camp.id
                  AND recipient_id = v_recipient.user_id
                  AND channel_type = 'in_app'
                LIMIT 1;
            ELSE
                v_in_app_deliveries := v_in_app_deliveries + 1;
            END IF;

            INSERT INTO public.user_notifications (
                user_id, campaign_id, delivery_id, category, title, body, action_url, image_url, metadata
            )
            VALUES (
                v_recipient.user_id,
                v_camp.id,
                v_in_app_delivery_id,
                v_camp.category,
                v_camp.title,
                v_camp.body,
                v_camp.action_url,
                v_camp.image_url,
                COALESCE(v_camp.target_criteria, '{}'::jsonb)
            )
            ON CONFLICT (user_id, campaign_id) WHERE campaign_id IS NOT NULL DO NOTHING;
        END IF;

        IF v_user_push_queued > 0 OR v_allow_in_app THEN
            v_total_recipients := v_total_recipients + 1;
        END IF;
    END LOOP;

    v_final_status := CASE WHEN v_push_deliveries > 0 THEN 'queued' ELSE 'completed' END;
    v_queue_key := COALESCE(v_idempotency_key, 'camp_' || v_camp.id::text);

    INSERT INTO public.notification_queue (
        campaign_id, idempotency_key, batch_index, payload, status, run_at
    )
    VALUES (
        v_camp.id,
        v_queue_key,
        0,
        jsonb_build_object(
            'campaign_id', v_camp.id,
            'total_recipients', v_total_recipients,
            'push_deliveries', v_push_deliveries,
            'in_app_deliveries', v_in_app_deliveries
        ),
        CASE WHEN v_push_deliveries > 0 THEN 'pending' ELSE 'completed' END,
        NOW()
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    UPDATE public.notification_campaigns
    SET total_recipients = v_total_recipients,
        status = v_final_status,
        sent_at = COALESCE(sent_at, NOW()),
        completed_at = CASE WHEN v_final_status = 'completed' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
        updated_at = NOW()
    WHERE id = v_camp.id;

    RETURN jsonb_build_object(
        'campaign_id', v_camp.id,
        'status', v_final_status,
        'total_recipients', v_total_recipients,
        'push_deliveries', v_push_deliveries,
        'in_app_deliveries', v_in_app_deliveries,
        'deferred_quiet_hours', v_deferred_quiet_hours,
        'suppressed_daily_cap', v_suppressed_daily_cap
    );
END;
$$;

REVOKE ALL ON FUNCTION public._materialize_notification_campaign(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._materialize_notification_campaign(uuid) TO service_role;

-- ============================================================================
-- 4. Fault-isolated promote_due_scheduled_campaigns with stale cleanup
-- ============================================================================
CREATE OR REPLACE FUNCTION public.promote_due_scheduled_campaigns(p_limit integer DEFAULT 20)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
    v_is_service boolean;
    v_limit integer;
    v_stale record;
    v_camp record;
    v_mat_result jsonb;
    v_promoted integer := 0;
    v_stale_expired integer := 0;
    v_failed integer := 0;
    v_promoted_campaigns jsonb := '[]'::jsonb;
BEGIN
    v_is_service := (
        COALESCE(auth.role(), '') = 'service_role'
        OR (auth.role() IS NULL AND session_user IN ('postgres', 'supabase_admin'))
    );
    IF NOT v_is_service THEN
        RAISE EXCEPTION 'Forbidden: service_role required to promote scheduled campaigns' USING ERRCODE = 'MV403';
    END IF;

    -- Prevent authenticator's 8s role statement_timeout from aborting bounded batch promotion
    PERFORM pg_catalog.set_config('statement_timeout', '30000', true);

    v_limit := GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));

    -- Auto-expire stale auto-scheduled release alerts from previous IST days (>12h overdue)
    -- so backlog catchup never blasts outdated notifications or triggers browser spam warnings.
    FOR v_stale IN
        SELECT c.id, c.category, c.target_type, c.scheduled_for
        FROM public.notification_campaigns c
        WHERE c.status = 'scheduled'
          AND c.scheduled_for IS NOT NULL
          AND c.scheduled_for < (NOW() - INTERVAL '12 hours')
          AND COALESCE(c.target_criteria->>'auto_scheduled', 'false') = 'true'
          AND (c.scheduled_for AT TIME ZONE 'Asia/Kolkata')::date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        ORDER BY c.scheduled_for ASC, c.created_at ASC
        FOR UPDATE SKIP LOCKED
    LOOP
        UPDATE public.notification_campaigns
        SET status = 'cancelled',
            cancelled_at = COALESCE(cancelled_at, NOW()),
            updated_at = NOW()
        WHERE id = v_stale.id;

        INSERT INTO public.notification_audit_log (
            actor_id, actor_role, action, entity_type, entity_id, details
        )
        VALUES (
            NULL,
            'service_role',
            'campaign_stale_expired',
            'notification_campaign',
            v_stale.id::text,
            jsonb_build_object(
                'scheduled_for', v_stale.scheduled_for,
                'category', v_stale.category,
                'target_type', v_stale.target_type,
                'reason', 'stale_previous_day_auto_scheduled'
            )
        );

        v_stale_expired := v_stale_expired + 1;
    END LOOP;

    FOR v_camp IN
        SELECT c.id, c.category, c.target_type, c.scheduled_for
        FROM public.notification_campaigns c
        WHERE c.status = 'scheduled'
          AND c.scheduled_for IS NOT NULL
          AND c.scheduled_for <= NOW()
        ORDER BY c.scheduled_for ASC, c.created_at ASC
        LIMIT v_limit
        FOR UPDATE SKIP LOCKED
    LOOP
        BEGIN
            v_mat_result := public._materialize_notification_campaign(v_camp.id);

            INSERT INTO public.notification_audit_log (
                actor_id, actor_role, action, entity_type, entity_id, details
            )
            VALUES (
                NULL,
                'service_role',
                'campaign_scheduled_promoted',
                'notification_campaign',
                v_camp.id::text,
                v_mat_result || jsonb_build_object(
                    'scheduled_for', v_camp.scheduled_for,
                    'category', v_camp.category,
                    'target_type', v_camp.target_type
                )
            );

            v_promoted := v_promoted + 1;
            v_promoted_campaigns := v_promoted_campaigns || jsonb_build_array(v_mat_result);
        EXCEPTION WHEN OTHERS THEN
            UPDATE public.notification_campaigns
            SET status = 'failed',
                target_criteria = COALESCE(target_criteria, '{}'::jsonb) || jsonb_build_object(
                    'promotion_error', SQLERRM,
                    'promotion_sqlstate', SQLSTATE,
                    'failed_at', NOW()
                ),
                updated_at = NOW()
            WHERE id = v_camp.id;

            INSERT INTO public.notification_audit_log (
                actor_id, actor_role, action, entity_type, entity_id, details
            )
            VALUES (
                NULL,
                'service_role',
                'campaign_scheduled_failed',
                'notification_campaign',
                v_camp.id::text,
                jsonb_build_object(
                    'scheduled_for', v_camp.scheduled_for,
                    'category', v_camp.category,
                    'target_type', v_camp.target_type,
                    'error', SQLERRM,
                    'sqlstate', SQLSTATE
                )
            );

            v_failed := v_failed + 1;
        END;
    END LOOP;

    RETURN jsonb_build_object(
        'promoted_count', v_promoted,
        'stale_expired_count', v_stale_expired,
        'failed_count', v_failed,
        'campaigns', v_promoted_campaigns
    );
END;
$$;

REVOKE ALL ON FUNCTION public.promote_due_scheduled_campaigns(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_due_scheduled_campaigns(integer) TO service_role;

-- ============================================================================
-- 5. Fix campaign completion tracking: only count push channels (fcm/web_push)
--    so unread in_app deliveries don't leave push campaigns stuck in 'queued'.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.confirm_notification_delivery_sent(
    p_delivery_id uuid,
    p_dispatch_attempt_id uuid,
    p_fcm_message_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
    v_camp_id uuid;
    v_pending_count integer;
BEGIN
    SELECT campaign_id INTO v_camp_id
    FROM public.notification_deliveries
    WHERE id = p_delivery_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'reason', 'DELIVERY_NOT_FOUND');
    END IF;

    SELECT id INTO v_camp_id
    FROM public.notification_campaigns
    WHERE id = v_camp_id
    FOR UPDATE;

    UPDATE public.notification_deliveries
    SET delivery_status = 'sent',
        provider_message_id = p_fcm_message_id,
        provider_status_code = 200,
        sent_at = NOW(),
        lease_token = NULL,
        lease_expires_at = NULL,
        worker_id = NULL,
        dispatch_attempt_id = NULL,
        updated_at = NOW()
    WHERE id = p_delivery_id
      AND delivery_status = 'leased'
      AND dispatch_attempt_id = p_dispatch_attempt_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'reason', 'CAS_FAILED_OR_LEASE_LOST');
    END IF;

    UPDATE public.notification_campaigns
    SET sent_count = sent_count + 1,
        success_count = success_count + 1,
        updated_at = NOW()
    WHERE id = v_camp_id;

    SELECT count(*) INTO v_pending_count
    FROM public.notification_deliveries
    WHERE campaign_id = v_camp_id
      AND channel_type IN ('fcm', 'web_push')
      AND delivery_status IN ('pending', 'leased');

    IF v_pending_count = 0 THEN
        UPDATE public.notification_campaigns
        SET status = 'completed',
            completed_at = COALESCE(completed_at, NOW()),
            updated_at = NOW()
        WHERE id = v_camp_id
          AND status IN ('queued', 'processing');
    END IF;

    RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_notification_delivery_sent(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_notification_delivery_sent(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.fail_or_retry_notification_delivery(
    p_delivery_id uuid,
    p_worker_id character varying,
    p_reservation_token uuid,
    p_error_code text,
    p_error_message text,
    p_retry_after_seconds integer DEFAULT NULL::integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
    v_camp_id uuid;
    v_delivery record;
    v_endpoint record;
    v_is_permanent boolean := false;
    v_endpoint_invalid boolean := false;
    v_next_status varchar(24);
    v_retry_delay integer;
    v_pending_count integer;
BEGIN
    SELECT campaign_id INTO v_camp_id
    FROM public.notification_deliveries
    WHERE id = p_delivery_id;

    IF NOT FOUND THEN
        RETURN 'conflict';
    END IF;

    -- Lock Campaign row FIRST FOR UPDATE
    SELECT id INTO v_camp_id
    FROM public.notification_campaigns
    WHERE id = v_camp_id
    FOR UPDATE;

    -- Lock Delivery row SECOND FOR UPDATE
    SELECT * INTO v_delivery
    FROM public.notification_deliveries
    WHERE id = p_delivery_id
    FOR UPDATE;

    IF NOT FOUND OR
       v_delivery.delivery_status != 'leased' OR
       v_delivery.lease_token IS DISTINCT FROM p_reservation_token OR
       v_delivery.worker_id IS DISTINCT FROM p_worker_id THEN
        RETURN 'conflict';
    END IF;

    IF p_error_code IN ('UNREGISTERED', 'INVALID_ARGUMENT', 'SENDER_ID_MISMATCH', 'PROVIDER_TOKEN_MISMATCH') THEN
        v_is_permanent := true;
    END IF;

    -- Check endpoint validity THIRD (FOR SHARE) if considering a retry back to 'pending'
    IF NOT v_is_permanent AND v_delivery.retry_count < v_delivery.max_retries AND v_delivery.endpoint_id IS NOT NULL THEN
        SELECT id, user_id, is_active, revoked_at, revocation_reason INTO v_endpoint
        FROM public.notification_endpoints
        WHERE id = v_delivery.endpoint_id
        FOR SHARE;

        IF NOT FOUND
           OR NOT v_endpoint.is_active
           OR v_endpoint.revoked_at IS NOT NULL
           OR v_endpoint.revocation_reason IS NOT NULL
           OR (v_endpoint.user_id IS DISTINCT FROM v_delivery.recipient_id) THEN
            v_endpoint_invalid := true;
        END IF;
    END IF;

    IF NOT v_is_permanent AND NOT v_endpoint_invalid AND v_delivery.retry_count < v_delivery.max_retries THEN
        v_next_status := 'pending';
        v_retry_delay := COALESCE(p_retry_after_seconds, power(2, v_delivery.retry_count) * 30);

        UPDATE public.notification_deliveries
        SET delivery_status = 'pending',
            retry_count = retry_count + 1,
            next_retry_at = NOW() + (v_retry_delay || ' seconds')::interval,
            lease_token = NULL,
            lease_expires_at = NULL,
            worker_id = NULL,
            dispatch_attempt_id = NULL,
            provider_response = jsonb_build_object('error_code', p_error_code, 'message', p_error_message),
            updated_at = NOW()
        WHERE id = p_delivery_id;
    ELSE
        v_next_status := 'failed';

        UPDATE public.notification_deliveries
        SET delivery_status = 'failed',
            lease_token = NULL,
            lease_expires_at = NULL,
            worker_id = NULL,
            dispatch_attempt_id = NULL,
            provider_response = jsonb_build_object(
                'error_code', CASE WHEN v_endpoint_invalid THEN 'ENDPOINT_INVALID_OR_TRANSFERRED' ELSE p_error_code END,
                'message', p_error_message
            ),
            updated_at = NOW()
        WHERE id = p_delivery_id;

        UPDATE public.notification_campaigns
        SET failure_count = failure_count + 1,
            updated_at = NOW()
        WHERE id = v_delivery.campaign_id;

        IF p_error_code = 'UNREGISTERED' AND v_delivery.endpoint_id IS NOT NULL THEN
            UPDATE public.notification_endpoints
            SET is_active = false,
                revoked_at = COALESCE(revoked_at, NOW()),
                revocation_reason = 'fcm_unregistered',
                updated_at = NOW()
            WHERE id = v_delivery.endpoint_id;
        END IF;

        SELECT count(*) INTO v_pending_count
        FROM public.notification_deliveries
        WHERE campaign_id = v_delivery.campaign_id
          AND channel_type IN ('fcm', 'web_push')
          AND delivery_status IN ('pending', 'leased');

        IF v_pending_count = 0 THEN
            UPDATE public.notification_campaigns
            SET status = CASE WHEN sent_count > 0 THEN 'completed' ELSE 'failed' END,
                completed_at = COALESCE(completed_at, NOW()),
                updated_at = NOW()
            WHERE id = v_delivery.campaign_id
              AND status IN ('queued', 'processing');
        END IF;
    END IF;

    RETURN v_next_status;
END;
$$;

REVOKE ALL ON FUNCTION public.fail_or_retry_notification_delivery(uuid, character varying, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_or_retry_notification_delivery(uuid, character varying, uuid, text, text, integer) TO service_role;

-- Backfill any existing queued campaigns where all push deliveries have already completed
UPDATE public.notification_campaigns c
SET status = 'completed',
    completed_at = COALESCE(c.completed_at, NOW()),
    updated_at = NOW()
WHERE c.status IN ('queued', 'processing')
  AND c.sent_count > 0
  AND NOT EXISTS (
      SELECT 1
      FROM public.notification_deliveries d
      WHERE d.campaign_id = c.id
        AND d.channel_type IN ('fcm', 'web_push')
        AND d.delivery_status IN ('pending', 'leased')
  );

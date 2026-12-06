-- Forward-only migration: Telegram Bot Release Poster Subscribers & Dispatch Tracking
-- Enables MovieVerify Telegram bot (@movieverify_bot) to send movie/series
-- release alerts with posters whenever campaigns fire, without duplicates.

-- ============================================================================
-- 1. Telegram Subscribers Table (tracks /start & opted-in users)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_subscribers (
    chat_id bigint PRIMARY KEY,
    chat_type varchar(32) NOT NULL DEFAULT 'private',
    username text,
    first_name text,
    is_subscribed boolean NOT NULL DEFAULT true,
    blocked_at timestamptz,
    last_seen_at timestamptz NOT NULL DEFAULT NOW(),
    created_at timestamptz NOT NULL DEFAULT NOW(),
    updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_telegram_subscribers_active
ON public.telegram_subscribers (is_subscribed, last_seen_at DESC)
WHERE is_subscribed = true AND blocked_at IS NULL;

-- ============================================================================
-- 2. Telegram Dispatch Dedup Log (one poster broadcast per campaign_id)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_campaign_dispatches (
    campaign_id uuid PRIMARY KEY REFERENCES public.notification_campaigns(id) ON DELETE CASCADE,
    sent_count integer NOT NULL DEFAULT 0,
    failed_count integer NOT NULL DEFAULT 0,
    image_url text,
    created_at timestamptz NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 3. Strict RLS & DCL
-- ============================================================================
ALTER TABLE public.telegram_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telegram_campaign_dispatches ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.telegram_subscribers FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.telegram_subscribers TO service_role;
GRANT SELECT ON TABLE public.telegram_subscribers TO authenticated;

REVOKE ALL ON TABLE public.telegram_campaign_dispatches FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.telegram_campaign_dispatches TO service_role;
GRANT SELECT ON TABLE public.telegram_campaign_dispatches TO authenticated;

DROP POLICY IF EXISTS p_tg_subs_service_all ON public.telegram_subscribers;
CREATE POLICY p_tg_subs_service_all
ON public.telegram_subscribers FOR ALL TO service_role
USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS p_tg_subs_admin_select ON public.telegram_subscribers;
CREATE POLICY p_tg_subs_admin_select
ON public.telegram_subscribers FOR SELECT TO authenticated
USING (public.notifications_is_admin());

DROP POLICY IF EXISTS p_tg_dispatches_service_all ON public.telegram_campaign_dispatches;
CREATE POLICY p_tg_dispatches_service_all
ON public.telegram_campaign_dispatches FOR ALL TO service_role
USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS p_tg_dispatches_admin_select ON public.telegram_campaign_dispatches;
CREATE POLICY p_tg_dispatches_admin_select
ON public.telegram_campaign_dispatches FOR SELECT TO authenticated
USING (public.notifications_is_admin());

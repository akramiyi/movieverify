const DEFAULT_PUBLIC_SITE_URL = 'https://moviex.sbs';
const RELEASE_CATEGORIES = new Set(['movie_release', 'content_update', 'new_release']);

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildAbsoluteActionUrl(actionUrl, publicSiteUrl = DEFAULT_PUBLIC_SITE_URL) {
  const base = String(publicSiteUrl || DEFAULT_PUBLIC_SITE_URL).replace(/\/+$/, '');
  const raw = typeof actionUrl === 'string' ? actionUrl.trim() : '';
  if (!raw || raw === '/') return base;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${base}${raw.startsWith('/') ? '' : '/'}${raw}`;
}

function isUsablePosterUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (/og-fallback\.jpg/i.test(trimmed)) return false;
  return true;
}

async function resolveCampaignPosterUrl(campaign, tmdbLookupFn = null) {
  if (isUsablePosterUrl(campaign?.image_url)) {
    return campaign.image_url.trim();
  }

  const criteria = campaign?.target_criteria || {};
  const tmdbId = criteria.tmdb_id || criteria.movie_id || criteria.series_id;
  const mediaType =
    criteria.media_type === 'tv' || criteria.media_type === 'series' ? 'tv' : 'movie';

  if (tmdbId && typeof tmdbLookupFn === 'function') {
    try {
      const details = await tmdbLookupFn(String(tmdbId), mediaType);
      const fallbackUrl = details?.posterUrl || details?.backdropUrl;
      if (isUsablePosterUrl(fallbackUrl)) {
        return fallbackUrl.trim();
      }
    } catch {
      // Fall back cleanly to text-only alert
    }
  }

  return null;
}

function formatReleasePosterCaption(campaign) {
  const title = escapeHtml((campaign?.title || 'New Release Alert').trim());
  const rawBody = (campaign?.body || '').trim();
  const maxBodyLen = Math.max(80, 920 - title.length - 60);
  const clippedBody =
    rawBody.length > maxBodyLen ? `${rawBody.slice(0, maxBodyLen - 3).trim()}...` : rawBody;
  const safeBody = escapeHtml(clippedBody);

  return (
    `<b>${title}</b>\n\n` +
    (safeBody ? `${safeBody}\n\n` : '') +
    `🔔 <i>MovieVerify Release Alert</i>`
  );
}

function parseExtraChannelIds(env = process.env) {
  const combined = [env.TELEGRAM_CHANNEL_ID, env.TELEGRAM_ALERT_CHAT_IDS]
    .filter(Boolean)
    .join(',');
  return combined
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

async function upsertTelegramSubscriber({ supabase, msg, forceSubscribe = null }) {
  if (!supabase || !msg?.chat?.id) return false;
  const chatId = msg.chat.id;
  const nowIso = new Date().toISOString();

  try {
    if (forceSubscribe !== null) {
      const { error } = await supabase.from('telegram_subscribers').upsert(
        {
          chat_id: chatId,
          chat_type: msg.chat.type || 'private',
          username: msg.from?.username || null,
          first_name: msg.from?.first_name || null,
          is_subscribed: Boolean(forceSubscribe),
          blocked_at: null,
          last_seen_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'chat_id' }
      );
      if (error) throw error;
      return true;
    }

    // Touch existing subscriber or register new visitor cleanly without overwriting opt-out
    const { data: existing } = await supabase
      .from('telegram_subscribers')
      .select('chat_id')
      .eq('chat_id', chatId)
      .maybeSingle();

    if (existing) {
      await supabase
        .from('telegram_subscribers')
        .update({
          username: msg.from?.username || null,
          first_name: msg.from?.first_name || null,
          blocked_at: null,
          last_seen_at: nowIso,
          updated_at: nowIso,
        })
        .eq('chat_id', chatId);
    } else {
      await supabase.from('telegram_subscribers').insert({
        chat_id: chatId,
        chat_type: msg.chat.type || 'private',
        username: msg.from?.username || null,
        first_name: msg.from?.first_name || null,
        is_subscribed: true,
        last_seen_at: nowIso,
        updated_at: nowIso,
      });
    }
    return true;
  } catch (err) {
    console.warn('[TelegramPoster] Subscriber upsert error:', err.message);
    return false;
  }
}

async function getTargetTelegramChatIds({ supabase, adminIds = [], extraChannelIds = [] }) {
  const uniqueIds = new Map();
  const addTarget = (id, isPersonalSubscriber = false) => {
    if (id === null || id === undefined || String(id).trim() === '') return;
    const key = String(id).trim();
    if (!uniqueIds.has(key)) {
      uniqueIds.set(key, { chatId: id, isPersonalSubscriber });
    }
  };

  for (const ch of extraChannelIds) addTarget(ch, false);
  for (const adminId of adminIds) addTarget(adminId, false);

  if (supabase) {
    const { data: subs, error } = await supabase
      .from('telegram_subscribers')
      .select('chat_id')
      .eq('is_subscribed', true)
      .is('blocked_at', null)
      .limit(1000);

    if (!error && Array.isArray(subs)) {
      for (const row of subs) {
        addTarget(row.chat_id, true);
      }
    }
  }

  return Array.from(uniqueIds.values());
}

function isPermanentTelegramBlockError(err) {
  const msg = String(err?.response?.body?.description || err?.message || '');
  const code = err?.response?.statusCode || err?.code;
  return (
    code === 403 ||
    /bot was blocked|user is deactivated|chat not found|have no rights to send/i.test(msg)
  );
}

async function sendCampaignPosterToChat({
  bot,
  supabase,
  chatId,
  caption,
  posterUrl,
  actionUrl,
  showMuteButton = false,
}) {
  const inlineKeyboard = [[{ text: '🎬 Watch / Download on MovieX', url: actionUrl }]];
  if (showMuteButton) {
    inlineKeyboard.push([{ text: '🔕 Mute Release Alerts', callback_data: 'tg_alerts:off' }]);
  }

  const options = {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: inlineKeyboard },
  };

  try {
    if (posterUrl) {
      try {
        await bot.sendPhoto(chatId, posterUrl, { caption, ...options });
        return { ok: true, usedPhoto: true };
      } catch (photoErr) {
        if (isPermanentTelegramBlockError(photoErr)) {
          throw photoErr;
        }
        // Fallback to rich text alert if Telegram could not fetch external poster URL
        await bot.sendMessage(chatId, caption, options);
        return { ok: true, usedPhoto: false };
      }
    }

    await bot.sendMessage(chatId, caption, options);
    return { ok: true, usedPhoto: false };
  } catch (err) {
    const numericId = Number(chatId);
    if (isPermanentTelegramBlockError(err) && supabase && Number.isSafeInteger(numericId)) {
      await supabase
        .from('telegram_subscribers')
        .update({
          is_subscribed: false,
          blocked_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('chat_id', numericId);
    }
    return { ok: false, error: err.message };
  }
}

async function deliverCampaignToTelegram({
  supabase,
  bot,
  campaign,
  adminIds = [],
  extraChannelIds = [],
  tmdbLookupFn = null,
  publicSiteUrl = DEFAULT_PUBLIC_SITE_URL,
  delayMs = 35,
}) {
  if (!bot) throw new Error('Telegram bot instance unavailable');

  const posterUrl = await resolveCampaignPosterUrl(campaign, tmdbLookupFn);
  const caption = formatReleasePosterCaption(campaign);
  const actionUrl = buildAbsoluteActionUrl(campaign?.action_url, publicSiteUrl);
  const targets = await getTargetTelegramChatIds({ supabase, adminIds, extraChannelIds });

  let sentCount = 0;
  let failedCount = 0;

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const res = await sendCampaignPosterToChat({
      bot,
      supabase,
      chatId: target.chatId,
      caption,
      posterUrl,
      actionUrl,
      showMuteButton: target.isPersonalSubscriber,
    });
    if (res.ok) sentCount += 1;
    else failedCount += 1;

    if (delayMs > 0 && i < targets.length - 1) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  return { sentCount, failedCount, posterUrl, totalTargets: targets.length };
}

/**
 * Polls recently sent release campaigns that have not yet been posted to Telegram,
 * claims each atomically in telegram_campaign_dispatches, and sends poster alerts.
 */
async function syncPendingTelegramReleaseAlerts({
  supabase,
  bot,
  adminIds = [],
  extraChannelIds = [],
  tmdbLookupFn = null,
  publicSiteUrl = DEFAULT_PUBLIC_SITE_URL,
  lookbackMinutes = 30,
  delayMs = 35,
} = {}) {
  if (!supabase || !bot) {
    return { campaignsProcessed: 0, totalSent: 0 };
  }

  const cutoffIso = new Date(Date.now() - lookbackMinutes * 60 * 1000).toISOString();

  const { data: recentCampaigns, error: campErr } = await supabase
    .from('notification_campaigns')
    .select('id, title, body, category, action_url, image_url, target_criteria, status, sent_at')
    .in('status', ['completed', 'queued'])
    .in('category', Array.from(RELEASE_CATEGORIES))
    .gte('sent_at', cutoffIso)
    .order('sent_at', { ascending: true })
    .limit(10);

  if (campErr || !Array.isArray(recentCampaigns) || recentCampaigns.length === 0) {
    return { campaignsProcessed: 0, totalSent: 0 };
  }

  // Strictly skip email digest campaigns
  const eligible = recentCampaigns.filter(
    (c) => String(c?.target_criteria?.channel || '').toLowerCase() !== 'email'
  );
  if (eligible.length === 0) {
    return { campaignsProcessed: 0, totalSent: 0 };
  }

  const { data: alreadyDispatched } = await supabase
    .from('telegram_campaign_dispatches')
    .select('campaign_id')
    .in(
      'campaign_id',
      eligible.map((c) => c.id)
    );

  const doneSet = new Set((alreadyDispatched || []).map((r) => r.campaign_id));
  let campaignsProcessed = 0;
  let totalSent = 0;

  for (const camp of eligible) {
    if (doneSet.has(camp.id)) continue;

    // Atomic claim: prevent duplicate sends across concurrent loops/restarts
    const { error: claimErr } = await supabase.from('telegram_campaign_dispatches').insert({
      campaign_id: camp.id,
      sent_count: 0,
      failed_count: 0,
      image_url: camp.image_url || null,
    });

    if (claimErr) {
      // Primary key collision (23505) means another worker already claimed this campaign
      continue;
    }

    const result = await deliverCampaignToTelegram({
      supabase,
      bot,
      campaign: camp,
      adminIds,
      extraChannelIds,
      tmdbLookupFn,
      publicSiteUrl,
      delayMs,
    });

    await supabase
      .from('telegram_campaign_dispatches')
      .update({
        sent_count: result.sentCount,
        failed_count: result.failedCount,
        image_url: result.posterUrl || null,
      })
      .eq('campaign_id', camp.id);

    campaignsProcessed += 1;
    totalSent += result.sentCount;
  }

  return { campaignsProcessed, totalSent };
}

module.exports = {
  escapeHtml,
  buildAbsoluteActionUrl,
  resolveCampaignPosterUrl,
  formatReleasePosterCaption,
  parseExtraChannelIds,
  upsertTelegramSubscriber,
  getTargetTelegramChatIds,
  sendCampaignPosterToChat,
  deliverCampaignToTelegram,
  syncPendingTelegramReleaseAlerts,
};

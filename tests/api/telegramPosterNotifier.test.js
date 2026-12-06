import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const notifier = require('../../telegram-bot/telegramPosterNotifier.js');

const {
  escapeHtml,
  buildAbsoluteActionUrl,
  resolveCampaignPosterUrl,
  formatReleasePosterCaption,
  upsertTelegramSubscriber,
  getTargetTelegramChatIds,
  sendCampaignPosterToChat,
  syncPendingTelegramReleaseAlerts,
} = notifier;

test('Telegram Poster Notifier: HTML escaping, caption formatting, and URL normalization', () => {
  assert.equal(escapeHtml('Tom & Jerry <2026>'), 'Tom &amp; Jerry &lt;2026&gt;');
  assert.equal(buildAbsoluteActionUrl('/?type=tv&id=101352'), 'https://moviex.sbs/?type=tv&id=101352');
  assert.equal(buildAbsoluteActionUrl('https://moviex.sbs/?movie=1'), 'https://moviex.sbs/?movie=1');

  const caption = formatReleasePosterCaption({
    title: '🎬 Spider-Man & Venom <3>',
    body: 'A'.repeat(1200),
  });
  assert.ok(caption.length <= 1024);
  assert.match(caption, /^<b>🎬 Spider-Man &amp; Venom &lt;3&gt;<\/b>/);
  assert.match(caption, /MovieVerify Release Alert/);
});

test('Telegram Poster Notifier: resolves poster URL with TMDB fallback when image_url missing/fallback', async () => {
  const direct = await resolveCampaignPosterUrl({
    image_url: 'https://image.tmdb.org/t/p/w500/abc.jpg',
  });
  assert.equal(direct, 'https://image.tmdb.org/t/p/w500/abc.jpg');

  const tmdbFallback = await resolveCampaignPosterUrl(
    {
      image_url: 'https://movieverify.vercel.app/og-fallback.jpg',
      target_criteria: { tmdb_id: '555', media_type: 'tv' },
    },
    async (id, type) => {
      assert.equal(id, '555');
      assert.equal(type, 'tv');
      return { posterUrl: 'https://image.tmdb.org/t/p/w500/fallback_poster.jpg' };
    }
  );
  assert.equal(tmdbFallback, 'https://image.tmdb.org/t/p/w500/fallback_poster.jpg');
});

test('Telegram Poster Notifier: sends photo, falls back cleanly, and auto-unsubscribes 403 blocked users', async () => {
  const photoCalls = [];
  const msgCalls = [];
  const blockedUpdates = [];

  const mockSupabase = {
    from: (table) => {
      assert.equal(table, 'telegram_subscribers');
      return {
        update: (payload) => ({
          eq: async (_col, chatId) => {
            blockedUpdates.push({ chatId, payload });
            return { error: null };
          },
        }),
      };
    },
  };

  const botHealthy = {
    sendPhoto: async (chatId, photo, opts) => photoCalls.push({ chatId, photo, opts }),
    sendMessage: async (chatId, text, opts) => msgCalls.push({ chatId, text, opts }),
  };

  const res1 = await sendCampaignPosterToChat({
    bot: botHealthy,
    supabase: mockSupabase,
    chatId: 12345,
    caption: '<b>Test Movie</b>',
    posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
    actionUrl: 'https://moviex.sbs/?type=movie&id=1',
    showMuteButton: true,
  });
  assert.deepEqual(res1, { ok: true, usedPhoto: true });
  assert.equal(photoCalls.length, 1);
  assert.equal(photoCalls[0].opts.reply_markup.inline_keyboard.length, 2);

  // Fallback to sendMessage if external poster fails to download (400)
  const botBadImage = {
    sendPhoto: async () => {
      throw Object.assign(new Error('400 Bad Request: failed to get HTTP URL content'), { code: 400 });
    },
    sendMessage: async (chatId, text, opts) => msgCalls.push({ chatId, text, opts }),
  };
  const res2 = await sendCampaignPosterToChat({
    bot: botBadImage,
    supabase: mockSupabase,
    chatId: 12345,
    caption: '<b>Test Movie</b>',
    posterUrl: 'https://broken.example/img.jpg',
    actionUrl: 'https://moviex.sbs/?type=movie&id=1',
  });
  assert.deepEqual(res2, { ok: true, usedPhoto: false });
  assert.equal(msgCalls.length, 1);

  // 403 blocked marks telegram_subscribers row unsubscribed
  const botBlocked = {
    sendPhoto: async () => {
      const err = new Error('ETELEGRAM: 403 Forbidden: bot was blocked by the user');
      err.response = { statusCode: 403, body: { description: 'Forbidden: bot was blocked by the user' } };
      throw err;
    },
  };
  const res3 = await sendCampaignPosterToChat({
    bot: botBlocked,
    supabase: mockSupabase,
    chatId: 987654321,
    caption: '<b>Test</b>',
    posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
    actionUrl: 'https://moviex.sbs/',
  });
  assert.equal(res3.ok, false);
  assert.equal(blockedUpdates.length, 1);
  assert.equal(blockedUpdates[0].chatId, 987654321);
  assert.equal(blockedUpdates[0].payload.is_subscribed, false);
});

test('Telegram Poster Notifier: syncPendingTelegramReleaseAlerts deduplicates campaigns, skips email, and posts posters', async () => {
  const claimedIds = [];
  const updatedDispatches = [];
  const sentPhotos = [];

  const mockCampaigns = [
    {
      id: 'camp-email-ignore',
      title: 'Today Releases Digest',
      body: 'Email',
      category: 'movie_release',
      action_url: 'https://moviex.sbs',
      image_url: null,
      target_criteria: { channel: 'email' },
      status: 'completed',
      sent_at: new Date().toISOString(),
    },
    {
      id: 'camp-already-sent',
      title: 'Already Sent Movie',
      body: 'Already posted',
      category: 'movie_release',
      action_url: '/?type=movie&id=10',
      image_url: 'https://image.tmdb.org/t/p/w500/old.jpg',
      target_criteria: { type: 'all', movie_id: '10' },
      status: 'completed',
      sent_at: new Date().toISOString(),
    },
    {
      id: 'camp-new-release',
      title: '🔥 Panchayat — Season 5 Out Now!',
      body: 'Watch now!',
      category: 'content_update',
      action_url: '/?type=tv&id=101352',
      image_url: 'https://image.tmdb.org/t/p/w500/panchayat.jpg',
      target_criteria: { type: 'all', movie_id: '101352', media_type: 'tv' },
      status: 'completed',
      sent_at: new Date().toISOString(),
    },
  ];

  const mockSupabase = {
    from: (table) => {
      if (table === 'notification_campaigns') {
        return {
          select: () => ({
            in: () => ({
              in: () => ({
                gte: () => ({
                  order: () => ({
                    limit: async () => ({ data: mockCampaigns, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'telegram_campaign_dispatches') {
        return {
          select: () => ({
            in: async () => ({ data: [{ campaign_id: 'camp-already-sent' }], error: null }),
          }),
          insert: async (row) => {
            claimedIds.push(row.campaign_id);
            return { error: null };
          },
          update: (payload) => ({
            eq: async () => {
              updatedDispatches.push(payload);
              return { error: null };
            },
          }),
        };
      }
      if (table === 'telegram_subscribers') {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                limit: async () => ({ data: [{ chat_id: 222222 }, { chat_id: 7882831502 }], error: null }),
              }),
            }),
          }),
        };
      }
      return {};
    },
  };

  const mockBot = {
    sendPhoto: async (chatId, photo, opts) => {
      sentPhotos.push({ chatId, photo, caption: opts.caption });
    },
    sendMessage: async () => {},
  };

  const result = await syncPendingTelegramReleaseAlerts({
    supabase: mockSupabase,
    bot: mockBot,
    adminIds: [7882831502],
    extraChannelIds: ['@movieverify_channel'],
    delayMs: 0,
  });

  assert.equal(result.campaignsProcessed, 1);
  assert.equal(result.totalSent, 3); // @movieverify_channel + admin 7882831502 (deduped) + subscriber 222222
  assert.deepEqual(claimedIds, ['camp-new-release']);
  assert.equal(sentPhotos.length, 3);
  assert.equal(sentPhotos[0].photo, 'https://image.tmdb.org/t/p/w500/panchayat.jpg');
  assert.equal(updatedDispatches[0].sent_count, 3);

  // Also test subscriber upsert preserving opt-out unless forced
  let touchedChat = false;
  const subSupabase = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: { chat_id: 55 }, error: null }),
        }),
      }),
      update: (payload) => ({
        eq: async () => {
          touchedChat = payload.is_subscribed === undefined;
          return { error: null };
        },
      }),
    }),
  };
  await upsertTelegramSubscriber({
    supabase: subSupabase,
    msg: { chat: { id: 55, type: 'private' }, from: { first_name: 'Ali' } },
  });
  assert.equal(touchedChat, true);

  // Target deduplication preserves admin + channel + subscriber cleanly
  const targets = await getTargetTelegramChatIds({
    supabase: null,
    adminIds: [7882831502],
    extraChannelIds: ['7882831502', '@channel_a'],
  });
  assert.equal(targets.length, 2);

  // Migration invariants check
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/20261206190000_telegram_poster_subscribers.sql'),
    'utf8'
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.telegram_subscribers/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.telegram_campaign_dispatches/);
  assert.match(sql, /public\.notifications_is_admin\(\)/);
});

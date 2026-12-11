import { useState, useEffect } from 'react';
import { supabase } from '../data/supabaseClient';
import staticDownloadLinks from '../data/downloadLinks';
import { movies as localMovies } from '../data/movies';

const API_URL = (typeof window !== 'undefined' && window.location.origin)
  ? ''
  : (import.meta.env.VITE_API_URL || 'https://movieverify-backend.onrender.com');
const BASE_URL = `${API_URL}/api/tmdb`;
// Direct high-speed TMDB CDN for maximum global edge caching without proxy lag
export const IMG_BASE = 'https://image.tmdb.org/t/p';

// Crisp, zero-latency vector placeholder for movies without TMDB posters (guarantees no grey boxes)
export const DEFAULT_POSTER = "data:image/svg+xml;charset=UTF-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20300%20450%22%20width%3D%22300%22%20height%3D%22450%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22g%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%220%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%25%22%20stop-color%3D%22%23262626%22%2F%3E%3Cstop%20offset%3D%22100%25%22%20stop-color%3D%22%23141414%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20width%3D%22300%22%20height%3D%22450%22%20fill%3D%22url(%23g)%22%2F%3E%3Crect%20x%3D%2218%22%20y%3D%2218%22%20width%3D%22264%22%20height%3D%22414%22%20rx%3D%2212%22%20fill%3D%22none%22%20stroke%3D%22%23383838%22%20stroke-width%3D%222%22%20stroke-dasharray%3D%226%2C6%22%2F%3E%3Ccircle%20cx%3D%22150%22%20cy%3D%22190%22%20r%3D%2246%22%20fill%3D%22%23E50914%22%20fill-opacity%3D%220.15%22%2F%3E%3Ccircle%20cx%3D%22150%22%20cy%3D%22190%22%20r%3D%2234%22%20fill%3D%22none%22%20stroke%3D%22%23E50914%22%20stroke-width%3D%223%22%2F%3E%3Ccircle%20cx%3D%22150%22%20cy%3D%22190%22%20r%3D%2212%22%20fill%3D%22%23E50914%22%2F%3E%3Ccircle%20cx%3D%22150%22%20cy%3D%22165%22%20r%3D%225%22%20fill%3D%22%23fff%22%2F%3E%3Ccircle%20cx%3D%22175%22%20cy%3D%22190%22%20r%3D%225%22%20fill%3D%22%23fff%22%2F%3E%3Ccircle%20cx%3D%22150%22%20cy%3D%22215%22%20r%3D%225%22%20fill%3D%22%23fff%22%2F%3E%3Ccircle%20cx%3D%22125%22%20cy%3D%22190%22%20r%3D%225%22%20fill%3D%22%23fff%22%2F%3E%3Ctext%20x%3D%22150%22%20y%3D%22275%22%20text-anchor%3D%22middle%22%20fill%3D%22%23FFFFFF%22%20font-family%3D%22system-ui%2C%20sans-serif%22%20font-size%3D%2218%22%20font-weight%3D%22800%22%20letter-spacing%3D%222%22%3EMOVIEX%3C%2Ftext%3E%3Ctext%20x%3D%22150%22%20y%3D%22300%22%20text-anchor%3D%22middle%22%20fill%3D%22%23888888%22%20font-family%3D%22system-ui%2C%20sans-serif%22%20font-size%3D%2212%22%20font-weight%3D%22500%22%3EPOSTER%20PENDING%3C%2Ftext%3E%3C%2Fsvg%3E";

const GENRE_MAP = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime",
  99: "Documentary", 18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History",
  27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance", 878: "Science Fiction",
  10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western",
  10759: "Action & Adventure", 10762: "Kids", 10763: "News", 10764: "Reality",
  10765: "Sci-Fi & Fantasy", 10766: "Soap", 10767: "Talk", 10768: "War & Politics"
};

const headers = {
  'Content-Type': 'application/json',
  ...(import.meta.env.VITE_TMDB_TOKEN ? { Authorization: `Bearer ${import.meta.env.VITE_TMDB_TOKEN}` } : {})
};



export const activeLinks = { ...staticDownloadLinks };

export const getMediaTypeFromId = (id) => {
  const parsedId = parseInt(String(id).split('-')[0], 10);
  if (isNaN(parsedId) || parsedId <= 0) return null;

  const idStr = String(id || '');
  const hasTvSuffix = idStr.includes('-tv');
  const hasMovieSuffix = idStr.includes('-movie');
  if (hasTvSuffix && hasMovieSuffix) return null;
  if (hasTvSuffix) return 'tv';
  if (hasMovieSuffix) return 'movie';

  // Check download-link keys: if both TV and Movie entries exist for one ID, treat as ambiguous
  const hasTvLink = !!(activeLinks && activeLinks[`${parsedId}-tv`]);
  const hasMovieLink = !!(activeLinks && activeLinks[`${parsedId}-movie`]);
  if (hasTvLink && hasMovieLink) {
    return null;
  }
  if (hasTvLink) return 'tv';
  if (hasMovieLink) return 'movie';

  const localMatch = localMovies.find(m => String(m.id) === String(parsedId) || String(m.id) === `${parsedId}-tv` || String(m.id) === `${parsedId}-movie`);
  if (localMatch) {
    if (localMatch.mediaType === 'tv' || localMatch.mediaType === 'movie') return localMatch.mediaType;
    if (localMatch.media_type === 'tv' || localMatch.media_type === 'movie') return localMatch.media_type;
    if (localMatch.seasons && Array.isArray(localMatch.seasons) && localMatch.seasons.length > 0) return 'tv';
    if (localMatch.genre && (
      localMatch.genre.toLowerCase().includes('web series') ||
      localMatch.genre.toLowerCase().includes('tv series')
    )) {
      return 'tv';
    }
    // Fail-closed: untyped local catalog records return null (no implicit fallback)
    return null;
  }

  return null;
};

const tmdbCache = new Map();
let supabaseCachePromise = null;
let supabaseCacheData = null;

// Helper to merge local download links with priority
export const getDownloadLinks = (movieId, movieTitle) => {
  if (activeLinks[movieId]) {
    return activeLinks[movieId];
  }
  if (activeLinks[`${movieId}-movie`]) {
    return activeLinks[`${movieId}-movie`];
  }
  if (activeLinks[`${movieId}-tv`]) {
    return activeLinks[`${movieId}-tv`];
  }

  const localMatch = localMovies.find(
    (m) => String(m.id) === String(movieId) || (m.title && movieTitle && m.title.toLowerCase() === movieTitle.toLowerCase())
  );
  if (localMatch) {
    return {
      download480p: localMatch.download480p || null,
      download720p: localMatch.download720p || null,
      download1080p: localMatch.download1080p || null,
      seasons: localMatch.seasons || null
    };
  }

  return {
    download480p: null,
    download720p: null,
    download1080p: null
  };
};

export const formatMovie = (m) => {
  const id = m.id;
  const title = m.title || m.name || 'Untitled';

  const cleanImgPath = (p) => {
    if (!p || typeof p !== 'string') return '';
    return '/' + p.replace(/^\/+/, '');
  };

  const posterPath = cleanImgPath(m.poster_path);
  const backdropPath = cleanImgPath(m.backdrop_path);

  const rawPoster = posterPath
    ? `${IMG_BASE}/w500${posterPath}`
    : (m.poster || null);

  const rawBackdrop = backdropPath
    ? `${IMG_BASE}/w1280${backdropPath}`
    : (m.backdrop || (posterPath ? `${IMG_BASE}/w780${posterPath}` : null));

  // High-reliability poster fallback chain: poster_path -> m.poster -> backdrop -> DEFAULT_POSTER
  const poster = rawPoster || (backdropPath ? `${IMG_BASE}/w500${backdropPath}` : null) || rawBackdrop || DEFAULT_POSTER;

  const original_poster = posterPath
    ? `${IMG_BASE}/w780${posterPath}`
    : (m.poster || poster);

  const backdrop = rawBackdrop || (rawPoster ? `${IMG_BASE}/w1280${posterPath}` : null) || null;

  const original_backdrop = backdropPath
    ? `${IMG_BASE}/original${backdropPath}`
    : (m.backdrop || (posterPath ? `${IMG_BASE}/original${posterPath}` : backdrop));

  const year =
    m.release_date?.slice(0, 4) ||
    m.first_air_date?.slice(0, 4) ||
    'N/A';

  const language = m.original_language
    ? m.original_language.toUpperCase()
    : 'N/A';

  const quality = '1080p';

  let genre = '';
  if (Array.isArray(m.genres)) {
    genre = m.genres.map(g => g.name || g).filter(Boolean).join(', ');
  } else if (Array.isArray(m.genre_names)) {
    genre = m.genre_names.join(', ');
  } else if (Array.isArray(m.genre_ids)) {
    genre = m.genre_ids.map(id => GENRE_MAP[id]).filter(Boolean).join(', ');
  } else if (typeof m.genre === 'string') {
    genre = m.genre;
  }

  const rating =
    typeof m.vote_average === 'number'
      ? m.vote_average.toFixed(1)
      : 'N/A';
  const links = getDownloadLinks(id, title);

  const description = links.description || m.overview || '';

  const resolvedMediaType = (
    m.media_type ||
    m.mediaType ||
    (String(id).includes('-tv') ? 'tv' : null) ||
    (String(id).includes('-movie') ? 'movie' : null) ||
    (m.first_air_date ? 'tv' : null) ||
    (m.release_date ? 'movie' : null) ||
    getMediaTypeFromId(id) ||
    null
  );

  return {
    id,
    title,
    poster,
    original_poster,
    backdrop,
    original_backdrop,
    year,
    language,
    quality,
    genre,
    rating,
    description,
    trailerUrl: null,
    download480p: links.download480p || null,
    download720p: links.download720p || null,
    download1080p: links.download1080p || null,
    seasons: links.seasons || null,
    featured: false,
    trending: false,
    latest: false,
    mediaType: resolvedMediaType
  };
};

const prioritizeDownloads = (list) => {
  return list.sort((a, b) => {
    const aHas = !!(a.download480p || a.download720p || a.download1080p || a.seasons);
    const bHas = !!(b.download480p || b.download720p || b.download1080p || b.seasons);
    if (aHas && !bHas) return -1;
    if (!aHas && bHas) return 1;
    return 0;
  });
};

// In-memory feed promise & cache to deduplicate concurrent requests across hooks
let homeFeedPromise = null;
let inMemoryFeed = null;

export const fetchHomeFeed = async () => {
  if (inMemoryFeed) return inMemoryFeed;
  if (homeFeedPromise) return homeFeedPromise;

  homeFeedPromise = (async () => {
    // 1. Try localStorage / sessionStorage cache first (4h TTL)
    try {
      let stored = null;
      if (typeof localStorage !== 'undefined') {
        stored = localStorage.getItem('movieverify_home_feed_v1');
      }
      if (!stored && typeof sessionStorage !== 'undefined') {
        stored = sessionStorage.getItem('movieverify_home_feed_v1');
      }
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && parsed.data && (Date.now() - parsed.timestamp < 14400000)) {
          inMemoryFeed = parsed.data;
          return parsed.data;
        }
      }
    } catch {}

    // 2. Fetch single consolidated home feed (with 4.5s resilience timeout for slow networks)
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 4500) : null;

      let res = await fetch('/api/home-feed', controller ? { signal: controller.signal } : {}).catch(() => null);
      if (!res || !res.ok) {
        res = await fetch(`${API_URL}/api/home-feed`, controller ? { signal: controller.signal } : {}).catch(() => null);
      }
      if (timeoutId) clearTimeout(timeoutId);

      if (res && res.ok) {
        const feed = await res.json();
        if (feed && (feed.trending || feed.popular)) {
          inMemoryFeed = feed;
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('movieverify_home_feed_v1', JSON.stringify({
                timestamp: Date.now(),
                data: feed
              }));
            }
          } catch {}
          try {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.setItem('movieverify_home_feed_v1', JSON.stringify({
                timestamp: Date.now(),
                data: feed
              }));
            }
          } catch {}
          return feed;
        }
      }
    } catch (e) {
      console.warn('Bundled home-feed fetch failed or timed out, will fallback gracefully:', e);
    }
    return null;
  })();

  const result = await homeFeedPromise;
  homeFeedPromise = null;
  return result;
};

// Reusable fetch helper
const fetchTMDB = async (endpoint) => {
  const cacheKey = `tmdb_cache_${endpoint}`;

  if (tmdbCache.has(endpoint)) {
    return tmdbCache.get(endpoint);
  }

  try {
    if (typeof sessionStorage !== 'undefined') {
      const sessionCached = sessionStorage.getItem(cacheKey);
      if (sessionCached) {
        const data = JSON.parse(sessionCached);
        tmdbCache.set(endpoint, data);
        return data;
      }
    }
  } catch (e) {
    console.error('sessionStorage read failed', e);
  }

  const reqHeaders = {
    'Content-Type': 'application/json'
  };
  const token = import.meta.env?.VITE_TMDB_TOKEN;
  if (token) {
    reqHeaders['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch(`${BASE_URL}${endpoint}`, {
    headers: reqHeaders
  });

  if (!response.ok) {
    if (response.status === 404) {
      console.warn(`TMDB ID not found at ${endpoint}, skipping`);
      return null;
    }
    throw new Error(`TMDB request failed with status: ${response.status}`);
  }

  const data = await response.json();
  tmdbCache.set(endpoint, data);

  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(cacheKey, JSON.stringify(data));
    }
  } catch (e) {
    console.warn('sessionStorage set failed (quota exceeded?)', e);
  }

  return data;
};

const fetchMetadataForIds = async (ids, alreadyFetchedList) => {
  const results = [];
  const idsToFetch = [];

  for (const idStr of ids) {
    const parsedId = parseInt(idStr.split('-')[0], 10);
    if (isNaN(parsedId)) continue;

    const existing = alreadyFetchedList.find(m => String(m.id) === String(parsedId))
      || localMovies.find(m => String(m.id) === String(parsedId));

    if (existing) {
      results.push(existing.quality ? existing : formatMovie(existing));
    } else {
      idsToFetch.push(idStr);
    }
  }

  // Batch fetch real metadata from TMDB for IDs not in the initial feed
  // to ensure verified posters, backdrops, real movie titles, and ratings
  if (idsToFetch.length > 0) {
    const batchPromises = idsToFetch.map(async (idStr) => {
      const parsedId = parseInt(idStr.split('-')[0], 10);
      const mediaType = idStr.includes('-tv')
        ? 'tv'
        : (idStr.includes('-movie')
          ? 'movie'
          : (getMediaTypeFromId(parsedId) || 'movie'));

      try {
        const item = await fetchTMDB(`/${mediaType}/${parsedId}`);
        if (item) {
          item.media_type = mediaType;
          return formatMovie(item);
        }
      } catch (e) {
        console.warn(`Failed to fetch metadata for TMDB ID: ${parsedId} (${mediaType})`, e?.message);
      }

      // Safe local fallback if TMDB request fails
      const link = activeLinks[idStr] || activeLinks[parsedId];
      if (link) {
        return formatMovie({
          id: parsedId,
          title: link.title || `Movie ${parsedId}`,
          overview: link.description || '',
          media_type: mediaType
        });
      }
      return null;
    });

    const batchResults = await Promise.all(batchPromises);
    results.push(...batchResults.filter(Boolean));
  }

  return results;
};

const getInitialTMDBData = () => {
  let stored = null;
  try {
    if (typeof localStorage !== 'undefined') {
      stored = localStorage.getItem('movieverify_home_feed_v1');
    }
  } catch {}
  if (!stored) {
    try {
      if (typeof sessionStorage !== 'undefined') {
        stored = sessionStorage.getItem('movieverify_home_feed_v1');
      }
    } catch {}
  }

  if (stored) {
    try {
      const parsed = JSON.parse(stored);
      if (parsed && parsed.data && (Date.now() - parsed.timestamp < 14400000)) {
        const feed = parsed.data;
        const trendingList = (feed.trending || []).map(item => {
          const mType = item.media_type || (item.first_air_date ? 'tv' : (item.release_date ? 'movie' : getMediaTypeFromId(item.id)));
          return formatMovie({ ...item, media_type: mType });
        });
        const popularList = (feed.popular || []).map(item => formatMovie({ ...item, media_type: 'movie' }));
        const bollywoodList = (feed.bollywood || []).map(item => formatMovie({ ...item, media_type: 'movie' }));
        const southIndianList = (feed.southIndian || []).map(item => formatMovie({ ...item, media_type: 'movie' }));
        const webSeriesList = (feed.webSeries || []).map(item => formatMovie({ ...item, media_type: 'tv' }));

        const allItems = [...trendingList, ...popularList, ...bollywoodList];
        const seenIds = new Set();
        const featuredList = [];
        allItems.forEach(m => {
          if (m.backdrop && m.description && !seenIds.has(String(m.id))) {
            seenIds.add(String(m.id));
            featuredList.push(m);
          }
        });
        featuredList.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));

        if (trendingList.length > 0 || featuredList.length > 0) {
          return {
            data: {
              trending: trendingList,
              popular: popularList,
              bollywood: bollywoodList,
              southIndian: southIndianList,
              webSeries: webSeriesList,
              featured: featuredList.slice(0, 8),
              downloadAvailable: [],
              pakTurkishDramas: []
            },
            isLoading: false
          };
        }
      }
    } catch {}
  }
  return {
    data: {
      trending: [],
      popular: [],
      bollywood: [],
      southIndian: [],
      webSeries: [],
      featured: [],
      downloadAvailable: [],
      pakTurkishDramas: []
    },
    isLoading: true
  };
};

// Fetch latest & currently trending Pakistani & Turkish dramas from TMDB with automatic time-based rotation
export const fetchTrendingPakTurkishDramas = async () => {
  try {
    const now = new Date();
    const formatYMD = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const today = formatYMD(now);
    const sixMonthsAgo = formatYMD(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 180));

    const slot = Math.floor(Date.now() / (6 * 60 * 60 * 1000)); // Rotates every 6 hours
    const page = (slot % 2) + 1;

    const [pkRes, trRes] = await Promise.all([
      fetchTMDB(
        `/discover/tv?with_origin_country=PK&air_date.gte=${sixMonthsAgo}&air_date.lte=${today}&without_genres=10763,10764,10767&sort_by=popularity.desc&page=${page}`
      ),
      fetchTMDB(
        `/discover/tv?with_origin_country=TR&air_date.gte=${sixMonthsAgo}&air_date.lte=${today}&without_genres=10763,10764,10767&sort_by=popularity.desc&page=${page}`
      )
    ]);

    const pkList = (pkRes?.results || [])
      .filter((item) => item.poster_path)
      .map((item) => formatMovie({ ...item, media_type: 'tv' }));
    const trList = (trRes?.results || [])
      .filter((item) => item.poster_path)
      .map((item) => formatMovie({ ...item, media_type: 'tv' }));

    // Interleave Pakistani and Turkish dramas so both appear prominently
    const merged = [];
    const seen = new Set();
    const maxLen = Math.max(pkList.length, trList.length);
    for (let i = 0; i < maxLen; i++) {
      if (pkList[i] && !seen.has(pkList[i].id)) {
        seen.add(pkList[i].id);
        merged.push(pkList[i]);
      }
      if (trList[i] && !seen.has(trList[i].id)) {
        seen.add(trList[i].id);
        merged.push(trList[i]);
      }
    }

    return prioritizeDownloads(merged);
  } catch {
    return [];
  }
};

export const useTMDB = () => {
  const initial = getInitialTMDBData();
  const [data, setData] = useState(initial.data);
  const [isLoading, setIsLoading] = useState(initial.isLoading);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;

    const fetchAllData = async () => {
      try {
        setIsLoading(true);

        try {
          if (!supabaseCachePromise && !supabaseCacheData) {
            supabaseCachePromise = supabase.from('download_links').select('*');
          }

          const { data: dbData, error: dbErr } = supabaseCacheData
            ? { data: supabaseCacheData, error: null }
            : await supabaseCachePromise;

          if (!dbErr && dbData) {
            supabaseCacheData = dbData;
            dbData.forEach(row => {
              activeLinks[row.id] = {
                download480p: row.download480p || null,
                download720p: row.download720p || null,
                download1080p: row.download1080p || null,
                description: row.description || null,
                seasons: row.seasons || null
              };
            });
          }
        } catch {
          // Gracefully relying on static local download links
        }

        let trendingRaw = [];
        let popularRaw = [];
        let bollywoodRaw = [];
        let teluguRaw = [];
        let tamilRaw = [];
        let kannadaRaw = [];
        let malayalamRaw = [];
        let webSeriesRaw = [];

        const feed = await fetchHomeFeed();
        if (feed) {
          trendingRaw = feed.trending || [];
          popularRaw = feed.popular || [];
          bollywoodRaw = feed.bollywood || [];
          teluguRaw = feed.telugu || [];
          tamilRaw = feed.tamil || [];
          kannadaRaw = feed.kannada || [];
          malayalamRaw = feed.malayalam || [];
          webSeriesRaw = feed.webSeries || [];
        } else {
          const [
            trendingRes,
            popularRes,
            bollywoodRes,
            teluguRes,
            tamilRes,
            kannadaRes,
            malayalamRes,
            webSeriesRes
          ] = await Promise.all([
            fetchTMDB('/trending/all/week'),
            fetchTMDB('/movie/popular?language=en-US&page=1'),
            fetchTMDB('/discover/movie?with_original_language=hi&sort_by=popularity.desc&page=1'),
            fetchTMDB('/discover/movie?with_original_language=te&sort_by=popularity.desc&page=1'),
            fetchTMDB('/discover/movie?with_original_language=ta&sort_by=popularity.desc&page=1'),
            fetchTMDB('/discover/movie?with_original_language=kn&sort_by=popularity.desc&page=1'),
            fetchTMDB('/discover/movie?with_original_language=ml&sort_by=popularity.desc&page=1'),
            fetchTMDB('/tv/popular?language=en-US&page=1')
          ]);
          trendingRaw = trendingRes?.results || [];
          popularRaw = popularRes?.results || [];
          bollywoodRaw = bollywoodRes?.results || [];
          teluguRaw = teluguRes?.results || [];
          tamilRaw = tamilRes?.results || [];
          kannadaRaw = kannadaRes?.results || [];
          malayalamRaw = malayalamRes?.results || [];
          webSeriesRaw = webSeriesRes?.results || [];
        }

        const trendingList = trendingRaw.map(item => {
          const mType = item.media_type || (item.first_air_date ? 'tv' : (item.release_date ? 'movie' : getMediaTypeFromId(item.id)));
          return formatMovie({ ...item, media_type: mType });
        });
        const popularList = popularRaw.map(item => formatMovie({ ...item, media_type: 'movie' }));
        const bollywoodList = bollywoodRaw.map(item => formatMovie({ ...item, media_type: 'movie' }));

        const mergedSouth = [
          ...teluguRaw,
          ...tamilRaw,
          ...kannadaRaw,
          ...malayalamRaw
        ];

        const uniqueSouthMap = new Map();
        mergedSouth.forEach(item => {
          uniqueSouthMap.set(item.id, item);
        });

        const southIndianList = Array.from(uniqueSouthMap.values())
          .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
          .map(item => formatMovie({ ...item, media_type: 'movie' }));

        const webSeriesList = webSeriesRaw.map(item => formatMovie({ ...item, media_type: 'tv' }));

        const allFetchedSoFar = [
          ...trendingList,
          ...popularList,
          ...bollywoodList,
          ...southIndianList,
          ...webSeriesList
        ];

        // Deduplicate and filter master pool of all categories for Hero Section
        const uniqueHeroPool = [];
        const seenHeroIds = new Set();
        allFetchedSoFar.forEach(m => {
          if (m.backdrop && m.description) {
            const key = String(m.id);
            if (!seenHeroIds.has(key)) {
              seenHeroIds.add(key);
              uniqueHeroPool.push(m);
            }
          }
        });

        // Consistent featured sorting: prioritize highest popularity to eliminate hero flickers
        const featuredList = uniqueHeroPool
          .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
          .slice(0, 8);

        // Resolve Download Available Movies (combines activeLinks keys + local movies with links)
        const downloadAvailableIds = Object.keys(activeLinks).filter(id => {
          const links = activeLinks[id];
          return !!(links.download480p || links.download720p || links.download1080p || links.seasons);
        });

        // Also add any local movies from movies.js that have download links to the fetch list
        localMovies.forEach(m => {
          const hasLocalLink = !!(m.download480p || m.download720p || m.download1080p || m.seasons);
          if (hasLocalLink && !downloadAvailableIds.some(id => String(id) === String(m.id) || String(id).startsWith(String(m.id) + '-'))) {
            const mType = (
              m.mediaType ||
              m.media_type ||
              (String(m.id).includes('-tv') ? 'tv' : null) ||
              (String(m.id).includes('-movie') ? 'movie' : null) ||
              (m.seasons && m.seasons.length > 0 ? 'tv' : null) ||
              (m.first_air_date ? 'tv' : null) ||
              (m.genre && (m.genre.toLowerCase().includes('web series') || m.genre.toLowerCase().includes('tv series')) ? 'tv' : null) ||
              getMediaTypeFromId(m.id) ||
              (m.release_date ? 'movie' : null) ||
              null
            );
            if (mType) {
              downloadAvailableIds.push(`${m.id}-${mType}`);
            }
          }
        });

        // Unblock UI immediately by setting the core lists
        if (active) {
          setData((prev) => ({
            ...prev,
            trending: prioritizeDownloads(trendingList),
            popular: prioritizeDownloads(popularList),
            bollywood: prioritizeDownloads(bollywoodList),
            southIndian: prioritizeDownloads(southIndianList),
            webSeries: prioritizeDownloads(webSeriesList),
            featured: prioritizeDownloads(featuredList),
            downloadAvailable: []
          }));
          setIsLoading(false);
        }

        // Load Trending Pakistani & Turkish Dramas in background (non-blocking)
        fetchTrendingPakTurkishDramas().then((dramas) => {
          if (active && dramas.length > 0) {
            setData((prev) => ({ ...prev, pakTurkishDramas: dramas }));
          }
        });

        const resolvedList = await fetchMetadataForIds(downloadAvailableIds, allFetchedSoFar);

        // Inject the download links for the local movies that were just fetched
        localMovies.forEach(m => {
          const hasLocalLink = !!(m.download480p || m.download720p || m.download1080p || m.seasons);
          if (hasLocalLink) {
            const mType = m.mediaType || (m.seasons && m.seasons.length > 0 ? 'tv' : null) || getMediaTypeFromId(m.id);
            const fetchedItem = resolvedList.find(r => String(r.id) === String(m.id) && (!mType || r.mediaType === mType));
            if (fetchedItem) {
              fetchedItem.download480p = m.download480p || fetchedItem.download480p;
              fetchedItem.download720p = m.download720p || fetchedItem.download720p;
              fetchedItem.download1080p = m.download1080p || fetchedItem.download1080p;
              fetchedItem.seasons = m.seasons || fetchedItem.seasons;
              if (mType) {
                fetchedItem.mediaType = mType;
              }
            }
          }
        });

        // Deduplicate resolvedList by id
        const deduplicatedDownloads = [];
        const seenIds = new Set();
        resolvedList.forEach(movie => {
          const key = String(movie.id);
          if (!seenIds.has(key)) {
            seenIds.add(key);
            deduplicatedDownloads.push(movie);
          }
        });

        if (active) {
          setData(prev => ({
            ...prev,
            downloadAvailable: deduplicatedDownloads
          }));
          setError(null);
        }
      } catch (err) {
        console.error('Error fetching TMDB data:', err);
        if (active) {
          setError('Unable to load movie data. Please try again.');
        }
      } finally {
        if (active) {
          setIsLoading(false);
        }
      }
    };

    fetchAllData();

    // Auto-refresh Pakistani & Turkish dramas periodically so trending/top picks stay fresh
    const dramaRefreshTimer = setInterval(() => {
      fetchTrendingPakTurkishDramas().then((dramas) => {
        if (active && dramas.length > 0) {
          setData((prev) => ({ ...prev, pakTurkishDramas: dramas }));
        }
      });
    }, 30 * 60 * 1000);

    return () => {
      active = false;
      clearInterval(dramaRefreshTimer);
    };
  }, []);

  return { ...data, isLoading, error };
};

// Search Helper with debugging logs
export const searchTMDB = async (query) => {
  if (!query?.trim()) return [];

  const url =
    `${BASE_URL}/search/multi?query=${encodeURIComponent(query.trim())}` +
    `&language=en-US&page=1&include_adult=false`;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers
    });

    if (!res.ok) {
      const errorText = await res.text();
      console.warn('TMDB Search Warning:', res.status, errorText);
      return [];
    }

    const data = await res.json();

    if (!Array.isArray(data.results)) {
      return [];
    }

    const results = data.results
      .filter(item =>
        item.media_type === 'movie' ||
        item.media_type === 'tv'
      )
      .map(item => {
        const mType = item.media_type || (item.first_air_date ? 'tv' : (item.release_date ? 'movie' : null));
        return formatMovie({
          ...item,
          media_type: mType
        });
      });

    return prioritizeDownloads(results);

  } catch (error) {
    console.error('TMDB search request failed:', error);
    // Graceful catalog fallback if TMDB network fails
    const q = query.toLowerCase().trim();
    const localMatches = localMovies.filter(m =>
      (m.title && m.title.toLowerCase().includes(q)) ||
      (m.description && m.description.toLowerCase().includes(q)) ||
      (m.genre && m.genre.toLowerCase().includes(q))
    ).map(formatMovie);
    return prioritizeDownloads(localMatches);
  }
};

// Details Fetch Helper
export const fetchTMDBDetails = async (id, mediaType) => {
  const parsedId = parseInt(String(id).split('-')[0], 10);
  if (isNaN(parsedId) || parsedId <= 0) {
    return {
      runtime: null,
      cast: 'Placeholder Actor 1, Placeholder Actor 2',
      trailerUrl: '',
      images: [],
      backdrops: [],
      similarMovies: []
    };
  }

  // Accept only explicitly verified 'movie' or 'tv', or attempt trusted ID/catalog resolution
  let resolvedType = null;
  if (mediaType === 'tv' || mediaType === 'movie') {
    resolvedType = mediaType;
  } else {
    const fromId = getMediaTypeFromId(id);
    if (fromId === 'tv' || fromId === 'movie') {
      resolvedType = fromId;
    }
  }

  // If still ambiguous, return safe empty details without making a speculative TMDB request
  if (!resolvedType) {
    return {
      runtime: null,
      cast: 'Placeholder Actor 1, Placeholder Actor 2',
      trailerUrl: '',
      images: [],
      backdrops: [],
      similarMovies: []
    };
  }

  try {
    const endpoint = `/${resolvedType}/${parsedId}?append_to_response=credits,videos,images,recommendations,similar&include_video_language=en,hi,te,ta,ml,null&include_image_language=en,hi,null`;

    const res = await fetchTMDB(endpoint);
    if (!res) {
      return {
        runtime: null,
        cast: 'Placeholder Actor 1, Placeholder Actor 2',
        trailerUrl: '',
        images: [],
        backdrops: [],
        similarMovies: []
      };
    }

    let trailerUrl = '';
    if (res.videos && res.videos.results && res.videos.results.length > 0) {
      const youtubeVideos = res.videos.results.filter(v => v.site === 'YouTube');
      if (youtubeVideos.length > 0) {
        const isSongOrMusic = (v) =>
          /\b(song|songs|lyrical|jukebox|audio|soundtrack|music\s*video|ost|bgm|theme\s*music)\b/i.test(v?.name || '') ||
          v?.type === 'Soundtrack';
        const cleanVideos = youtubeVideos.filter(v => !isSongOrMusic(v));
        const pool = cleanVideos.length > 0 ? cleanVideos : youtubeVideos;

        const pickByLangAndType = (lang, type) =>
          pool.find(v => (!lang || v.iso_639_1 === lang) && (!type || v.type === type));

        const trailer =
          pickByLangAndType('hi', 'Trailer') ||
          pickByLangAndType('en', 'Trailer') ||
          pickByLangAndType(null, 'Trailer') ||
          pickByLangAndType('hi', 'Teaser') ||
          pickByLangAndType('en', 'Teaser') ||
          pickByLangAndType(null, 'Teaser') ||
          pickByLangAndType('hi') ||
          pickByLangAndType('en') ||
          pool[0];
        trailerUrl = `https://www.youtube.com/watch?v=${trailer.key}`;
      }
    }

    const castList = (res.credits && res.credits.cast && res.credits.cast.length > 0)
      ? res.credits.cast.slice(0, 5).map(c => c.name).join(', ')
      : 'Placeholder Actor 1, Placeholder Actor 2';

    // Extract top 2-4 gallery images (high-res backdrops first, fallback to poster)
    const rawBackdrops = (res.images && Array.isArray(res.images.backdrops)) ? res.images.backdrops : [];
    const galleryImages = [];
    if (res.backdrop_path) {
      galleryImages.push(`${IMG_BASE}/w1280${res.backdrop_path}`);
    }
    for (const b of rawBackdrops) {
      if (!b || !b.file_path) continue;
      const fullUrl = `${IMG_BASE}/w1280${b.file_path}`;
      if (!galleryImages.includes(fullUrl)) {
        galleryImages.push(fullUrl);
      }
      if (galleryImages.length >= 4) break;
    }
    // If fewer than 2 backdrops exist, fallback to poster photo
    if (galleryImages.length < 2 && res.poster_path) {
      const posterUrl = `${IMG_BASE}/w780${res.poster_path}`;
      if (!galleryImages.includes(posterUrl)) {
        galleryImages.push(posterUrl);
      }
    }

    // Extract genuine similar & recommended movies matching exact franchise, genre, and language
    const targetLang = (res.original_language || '').toLowerCase();
    const isRegional = targetLang && targetLang !== 'en';
    const genreIds = Array.isArray(res.genres) ? res.genres.map(g => g.id).filter(Boolean) : [];

    const directRecs = Array.isArray(res.recommendations?.results) ? res.recommendations.results : [];
    const directSimilar = Array.isArray(res.similar?.results) ? res.similar.results : [];

    let regionalDiscoverResults = [];
    if (isRegional && ['hi', 'te', 'ta', 'ml', 'kn', 'pa', 'bn', 'mr', 'ko', 'ja'].includes(targetLang)) {
      const sameLangInDirect = directRecs.filter(m => m.original_language === targetLang).length;
      if (sameLangInDirect < 4) {
        try {
          let discoverUrl = `/discover/${resolvedType}?with_original_language=${targetLang}&sort_by=vote_count.desc`;
          if (resolvedType === 'tv') {
            discoverUrl += `&without_genres=10766`; // exclude daily soaps
          }
          if (genreIds.length > 0) {
            const genreQuery = genreIds.slice(0, 2).join(',');
            discoverUrl += `&with_genres=${genreQuery}`;
          }
          const discoverRes = await fetchTMDB(discoverUrl);
          if (discoverRes && Array.isArray(discoverRes.results)) {
            regionalDiscoverResults = discoverRes.results;
          }
        } catch (discErr) {
          console.warn('Regional discover fetch fallback error:', discErr);
        }
      }
    }

    const seenIds = new Set([parsedId]);
    const seenTitles = new Set();
    const currentTitle = (res.title || res.name || '').toLowerCase().trim();
    if (currentTitle) seenTitles.add(currentTitle);

    const rankedCandidates = [];

    const addCandidate = (item) => {
      if (!item || !item.id || seenIds.has(item.id)) return;
      const title = (item.title || item.name || '').trim();
      if (!title) return;
      const normTitle = title.toLowerCase();
      if (seenTitles.has(normTitle)) return;
      if (!item.poster_path && !item.backdrop_path) return;
      seenIds.add(item.id);
      seenTitles.add(normTitle);
      rankedCandidates.push(item);
    };

    if (isRegional) {
      for (const m of directRecs) {
        if (m.original_language === targetLang) addCandidate(m);
      }
      for (const m of regionalDiscoverResults) {
        addCandidate(m);
      }
      for (const m of directSimilar) {
        if (m.original_language === targetLang) addCandidate(m);
      }
    }

    for (const m of directRecs) {
      addCandidate(m);
    }
    for (const m of directSimilar) {
      addCandidate(m);
    }

    const formattedSimilar = rankedCandidates.slice(0, 6).map((m) => {
      const formatted = formatMovie({
        ...m,
        media_type: m.media_type || resolvedType
      });
      return {
        ...formatted,
        mediaType: m.media_type || resolvedType,
        media_type: m.media_type || resolvedType
      };
    });

    return {
      runtime: res.runtime || (res.episode_run_time ? res.episode_run_time[0] : null),
      cast: castList,
      trailerUrl,
      title: res.title || res.name || null,
      overview: res.overview || null,
      backdrop: res.backdrop_path ? `${IMG_BASE}/w1280${res.backdrop_path}` : null,
      poster: res.poster_path ? `${IMG_BASE}/w780${res.poster_path}` : null,
      images: galleryImages,
      backdrops: galleryImages,
      similarMovies: formattedSimilar,
    };
  } catch (err) {
    console.error('Error fetching TMDB details:', err);
    return {
      runtime: null,
      cast: 'Placeholder Actor 1, Placeholder Actor 2',
      trailerUrl: '',
      title: null,
      overview: null,
      backdrop: null,
      poster: null,
      images: [],
      backdrops: [],
      similarMovies: []
    };
  }
};

// Fetch individual Movie or TV title by ID and media type for deep linking
export const fetchMovieOrTVById = async (id, requestedType = null) => {
  const parsedId = parseInt(String(id).split('-')[0], 10);
  if (isNaN(parsedId) || parsedId <= 0) return null;

  let primaryType = null;
  let secondaryType = null;

  if (requestedType === 'tv') {
    primaryType = 'tv';
    secondaryType = null;
  } else if (requestedType === 'movie') {
    primaryType = 'movie';
    secondaryType = null;
  } else {
    // Legacy link or un-typed link (e.g. ?movie=71446 or ?id=71446)
    const knownType = getMediaTypeFromId(parsedId);
    if (knownType === 'tv') {
      primaryType = 'tv';
      secondaryType = 'movie';
    } else if (knownType === 'movie') {
      primaryType = 'movie';
      secondaryType = 'tv';
    } else {
      primaryType = 'movie';
      secondaryType = 'tv';
    }
  }

  let item = null;
  let resolvedType = primaryType;

  try {
    item = await fetchTMDB(`/${primaryType}/${parsedId}`);
  } catch (e) {
    console.warn(`Failed to fetch /${primaryType}/${parsedId}:`, e.message);
  }

  if (!item && secondaryType) {
    try {
      item = await fetchTMDB(`/${secondaryType}/${parsedId}`);
      if (item) {
        resolvedType = secondaryType;
      }
    } catch (e) {
      console.warn(`Failed fallback fetch /${secondaryType}/${parsedId}:`, e.message);
    }
  }

  if (!item) {
    const localMatch = localMovies.find(m => {
      const cleanLocalId = String(m.id).split('-')[0];
      if (cleanLocalId !== String(parsedId)) return false;
      const isTv = m.mediaType === 'tv' || (m.seasons && m.seasons.length > 0) || (m.genre && (m.genre.toLowerCase().includes('web series') || m.genre.toLowerCase().includes('tv series')));
      const localType = m.mediaType || (isTv ? 'tv' : 'movie');
      if (requestedType && localType !== requestedType) return false;
      return true;
    });
    if (localMatch) {
      const isTv = localMatch.mediaType === 'tv' || (localMatch.seasons && localMatch.seasons.length > 0) || (localMatch.genre && (localMatch.genre.toLowerCase().includes('web series') || localMatch.genre.toLowerCase().includes('tv series')));
      const finalType = localMatch.mediaType || (isTv ? 'tv' : 'movie');
      return {
        ...localMatch,
        mediaType: finalType,
        media_type: finalType
      };
    }
    return null;
  }

  item.media_type = resolvedType;
  const formatted = formatMovie(item);
  return {
    ...formatted,
    mediaType: resolvedType,
    media_type: resolvedType
  };
};

// Curated resilient upcoming fallback releases if TMDB network fails
const FALLBACK_UPCOMING_RADAR = [
  {
    id: 1144947,
    title: 'Toxic: A Fairy Tale for Grown-ups',
    release_date: '2025-04-10',
    poster_path: '/g7n6Yk0d0uD3j2xGzV1qO1zW4rK.jpg',
    backdrop_path: '/8ZTVqvKDQ8emSGUEMjsS4yHAwrp.jpg',
    original_lang_code: 'kn',
    release_category: 'south_movie',
    industry_name: 'South Indian',
    resolved_media_type: 'movie',
    overview: 'An action-packed journey starring Yash directed by Geetu Mohandas.'
  },
  {
    id: 1184918,
    title: 'War 2',
    release_date: '2025-08-14',
    poster_path: '/x4GkUo292v1m1F8c983kI7eX.jpg',
    backdrop_path: '/4fLZUr1e65hKPPVw0R3PmKFKxj1.jpg',
    original_lang_code: 'hi',
    release_category: 'bollywood_movie',
    industry_name: 'Bollywood',
    resolved_media_type: 'movie',
    overview: 'The YRF Spy Universe returns with Major Kabir Dhaliwal and an epic showdown.'
  },
  {
    id: 1072790,
    title: 'Panchayat - Season 4',
    release_date: '2025-05-15',
    poster_path: '/7mGg23M7U3O8mJ1yNq7rO.jpg',
    backdrop_path: '/9gk7adHYeDvHkCSEqAvQNLV5Uge.jpg',
    original_lang_code: 'hi',
    release_category: 'hindi_series',
    industry_name: 'Hindi Web Series',
    resolved_media_type: 'tv',
    target_season: 4,
    season_name: 'Season 4',
    overview: 'Abhishek Tripathi navigates elections and Phulera politics in the much-awaited Season 4.'
  },
  {
    id: 8358,
    title: 'Avatar: Fire and Ash',
    release_date: '2025-12-19',
    poster_path: '/9gk7adHYeDvHkCSEqAvQNLV5Uge.jpg',
    backdrop_path: '/4fLZUr1e65hKPPVw0R3PmKFKxj1.jpg',
    original_lang_code: 'en',
    release_category: 'hollywood_movie',
    industry_name: 'Hollywood',
    resolved_media_type: 'movie',
    overview: 'Jake Sully and Neytiri encounter the Ash People, a volcanic clan of Na\'vi.'
  }
];

// Auto-Scanner: Fetch upcoming South, Bollywood, Hollywood movies, and Web Series releases from TMDB
export const fetchUpcomingReleases = async () => {
  const nowLocal = new Date();
  const formatLocalYMD = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = formatLocalYMD(nowLocal);
  const tomorrowLocal = formatLocalYMD(new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate() + 1));
  const ninetyDaysFromNow = formatLocalYMD(new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate() + 90));

  const queries = [
    // 1. South Indian Movies (Telugu, Tamil, Malayalam, Kannada)
    {
      category: 'south_movie',
      industry: 'South Indian',
      mediaType: 'movie',
      languages: ['te', 'ta', 'ml', 'kn'],
      region: 'IN',
      isTv: false,
    },
    // 2. Bollywood Movies (Hindi)
    {
      category: 'bollywood_movie',
      industry: 'Bollywood',
      mediaType: 'movie',
      languages: ['hi'],
      region: 'IN',
      isTv: false,
    },
    // 3. Hollywood Movies (English)
    {
      category: 'hollywood_movie',
      industry: 'Hollywood',
      mediaType: 'movie',
      languages: ['en'],
      region: 'US',
      isTv: false,
    },
    // 4. Hindi Web Series (Indian OTT)
    {
      category: 'hindi_series',
      industry: 'Hindi Web Series',
      mediaType: 'tv',
      languages: ['hi'],
      isTv: true,
    },
    // 5. Hollywood Web Series (Global OTT)
    {
      category: 'hollywood_series',
      industry: 'Hollywood Series',
      mediaType: 'tv',
      languages: ['en'],
      isTv: true,
    },
    // 6. Anime & Japanese Animation
    {
      category: 'anime',
      industry: 'Anime',
      mediaType: 'tv',
      languages: ['ja'],
      isTv: true,
    },
    // 7. Korean Dramas (K-Drama)
    {
      category: 'korean_drama',
      industry: 'K-Drama',
      mediaType: 'tv',
      languages: ['ko'],
      isTv: true,
    },
    // 8. South Indian Web Series
    {
      category: 'south_series',
      industry: 'South Series',
      mediaType: 'tv',
      languages: ['te', 'ta'],
      isTv: true,
    },
    // 9. Punjabi Movies (Pollywood)
    {
      category: 'punjabi_movie',
      industry: 'Pollywood',
      mediaType: 'movie',
      languages: ['pa'],
      region: 'IN',
      isTv: false,
    },
    // 10. Kids & Family Animated
    {
      category: 'animated_family',
      industry: 'Animation',
      mediaType: 'movie',
      languages: ['en'],
      withGenres: '16',
      isTv: false,
    },
    // 11. Turkish & Pakistani Dramas
    {
      category: 'turkish_pakistani_drama',
      industry: 'Turkish & Pakistani',
      mediaType: 'tv',
      languages: ['tr', 'ur'],
      isTv: true,
    },
    // 12. Documentaries & True Crime
    {
      category: 'documentary',
      industry: 'Documentary',
      mediaType: 'movie',
      languages: ['en'],
      withGenres: '99',
      isTv: false,
    },
  ];

  try {
    const promises = [];

    for (const q of queries) {
      for (const lang of q.languages) {
        promises.push(
          (async () => {
            try {
              let endpoint = '';
              const genreParam = q.withGenres ? `&with_genres=${q.withGenres}` : '';
              if (q.isTv) {
                // Use air_date to detect both brand new debuts and returning series seasons (e.g. Panchayat Season 5)
                endpoint = `/discover/tv?with_original_language=${lang}&air_date.gte=${today}&air_date.lte=${ninetyDaysFromNow}&without_genres=10766,10767,10763,10764${genreParam}&sort_by=popularity.desc&page=1`;
              } else {
                endpoint = `/discover/movie?with_original_language=${lang}${q.region ? `&region=${q.region}` : ''}&primary_release_date.gte=${today}&primary_release_date.lte=${ninetyDaysFromNow}${genreParam}&sort_by=popularity.desc&page=1`;
              }
              const data = await fetchTMDB(endpoint);
              if (data && Array.isArray(data.results)) {
                if (!q.isTv) {
                  return data.results.map((item) => ({
                    ...item,
                    original_lang_code: lang,
                    release_category: q.category,
                    industry_name: q.industry,
                    resolved_media_type: q.mediaType,
                  }));
                }

                // Resolve web series: returning seasons (e.g. Panchayat Season 5) + new series debuts while filtering daily soaps
                // Cap returning TV inspection to top 6 to prevent network storms
                const tvCandidates = data.results.slice(0, 6);
                const resolvedTvItems = await Promise.all(
                  tvCandidates.map(async (item) => {
                    // Case 1: Brand new web series premiering in the 90-day radar window
                    if (item.first_air_date && item.first_air_date >= today) {
                      return {
                        ...item,
                        original_lang_code: lang,
                        release_category: q.category,
                        industry_name: q.industry,
                        resolved_media_type: 'tv',
                        target_season: 1,
                        season_name: 'Season 1',
                        release_date: item.first_air_date,
                      };
                    }

                    // Case 2: Returning web series (e.g. Panchayat Season 5, Dhindora Season 2)
                    try {
                      const show = await fetchTMDB(`/tv/${item.id}`);
                      if (!show) return null;

                      // Filter daily TV soap operas and endless syndications (e.g. 1000+ daily soap episodes)
                      const isSoap =
                        (show.number_of_episodes && show.number_of_episodes > 150) ||
                        (show.next_episode_to_air && show.next_episode_to_air.episode_number > 50) ||
                        (Array.isArray(show.genres) && show.genres.some((g) => [10766, 10767, 10763, 10764].includes(g.id)));

                      if (isSoap) return null;

                      // Find the upcoming season premiering in the 90-day radar window
                      let upcomingSeason = null;
                      if (Array.isArray(show.seasons)) {
                        upcomingSeason = show.seasons.find(
                          (s) => s.season_number > 0 && s.air_date >= today && s.air_date <= ninetyDaysFromNow
                        );
                      }
                      if (
                        !upcomingSeason &&
                        show.next_episode_to_air &&
                        show.next_episode_to_air.air_date >= today &&
                        show.next_episode_to_air.air_date <= ninetyDaysFromNow
                      ) {
                        upcomingSeason = {
                          season_number: show.next_episode_to_air.season_number,
                          name: `Season ${show.next_episode_to_air.season_number}`,
                          air_date: show.next_episode_to_air.air_date,
                        };
                      }

                      if (!upcomingSeason) return null;

                      const seasonNum = upcomingSeason.season_number;
                      const seasonName = upcomingSeason.name || `Season ${seasonNum}`;
                      const baseName = item.name || item.title || show.name;
                      const formattedTitle = `${baseName} - ${seasonName}`;

                      return {
                        ...item,
                        id: item.id,
                        title: formattedTitle,
                        name: formattedTitle,
                        release_date: upcomingSeason.air_date,
                        first_air_date: upcomingSeason.air_date,
                        target_season: seasonNum,
                        season_name: seasonName,
                        poster_path: upcomingSeason.poster_path || item.poster_path || show.poster_path,
                        backdrop_path: item.backdrop_path || show.backdrop_path,
                        overview: upcomingSeason.overview || item.overview || show.overview,
                        original_lang_code: lang,
                        release_category: q.category,
                        industry_name: q.industry,
                        resolved_media_type: 'tv',
                      };
                    } catch (err) {
                      console.warn(`Returning TV resolution failed for ${item.id}:`, err.message);
                      return null;
                    }
                  })
                );

                return resolvedTvItems.filter(Boolean);
              }
            } catch (err) {
              console.warn(`TMDB fetch failed for ${q.category} [${lang}]:`, err.message);
            }
            return [];
          })()
        );
      }
    }

    // Targeted queries for Tomorrow's exact date so Tomorrow's Releases tab is always populated
    const mapLangMeta = (lang, isTvType) => {
      if (['te', 'ta', 'ml', 'kn'].includes(lang)) {
        return isTvType
          ? { category: 'south_series', industry: 'South Series' }
          : { category: 'south_movie', industry: 'South Indian' };
      }
      if (lang === 'hi') {
        return isTvType
          ? { category: 'hindi_series', industry: 'Hindi Web Series' }
          : { category: 'bollywood_movie', industry: 'Bollywood' };
      }
      if (lang === 'pa') return { category: 'punjabi_movie', industry: 'Pollywood' };
      if (lang === 'ko') return { category: 'korean_drama', industry: 'Korean Dramas' };
      if (lang === 'tr' || lang === 'ur') return { category: 'turkish_pakistani_drama', industry: 'Turkish & Pakistani' };
      if (lang === 'ja') return { category: 'anime_series', industry: 'Anime' };
      return isTvType
        ? { category: 'hollywood_series', industry: 'Hollywood Series' }
        : { category: 'hollywood_movie', industry: 'Hollywood' };
    };

    promises.push(
      (async () => {
        try {
          const res = await fetchTMDB(
            `/discover/movie?primary_release_date.gte=${tomorrowLocal}&primary_release_date.lte=${tomorrowLocal}&sort_by=popularity.desc&page=1`
          );
          return (res?.results || [])
            .filter((item) => item.poster_path)
            .slice(0, 12)
            .map((item) => {
              const lang = item.original_language || 'en';
              const meta = mapLangMeta(lang, false);
              return {
                ...item,
                release_date: item.release_date || tomorrowLocal,
                original_lang_code: lang,
                release_category: meta.category,
                industry_name: meta.industry,
                resolved_media_type: 'movie',
              };
            });
        } catch {
          return [];
        }
      })(),
      (async () => {
        try {
          const res = await fetchTMDB(
            `/discover/tv?first_air_date.gte=${tomorrowLocal}&first_air_date.lte=${tomorrowLocal}&without_genres=10766,10767,10763,10764&sort_by=popularity.desc&page=1`
          );
          return (res?.results || [])
            .filter((item) => item.poster_path)
            .slice(0, 12)
            .map((item) => {
              const lang = item.original_language || 'en';
              const meta = mapLangMeta(lang, true);
              return {
                ...item,
                release_date: item.first_air_date || tomorrowLocal,
                original_lang_code: lang,
                release_category: meta.category,
                industry_name: meta.industry,
                resolved_media_type: 'tv',
                target_season: 1,
                season_name: 'Season 1',
              };
            });
        } catch {
          return [];
        }
      })()
    );

    const settled = await Promise.allSettled(promises);
    const flat = settled
      .filter((r) => r.status === 'fulfilled' && Array.isArray(r.value))
      .flatMap((r) => r.value);
    const seen = new Set();
    const unique = [];

    for (const item of flat) {
      if (!item) continue;
      const relDate = item.release_date || item.first_air_date;
      const title = item.title || item.name;
      const uniqueKey = `${item.resolved_media_type}_${item.id}${item.target_season ? `_s${item.target_season}` : ''}`;

      if (item && item.id && !seen.has(uniqueKey) && title && relDate) {
        seen.add(uniqueKey);
        const formatted = formatMovie({
          ...item,
          media_type: item.resolved_media_type,
        });
        unique.push({
          ...item,
          ...formatted,
          id: item.id,
          target_season: item.target_season || 1,
          season_name: item.season_name || (item.target_season ? `Season ${item.target_season}` : null),
          title,
          name: title,
          release_date: relDate,
          first_air_date: relDate,
          original_lang_code: item.original_lang_code,
          release_category: item.release_category,
          industry_name: item.industry_name,
          media_type: item.resolved_media_type,
          mediaType: item.resolved_media_type,
          poster_path: item.poster_path || null,
          backdrop_path: item.backdrop_path || null,
          poster: formatted.poster || (item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null),
          backdrop: formatted.backdrop || (item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null),
          overview: item.overview || formatted.description || '',
          vote_average: item.vote_average ?? 0,
        });
      }
    }

    // If live queries returned zero (e.g. rate limit, offline), use resilient curated fallbacks
    if (unique.length === 0) {
      FALLBACK_UPCOMING_RADAR.forEach((fb) => {
        const formatted = formatMovie(fb);
        unique.push({
          ...fb,
          ...formatted,
          poster: formatted.poster,
          backdrop: formatted.backdrop,
          original_backdrop: formatted.original_backdrop
        });
      });
    }

    // Sort by release date ascending (nearest release first)
    return unique.sort((a, b) => new Date(a.release_date) - new Date(b.release_date));
  } catch (err) {
    console.error('fetchUpcomingReleases error:', err);
    return FALLBACK_UPCOMING_RADAR.map(fb => ({
      ...fb,
      ...formatMovie(fb)
    }));
  }
};

export const fetchUpcomingIndianMovies = fetchUpcomingReleases;

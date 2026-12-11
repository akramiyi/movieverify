import React, { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Download, Play, Plus, Check, Info, ChevronLeft, ChevronRight, Volume2, VolumeX } from 'lucide-react';
import { fetchTMDBDetails } from '../hooks/useTMDB';
import TrailerModal from './TrailerModal';
import { getHeroBackdropSources } from '../utils/imageOptimization';

const getMatchPercent = (rating) => {
  const num = parseFloat(rating);
  return isNaN(num) ? '98%' : `${Math.round(num * 10)}% Match`;
};

const getTitleClass = (title = '') => {
  const len = (title || '').length;
  if (len > 35) {
    return 'text-xl md:text-3xl lg:text-4xl';
  }
  if (len > 22) {
    return 'text-2xl md:text-4xl lg:text-5xl';
  }
  if (len > 12) {
    return 'text-3xl md:text-5xl lg:text-6xl';
  }
  return 'text-4xl md:text-6xl lg:text-7xl';
};

// Singleton loader for the official YouTube IFrame Player API
let ytApiPromise = null;
const loadYouTubeIframeAPI = () => {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve) => {
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevCallback === 'function') {
        try { prevCallback(); } catch {}
      }
      resolve(window.YT);
    };

    if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      document.head.appendChild(tag);
    }
  });
  return ytApiPromise;
};

// Clean YouTube video key extractor
const extractYouTubeKey = (urlOrKey) => {
  if (!urlOrKey || typeof urlOrKey !== 'string') return null;
  const trimmed = urlOrKey.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }
  const match = trimmed.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/);
  return match ? match[1] : null;
};

const FeaturedCarousel = ({
  movies,
  onPlayTrailer,
  onSelectMovie,
  myList = [],
  onToggleMyList = () => {},
}) => {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const [activeTrailerModal, setActiveTrailerModal] = useState(null);
  const [trailerKeys, setTrailerKeys] = useState({}); // Cache movie_id -> youtubeKey
  const [isMuted, setIsMuted] = useState(true);
  const [videoReady, setVideoReady] = useState(false);
  const [isHeroInView, setIsHeroInView] = useState(true);
  const [isTabVisible, setIsTabVisible] = useState(() =>
    typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true
  );

  const touchStartX = useRef(0);
  const touchEndX = useRef(0);
  const pauseTimeoutRef = useRef(null);
  const heroSectionRef = useRef(null);
  const playerContainerRef = useRef(null);
  const ytPlayerRef = useRef(null);
  const revealTimerRef = useRef(null);
  const isMutedRef = useRef(isMuted);
  const shouldPlayHeroRef = useRef(true);

  const shouldPlayHero = isHeroInView && isTabVisible && !activeTrailerModal;

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    shouldPlayHeroRef.current = shouldPlayHero;
    const player = ytPlayerRef.current;
    if (!player) return;
    try {
      if (shouldPlayHero) {
        player.playVideo?.();
      } else {
        if (revealTimerRef.current) {
          clearTimeout(revealTimerRef.current);
          revealTimerRef.current = null;
        }
        setVideoReady(false);
        player.pauseVideo?.();
      }
    } catch {}
  }, [shouldPlayHero]);

  // Pause hero trailer when scrolled off-screen, resume when scrolled back into view
  useEffect(() => {
    const node = heroSectionRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setIsHeroInView(entry.isIntersecting && entry.intersectionRatio >= 0.25);
      },
      { threshold: [0, 0.25, 0.5] }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Pause hero trailer when browser tab is hidden
  useEffect(() => {
    const onVisChange = () => {
      setIsTabVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => document.removeEventListener('visibilitychange', onVisChange);
  }, []);

  const totalMovies = movies && Array.isArray(movies) ? movies.length : 0;
  const safeIndex = totalMovies > 0 ? (currentIndex % totalMovies) : 0;
  const currentMovie = totalMovies > 0 ? movies[safeIndex] : null;

  const isInMyList = currentMovie
    ? myList.some((m) => String(m.id).split('-')[0] === String(currentMovie.id).split('-')[0])
    : false;

  // Safe pause with auto-resume on interaction
  const pauseTemporarily = useCallback((durationMs = 9000) => {
    setIsPaused(true);
    if (pauseTimeoutRef.current) {
      clearTimeout(pauseTimeoutRef.current);
    }
    pauseTimeoutRef.current = setTimeout(() => {
      setIsPaused(false);
    }, durationMs);
  }, []);

  useEffect(() => {
    return () => {
      if (pauseTimeoutRef.current) clearTimeout(pauseTimeoutRef.current);
    };
  }, []);

  // Reset video ready state on slide transition
  useEffect(() => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setVideoReady(false);
  }, [safeIndex]);

  // Mount official YouTube IFrame Player API instance for reliable mute/unmute & state control
  const currentTrailerKey = currentMovie?.id ? trailerKeys[String(currentMovie.id)] : null;

  useEffect(() => {
    if (!currentTrailerKey || !playerContainerRef.current) return;

    let isDisposed = false;
    const container = playerContainerRef.current;
    container.innerHTML = '';
    const mountEl = document.createElement('div');
    container.appendChild(mountEl);

    loadYouTubeIframeAPI().then((YT) => {
      if (isDisposed || !YT || typeof YT.Player !== 'function') return;

      try {
        const player = new YT.Player(mountEl, {
          videoId: currentTrailerKey,
          playerVars: {
            autoplay: 1,
            mute: 1,
            controls: 0,
            rel: 0,
            modestbranding: 1,
            iv_load_policy: 3,
            disablekb: 1,
            fs: 0,
            playsinline: 1,
            origin: typeof window !== 'undefined' ? window.location.origin : '',
          },
          events: {
            onReady: (e) => {
              if (isDisposed) return;
              try {
                const iframe = e.target.getIframe?.();
                if (iframe) {
                  iframe.setAttribute('tabindex', '-1');
                  iframe.setAttribute('aria-hidden', 'true');
                  const isSmallViewport = typeof window !== 'undefined' && window.innerWidth < 768;
                  iframe.style.position = 'absolute';
                  iframe.style.top = '50%';
                  iframe.style.left = '50%';
                  iframe.style.transform = 'translate(-50%, -50%)';
                  iframe.style.objectFit = 'cover';
                  iframe.style.width = isSmallViewport ? 'max(100%, 64vh)' : 'max(100%, 152vh)';
                  iframe.style.height = 'max(100%, 56.25vw)';
                  iframe.style.minWidth = '100%';
                  iframe.style.minHeight = '100%';
                  iframe.style.pointerEvents = 'none';
                  iframe.style.border = 'none';
                }
              } catch {}

              // Keep muted until videoReady becomes true so sound never plays over the poster
              e.target.mute?.();
              if (shouldPlayHeroRef.current) {
                e.target.playVideo?.();
              } else {
                e.target.pauseVideo?.();
              }
            },
            onStateChange: (e) => {
              if (isDisposed) return;
              const state = e.data;
              if (state === 1) {
                if (!shouldPlayHeroRef.current) {
                  e.target.pauseVideo?.();
                  return;
                }
                if (!revealTimerRef.current) {
                  revealTimerRef.current = setTimeout(() => {
                    revealTimerRef.current = null;
                    if (shouldPlayHeroRef.current) {
                      setVideoReady(true);
                      if (!isMutedRef.current) {
                        try {
                          e.target.unMute?.();
                          e.target.setVolume?.(100);
                        } catch {}
                      }
                    }
                  }, 3500);
                }
              } else if (state === 2) {
                if (revealTimerRef.current) {
                  clearTimeout(revealTimerRef.current);
                  revealTimerRef.current = null;
                }
                setVideoReady(false);
                if (shouldPlayHeroRef.current) {
                  e.target.playVideo?.();
                }
              } else if (state === 0) {
                if (revealTimerRef.current) {
                  clearTimeout(revealTimerRef.current);
                  revealTimerRef.current = null;
                }
                setVideoReady(false);
                if (totalMoviesRef.current > 1) {
                  handleNextRef.current?.();
                } else {
                  e.target.seekTo?.(0, true);
                  e.target.playVideo?.();
                }
              }
            },
            onError: () => {
              if (isDisposed) return;
              const movieId = currentMovie?.id ? String(currentMovie.id) : null;
              if (movieId) {
                setTrailerKeys((prev) => ({ ...prev, [movieId]: null }));
              }
            },
          },
        });
        ytPlayerRef.current = player;
      } catch {}
    });

    return () => {
      isDisposed = true;
      if (revealTimerRef.current) {
        clearTimeout(revealTimerRef.current);
        revealTimerRef.current = null;
      }
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {}
        ytPlayerRef.current = null;
      }
      container.innerHTML = '';
    };
  }, [safeIndex, currentTrailerKey]);

  // Sync mute/unmute only when video is actually visible (never play audio over poster)
  useEffect(() => {
    const player = ytPlayerRef.current;
    if (!player) return;
    try {
      if (isMuted || !videoReady) {
        player.mute?.();
      } else {
        player.unMute?.();
        player.setVolume?.(100);
      }
    } catch {}
  }, [isMuted, videoReady]);

  // Keep index within bounds
  useEffect(() => {
    if (totalMovies > 0 && currentIndex >= totalMovies) {
      setCurrentIndex(0);
    }
  }, [totalMovies, currentIndex]);

  // Tab visibility wakeup
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        setIsPaused(false);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  // Fetch YouTube trailer dynamically from TMDB or object
  useEffect(() => {
    if (!currentMovie || !currentMovie.id) return;

    const movieId = String(currentMovie.id);
    if (trailerKeys[movieId] !== undefined) return;

    let isCancelled = false;
    const loadTrailer = async () => {
      try {
        if (currentMovie.trailerUrl && currentMovie.trailerUrl !== '#') {
          const directKey = extractYouTubeKey(currentMovie.trailerUrl);
          if (directKey) {
            if (!isCancelled) {
              setTrailerKeys((prev) => ({ ...prev, [movieId]: directKey }));
            }
            return;
          }
        }

        const details = await fetchTMDBDetails(currentMovie.id, currentMovie.mediaType || currentMovie.media_type);
        if (isCancelled) return;

        const resolvedKey = extractYouTubeKey(details?.trailerUrl);
        setTrailerKeys((prev) => ({ ...prev, [movieId]: resolvedKey || null }));
      } catch {
        if (!isCancelled) {
          setTrailerKeys((prev) => ({ ...prev, [movieId]: null }));
        }
      }
    };

    loadTrailer();
    return () => {
      isCancelled = true;
    };
  }, [currentMovie?.id, currentMovie?.trailerUrl, currentMovie?.mediaType, trailerKeys]);

  // Preload next slide's backdrop
  useEffect(() => {
    if (totalMovies <= 1) return;
    const nextIdx = (safeIndex + 1) % totalMovies;
    const nextItem = movies[nextIdx];
    if (nextItem) {
      const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
      const sources = getHeroBackdropSources(nextItem);
      const targetSrc = isMobile ? sources.mobile : sources.desktop;
      if (targetSrc) {
        const img = new Image();
        img.src = targetSrc;
      }
    }
  }, [safeIndex, totalMovies, movies]);

  const handleNext = useCallback(() => {
    if (totalMovies <= 1) return;
    setCurrentIndex((prev) => (prev + 1) % totalMovies);
  }, [totalMovies]);

  const handleNextRef = useRef(handleNext);
  const totalMoviesRef = useRef(totalMovies);
  useEffect(() => {
    handleNextRef.current = handleNext;
    totalMoviesRef.current = totalMovies;
  }, [handleNext, totalMovies]);

  const handlePrev = useCallback(() => {
    if (totalMovies <= 1) return;
    setCurrentIndex((prev) => (prev - 1 + totalMovies) % totalMovies);
  }, [totalMovies]);

  // Smart auto-rotation: if a trailer is available, wait for the full trailer to finish (state === 0)
  // before switching slides; otherwise switch after 10 seconds on the backdrop.
  useEffect(() => {
    if (totalMovies <= 1 || isPaused || currentTrailerKey) return;
    const timer = setTimeout(() => {
      handleNext();
    }, 10000);
    return () => clearTimeout(timer);
  }, [totalMovies, isPaused, currentTrailerKey, safeIndex, handleNext]);

  // Mobile swipe gestures
  const handleTouchStart = (e) => {
    if (!e.touches || !e.touches[0]) return;
    touchStartX.current = e.touches[0].clientX;
    touchEndX.current = e.touches[0].clientX;
    pauseTemporarily(7000);
  };

  const handleTouchMove = (e) => {
    if (!e.touches || !e.touches[0]) return;
    touchEndX.current = e.touches[0].clientX;
  };

  const handleTouchEnd = () => {
    if (touchStartX.current && touchEndX.current) {
      const diff = touchStartX.current - touchEndX.current;
      if (Math.abs(diff) > 50) {
        if (diff > 0) handleNext();
        else handlePrev();
      }
    }
    pauseTemporarily(5000);
    touchStartX.current = 0;
    touchEndX.current = 0;
  };

  if (!currentMovie) return null;

  const heroSources = getHeroBackdropSources(currentMovie);

  const isTvSeries = Boolean(
    currentMovie.mediaType === 'tv' ||
    currentMovie.media_type === 'tv' ||
    currentMovie.isTv ||
    (currentMovie.genre && currentMovie.genre.toLowerCase().includes('series')) ||
    (currentMovie.seasons && currentMovie.seasons.length > 0)
  );

  const backdropImageUrl = heroSources.desktop || heroSources.mobile || currentMovie.backdrop || currentMovie.poster;

  return (
    <div
      ref={heroSectionRef}
      className="relative w-full h-[46vh] min-h-[340px] sm:h-[65vh] md:h-[85vh] md:min-h-[600px] overflow-hidden bg-black select-none group"
      onMouseEnter={() => pauseTemporarily(12000)}
      onMouseLeave={() => {
        if (pauseTimeoutRef.current) clearTimeout(pauseTimeoutRef.current);
        setIsPaused(false);
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {/* 1. CINEMATIC FULL-SCREEN VIDEO & BACKDROP CONTAINER (PRIME VIDEO STYLE) */}
      <AnimatePresence mode="sync" initial={false}>
        <motion.div
          key={`hero-slide-${safeIndex}-${currentMovie.id || currentMovie.title}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 1.0, ease: 'easeInOut' }}
          className="absolute inset-0 w-full h-full overflow-hidden pointer-events-none select-none"
        >
          {/* Base Layer: High-Res Backdrop Image with Subtle Ken Burns Zoom (hidden/faded when video is playing) */}
          <motion.img
            src={backdropImageUrl}
            alt=""
            aria-hidden="true"
            loading="eager"
            fetchpriority="high"
            decoding="async"
            initial={{ scale: 1.0 }}
            animate={{ scale: currentTrailerKey && videoReady ? 1.0 : 1.05 }}
            transition={{ duration: 10, ease: 'easeOut' }}
            className={`absolute inset-0 w-full h-full object-cover object-center transform-gpu transition-opacity duration-1000 ${
              currentTrailerKey && videoReady ? 'opacity-0' : 'opacity-100'
            }`}
          />

          {/* Video Layer: Full-screen looping YouTube background scene (mobile + desktop edge-to-edge) */}
          {currentTrailerKey && (
            <div className="absolute inset-0 w-full h-full overflow-hidden pointer-events-none select-none z-0">
              <div
                ref={playerContainerRef}
                className={`absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full h-full object-cover pointer-events-none select-none transition-opacity duration-1000 transform-gpu ${
                  videoReady ? 'opacity-100' : 'opacity-0'
                }`}
              />

              {/* Completely transparent click-eater shield covering the video area to block any accidental taps/pauses */}
              <div 
                className="absolute inset-0 w-full h-full pointer-events-auto bg-transparent z-[1]" 
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
              />
            </div>
          )}

          {/* 4. EXACT AMAZON PRIME VIDEO GRADIENT OVERLAYS */}
          {/* Smooth top gradient so video/poster blends cleanly into the top Navbar without a harsh cut */}
          <div className="absolute top-0 inset-x-0 h-24 sm:h-28 bg-gradient-to-b from-[#141414] via-[#141414]/60 to-transparent z-[5] pointer-events-none" />

          {/* Strong left-to-right gradient overlay so text is readable even over bright scenes */}
          <div className="absolute inset-0 z-[5] pointer-events-none bg-gradient-to-r from-black via-black/60 to-transparent" />

          {/* Cinematic bottom gradient fading seamlessly into catalog rows */}
          <div className="absolute bottom-0 inset-x-0 h-36 sm:h-40 bg-gradient-to-t from-[#141414] via-[#141414]/90 to-transparent z-[5] pointer-events-none" />
        </motion.div>
      </AnimatePresence>

      {/* 2. FOREGROUND CONTENT & PRIME VIDEO ACTION BUTTONS */}
      <div className="relative z-10 w-full h-full px-4 sm:px-8 md:px-14 lg:px-16 flex flex-col justify-end pb-7 sm:pb-12 md:pb-16">
        <AnimatePresence mode="wait">
          <motion.div
            key={`hero-meta-${safeIndex}-${currentMovie.id}`}
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
            className={`max-w-xl md:max-w-2xl transition-all duration-700 ${
              currentTrailerKey && videoReady ? 'space-y-2 sm:space-y-2.5' : 'space-y-3 sm:space-y-4'
            }`}
          >
            {/* Movie Title */}
            <h1
              className={`font-black text-white uppercase tracking-tight leading-[1.05] ${getTitleClass(currentMovie.title)} drop-shadow-[0_4px_16px_rgba(0,0,0,0.95)]`}
            >
              {currentMovie.title}
            </h1>

            {/* Metadata Badges (Match %, Year, Quality, Genre - smoothly hides during trailer playback) */}
            <div
              className={`flex items-center gap-2.5 sm:gap-3 text-xs sm:text-sm font-semibold text-gray-200 flex-wrap drop-shadow-md transition-all duration-700 ease-out overflow-hidden ${
                currentTrailerKey && videoReady
                  ? 'opacity-0 max-h-0 !mt-0 pointer-events-none'
                  : 'opacity-100 max-h-12'
              }`}
            >
              <span className="text-[#46d369] font-bold">{getMatchPercent(currentMovie.rating)}</span>
              <span>{currentMovie.year || '2026'}</span>
              <span className="border border-white/40 px-1.5 py-0.5 rounded text-[11px] font-bold bg-white/10 backdrop-blur-xs">
                {currentMovie.quality || '1080p'}
              </span>
              <span className="text-gray-300">{(currentMovie.genre || 'Action').split(',')[0]}</span>
            </div>

            {/* Description (smoothly hides when trailer starts playing so video is unobstructed) */}
            <p
              className={`text-gray-200 text-xs sm:text-sm md:text-base line-clamp-2 sm:line-clamp-3 font-normal leading-relaxed text-shadow max-w-xl drop-shadow-lg transition-all duration-700 ease-out overflow-hidden ${
                currentTrailerKey && videoReady
                  ? 'opacity-0 max-h-0 !mt-0 pointer-events-none'
                  : 'opacity-100 max-h-24'
              }`}
            >
              {currentMovie.description || 'Watch now with high-speed verified stream and download options.'}
            </p>

            {/* 3. PRIME VIDEO STYLE ACTION BUTTONS */}
            <div className="flex items-center gap-2 sm:gap-3 pt-1 sm:pt-4 flex-nowrap">
              {/* Primary Button: Watch Now / Download */}
              <button
                type="button"
                onClick={() => {
                  if (onPlayTrailer) onPlayTrailer(currentMovie);
                  else if (onSelectMovie) onSelectMovie(currentMovie);
                }}
                className="px-4 py-2 sm:px-7 sm:py-3 bg-white hover:bg-white/90 text-black font-extrabold rounded-md transition-all flex items-center gap-1.5 sm:gap-2 text-xs sm:text-base active:scale-95 shadow-2xl cursor-pointer shrink-0"
              >
                <Download className="w-4 h-4 sm:w-5 sm:h-5 stroke-[2.5]" />
                <span>Download</span>
              </button>

              {/* Secondary Button: Trailer Modal Trigger */}
              <button
                type="button"
                onClick={async () => {
                  if (currentTrailerKey) {
                    setActiveTrailerModal({
                      url: `https://www.youtube.com/watch?v=${currentTrailerKey}`,
                      title: currentMovie.title,
                    });
                  } else if (currentMovie.trailerUrl && currentMovie.trailerUrl !== '#') {
                    setActiveTrailerModal({ url: currentMovie.trailerUrl, title: currentMovie.title });
                  } else {
                    const res = await fetchTMDBDetails(currentMovie.id, currentMovie.mediaType);
                    if (res?.trailerUrl) {
                      setActiveTrailerModal({ url: res.trailerUrl, title: currentMovie.title });
                    } else {
                      alert('Trailer not available for this title.');
                    }
                  }
                }}
                className="px-3.5 py-2 sm:px-6 sm:py-3 bg-white/20 hover:bg-white/30 text-white font-bold rounded-md transition-all flex items-center gap-1.5 sm:gap-2 text-xs sm:text-base backdrop-blur-md active:scale-95 cursor-pointer border border-white/10 shrink-0"
              >
                <Play className="w-4 h-4 sm:w-5 sm:h-5 fill-current" />
                <span>Trailer</span>
              </button>

              {/* Add to List Icon Button (+) */}
              <button
                type="button"
                onClick={() => onToggleMyList(currentMovie)}
                className={`w-9 h-9 sm:w-11 sm:h-11 rounded-full flex items-center justify-center transition-all border cursor-pointer active:scale-90 shadow-lg shrink-0 ${
                  isInMyList
                    ? 'bg-[#00A8E1] border-[#00A8E1] text-black'
                    : 'bg-black/40 hover:bg-black/60 border-white/30 text-white hover:border-white'
                }`}
                title={isInMyList ? 'Remove from Watchlist' : 'Add to Watchlist'}
                aria-label={isInMyList ? 'Remove from Watchlist' : 'Add to Watchlist'}
              >
                {isInMyList ? (
                  <Check className="w-4 h-4 sm:w-5 sm:h-5 stroke-[2.5]" />
                ) : (
                  <Plus className="w-4 h-4 sm:w-5 sm:h-5 stroke-[2.5]" />
                )}
              </button>

              {/* Info Icon Button (i) */}
              <button
                type="button"
                onClick={() => {
                  if (onSelectMovie) onSelectMovie(currentMovie);
                  else if (onPlayTrailer) onPlayTrailer(currentMovie);
                }}
                className="w-9 h-9 sm:w-11 sm:h-11 rounded-full bg-black/40 hover:bg-black/60 border border-white/30 hover:border-white text-white flex items-center justify-center transition-all cursor-pointer active:scale-90 shadow-lg shrink-0"
                title="More Details"
                aria-label="More Details"
              >
                <Info className="w-4 h-4 sm:w-5 sm:h-5" />
              </button>
            </div>
          </motion.div>
        </AnimatePresence>
      </div>

      {/* Prime Video Style Sound Toggle in Right Corner */}
      {currentTrailerKey && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            const nextMuted = !isMuted;
            setIsMuted(nextMuted);
            const player = ytPlayerRef.current;
            if (player) {
              try {
                if (nextMuted || !videoReady) {
                  player.mute?.();
                } else {
                  player.unMute?.();
                  player.setVolume?.(100);
                  player.playVideo?.();
                }
              } catch {}
            }
          }}
          className="flex absolute top-20 right-3 sm:top-28 sm:right-8 md:right-12 z-30 w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-black/60 hover:bg-black/85 border border-white/30 hover:border-white text-white items-center justify-center transition-all duration-300 cursor-pointer active:scale-90 shadow-2xl backdrop-blur-md group/vol"
          title={isMuted ? 'Unmute background trailer' : 'Mute background trailer'}
          aria-label="Toggle background trailer audio"
        >
          {isMuted ? (
            <VolumeX className="w-5 h-5 sm:w-6 sm:h-6 text-gray-200 group-hover/vol:text-white" />
          ) : (
            <Volume2 className="w-5 h-5 sm:w-6 sm:h-6 text-[#00A8E1]" />
          )}
        </button>
      )}

      {/* Hero Slide Indicator Pills (Bottom Right) */}
      {totalMovies > 1 && (
        <div className="absolute bottom-4 sm:bottom-6 right-4 sm:right-8 md:right-12 z-30 flex items-center gap-1.5 sm:gap-2">
          {movies.slice(0, 8).map((_, idx) => (
            <button
              key={`dot-${idx}`}
              onClick={() => {
                setCurrentIndex(idx);
                pauseTemporarily(9000);
              }}
              className={`transition-all duration-300 rounded-full cursor-pointer ${
                safeIndex === idx
                  ? 'w-7 sm:w-9 h-1.5 bg-[#00A8E1] shadow-[0_0_12px_rgba(0,168,225,0.8)]'
                  : 'w-2 h-1.5 bg-white/30 hover:bg-white/70'
              }`}
              title={`Go to slide ${idx + 1}`}
              aria-label={`Go to slide ${idx + 1}`}
            />
          ))}
        </div>
      )}

      {/* Desktop Previous / Next Navigation Arrows */}
      {totalMovies > 1 && (
        <>
          <button
            type="button"
            onClick={() => {
              handlePrev();
              pauseTemporarily(9000);
            }}
            className="hidden md:flex absolute left-4 top-1/2 -translate-y-1/2 z-30 w-11 h-11 items-center justify-center rounded-full bg-black/50 hover:bg-black/80 text-white/80 hover:text-white backdrop-blur-md border border-white/10 opacity-0 group-hover:opacity-100 transition-all duration-300 active:scale-90 cursor-pointer shadow-2xl"
            title="Previous Featured Title"
            aria-label="Previous Featured Title"
          >
            <ChevronLeft className="w-6 h-6" />
          </button>
          <button
            type="button"
            onClick={() => {
              handleNext();
              pauseTemporarily(9000);
            }}
            className="hidden md:flex absolute right-4 top-1/2 -translate-y-1/2 z-30 w-11 h-11 items-center justify-center rounded-full bg-black/50 hover:bg-black/80 text-white/80 hover:text-white backdrop-blur-md border border-white/10 opacity-0 group-hover:opacity-100 transition-all duration-300 active:scale-90 cursor-pointer shadow-2xl"
            title="Next Featured Title"
            aria-label="Next Featured Title"
          >
            <ChevronRight className="w-6 h-6" />
          </button>
        </>
      )}

      {/* Full-Screen Cinema Trailer Modal */}
      <TrailerModal
        isOpen={Boolean(activeTrailerModal)}
        onClose={() => setActiveTrailerModal(null)}
        trailerUrl={activeTrailerModal?.url}
        movieTitle={activeTrailerModal?.title}
      />
    </div>
  );
};

export default FeaturedCarousel;

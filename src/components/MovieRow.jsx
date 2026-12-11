import React, { useState, useRef, useEffect } from 'react';
import MovieCard from './MovieCard';
import SkeletonCard from './SkeletonCard';

const MovieRow = ({ title, movies, onMovieClick, isLoading, myList, onToggleMyList, onSeeAll, priority = false }) => {
  const [isPaused, setIsPaused] = useState(false);
  const [multiplier, setMultiplier] = useState(2);
  const rowRef = useRef(null);
  const [hasEnteredView, setHasEnteredView] = useState(priority);
  const [isInView, setIsInView] = useState(priority);

  // Performance: Lazy-load row assets & pause off-screen marquees
  useEffect(() => {
    if (!rowRef.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setHasEnteredView(true);
        }
        setIsInView(entry.isIntersecting);
      },
      { root: null, rootMargin: '350px 0px 350px 0px', threshold: 0 }
    );
    observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!movies || movies.length === 0) return;
    const updateMultiplier = () => {
      const cardWidth = 240; // Approx max width of MovieCard
      const singleSetWidth = movies.length * cardWidth;
      const viewportWidth = window.innerWidth;
      
      // To loop seamlessly with translateX(-50%), the container must shift by an integer number of sets.
      // Therefore, the multiplier must be EVEN.
      // And 50% of the container (minSets) must be >= viewport width so it doesn't show empty space.
      const minSets = Math.max(1, Math.ceil(viewportWidth / singleSetWidth));
      setMultiplier(Math.min(2, minSets * 2));
    };
    
    updateMultiplier();
    window.addEventListener('resize', updateMultiplier);
    return () => window.removeEventListener('resize', updateMultiplier);
  }, [movies]);

  if (!isLoading && (!movies || movies.length === 0)) return null;

  const marqueeMovies = movies && movies.length > 0 
    ? Array.from({ length: multiplier }).flatMap(() => movies)
    : [];

  const isContinueBrowsing = typeof title === 'string' && title.toLowerCase().includes('continue');

  // Constant, calm marquee pacing:
  // The animation translates -50%, which equals (multiplier / 2) * movies.length * 240px.
  // For small lists (especially 'Continue Browsing' with 1-4 items), the old `movies.length * 6.5s`
  // formula caused posters to whiz past at 150+ px/sec.
  // We now calculate duration from actual pixel shift at a calm, readable speed (~18-24 px/sec).
  const cardPixelWidth = 240;
  const shiftDistancePx = Math.max(1, ((multiplier || 2) / 2) * (movies?.length || 1) * cardPixelWidth);
  const targetPxPerSec = isContinueBrowsing ? 18 : 24;
  const computedSeconds = Math.max(isContinueBrowsing ? 75 : 60, Math.round(shiftDistancePx / targetPxPerSec));
  const scrollDuration = `${computedSeconds}s`;

  return (
    <div ref={rowRef} className="movie-row-container space-y-1 md:space-y-2 mb-3 md:mb-5 overflow-visible">
      <div className="flex items-center justify-between px-4 md:px-12">
        <h2 className="whitespace-nowrap cursor-pointer text-sm font-semibold text-[#e5e5e5] transition duration-200 hover:text-white md:text-2xl">
          {title}
        </h2>
        {!isLoading && movies && movies.length > 0 && onSeeAll && (
          <button 
            onClick={() => onSeeAll(title, movies)}
            className="text-xs md:text-sm font-semibold text-gray-400 hover:text-[#E50914] transition duration-300 flex items-center gap-1 focus:outline-none"
          >
            See All <span className="text-[10px] md:text-xs">▸</span>
          </button>
        )}
      </div>
      
      <div 
        className="overflow-x-auto hide-scrollbar w-full relative md:-ml-2"
        onTouchStart={() => setIsPaused(true)}
        onTouchEnd={() => setTimeout(() => setIsPaused(false), 3000)}
      >
        <div 
          className={`${!isLoading ? 'animate-marquee' : 'flex'} flex items-center space-x-2 py-3 md:py-5 px-4 md:px-12`}
          style={{ 
            animationDuration: scrollDuration,
            animationPlayState: isPaused || !isInView ? 'paused' : 'running'
          }}
          onMouseEnter={() => setIsPaused(true)}
          onMouseLeave={() => setIsPaused(false)}
        >
          {isLoading || (!hasEnteredView && !priority) ? (
            Array.from({ length: 6 }).map((_, index) => (
              <SkeletonCard key={index} />
            ))
          ) : (
            marqueeMovies.map((movie, idx) => (
              <div key={`${movie.id}-${idx}`} className="flex-shrink-0">
                <MovieCard 
                  movie={movie} 
                  onClick={() => onMovieClick(movie)} 
                  myList={myList}
                  onToggleMyList={onToggleMyList}
                  index={idx}
                  rowInView={hasEnteredView}
                  isRowPriority={priority}
                />
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

export default React.memo(MovieRow);

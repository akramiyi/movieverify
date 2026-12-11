/**
 * Utility for playing the MovieVerify custom notification sound.
 * Hardwired to be permanently active by default without requiring manual approval.
 */

export const NOTIFICATION_SOUND_STORAGE_KEY = 'mv_notification_sound_enabled';

let isAudioPrimed = false;
let globalAudioInstance = null;
let sharedAudioCtx = null;

const getAudioContext = () => {
  try {
    if (typeof window === 'undefined') return null;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new Ctx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
  } catch {
    return null;
  }
};

const playWebAudioChime = () => {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [880, 1174.66]; // Clean two-tone notification chime (A5 -> D6)
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.11 + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.26);
    });
  } catch {}
};

const getLocalStorage = () => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {}
  return null;
};

export const isNotificationSoundEnabled = () => {
  try {
    const storage = getLocalStorage();
    if (!storage) return true;
    return storage.getItem(NOTIFICATION_SOUND_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
};

export const setNotificationSoundEnabled = (enabled) => {
  try {
    const storage = getLocalStorage();
    if (!storage) return;
    storage.setItem(NOTIFICATION_SOUND_STORAGE_KEY, String(Boolean(enabled)));
  } catch {}
};

/**
 * Prime and unlock audio context on user interaction to avoid browser autoplay restrictions.
 */
export const primeNotificationAudio = () => {
  if (isAudioPrimed || typeof window === 'undefined') return;
  try {
    getAudioContext();
    const AudioConstructor =
      (typeof window !== 'undefined' && window.Audio) ||
      (typeof Audio !== 'undefined' ? Audio : null);

    if (!AudioConstructor) return;

    const audio = new AudioConstructor('/notification.mp3');
    audio.volume = 0.001;
    const p = audio.play();
    if (p !== undefined && typeof p?.then === 'function') {
      p.then(() => {
        audio.pause();
        audio.currentTime = 0;
        audio.volume = 0.9;
        globalAudioInstance = audio;
        isAudioPrimed = true;
      }).catch(() => {});
    }
  } catch {}
};

// Keep touch/click unlockers active until audio is actually primed
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const unlockEvents = ['click', 'touchstart', 'keydown'];
  const unlocker = () => {
    primeNotificationAudio();
    if (isAudioPrimed) {
      unlockEvents.forEach((ev) => {
        try {
          window.removeEventListener(ev, unlocker);
        } catch {}
      });
    }
  };
  unlockEvents.forEach((ev) => {
    try {
      window.addEventListener(ev, unlocker, { passive: true });
    } catch {}
  });
}

/**
 * Play custom notification audio directly.
 */
export const playNotificationSound = (force = true) => {
  try {
    const AudioConstructor =
      (typeof window !== 'undefined' && window.Audio) ||
      (typeof Audio !== 'undefined' ? Audio : null);

    if (!AudioConstructor) return null;
    if (!force && !isNotificationSoundEnabled()) return null;

    let audio = globalAudioInstance;
    if (!audio) {
      audio = new AudioConstructor('/notification.mp3');
    }
    audio.currentTime = 0;
    audio.volume = 0.9;

    const playPromise = audio.play();
    if (playPromise !== undefined && typeof playPromise?.catch === 'function') {
      playPromise.catch((err) => {
        // Fallback to AAC format, then Web Audio chime if MP3 playback encountered an issue
        try {
          const aacAudio = new AudioConstructor('/notification.aac');
          aacAudio.volume = 0.9;
          if (typeof aacAudio.play === 'function') {
            aacAudio.play().catch(() => playWebAudioChime());
          } else {
            playWebAudioChime();
          }
        } catch {
          playWebAudioChime();
        }
        console.warn('[Audio] Notification sound playback deferred or muted:', err.message);
      });
    }
    return audio;
  } catch (err) {
    console.warn('[Audio] Failed to initialize notification sound:', err.message);
    return null;
  }
};

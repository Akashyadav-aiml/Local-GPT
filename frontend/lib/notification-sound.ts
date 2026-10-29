/**
 * Single HTMLAudioElement instance shared across the whole app.
 *
 * Browsers block `audio.play()` until the page has seen a user gesture
 * (Chrome / Safari autoplay policy). We solve this by playing a silent
 * cycle on the FIRST click/keydown, which marks the element as
 * "user-activated" — subsequent plays triggered by socket events go
 * through with no extra interaction.
 *
 * Public surface:
 *   notificationSound.init()
 *   notificationSound.setVolume(0..1)
 *   notificationSound.play()
 *
 * Debounce: minimum interval between plays is 1500ms. Bursts of inbound
 * messages chime once, not N times.
 */

// Shipped asset is a 16-bit PCM WAV — HTMLAudioElement plays WAV natively in
// every supported browser and it's lossless at this tiny size. To swap in an
// MP3 instead, drop `incoming.mp3` next to it and change this constant; no
// other code depends on the extension.
const SOUND_URL = "/sounds/incoming.wav";
const MIN_INTERVAL_MS = 1500;

class NotificationSound {
  private audio: HTMLAudioElement | null = null;
  private unlocked = false;
  private lastPlayedAt = 0;
  private volume = 0.8;
  private initialized = false;
  /** The user's uploaded chime, or the shipped default. */
  private src = SOUND_URL;

  /** Idempotent. Safe to call from React effect on every mount. */
  init() {
    if (this.initialized) return;
    if (typeof window === "undefined") return;
    this.initialized = true;
    this.audio = new Audio(this.src);
    this.audio.preload = "auto";
    this.audio.volume = this.volume;
    // Surface a single console line if the asset is missing — silent
    // failure makes "the sound stopped working" a 30-minute debugging
    // session. A custom sound that can't load (deleted on another device,
    // a codec this browser lacks) falls back to the default chime.
    this.audio.addEventListener("error", () => {
      // eslint-disable-next-line no-console
      console.warn("[notification] audio failed to load:", this.src);
      if (this.src !== SOUND_URL) this.setSource(null);
    });
    window.addEventListener("click", this.unlock, { once: true, capture: true });
    window.addEventListener("keydown", this.unlock, { once: true, capture: true });
    window.addEventListener("touchstart", this.unlock, { once: true, capture: true });
  }

  /**
   * Trigger a no-op silent play during a real user gesture. Once this
   * resolves, the browser treats the audio element as user-activated and
   * subsequent play() calls (e.g. from a socket handler) succeed.
   */
  private unlock = () => {
    const a = this.audio;
    if (!a) return;
    const prevVol = a.volume;
    a.muted = true;
    a.volume = 0;
    a.play()
      .then(() => {
        a.pause();
        try { a.currentTime = 0; } catch {}
        a.muted = false;
        a.volume = prevVol;
        this.unlocked = true;
      })
      .catch(() => {
        // Gesture wasn't trusted (e.g. programmatic click). Re-arm.
        a.muted = false;
        a.volume = prevVol;
        window.addEventListener("click", this.unlock, { once: true, capture: true });
        window.addEventListener("keydown", this.unlock, { once: true, capture: true });
      });
  };

  setVolume(v: number) {
    const next = Math.max(0, Math.min(1, Number(v)));
    if (!Number.isFinite(next)) return;
    this.volume = next;
    if (this.audio) this.audio.volume = next;
  }

  /**
   * Play the user's uploaded chime (`url`), or the default one (`null`).
   * Reuses the same element, so autoplay stays unlocked.
   */
  setSource(url: string | null) {
    const next = url || SOUND_URL;
    if (next === this.src) return;
    this.src = next;
    const a = this.audio;
    if (!a) return; // init() picks it up
    a.src = next;
    a.load();
  }

  /**
   * Play the chime. No-op if:
   *   * not initialized (e.g. SSR pass)
   *   * autoplay not yet unlocked
   *   * inside the 1500ms debounce window since the last play
   */
  play() {
    const a = this.audio;
    if (!a) return;
    if (!this.unlocked) return;
    const now = Date.now();
    if (now - this.lastPlayedAt < MIN_INTERVAL_MS) return;
    this.lastPlayedAt = now;
    try { a.currentTime = 0; } catch {}
    // eslint-disable-next-line no-console
    console.info("[SOUND_PLAYED]", { volume: this.volume });
    a.play().catch(() => {
      // Autoplay policy may have re-locked the element after a long idle
      // (some browsers do this when the tab goes inactive). Re-arm unlock
      // so the next user gesture restores playback.
      this.unlocked = false;
      window.addEventListener("click", this.unlock, { once: true, capture: true });
    });
  }
}

export const notificationSound = new NotificationSound();

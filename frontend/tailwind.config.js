/**
 * Tailwind theme — Constitution v1.1.0 Principle VII.
 * Source of truth: design-system/whatsapp-operations-portal/MASTER.md
 * → "Palette Rules (Authoritative)".
 *
 * Token classes generated:
 *   bg-base / bg-surface / bg-elevated
 *   text-primary / text-secondary / text-tertiary / text-disabled / text-accent
 *   border-subtle
 *
 * Legacy DEFAULTs keep `bg-bg`, `text-text`, `text-gold`, and the entire
 * `brand-*` scale working so the refactor can land incrementally.
 */
const c = {
  bgBase:     "var(--bg-base)",
  bgSurface:  "var(--bg-surface)",
  bgElevated: "var(--bg-elevated)",

  textPrimary:   "var(--text-primary)",
  textSecondary: "var(--text-secondary)",
  textTertiary:  "var(--text-tertiary)",
  textDisabled:  "var(--text-disabled)",
  textAccent:    "var(--text-accent)",

  borderSubtle: "var(--border-subtle)",

  statusOnline:  "var(--status-online)",
  statusAway:    "var(--status-away)",
  statusOffline: "var(--status-offline)",
};

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        // Semantic hierarchy — preferred for all new code.
        bg: {
          DEFAULT:  c.bgBase,
          base:     c.bgBase,
          surface:  c.bgSurface,
          elevated: c.bgElevated,
        },
        text: {
          DEFAULT:   c.textPrimary,
          primary:   c.textPrimary,
          secondary: c.textSecondary,
          tertiary:  c.textTertiary,
          disabled:  c.textDisabled,
          accent:    c.textAccent,
        },
        border: {
          subtle: c.borderSubtle,
        },
        status: {
          online:  c.statusOnline,
          away:    c.statusAway,
          offline: c.statusOffline,
        },

        // Legacy single-accent alias.
        gold: c.textAccent,

        // Legacy brand-* scale repointed to new tokens so existing
        // className strings keep working. brand-700/800/900 climb the
        // text hierarchy; brand-500/600 = accent; brand-400 = tertiary.
        brand: {
          50:  c.bgSurface,    // elevated card surface
          100: c.bgElevated,   // hover surface
          200: c.borderSubtle, // subtle border
          300: c.borderSubtle, // divider
          400: c.textTertiary, // hint text
          500: c.textAccent,   // primary accent
          600: c.textAccent,   // primary accent (hover via opacity)
          700: c.textSecondary,
          800: c.textPrimary,
          900: c.textPrimary,
        },

        // WhatsApp chat surface tokens — scoped to the chat drawer only.
        // Distinct from the portal palette so chat content reads as
        // WhatsApp-native (dark green sender bubbles, muted teal-grey
        // wallpaper, classic WA receiver bubbles).
        wa: {
          wallpaper: "var(--wa-wallpaper)",
          panel:     "var(--wa-panel)",
          header:    "var(--wa-header)",
          out:       "var(--wa-bubble-out)",
          in:        "var(--wa-bubble-in)",
          "out-tick":"var(--wa-tick-read)",
          divider:   "var(--wa-divider)",
          text:      "var(--wa-text)",
          "text-muted": "var(--wa-text-muted)",
          link:      "var(--wa-link)",
          hover:     "var(--wa-hover)",
          chat:      "var(--wa-wallpaper)",
          "emoji-panel": "var(--wa-emoji-panel)",
          "emoji-line":  "var(--wa-emoji-line)",
          composer:      "var(--wa-composer)",
        },

        // Face unlock scanner HUD — scoped to components/face/*.
        face: {
          scan:    "var(--face-scan)",
          soft:    "var(--face-scan-soft)",
          faint:   "var(--face-scan-faint)",
          hud:     "var(--face-hud-bg)",
          tint:    "var(--face-hud-tint)",
        },
      },
      fontFamily: {
        sans: [
          "Inter",
          "Segoe UI",
          "Helvetica Neue",
          "Helvetica",
          "Roboto",
          "Arial",
          "sans-serif",
          "WA Emoji",
        ],
      },
      boxShadow: {
        bubble: "none",
        panel:  "none",
        focus:  "0 0 0 2px rgba(250, 204, 21, 0.35)",
      },
      borderRadius: {
        bubble: "8px",
      },
      letterSpacing: {
        eyebrow: "0.05em",
      },
    },
  },
  plugins: [
    // `light:` = only while <html data-theme="light">, for WhatsApp-light
    // details that must leave the dark theme exactly as it is.
    function ({ addVariant }) {
      addVariant("light", 'html[data-theme="light"] &');
    },
  ],
};

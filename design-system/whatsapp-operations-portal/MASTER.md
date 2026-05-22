# Design System Master File

> **LOGIC:** When building a specific page, first check `design-system/pages/[page-name].md`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** WhatsApp Operations Portal
**Generated:** 2026-05-13 15:10:17
**Category:** Dating App

---

## Global Rules

### Color Palette

| Role | Hex | CSS Variable |
|------|-----|--------------|
| Primary | `#2563EB` | `--color-primary` |
| Secondary | `#3B82F6` | `--color-secondary` |
| CTA/Accent | `#F97316` | `--color-cta` |
| Background | `#F8FAFC` | `--color-background` |
| Text | `#1E293B` | `--color-text` |

### Typography

- **Heading Font:** Inter
- **Body Font:** Inter
- **Mood:** Modern + Friendly typography

### Spacing Variables

| Token | Value | Usage |
|-------|-------|-------|
| `--space-xs` | `4px` / `0.25rem` | Tight gaps |
| `--space-sm` | `8px` / `0.5rem` | Icon gaps, inline spacing |
| `--space-md` | `16px` / `1rem` | Standard padding |
| `--space-lg` | `24px` / `1.5rem` | Section padding |
| `--space-xl` | `32px` / `2rem` | Large gaps |
| `--space-2xl` | `48px` / `3rem` | Section margins |
| `--space-3xl` | `64px` / `4rem` | Hero padding |

### Shadow Depths

| Level | Value | Usage |
|-------|-------|-------|
| `--shadow-sm` | `0 1px 2px rgba(0,0,0,0.05)` | Subtle lift |
| `--shadow-md` | `0 4px 6px rgba(0,0,0,0.1)` | Cards, buttons |
| `--shadow-lg` | `0 10px 15px rgba(0,0,0,0.1)` | Modals, dropdowns |
| `--shadow-xl` | `0 20px 25px rgba(0,0,0,0.15)` | Hero images, featured cards |

---

## Component Specs

### Buttons

```css
/* Primary Button */
.btn-primary {
  background: #F97316;
  color: white;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}

.btn-primary:hover {
  opacity: 0.9;
  transform: translateY(-1px);
}

/* Secondary Button */
.btn-secondary {
  background: transparent;
  color: #2563EB;
  border: 2px solid #2563EB;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}
```

### Cards

```css
.card {
  background: #F8FAFC;
  border-radius: 12px;
  padding: 24px;
  box-shadow: var(--shadow-md);
  transition: all 200ms ease;
  cursor: pointer;
}

.card:hover {
  box-shadow: var(--shadow-lg);
  transform: translateY(-2px);
}
```

### Inputs

```css
.input {
  padding: 12px 16px;
  border: 1px solid #E2E8F0;
  border-radius: 8px;
  font-size: 16px;
  transition: border-color 200ms ease;
}

.input:focus {
  border-color: #2563EB;
  outline: none;
  box-shadow: 0 0 0 3px #2563EB20;
}
```

### Modals

```css
.modal-overlay {
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
}

.modal {
  background: white;
  border-radius: 16px;
  padding: 32px;
  box-shadow: var(--shadow-xl);
  max-width: 500px;
  width: 90%;
}
```

---

## Style Guidelines

**Style:** Vibrant & Block-based

**Keywords:** Bold, energetic, playful, block layout, geometric shapes, high color contrast, duotone, modern, energetic

**Best For:** Startups, creative agencies, gaming, social media, youth-focused, entertainment, consumer

**Key Effects:** Large sections (48px+ gaps), animated patterns, bold hover (color shift), scroll-snap, large type (32px+), 200-300ms

### Page Pattern

**Pattern Name:** Marketplace / Directory

- **Conversion Strategy:**  map hover pins,  card carousel, Search bar is the CTA. Reduce friction to search. Popular searches suggestions.
- **CTA Placement:** Hero Search Bar + Navbar 'List your item'
- **Section Order:** 1. Hero (Search focused), 2. Categories, 3. Featured Listings, 4. Trust/Safety, 5. CTA (Become a host/seller)

---

## Anti-Patterns (Do NOT Use)

- ❌ Generic profiles
- ❌ No safety

### Additional Forbidden Patterns

- ❌ **Emojis as icons** — Use SVG icons (Heroicons, Lucide, Simple Icons)
- ❌ **Missing cursor:pointer** — All clickable elements must have cursor:pointer
- ❌ **Layout-shifting hovers** — Avoid scale transforms that shift layout
- ❌ **Low contrast text** — Maintain 4.5:1 minimum contrast ratio
- ❌ **Instant state changes** — Always use transitions (150-300ms)
- ❌ **Invisible focus states** — Focus states must be visible for a11y

---

## Pre-Delivery Checklist

Before delivering any UI code, verify:

- [ ] No emojis used as icons (use SVG instead)
- [ ] All icons from consistent icon set (Heroicons/Lucide)
- [ ] `cursor-pointer` on all clickable elements
- [ ] Hover states with smooth transitions (150-300ms)
- [ ] Light mode: text contrast 4.5:1 minimum
- [ ] Focus states visible for keyboard navigation
- [ ] `prefers-reduced-motion` respected
- [ ] Responsive: 375px, 768px, 1024px, 1440px
- [ ] No content hidden behind fixed navbars
- [ ] No horizontal scroll on mobile

---

## Palette Rules (Authoritative)

> **This section overrides any earlier color tables in this file.**
> Updated per Constitution v1.1.0 — Principle VII (Design Tokens & Visual
> Hierarchy). Single-accent + greyscale-text rule replaced with the
> explicit hierarchy ramp below. Heading weight ceiling **unchanged at
> 600** — hierarchy is carried by size + color, never weight 700+.

### The token surface

| Token | Hex | Role |
|-------|-----|------|
| `--bg-base` | `#0A0A0A` | Page background. |
| `--bg-surface` | `#141414` | Cards, table rows, input fields. |
| `--bg-elevated` | `#1F1F1F` | Hover surfaces, dropdowns, drawer panels. |
| `--text-primary` | `#FFFFFF` | h1/h2 headings, big stat numbers, key numerals. |
| `--text-secondary` | `#E5E7EB` | Body copy, table cells, field labels, button text. |
| `--text-tertiary` | `#9CA3AF` | Metadata, timestamps, usernames, helper text. |
| `--text-disabled` | `#6B7280` | Placeholders, empty-state `—`, inactive UI. |
| `--text-accent` | `#FACC15` | CTAs, active states, eyebrows, focus rings. |
| `--border-subtle` | `rgba(255,255,255,0.08)` | Card / input / divider borders. |

```css
:root {
  --bg-base:       #0A0A0A;
  --bg-surface:    #141414;
  --bg-elevated:   #1F1F1F;
  --text-primary:   #FFFFFF;
  --text-secondary: #E5E7EB;
  --text-tertiary:  #9CA3AF;
  --text-disabled:  #6B7280;
  --text-accent:    #FACC15;
  --border-subtle:  rgba(255, 255, 255, 0.08);
}
```

Legacy aliases `--bg`, `--text`, `--gold` MUST continue to resolve to
`--bg-base`, `--text-primary`, `--text-accent` respectively so existing
component classNames keep working without a churn rename.

### Token rules

- No hardcoded hex or `rgba()` outside this file and `globals.css`. Every
  color reference in TypeScript / TSX / CSS / Tailwind className MUST
  resolve to a token from the table above.
- No `opacity-*` Tailwind utility for *text* dimming. Use `text-tertiary`
  or `text-disabled` instead.
- One accent. `--text-accent` is the only chromatic color. Two solid-accent
  elements adjacent → demote one.
- Surfaces stack: base < surface < elevated. Elevation is a real
  brightness step, not an alpha overlay.

### Backgrounds

Page background = `var(--bg-base)`. Cards = `var(--bg-surface)` with
`1px solid var(--border-subtle)`. Hover / dropdown / drawer surfaces =
`var(--bg-elevated)`. Borders may use `var(--text-accent)` for the **one**
emphasis frame per section.

### Buttons

| Variant | Background | Text | Border | Hover |
|---------|------------|------|--------|-------|
| Primary | `var(--text-accent)` | `var(--bg-base)` | none | accent, opacity 0.9 |
| Secondary | transparent | `var(--text-secondary)` | `1px solid var(--border-subtle)` | bg `var(--bg-elevated)`, text `var(--text-primary)` |
| Tertiary / ghost | transparent | `var(--text-accent)` | none | bg `rgba(250, 204, 21, 0.08)` |

### Typography

Heading weight ceiling **600** (constitution-bound). Hierarchy is carried
by **size + color** together.

| Element | Color | Weight | Size | Notes |
|---------|-------|--------|------|-------|
| Page title (h1) | `var(--text-primary)` | 600 | 1.5rem | letter-spacing -0.01em |
| Section heading (h2) | `var(--text-primary)` | 600 | 1.125rem | — |
| Big stat number | `var(--text-primary)` | 600 | 2.25rem | tabular-nums |
| Table header (th) | `var(--text-secondary)` | 600 | 0.75rem | uppercase, letter-spacing 0.05em |
| Table cell (td) | `var(--text-secondary)` | 500 | 0.875rem | — |
| Card / form label | `var(--text-secondary)` | 600 | 0.875rem | — |
| Body copy | `var(--text-secondary)` | 400 | 0.875rem | — |
| Metadata / timestamp | `var(--text-tertiary)` | 400 | 0.75rem | — |
| Empty state `—` | `var(--text-disabled)` | 400 | inherit | — |
| Eyebrow label | `var(--text-accent)` | 500 | 0.6875rem | uppercase, letter-spacing 0.2em |
| Button label | `var(--bg-base)` on accent / `var(--text-secondary)` on secondary | 500 | 0.875rem | — |

`var(--text-accent)` is **never** used for paragraph body. CTAs, active
states, eyebrows, focus rings, key numerals only.

### Effects

- No gradients.
- No drop shadows.
- No glow effects.
- Matte materials don't bloom.
- Depth = thin borders + whitespace.
- Only allowed `box-shadow`: focus ring `0 0 0 2px rgba(255,215,0,0.3)`.

### Borders

- Default: `1px solid var(--border-subtle)`.
- Emphasis: `1px solid var(--text-accent)` — exactly **one** per section (hero frame, featured card, CTA banner).

### Border radius

- 6px — buttons, small elements
- 8–10px — cards
- 12px — large containers
- Fully rounded only for avatars and status dots.

### Replacement directive

Replace every existing color in the codebase — Tailwind defaults, shadcn
theme vars, prior brand colors — with the tokens above. Update
`tailwind.config`, theme files, CSS modules, inline styles. **No orphan
colors.** Specifically: any `text-brand-500` that was being used as a
"subtitle" or "muted" color MUST be converted to `text-tertiary`; any
`text-brand-400` used as metadata MUST be converted to `text-tertiary`;
any "—" empty-state marker MUST use `text-disabled`.

### Accessibility

WCAG AA targets (verified for each pairing against `--bg-base #0A0A0A`):

| Token | Ratio | Verdict |
|-------|-------|---------|
| `--text-primary` `#FFFFFF` | ~19.6:1 | passes AA body |
| `--text-secondary` `#E5E7EB` | ~17.4:1 | passes AA body |
| `--text-tertiary` `#9CA3AF` | ~7.5:1 | passes AA body |
| `--text-disabled` `#6B7280` | ~3.9:1 | placeholders / inactive only (WCAG 1.4.3 exemption) |
| `--text-accent` `#FACC15` | ~14:1 | passes AA body — but still reserved for accents per token rules above |

# PWA icons

The manifest (`frontend/public/manifest.webmanifest`) references these
files. `icon.svg` is a brand-colors placeholder included here so the PWA
install flow has *something* to show. Replace before going live with
real brand icons exported at the following sizes:

| File | Size | Purpose |
|---|---|---|
| `icon-192.png` | 192×192 | Home-screen icon (Android, desktop install). |
| `icon-384.png` | 384×384 | Splash + high-density home screens. |
| `icon-512.png` | 512×512 | Maximum-quality icon (Android picks dynamically). |
| `icon-maskable-192.png` | 192×192 | Android **adaptive icon** (safe zone padding). |
| `icon-maskable-512.png` | 512×512 | Same, high-res. |
| `badge.png` | 72×72 monochrome | Android status-bar push badge. |

## Generating from the SVG

```bash
# Option A — sharp (already in backend deps; can be invoked anywhere)
npx -y sharp-cli -i icon.svg -o icon-192.png resize 192 192
npx -y sharp-cli -i icon.svg -o icon-512.png resize 512 512
# ...repeat for the rest

# Option B — one shot via pwa-asset-generator
npx pwa-asset-generator icon.svg ./ --background "#0A0A0A" --padding "12%" \
  --maskable true --type png
```

## Maskable safe zone

Maskable icons get cropped to circles, squircles, rounded squares, etc. by
Android. Keep all important visual content within the inner **80%** of the
canvas — anything outside that radius may be clipped. The placeholder SVG
keeps its brand mark in the inner 60% which is safe under any mask.

## iOS Apple touch icon

`apple-mobile-web-app-capable` metadata in `layout.tsx` already points iOS
at `/icons/icon-192.png`. iOS does not respect maskable icons — supply a
regular full-bleed square at 180×180 (or let iOS scale 192).

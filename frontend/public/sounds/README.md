# Frontend audio assets

The shipped chime is **`incoming.wav`** (16-bit PCM, mono, 44.1 kHz, ~0.38 s).
It is referenced from `frontend/lib/notification-sound.ts` at the relative URL
`/sounds/incoming.wav` (Next.js serves `public/` at the site root).

WAV was chosen over MP3 deliberately: `HTMLAudioElement` plays PCM WAV natively
in every supported browser, it's lossless, and at this length it's ~33 KB — no
encoder dependency, nothing to mislabel. To use an MP3 instead, drop
`incoming.mp3` alongside it and change the single `SOUND_URL` constant in
`notification-sound.ts`. No other code depends on the extension.

## Requirements

* Format: MP3, 44.1 kHz, mono or stereo.
* Length: 0.3–0.8 s. Anything longer overlaps with rapid bursts.
* Loudness: target around −18 LUFS so the configurable volume (`0..1` from
  the user's preferences) lands in a sensible range — peaks above −6 dBFS
  will sound harsh at full volume.
* File size: keep under 50 KB so the preload is invisible on first paint.

## Where to source it

Suitable royalty-free options:

* https://freesound.org — search `notification`, filter to CC0.
* `notification.mp3` shipped with most operating systems.

## Add the file

```bash
cp path/to/your/notification.mp3 frontend/public/sounds/incoming.mp3
```

No further config required — Next.js picks the file up on the next page
load. To verify the asset is served:

```bash
curl -I http://localhost:3000/sounds/incoming.mp3
# Expected: HTTP/1.1 200 OK, Content-Type: audio/mpeg
```

## License attribution

If the chosen file requires attribution, add it to the project README under
"Third-party assets" rather than embedding the credit in the binary.

## Gitignore note

This file lives under `public/`, which is tracked. Once `incoming.mp3` is
added it will be committed alongside the rest of the static assets. Avoid
checking in any candidate alternatives — there is exactly one notification
sound for the whole portal.

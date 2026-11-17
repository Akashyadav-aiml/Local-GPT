# Face unlock

**Paused (2026-11-16).** The daily check now uses the password only: `DAILY_LOCK=password` makes every user re-enter their password once a day (a password sign-in that day counts), with no face setup or camera anywhere. To bring Face unlock back, set `DAILY_LOCK=face` (with `FACE_ENC_KEY`) and restart the backend. Everything below describes face mode.

A daily face check on every signed-in device, for security. Summary and code map: ARCHITECTURE.md §10.1. This file holds the rules both sides share, the tuning knobs and the rollout.

## Decisions (2026-11-15)

| Question | Decision |
|---|---|
| Where faces are matched | On our server (YuNet + SFace + MiniFASNet via onnxruntime-node). The browser never decides. |
| Scope of a daily check | Per device session. Unlocking the phone doesn't unlock the desktop. |
| When the check comes back | 05:00 Asia/Kolkata. Someone working across 05:00 keeps working; it asks on the next app open, or after 30 min idle. |
| Fresh password sign-in | Changed 2026-11-15: once Face unlock is set up, every new sign-in (after a sign-out, on a new device) asks for the face too. For users without Face unlock the sign-in still counts as the day's check. |
| Mandatory? | Optional per employee during the pilot; then an admin turns on "Require Face unlock for everyone". |
| Push while locked | Delivered without sender or text. |
| Attendance report | None. This is a security feature only. |

The password is always the fallback (no camera, camera refused, 3 refused face checks). So Face unlock is a faster daily re-authentication and proof that a person is in front of the device; it is not stronger than the password.

## Challenge steps and pose rules

`POST /api/face/challenge` returns the steps. The client sends each step's JPEG frame as soon as it is taken (`POST /api/face/frame`, long side ≤ 640 px, ≤ 200 KB) and the server checks it on the spot: an accepted step is never asked again, a refused one is retaken alone (12 refusals end the challenge). When every step is accepted, `POST /api/face/verify` or `/enroll` finishes. Verify matches the centre frame against the template immediately, so a stranger is refused at the first step.

- verify: `center`, then `left` or `right` (random), then `blink`.
- enroll: `center`, `left`, `right`, `up`, `down`, `blink` (the template keeps one embedding per angle).
- `blink`: the client sees a blink (MediaPipe `eyeBlinkLeft`/`eyeBlinkRight` > 0.5 then < 0.2) and sends the open-eyed frame right after. The server can't see eyelids with YuNet, so the blink is a client-side liveness cue only; the server's guarantees are the head poses, the anti-spoof score and identity.

Pose from 5 landmarks, in the raw (unmirrored) frame. `A`/`B` = eye centres sorted by x, `N` = nose tip, `Mo` = mouth centre, `d = |B − A|`, `Em` = eye midpoint, `u = (B − A)/d`, `v` = unit normal to `u` pointing down the face:

- `yaw = ((N − Em)·u) / d`: positive = the user turned to their own left.
- `pitch = ((N − Em)·v) / ((Mo − Em)·v)`: smaller = chin up.

Server acceptance (`src/face/checks.js`), relative to the challenge's own `center` frame:

| Step | Rule |
|---|---|
| `center` | `|yaw| ≤ 0.12` |
| `blink` | `|yaw| ≤ 0.15` |
| `left` / `right` | `Δyaw ≥ 0.12` / `Δyaw ≤ −0.12` |
| `up` / `down` | not enforced (setup only); deltas logged in the `face.enrolled` audit row |

Every frame also needs exactly one face (a second face at least half the size counts), a face box ≥ 90 px wide, the anti-spoof live score ≥ `FACE_LIVE_THRESHOLD`, and SFace similarity ≥ 0.30 to the centre frame (same person throughout). Verify then needs the centre frame and at least one other frame at ≥ `FACE_MATCH_THRESHOLD` against the template. The client asks for more (|Δyaw| ≥ 0.20, |Δpitch| ≥ 0.10, face ≥ 110 px) so honest attempts pass the server's check.

Why up/down aren't enforced: the 5-landmark pitch estimate (nose between the eye line and the mouth) moves too little for a real chin tilt, so a clear, live frame was being refused. Those frames only add angles to the template; liveness rests on the anti-spoof model and the left/right turn that every verify asks for.

## Tuning

| Variable | Default | Measured on public test photos (`backend/test/fixtures/face`) |
|---|---|---|
| `FACE_MATCH_THRESHOLD` | 0.40 | Same person across different photos 0.72–0.82; different people ≤ 0.32. OpenCV's LFW-balanced value is 0.363. |
| `FACE_LIVE_THRESHOLD` | 0.60 | Genuine photos 0.86–1.00; printed-photo samples 0.00–0.02. Liveness drops with heavy compression and odd crops, so watch the scores in the pilot. |

Every `face.verify_success` / `face.verify_failure` row in `audit_log` carries the per-frame match scores and the lowest live score (never images or embeddings). During the pilot, read them to set both thresholds: raise `FACE_MATCH_THRESHOLD` if impostor scores come close, lower `FACE_LIVE_THRESHOLD` only if genuine users fail `not_live` in normal light.

## Rollout

1. Deploy with `DAILY_LOCK` empty. Nothing changes.
2. Set `FACE_ENC_KEY` (new random key, kept outside the server like `CREDENTIALS_ENC_KEY`) and `DAILY_LOCK=face`, restart the backend. Admins set up Face unlock in Settings and use it for a few days.
3. Check the audit scores, adjust the thresholds.
4. Turn on "Require Face unlock for everyone" on `/admin/users`.
5. Android: the camera needs the next APK (CAMERA permission was added to the manifest). Until people install it, the app goes straight to the password.

## Rollback

`DAILY_LOCK=` (or `DAILY_LOCK=password` for the password-only daily check) and restart: Face unlock is off and nobody is signed out (a lock is a 403, never a 401). To erase all biometric data: `DELETE FROM face_enrollments`.

## Privacy

Only SFace embeddings are stored, encrypted with `FACE_ENC_KEY`, never photos. Frames are processed in memory and dropped. An employee can remove their own template (password required); an admin reset or permanently deleting the employee removes it too. Losing or changing `FACE_ENC_KEY` makes every template unreadable: everyone sets up again.

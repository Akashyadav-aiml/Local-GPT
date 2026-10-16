# Design

## Direction

**Soft UI Evolution**, chosen on 2026-10-01 with the ui-ux-pro-max design database, which recommends it with flat design for booking and appointment products. A warm neutral canvas, white cards with soft layered shadows, the black and gold of the 4XBO logo (changed from a deep blue accent on 2026-10-09 at the founder's request), 10 to 14 px rounded corners and the device's own sans-serif font. Green, red and amber are status colors only. The admin panel can also switch to a dark theme (below). Client pages are always light. Hierarchy comes from type weight and size, card grouping and space, not from lines.

The brand stays 4XBO: every client page header starts with the 4XBO logo (the gold and black "4" mark, `public/img/logo.png`, shown 32 by 28 px), then "4XBO Meetings" on public pages and only "4XBO" in the admin page's tab title (it does not say "admin panel"). The admin top bar has no logo: inside the portal frame the portal shell shows the brand. Keep the logo's gold and black as they are. Where it sits on a dark background (dark theme) it gets a light rounded tile so the black stroke stays visible. Never use Google's logos, the Meet logo or Google's product names as our brand; naming Google Meet to describe what the app does is fine.

- **No public home page:** `/` opens the admin panel (signed out of the portal, a page pointing to the portal sign-in). On client pages the logo and name are plain text, not a link.
- **Booking page:** a split card. On the left a solid `--hero` black panel: "Meeting with {host}", the meeting title, chips for the length and Google Meet, the description, and three steps with check icons (pick a time, confirmation email with the Meet link, cancel from that email). On the right "Select a date and time", the month (round day buttons) and the open times (rounded rectangle buttons); the form and the "You are booked" confirmation (with a green check) replace them in the same place. Under 1000 px the black panel becomes a band above the calendar without the steps.
- **Admin panel:** a white top bar (sticky, soft shadow) with the Google status, the signed-in email and "View booking page" (no logo and no sign-out: signing out happens in the portal), a white card sidebar with icon menu items, and the content as white cards directly on the tinted canvas. The Dashboard opens with a black "Next meeting" card and two stat cards (icon tile and a big number); booking links are cards in a two-column grid on wide screens (clock icon tile, name, "30 min · 10 min gap", an on/off switch; the link as one sunk field with copy and open icon buttons; **Email link**, **Edit** and a trash icon); each day in Bookings is its own card.

## Tokens (`public/css/tokens.css`)

| Token | Light | Use |
|---|---|---|
| `--bg` / `--app-bg` | `#f6f5f1` / `#f4f3ef` | Client page canvas / admin canvas |
| `--surface` | `#ffffff` | Cards, top bar, sidebar, text fields, dialogs |
| `--surface-sunk` | `#f3f2ee` | Inline forms, summaries, table heads, the segmented control track |
| `--ink` / `--ink-2` / `--ink-3` | `#141414` / `#4a4945` / `#64625c` | Text, secondary text, muted text (closed days) |
| `--line` / `--line-strong` | `#e6e4dd` / `#85837b` | Card outlines and dividers; field and control borders (3.8:1 on white) |
| `--accent` / `--accent-ink` | `#161616` / `#e5c04a` | Black with gold text: filled buttons, selected day and time, focus, quiet-button text. Dark theme: gold `#e3bd3d` with black text |
| `--link` / `--link-hover` | `#7d6000` / `#5c4700` | Dark gold text links and link-style buttons (5.9:1 on white) |
| `--gold` | `#dfb82c` | The logo's gold, for the loading bar only (decoration, never text on white) |
| `--accent-soft` / `--accent-line` / `--accent-ring` | `#fbf2d3` / `#a7820f` / 45 % gold | Pale gold open calendar days and icon tiles / gold time button outlines / the soft 4 px gold focus ring on fields |
| `--nav-active` / `--nav-active-ink` | `#fbf0c8` / `#161616` | Current menu item |
| `--ok` (`-soft`, `-line`) | `#15803d` | Available or done: "N open" on Schedule days, "Google connected" dot, success notices |
| `--danger`, `--notice` (`-soft`, `-line`) | `#b91c1c`, `#92400e` | Errors and cancellations, simulation or setup notices |
| `--hero` / `--hero-ink` / `--hero-ink-2` / `--hero-gold` | `#161616` / `#ffffff` / `#cfcbbf` / `#e5c04a` | The booking page details panel and the Dashboard "Next meeting" card: black, white text, warm grey secondary text, gold labels ("Meeting with", "Next meeting") |
| `--shadow-1` / `-2` / `-3` | soft, two layers each | Cards and controls / raised (filled hover, hero cards, booking card) / dialogs and the snackbar |

Every text pair in both themes meets WCAG AA (4.5:1 or more), and field and control borders meet 3:1. This was checked with a contrast script for 64 pairs (32 per theme) on 2026-10-01 and again for the black and gold palette on 2026-10-09 (lowest text pair 5.3:1, lowest border 3.6:1); check new pairs the same way.

Type: **sans-serif everywhere**, using the device's own UI font: `system-ui`, then Segoe UI (Windows), San Francisco (Apple), Roboto (Android), Helvetica, Arial, Noto Sans and the generic `sans-serif` (`--font` and `--font-display` in `tokens.css`; headings prefer Segoe UI Variable Display on Windows 11). No font files are downloaded. Every button, field and select inherits the page font (a base rule in `site.css`), because browsers otherwise give form controls their own font. Headings are bold (700 to 800) with slight negative letter spacing; labels and buttons are 600; body 16 px at 1.55 line height. Times use tabular numerals. Plus Jakarta Sans was used briefly on 2026-10-01 and replaced the same day at the founder's request.

Shape: 10 px buttons, text fields and menu items; 8 px small buttons, chips inside controls and the segmented control thumb; 14 px cards; 18 px panels and the "Next meeting" card; 20 px dialogs and the Connect Google card. Pills only for tags, the Google status chip and the on/off switch (`.switch`, `role="switch"`: black track with a gold knob when on, gold with a black knob in the dark theme). Round calendar days and the round theme button.

Motion: short and calm (150 to 300 ms). 0.15 s colour changes on hover; buttons shrink slightly (to 97 %) while pressed, and a busy button (`aria-busy`, set by `busy()` in `admin.js`, by the booking form and by the cancel page) shows a small spinner before its "…ing" text. A 0.25 s fade for the booking confirmation and inline forms. Skeleton shimmer only while a real request is in flight: on the booking page, and in the admin panel as a skeleton shaped like the section being opened (`skeleton()` in `admin.js`), which stays invisible for 120 ms and then fades in, so fast loads never flash. A newly opened admin section rises in (8 px, 0.32 s, its blocks one after another). Refreshing the open section (after a save, a Bookings tab or a search) keeps the current content on screen and swaps in the new content in one go; if the load takes over 150 ms the content dims to 55 %, and any admin request over 150 ms shows a 3 px gold progress bar sliding along the top edge. The Schedule day strip and open times show day- and button-shaped skeletons that also wait 120 ms before appearing. The booking page and the cancel page start with skeletons in their own shape (`book.html`, `cancel.html`). Booking link cards darken their outline and booking rows tint on hover, "Copy" turns into "Copied" for a moment, day, tab and time buttons give the same small push as buttons, and the day strip has a slim scrollbar. The Connect Google card rises in, dialogs scale in over a fading backdrop, the snackbar slides up and back down, and switching between light and dark cross-fades the colours for 0.3 s. Everything is switched off under `prefers-reduced-motion`.

Icons: all inline SVG drawn for this app on a 24 px grid with a 1.8 px stroke, no icon fonts or libraries. The month chevrons and the video camera on "Join Meet" buttons (`MS.chevron()`, `MS.videocam()` in `public/js/common.js`); the clock and check on the booking page (`MS.clock()`, `MS.check()`); the menu, stat, check, eye, copy, open, mail, edit and trash icons (`ICON` in `public/js/admin.js`); the calendar and clock in the date and time fields (`public/js/pickers.js`); the sun and moon on the theme button (`public/admin.html`). An icon-only button always has an `aria-label` and a matching `title`.

Emails (`layout()` in `src/mailer.js`) follow the same look with inline styles: a white card with 18 px corners on a `#f1f5fa` background, text `#0f172a` and `#475569`, a `#1e40af` button with 10 px corners, and the same sans-serif stack (`-apple-system`, Segoe UI, Roboto, Helvetica, Arial, `sans-serif`). The favicon is the 4XBO logo on a transparent square (`public/img/favicon.png`, 64 px, plus a 180 px `apple-touch-icon.png` on white). The images in `public/img` (`logo.png`, `favicon.png`, `apple-touch-icon.png`) are the 4XBO logo files; replace all three together if the logo changes.

## Connect Google and dark theme

Signed out of the portal, `/admin` serves `public/portal.html`: "Sign in to 4XBO Portal" with a link to the portal sign-in. There is no sign-in form in this app.

While the portal user has no Google account connected, the panel shows the **Connect Google** card: the heading "Connect Google", "Connect your Google account to schedule meetings.", any problem in a red notice, a full-width white **Google** button with the multicolor Google "G" (`public/img/google-g.svg`, `.btn-google`; its accessible name is "Continue with Google") and the note "Allow all permissions on Google's screen." This is the only place the Google logo appears.

A round icon button at the top right of the admin screen switches the theme (it is hidden inside the portal frame, which follows the portal's look): it shows a moon in the light theme and a sun in the dark theme, and the icons turn into each other when pressed. `public/js/theme.js` loads in `<head>`, sets `data-theme="dark"` on `<html>` before the page paints, and keeps the choice in this browser (`localStorage`, key `ms-theme`); the default is light. The dark colors are a second set of the same tokens in `tokens.css` (near-black canvas `#0f0f0e`, cards `#1b1a18`, text `#f2f0ea`, gold accent `#e3bd3d` with black button text, hero `#262319`), so no other file needs a dark rule except the logo tile and the segmented control's selected option. Client pages never load `theme.js`.

## Date and time fields

The admin panel never shows the browser's own date or time inputs. `public/js/pickers.js` draws a field-shaped button with a calendar or clock icon. A date field opens a month calendar under it (round days, today ringed, the chosen day filled, past days dimmed; arrow keys, Page Up/Down, Enter and Escape work). A time field opens a scrolling list in 15-minute steps, centred on the current time, in the browser's own 12 or 24 hour format; an end list runs to "End of day" (24:00). Choosing a start time after the end moves the end an hour later. On phones the clock icon is hidden in hours rows so the times fit.

## Rules

- Black and gold only (the logo's). Green, red and amber are status colors only. No gradients, glass, orbs, emojis, sparkle icons, illustrations, testimonials or invented numbers.
- Shadows are soft and layered (`--shadow-1/2/3`), never hard or colored.
- Text is sans-serif everywhere, from the system font stack. No Inter, Geist, Space Grotesk, Lucide or icon fonts, and never a font CDN (the CSP blocks it); if a custom font is ever wanted, serve its files from the app.
- Copy states what happens directly, in sentence case, without em dashes.
- Every control is a real button, link or labelled input with a visible focus state (a 2 px black ring on buttons and links, a black border with a soft 4 px gold ring on text fields; gold in the dark theme). Errors say what to fix, next to the field.
- A button that changes saved data at once asks first in the confirm dialog (`confirmDialog()` in `admin.js`): cancel a meeting, delete a booking link, turn a link off, remove a specific date. Remove buttons inside a form (hours rows, reminders) do not ask, because nothing changes until the form is saved.
- Terms and Privacy are short and name only the company (4XBO): no postal address, no placeholders, no invented commitments.

## Changing the brand

Edit `tokens.css` for colors, type and shape (both theme blocks), and `MEET_COMPANY_NAME` / `MEET_HOST_NAME` in `../backend/.env` for names. Pages pick up the name on the server, so there is no flash of placeholder text. Email colors are inline in `src/mailer.js`; change them with the tokens.

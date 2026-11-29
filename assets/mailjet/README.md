# Mailjet Brand Kit

Configured in the [Mailjet Brand Kit editor](https://app.mailjet.com/brand-kit/editor) and verified after reloading on 2026-11-29.

| Setting | Value |
| --- | --- |
| Primary | `#594483` |
| Secondary | `#c3b2de` |
| Accent / button | `#7c5fb8` |
| Background | `#f5f5f7` |
| Dark text | `#1a1a1e` |
| Light text | `#ffffff` |
| Heading, subheading, paragraph, link and button fonts | Inter, with a sans-serif fallback |
| Button style | Filled, rounded, 4 px corner radius |
| Button padding | 12 px top/bottom, 24 px left/right |
| Logo destination | `https://id.nightcord.de5.net` |

The transparent PNGs are 1200 × 460 exports of [`public/logo.svg`](../../public/logo.svg):

- `sekai-pass-light.png`: main logo for light backgrounds, using dark text and primary purple without the card/shard glow.
- `sekai-pass-dark.png`: alternate logo for dark backgrounds, preserving the source colors and glow.

Both use the source view box `104 148 1200 460` with the background removed. Preserve their aspect ratio and leave clear space around them. Social profile links are unset.

[Mailjet's documentation](https://documentation.mailjet.com/hc/en-us/articles/360049641333-Mailjet-s-Brand-Kit) allows all accounts to create and edit a Brand Kit, but applying it to templates requires a paid plan. The application applies these styles manually in `src/lib/verification-email-template.ts`, sending both HTML and plain text. A public copy of the light-background logo is served at `public/images/email/sekai-pass-light.png`. The email uses Inter when installed, with Arial and Microsoft YaHei fallbacks; it requires no external font download. Branding does not change email delivery status.

# RefLight (ref-light.co.uk)

AI analysis of para powerlifting bench press videos against World Para Powerlifting rules. Owner: Tom Whittaker, who has limited coding experience. Explain in plain English.

## Deployment: read this first
- `main` auto-deploys to the live site on Railway. There is no staging site. **Never push to `main`.** Work on a branch and open a pull request.
- `npm test` must pass before anything is merged (needs `TEST_DATABASE_URL` pointing at a local throwaway Postgres; GitHub runs it on every pull request).
- Secrets live only in Railway variables: `ANTHROPIC_API_KEY`, `DATABASE_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `ADMIN_SECRET` (16+ characters). Optional: `ANTHROPIC_MODEL`, `ALLOWED_ORIGINS`. Never commit secrets.

## Layout
- `server.js`: the whole backend (Express, Postgres, Stripe webhook, ffmpeg frame extraction, two Anthropic calls).
- `public/`: every file the browser may load. Nothing outside `public/` is served, and it must stay that way.
- `test/api.test.js`: automated checks. `tools/validate.js` + `docs/VALIDATION.md`: accuracy study against real referee decisions.

## Rules learned the hard way
- No inline JavaScript expressions inside HTML template-literal strings. Use post-render DOM loops or render on the server.
- Keep `temperature: 0` on both Anthropic calls. Check it after any change near them.
- Credits: take with the single atomic UPDATE, refund on every failure path. Never check-then-deduct.
- Stripe webhook: signed events only, each event ID processed once.
- PDF export uses dynamic box heights (4.5mm per line at font size 8). No `.slice()` truncation of text arrays.

## Domain rules for prompts
- WPP has no referee PRESS command. Judge the pause on stillness and duration only. (IPF differs.)
- Side-on footage can only assess bar path, descent control and plate-calibrated velocity. Pause, chest touch, lockout, alignment and even pressing are "cannot assess", never Pass or Fail.
- The 45-degree referee angle is the default and recommended view.
- Ignore spotters unless hands clearly touch the bar during the press; mention once in the summary only.
- Feedback refers to "the video", never frame numbers or timestamps.
- Product language is "referee risk assessment" and likelihood. Never promise an outcome.

## Ways of working
- One step at a time; propose before acting; challenge ideas and expect to be challenged.
- Prefer the simplest change that works. No new frameworks without a reason Tom has agreed.

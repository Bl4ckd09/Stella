# Stella

## Verify end to end

Run `npm run verify:e2e`.

It boots the app on port 3200, drives `/` and `/hq` in headless Chromium, and writes screenshots plus `report.json` under `tmp/verify-e2e/<timestamp>/`.

It proves the pages render, claim search works on the fake fixture, a claim letter drafts without a model, and HQ can step, open a deal, and open history.

It proves no browser request left localhost.

It does not prove live Supabase data, voice calls, outbound sends, or a deployed site.

It does not replace `npm test`.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

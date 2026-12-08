# Stellar OS: quick map for Claude

Read this first. It is kept short on purpose (it loads at the start of every session and every agent): the details live in `docs/` and are read only when a task needs them. README.md has the long, human version. Nothing here or in `docs/` holds secrets: the repo is public.

## Ground rules (from Sam)
- Clients never see budgets, spend, margins, payouts or creator costs. The `share` function is the only thing clients reach, and it must never read those tables.
- Secrets live in Supabase secrets or `private.settings`. They never go in the repo or in chat. Don't commit the sheet secret.
- Database changes are additive only: no column or table drops. New tables get RLS (`private.is_team_member()`) and explicit grants to `authenticated`.
- No destructive actions, purchases, account creation or password entry without Sam's explicit OK.
- Regions are named **West** (Americas), **Central** (Europe, Africa, Middle East up to Russia) and **East** (Asia incl. Japan and Australia). Keep those names.
- Copy style: plain words, no jargon, in-app dialogs (`dialog.js` `confirmDialog`). Never use `confirm()` or `prompt()`.

## Agents (`.claude/agents/`, set up 2026-11-26 at Sam's ask)
The main session plans, talks to Sam and commits; it hands work to the cheapest agent that can do it well:
- **scout** (Haiku, low): read-only lookups in code and live data.
- **docs-keeper** (Haiku, medium): CLAUDE.md, pending list, Obsidian vault, cache bumps, migration files.
- **tester** (Sonnet, medium): Playwright at 1440/390 with mocks, CSP smoke, screenshots.
- **builder** (Sonnet, high): features in existing patterns, automations, the code slim-down.
- **architect** (Opus, high): schema/RLS/RPCs, money (invoices, PayPal, payouts), sheet sync, security/privacy, plans and reviews of builder's work.
**"Order 66" (Sam, 2026-12-01):** Sam calls the agents "Order 66". Only when he says "execute order 66" (or otherwise mentions Order 66) does the main session use the agents for the task. If a task could use some or all of the agents and he hasn't said it, do the work without agents and ask him first in one line whether to activate Order 66 (say which agents and why).
**Use agents sparingly (Sam, 2026-11-27: they use too much):** small or single-file changes, quick lookups, cache bumps, CLAUDE.md edits and one-off checks are done in the main session. Start an agent only when the work is big enough to pay for its cold start (a multi-file feature, a schema/money change that needs a careful second look, a full test pass before a big push), and give it one complete brief instead of several small agents. Skip the extra review/test agent when the change is small and already checked. Prefer the cheapest model that does it well; never run parallel agents just to save time.
Rough split of the pending list: builder = 2, 7, 10, 15, 16 and UI parts of 4, 11, 12; architect = 5, 6, 9, 13, 14 and the data side of 4 and 11. Agents never commit or push. Each agent brief names the `docs/` files the agent needs; agents don't read the others.

## Where the details are (read only what the task touches)
- `docs/pending.md`: full notes for each pending item below.
- `docs/stack.md`: hosting, Cloudflare, CSP (`_headers`), fonts, privacy tools, cache-busting.
- `docs/jobs.md`: scheduled jobs (pg_cron).
- `docs/functions.md`: every Edge Function (share, deck-view, creator-portal, vendor-form, paypal-payouts, posts-watch, notify-email, todo, …) and the secret names.
- `docs/sheet-sync.md`: the Campaign Overview sheet sync (the riskiest part: read it before touching anything sheet-related).
- `docs/data-model.md`: tables, views, RPCs and triggers (payouts, invoices, invoice plan, money flags, alerts, clients, creators, PayPal).
- `docs/frontend.md`: which file draws which screen, and UI conventions (pop-ups, page cache, chat, to-do).
- When something changes, update the matching `docs/` file, not this one. Add here only rules from Sam and the pending list.

## Essentials
- Live at **https://os.stellarmusic.dk** (Cloudflare Pages, auto-deploys from `main`; static ES modules, no build step). Supabase project `vmzbpuootzchpdnvtfhb`; the live database is the truth (`supabase/migrations/` is incomplete).
- Strict CSP: own scripts only, no inline handlers, no `javascript:` links, no third-party scripts or fonts (details in `docs/stack.md`).
- Cache-busting `?v=YYYYMMDDx` on every import; bump it everywhere with `grep -rl OLD --include=*.js --include=*.html . | xargs sed -i 's/OLD/NEW/g'`.
- `git pull --rebase` before every push.
- Tests are throwaway Playwright scripts with mocked REST, kept outside the repo. Check every UI change at 1440px and 390px for zero horizontal overflow and zero page errors.

## Pending fixes (Sam's to-do list)
Sam asked: keep these until he asks to solve them, and **list them every time he asks to build or fix something else**. Remove an item only once it's done (here and in `docs/pending.md`). Numbers are Sam's; 1 and 8 were removed.
3. **Influencers.club top-up** only for vetting on the payout sheet and lookalike shortlists (account has no credits).
4. **Live Marketing portal and Advocates Portal into the OS** (Live Marketing's campaigns first, then the Advocates' monthly quota).
5. **Connect Stellar's clipping platform** (decide how its campaigns, spend and views show up).
6. **Security leftovers** from 2026-11-14 (leaked-password switch, deck data clean-up schedule, lawyer review of `privacy.html`, supabase-js update, artist photos into own storage, repo public or not, pg_net schema).
7. **Slim down the code** (dead code, duplicates, unused CSS; nothing may change for users).
9. **Gmail and Google Calendar per team member** (internal Google Workspace app).
10. **To-do next steps** (automatic tasks from campaigns, sharing, "popped up while away", email → suggested tasks).
11. **Proposals and pitched campaigns** (proposal builder + "Pitched" section).
12. **Clients leftovers:** only JG Music's company details are missing (ALT:VISION made its own client and Virgin's empty record removed 2026-12-02; Warner APAC and Warner Music (China) HK are two different companies, kept).
13. **PayPal go-live**: switched to live 2026-12-02 with Sam's OK (live keys checked with PayPal, Payouts permission OK). Left: Sam sends the first small real payment himself and we check it lands as Paid.
14. **Money flow phases 2–4**: built 2026-12-02 (Order 66): credit notes (a person sends, finance makes them), Ran / Didn't run / Stopped early on Finished, on-hold choice, did-it-run and 60-day on-hold flags, flags computed in the DB (`campaign_money_flags`), quarterly check page + sign-in prompt. Left: the Monday DRI email and the quarterly check emails (need the privacy page's team-members section + Sam's OK), switching the quarterly check on (`private.settings.quarter_check`), and what "credit the rest" means on hold (today: the uninvoiced rest isn't creditable).
15. **Creator link flow** (Sam, 2026-12-01): numbered boxes per video built 2026-12-01 (draft → review by Stellar or the client → one link per box → locked; team can reopen a box or add a replacement). Drafts are deleted once the box's link is posted (Sam, 2026-12-02). Real upload test passed 2026-12-02 (live creator page: upload → approve → link → draft file deleted). Still: Instagram links (process-links only reads TikTok/YouTube; Sam plans to ask for the Instagram API, maybe TikTok's too).
16. **Declutter the whole OS** (fewer helper notes, clearer pages; page by page with Sam's OK).
18. **Move off the Campaign Overview sheet** (Sam, 2026-12-01; plan agreed 2026-12-08, see `docs/pending.md`): official tab linked ~10 Dec (only Jhené Aiko Bed Peace (Remix)), two-way until 22 Dec, freeze 22 Dec, import 23 Dec–3 Jan (plus the "CAMPAIGN OVERVIEW 2026" tab as read-only records; invoice dates from Søren's e-conomic invoice list), OS only from 4 Jan. Until then, no other new work on the sync (e.g. skipping refused cells is not built).
19. **Revisit the Clients page** (Sam, 2026-12-02): the new "Not clients yet" section and the deck-domain "Sort out" list work, but the page feels cluttered; tidy it later (fits with 16).

## Standing decisions
- **Obsidian vault (Sam, 2026-12-01):** whenever something worthwhile changes (a feature ships, a decision, a pending item added/done, a new rule), update Sam's vault too, in the same turn, without being asked: `Projects/Stellar OS.md`, the matching `Concepts/` or `Services/` note, and `Log/YYYY-MM-DD.md` (via device_bash at `$HOME/mnt/Samuele Gargiuli`). Skip it for tiny fixes and pure chat.
- **Decided 2026-11-26 (Sam):** client weekly update emails stay written by a person (not built). No ⌘K search. The Business view is item 17. Pending item 8 (campaign chat → Slack) dropped 2026-11-27. Post watcher (old item 1) dropped 2026-12-01: scanning every creator's videos nightly wastes credits when creators send their own links through their personal page; `posts-watch` stays deployed but switched off and unscheduled.
- **Redesign "E" parked (Sam, 2026-12-08: "too much, abort for now"):** mock-ups only, nothing changed in the live OS: design canvas https://claude.ai/artifact/VjXVuA3WYkTWRbmzDqhpNH (directions A–E for Payouts; E = split view + tidy look in Stellar cobalt, periwinkle, one coral pop, orbit + CPH coordinates; plus My work, Tracker, campaign page, Analytics in E). Don't start the live redesign unless Sam brings it back.
- **Glass redesign kept for later (Sam, 2026-12-01):** a clickable mock-up of a glassy cobalt look (frosted window over cobalt glows, icon rail, pill tabs) lives in a private design canvas, https://claude.ai/artifact/3QYEdSksPKXpph7tK1SsoF. Not on the to-do list; no overhaul now. If it comes back: move screen by screen, blur only the window and menus (speed).
- **Privacy policy kept up to date as we go (Sam, 2026-12-02):** whenever a feature changes what personal data the OS collects, who it goes to (a new outside company) or how long it's kept, update `privacy.html` in the same change (plain words, bump "Last updated") and tell Sam in one line; the lawyer review of `privacy.html` is still open (item 6). Updated 2026-12-02: creators section (profile, audience stats, drafts deleted once posted, posted videos, payment details), clients/companies section (contacts, supplier form), retention per kind of data (Danish bookkeeping: 5 years), processors PayPal, Resend (codes + supplier-form link), ScrapeCreators, YouTube Data API, Influencers.club. Not in it yet: team members (alert emails via Resend are switched off; the to-do AI sends task text to Anthropic).
- **Creator payment details live on the roster card, never in a separate section (Sam, 2026-11-24).** The old Google Form answers will NOT be imported (Sam, 2026-11-25): instead each campaign's Payouts tab has "Links for missing details" (one personal link per creator without PayPal/Wise details, copied as "@handle: link" lines). Wise on the creator's one-time form later.
- **Archive, don't delete:** Completed = the archive (Tracker filter "Completed (archive)"). A campaign with a money trail (any PayPal payment, an invoice request that isn't cancelled, a creator marked paid) can't be deleted: `deleteCampaignFlow` and the overview's delete use `moneyTrail()` and offer `archiveInstead()` (sets status `finished`). Campaigns and folders made by mistake (no money trail) can still be deleted. DB backstop: trigger `campaigns_keep_money_trail` (BEFORE DELETE, applied 2026-11-24) refuses deleting a campaign with non-cancelled invoice requests or paid payout rows; PayPal payments block it via FK.

> The brief a coding agent (Claude Code) was given to build this app, kept as written apart from local paths. See the README for what was built.

# Brief: "Mental maths" 60-second competition app

You are a fresh agent. Another Claude Code session (the one that built the Headcount game) wrote this
brief on the user's behalf. The user is Richard; he can see this tab and answer questions here.

## What the user asked for (verbatim)

> create a similar but mental maths competition app where you can invite as many friends as you want
> to compete in a 60 second mental maths competition

"Similar" means: the same kind of app as Headcount (his guess-the-population party game): a
no-accounts web game, a room code plus an invite link, everyone plays on their own device.

## Requirements that follow from that

- A host creates a room and gets a short code and an invite link. Friends join from their own
  laptops or phones. **No fixed small player cap**: "as many as you want". Pick a sensible technical
  ceiling (say 50 to 100), say what you picked, and make sure the app stays correct up to it.
- One round: **60 seconds** of mental maths. Everyone gets the **same questions in the same order**
  (fair), starting at the **same moment** (the clock must be set by the server, not each device, so
  a slow phone cannot get extra time). Late arrivals after the start cannot join.
- Each player answers as many questions as they can. A live standings table shows scores while the
  game runs and a final ranking at the end. Do not show other players' answers, only scores.
- Mental maths means: addition, subtraction, multiplication, division (whole-number answers),
  maybe squares. Offer a difficulty choice at room setup (e.g. easy, medium, hard) that changes
  number sizes. Answers are typed on a number pad / keyboard and submitted instantly (auto-advance
  on Enter, or on a correct match if you can do it without allowing guessing by spamming).
- The question stream must not be guessable or spoilable: never ship future questions or answers
  to the client before they are needed, and have the server (not the browser) judge answers.

## Decisions the user did not make (pick sensibly, say what you picked, or ask him)

- Scoring: points per correct answer, penalty or none for a wrong answer, streak bonus or none,
  difficulty weighting. Keep it simple enough to explain in one line on screen.
- Ties: how a tied game is settled (suggest: more correct answers, then fewer wrong, then shared).
- Solo practice mode and a daily challenge: only if cheap; the core is the multiplayer room.
- Rematch with the same group (Headcount has this; it was well liked).

## Reuse from Headcount (read only)

The previous app is at `population-guess` (live at
https://population-guess.vercel.app). **Read it, do not edit it.** Worth studying before you design:

- `index.html` and `app.js`: the look and feel and the screen flow he approved.
- `api/room.js` and `api/_store.js`: the room API. State is an append-only pile of tiny marker
  files in a private Vercel Blob store (so concurrent writers cannot overwrite each other), read
  back by listing. A local in-memory store backs `scripts/dev.js` for testing. Note what it does
  and does not do well. **A 60-second game with many players answering several times a second is a
  much higher write rate than Headcount**: Blob list-and-read polling may not hold up. Decide
  deliberately how to keep many players in sync (for example: compute the score from a signed or
  counted marker per answer, poll the standings less often than you accept answers, or use a
  different store). Measure it with simulated players before claiming it works.
- `tests/`: unit tests for the rules and the room API. Keep that standard.

## House style

Same as Headcount, but give this game its own identity (not a clone):

- HTML + Tailwind CSS (CDN) + Lucide icons; no build step.
- Deep off-black background (around #0A0A0C), one warm subtle accent (pick a different accent from
  Headcount's coral), high-contrast readable type. No pure white, no neon gradients.
- Softly rounded corners, ultra-thin borders, clean Inter-like sans, tight tracking on headings,
  generous line-height, smooth transitions on every interactive state.
- Fully responsive from phone to ultra-wide. The phone is the main device: the number input and a
  big tap-friendly pad must work well on a small screen with the on-screen keyboard open.
- Semantic HTML, keyboard support, `prefers-reduced-motion` respected.

## Constraints

- Build in this directory: `mental-maths`.
- Do not edit `population-guess`, `vsl-stock-league`
  or `turkey-app`.
- **Do not deploy or publish anything without Richard's go-ahead**; offer it when you are done. If
  he says yes: create a new Vercel project from this directory (`npx vercel link --yes`), a private
  Blob store (`npx vercel blob create-store <name> --access private --yes`), deploy with
  `npx vercel deploy --prod --yes`, then check the live URL anonymously. Do not reuse the
  Headcount project or its Blob store.
- Anything that listens on a port or becomes reachable by other people (a dev server, a deploy, a
  public API) falls under the `builder-security` skill: read it first. Local preview servers bind to
  `127.0.0.1` only. A public anonymous API needs input validation, size limits and some thought about
  abuse (anyone can open rooms or post answers): say what you did about it.
- The Mac is short on disk. No large downloads or heavy dependency trees.
- Keep your test artefacts (screenshots, scripts) out of the project folder when you are done.

## Done means

You have played full games in real browsers, with **at least four players at once** across desktop
and phone widths (separate browser contexts), including: a simultaneous start, the server clock
ending the round for everyone together, correct scoring, a tie, a player joining late (refused) and a
player closing their tab mid-game. You have also load-tested the room API with many simulated
players (state how many, and the result). Automated tests pass. Report what you built, what you
decided on the open points above, how it holds up under load, and anything you could not verify.

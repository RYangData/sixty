# Sixty

A 60-second mental-maths race for any number of friends (up to 100 per room). The host opens a room and shares the code or invite link, and everyone plays on their own phone or laptop. They all get the same questions in the same order, starting at the same moment, and a live table shows the scores.

The interesting part is keeping it fair and fast on a serverless backend with no database:

- The clock is the server's, not the phone's.
- Future questions never reach the browser.
- The server judges every answer.
- A full room of players answering several times a second costs one storage write per answer.

I built it with a coding agent (Claude Code), from the brief in [`docs/agent-brief.md`](docs/agent-brief.md). It follows on from [Headcount](https://github.com/RYangData/headcount).

There is no public deployment listed for this one.

## Run it

```bash
npm install
npm run dev        # http://127.0.0.1:8765, in-memory store, loopback only
npm test           # rules, room API, rate limits, node --test
```

No build step. To deploy your own copy, attach a **private** Vercel Blob store (sets `BLOB_READ_WRITE_TOKEN`) and optionally set `MM_SECRET` (see `.env.example`).

## How it works

- **Signed seats and round tokens.** A seat and a round token are HMAC-signed, so the server can check an answer without reading the store first. It then works out the question from the room's seed, judges it and records one marker. The question generator is keyed with the server secret, so a client cannot work out what is coming.
- **Standings are one listing.** Every answer is an empty marker named for room, player, question and result, and the scoreboard is a single prefix listing. Polls that land within the same second share it.
- **A public, anonymous API with limits.** There are no accounts, so input is validated and each network gets an hourly allowance: 15 rooms and 250 joins. The host can remove a stranger from the lobby, and late arrivals cannot join a game already running.
- **Scoring in one line:** +1 for a correct answer, −1 for a wrong one, skipping is free. Only the first answer to a question counts. Ties go to more correct answers, then the place is shared.
- **Difficulty and operation** are chosen per room (easy, medium or hard; add, subtract, multiply, divide or mixed with squares). Every answer is a whole number ≥ 0, so the number pad needs no minus key.

## Known limits

- The rate limit keys on `x-forwarded-for`, which is good enough behind Vercel's proxy but not a defence against a determined abuser.
- Tailwind is loaded from its CDN build, which Tailwind recommends for prototypes; fonts come from Google Fonts and icons from unpkg.
- I have not load-tested this staged copy. The tests cover rules, the room API and rate limits against the in-memory store.

## Credits

See [CREDITS.md](CREDITS.md). Code: MIT, see [LICENSE](LICENSE).

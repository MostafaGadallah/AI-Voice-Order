# AI Voice Order

A small Arabic voice-ordering demo: a visitor speaks an order in Egyptian Arabic, the assistant answers back out loud, and the cart is built and priced on the server.

This is a personal demo with a fictional menu for portfolio and testing use. It is not work for a real restaurant, and nothing it does reaches a real business.

Repo: <https://github.com/MostafaGadallah/AI-Voice-Order>

![The menu page](docs/screenshot-menu.png)

![The menu list](docs/screenshot-menu-list.png)

## What it does

- Mobile-first page with an 8-item Arabic menu, prices, and `نفذت` on sold-out items.
- Mic button: the browser records with `MediaRecorder` (webm or ogg), the server transcribes it with Groq Whisper, and an LLM turns the transcript into cart changes through tools (`get_menu`, `add_to_cart`, and `flag_off_topic` for the scope guard).
- The assistant replies in Egyptian Arabic, asks the follow-ups a real order needs (quantity, spice level, a drink), and refuses sold-out items instead of adding them.
- Every price and the total come from SQLite, never from the model. The reply is spoken with the browser's `speechSynthesis`, using an Arabic voice when the browser has one.
- A text box next to the mic does the same thing without audio, which is handy for testing.
- Before the final confirm the page collects name, Egyptian mobile, delivery address, and an optional email. The order is stored in SQLite and shown on screen. Nothing is sent by WhatsApp, email, or anything else.
- Everything runs from one Express server. No Docker, no external database, no build step.

| Cart | Checkout | Order |
| --- | --- | --- |
| ![Cart](docs/screenshot-cart.png) | ![Checkout](docs/screenshot-checkout.png) | ![Order](docs/screenshot-order.png) |

## Stack

| Part | Choice |
| --- | --- |
| Server | Node 18.17+ and Express 4 |
| Storage | SQLite through `better-sqlite3` (menu, carts, sessions, orders, counters) |
| Frontend | Plain HTML/CSS/JS served by the same server, mobile-first, RTL |
| Speech to text | Groq `whisper-large-v3-turbo`, `language=ar` |
| Model | Groq `openai/gpt-oss-120b` with tool calling (`reasoning_effort=low`) |
| Reply voice | Browser `speechSynthesis`, `ar-EG` voice when available |

Model ids, the audio endpoint, and the tool-calling shape were checked against the Groq docs on 2026-12-25.

## Run it

```bash
git clone https://github.com/MostafaGadallah/AI-Voice-Order.git
cd AI-Voice-Order
npm install
cp .env.example .env        # Windows: copy .env.example .env
# put your key in .env: GROQ_API_KEY=gsk_...
npm run dev
```

Then open http://localhost:3000.

Get a key at <https://console.groq.com/keys>. The free tier is enough for this demo.

### Test it without a key

```bash
# in .env
MOCK=1
```

`MOCK=1` runs the whole flow with a rule-based stand-in for the model and canned transcripts: no API calls, no key, no quota. The page shows a small `MOCK` chip so you can tell which mode is running.

```bash
npm run test:mock     # end-to-end walkthrough in MOCK=1
npm run test:shape    # checks the real Groq request shapes against a local stub
npm test              # both
```

`test:mock` starts its own server on a temp database and walks the whole flow: the order, the spice follow-up, the sold-out refusal, the 8-turn session cap, the per-IP limits, the daily API cap, the scope guard, the cooldowns, and every checkout validation. `test:shape` runs the real (non-mock) code path against a local stub that speaks Groq's documented protocol, so it can verify the multipart transcription request, the chat payload, the tool loop, and the error mapping without a key.

## How a turn works

1. The browser posts the recorded blob to `POST /api/turn/voice` with the session id in `X-Session-Id`.
2. The server checks the cooldown, the session turn budget, the daily API budget, and the per-IP voice limit before spending anything.
3. A cheap pre-filter catches obviously out-of-scope questions without calling the model at all.
4. Groq Whisper transcribes with `language=ar`.
5. The chat model gets a system prompt with the menu and three tools: `get_menu`, `add_to_cart`, `flag_off_topic`. Tool results are computed in SQLite: the model picks an item id, the server decides price, availability, quantity limits, and the total.
6. The server appends its own total sentence if the reply does not mention the right number, and returns the cart, the reply, and the remaining turns.
7. The page renders the cart, speaks the reply, and updates the counters.

## Rate limits and the scope guard

All of it is enforced on the server and stored in SQLite (`api_usage`, `ip_events`, `ip_cooldowns`, plus counters on `sessions`). The browser cannot raise a limit by asking again.

| Limit | Default | Env var | Behaviour when hit |
| --- | --- | --- | --- |
| Turns per session | 8 | `SESSION_MAX_TURNS` | The session closes with a short line; the cart can still be confirmed. |
| Sessions per IP per day | 3 | `SESSIONS_PER_IP_PER_DAY` | New sessions refused with a message and the sample conversation. |
| Voice requests per IP per hour | 10 | `VOICE_PER_IP_HOUR` | Voice refused with the minutes left; the text box still works. |
| Groq calls per day (global) | 70 | `DAILY_API_CAP` | No API call is made; the page says the demo is done for today and shows the menu plus the walkthrough. |
| Reserve under the cap | 8 | `DAILY_API_RESERVE` | Once fewer than this many calls remain, new turns stop instead of starting one that cannot finish. |
| Off-topic turns per session | 3 | `OFFTOPIC_SESSION_LIMIT` | Third strike closes the session with a short closing line. |
| Off-topic sessions before a cooldown | 2 | `OFFTOPIC_SESSIONS_COOLDOWN` | The IP is blocked for `COOLDOWN_MINUTES` (60). |
| Off-topic sessions for a day block | 3 | `OFFTOPIC_SESSIONS_DAY` | The IP is blocked until midnight. |

Why 70: Groq's free tier allows 100 requests per day per model, and one voice turn is one transcription plus up to three chat calls, so 70 calls keeps a margin. A turn is only started if a full turn still fits under the cap.

The scope guard is the assistant being for orders and complaints only. Anything else ("what is the largest sea in the world") gets one short refusal and nothing more, and the turn is counted as a strike instead of spending the visitor's order turns. A question with no menu item, no order verb, and no complaint wording is caught before any API call; the model can also flag it with the `flag_off_topic` tool, and its answer is then replaced by the fixed refusal.

## Checkout

`POST /api/confirm` takes `{ session_id, customer: { name, phone, address, email } }`.

- `name`: 2 to 60 characters.
- `phone`: Egyptian mobile (`01` + `0/1/2/5` + 8 digits) or a landline (`0` + area code). Spaces, dashes, `+20`, `0020`, and Arabic-Indic digits are normalized, and the stored value is the local form, for example `01024355185`.
- `address`: required, at least 6 characters.
- `email`: optional, basic shape check when filled.

Field errors come back as `errors: { field: message }` and are shown inline in the sheet. A confirmed order is stored with the customer fields and rendered as a text summary on screen. Confirming twice returns the same order instead of creating a second one.

## API

| Route | What it does |
| --- | --- |
| `GET /api/menu` | Menu with prices and availability. |
| `POST /api/session` | New session, subject to the per-IP limits and the cooldown. |
| `GET /api/session/:id` | Cart, turns left, order id. |
| `POST /api/turn/voice` | Raw audio body, session id in `X-Session-Id`. |
| `POST /api/turn` | `{ session_id, text }`, no audio. |
| `POST /api/confirm` | Checkout details, returns the order. |
| `GET /api/health` | Mode, models, remaining daily budget. |

## Things to know

- **The mic needs a secure context.** `http://localhost` counts as secure; opening the page from your phone over `http://192.168.x.x` does not, and `getUserMedia` will be blocked. Use a tunnel (for example `cloudflared tunnel --url http://localhost:3000`) if you want to try it on a phone.
- **iOS Safari** only allows speech that starts inside a user gesture. The mic tap primes `speechSynthesis` with a silent utterance so the reply can speak later; if the reply is still silent on an old iOS version, tap once more.
- **No Arabic voice installed** means the reply is spoken by the default voice, and the page shows a one-line note about where to add one (Windows: Settings, Time and Language, Speech).
- **The demo sends nothing.** No WhatsApp, no email, no payment. The order sits in `data/app.db`.
- **The `.env` file is not committed.** Only `.env.example` is, with an empty key.
- The daily counters reset on the server's local date.

## Project layout

```
server.js              Express routes, static files, confirm validation
src/config.js          env loading, mode, model ids
src/menu.js            the 8-item seed menu (piasters, aliases for the mock)
src/db.js              SQLite schema, migrations, cart and order queries
src/limits.js          API budget, per-IP counters, strikes, cooldowns
src/groq.js            transcription and chat completions calls
src/agent.js           system prompt, tools, tool loop, scope guard, turn handling
src/mock.js            rule-based stand-in for the model (MOCK=1)
src/validate.js        Egyptian phone and customer validation
public/                index.html, styles.css, app.js
test/walkthrough.mjs   end-to-end in MOCK=1
test/shape.mjs         real request shapes against a local Groq stub
test/sample.webm       one second of audio used as the recorded blob in tests
docs/                  screenshots used above
```

## Repo workflow

The first commit went straight to `main` because the repository was empty. After that, nothing is pushed to `main` directly: every change goes on a branch and lands as a pull request I review and merge myself.

## Not included

No payments, no order status tracking, no admin page, no accounts, and no deployment setup. Orders live in the local SQLite file.

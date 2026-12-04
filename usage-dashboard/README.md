# Provider Usage Dashboard

One local page that shows what you have at each inference provider: does your
key work, which models it can see, documented rate limits, live rate-limit
headers, balance, and recent usage where the provider offers an API for it.

Providers: Meta, OpenAI, Anthropic, Google (Gemini), Xiaomi MiMo, Zhipu, xAI.

## Run it

```bash
cd usage-dashboard
npm start
```

Then open http://127.0.0.1:3457 in your browser. Set `PORT` to change the port.

No dependencies. Node 18 or newer. The server only listens on 127.0.0.1.

## How it works

Paste one API key per provider. Keys are stored in `data/keys.json` (mode 600,
git-ignored) and never sent back to the browser. Each "Check" calls the
provider live from the server and shows the result.

No provider lets an app find your account by email alone, so API keys are the
only way to read your limits and usage. Google sign-in would only prove who you
are; each provider still needs its own key.

## What each provider supports

| Provider  | Key check | Models | Balance | Usage | Live limit headers |
|-----------|-----------|--------|---------|-------|--------------------|
| Meta      | yes       | yes    | no API  | no API | yes               |
| OpenAI    | yes       | yes    | no API  | admin key | yes            |
| Anthropic | yes       | yes    | no API  | admin key | yes            |
| Google    | yes       | yes    | no API  | no API | no                 |
| Xiaomi    | yes       | best-effort | yes (sk-) | yes, daily (sk-) | best-effort |
| Zhipu     | yes       | yes    | best-effort | no API | best-effort   |
| xAI       | yes       | yes    | mgmt key + team | console only | yes      |

Documented limits are shown from each provider's docs where available and
linked, so you can confirm numbers that change over time.

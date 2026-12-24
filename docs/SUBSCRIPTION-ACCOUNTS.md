# Subscription accounts in Aura Code + Aura Harness (Dec 2026)

Both apps share one credential home, `~/.aura/`:

| Store | Purpose |
|---|---|
| `keys.json` | Flat env-style keys (mirrors the active pool key per provider) |
| `key_pools.json` | Per-provider key pools: `ENV → [{label, key, enabled}]` — two Gmail slots (`milodule3@gmail.com`, `leanproiq@gmail.com`) per provider |
| `key_pool_state.json` | Cooldowns + active-key fingerprint per pool (shared failover state) |
| `accounts/qwen/<label>.json` | Qwen Code OAuth subscription token per Gmail |
| `accounts/claude/<label>/.credentials.json` | Claude subscription OAuth credential per Gmail (also usable by the official `claude` CLI via `CLAUDE_CONFIG_DIR`) |
| `accounts/state.json` | Active login account + cooldowns per family |

Failover is automatic in both apps: a quota/auth failure (402 balance,
429 daily limit, 401/403 key rejected) benches that account and retries on
the next healthy one. In Aura Code the resilient provider rebuilds itself
on the rotated key/login; in Aura Harness `keypool.rs` walks the same
pools per request. Inspect everything with:

```bash
aura accounts          # pools + login subscriptions, masked
aura login             # OAuth login status
```

## ChatGPT / Codex

Use a distinct label for each ChatGPT sign-in.

```sh
aura login chatgpt --account personal
aura login chatgpt --account second-account
aura accounts
aura -m codex/gpt-5.3-codex "Review this project"
```

In Aura Harness, open **Settings → Model & Providers → ChatGPT accounts**.
Sign in for each label, then select a model under **ChatGPT (subscription)**
in the model factory. Harness uses the installed Aura Code provider and shares
its pool under `$AURA_HOME/accounts/codex/` (default `~/.aura/accounts/codex/`).
The current Codex CLI sign-in remains available when the pool is empty.

Both apps refresh expired logins, honor provider cooldowns, and switch when an
account is limited or its authentication is rejected. A retry can send the
current conversation to the next signed-in account. Use only accounts whose
owners authorize that access. Manage local sign-ins with
`aura accounts remove codex <label>`. The shared store uses Linux `flock` to
serialize refreshes across the two apps.

## Qwen / Alibaba (chat.qwen.ai)

Three distinct products — do not mix keys and endpoints:

| Product | Key | Endpoint | Models in Aura |
|---|---|---|---|
| Qwen PAYG (Model Studio Intl) | `sk-…` (`DASHSCOPE_API_KEY`) | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `qwen/qwen3.8-max`, `qwen/qwen4-max`, `qwen/qwen3.7-plus`, `qwen/qwen3.8-flash` |
| Alibaba Coding Plan (legacy) / Token Plan Personal | `sk-sp-…` (`ALIBABA_API_KEY`) | Coding: `https://coding-intl.dashscope.aliyuncs.com/v1` · Token Plan: `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` (set `ALIBABA_BASE_URL`) | `alibaba/qwen3.7-plus`, `alibaba/qwen3.6-plus`, `alibaba/qwen3.5-plus`, `alibaba/kimi-k2.5`, `alibaba/glm-5`, `alibaba/MiniMax-M2.5` |
| chat.qwen.ai Plus/Pro subscription | OAuth, no key (`qwen-oauth/…`) | `https://api.qwen.ai/compatible-mode/v1` | `qwen-oauth/qwen3.8-max`, `qwen-oauth/qwen3.8-flash`, `qwen-oauth/qwen4-max` (Aura Code only) |

- Sign in per Gmail: `aura login qwen --account milodule3@gmail.com` and
  `aura login qwen --account leanproiq@gmail.com` (needs an active Plus/Pro
  subscription on that Qwen account; the pre-2026-04-15 free OAuth tier is
  shut down). Aura Code only — Aura Harness has no Qwen OAuth client; there,
  use the PAYG or plan-key pools above.
- PAYG free quota: new Singapore workspaces get ~1M free tokens per
  eligible model for 90 days (`qwen3.8-max`, `qwen4-max`, `qwen3.7-plus`,
  `qwen3.8-flash` still carry it). Enable **Free Quota Only** in the
  Model Studio console to avoid surprise PAYG billing afterwards.
- Coding/Token Plan keys are `sk-sp-…` and restricted to interactive
  coding tools; PAYG `sk-…` keys do not work on those endpoints (401) and
  plan keys do not work on PAYG endpoints.
- Current local state (Dec 2026): the milodule3 DashScope key is a valid
  PAYG Intl key, but that Alibaba account is in arrears (`Arrearage`
  error on every model). Fix: settle the account, or register the
  leanproiq Gmail as a fresh Model Studio (Singapore) workspace, create a
  PAYG key, and paste it into the `leanproiq@gmail.com` slot of
  `DASHSCOPE_API_KEY` in `aura accounts` / the setup UI.
  Console: https://www.alibabacloud.com/help/en/model-studio/get-api-key

## DeepSeek

- API-key only (no subscription, no free credits for new accounts):
  `DEEPSEEK_API_KEY` pool, `https://api.deepseek.com/v1`, models
  `deepseek/deepseek-chat`, `deepseek/deepseek-reasoner`, bare
  `deepseek-flash` / `deepseek-v4-pro`.
- Balance check: `GET https://api.deepseek.com/user/balance`.
- Current local state: milodule3 key is valid but the account balance is
  empty (402 Insufficient Balance — the pool already benched it). Top up at
  https://platform.deepseek.com (PayPal/card), then create a second key
  under the leanproiq Gmail account and fill its pool slot. Cheapest
  official DeepSeek access remains OpenCode Go (`go-anthropic/…` with
  `OPENCODE_GO_API_KEY`, already pooled for leanproiq).

## Anthropic (Claude)

Two credential kinds, in priority order in Aura Code:

1. **API key** (`ANTHROPIC_API_KEY` pool): prepaid Console credits
   (minimum $5). `~/.claude.json` `primaryApiKey` is mirrored into the
   milodule3 pool slot automatically by `resolveAnthropicLogin`. No free
   tier exists for new Console accounts.
2. **Claude subscription OAuth** (`claude-oauth/…` in Aura Code): a
   Pro/Max/Ultra/Team sign-in. Per Gmail:
   `aura login claude --account leanproiq@gmail.com`. Note Anthropic's
   2026 terms prohibit routing third-party traffic through subscription
   OAuth — the supported programmatic routes are Console API keys
   (including the monthly API credits bundled with Max/Ultra/Team after a
   7-day claim wait) or cloud providers. Aura Harness uses the API-key
   pool only.
- Current local state: the milodule3 `primaryApiKey` is valid but its
  prepaid credit balance is too low (400 "credit balance is too low").
  The leanproiq slot is ready — add credits to that Console org (or claim
  Max/Ultra monthly API credits) and paste its key into the
  `ANTHROPIC_API_KEY` leanproiq slot. Console:
  https://console.anthropic.com/settings/keys

## Other free-quota providers (verified live Dec 2026)

Registration-only free inference, all already wired as pools/descriptors
in both apps. "2×" = both Gmail keys present and verified working.

| Provider | Free allowance | Status here |
|---|---|---|
| NVIDIA NIM (`nvidia/…`) | Free endpoints, ~40 RPM, no card | **2× working** (both keys, 200) |
| Google AI Studio (`gemini/…`, GOOGLE_API_KEY) | Free tier per model/project, no card | **2× working** (both keys, 200) |
| Groq (`groq/…`) | Free plan RPD/RPM limits (cutting to 100 RPD/model on 2026-12-14), no card | **2× working** (both keys, 200)* |
| OpenRouter `:free` (`openrouter/…`) | 50 free calls/day, 1000/day after ≥$10 lifetime credits | **2× working** (both keys, 200) |
| Kilo anonymous (`kilocode/…` free models) | ~200 req/hour/IP, no signup | Working (200, no key) |
| OVHcloud (`ovhcloud/…`) | Anonymous lane 2 RPM/IP/model, no key | Working (200, no key) |
| Cohere (`cohere/…`) | Trial key 1,000 calls/month, no card | Working (200) |
| Zhipu GLM (`zhipu-coding/…`) | `glm-4.7-flash` free; Coding Plan subscription quota | Key valid; weekly Coding Plan limit exhausted until 2026-12-15 |
| Xiaomi MiMo (`mimo-v2.6-pro`, tp- key) | Token Plan credits | Working (200 on token-plan-sgp) |
| Cloudflare Workers AI (`cloudflare/…`) | 10,000 Neurons/day free | **Blocked**: `CLOUDFLARE_BASE_URL` still contains the literal `ACCOUNT_ID` — paste the real account ID from dash.cloudflare.com → Workers AI |
| Cerebras (`cerebras/…`) | $5 credit only after adding a payment method | 402 payment required |
| GMI Cloud (`gmi/…`) | Rotating $0 models on free accounts | Key valid; 402, no $0 models active right now |
| SambaNova / Together / Llama API | — | Stored keys rejected (401) — re-issue keys if wanted |
| Mistral (`mistral/…`) | No free API quota (chat-only free mode) | 402 needs prepaid credits |

\* Groq answers bare HTTP clients with Cloudflare 403 (error 1010);
Aura Code's SDK sends its own User-Agent and works. Direct curl tests
need a browser-like `User-Agent` header.

Second-account slots ready to fill (create the key under the leanproiq
Gmail, paste into the pool): DeepSeek, Anthropic, DashScope, Alibaba —
see the per-provider sections above. Providers whose leanproiq slot is
already filled and live: NVIDIA, Google, Groq, OpenRouter, OpenCode,
OpenCode Go.

## Next manual steps (browser, ~2 min each)

1. **Alibaba**: settle arrears on the milodule3 Model Studio account, or
   register leanproiq as a new Singapore workspace → PAYG `sk-` key →
   `DASHSCOPE_API_KEY` leanproiq slot. Optional: buy Token Plan Lite
   ($6, promo $3) → `sk-sp-` key → `ALIBABA_API_KEY` slot (both Gmails).
2. **DeepSeek**: top up milodule3 balance; create key as leanproiq →
   pool slot. https://platform.deepseek.com/api_keys
3. **Anthropic**: add credits (or claim Max/Ultra monthly API credits)
   for milodule3 org; create key as leanproiq org → pool slot.
   For subscription OAuth in Aura Code: subscribe Claude on the
   leanproiq Gmail, then `aura login claude --account leanproiq@gmail.com`.
4. **Qwen subscription**: subscribe Plus/Pro as leanproiq at
   chat.qwen.ai, then `aura login qwen --account leanproiq@gmail.com`
   (and the same for milodule3 if not subscribed).
5. **Cloudflare**: replace `ACCOUNT_ID` in `CLOUDFLARE_BASE_URL` with the
   real account ID (dash.cloudflare.com → Workers AI → REST API snippet).

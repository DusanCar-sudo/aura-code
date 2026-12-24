# Qwen subscription (chat.qwen.ai Plus/Pro) in Aura Code

Aura Code connects to your Qwen Plus/Pro subscription with no API key, the
same way it rides your ChatGPT, Claude, and Gemini logins.

## Quick start

```bash
aura login qwen
```

Approve the code in the browser (same Qwen account subscribed at
chat.qwen.ai), then use a subscription model:

```bash
aura --model qwen-oauth/qwen3.8-max "hello"
```

Aliases `qwen-sub/…` and `qwen-code/…` route to the same subscription
gateway. Inside the REPL, `/login qwen` and `:model` work too.

If the Qwen Code CLI (`qwen`) is already signed in (`/auth` →
Qwen Account with Subscription), Aura reuses `~/.qwen/oauth_creds.json`
automatically — no second login needed. Aura never writes to that file;
rotated tokens go to its own `~/.aura/qwen-auth.json`.

## Endpoints and headers

- Gateway: `https://api.qwen.ai/compatible-mode/v1` (OpenAI-compatible).
- Override: `QWEN_OAUTH_BASE_URL` (e.g. a DashScope region endpoint — the
  OAuth token works there too).
- Every auth and model request carries `User-Agent: QwenCode/…`; without it
  Aliyun WAF answers 405 + HTML.
- Explicit token (CI, scripts): `QWEN_OAUTH_TOKEN`, with
  `QWEN_OAUTH_REFRESH_TOKEN` for auto-refresh.

## Alibaba and DeepSeek

- Alibaba Qwen is the same vendor: the subscription above IS the Alibaba
  path. The pay-as-you-go alternative stays as-is —
  `alibaba/…` with `ALIBABA_API_KEY`, `qwen/…` with `DASHSCOPE_API_KEY`.
- DeepSeek has no subscription OAuth (chat.deepseek.com exposes no CLI
  login), so it stays API-key based: `deepseek/…` with `DEEPSEEK_API_KEY`
  from https://platform.deepseek.com/api_keys.

## Harness

Swarm, spawner, tiered-context, and the gazelle memory writer all build
through `createProvider()`, so `qwen-oauth/…` works there unchanged —
pass it as the agent/harness model the same way as any other model id.

The separate Rust **Aura Harness** has no Qwen OAuth client; there, use
the DashScope PAYG pools (`qwen/…`) or Alibaba plan keys (`alibaba/…`,
Coding/Token Plan endpoints). See `docs/SUBSCRIPTION-ACCOUNTS.md` for the
full multi-account picture (milodule3 + leanproiq key pools and login
subscriptions shared via `~/.aura`).

import chalk from "chalk";
import { CHROME, TEXT_DIM_HEX, FAINT_HEX } from './diamond.js';

export function printHelp() {
  console.log(`
${CHROME.bold('  aura')} ${chalk.hex(TEXT_DIM_HEX)("— Aura Code: model-agnostic AI coding agent")}

  ${chalk.hex(FAINT_HEX)('Usage:')}
    aura ${chalk.hex(TEXT_DIM_HEX)('"<task>"')}                           Run a single task
    aura ${chalk.hex(TEXT_DIM_HEX)('serve')}                              Start the HTTP API server
    ${chalk.hex(TEXT_DIM_HEX)('webaura')}                                 Start the web client and open it
    aura ${chalk.hex(TEXT_DIM_HEX)('serve --lan')}                        Also serve phones over Wi-Fi (TLS, pinned)
    aura ${chalk.hex(TEXT_DIM_HEX)('serve --tailscale')}                  Also serve phones on any network, via Tailscale
    aura ${chalk.hex(TEXT_DIM_HEX)('serve --allow-plugin-install')}        Let the web client install plugins (unsandboxed)
    aura ${chalk.hex(TEXT_DIM_HEX)('serve --allow-api-keys')}             Let it set API keys even over --lan/--tailscale
    aura ${chalk.hex(TEXT_DIM_HEX)('serve --no-api-keys')}                Refuse API-key changes even on localhost
                                            (off by default: plugins run unsandboxed)
    aura ${chalk.hex(TEXT_DIM_HEX)('sidecar')}                            Engine over stdio (NDJSON) — see docs/PROTOCOL.md
    aura ${chalk.hex(TEXT_DIM_HEX)('devices')}                            List phones paired to this desktop
    aura ${chalk.hex(TEXT_DIM_HEX)('devices add <name>')}                 Pair a phone; prints its token once
    aura ${chalk.hex(TEXT_DIM_HEX)('devices revoke <id>')}               Cut a phone off
    aura ${chalk.hex(TEXT_DIM_HEX)('setup')}                              Configure provider, model, and API key
    aura ${chalk.hex(TEXT_DIM_HEX)('setup --web')}                        Same, as a browser page (used by installers)
    aura ${chalk.hex(TEXT_DIM_HEX)('--interactive')}                      Start interactive REPL
    aura ${chalk.hex(TEXT_DIM_HEX)('--gazelle')}                          Lean conversational mode (no tools; cloud model)
    aura ${chalk.hex(TEXT_DIM_HEX)('--models')}                           List available models

  ${chalk.hex(FAINT_HEX)('Options:')}
    --model, -m <id>         Model to use (default: from ~/.config/aura-code/config.json)
    --api-key <key>          API key (overrides env var)
    --base-url <url>         Custom API endpoint (for Ollama, proxies, etc.)
    --effort <level>         Reasoning effort: none, minimal, low, medium, high,
                             xhigh, max (env: AURA_EFFORT; :effort in the REPL).
                             Folded to the target's ceiling; "none" stops thinking.
    --auto                   Auto-approve all tool calls (no confirmation)
    --readonly               Read-only mode (no file writes or shell commands)
    --sandboxed              Run inside a kernel-enforced sandbox: Aura's own install is
                             read-only and writes outside the project fail at the OS level.
                             Linux + bubblewrap only; refuses rather than pretending elsewhere.
                             Cannot be combined with --computer.
    --computer               Enable computer use: screenshots + real mouse/keyboard.
                             Also needs AURA_COMPUTER_USE=1, and a one-time
                             disclosure you must accept. Or skip both and type
                             :compon in the session (:compoff to turn it back
                             off). Run aura --doctor to check the runtime deps.
                             Linux only for now.
    --gazelle                Lean conversational mode: no tools, no project context
    --mode gazelle           Same as --gazelle (env: AURA_MODE=gazelle)
    --cwd <path>             Working directory (default: current)
    --add-dir <path>         Allow file tools in another directory (repeatable)
    --models                 List all known model IDs
    --verbose                Show full tool calls, results, and uncondensed thoughts (default: compact)
    --no-session             Disable conversation history persistence
    --new-session            Force a fresh session (ignore any prior history)
    --resume [id]            Resume latest session, or a specific session by ID
    --chat-id <id>           Attach to a specific chat ID (creates if missing)
    --list-sessions          List all saved sessions for this project
    --no-setup               Skip the first-run setup wizard
    --reset-setup            Wipe saved config and re-run the setup wizard
    --orchestrate            Force multi-agent orchestration mode
    --architect "task"       Blueprint mode: plan-only, no code written, produces blueprint
    --blueprint <id>         Show a saved blueprint by ID
    --blueprints             List all saved blueprints
    --build [id]             Full orchestrated build; --build <id> builds from blueprint
    --plan                   Preview execution plan before running
    --verify                 Verify output after task; retry up to --max-verify-retries times
    --max-verify-retries <n> Max verification retries (default: 3)
    --test-command <cmd>     Shell command run as part of verification (e.g. "npm test")
    --max-turns <n>          Max agent loop turns before stopping (default: 150; 0 = unlimited)
    --moa                    Mixture of agents: parallel read-only domain perspectives + synthesis (exploratory tasks only)
    --image <path>           Attach an image to the initial message (repeatable; png/jpg/webp/gif)
    --analyze                Mine session history for weakness patterns; save report
    --propose-harness        Generate system-prompt patches from weakness report
    --apply-harness <id>     Apply a proposal patch; reverts if tests fail
    --doctor                 Scan Aura itself for issues (build, config, deps, env, git)
    --doctor --fix           Scan and attempt auto-repairs (rebuild, restore, reinstall)
    --doctor --offline       Skip the network version check
    --workflow <name> ...    Create and run a sequential workflow with named steps
    --resume-workflow <id>   Resume a paused/failed workflow from last completed step
    --workflows              List all persisted workflows
    --profile local          Use local Ollama model (no API key required)

    --rate-limit-rpm <n>     Cap requests per minute (default: 0=unlimited, Google: 30)
    --rate-limit-tpm <n>     Cap tokens per minute (Google only; default: 0=unlimited)
    --max-retries <n>        Max retry attempts on 429/5xx (default: 5, Google: 6)
    --fallback <model>       Fallback model if primary exhausts retries (repeatable)
    --verify                 Enable post-task verification with automatic retries

  ${chalk.hex(FAINT_HEX)('Resilience:')}
    All API calls automatically:
    1. Honour Retry-After / Google's retryDelay on 429s
    2. Back off with exponential + jitter (capped at 60s)
    3. Trip a circuit breaker after 5 consecutive failures
    4. Fail over to the next --fallback model if retries exhaust
    5. Pace requests when --rate-limit-rpm / --rate-limit-tpm is set

  ${chalk.hex(FAINT_HEX)('Project config (.aura.json):')}
    {
      "model": "claude-sonnet-4-5-20251001",
      "mode":  "auto",
      "providers": [
        {
          "name": "DeepSeek",
          "baseUrl": "https://api.deepseek.com/v1",
          "apiKeyEnv": "DEEPSEEK_API_KEY",
          "prefixes": ["deepseek/"],
          "models": [
            { "id": "deepseek/deepseek-chat", "name": "DeepSeek Chat", "speed": "Fast" },
            { "id": "deepseek/deepseek-reasoner", "name": "DeepSeek R1", "speed": "Reasoning" }
          ]
        }
      ],
      "rateLimitRpm": 30,
      "rateLimitTpm": 1000000,
      "maxTurns": 150,
      "maxRetries": 6,
      "fallbacks": ["gpt-4o-mini", "gemini-3.6-flash"],
      "ignore": ["dist/", "*.generated.ts"]
    }
    CLI flags always override .aura.json.
    Custom providers are OpenAI-compatible endpoints.

  ${chalk.hex(FAINT_HEX)('.auraignore:')}
    One glob per line; matching directories are left out of the project tree
    sent to the system prompt. Mirrors .rgignore, which governs search instead.

  ${chalk.hex(FAINT_HEX)('Environment:')}
    AURA_MODE=gazelle        Start in lean conversational mode
    AURA_MODEL               Default model (overridden by --model)
    AURA_FALLBACK_MODEL      Fallback model
    AURA_MAX_RETRIES         Max retry attempts on 429/5xx
    AURA_API_RPM / _TPM      Rate-limit caps
    AURA_RTK=0               Don't route shell/git output through RTK
    AURA_REPETITION_GUARD=0  Don't cut off replies that collapse into a loop

  ${chalk.hex(FAINT_HEX)('Model examples:')}
    aura -m claude-opus-4-5-20251001  "refactor auth"
    aura -m gpt-4o                    "add unit tests"
    aura -m gemini-pro-latest --rate-limit-rpm 20 "explain this codebase"
    aura -m ollama/llama3.2           "local model, no API key needed"

  ${chalk.hex(FAINT_HEX)('API keys (set as env vars):')}
    ANTHROPIC_API_KEY    Claude models
    OPENAI_API_KEY       GPT models
    GOOGLE_API_KEY       Gemini models
    XAI_API_KEY          Grok models
    OPENROUTER_API_KEY   OpenRouter (access to all models)
    NEXROUTER_API_KEY    NexRouter (pay-per-use aggregator)
    XIAOMI_API_KEY       Xiaomi MiMo
    ZHIPU_API_KEY        Zhipu GLM (Z.ai) — glm-* general endpoint, zhipu-coding/<model> Coding Plan
    ZHIPU_BASE_URL       Override Zhipu endpoint (default https://api.z.ai/api/paas/v4)
    AURA_MODEL           Default model (overridden by --model)
    AURA_API_RPM         Default request rate limit
    AURA_API_TPM         Default token rate limit (Gemini)
    AURA_MAX_RETRIES     Default max retry attempts
    AURA_FALLBACK_MODEL  Comma-separated fallback models
    AURA_SESSION_BUDGET  Cumulative billed input-token ceiling per conversation
                         (default: no ceiling; set a positive number to bound it)
`);
}

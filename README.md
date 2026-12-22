# Onnie

One coding agent for the subscriptions, CLIs and API keys you already have. As a command, in Termux, or as an Android app.

It sends the files that matter in one go, gets the whole change back in one reply, then runs your
project's own checks and sends failures back until they pass.

## Install

**Computer** (macOS, Linux, WSL; Node 20 or newer)

```bash
npm install -g ./onnie-0.2.0.tgz
onnie                          # helps you choose a model, then chat
onnie "fix the login bug"      # one task, in this folder
```

**Termux.** Use Termux from F-Droid or GitHub. Put `onnie-0.2.0.tgz` and `install-termux.sh` in the same folder, then:

```bash
termux-setup-storage           # once, so Termux can see Downloads
cd ~/storage/downloads && bash install-termux.sh
```

**Android app.** Open `onnie-0.2.0-arm64-v8a.apk` on the phone and allow installing from that source. Android 8 or newer, 64-bit ARM
(nearly every phone since 2017). Nothing else to install: Node, npm and git are inside. Android may warn that it was built for an older version.
That is deliberate: like Termux, it targets Android 9 rules, because newer ones stop an app from running programs such as the scripts Onnie writes.

### App or Termux?

| | App alone | Termux |
|---|---|---|
| API keys, free OpenRouter models | yes | yes |
| Claude, ChatGPT, Gemini, Copilot subscriptions | no | yes |
| Can run | JavaScript, npm packages without their own commands, git | anything you `pkg install` |
| Projects | new, or from public GitHub; save as zip | any folder |

To use subscriptions in the app: run `onnie app` in Termux, then paste the link it prints into the app under Settings.

## What it connects to

| | How | Signs in with | In Termux |
|---|---|---|---|
| `claude` | Claude Code | Claude Pro / Max | `onnie setup claude` (needs about 500 MB) |
| `codex` | Codex CLI | ChatGPT Plus / Pro / Business | `onnie setup codex` |
| `gemini` | Gemini CLI | Google account | `onnie setup gemini` |
| `copilot` | Copilot CLI | GitHub Copilot | `onnie setup copilot` (needs about 500 MB) |
| `opencode` | opencode | its free models, Zen / Go, or any provider you connected | `onnie setup opencode` |
| `provider/model` | built in | API key: anthropic, openai, openrouter, zen, google, venice, chutes, groq, cerebras, deepseek, mistral, xai, together. Local: ollama, lmstudio | same |
| `onnie freebuff "task"` | opens the real Freebuff for you | your Freebuff account | not tested |

Subscriptions run through each vendor's own program. Onnie never reads or copies their login tokens.

**Freebuff is by hand only.** Its terms forbid scripts, wrappers and other agents from running the free service, and accounts can be
suspended for it. Onnie writes the brief, you paste it, and Onnie checks the result.

## Commands

```bash
onnie doctor                   # what is installed, signed in and ready
onnie key openrouter           # save an API key (typed hidden, stored readable only by you)
onnie use claude/claude-haiku-5-5
onnie app                      # the touch-friendly window, in your browser
onnie undo                     # put the files back
onnie -m opencode/opencode/big-pickle -m claude "task"   # free first, Claude only if that fails
onnie --race -m codex -m claude "task"                   # both at once, first to pass the checks wins
echo "fix the tests" | onnie --json                      # for scripts
```

In the chat: `/model`, `/new`, `/undo`, `/diff`, `/effort`, `/careful`, `/auto`, `/stats`, `/doctor`, `/quit`.

## Measured

Claude Haiku 5.5 on 52 [Aider polyglot](https://github.com/Aider-AI/polyglot-benchmark) exercises (Python, JavaScript, Go) that were not used
while building Onnie. Run once, 22 December 2026. Both used the same Claude login.

| | Claude Code | Onnie 0.2 + Claude Code |
|---|---|---|
| Solved on the first try | 26 / 52 | 28 / 52 |
| Solved after seeing the test output once | 47 / 52 | 47 / 52 |
| Average time per task | 31.5s | 19.9s (**-37%**) |
| Input tokens per task | 168k | 5.4k (**-97%**) |
| Input tokens not served from cache | 17.0k | 4.4k (-74%) |
| Output tokens per task | 6.7k | 4.4k (-34%) |

Read this with care:

- **The scores are a tie.** Two more on the first try is well within chance. The gains are speed and tokens.
- These are small, one-file exercises, which suit answering in one reply. Large projects have not been measured.
- One model, one run. Claude Code ran without plugins, MCP servers, web search or user settings, to keep its token count fair.
- Both were sealed off from the hidden tests. An earlier run was thrown out because Claude Code had found and read them on the disk.

Every result: `bench/results-2026-12-22.json`. To repeat it, see the top of `bench/polyglot.mjs`.

## How it saves time and tokens

- **One reply instead of many steps.** An agent resends its whole conversation for each file it opens and each command it runs. Onnie sends
  the relevant files up front and applies the edits itself. When a task needs commands or exploring, it switches to a step-by-step agent.
- **Thinks harder only after a miss.** First tries stay quick. When checks fail, or the task quotes an error, it uses more reasoning.
- **The connection stays open**, so repairs and follow-up messages skip the startup.
- **Lean Claude Code.** Runs without your MCP servers, skills and extra tools. Keep them with `--off lean`.
- **For long tasks:** append-only history for prompt caching, five dense tools, squeezed logs, and restarting from notes.

## How it stays right

- **Checks decide, not the model.** Tests and type checks are found and run. Failures go back, up to 3 times.
- **Knows what was already broken**, by rerunning failing checks on a copy of your original code.
- **Handover and racing** between models.
- **Honest results.** It says when existing tests were changed or nothing was tested, and never reports a failing check as success.
- `--careful` adds a second model call that writes independent tests. In early practice runs it cost time and did not raise the score, so it is off.

Turn features off with `--off fast,brief,...` and measure with `onnie bench -m MODEL --bare --runs 3`.

## Safety

- Onnie asks before running commands and stays inside the project. This is a guard, not a sandbox: a command you approve can do anything you can.
- `--yolo` removes both. Use it only in containers or throwaway copies.
- The `onnie app` link is a password. It only answers on the device it runs on.
- Commands cannot see your provider API keys. Keys in the app stay in its private storage and are left out of backups.
- A repository's `.onnie.json` can name checks but cannot choose models, redirect providers or skip approval.
- Your code goes to whichever model you pick. Free models often log or train on it, so check before using private code.
- Undo and racing need a git repository. Undo does not cover files git ignores.

## Build it yourself

```bash
npm install && npm test
ANDROID_HOME=~/Android/Sdk android/build.sh aarch64     # APK in dist/
node bench/polyglot.mjs --help                          # the public benchmark used above
```

Keep `android/onnie.keystore`: Android only installs an update signed with the same key.
Node and git in the app are Termux's builds, downloaded and checked by `android/fetch-runtime.py`. Versions are in `*-versions.txt`.

Settings live in `~/.onnie/config.json`: `models`, `effort`, `maxTurns`, `maxFix`, `fastTokens`, `mapTokens`, `preloadTokens`, `compactAt`,
`idleTimeout`, and `providers` for any OpenAI-compatible server:

```json
{ "models": ["mybox/qwen"], "providers": { "mybox": { "baseURL": "http://10.0.0.5:8000/v1", "local": true } } }
```

Terminal-Bench (needs Docker and [Harbor](https://www.harborframework.com)): see `integrations/harbor/onnie_agent.py`. Not run yet.

# Decision Router reference

How the plugin works, every backend in detail, its settings, and the source layout. For a short introduction, see the [README](../README.md).

Inside Claude Code the plugin is named `decision-router` and its command is `/router`: Claude Code reserves plugin names that start with `claude-` for Anthropic's own. It was called `router-enhanced` before 0.6; your saved mode and decision log carry over.

A Claude Code plugin that picks the Claude model for each turn, and for the subagents Claude starts if you turn that on, so you get the most out of your subscription without choosing models by hand.

A decision model (Cloudflare's Clef or TypeSafe's Jev) **describes** each task: what kind of work it is, how difficult, how much reasoning it needs, how much code it touches, whether it's security-sensitive, and whether it continues the task already running. The router then **decides**: it turns those answers into a probability for each tier and applies a switching policy that knows about your plan's 5-hour and weekly limits.

## How a turn runs

1. **`turn.start`**: the request to the decision model starts as soon as the turn exists, so its answer is usually ready by the first model request. A turn with no typed text (a continuation) asks nothing and keeps its route.
2. **First `turn.step`**: the answers become a tier distribution (`src/features.ts`), and the policy (`src/policy.ts`) decides whether to move. Routing starts from your session's model, so the first turn of a session needs the same evidence to move as any other.
3. **Every `turn.step`** of the main conversation runs on the chosen model and effort. Subagents have their own routing, which is off by default (see Routing subagents).
4. **Three tool errors in a turn** move up one tier for the rest of it, then hold for two turns. Only in Switch models mode, never on a pinned turn, and not to Fable unless it is allowed.
5. **Picking a model yourself** with `/model` pauses routing for the session and records the correction. When you turn routing back on, it starts from the model you picked.
6. **`ultrathink` is respected**: a request Claude Code raised to `xhigh` or `max` keeps that effort on whichever model the router picks.
7. **A pin** (`/router pin opus`, or the pane's buttons) runs the next turn on that tier without asking the decision model, then routing carries on where it was.

## What you see

![The band under the permission mode](band.png)

- **The band**, on the line under the prompt, below the permission mode (`auto mode on`). In the desktop app's Code tab, which has no such line, it sits above the prompt instead. Its design is claude-router's: signal bars lit up to the tier, the tier pill, the activity in orange, the model and effort, a green `✓` once the API reports that model answered, the reason (`↑ jump`, `↓ downgrade`, `= fits`, `… waiting to go up`), the decision model's evidence against the bar (`Laya 91% ≥ 82%`), your 5-hour and weekly plan usage, context fill and cache hit. Parts drop from the right as the terminal narrows; the tier and model never do.
- **The quick menu**: `/router`, or **Router options** at the end of the band. A numbered question in Claude Code's own dialog, answered from the keyboard: switch between route and watch, pin the next turn (a second step asks which model), turn routing off or on, or open **Status and settings**. Esc closes it without changing anything. In a new chat in the desktop app there is no conversation to ask in yet, so **Router options** opens **Status and settings** instead.
- **Faults lead the band**, in yellow, with where they happened: `⚠ Laya: timed out after 8 s at 10.0.0.9:8888 · keeping model`. So does a reply from a model other than the one the router asked for, which Claude Code can do on its own (falling back when a model is overloaded): `⚠ answered by Opus 5.6`.
- **What answered.** Each reply carries the model the API says answered it. In route mode the band confirms it, the pane's Now tab (Overview on graphical surfaces) shows it under **Answered by**, and the log keeps it with each decision; `/router log` and the Log tab (History) add `ran <model>` where it differs from the pick. In watch mode the session's own model runs, so the log records that and the band shows no check.
- **Status and settings**, the pane (`/router pane`, or Status and settings in the menu), with Now, Log and Tune tabs (Overview, History and Tuning on graphical surfaces). Every control is there too, including **Session row**, which adds a second band line with turns per tier and switches. In the desktop app, VS Code and the mobile app it has a layout of its own: a Status card first, cards with plain headings, drawn bars, a tab bar, and no plan usage or context fill, which the desktop app shows itself. A decision-model fault on the band has a **Status** button that opens it.

![The pane](pane.png)

- **The spinner** reads "Choosing model" while the decision model answers.
- **A toast** names every model switch with its reason and evidence: `Model changed: Haiku 5.5 · low → Opus 5.6 · xhigh · jump (Laya 92% ≥ 75%)`.

## The policy

- **Your model is the starting point.** Each session starts on the model you chose. A move away from it needs the same evidence as any later move, so an easy first prompt in an Opus session stays on Opus and a second one moves down.
- **A model the answers cannot name is not voted away.** With Use Fable off the answers can point no higher than Opus, so in a Fable session they count for Fable: hard work stays on it, and only easy work moves down, to Sonnet or Haiku.
- **The same tier means the same model.** When the pick is the tier a request already asks for, the request's model is left as it is, context variant and version included (`opus[1m]`, an earlier Opus). Effort is still set.
- **The conversation has to fit.** No move goes to a model unless the conversation fits in 90% of its context window.
- **Evidence before switching.** A move up needs enough probability above the current tier on two consecutive turns, or one strong answer. A move down needs a clear majority on two turns, and never happens in the middle of a task.
- **The prompt cache counts.** Switching models discards the cached conversation, so the bar rises with the size of the context.
- **Plan usage.** As the higher of your 5-hour and weekly usage passes 50%, 75% and 90%, moving up gets harder and moving down easier. From 75% the top tier is Opus; from 95%, Sonnet.
- **Fable** (off by default) is used only when the decision model rates a task very hard (on Best answers: hard or very hard, with substantial reasoning), never for security-sensitive work, and not past 75% usage. It may bill to usage credits. Tool-error escalation stops at Opus unless Fable is allowed, and a subagent never escalates to it.
- **Security-sensitive work** runs on Sonnet or above.
- **Fails open.** A missing key, a dead server, a timeout or a low-confidence answer leaves your current model alone. Three failures in a row pause the decision model for a minute.
- **The advisor.** Claude Code's [advisor](https://code.claude.com/docs/en/advisor) only works with a main model at or below it, and a main model above it runs without one. With `advisorModel` set, routing, pins and escalations stay at the strongest tier your advisor still applies to: Opus or below for an Opus advisor, Sonnet or below for a Sonnet one. The router reads the setting at session start, before each turn and on `/router`, so a change with `/advisor` applies from the next turn. It ignores it when `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` is set, and shows it on the band, the pane and `/router status`.
  - Claude Code checks the advisor against the session's own model, not the one a turn is routed to. An advisor below the session's model never runs, so it limits nothing; `/router status` says so.
  - A turn in which the advisor was consulted does not move up after three tool errors: its guidance gets that chance, and the prompt cache stays.
  - An advisor set with `claude --advisor` is not in the settings, so the router learns of it only once Claude consults it. From then on routing stays at or below the tier that request ran on or the session's own model, whichever is higher.

## Install

The repository holds a one-plugin marketplace, so Claude Code prompts for your settings on install and stores the keys in your system's secure credential store.

1. Add the marketplace in Claude Code, from a clone (`git clone https://github.com/frankievalentine/claude-decision-router.git ~/claude-decision-router`, then `/plugin marketplace add ~/claude-decision-router`) or straight from GitHub (`/plugin marketplace add frankievalentine/claude-decision-router`).
2. Then: `/plugin install decision-router@decision-router-local`. From GitHub, one command does both: `/plugin install decision-router --marketplace frankievalentine/claude-decision-router`.
3. Run `/router setup`: pick a decision model, and it finds your server (or asks for its address), tests it and saves the settings. It never asks for a key in the dialog, because what you type there stays in the scrollback: keys go in the plugin's masked settings fields (see Settings and keys).
4. Use **Watch only** mode for a few days: the band shows what the router would pick and why, and nothing changes.
5. When the picks look right: `/router route`.

A clone is read in place: after `git pull`, `/reload-plugins` picks up the change. A GitHub install runs its own copy: `claude plugin update decision-router@decision-router-local` fetches a new version, or turn on auto-update under **Marketplaces** in `/plugin` (select `decision-router-local`, then **Enable auto-update**) to get each one on its own.

Requires Claude Code 2.1.299 or later (per-request model changes, and the `weight` and `tabular` text styles the band uses). Developed and tested with 2.1.317.

To work on the code instead, load the folder directly: `claude --plugin-dir ~/claude-decision-router/plugin`. Claude Code then hot-reloads your edits and writes the mods API types into `.claude-plugin/types/` for your editor. Every setting, keys included, still comes from the plugin's settings.

**The desktop app.** The Code tab runs Claude Code itself, so the plugin works there as it does in the terminal: install it from Customize > Plugins (Add marketplace with `frankievalentine/claude-decision-router`, then Add plugin), and change its settings on the same screen. The band sits above the prompt. The app can start Claude Code for a new chat before its first message, so the band may be there already; **Router options** then opens Status and settings, and the quick menu once the chat has started. The app's prompt does not run commands a plugin adds, so `/router` and its subcommands answer that they are not available there: use **Router options** at the end of the band, and the plugin's settings for the decision model and keys. The model picker under the prompt keeps showing the session's own model, which the router leaves alone; the band's `✓` is the confirmation that the routed model answered.

## Backends

`/router setup` configures any of these for you; `/router test` sends one request to the configured one and reports the answer or the exact fault. The details below are for doing it by hand.

| Decision model setting | Calls | Needs |
|---|---|---|
| Cloudflare Workers AI (default) | Clef Flash on Cloudflare Workers AI | Cloudflare account ID and a Workers AI token |
| TypeSafe | Jev at `https://api.typesafe.ai/v1/systemone`. Jev runs only there: it has no public weights | TypeSafe API key |
| Unsloth or SGLang server | A System One server you run, default `http://127.0.0.1:8888/v1/systemone` (Unsloth) | The server, and its key if it needs one |
| llama.cpp server | llama.cpp's `llama-server` at `/v1/systemone`, default `http://127.0.0.1:9931` | A decision model such as Clef or Laya loaded in it |

All four use the same System One request format. Inside the code they are `clef-workers`, `jev-api`, `local` and `llamacpp`; versions before 0.12 saved those names. The plugin still reads them, and shows them to Claude Code as the labels above, so a setting saved by an earlier version keeps working until you pick it again. Settings saved as `clef-local` or `jev-local` by even earlier versions become Unsloth or SGLang server.

### Laya or Clef with Unsloth

1. In Unsloth, open Settings → API → Decision API, turn on **Serve requests**, and pick Laya or Clef.
2. For a server on another machine, turn on Unsloth's **remote LAN** access, and copy an access token (`sk-unsloth-…`). Keyless access applies to localhost only.
3. Run `/plugin`, open **decision-router** on the **Installed** tab, and choose **Configure options**:
   - **Decision model**: Unsloth or SGLang server
   - **Server address**: `http://<that machine>:8888/v1/systemone`, or empty on the same machine
   - **Server key**: the token. Keys appear only here, never on `/config`.
   - **Model name**: empty for the model selected in Unsloth, or `laya`
4. Close the panel; Claude Code reloads the plugin.

The router sends a small warm-up request at session start so the server loads its model before your first prompt (Unsloth takes 10 to 20 seconds the first time). Local backends wait up to 8 seconds per answer and hosted ones 2.5; `timeout_ms` overrides both. While a request is still running, no new one is sent, so a slow server never builds up a backlog; one that has not settled after a minute is given up on.

The router ignores each server's own `confidence` field, which Unsloth computes differently from Jev, and computes confidence itself, from the tier the answer points to: 0 when the probability is spread evenly over Haiku, Sonnet and Opus, 1 when one tier holds it all. A task split between two difficulty levels that map to the same tier is therefore not low confidence, and `min_confidence` means the same thing on every backend.

### Clef or Laya with llama.cpp

`llama-server` answers System One requests itself at `/v1/systemone` when it runs a native decision model (Clef, Laya, OpenJev and others), so the router asks it the same way as the hosted backends: one request per turn with all six questions.

1. Start the server where the model runs. For a 16 GB GPU, use the Q8_0 build of Clef Flash (about 9.5 GB); the full-precision file (about 19 GB) doesn't fit, and llama-server would move part of it to system memory and shrink the context to make room.
   ```
   llama-server -m /path/to/Clef-Flash-Q8_0.gguf \
     --host 0.0.0.0 --port 9931 \
     -ngl all -c 4096 -b 4096 -ub 4096 -np 1 -fa on
   ```
   - `-ngl all` puts every layer on the GPU. With it and `-c` set, llama-server won't adjust them to fit, so a model that is too big fails to start instead of spilling into system memory.
   - `-c 4096` is enough: each router request stands alone (your prompt clipped to 6,000 characters, the last two messages, the six questions), about 3,000 tokens at most, and nothing builds up over a session.
   - `-b 4096 -ub 4096`: Clef and Laya evaluate the whole request in one batch, and the default of 512 tokens is too small.
   - `-np 1`: the router sends one request at a time. `-fa on` saves memory; drop it if your GPU backend rejects it.
   - Leave out the `mmproj` file: it is Clef's image projector, and the router sends text only. With `-hf` instead of `-m`, add `--no-mmproj`, because `-hf` loads it automatically.
   - `--host 0.0.0.0` lets another machine reach it; add `--api-key <key>` to require a key.
2. In `/plugin` → **Installed** → **decision-router** → **Configure options**:
   - **Decision model**: llama.cpp server
   - **Server address**: `http://<that machine>:9931`, or empty on the same machine. The host and port are enough.
   - **Server key**: the `--api-key` value, if you set one
   - **Model name**: empty for a single-model server; the model's name on a server that hosts several
3. Close the panel, send a prompt, and check `/router log`. llama.cpp's own messages come through: `too large to process. increase the physical batch size` means raising `-b` and `-ub`, and `llama-server is not running a decision model` means the loaded model can't answer `/v1/systemone`.

### Clef with SGLang

Set **Decision model** to Unsloth or SGLang server, **Server address** to `http://127.0.0.1:30000/v1/systemone`, and **Model name** to `Cloudflare/clef-flash` or `Cloudflare/clef`.

## Settings and keys

- **All settings, keys included:** `/plugin` → **Installed** → **decision-router** → **Configure options** in the terminal, or Customize > Plugins in the desktop app.
- **Settings without keys** also appear on `/config` under decision-router. Claude Code never shows sensitive settings there.
- **Keys come only from these settings.** The plugin never reads API keys from your shell environment; Claude Code keeps the saved keys in your system's secure credential store.
- **Clearing a key:** the key fields can be replaced but not emptied, so enter `none` in one to clear it.

| Setting | What it does |
|---|---|
| Mode | Watch only (show the pick, change nothing), Switch models, or Off. `/router`, the band and the pane change it too; the latest change, there or in this setting, wins |
| Priority | Save usage, Balanced or Best answers: how readily the router reaches for a stronger model. Best answers sends easy coding work across a few files to Opus, keeps easy reading and commands on Sonnet, and opens Fable, when allowed, to hard work that needs substantial reasoning |
| Use Fable | Lets very hard, non-security tasks run on Fable 5.2, which may bill to usage credits. The switch in Status and settings changes it too, and works in the desktop app, where a session cannot save plugin settings: the switch is kept in the plugin's storage, and the latest change, the switch or this setting, wins |
| Decision model | Where the decision model runs (see Backends) |
| Server address, Server key | For llama.cpp, Unsloth or SGLang |
| Cloudflare account ID, Cloudflare API token | For Cloudflare Workers AI |
| TypeSafe API key | For TypeSafe |
| Model name (advanced) | The model to ask; empty uses each backend's default (`clef-flash`, `jev-latest`, Unsloth's selected model, or none for a single-model llama-server) |
| Confidence to switch (advanced) | Below this confidence in the tier the decision model points to (0 spread evenly over the tiers, 1 certain, computed the same way for every backend), the current model is kept. Default 0.45 |
| Wait time, ms (advanced) | How long to wait for the decision model, at most 9000 (a hook has about 10 seconds); 0 means 2500 for hosted backends and 8000 for local ones |

## Commands

- `/router`: the quick menu (or the status as text where no one can answer it). Unknown words print the list of commands
- `/router pane`: the pane with Now, Log and Tune (Overview, History and Tuning on graphical surfaces)
- `/router setup`: choose a backend, find or name its server, test it and save the settings. Keys are never asked for in the dialog, since what you type there stays in the scrollback
- `/router test`: send one request to the configured decision model and report the answer or the fault
- `/router status`: the status as text, with the last decision-model error
- `/router route | watch | off | on`: change the mode (remembered across sessions)
- `/router pin haiku | sonnet | opus | fable`: run the next turn on that tier, or on the advisor's tier if that is lower
- `/router log [n]`: the last decisions, with difficulty, confidence and corrections, and `leaned` where the decision model pointed at a different tier than the one used
- `/router subagents`: what the router did for each subagent (see Routing subagents)
- `/router subagents on | watch | off`: set the model of subagents, only record the picks, or leave subagents out (remembered across sessions)
- `/router tune`: tier mix, where the decision model leaned before the confidence filter and the policy, how often you corrected the router up or down, decision-model latency, and which way to adjust

## Routing subagents

Without this, the router leaves subagents alone, and each one uses the model named in Claude's call or its own definition, then `CLAUDE_CODE_SUBAGENT_MODEL`, and otherwise the session's model. It does not follow the router's pick for the main conversation.

`/router subagents on` makes the router set the model of a subagent as it starts. `/router subagents watch` works out the same picks but only records them, so each subagent still runs on its usual model. Both are off by default, and both stop while main routing is off or paused.

| Subagent | What the router does |
|---|---|
| `Explore` (file search) | Haiku at once, without asking the decision model |
| `general-purpose` | Asks the decision model about its task, then sets the tier and effort |
| `Plan`, custom and plugin agents, forks, teammates, workflow agents, resumed runs, any call that names a model | Leaves it alone |

- **It only moves down.** A subagent never goes above the model it would have used anyway, and never to Fable. The plan-usage caps and the Sonnet floor for security-sensitive work apply as they do for main turns.
- **The router picks the model, not the subagent.** Claude still decides whether to delegate and to which subagent.
- **A subagent waits at most one timeout** for the decision model (2.5 seconds hosted, 8 seconds local), then starts on its usual model. Questions go one at a time, and past eight waiting the rest start without asking. A server that stops answering stops holding subagents after three failures, for a minute at a time. With `watch`, nothing waits.
- **Three tool errors** move a subagent up one tier, within the same limit and the advisor's tier, once, unless the advisor was consulted.
- **`CLAUDE_CODE_SUBAGENT_MODEL_FORCE`** turns this off, since that setting has already decided.

**Turning this on sends more text out.** The task text of each general subagent goes to your decision model, as main prompts do. With a hosted backend that means Cloudflare or TypeSafe, and task text often includes code and project details. With llama.cpp or Unsloth it stays on your server. The subagent log holds labels and numbers only.

`/router subagents` reports how many subagents ran cheaper than usual and what share of their tokens that covers, plus tool errors and decision-model latency. Subagents keep their own log and failure count, and a request for a main turn goes first, so they do not affect `/router log`, `/router tune` or main routing.

## Calibration

Every decision is journaled (labels and numbers only, never prompt text) with what happened next: a manual override up or down, or an escalation. From 0.13 each record also keeps the decision model's full answers (rounded probabilities), the Priority and the context size, so a decision can be worked out again under other settings. From 0.14 it also keeps the session's own model, to compare with the pick. `/router tune` turns that into a suggestion. The weights, the thresholds and Fable gate for each Priority, and the switching bars live at the top of `src/features.ts` and `src/policy.ts`, and the tests in `tests/core.test.ts` pin the behavior you'd want to keep while changing them.

## Layout

```
hooks/router.ts      Claude Code events in, decisions out. The only file that calls the mods API.
src/features.ts      Answers to a tier distribution
src/policy.ts        When to switch; plan-usage gate; escalation
src/spawn.ts         Subagent routing: which ones get a pick, the pick, escalation, and their log
src/classifier.ts    Backends and the System One wire format
src/journal.ts       Decision log and tuning
src/tiers.ts         Models, efforts, availability fallback
src/setup.ts         What /router setup offers and how it reads addresses
src/settings.ts      The settings' labels, their internal values, and moving old saved values to labels
src/view.ts          The band and the pane (claude-router's design)
tests/               claude plugin test: unit tests and end-to-end tests of the hooks module
docs/                This reference and its screenshots
```

The screenshot script sits outside the plugin, in the repository's `scripts/`: `render-docs.sh` draws the README screenshots with the same code as the plugin and checks that nothing draws past its edge.

Run the tests with `claude plugin test` and check the module with `claude plugin validate .`.

## Credits

The switching policy ports ideas from [claude-router](https://github.com/alexei-led/claude-router) by Alexei Ledenev (MIT): vote streaks, a cache-loss bar, holds after escalation, and no cheaper move mid-task. The band and pane follow its design.

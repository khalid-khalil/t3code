# Claude

Choose **Set up** on Welcome or **Settings → Providers → Claude Code**. Choose **Claude subscription** or **Anthropic Console** and sign in at claude.ai. For a remote host paste the returned code into T3 Code. Alternatively run `claude auth login` there.

## Multiple accounts and presets

Isolate separate Claude accounts or router presets with distinct `CLAUDE_CONFIG_DIR` directories:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add a second Claude instance with **Add provider** in **Settings → Providers**, pointing **Config folder** to `~/.claude_personal` (leave empty for the default directory). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- Existing threads can only switch between Claude instances sharing the same config directory.
- Put API keys and endpoint overrides in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

Send `/compact` or set **Auto-compact after** on the instance. For threads over 200k tokens use **Settings → Providers → Advanced → Compact idle threads**. Choose **Keep** at send time for full history, or **Never** to disable idle and scheduled compaction. **Settings → Labs → Background compaction** can use tokens even for unused summaries. Set `"precomputeCompactionEnabled": false` in Claude settings to skip them.

## Skills and MCP sign-in

Use `$` for skills from `<CLAUDE_CONFIG_DIR>/skills`, project `.claude/skills` or plugins. The config directory wins name conflicts. Send `disable-model-invocation` skills one per message. Claude expands only the last skill you mention.

For connectors added on claude.ai, sign in on claude.ai. For MCP servers in **Settings → Tools**, choose **Sign in**, approve in the browser and paste the redirect into **Finish sign-in**.

## Claude in Chrome

Install [Claude in Chrome](https://code.claude.com/docs/en/chrome) on the host and sign in to the same direct Anthropic account. New sessions can use your signed-in browser. API keys, setup tokens, Bedrock, Vertex, WSL and some organizations don't support it.

If detection fails add `--chrome` to **Launch arguments**. To disable, replace it with `--no-chrome` and restart the session. **Agent browser access** only controls automatic enablement.

## Remote Control from the Claude app

With Remote Control on, a thread also appears under **Code** in the Claude mobile app and on
claude.ai. Read it there, send messages, answer questions and approvals, or stop a turn. Everything
shows up in the T3 Code thread too.

It is on for top-level Claude threads with the word "master" in the title. To change one thread,
open its title menu and choose **Remote Control**. Your choice wins over the title. A phone icon in
the thread header shows whether it is connected and why not.

- The thread runs on this computer, so the computer must be awake and T3 Code running.
- Anyone signed in to your Claude account can use the thread. It keeps the permission mode set in
  T3 Code, so in Full access a message from the phone can run any command. The Claude app can't
  loosen that mode.
- Remote Control keeps a Claude Code process running for the thread, about half a gigabyte to one
  gigabyte with several MCP servers.
- A model picked in the Claude app lasts until the next message you send from T3 Code.
- If the Claude desktop app has the same session connected, T3 Code leaves it alone. Close it there,
  and T3 Code connects within five minutes.
- Turning it off or archiving the thread disconnects it. The old entry can stay listed as offline in
  the Claude app until you archive it there.

## OpenRouter and local routers

Create a separate Claude instance with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.

**CLIProxyAPI**: To keep Claude's prompt cache working through a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub:

1. Add `t3-code` to `upstream.claude.header-defaults.native-entrypoints` in the hub's config. Without it, the hub rewrites T3 Code's requests, and a thread can write most of its conversation to the cache again.
2. Then add `ENABLE_PROMPT_CACHING_1H=1` to the Claude instance's **Environment variables**. Without it, the cache lasts 5 minutes instead of 1 hour.

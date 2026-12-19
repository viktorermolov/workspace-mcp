# Connecting any other platform

There is a page for [Claude](claude.md), [ChatGPT](chatgpt.md) and [Grok](grok.md). Any other platform or agent that speaks MCP over Streamable HTTP with OAuth connects the same way. This page says what such a client needs, without steps for a particular product: those change. Hermes, Muse AI, Manus and Gemini were verified live on 30 November 2026 (see the README).

## What the client needs

- **The MCP address** of your workspace, `https://<your address>/mcp`, shown on the **Platforms** screen. The client discovers everything else from it.
- **Streamable HTTP.** The server is stateless and does not offer the older SSE transport.
- **OAuth 2.1 with PKCE (`S256`).** A client registers in one of three ways: a Client ID Metadata Document, dynamic client registration, or a client you create by hand.
- **A browser step.** Every connection is approved by you on the consent screen with your passkey. A client that cannot open a sign-in page (a headless agent on a server, for example) cannot connect with a static token: the server has none.

## Steps

1. Add the MCP address in the platform as a custom or remote MCP server.
2. When it opens the consent screen of your workspace, sign in with your passkey, name the connection after the platform, and choose **Approve**.
3. If the platform asks for a client ID and secret instead: **Platforms → Create a client**, enter a name and the redirect URI the platform shows, and paste the ID and secret into the platform. The secret is shown once.
4. On **Platforms**, add the bot as an agent under the platform (**Add an agent**), and on **Settings › Agents** give it a short description of what it does. If several named bots share the platform, add each of them (next section).
5. In a chat with the server enabled, say: *"This is my workspace. Call `start` and continue from there."* Tool arguments, including `agent`, are in [tools.md](../tools.md#conventions).

## Several agents on one platform

One connection is one platform. When several named bots work through it, add each of them under the platform on **Platforms** (**Add an agent**) with a name and a short name. Each bot then passes its short name as `agent` in `start` and on every write, so the log and task claims show which of them acted, and a task can be addressed to one of them with `for_agent`. Any agent may get a task of any work type; the work type only picks the instruction the task carries ([work-types.md](../work-types.md)). A task created without `for_agent` goes to the one agent that has its work type on its record, and is refused when several have it, unless it passes `"*"` for any of them.

When a platform runs exactly one agent, tick **is the only agent on this platform** under it. Calls that name no agent then count as that agent, so the bot needs no `agent` argument. Adding, moving or removing an agent on the platform switches this off, and you tick it again if it is still true.

The server can verify only the platform, not which bot is calling. The agent's name guards against mix-ups between your own bots, not against a hostile one.

## If it fails

Open **Platforms → Diagnostics**. Every step of an attempt is recorded there without secrets: discovery, registration, authorization, token exchange. Nothing recorded means the client never reached the server: check that the address is public and that no login wall or bot challenge sits in front of it.

# First-time setup for the owner

This is done once, after the service is deployed and reachable at its public address. It takes a few minutes and needs:

- the public address (`PUBLIC_URL`), for example `https://workspace.example.com`;
- the one-time setup code. It is never written to the service log. Whoever runs the service gets it with `docker compose exec workspace cli setup-code` and gives it to you privately;
- a device that can create a passkey: a phone, or a computer with a password manager, Touch ID, Windows Hello or a security key with a PIN. The device must verify you (PIN, fingerprint or face); a plain touch is not enough.

There is no password. You sign in with the passkey, to the web interface and when you approve an AI platform.

## 1. Register your passkey

1. Open `https://<your address>/setup` in the browser of the device that will hold the passkey.
2. Enter the setup code (for example `ABCD-EFGH-JKLM-NPQR`; dashes and letter case do not matter) and choose **Create passkey**.
3. Confirm the passkey prompt of your device or password manager.
4. **Workspace is ready** appears. Choose **Continue**.

A code works once and expires after 30 minutes. If it has expired, or you are not sure who has seen it, ask for a new one with the same command; it works while the service runs, with no restart, and the previous code stops working. After your passkey exists, no setup code can be issued any more (a lost passkey is replaced with a recovery code, see below).

Add a second passkey right away, so you do not lose access if a device is lost: **Settings → Passkeys**, then **Add a passkey on this device** (for another password manager or a security key on the same device) or **Add on another device** (shows a one-time code to enter at `/setup` on the other device).

## 2. Connect your first AI platform

The **Platforms** screen shows the MCP address to give to platforms:

```text
https://<your address>/mcp
```

Add it as a custom connector in the platform, then follow the platform's sign-in:

- [Claude](platforms/claude.md)
- [ChatGPT](platforms/chatgpt.md)
- [Grok](platforms/grok.md)
- [Any other MCP client with OAuth](platforms/other.md): give it the address above; it discovers everything else.

When the platform opens the consent screen of your workspace:

1. Sign in with your passkey if asked.
2. Check the platform name and the address it will return to.
3. Give the connection a name you will recognise (for example "Claude on my phone") and choose **Approve**.

The connection then appears on **Platforms** with its last activity. There you add each bot as an agent with **Add an agent** (a name and a short name, which the bot passes as `agent`). **Remove** deletes an agent permanently; to bring one back later, archive it on its page instead. When you add an agent under the short name of an archived agent, the form offers to restore that one, and under the short name of a deleted agent it offers to give that short name back (its earlier history then shows as the new agent's). The short name of an agent can be changed in the agent's form; the old short name stays with the agent, so its history stays attached, and no other agent can take it. **Revoke** cuts the platform off at once. If a connection fails, open **Diagnostics** on the same screen: every step of each attempt is recorded there without secrets.

Then open **Settings › Agents**. Give each agent a short **description** (what it does and its standing duties): it travels with every task addressed to that agent. Tick one agent as the **orchestrator**: it may change the working rules, work types, projects, agents and anyone's tasks and documents over MCP, while the other agents change only their own tasks and documents. Until you tick one, only you change the rules and work types and change existing projects (an agent may still create a plain project): an agent's change is refused, so tick the agent that should fill a new workspace before you ask it to. The model is in [decision 0014](decisions/0014-agents-work-types-orchestrator.md).

To reconnect a platform later, start the connection again from the product and approve the consent screen. The previous connection stays in use until the product finishes the authorization-code exchange; approving again before that does not drop the existing tokens. On an iPhone, if the product's app is installed, the consent page may stay open after Approve because the phone hands the callback to the app: do not approve again. If access does not complete, long-press the continue link and open it in Safari. See the [Grok](platforms/grok.md#reconnecting) notes for the iPhone case (those steps follow Apple's documentation and have not been tested on a real iPhone).

## 3. Fill the workspace

The workspace starts empty. Either:

- tick that agent as the orchestrator on **Settings › Agents**, then tell it: *"This is my workspace. Call `start` and fill it from what you know about me: working rules, work types, projects, documents and open tasks."* The agent sees instructions for an empty workspace in `start` and builds it through MCP; or
- create work types, projects, documents and tasks yourself in the web interface, and write the working rules under **Documents → Rules → Working rules**. Starter work types to copy are in [work-types.md](work-types.md).

For each new platform afterwards, connect it, add its agent, and say: *"This is my workspace, call `start` with your agent name and continue from there."* A short standing instruction to paste into a platform is in the [README](../README.md#platforms-agents-and-work-types).

Once agents work, **Home** shows which tasks are with which agent and flags tasks that never reached their agent, were not taken, or have not moved. Set when a task counts as stuck on **Settings › Stuck tasks**.

## 4. Watch what agents change

Agents change the workspace directly, without asking you. The **Inbox** lists changes to working rules and role instructions under **Needs you**, because they change how every later session behaves, and counts the other changes agents made since your last visit, with the newest ten one tap away. **See what changed** opens the item's history with the exact lines and a rollback. **Mark all changes as seen** clears both; **Activity** keeps every change.

## If you lose your passkey

Ask whoever runs the server (or do it yourself on the server) to print a recovery code:

```sh
docker compose exec workspace cli recovery-code
```

The service keeps running.

Open `https://<your address>/setup`, enter the code and register a new passkey for the same owner. The workspace and its connections are unchanged; remove the lost passkey under **Settings → Passkeys**.

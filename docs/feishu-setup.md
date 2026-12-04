# Feishu / Lark App Setup Checklist

Any missing step below will look like *"bot is online but never replies"*. Complete all 6 steps in order at [open.feishu.cn/app](https://open.feishu.cn/app) (or [open.larksuite.com/app](https://open.larksuite.com/app) for international Lark — set `FEISHU_DOMAIN=lark` in `.env`).

## 1. Create a Self-Built Enterprise App & Enable Bot
1. Click **Create Custom App**, enter a name and icon.
2. Copy **App ID** (`cli_...`) and **App Secret** from **Credentials & Basic Info**.
3. Go to **Add Features** -> enable **Bot**.

## 2. CRITICAL: Restrict Availability to Yourself Only
> **Security Boundary**: `antigravity-feishu` executes commands on your host through Antigravity CLI. Do **not** publish the app to your entire organization.

- Go to **Version Management & Release** -> **Availability** -> set it strictly to **only your own account**.

## 3. Grant Required Permissions (Scopes)
Under **Permissions & Scopes**, enable:

| Scope | Required | Purpose |
|---|---|---|
| `im:message` | Yes | Send & receive messages |
| `im:message:send_as_bot` | Yes | Reply as bot |
| `im:message.p2p_msg:readonly` | Yes | Receive direct messages |
| `im:message.group_at_msg:readonly` | Optional | Receive `@bot` mentions in group chats |
| `im:chat` | Yes | Read chat metadata |
| `im:resource` | Yes | Upload/download images, files, and voice clips |
| `im:message:readonly` | Recommended | Fetch quoted/replied message text |
| `im:message.reactions:write_only` | Recommended | Instant acknowledgement reactions (`THUMBSUP` / `OK`) |
| `im:message.urgent` | Optional | In-app buzz alerts (`buzz_user`, long-task & approval reminders) |

## 4. Subscribe to Events over WebSocket (Long Connection)
1. Go to **Events & Callbacks** -> **Event Configuration**.
2. Choose **Receive events through persistent connection (WebSocket)** — **NOT** HTTP Webhook.
3. Add event: **`im.message.receive_v1`**.

> Note: Feishu requires an active WebSocket connection before letting you save the persistent-connection setting. Start `npm start` first so the bridge connects, then click Save in the console.

## 5. Subscribe to Card Callbacks over WebSocket
1. Go to **Events & Callbacks** -> **Callback Configuration**.
2. Choose **Receive callbacks through persistent connection (WebSocket)**.
3. Add callback: **`card.action.trigger`** (required for `/model`, `/effort`, `/resume`, approval cards, and `ask_question` cards).

## 6. Publish a Version
Every time you change scopes, events, callbacks, or availability, go to **Version Management & Release** -> **Create a Version** -> **Submit for Release** and approve it in Admin Console.

---

## Troubleshooting

| Symptom | Root Cause & Fix |
|---|---|
| Logs show no `[inbound]` line when you message the bot | Event `im.message.receive_v1` missing, subscription mode not set to WebSocket, or new app version not published. |
| Clicking card buttons does nothing | Callback `card.action.trigger` not subscribed over WebSocket, or version not republished. |
| Logs show `app_id or app_secret is invalid` (`1000040345`) | Check `FEISHU_APP_SECRET` in `.env` and verify via `POST /open-apis/auth/v3/tenant_access_token/internal`. |
| Messages randomly go missing across two machines | Never reuse the same `FEISHU_APP_ID` across two running instances — WebSocket connections compete for events. Create a separate app per bot/host. |

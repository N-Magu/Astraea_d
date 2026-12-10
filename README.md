# Astraea_d
# 🛡️ Astraea

**Serverless, Context-Aware Discord Moderation & Reporting Worker**  
Built on **Cloudflare Workers** + **Cloudflare D1** + **Discord Interactions API** + **xAI Grok API**

Astraea is a lightweight, zero-dependency moderation bot designed to automate community protection while preventing false reports and preserving conversational context.

---

## ✨ Key Features / 主な特徴

* **⚡ Zero-Dependency & Serverless (Cloudflare Workers)**
  * Verifies Discord Ed25519 signatures natively using the Web Crypto API without heavy frameworks. Runs at the edge with minimal latency.
* **🤖 AI-Assisted Context Analysis via xAI Grok API (`grok-4.7`)**
  * When a message is reported, Astraea automatically fetches the preceding chat messages (context) and optionally asks **Grok** to assess whether the report is a genuine violation or a false/retaliatory report, posting a concise summary for moderators.
* **📋 Automated Forum Thread Case Management**
  * Instead of flooding a text channel, Astraea automatically creates and updates a dedicated Discord Forum Thread per reported message—attaching context, media evidence, and unique user identifiers (`DisplayName [@username] / ID`).
* **🛡️ Anti-Abuse & Role-Based Protection**
  * Protects bots, webhooks, and designated roles from retaliatory reporting, enforces expiration windows on old messages, and prevents duplicate votes.
* **🕊️ False Report Recovery (`/restore`)**
  * Moderators can restore mistakenly deleted messages back to the original channel via a single command, automatically clearing quarantine status and resetting penalty points.

---

## 🏗️ Architecture / システム構成

```text
[User Right-Clicks Message -> "通報 (Report)"]
        │
        ▼
[Cloudflare Worker (Astraea)] ──(1) Verify Ed25519 & Anti-Abuse Checks
        │
        ├─▶ (2) Fetch Preceding Messages (Context) via Discord REST API
        ├─▶ (3) Analyze Context & Intent via xAI Grok API (Optional)
        ├─▶ (4) Save Evidence & Vote Count in Cloudflare D1
        └─▶ (5) Create/Update Forum Thread + Quarantine if Threshold Reached

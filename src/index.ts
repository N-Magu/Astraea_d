/**
 * Astraea: Serverless Discord Moderation & Context-Aware Reporting Worker
 * Built on Cloudflare Workers + D1 + Discord Interactions API + xAI Grok API
 */

export interface Env {
  DB: D1Database;
  DISCORD_APP_ID: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  DISCORD_GUILD_ID: string;
  ADMIN_ROLE_ID: string;
  QUARANTINE_ROLE_ID: string;
  LOG_CHANNEL_ID: string;
  // Optional: xAI Grok API Key for AI-assisted context moderation
  XAI_API_KEY?: string;
  // Optional: Comma-separated role IDs allowed to submit reports / exempt from reports
  REPORTER_ROLE_IDS?: string;
  EXEMPT_ROLE_IDS?: string;
  // Optional: Threshold configuration
  REPORT_THRESHOLD?: string;
  REPORT_EXPIRE_HOURS?: string;
}

// Verify Discord Ed25519 signature using Web Crypto API (zero external dependencies)
async function verifySignature(request: Request, publicKey: string): Promise<boolean> {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  if (!signature || !timestamp) return false;

  const body = await request.clone().arrayBuffer();
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(publicKey.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))),
    { name: "NODE-ED25519", namedCurve: "NODE-ED25519" },
    false,
    ["verify"]
  );

  const enc = new TextEncoder();
  const timestampBytes = enc.encode(timestamp);
  const data = new Uint8Array(timestampBytes.length + body.byteLength);
  data.set(timestampBytes, 0);
  data.set(new Uint8Array(body), timestampBytes.length);

  const sigBytes = new Uint8Array(signature.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16)));
  return await crypto.subtle.verify("NODE-ED25519", key, sigBytes, data);
}

// Call Discord REST API v10
async function discordApi(endpoint: string, method: string, token: string, body?: any) {
  return await fetch(`https://discord.com/api/v10${endpoint}`, {
    method,
    headers: {
      Authorization: `Bot ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

// Call xAI Grok API for AI context analysis (Optional: runs only if XAI_API_KEY is configured)
async function analyzeReportWithGrok(
  apiKey: string,
  contextText: string,
  reportedContent: string
): Promise<string | null> {
  try {
    const res = await fetch("https://api.x.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-4.7",
        messages: [
          {
            role: "system",
            content:
              "You are a neutral Discord moderation assistant. Analyze the reported message along with its preceding chat context. Output a concise Japanese assessment covering: 1) Likelihood of actual policy violation vs. false/retaliatory report, and 2) Recommended action (Safe / Warning / Quarantine) in 3 bullet points.",
          },
          {
            role: "user",
            content: `【直前の会話文脈】\n${contextText}\n\n【通報された発言】\n${reportedContent}`,
          },
        ],
        temperature: 0.2,
        max_tokens: 300,
      }),
    });

    if (!res.ok) return null;
    const data: any = await res.json();
    return data?.choices?.[0]?.message?.content || null;
  } catch (err) {
    console.error("Grok API analysis failed:", err);
    return null;
  }
}

function formatUser(userObj: any, memberObj?: any): string {
  if (!userObj) return "Unknown";
  const displayName = memberObj?.nick || userObj.global_name || userObj.username;
  return `<@${userObj.id}> (${displayName} [@${userObj.username}] / ID: ${userObj.id})`;
}

// Core Moderation Flow: Context Fetch -> Grok AI Analysis -> Forum Thread Logging -> Quarantine
async function processReportAndLog(
  env: Env,
  channelId: string,
  targetMessageId: string,
  targetUser: any,
  targetMember: any,
  reporterUser: any,
  reporterMember: any,
  messageContent: string,
  attachments: any[],
  currentVotes: number,
  requiredThreshold: number
) {
  const targetUserId = targetUser.id;
  const targetDisplayName = targetMember?.nick || targetUser?.global_name || targetUser?.username;
  const shouldQuarantine = currentVotes >= requiredThreshold;

  const existingRow: any = await env.DB.prepare(
    `SELECT thread_id FROM reports WHERE message_id = ? AND thread_id IS NOT NULL LIMIT 1`
  )
    .bind(targetMessageId)
    .first();

  let threadId = existingRow?.thread_id;

  if (!threadId) {
    // 1. Fetch preceding messages for conversation context
    let contextText = "（直前の文脈なし）";
    try {
      const beforeRes = await discordApi(
        `/channels/${channelId}/messages?before=${targetMessageId}&limit=3`,
        "GET",
        env.DISCORD_BOT_TOKEN
      );
      if (beforeRes.ok) {
        const beforeMsgs: any = await beforeRes.json();
        if (beforeMsgs.length > 0) {
          contextText = beforeMsgs
            .reverse()
            .map(
              (m: any) =>
                `• **${m.author?.global_name || m.author?.username}** (\`@${m.author?.username}\`): ${
                  m.content || "[画像/添付]"
                }`
            )
            .join("\n");
        }
      }
    } catch (e) {
      console.error("Context fetch error:", e);
    }

    // 2. Analyze context via Grok API if XAI_API_KEY is set
    let grokAnalysis: string | null = null;
    if (env.XAI_API_KEY) {
      grokAnalysis = await analyzeReportWithGrok(env.XAI_API_KEY, contextText, messageContent);
    }

    const statusTitle = shouldQuarantine ? "🚨【自動隔離発動】" : "⚠️【通報受付】";
    const embedFields: any[] = [
      { name: "対象ユーザー", value: formatUser(targetUser, targetMember) },
      { name: "初回通報者", value: formatUser(reporterUser, reporterMember) },
      { name: "発生チャンネル", value: `<#${channelId}>`, inline: true },
      { name: "通報進捗", value: `${currentVotes} / ${requiredThreshold} 票`, inline: true },
      { name: "📜 直前の文脈（3件）", value: contextText.slice(0, 1000) },
      { name: "💬 通報された発言本文", value: messageContent.slice(0, 1000) || "なし" },
    ];

    if (grokAnalysis) {
      embedFields.push({ name: "🤖 Grok AI 文脈一次判定", value: grokAnalysis.slice(0, 1000) });
    }

    const threadRes = await discordApi(`/channels/${env.LOG_CHANNEL_ID}/threads`, "POST", env.DISCORD_BOT_TOKEN, {
      name: `${statusTitle} ${targetDisplayName} (@${targetUser.username}) [${targetUserId}]`,
      message: {
        embeds: [
          {
            title: shouldQuarantine ? "🚨 規定通報数到達による隔離ログ" : "⚠️ 通報ログ（調査・監視用）",
            color: shouldQuarantine ? 0xff0000 : 0xffaa00,
            fields: embedFields,
            timestamp: new Date().toISOString(),
            image: attachments[0]?.url ? { url: attachments[0].url } : undefined,
          },
        ],
      },
    });

    if (threadRes.ok) {
      const threadData: any = await threadRes.json();
      threadId = threadData.id;
      await env.DB.prepare(`UPDATE reports SET thread_id = ? WHERE message_id = ?`)
        .bind(threadId, targetMessageId)
        .run();
    }
  } else {
    await discordApi(`/channels/${threadId}/messages`, "POST", env.DISCORD_BOT_TOKEN, {
      embeds: [
        {
          title: shouldQuarantine ? "🚨 規定通報数に到達しました" : "➕ 追加の通報を受信",
          color: shouldQuarantine ? 0xff0000 : 0xffaa00,
          fields: [
            { name: "追加通報者", value: formatUser(reporterUser, reporterMember) },
            { name: "通報進捗", value: `${currentVotes} / ${requiredThreshold} 票`, inline: true },
          ],
          timestamp: new Date().toISOString(),
        },
      ],
    });

    if (shouldQuarantine) {
      await discordApi(`/channels/${threadId}`, "PATCH", env.DISCORD_BOT_TOKEN, {
        name: `🚨【自動隔離発動】 ${targetDisplayName} (@${targetUser.username}) [${targetUserId}]`,
      });
    }
  }

  // Execute deletion & role assignment only when threshold is reached
  if (shouldQuarantine) {
    await discordApi(`/channels/${channelId}/messages/${targetMessageId}`, "DELETE", env.DISCORD_BOT_TOKEN);
    await discordApi(
      `/guilds/${env.DISCORD_GUILD_ID}/members/${targetUserId}/roles/${env.QUARANTINE_ROLE_ID}`,
      "PUT",
      env.DISCORD_BOT_TOKEN
    );
    await env.DB.prepare(
      `INSERT INTO users (user_id, penalty_points, isolated_status) VALUES (?, 1, 1)
       ON CONFLICT(user_id) DO UPDATE SET penalty_points = penalty_points + 1, isolated_status = 1`
    )
      .bind(targetUserId)
      .run();
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Sync Discord Slash & Context Menu Commands
    if (url.pathname === "/register") {
      const commands = [
        { name: "通報", type: 3 },
        {
          name: "check",
          description: "【管理者用】ユーザーのペナルティと通報ログを確認します",
          default_member_permissions: "8",
          options: [{ name: "user", description: "対象ユーザー", type: 6, required: true }],
        },
        {
          name: "penalty",
          description: "【管理者用】ペナルティポイントを増減します",
          default_member_permissions: "8",
          options: [
            {
              name: "add",
              description: "ペナルティを加算（隔離）",
              type: 1,
              options: [
                { name: "user", description: "対象ユーザー", type: 6, required: true },
                { name: "points", description: "加算ポイント数", type: 4, required: true },
              ],
            },
            {
              name: "remove",
              description: "ペナルティを減算（0で隔離解除）",
              type: 1,
              options: [
                { name: "user", description: "対象ユーザー", type: 6, required: true },
                { name: "points", description: "減算ポイント数", type: 4, required: true },
              ],
            },
          ],
        },
        {
          name: "restore",
          description: "【管理者用】誤通報メッセージを復元し、隔離を解除します",
          default_member_permissions: "8",
          options: [{ name: "message_id", description: "復元するメッセージID", type: 3, required: true }],
        },
      ];

      const res = await discordApi(
        `/applications/${env.DISCORD_APP_ID}/guilds/${env.DISCORD_GUILD_ID}/commands`,
        "PUT",
        env.DISCORD_BOT_TOKEN,
        commands
      );
      return new Response(JSON.stringify(await res.json(), null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method !== "POST") return new Response("Astraea Worker is running.", { status: 200 });
    if (!(await verifySignature(request, env.DISCORD_PUBLIC_KEY))) return new Response("Invalid signature", { status: 401 });

    const payload: any = await request.json();
    if (payload.type === 1) return Response.json({ type: 1 });

    // Message Context Menu: Report
    if (payload.type === 2 && payload.data?.type === 3) {
      const reporterUser = payload.member?.user || payload.user;
      const reporterMember = payload.member;
      const reporterId = reporterUser?.id;
      const reporterRoles: string[] = reporterMember?.roles || [];

      const allowedRoles = (env.REPORTER_ROLE_IDS || "").split(",").filter(Boolean);
      if (allowedRoles.length > 0) {
        const canReport =
          reporterRoles.includes(env.ADMIN_ROLE_ID) || reporterRoles.some((r) => allowedRoles.includes(r));
        if (!canReport) {
          return Response.json({
            type: 4,
            data: { content: "⚠️ 現在のロールでは通報機能を利用できません。", flags: 64 },
          });
        }
      }

      const targetMessageId = payload.data?.target_id;
      const resolvedMessage = payload.data?.resolved?.messages?.[targetMessageId];
      if (!resolvedMessage) {
        return Response.json({ type: 4, data: { content: "⚠️ メッセージ取得に失敗しました。", flags: 64 } });
      }

      const targetUser = resolvedMessage.author;
      const targetUserId = targetUser?.id;

      if (resolvedMessage.author?.bot || resolvedMessage.webhook_id || targetUserId === env.DISCORD_APP_ID) {
        return Response.json({ type: 4, data: { content: "🛡️ Botやシステムメッセージは通報できません。", flags: 64 } });
      }

      if (reporterId === targetUserId) {
        return Response.json({ type: 4, data: { content: "⚠️ 自分の発言は通報できません。", flags: 64 } });
      }

      const targetMember = payload.data?.resolved?.members?.[targetUserId];
      const targetRoles: string[] = targetMember?.roles || [];
      const exemptRoles = (env.EXEMPT_ROLE_IDS || "").split(",").filter(Boolean);
      if (targetRoles.includes(env.ADMIN_ROLE_ID) || targetRoles.some((r) => exemptRoles.includes(r))) {
        return Response.json({ type: 4, data: { content: "🛡️ 免除対象のユーザーは通報できません。", flags: 64 } });
      }

      const expireHours = Number(env.REPORT_EXPIRE_HOURS || "24");
      const messageTimestamp = new Date(resolvedMessage.timestamp).getTime();
      if ((Date.now() - messageTimestamp) / (1000 * 60 * 60) > expireHours) {
        return Response.json({
          type: 4,
          data: { content: `⚠️ 投稿から${expireHours}時間以上経過したメッセージは通報できません。`, flags: 64 },
        });
      }

      const existingVote = await env.DB.prepare(
        `SELECT id FROM reports WHERE message_id = ? AND reporter_id = ?`
      )
        .bind(targetMessageId, reporterId)
        .first();

      if (existingVote) {
        return Response.json({ type: 4, data: { content: "⚠️ すでにこのメッセージを通報済みです。", flags: 64 } });
      }

      const messageContent = resolvedMessage.content || "[本文なし]";
      const channelId = payload.channel_id;
      const attachments = resolvedMessage.attachments || [];
      const threshold = Number(env.REPORT_THRESHOLD || "3");

      await env.DB.prepare(
        `INSERT INTO reports (message_id, channel_id, reporter_id, target_id, content) VALUES (?, ?, ?, ?, ?)`
      )
        .bind(targetMessageId, channelId, reporterId, targetUserId, messageContent)
        .run();

      const countResult: any = await env.DB.prepare(
        `SELECT COUNT(DISTINCT reporter_id) as count FROM reports WHERE message_id = ?`
      )
        .bind(targetMessageId)
        .first();

      const currentVotes = countResult?.count || 1;

      ctx.waitUntil(
        processReportAndLog(
          env,
          channelId,
          targetMessageId,
          targetUser,
          targetMember,
          reporterUser,
          reporterMember,
          messageContent,
          attachments,
          currentVotes,
          threshold
        )
      );

      return Response.json({
        type: 4,
        data: {
          content: "🛡️ **通報を受理しました。**\nご協力ありがとうございます。",
          flags: 64,
        },
      });
    }

    // Admin Slash Commands
    if (payload.type === 2 && payload.data?.type === 1) {
      const userRoles = payload.member?.roles || [];
      if (!userRoles.includes(env.ADMIN_ROLE_ID)) {
        return Response.json({ type: 4, data: { content: "⛔ 管理者専用コマンドです。", flags: 64 } });
      }

      const cmdName = payload.data.name;

      if (cmdName === "restore") {
        const targetMsgId = payload.data.options.find((o: any) => o.name === "message_id")?.value;
        const reportData: any = await env.DB.prepare(
          `SELECT * FROM reports WHERE message_id = ? ORDER BY id DESC LIMIT 1`
        )
          .bind(targetMsgId)
          .first();

        if (!reportData) {
          return Response.json({
            type: 4,
            data: { content: `❌ メッセージID \`${targetMsgId}\` のログが見つかりません。`, flags: 64 },
          });
        }

        const { channel_id, target_id, content, created_at, thread_id } = reportData;
        ctx.waitUntil(
          (async () => {
            await discordApi(`/channels/${channel_id}/messages`, "POST", env.DISCORD_BOT_TOKEN, {
              embeds: [
                {
                  title: "🕊️ 【誤通報によるメッセージ復元】",
                  color: 0x2ecc71,
                  fields: [
                    { name: "投稿者", value: `<@${target_id}>`, inline: true },
                    { name: "元の投稿日時", value: created_at || "不明", inline: true },
                    { name: "復元内容", value: content },
                  ],
                  timestamp: new Date().toISOString(),
                },
              ],
            });
            await env.DB.prepare(`UPDATE users SET penalty_points = 0, isolated_status = 0 WHERE user_id = ?`)
              .bind(target_id)
              .run();
            await discordApi(
              `/guilds/${env.DISCORD_GUILD_ID}/members/${target_id}/roles/${env.QUARANTINE_ROLE_ID}`,
              "DELETE",
              env.DISCORD_BOT_TOKEN
            );
            if (thread_id) {
              await discordApi(`/channels/${thread_id}/messages`, "POST", env.DISCORD_BOT_TOKEN, {
                content: `🕊️ 管理者によりメッセージが復元され、隔離が解除されました。`,
              });
            }
          })()
        );

        return Response.json({
          type: 4,
          data: { content: `🕊️ メッセージを <#${channel_id}> に復元し、隔離を解除しました。`, flags: 64 },
        });
      }

      if (cmdName === "check") {
        const targetUser = payload.data.options[0].value;
        const userRow: any = await env.DB.prepare(`SELECT * FROM users WHERE user_id = ?`).bind(targetUser).first();
        const reportsReceived: any = await env.DB.prepare(
          `SELECT content, reporter_id, created_at, message_id FROM reports WHERE target_id = ? ORDER BY id DESC LIMIT 5`
        )
          .bind(targetUser)
          .all();

        const points = userRow?.penalty_points || 0;
        const status = userRow?.isolated_status === 1 ? "🚨 隔離中" : "🟢 通常";
        const historyText = reportsReceived.results.length
          ? reportsReceived.results
              .map((r: any) => `• [${r.created_at}] 「${r.content}」 (ID: \`${r.message_id}\`)`)
              .join("\n")
          : "なし";

        return Response.json({
          type: 4,
          data: {
            content: `📋 **ユーザー情報: <@${targetUser}>**\n• 状態: **${status}**\n• ペナルティ: **${points} pt**\n\n**【直近の被通報ログ】**\n${historyText}`,
            flags: 64,
          },
        });
      }

      if (cmdName === "penalty") {
        const subCmd = payload.data.options[0].name;
        const targetUser = payload.data.options[0].options[0].value;
        const points = payload.data.options[0].options[1].value;

        if (subCmd === "add") {
          await env.DB.prepare(
            `INSERT INTO users (user_id, penalty_points, isolated_status) VALUES (?, ?, 1)
             ON CONFLICT(user_id) DO UPDATE SET penalty_points = penalty_points + ?, isolated_status = 1`
          )
            .bind(targetUser, points, points)
            .run();
          ctx.waitUntil(
            discordApi(
              `/guilds/${env.DISCORD_GUILD_ID}/members/${targetUser}/roles/${env.QUARANTINE_ROLE_ID}`,
              "PUT",
              env.DISCORD_BOT_TOKEN
            )
          );
          return Response.json({
            type: 4,
            data: { content: `✅ <@${targetUser}> に **+${points} pt** を加算し、隔離しました。`, flags: 64 },
          });
        }

        if (subCmd === "remove") {
          const current: any = await env.DB.prepare(`SELECT penalty_points FROM users WHERE user_id = ?`)
            .bind(targetUser)
            .first();
          const newPoints = Math.max(0, (current?.penalty_points || 0) - points);
          const newStatus = newPoints === 0 ? 0 : 1;
          await env.DB.prepare(`UPDATE users SET penalty_points = ?, isolated_status = ? WHERE user_id = ?`)
            .bind(newPoints, newStatus, targetUser)
            .run();

          if (newStatus === 0) {
            ctx.waitUntil(
              discordApi(
                `/guilds/${env.DISCORD_GUILD_ID}/members/${targetUser}/roles/${env.QUARANTINE_ROLE_ID}`,
                "DELETE",
                env.DISCORD_BOT_TOKEN
              )
            );
          }

          return Response.json({
            type: 4,
            data: { content: `✅ <@${targetUser}> のペナルティを **-${points} pt** 減算しました。(残り: **${newPoints} pt**)`, flags: 64 },
          });
        }
      }
    }

    return Response.json({ type: 4, data: { content: "不明なコマンドです。", flags: 64 } });
  },
};

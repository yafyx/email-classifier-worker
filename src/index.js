const LABELS = [
  "Urgent",
  "Action Needed",
  "Follow Up",
  "Awaiting Reply",
  "Meeting",
  "FYI",
  "Done",
  "Payment",
  "Newsletter",
  "Marketing",
];

// Keep each invocation comfortably below the free-plan external subrequest limit.
const MAX_MESSAGES_PER_MAILBOX = 7;

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runPipeline(env, MAX_MESSAGES_PER_MAILBOX));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    if (url.pathname === "/debug") {
      return Response.json(await testConnections(env), { headers: cors });
    }

    if (url.pathname === "/run") {
      return Response.json(await runPipeline(env, MAX_MESSAGES_PER_MAILBOX), { headers: cors });
    }

    if (request.method === "GET") {
      let lastRun = null;
      try {
        const data = await env.KV?.get("last_run");
        if (data) lastRun = JSON.parse(data);
      } catch {}
      return Response.json({ status: "ok", lastRun }, { headers: cors });
    }

    if (request.method === "POST") {
      try {
        const body = await request.json();
        return Response.json(
          await classify(env, body.from, body.subject, body.snippet),
          { headers: cors },
        );
      } catch (error) {
        return Response.json(
          { error: error.message },
          { status: 500, headers: cors },
        );
      }
    }

    return Response.json({ error: "not found" }, { status: 404, headers: cors });
  },
};

async function runPipeline(env, maxMessages) {
  const mailboxes = [
    { name: "primary", refreshToken: env.GMAIL_REFRESH_TOKEN },
  ].filter((mailbox) => mailbox.refreshToken);

  const result = {
    processed: 0,
    classified: 0,
    skipped: 0,
    accounts: [],
    errors: [],
  };

  for (const mailbox of mailboxes) {
    const accountResult = await runMailbox(env, mailbox, maxMessages);
    result.accounts.push(accountResult);
    result.processed += accountResult.processed;
    result.classified += accountResult.classified;
    result.skipped += accountResult.skipped;
    for (const error of accountResult.errors) {
      result.errors.push(`${mailbox.name}: ${error}`);
    }
  }

  console.log("Pipeline done:", JSON.stringify(result));
  try {
    await env.KV?.put("last_run", JSON.stringify(result));
  } catch {}
  return result;
}

async function runMailbox(env, mailbox, maxMessages) {
  const result = {
    account: mailbox.name,
    processed: 0,
    classified: 0,
    skipped: 0,
    errors: [],
  };

  try {
    const accessToken = await refreshAccessToken(env, mailbox.refreshToken);
    if (!accessToken) {
      result.errors.push("Could not refresh access token");
      return result;
    }

    const labels = await gmailJson(
      "https://gmail.googleapis.com/gmail/v1/users/me/labels",
      accessToken,
    );
    if (!labels.labels) {
      result.errors.push(`No labels: ${JSON.stringify(labels).slice(0, 200)}`);
      return result;
    }

    const labelMap = buildLabelMap(labels.labels);
    const classifierLabelIds = new Set(Object.values(labelMap));
    const messagesUrl = new URL(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages",
    );
    messagesUrl.searchParams.set("q", "is:unread");
    messagesUrl.searchParams.set("maxResults", String(maxMessages));

    const messages = await gmailJson(messagesUrl, accessToken);
    for (const message of messages.messages || []) {
      try {
        const messageData = await gmailJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${message.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
          accessToken,
        );

        if (
          (messageData.labelIds || []).some((labelId) =>
            classifierLabelIds.has(labelId),
          )
        ) {
          result.skipped++;
          continue;
        }

        const headers = {};
        for (const header of messageData.payload?.headers || []) {
          headers[header.name.toLowerCase()] = header.value;
        }

        result.processed++;
        const classification = await classify(
          env,
          headers.from || "",
          headers.subject || "",
          messageData.snippet || "",
        );
        const labelId = labelMap[classification.label?.toLowerCase()];
        if (!labelId) continue;

        await gmailJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${message.id}/modify`,
          accessToken,
          {
            method: "POST",
            body: JSON.stringify({ addLabelIds: [labelId] }),
          },
        );
        result.classified++;
      } catch (error) {
        result.errors.push(`${message.id.slice(0, 8)}: ${error.message}`);
      }
    }
  } catch (error) {
    result.errors.push(error.message);
  }

  return result;
}

async function refreshAccessToken(env, refreshToken) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID,
      client_secret: env.GMAIL_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const token = await response.json();
  if (!response.ok || !token.access_token) {
    throw new Error(`Token refresh failed: ${JSON.stringify(token)}`);
  }
  return token.access_token;
}

async function gmailJson(url, accessToken, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`Gmail API ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

function buildLabelMap(labels) {
  const labelNumbers = {
    urgent: "1",
    "action needed": "2",
    "follow up": "3",
    "awaiting reply": "4",
    meeting: "5",
    fyi: "6",
    done: "7",
    payment: "8",
    newsletter: "9",
    marketing: "10",
  };
  const labelMap = {};

  for (const [name, number] of Object.entries(labelNumbers)) {
    const match = labels.find((label) => {
      const labelName = label.name.toLowerCase();
      return labelName === name || labelName === `${number}: ${name}`;
    });
    if (match) labelMap[name] = match.id;
  }

  return labelMap;
}

async function classify(env, from, subject, snippet) {
  const text = [
    `Subject: ${subject || "(none)"}`,
    `From: ${from || "(unknown)"}`,
    `Snippet: ${snippet || "(none)"}`,
  ].join("\n");
  const response = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
    messages: [
      {
        role: "system",
        content:
          "Classify email into: Urgent, Action Needed, Follow Up, Awaiting Reply, Meeting, FYI, Done, Payment, Newsletter, Marketing. Reply only the category name.",
      },
      { role: "user", content: text },
    ],
    max_tokens: 20,
    temperature: 0.1,
  });
  const rawText =
    response.response || response.choices?.[0]?.message?.content || "";
  const raw = rawText.trim().toLowerCase();

  for (const label of LABELS) {
    if (raw.includes(label.toLowerCase())) return { label };
  }
  return { label: "Unknown" };
}

async function testConnections(env) {
  const result = { steps: [] };
  const add = (name, ok, detail) => result.steps.push({ name, ok, detail });
  const mailboxes = [
    { name: "primary", refreshToken: env.GMAIL_REFRESH_TOKEN },
  ].filter((mailbox) => mailbox.refreshToken);

  add(
    "secrets",
    Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && mailboxes.length),
    `${mailboxes.length} mailbox token(s) set`,
  );

  for (const mailbox of mailboxes) {
    try {
      const accessToken = await refreshAccessToken(env, mailbox.refreshToken);
      add(`${mailbox.name}:token_refresh`, true, "Got access token");
      const labels = await gmailJson(
        "https://gmail.googleapis.com/gmail/v1/users/me/labels",
        accessToken,
      );
      add(
        `${mailbox.name}:gmail_labels`,
        Boolean(labels.labels),
        `Got ${labels.labels?.length || 0} labels`,
      );
      const messages = await gmailJson(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=is:unread&maxResults=1",
        accessToken,
      );
      add(
        `${mailbox.name}:gmail_unread`,
        true,
        `${messages.messages?.length || 0} unread`,
      );
    } catch (error) {
      add(`${mailbox.name}:gmail`, false, error.message);
    }
  }

  try {
    const ai = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
      messages: [
        { role: "system", content: "Reply with just: OK" },
        { role: "user", content: "test" },
      ],
      max_tokens: 5,
    });
    const response = ai.response || ai.choices?.[0]?.message?.content || "";
    add("ai", true, `AI responded: ${response.trim().slice(0, 20)}`);
  } catch (error) {
    add("ai", false, error.message);
  }

  return result;
}

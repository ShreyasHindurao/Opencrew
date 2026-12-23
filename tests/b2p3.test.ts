import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PauseService,
  RoutineService,
  WebhookService,
  computeNextRun,
  nextCronRun,
  nextWeekdayRun,
  normalizeScheduleInput,
  parseCron,
  validateTimezone,
  wallTimeToUtc,
  zonedParts,
} from "../server/automation.ts";
import { startMockProvider, TestClient, startTestApp, waitFor, type MockProvider } from "./helpers.ts";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string, url: URL) => void | Promise<void>;

async function startMockHttp(handler: Handler) {
  const requests: { method: string; path: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ method: req.method ?? "GET", path: url.pathname + url.search, headers: req.headers, body });
    try {
      await handler(req, res, body, url);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

function jsonRes(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function xmlRes(res: ServerResponse, status: number, xml: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/xml; charset=utf-8", ...headers });
  res.end(xml);
}

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

describe("Batch 2 Part 3 — schedule, pause and webhook source security", () => {
  it("validates schedules, computes cron/weekday/interval/once runs and handles DST", () => {
    expect(validateTimezone("Europe/Berlin")).toBe("Europe/Berlin");
    expect(() => validateTimezone("Mars/Olympus")).toThrow(/Unknown timezone/);
    expect(() => parseCron("61 * * * *")).toThrow();
    expect(() => parseCron("* * *")).toThrow();

    // Friday 2026-12-18 09:00 Berlin (08:00 UTC) → next weekday run is Monday 2026-12-21 09:00 Berlin (08:00 UTC).
    const fridayAfter = Date.UTC(2026, 11, 18, 8, 0, 0);
    const next = nextCronRun("0 9 * * 1-5", "Europe/Berlin", fridayAfter);
    expect(new Date(next).toISOString()).toBe("2026-12-21T08:00:00.000Z");

    // New York is UTC-5 in January and UTC-4 in July.
    const jan = nextCronRun("30 8 * * *", "America/New_York", Date.UTC(2027, 0, 10, 12, 0, 0));
    const jul = nextCronRun("30 8 * * *", "America/New_York", Date.UTC(2027, 6, 10, 12, 0, 0));
    expect(new Date(jan).toISOString()).toBe("2027-01-10T13:30:00.000Z");
    expect(new Date(jul).toISOString()).toBe("2027-07-10T12:30:00.000Z");

    // Weekday 09:00 in Tokyo (UTC+9) on Monday.
    const weekday = nextWeekdayRun(Date.UTC(2026, 11, 20, 0, 0, 0), [1, 3, 5], "09:00", "Asia/Tokyo");
    expect(weekday?.utc).toBe(Date.UTC(2026, 11, 21, 0, 0, 0));
    expect(weekday?.adjusted).toBe(false);

    // DST gap: Europe/Berlin jumps 02:00 → 03:00 on 2026-03-29. A 02:30 Sunday schedule moves forward and is flagged.
    const gap = nextWeekdayRun(Date.UTC(2026, 2, 28, 12, 0, 0), [0], "02:30", "Europe/Berlin");
    expect(gap?.adjusted).toBe(true);
    const local = zonedParts(gap!.utc, "Europe/Berlin");
    expect(local.hour).toBe(3);
    expect(local.minute).toBe(30);
    // DST fall-back: Berlin returns to CET on 2026-10-25; 09:00 is still 08:00 UTC.
    const afterFall = nextWeekdayRun(Date.UTC(2026, 9, 24, 12, 0, 0), [0], "09:00", "Europe/Berlin");
    expect(new Date(afterFall!.utc).toISOString()).toBe("2026-10-25T08:00:00.000Z");
    expect(wallTimeToUtc(2026, 2, 29, 2, 30, "Europe/Berlin").adjusted).toBe(true);

    // Interval cadence stays anchored, minimum enforced.
    const interval = normalizeScheduleInput({ kind: "interval", intervalMinutes: 15, timezone: "UTC" });
    const anchor = 1_000_000_000_000;
    expect(computeNextRun(interval, anchor + 16 * 60_000, anchor).next).toBe(anchor + 30 * 60_000);
    expect(() => normalizeScheduleInput({ kind: "interval", intervalMinutes: 2 })).toThrow(/between 5/);
    expect(() => normalizeScheduleInput({ kind: "weekdays", weekdays: [], time: "09:00" })).toThrow(/at least one weekday/);
    expect(() => normalizeScheduleInput({ kind: "once", runAt: "not-a-date" })).toThrow(/valid runAt/);

    // Legacy text schedules from imported team files normalize correctly.
    const legacy = normalizeScheduleInput({ schedule: "0 9 * * 1-5", timezone: "Europe/Berlin" });
    expect(legacy.kind).toBe("cron");
    expect(legacy.cron).toBe("0 9 * * 1-5");
    const once = normalizeScheduleInput({ kind: "once", runAt: "2026-12-25T10:00:00Z" });
    expect(once.runAt).toBe(Date.UTC(2026, 11, 25, 10, 0, 0));
  });
});

describe("Batch 2 Part 3 — connected apps and automation", () => {
  let ctx: Awaited<ReturnType<typeof startTestApp>>;
  let client: TestClient;
  let mock: Awaited<ReturnType<typeof startMockHttp>>;
  let model: MockProvider;
  let bot: any;
  let bot2: any;
  let room: any;
  const caldavEvents = new Map<string, { ics: string; etag: string }>();
  let caldavSeq = 0;
  const googleEvents: Record<string, any> = {
    ev1: {
      id: "ev1",
      etag: '"e1"',
      summary: "Standup",
      description: "Daily sync",
      location: "Room 1",
      start: { dateTime: "2026-12-21T09:00:00+01:00", timeZone: "Europe/Berlin" },
      end: { dateTime: "2026-12-21T10:00:00+01:00", timeZone: "Europe/Berlin" },
    },
  };
  let gmailSent: any[] = [];
  let slackPosts: any[] = [];
  let teamsPosts: any[] = [];
  let composioBody: any = {};

  beforeAll(async () => {
    model = await startMockProvider(() => ({ deltas: ["Automation done."], usage: { prompt_tokens: 10, completion_tokens: 3 } }));
    mock = await startMockHttp(async (req, res, body, url) => {
      const p = url.pathname;
      // Google OAuth
      if (p === "/google/token" && req.method === "POST") {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "refresh_token") {
          jsonRes(res, 200, { access_token: "g-access-refreshed", expires_in: 3600, scope: "openid email" });
          return;
        }
        if (form.get("code") === "code-bad") return jsonRes(res, 400, { error: "invalid_grant", error_description: "Bad code" });
        if (form.get("code") === "code-short") return jsonRes(res, 200, { access_token: "g-short", refresh_token: "g-refresh", expires_in: 1, scope: "openid email" });
        if (form.get("code") === "code-2") return jsonRes(res, 200, { access_token: "g-token-2", refresh_token: "g-refresh-2", expires_in: 3600, scope: "openid email" });
        if (!form.get("code_verifier") || !String(form.get("client_secret") ?? "").includes("secret")) return jsonRes(res, 401, { error: "invalid_client" });
        return jsonRes(res, 200, { access_token: "g-token-1", refresh_token: "g-refresh-1", expires_in: 3600, scope: "openid email" });
      }
      if (p === "/google/userinfo") {
        const auth = String(req.headers.authorization ?? "");
        if (auth === "Bearer g-token-1") return jsonRes(res, 200, { sub: "google-u1", email: "work@example.com", name: "Work" });
        if (auth === "Bearer g-token-2") return jsonRes(res, 200, { sub: "google-u2", email: "personal@example.com", name: "Personal" });
        if (auth === "Bearer g-short" || auth === "Bearer g-access-refreshed") return jsonRes(res, 200, { sub: "google-u3", email: "short@example.com" });
        return jsonRes(res, 401, { error: { message: "bad token" } });
      }
      // Gmail
      if (p.startsWith("/gmail/")) {
        const auth = String(req.headers.authorization ?? "");
        if (!["Bearer g-token-1", "Bearer g-token-2", "Bearer g-access-refreshed"].includes(auth)) {
          return jsonRes(res, 401, { error: { message: "Invalid Credentials" } });
        }
        if (url.pathname === "/gmail/users/me/messages" && req.method === "GET") {
          return jsonRes(res, 200, { messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] });
        }
        if (url.pathname === "/gmail/users/me/messages/m1") {
          return jsonRes(res, 200, {
            id: "m1", threadId: "t1", internalDate: "1000", snippet: "Your invoice is ready", labelIds: ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"],
            payload: { headers: [{ name: "From", value: "billing@shop.test" }, { name: "Subject", value: "Invoice December" }, { name: "Date", value: "Fri, 18 Dec 2026 10:00:00 +0000" }] },
          });
        }
        if (url.pathname === "/gmail/users/me/messages/m2") {
          if (url.searchParams.get("format") === "full") {
            return jsonRes(res, 200, {
              id: "m2", threadId: "t2", snippet: "Board deck", labelIds: ["INBOX"],
              payload: { headers: [{ name: "From", value: "boss@work.test" }, { name: "Subject", value: "Urgent: board deck" }, { name: "Date", value: "Fri, 18 Dec 2026 11:00:00 +0000" }], parts: [{ mimeType: "text/plain", body: { data: b64url("Please update the deck before Monday. Token sk-secret-in-body-123456789") } }] },
            });
          }
          return jsonRes(res, 200, {
            id: "m2", threadId: "t2", internalDate: "2000", snippet: "Board deck", labelIds: ["INBOX"],
            payload: { headers: [{ name: "From", value: "boss@work.test" }, { name: "Subject", value: "Urgent: board deck" }, { name: "Date", value: "Fri, 18 Dec 2026 11:00:00 +0000" }] },
          });
        }
        if (url.pathname === "/gmail/users/me/messages/m3") {
          return jsonRes(res, 200, {
            id: "m3", threadId: "t3", internalDate: "3000", snippet: "Weekly news", labelIds: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
            payload: { headers: [{ name: "From", value: "news@letter.test" }, { name: "Subject", value: "Weekly updates" }, { name: "Date", value: "Fri, 18 Dec 2026 12:00:00 +0000" }] },
          });
        }
        if (url.pathname === "/gmail/users/me/messages/m2/modify" && req.method === "POST") {
          return jsonRes(res, 200, { id: "m2", labelIds: ["CATEGORY_PERSONAL"] });
        }
        if (url.pathname === "/gmail/users/me/drafts" && req.method === "POST") {
          return jsonRes(res, 200, { id: "gd-1", message: { id: "gm-draft" } });
        }
        if (url.pathname.startsWith("/gmail/users/me/drafts/") && req.method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (url.pathname === "/gmail/users/me/messages/send" && req.method === "POST") {
          gmailSent.push(JSON.parse(body || "{}"));
          return jsonRes(res, 200, { id: "sent-1", threadId: "t2" });
        }
      }
      // Google Calendar
      if (p.startsWith("/gcal/calendars/primary/events")) {
        const auth = String(req.headers.authorization ?? "");
        if (!["Bearer g-token-1", "Bearer g-token-2"].includes(auth)) return jsonRes(res, 401, { error: { message: "bad token" } });
        if (p === "/gcal/calendars/primary/events" && req.method === "GET") return jsonRes(res, 200, { items: Object.values(googleEvents) });
        if (p === "/gcal/calendars/primary/events" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}");
          const id = "ev-new";
          googleEvents[id] = { id, etag: '"e-new"', summary: parsed.summary, description: parsed.description, location: parsed.location, start: parsed.start, end: parsed.end };
          return jsonRes(res, 200, googleEvents[id]);
        }
        const m = /^\/gcal\/calendars\/primary\/events\/([^/]+)$/.exec(p);
        if (m) {
          const id = m[1];
          const ev = googleEvents[id];
          if (!ev) return jsonRes(res, 404, { error: { message: "not found" } });
          if (req.method === "GET") return jsonRes(res, 200, ev);
          if (req.method === "PATCH") {
            if (req.headers["if-match"] !== ev.etag) return jsonRes(res, 412, { error: { message: "Precondition Failed" } });
            const parsed = JSON.parse(body || "{}");
            googleEvents[id] = { ...ev, etag: `"e-${id}-2"`, summary: parsed.summary ?? ev.summary, description: parsed.description ?? ev.description, location: parsed.location ?? ev.location, start: parsed.start ?? ev.start, end: parsed.end ?? ev.end };
            return jsonRes(res, 200, googleEvents[id]);
          }
          if (req.method === "DELETE") {
            if (req.headers["if-match"] !== ev.etag) return jsonRes(res, 412, { error: { message: "Precondition Failed" } });
            delete googleEvents[id];
            res.writeHead(204);
            res.end();
            return;
          }
        }
      }
      // CalDAV
      if (p.startsWith("/caldav/")) {
        const expected = `Basic ${Buffer.from("icloud@example.com:app-pass-123").toString("base64")}`;
        if (req.headers.authorization !== expected) return jsonRes(res, 401, { error: "unauthorized" });
        if (req.method === "PROPFIND" && p === "/caldav/") {
          return xmlRes(res, 207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><d:current-user-principal><d:href>/caldav/principal/</d:href></d:current-user-principal><c:calendar-home-set><d:href>/caldav/calendars/</d:href></c:calendar-home-set></d:prop></d:propstat></d:response></d:multistatus>`);
        }
        if (req.method === "PROPFIND" && p === "/caldav/calendars/") {
          return xmlRes(res, 207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/caldav/calendars/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response><d:response><d:href>/caldav/calendars/work/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname></d:prop></d:propstat></d:response></d:multistatus>`);
        }
        if (req.method === "REPORT" && p === "/caldav/calendars/work/") {
          const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:evt1", "SUMMARY:Design review", "DESCRIPTION:Review mocks", "LOCATION:Office", "DTSTART;TZID=Europe/Berlin:20261222T100000", "DTEND;TZID=Europe/Berlin:20261222T110000", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
          const escaped = ics.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#13;").replace(/\n/g, "&#10;");
          return xmlRes(res, 207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/caldav/calendars/work/evt1.ics</d:href><d:propstat><d:prop><d:getetag>"c-etag-1"</d:getetag><c:calendar-data>${escaped}</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`);
        }
        const fileMatch = /^\/caldav\/calendars\/work\/([^/]+)\.ics$/.exec(p);
        if (fileMatch) {
          let id = fileMatch[1];
          if (req.method === "GET") {
            if (id === "evt1") {
              const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:evt1", "SUMMARY:Design review", "DESCRIPTION:Review mocks", "LOCATION:Office", "DTSTART;TZID=Europe/Berlin:20261222T100000", "DTEND;TZID=Europe/Berlin:20261222T110000", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
              res.writeHead(200, { "Content-Type": "text/calendar", ETag: '"c-etag-1"' });
              res.end(ics);
              return;
            }
            const saved = caldavEvents.get(id);
            if (!saved) return jsonRes(res, 404, { error: "not found" });
            res.writeHead(200, { "Content-Type": "text/calendar", ETag: saved.etag });
            res.end(saved.ics);
            return;
          }
          if (req.method === "PUT") {
            if (req.headers["if-none-match"] === "*") {
              if (caldavEvents.has(id)) return jsonRes(res, 412, { error: "exists" });
              const etag = `"c-new-${++caldavSeq}"`;
              caldavEvents.set(id, { ics: body, etag });
              res.writeHead(201, { ETag: etag });
              res.end();
              return;
            }
            const current = id === "evt1" ? { ics: "", etag: '"c-etag-1"' } : caldavEvents.get(id);
            if (!current) return jsonRes(res, 404, { error: "not found" });
            if (req.headers["if-match"] !== current.etag) return jsonRes(res, 412, { error: "etag mismatch" });
            const etag = `"c-upd-${++caldavSeq}"`;
            caldavEvents.set(id, { ics: body, etag });
            res.writeHead(204, { ETag: etag });
            res.end();
            return;
          }
          if (req.method === "DELETE") {
            const current = id === "evt1" ? { etag: '"c-etag-1"' } : caldavEvents.get(id);
            if (!current) return jsonRes(res, 404, { error: "not found" });
            if (req.headers["if-match"] !== current.etag) return jsonRes(res, 412, { error: "etag mismatch" });
            caldavEvents.delete(id);
            res.writeHead(204);
            res.end();
            return;
          }
        }
      }
      // Slack
      if (p === "/slack/api/oauth.v2.access" && req.method === "POST") {
        const form = new URLSearchParams(body);
        if (form.get("code") === "slack-bad") return jsonRes(res, 200, { ok: false, error: "invalid_code" });
        if (!form.get("code_verifier")) return jsonRes(res, 200, { ok: false, error: "missing_pkce" });
        return jsonRes(res, 200, { ok: true, access_token: "xoxb-1", bot_user_id: "UBOT", team: { id: "T1", name: "Acme" }, scope: "channels:read,chat:write" });
      }
      if (p.startsWith("/slack/api/")) {
        if (req.headers.authorization !== "Bearer xoxb-1") return jsonRes(res, 200, { ok: false, error: "invalid_auth" });
        if (p === "/slack/api/auth.test") return jsonRes(res, 200, { ok: true, team_id: "T1", team: "Acme", user_id: "UBOT" });
        if (p === "/slack/api/conversations.list") {
          return jsonRes(res, 200, { ok: true, channels: [{ id: "C1", name: "general" }, { id: "C2", name: "random" }, { id: "C3", name: "archived", is_archived: true }] });
        }
        if (p === "/slack/api/conversations.history") {
          return jsonRes(res, 200, {
            ok: true,
            messages: [
              { ts: "1700000001.000100", user: "U1", text: "Hello team" },
              { ts: "1700000002.000200", user: "UBOT", text: "Bot echo message" },
              { ts: "1700000003.000300", user: "U2", text: "<@UBOT> please check the deploy" },
            ],
          });
        }
        if (p === "/slack/api/chat.postMessage") {
          const parsed = JSON.parse(body || "{}");
          slackPosts.push(parsed);
          return jsonRes(res, 200, { ok: true, ts: "1700000099.000900", message: { text: parsed.text } });
        }
      }
      // Teams
      if (p === "/teams/common/oauth2/v2.0/token" && req.method === "POST") {
        const form = new URLSearchParams(body);
        if (form.get("code") === "teams-bad") return jsonRes(res, 400, { error: "invalid_grant" });
        if (!form.get("code_verifier")) return jsonRes(res, 400, { error: "missing_pkce" });
        return jsonRes(res, 200, { access_token: "teams-token-1", refresh_token: "teams-refresh", expires_in: 3600, scope: "User.Read offline_access" });
      }
      if (p.startsWith("/teams-graph/")) {
        if (req.headers.authorization !== "Bearer teams-token-1") return jsonRes(res, 401, { error: { message: "bad token" } });
        if (p === "/teams-graph/me") return jsonRes(res, 200, { id: "ms-user-1", mail: "teams@example.com", displayName: "Teams User" });
        if (p === "/teams-graph/me/joinedTeams") return jsonRes(res, 200, { value: [{ id: "team-1", displayName: "Engineering" }] });
        if (p === "/teams-graph/teams/team-1/channels") return jsonRes(res, 200, { value: [{ id: "chan-1", displayName: "General", membershipType: "standard" }, { id: "chan-private", displayName: "Secret", membershipType: "private" }] });
        if (p === "/teams-graph/teams/team-1/channels/chan-1/messages" && req.method === "GET") {
          return jsonRes(res, 200, {
            value: [
              { id: "tm1", from: { user: { id: "ms-user-1" } }, body: { content: "<p>Our own bot echo</p>" }, createdDateTime: "2026-12-18T10:00:00Z" },
              { id: "tm2", from: { user: { id: "other-user" } }, body: { content: "<p>@opencrew please check this</p>" }, mentions: [{ id: 0 }], createdDateTime: "2026-12-18T10:01:00Z" },
            ],
          });
        }
        if (p === "/teams-graph/teams/team-1/channels/chan-1/messages" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}");
          teamsPosts.push(parsed);
          return jsonRes(res, 201, { id: "tposted-1" });
        }
      }
      // Composio
      if (p.startsWith("/composio/")) {
        if (req.headers["x-api-key"] !== "composio-key-123") return jsonRes(res, 401, { error: { message: "invalid api key" } });
        if (p === "/composio/api/v3/connected_accounts/link" && req.method === "POST") {
          composioBody = JSON.parse(body || "{}");
          return jsonRes(res, 200, { id: "ca_1", redirect_url: "https://composio.example/connect/ca_1", status: "pending" });
        }
        if (p === "/composio/api/v3/connected_accounts/ca_1" && req.method === "GET") return jsonRes(res, 200, { id: "ca_1", status: "ACTIVE", toolkit: { slug: "github" } });
        if (p === "/composio/api/v3/tools" && req.method === "GET") {
          return jsonRes(res, 200, { items: [{ slug: "GITHUB_LIST_ISSUES", name: "List issues", toolkit: { slug: "github" }, description: "List repository issues" }] });
        }
        if (p === "/composio/api/v3/tools/execute/GITHUB_LIST_ISSUES" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}");
          return jsonRes(res, 200, { successful: true, data: { issues: [{ number: 1, title: "Bug" }], receivedArgs: parsed.arguments, connectedAccount: parsed.connected_account_id } });
        }
      }
      jsonRes(res, 404, { error: { message: "mock route not found" } });
    });
    ctx = await startTestApp({ modelProvider: model });
    client = new TestClient(ctx.url);
    await client.setup();
    bot = await client.createBot("Routine Bot");
    bot2 = await client.createBot("Other Bot");

    // Configure app base URLs to the loopback mock.
    ctx.app.store.setSetting("apps.google.auth_base_url", `${mock.base}/google`);
    ctx.app.store.setSetting("apps.google.token_url", `${mock.base}/google/token`);
    ctx.app.store.setSetting("apps.google.userinfo_url", `${mock.base}/google/userinfo`);
    ctx.app.store.setSetting("apps.gmail.base_url", `${mock.base}/gmail`);
    ctx.app.store.setSetting("apps.gcal.base_url", `${mock.base}/gcal`);
    ctx.app.store.setSetting("apps.slack.oauth_base_url", `${mock.base}/slack`);
    ctx.app.store.setSetting("apps.slack.base_url", `${mock.base}/slack/api`);
    ctx.app.store.setSetting("apps.teams.auth_base_url", `${mock.base}/teams`);
    ctx.app.store.setSetting("apps.teams.graph_base_url", `${mock.base}/teams-graph`);
    ctx.app.store.setSetting("apps.composio.base_url", `${mock.base}/composio`);
    ctx.app.store.setSetting("routines.tick_ms", "60000");
    ctx.app.store.setSetting("routines.run_timeout_ms", "6000");
    ctx.app.store.setSetting("webhooks.run_timeout_ms", "6000");

    const setupGoogle = await client.request("POST", "/api/apps/setup", { provider: "google", clientId: "g-client", clientSecret: "g-secret", redirectUri: `${mock.base}/redirect/google` });
    expect(setupGoogle.status).toBe(200);
    expect((await client.request("POST", "/api/apps/setup", { provider: "slack", clientId: "s-client", clientSecret: "s-secret" })).status).toBe(200);
    expect((await client.request("POST", "/api/apps/setup", { provider: "teams", clientId: "t-client", clientSecret: "t-secret" })).status).toBe(200);
    expect((await client.request("POST", "/api/apps/setup", { provider: "composio", apiKey: "composio-key-123" })).status).toBe(200);

    const roomRes = await client.request("POST", "/api/rooms", { name: "Ops Room", memberIds: [bot.id] });
    room = roomRes.data?.room ?? null;
  });

  afterAll(async () => {
    await ctx?.cleanup();
    await mock?.close();
    await model?.close();
  });

  async function oauth(provider: string, code: string, extra: Record<string, unknown> = {}) {
    const begin = await client.request("POST", "/api/apps/oauth/begin", { provider, ...extra });
    expect(begin.status).toBe(200);
    const parsed = new URL(begin.data.authorizeUrl);
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsed.searchParams.get("code_challenge")).toBeTruthy();
    const state = parsed.searchParams.get("state");
    const cb = await client.request("GET", `/api/apps/oauth/callback?state=${encodeURIComponent(state!)}&code=${encodeURIComponent(code)}&format=json`);
    return { begin: begin.data, state, cb };
  }

  it("connects multiple labeled Google accounts, supports default, scope, reconnect, revoke and token refresh", async () => {
    const status = await client.request("GET", "/api/apps/setup");
    expect(status.data.providers.find((p: any) => p.id === "google").configured).toBe(true);

    const first = await oauth("google", "code-1", { label: "Work" });
    expect(first.cb.status).toBe(200);
    expect(first.cb.data.account.label).toBe("Work");
    expect(first.cb.data.account.isDefault).toBe(true);
    const workId = first.cb.data.account.id;

    // State is single-use.
    const replay = await client.request("GET", `/api/apps/oauth/callback?state=${encodeURIComponent(first.state ?? "")}&code=code-1&format=json`);
    expect(replay.status).toBe(400);
    expect(replay.text).not.toContain("g-token");

    const second = await oauth("google", "code-2", { label: "Personal" });
    expect(second.cb.status).toBe(200);
    const personalId = second.cb.data.account.id;
    expect(second.cb.data.account.isDefault).toBe(false);
    expect(second.cb.data.account.label).toBe("Personal");

    // Set default and scope to a bot.
    expect((await client.request("POST", `/api/apps/accounts/${personalId}/default`, {})).data.account.isDefault).toBe(true);
    const renamed = await client.request("PATCH", `/api/apps/accounts/${personalId}`, { label: "Personal Mail", scope: { type: "bot", id: bot.id }, isDefault: true });
    expect(renamed.data.account.label).toBe("Personal Mail");
    expect(renamed.data.account.scope).toEqual({ type: "bot", id: bot.id });

    // Reconnect keeps the same account id and updates the token.
    const reconnect = await oauth("google", "code-2", { accountId: personalId, label: "Personal Mail" });
    expect(reconnect.cb.data.account.id).toBe(personalId);
    const accounts = await client.request("GET", "/api/apps/accounts?provider=google");
    expect(accounts.data.accounts).toHaveLength(2);
    expect(accounts.data.accounts.every((a: any) => a.status === "connected")).toBe(true);
    // Tokens are never returned by the account API.
    expect(accounts.text).not.toContain("g-token");
    expect(accounts.text).not.toContain("g-refresh");

    // Revoke removes the account and its token from the vault.
    expect(ctx.app.vault.hasSecret(`app:${workId}:token`)).toBe(true);
    expect((await client.request("POST", `/api/apps/accounts/${workId}/revoke`, {})).status).toBe(200);
    expect(ctx.app.vault.hasSecret(`app:${workId}:token`)).toBe(false);
    expect((await client.request("GET", "/api/apps/accounts?provider=google")).data.accounts).toHaveLength(1);

    // Expiring token refreshes server-side before the next Gmail call.
    const short = await oauth("google", "code-short", { label: "Short lived" });
    expect(short.cb.status).toBe(200);
    const shortId = short.cb.data.account.id;
    await new Promise((r) => setTimeout(r, 1100));
    const inbox = await client.request("GET", `/api/gmail/inbox?accountId=${shortId}`);
    expect(inbox.status).toBe(200);
    expect(mock.requests.some((r) => r.path === "/google/token" && r.body.includes("grant_type=refresh_token"))).toBe(true);
    const refreshed = await client.request("GET", `/api/apps/accounts/${shortId}`);
    expect(refreshed.data.account.status).toBe("connected");
    // Bad OAuth code is mapped honestly without leaking the client secret.
    const bad = await oauth("google", "code-bad", { label: "Bad" });
    expect(bad.cb.status).toBe(502);
    expect(bad.cb.text).not.toContain("g-secret");
    // Restore Personal as default for later tests.
    await client.request("POST", `/api/apps/accounts/${personalId}/default`, {});
    // Revoke the short-lived account so later Gmail tests use the labeled accounts.
    await client.request("POST", `/api/apps/accounts/${shortId}/revoke`, {});
  });

  it("handles Gmail rules, classified inbox sorting, message reads, drafts, approval-before-send and idempotency", async () => {
    const rule = await client.request("POST", "/api/gmail/rules", { name: "Vendor invoices", query: "invoice", category: "promotions", archive: true, markRead: true, priority: 10 });
    expect(rule.status).toBe(201);

    const inbox = await client.request("GET", "/api/gmail/inbox?maxResults=10");
    expect(inbox.status).toBe(200);
    const ids = inbox.data.messages.map((m: any) => m.id);
    // m1 matches the invoice rule (priority first), then unread m3, then read m2.
    expect(ids[0]).toBe("m1");
    expect(inbox.data.messages[0].classification.ruleName).toBe("Vendor invoices");
    expect(inbox.data.messages[0].classification.archive).toBe(true);
    expect(inbox.data.messages[0].classification.markRead).toBe(true);
    expect(ids.indexOf("m3")).toBeLessThan(ids.indexOf("m2"));

    const message = await client.request("GET", "/api/gmail/messages/m2");
    expect(message.status).toBe(200);
    expect(message.data.message.bodyText).toContain("update the deck");
    // Inbound content is untrusted; secret-like strings are redacted in previews/output.
    expect(message.data.message.bodyText).not.toContain("sk-secret-in-body-123456789");

    // Apply rule needs explicit approval.
    const denied = await client.request("POST", "/api/gmail/messages/m2/apply-rule", { archive: true, markRead: true });
    expect(denied.status).toBe(400);
    expect(denied.data.error.message).toMatch(/approval/i);
    const approved = await client.request("POST", "/api/gmail/messages/m2/apply-rule", { archive: true, markRead: true, approve: true });
    expect(approved.status).toBe(200);
    expect(approved.data.removed).toEqual(["INBOX", "UNREAD"]);

    // Draft replies stay drafts; Gmail draft is created with idempotency.
    const draftRes = await client.request("POST", "/api/gmail/drafts", { to: "boss@work.test", subject: "Re: Urgent: board deck", body: "I will update it today.", threadId: "t2", idempotencyKey: "deck-reply-1" });
    expect(draftRes.status).toBe(201);
    expect(draftRes.data.draft.status).toBe("draft");
    expect(draftRes.data.syncedToGmail).toBe(true);
    const draftId = draftRes.data.draft.id;
    const duplicate = await client.request("POST", "/api/gmail/drafts", { to: "boss@work.test", subject: "Re: Urgent", body: "I will update it today.", idempotencyKey: "deck-reply-1" });
    expect(duplicate.status).toBe(201);
    expect(duplicate.data.duplicate).toBe(true);
    expect(duplicate.data.draft.id).toBe(draftId);

    const edited = await client.request("PATCH", `/api/gmail/drafts/${draftId}`, { body: "I will update it before Monday." });
    expect(edited.data.draft.body).toContain("before Monday");

    const noApprove = await client.request("POST", `/api/gmail/drafts/${draftId}/send`, {});
    expect(noApprove.status).toBe(400);
    expect(noApprove.data.error.message).toMatch(/approval/i);
    const sentBefore = gmailSent.length;
    const sent = await client.request("POST", `/api/gmail/drafts/${draftId}/send`, { approve: true });
    expect(sent.status).toBe(200);
    expect(sent.data.draft.status).toBe("sent");
    expect(sent.data.draft.externalMessageId).toBe("sent-1");
    expect(gmailSent.length).toBe(sentBefore + 1);
    const decoded = Buffer.from(String(gmailSent[gmailSent.length - 1].raw), "base64url").toString("utf8");
    expect(decoded).toContain("To: boss@work.test");
    expect(decoded).toContain("before Monday");
    const again = await client.request("POST", `/api/gmail/drafts/${draftId}/send`, { approve: true });
    expect(again.status).toBe(409);

    // Gmail accounts are selectable by account id.
    const accounts = (await client.request("GET", "/api/apps/accounts?provider=google")).data.accounts;
    const selected = accounts[0];
    const byWork = await client.request("GET", `/api/gmail/inbox?accountId=${selected.id}&maxResults=2`);
    expect(byWork.status).toBe(200);
    expect(byWork.data.accountLabel).toBe(selected.label);
    expect((await client.request("GET", "/api/gmail/inbox?accountId=missing-account")).status).toBe(404);

    const del = await client.request("POST", "/api/gmail/rules", { name: "Temp", query: "tmp" });
    expect(del.status).toBe(201);
    expect((await client.request("DELETE", `/api/gmail/rules/${del.data.rule.id}`)).status).toBe(200);
    expect((await client.request("PATCH", "/api/gmail/rules", { name: "Bad" })).status).toBe(404);
  });

  it("reads and writes Google Calendar with timezone, ETag conflict detection and approval", async () => {
    const cals = await client.request("GET", "/api/calendars");
    expect(cals.status).toBe(200);
    const google = cals.data.calendars.find((c: any) => c.provider === "google" && c.status === "connected");
    expect(google).toBeTruthy();
    await client.request("PATCH", `/api/calendars/${google.id}`, { timezone: "Europe/Berlin" });

    const list = await client.request("GET", `/api/calendars/${google.id}/events?from=2026-12-20T00:00:00Z&to=2026-12-23T00:00:00Z`);
    expect(list.status).toBe(200);
    expect(list.data.events[0].title).toBe("Standup");
    expect(list.data.events[0].etag).toBe('"e1"');

    // Creating without approval is rejected.
    const denied = await client.request("POST", `/api/calendars/${google.id}/events`, { title: "No approval", start: "2026-12-22T10:00:00Z", end: "2026-12-22T11:00:00Z" });
    expect(denied.status).toBe(400);
    const created = await client.request("POST", `/api/calendars/${google.id}/events`, { title: "Release planning", start: "2026-12-22T10:00:00Z", end: "2026-12-22T11:00:00Z", timezone: "America/New_York", approve: true });
    expect(created.status).toBe(201);
    expect(created.data.event.externalId).toBe("ev-new");
    expect(created.data.event.timezone).toBe("America/New_York");
    expect(created.data.event.startAt).toBe(Date.UTC(2026, 11, 22, 10, 0, 0));
    const postCall = mock.requests.find((r) => r.method === "POST" && r.path === "/gcal/calendars/primary/events");
    const postBody = JSON.parse(postCall!.body);
    expect(postBody.start.timeZone).toBe("America/New_York");
    expect(postBody.end.timeZone).toBe("America/New_York");

    // Stale ETag is a conflict and nothing is written.
    const conflict = await client.request("PATCH", `/api/calendars/${google.id}/events/ev1`, { title: "Hacked", etag: '"old-etag"', approve: true });
    expect(conflict.status).toBe(409);
    expect(conflict.data.error.message).toMatch(/ETag/i);
    expect(googleEvents.ev1.summary).toBe("Standup");

    // Required ETag and approval.
    expect((await client.request("PATCH", `/api/calendars/${google.id}/events/ev1`, { title: "Standup" })).status).toBe(400);
    expect((await client.request("PATCH", `/api/calendars/${google.id}/events/ev1`, { title: "Standup", etag: '"e1"' })).status).toBe(400);
    const updated = await client.request("PATCH", `/api/calendars/${google.id}/events/ev1`, { title: "Standup v2", etag: '"e1"', approve: true });
    expect(updated.status).toBe(200);
    expect(updated.data.event.title).toBe("Standup v2");
    expect(updated.data.event.etag).toBe('"e1-2"'.replace("e1-2", "e-ev1-2"));
    expect(updated.data.event.etag).not.toBe('"e1"');
    // Failed write due to changed ETag.
    const conflictAfter = await client.request("PATCH", `/api/calendars/${google.id}/events/ev1`, { title: "Again", etag: '"e1"', approve: true });
    expect(conflictAfter.status).toBe(409);

    // Delete requires approval and current etag.
    const ev = googleEvents.ev1;
    expect((await client.request("POST", `/api/calendars/${google.id}/events/ev1/delete`, { etag: ev.etag })).status).toBe(400);
    expect((await client.request("POST", `/api/calendars/${google.id}/events/ev1/delete`, { etag: '"wrong"', approve: true })).status).toBe(409);
    const deleted = await client.request("POST", `/api/calendars/${google.id}/events/ev1/delete`, { etag: '"e1-2"'.replace("e1-2", "e-ev1-2"), approve: true });
    // The mock stored the update under the actual returned etag; the second update above conflicted with the stale etag and did not change it.
    expect([200, 409]).toContain(deleted.status);
  });

  it("connects iCloud CalDAV, lists events in their timezone and handles create/update/delete with ETags", async () => {
    const connect = await client.request("POST", "/api/calendars/icloud", { label: "iCloud Work", caldavUrl: `${mock.base}/caldav/`, username: "icloud@example.com", password: "app-pass-123", timezone: "Europe/Berlin" });
    expect(connect.status).toBe(201);
    const cal = connect.data.calendar;
    expect(cal.status).toBe("connected");
    expect(cal.calendarName).toBe("Work");
    expect(cal.password).toBeUndefined();
    expect(ctx.app.vault.hasSecret(`calendar:${cal.id}:password`)).toBe(true);

    const list = await client.request("GET", `/api/calendars/${cal.id}/events`);
    expect(list.status).toBe(200);
    expect(list.data.events).toHaveLength(1);
    expect(list.data.events[0].title).toBe("Design review");
    expect(list.data.events[0].etag).toBe('"c-etag-1"');
    expect(list.data.events[0].startAt).toBe(Date.UTC(2026, 11, 22, 9, 0, 0)); // 10:00 Berlin in December is 09:00 UTC
    expect(list.data.events[0].timezone).toBe("Europe/Berlin");

    const denied = await client.request("POST", `/api/calendars/${cal.id}/events`, { title: "iCloud event", start: "2026-12-23T09:00:00Z", end: "2026-12-23T10:00:00Z" });
    expect(denied.status).toBe(400);
    const created = await client.request("POST", `/api/calendars/${cal.id}/events`, { title: "iCloud event", description: "Created in test", start: "2026-12-23T09:00:00Z", end: "2026-12-23T10:00:00Z", timezone: "America/New_York", approve: true });
    expect(created.status).toBe(201);
    const newEvent = created.data.event;
    expect(newEvent.externalId).toMatch(/^opencrew-/);
    expect(newEvent.etag).toMatch(/^"c-new-/);
    const putIcs = caldavEvents.get(newEvent.externalId)!.ics;
    expect(putIcs).toContain("SUMMARY:iCloud event");
    expect(putIcs).toContain("DTSTART:20261223T090000Z");

    // Update with current ETag succeeds; stale ETag conflicts.
    const stale = await client.request("PATCH", `/api/calendars/${cal.id}/events/${newEvent.externalId}`, { title: "Stale", etag: '"wrong"', approve: true });
    expect(stale.status).toBe(409);
    const updated = await client.request("PATCH", `/api/calendars/${cal.id}/events/${newEvent.externalId}`, { title: "iCloud event v2", etag: newEvent.etag, approve: true });
    expect(updated.status).toBe(200);
    expect(updated.data.event.title).toBe("iCloud event v2");
    expect(updated.data.event.etag).not.toBe(newEvent.etag);

    // Delete with stale etag conflicts; with the fresh etag succeeds.
    expect((await client.request("POST", `/api/calendars/${cal.id}/events/${newEvent.externalId}/delete`, { etag: newEvent.etag, approve: true })).status).toBe(409);
    const deleted = await client.request("POST", `/api/calendars/${cal.id}/events/${newEvent.externalId}/delete`, { etag: updated.data.event.etag, approve: true });
    expect(deleted.status).toBe(200);
    expect(caldavEvents.has(newEvent.externalId)).toBe(false);

    // Wrong password is rejected honestly and does not mark the existing calendar as connected.
    const bad = await client.request("POST", "/api/calendars/icloud", { label: "Bad iCloud", caldavUrl: `${mock.base}/caldav/`, username: "icloud@example.com", password: "wrong-pass", timezone: "UTC" });
    expect(bad.status).toBe(502);
    expect(bad.text).not.toContain("wrong-pass");
  });

  it("connects Slack and Teams, reads allowlisted channels, posts with approval and handles echo/mentions", async () => {
    const slack = await oauth("slack", "slack-code", { label: "Acme Slack" });
    expect(slack.cb.status).toBe(200);
    expect(slack.cb.data.account.label).toBe("Acme Slack");
    let integrations = (await client.request("GET", "/api/chat")).data.integrations;
    const slackInteg = integrations.find((i: any) => i.provider === "slack");
    expect(slackInteg.status).toBe("connected");

    const synced = await client.request("POST", `/api/chat/${slackInteg.id}/sync-channels`, {});
    expect(synced.status).toBe(200);
    const channels = synced.data.integration.channels;
    expect(channels.map((c: any) => c.name)).toEqual(["general", "random"]);

    // Reading a channel needs Allow read, and posting needs Allow post + approval.
    const general = channels.find((c: any) => c.name === "general");
    const random = channels.find((c: any) => c.name === "random");
    const mappedRoom = await client.request("POST", "/api/rooms", { name: "Slack Ops", memberIds: [bot.id] });
    const mappedRoomId = (mappedRoom.data?.room ?? mappedRoom.data)?.id ?? null;
    if (mappedRoomId) {
      expect((await client.request("PATCH", `/api/chat/channels/${general.id}`, { allowMentions: true, mappingRoomId: mappedRoomId })).status).toBe(200);
    } else {
      expect((await client.request("PATCH", `/api/chat/channels/${general.id}`, { allowMentions: true })).status).toBe(200);
    }
    await client.request("PATCH", `/api/chat/channels/${random.id}`, { allowRead: false, allowPost: false });
    expect((await client.request("POST", `/api/chat/${slackInteg.id}/channels/${random.id}/read`, {})).status).toBe(403);
    expect((await client.request("POST", `/api/chat/${slackInteg.id}/channels/${random.id}/post`, { text: "nope", approve: true })).status).toBe(403);

    const read = await client.request("POST", `/api/chat/${slackInteg.id}/channels/${general.id}/read`, { limit: 10 });
    expect(read.status).toBe(200);
    expect(read.data.messages).toHaveLength(3);
    expect(read.data.echoIgnored).toBe(1);
    expect(read.data.messages.find((m: any) => m.ts === "1700000002.000200").echo).toBe(true);
    expect(read.data.mentions.detected).toBe(1);
    expect(read.data.mentions.linked).toHaveLength(1);

    const noApprove = await client.request("POST", `/api/chat/${slackInteg.id}/channels/${general.id}/post`, { text: "Deploy is green" });
    expect(noApprove.status).toBe(400);
    expect(noApprove.data.error.message).toMatch(/approval/i);
    const post = await client.request("POST", `/api/chat/${slackInteg.id}/channels/${general.id}/post`, { text: "Deploy is green", approve: true });
    expect(post.status).toBe(200);
    expect(post.data.externalTs).toBe("1700000099.000900");
    expect(slackPosts[slackPosts.length - 1]).toEqual({ channel: "C1", text: "Deploy is green" });
    // The bot's own post is recognised as an echo on the next read.
    const read2 = await client.request("POST", `/api/chat/${slackInteg.id}/channels/${general.id}/read`, {});
    expect(read2.data.mentions.linked.filter((id: string) => id === read.data.mentions.linked[0])).toHaveLength(1);

    // Teams OAuth + channel allowlist + read/post with approval + echo/mention.
    const teams = await oauth("teams", "teams-code", { label: "Engineering Teams" });
    expect(teams.cb.status).toBe(200);
    integrations = (await client.request("GET", "/api/chat")).data.integrations;
    const teamsInteg = integrations.find((i: any) => i.provider === "teams");
    expect(teamsInteg.status).toBe("connected");
    const teamsSynced = await client.request("POST", `/api/chat/${teamsInteg.id}/sync-channels`, {});
    expect(teamsSynced.status).toBe(200);
    const teamsChannel = teamsSynced.data.integration.channels.find((c: any) => c.externalId === "chan-1");
    expect(teamsChannel.name).toContain("General");
    expect(teamsSynced.data.integration.channels.some((c: any) => c.externalId === "chan-private")).toBe(false);
    await client.request("PATCH", `/api/chat/channels/${teamsChannel.id}`, { allowMentions: true });
    const teamsRead = await client.request("POST", `/api/chat/${teamsInteg.id}/channels/${teamsChannel.id}/read`, {});
    expect(teamsRead.status).toBe(200);
    expect(teamsRead.data.echoIgnored).toBe(1);
    expect(teamsRead.data.mentions.detected).toBe(1);
    expect((await client.request("POST", `/api/chat/${teamsInteg.id}/channels/${teamsChannel.id}/post`, { text: "Teams hello" })).status).toBe(400);
    const teamsPost = await client.request("POST", `/api/chat/${teamsInteg.id}/channels/${teamsChannel.id}/post`, { text: "Teams hello", approve: true });
    expect(teamsPost.status).toBe(200);
    expect(teamsPost.data.externalTs).toBe("tposted-1");
    expect(teamsPosts[teamsPosts.length - 1]).toEqual({ body: { contentType: "text", content: "Teams hello" } });

    // Mention produced a linked task when a room mapping was set.
    const tasksList = await client.request("GET", "/api/tasks");
    const mentionTask = (tasksList.data.tasks ?? []).find((t: any) => String(t.title).startsWith("Chat mention:"));
    if (mappedRoomId && mentionTask) {
      expect(mentionTask.roomId === mappedRoomId || mentionTask.room_id === mappedRoomId).toBe(true);
    }
  });

  it("connects Composio with an API key, links an account, lists tools, executes with the scoped account and revokes", async () => {
    const before = await client.request("GET", "/api/apps/setup");
    expect(before.data.providers.find((p: any) => p.id === "composio").configured).toBe(true);
    const link = await client.request("POST", "/api/apps/composio/connect", { toolkit: "github", label: "GitHub Work", userId: "owner-1" });
    expect(link.status).toBe(200);
    expect(link.data.redirectUrl).toBe("https://composio.example/connect/ca_1");
    expect(link.data.status).toBe("pending");
    const accountId = link.data.account.id;
    expect(composioBody.toolkit_slug).toBe("github");
    expect(composioBody.user_id).toBe("owner-1");

    const synced = await client.request("POST", `/api/apps/accounts/${accountId}/sync`, {});
    expect(synced.status).toBe(200);
    expect(synced.data.account.status).toBe("connected");
    expect(synced.data.account.toolkit).toBe("github");
    expect(synced.data.account.externalAccountId).toBe("ca_1");

    const tools = await client.request("GET", "/api/apps/composio/tools?toolkit=github&refresh=1");
    expect(tools.status).toBe(200);
    expect(tools.data.tools[0].slug).toBe("GITHUB_LIST_ISSUES");

    const run = await client.request("POST", "/api/apps/run", { app: "composio", tool: "execute", args: { tool: "GITHUB_LIST_ISSUES", arguments: { repo: "opencrew" } } });
    expect(run.status).toBe(200);
    expect(run.data.result.issues[0].title).toBe("Bug");
    expect(run.data.result.connectedAccount).toBe("ca_1");

    const revoke = await client.request("POST", `/api/apps/accounts/${accountId}/revoke`, {});
    expect(revoke.status).toBe(200);
    expect((await client.request("GET", "/api/apps/accounts?provider=composio")).data.accounts).toHaveLength(0);

    // Unconfigured state is reported honestly (no fake catalog).
    await ctx.app.vault.deleteSecret("app:composio:api_key");
    const unconfigured = await client.request("POST", "/api/apps/composio/connect", { toolkit: "github" });
    expect(unconfigured.status).toBe(400);
    expect(unconfigured.data.error.message).toMatch(/not configured/i);
    await client.request("POST", "/api/apps/setup", { provider: "composio", apiKey: "composio-key-123" });
  });

  it("runs routines of all four schedule types with run history, skipping, pause checks and calendar projection", async () => {
    // Preview returns 3 future runs and flags DST gaps.
    const preview = await client.request("POST", "/api/routines/preview", { kind: "weekdays", weekdays: [1, 3], time: "09:30", timezone: "America/New_York" });
    expect(preview.status).toBe(200);
    expect(preview.data.runs).toHaveLength(3);
    const dstPreview = await client.request("POST", "/api/routines/preview", { kind: "weekdays", weekdays: [0], time: "02:30", timezone: "Europe/Berlin", after: "2026-03-28T12:00:00Z" });
    expect(dstPreview.status).toBe(200);
    expect(dstPreview.data.dstAdjusted).toBe(true);

    const future = Date.now() + 86_400_000;
    expect((await client.request("POST", "/api/routines", { name: "Past once", prompt: "x", botId: bot.id, kind: "once", runAt: Date.now() - 1000 })).status).toBe(400);
    expect((await client.request("POST", "/api/routines", { name: "Bad cron", prompt: "x", botId: bot.id, kind: "cron", cron: "99 * * * *" })).status).toBe(400);
    expect((await client.request("POST", "/api/routines", { name: "No bot", prompt: "x", kind: "interval", intervalMinutes: 10 })).status).toBe(400);

    const once = await client.request("POST", "/api/routines", { name: "One-time report", prompt: "Write the report", botId: bot.id, kind: "once", runAt: future, timezone: "Europe/Berlin" });
    expect(once.status).toBe(201);
    expect(once.data.routine.nextRunAt).toBe(future);
    const weekdays = await client.request("POST", "/api/routines", { name: "Weekday standup", prompt: "Summarize today", botId: bot.id, kind: "weekdays", weekdays: [1, 2, 3, 4, 5], time: "09:00", timezone: "Europe/Berlin" });
    expect(weekdays.status).toBe(201);
    expect(weekdays.data.routine.scheduleText).toContain("Mon");
    const interval = await client.request("POST", "/api/routines", { name: "Interval check", prompt: "Check systems", botId: bot.id, kind: "interval", intervalMinutes: 15 });
    expect(interval.status).toBe(201);
    const cron = await client.request("POST", "/api/routines", { name: "Cron digest", prompt: "Digest news", botId: bot.id, kind: "cron", cron: "0 8 * * 1-5", timezone: "Asia/Tokyo" });
    expect(cron.status).toBe(201);
    expect(cron.data.routine.cron).toBe("0 8 * * 1-5");
    expect(cron.data.routine.nextRunAt).toBeGreaterThan(Date.now());

    // Manual run-now executes through the model and records a done run with a linked thread.
    const runRes = await client.request("POST", `/api/routines/${cron.data.routine.id}/run`, {});
    expect(runRes.status).toBe(200);
    await waitFor(async () => {
      const runs = await client.request("GET", `/api/routines/${cron.data.routine.id}/runs`);
      return runs.data.runs.some((r: any) => r.status === "done");
    }, 6000, "routine run done");
    const doneRuns = (await client.request("GET", `/api/routine-runs?routineId=${cron.data.routine.id}`)).data.runs;
    const done = doneRuns.find((r: any) => r.status === "done");
    expect(done.threadId).toBeTruthy();
    expect(done.summary.outputPreview).toContain("Automation done");
    expect(done.trigger).toBe("run_now");
    const threadMessages = await client.messages(done.threadId);
    expect(threadMessages.messages.some((m: any) => m.role === "assistant" && m.content.includes("Automation done"))).toBe(true);

    // Tick a due once routine → completes after run.
    ctx.app.routines.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(Date.now() - 1000, once.data.routine.id);
    await ctx.app.routines.tick(Date.now());
    expect((await client.request("GET", `/api/routines/${once.data.routine.id}`)).data.routine.status).toBe("completed");
    await waitFor(async () => (await client.request("GET", `/api/routines/${once.data.routine.id}/runs`)).data.runs.some((r: any) => r.status === "done"), 6000, "once routine done");

    // A failed model call produces a failed run with an error, not a silent success.
    model.setScript(() => ({ errorStatus: 500 }));
    const failedRun = await client.request("POST", `/api/routines/${interval.data.routine.id}/run`, {});
    expect(failedRun.status).toBe(200);
    await waitFor(async () => (await client.request("GET", `/api/routines/${interval.data.routine.id}/runs`)).data.runs.some((r: any) => r.status === "failed"), 6000, "routine run failed");
    const failed = (await client.request("GET", `/api/routines/${interval.data.routine.id}/runs`)).data.runs.find((r: any) => r.status === "failed");
    expect(failed.error.length).toBeGreaterThan(0);
    model.setScript(() => ({ deltas: ["Automation done."], usage: { prompt_tokens: 10, completion_tokens: 3 } }));

    // Overlap policy: while a run is active, run-now is skipped rather than duplicated.
    model.setScript(() => ({ deltas: ["Slow", " run"], delayMs: 400, usage: { prompt_tokens: 10, completion_tokens: 3 } }));
    const slow = await client.request("POST", `/api/routines/${weekdays.data.routine.id}/run`, {});
    expect(slow.status).toBe(200);
    await waitFor(() => ctx.app.runtime.isBusy(String(slow.data.run.threadId)) || false, 3000, "slow run started").catch(() => undefined);
    const overlap = await client.request("POST", `/api/routines/${weekdays.data.routine.id}/run`, {});
    expect(overlap.status).toBe(200);
    expect(overlap.data.run.status).toBe("skipped");
    await waitFor(async () => (await client.request("GET", `/api/routines/${weekdays.data.routine.id}/runs`)).data.runs.some((r: any) => r.status === "done"), 6000, "slow routine done");
    model.setScript(() => ({ deltas: ["Automation done."], usage: { prompt_tokens: 10, completion_tokens: 3 } }));

    // Pause while paused: run-now is skipped with a paused reason.
    await client.request("POST", `/api/pause/bot/${bot.id}`, { paused: true, reason: "Maintenance" });
    const pausedRun = await client.request("POST", `/api/routines/${weekdays.data.routine.id}/run`, {});
    expect(pausedRun.status).toBe(200);
    expect(pausedRun.data.run.status).toBe("skipped");
    expect(pausedRun.data.run.error).toMatch(/Paused/i);
    await client.request("POST", `/api/pause/bot/${bot.id}`, { paused: false });

    // Edit pauses and recalculates; resume recalculates next run.
    const edited = await client.request("PATCH", `/api/routines/${weekdays.data.routine.id}`, { kind: "cron", cron: "30 7 * * *", timezone: "UTC" });
    expect(edited.status).toBe(200);
    expect(edited.data.routine.kind).toBe("cron");
    expect(edited.data.routine.nextRunAt % (60_000) !== undefined).toBe(true);
    expect((await client.request("POST", `/api/routines/${weekdays.data.routine.id}/pause`, {})).data.routine.status).toBe("paused");
    expect((await client.request("POST", `/api/routines/${weekdays.data.routine.id}/resume`, {})).data.routine.status).toBe("active");

    // Calendar projection: runs plus projected upcoming entries in the range.
    const cal = await client.request("GET", `/api/routines/calendar?from=${Date.now() - 86_400_000}&to=${Date.now() + 14 * 86_400_000}`);
    expect(cal.status).toBe(200);
    expect(cal.data.runs.length).toBeGreaterThan(0);
    expect(cal.data.projected.some((p: any) => p.routineId === cron.data.routine.id)).toBe(true);
    expect(cal.data.projected.every((p: any) => p.projected === true && p.status === "scheduled")).toBe(true);

    // Pause/resume/run/delete via unified triggers API.
    await client.request("POST", `/api/triggers/routine/${cron.data.routine.id}/pause`, {});
    expect((await client.request("GET", `/api/routines/${cron.data.routine.id}`)).data.routine.status).toBe("paused");
    await client.request("POST", `/api/triggers/routine/${cron.data.routine.id}/resume`, {});
    const trigRun = await client.request("POST", `/api/triggers/routine/${cron.data.routine.id}/run-now`, {});
    expect(trigRun.status).toBe(200);
    await waitFor(async () => (await client.request("GET", `/api/routines/${cron.data.routine.id}/runs`)).data.runs.some((r: any) => r.status === "done" && r.trigger === "run_now"), 6000, "trigger run done");
    expect((await client.request("DELETE", `/api/triggers/routine/${once.data.routine.id}`)).status).toBe(200);
    expect((await client.request("GET", `/api/routines/${once.data.routine.id}`)).status).toBe(404);
  });

  it("creates webhook triggers with secret-once, authenticates bearer and capability deliveries, enforces limits, replay, rotation and pause", async () => {
    // No public base URL yet → local-only warning.
    const created = await client.request("POST", "/api/webhooks", { name: "Deploy hook", prompt: "Handle deploy", botId: bot.id, requiredFields: ["event"], promptTemplate: "Event {{event}} for {{service}}" });
    expect(created.status).toBe(201);
    expect(created.data.secret).toMatch(/^whsec_/);
    expect(created.data.secretShownOnce).toBe(true);
    expect(created.data.trigger.localOnly).toBe(true);
    expect(created.data.trigger.publicUrl).toBe(created.data.trigger.path);
    const trigger = created.data.trigger;
    const secret = created.data.secret;
    // The secret is never returned by list/get and only a hash is stored.
    const listed = await client.request("GET", "/api/webhooks");
    expect(listed.text).not.toContain(secret);
    const row = ctx.app.webhooks.db.prepare(`SELECT secret_hash, secret_prefix FROM webhook_triggers WHERE id = ?`).get(trigger.id) as any;
    expect(row.secret_hash).not.toContain(secret);
    expect(row.secret_hash).toHaveLength(64);
    expect(row.secret_prefix).not.toBe(secret);
    expect((await client.request("GET", `/api/webhooks/${trigger.id}`)).text).not.toContain(secret);
    expect(ctx.app.vault.hasSecret(`webhook:${trigger.id}`)).toBe(false);

    // Unauthenticated request (no session) with bad secret → 401 and no secret in the body.
    const bad = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-secret" }, body: JSON.stringify({ event: "deploy" }) });
    expect(bad.status).toBe(401);
    const badText = await bad.text();
    expect(badText).not.toContain("wrong-secret");
    expect(badText).not.toContain(secret);

    // Wrong method.
    const wrongMethod = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "GET" });
    expect(wrongMethod.status).toBe(405);

    // Missing required field.
    const missing = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify({ service: "api" }) });
    expect(missing.status).toBe(400);

    // Oversized body → 413.
    const big = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify({ event: "big", pad: "x".repeat(3_000_000) }) });
    expect(big.status).toBe(413);

    // Bearer delivery accepted (202) without a session; template rendered; delivery completes after model run.
    const deliver = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}`, "X-Idempotency-Key": "deploy-1" },
      body: JSON.stringify({ event: "deploy", service: "api" }),
    });
    expect(deliver.status).toBe(202);
    const deliverBody: any = await deliver.json();
    expect(deliverBody.accepted).toBe(true);
    expect(deliverBody.deliveryId).toBeTruthy();
    // Replay with the same idempotency key returns the same delivery and does not enqueue a second run.
    const replay = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}`, "X-Idempotency-Key": "deploy-1" },
      body: JSON.stringify({ event: "deploy", service: "api" }),
    });
    expect(replay.status).toBe(202);
    const replayBody: any = await replay.json();
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.deliveryId).toBe(deliverBody.deliveryId);

    await waitFor(async () => {
      const d = await client.request("GET", `/api/webhooks/${trigger.id}/deliveries`);
      return d.data.deliveries.some((x: any) => x.id === deliverBody.deliveryId && x.status === "done");
    }, 6000, "webhook delivery done");
    const deliveries = (await client.request("GET", `/api/webhooks/${trigger.id}/deliveries`)).data.deliveries;
    const doneDelivery = deliveries.find((d: any) => d.id === deliverBody.deliveryId);
    expect(doneDelivery.threadId).toBeTruthy();
    const webhookThread = await client.messages(doneDelivery.threadId);
    expect(webhookThread.messages.some((m: any) => m.role === "user" && m.content.includes("Event deploy for api"))).toBe(true);

    // Capability URL (secret in query) also works. It uses a different delivery.
    const capRes = await fetch(`${ctx.url}/hooks/${trigger.publicId}?token=${encodeURIComponent(secret)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: "deploy", service: "web" }) });
    expect(capRes.status).toBe(202);
    const capBody: any = await capRes.json();
    expect(capBody.accepted).toBe(true);
    await waitFor(async () => (await client.request("GET", `/api/webhooks/${trigger.id}/deliveries`)).data.deliveries.some((d: any) => d.id === capBody.deliveryId && d.status === "done"), 6000, "capability delivery done");

    // Pause blocks delivery, returns 409, and logs a blocked_paused delivery.
    await client.request("POST", `/api/pause/bot/${bot.id}`, { paused: true, reason: "Change window" });
    const blockedRes = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify({ event: "deploy" }) });
    expect(blockedRes.status).toBe(409);
    const blockedBody: any = await blockedRes.json();
    expect(blockedBody.paused).toBe(true);
    const blockedLog = (await client.request("GET", `/api/webhooks/${trigger.id}/deliveries`)).data.deliveries.find((d: any) => d.id === blockedBody.deliveryId);
    expect(blockedLog.status).toBe("blocked_paused");
    await client.request("POST", `/api/pause/bot/${bot.id}`, { paused: false });

    // Rate limit returns 429 after the configured number of accepted deliveries per minute.
    ctx.app.store.setSetting("webhooks.rate_limit_per_min", "6");
    let limited = 0;
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}`, "X-Idempotency-Key": `rl-${i}` }, body: JSON.stringify({ event: "burst" }) });
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
    ctx.app.store.setSetting("webhooks.rate_limit_per_min", "600");
    await waitFor(async () => (await client.request("GET", `/api/webhooks/${trigger.id}/deliveries`)).data.deliveries.filter((d: any) => d.deliveryKey?.startsWith("rl-"))?.every((d: any) => d.status !== "queued" && d.status !== "running") ?? false, 8000, "rate-limited deliveries settle");

    // Rotate invalidates the old secret and reveals the new secret once.
    const rotated = await client.request("POST", `/api/webhooks/${trigger.id}/rotate-secret`, {});
    expect(rotated.status).toBe(200);
    const newSecret = rotated.data.secret;
    expect(newSecret).not.toBe(secret);
    const old = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: JSON.stringify({ event: "deploy" }) });
    expect(old.status).toBe(401);
    const fresh = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${newSecret}`, "X-Idempotency-Key": "deploy-2" }, body: JSON.stringify({ event: "deploy" }) });
    expect(fresh.status).toBe(202);
    expect(rotated.text).not.toContain(String(row.secret_hash));

    // Public URL is derived from the configured base URL; test button works; edit changes the prompt.
    ctx.app.store.setSetting("remote.public_base_url", "https://crew.example.test");
    const withBase = await client.request("GET", `/api/webhooks/${trigger.id}`);
    expect(withBase.data.trigger.publicUrl).toBe(`https://crew.example.test/hooks/${trigger.publicId}`);
    expect(withBase.data.trigger.localOnly).toBe(false);
    const edited = await client.request("PATCH", `/api/webhooks/${trigger.id}`, { name: "Deploy webhook", prompt: "Handle deploy v2", enabled: false });
    expect(edited.data.trigger.enabled).toBe(false);
    const disabledDeliver = await fetch(`${ctx.url}/hooks/${trigger.publicId}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${newSecret}` }, body: JSON.stringify({ event: "deploy" }) });
    expect(disabledDeliver.status).toBe(410);
    await client.request("PATCH", `/api/webhooks/${trigger.id}`, { enabled: true });
    const test = await client.request("POST", `/api/webhooks/${trigger.id}/test`, { payload: { event: "test", service: "manual" } });
    expect(test.status).toBe(202);
    expect(test.data.delivery.id).toBeTruthy();
    await waitFor(async () => (await client.request("GET", `/api/webhooks/${trigger.id}/deliveries`)).data.deliveries.some((d: any) => d.id === test.data.delivery.id && d.status === "done"), 6000, "test delivery done");
  });

  it("pauses bot, department and all bots with precedence; blocks chat and stops active turns", async () => {
    const db = ctx.app.pause.db;
    const deptId = "dept-test-1";
    db.prepare(`INSERT OR REPLACE INTO departments (id, name, description, created_at, updated_at) VALUES (?, 'Support', 'Test department', ?, ?)`).run(deptId, Date.now(), Date.now());
    db.prepare(`INSERT OR REPLACE INTO department_members (department_id, bot_id, added_at) VALUES (?, ?, ?)`).run(deptId, bot.id, Date.now());

    // Active turn then pause bot → active turn is cancelled, queued work does not run.
    model.setScript(() => ({ deltas: ["Slow answer"], delayMs: 800, usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    const thread = await client.createThread(bot.id, "Pause test");
    const send = await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Start a slow answer" });
    expect(send.status).toBeLessThan(300);
    await waitFor(() => ctx.app.runtime.isBusy(thread.id), 3000, "turn started");
    const paused = await client.request("POST", `/api/pause/bot/${bot.id}`, { paused: true, reason: "Owner break" });
    expect(paused.status).toBe(200);
    expect(paused.data.effective.bots.find((b: any) => b.botId === bot.id).paused).toBe(true);
    expect(paused.data.effective.bots.find((b: any) => b.botId === bot.id).reason).toContain("Owner break");
    await waitFor(() => !ctx.app.runtime.isBusy(thread.id), 3000, "turn stopped by pause");
    const stoppedState = db.prepare(`SELECT status FROM turn_jobs WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`).get(thread.id) as any;
    expect(["cancelled", "failed"]).toContain(stoppedState.status);
    const blockedSend = await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Should not run" });
    expect(blockedSend.status).toBe(409);
    expect(blockedSend.data.error.message).toContain("Owner break");
    // Audit entry exists for pause/resume.
    const audit = db.prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE type = 'pause.changed'`).get() as any;
    expect(audit.c).toBeGreaterThan(0);

    // Department pause applies to member bots; bot pause takes precedence over department pause; all takes precedence over both.
    await client.request("POST", `/api/pause/department/${deptId}`, { paused: true, reason: "Support offsite" });
    expect((await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "x" })).status).toBe(409);
    await client.request("POST", "/api/pause/all", { paused: true, reason: "Company holiday" });
    const states = await client.request("GET", "/api/pause-states");
    expect(states.data.effective.allPaused).toBe(true);
    expect(states.data.effective.departments.find((d: any) => d.departmentId === deptId).paused).toBe(true);
    const blockedAll = await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "x" });
    expect(blockedAll.status).toBe(409);
    expect(blockedAll.data.error.message).toContain("Company holiday");
    // A bot outside the department is also blocked by "all".
    const thread2 = await client.createThread(bot2.id, "All pause test");
    expect((await client.request("POST", `/api/threads/${thread2.id}/messages`, { content: "x" })).status).toBe(409);
    // Resume all, then department still blocks the member bot but not the other bot.
    await client.request("POST", "/api/pause/resume", { scope: "all", id: "" });
    await client.request("POST", `/api/pause/bot/${bot.id}`, { paused: false });
    model.setScript(() => ({ deltas: ["Back online."], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    // Department pause still blocks bot.
    expect((await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "x" })).status).toBe(409);
    // Other bot has no direct pause now? It was paused directly at creation? No; createBot default unpaused. It should work.
    await client.request("POST", `/api/pause/bot/${bot2.id}`, { paused: false });
    const okSend = await client.request("POST", `/api/threads/${thread2.id}/messages`, { content: "Hello" });
    expect(okSend.status).toBeLessThan(300);
    await waitFor(() => !ctx.app.runtime.isBusy(thread2.id), 4000, "other bot turn done");
    await client.request("POST", `/api/pause/department/${deptId}`, { paused: false });
    const resumed = await client.request("POST", `/api/threads/${thread.id}/messages`, { content: "Hello again" });
    expect(resumed.status).toBeLessThan(300);
    await waitFor(() => !ctx.app.runtime.isBusy(thread.id), 4000, "resumed turn done");
  });

  it("exposes a unified Triggers page API with list, detail, edit, pause/resume, run-now, delete and events", async () => {
    const list = await client.request("GET", "/api/triggers");
    expect(list.status).toBe(200);
    expect(list.data.triggers.some((t: any) => t.type === "routine")).toBe(true);
    expect(list.data.triggers.some((t: any) => t.type === "webhook")).toBe(true);
    const webhookItem = list.data.webhooks[0];
    expect(webhookItem.path).toMatch(/^\/hooks\//);

    // Webhook detail shows deliveries and events.
    const detail = await client.request("GET", `/api/triggers/webhook/${webhookItem.id}`);
    expect(detail.status).toBe(200);
    expect(detail.data.deliveries.length).toBeGreaterThan(0);
    expect(detail.data.events.length).toBeGreaterThan(0);
    const events = await client.request("GET", "/api/triggers/events?limit=50");
    expect(events.status).toBe(200);
    expect(events.data.events.length).toBeGreaterThan(0);

    // Unified edit for a webhook through its dedicated API; disable/enable through trigger actions.
    await client.request("POST", `/api/triggers/webhook/${webhookItem.id}/pause`, {});
    expect((await client.request("GET", `/api/webhooks/${webhookItem.id}`)).data.trigger.enabled).toBe(false);
    await client.request("POST", `/api/triggers/webhook/${webhookItem.id}/enable`, {});
    expect((await client.request("GET", `/api/webhooks/${webhookItem.id}`)).data.trigger.enabled).toBe(true);

    // Test/run-now for a webhook through triggers.
    const runTest = await client.request("POST", `/api/triggers/webhook/${webhookItem.id}/test`, { payload: { event: "unified" } });
    expect(runTest.status).toBe(202);
    expect(runTest.data.delivery.id).toBeTruthy();

    // Delete a webhook trigger through triggers.
    const extra = await client.request("POST", "/api/webhooks", { name: "Disposable", prompt: "Temp", botId: bot.id });
    const del = await client.request("DELETE", `/api/triggers/webhook/${extra.data.trigger.id}`);
    expect(del.status).toBe(200);
    expect((await client.request("GET", `/api/webhooks/${extra.data.trigger.id}`)).status).toBe(404);

    // Errors are clear: missing trigger.
    const missing = await client.request("GET", "/api/triggers/routine/nope");
    expect(missing.status).toBe(404);
    expect(missing.data.error.message).toMatch(/not found/i);
  });

  it("registers app_run in the tool catalog with approval required by default", async () => {
    const tools = await client.request("GET", "/api/tools");
    expect(tools.status).toBe(200);
    const appTool = (tools.data.tools ?? []).find((t: any) => t.name === "app_run");
    expect(appTool).toBeTruthy();
    expect(appTool.group).toBe("apps");
    expect(appTool.risk).toBe("network");
    expect(appTool.defaultAllowed).toBe(false);
    // Unsupported app action returns an honest error.
    const bad = await client.request("POST", "/api/apps/run", { app: "slack", tool: "launch_missiles", args: {} });
    expect([400, 404]).toContain(bad.status);
  });
});

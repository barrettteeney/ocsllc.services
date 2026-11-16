/* OCS LLC: lead relay.
 * Takes quote requests (/quote/) and messages (/contact/) from ocsllc.services and creates
 * leads in Rotor, keeping the Rotor API key out of the public site. API reference (Rotor-Version 2026-11-14):
 * https://helpcenter.getrotor.com/api-reference/leads/create-lead.md
 *
 * Secret:  ROTOR_API_KEY (npx wrangler secret put ROTOR_API_KEY)
 * Var:     ALLOWED_ORIGINS (comma-separated, see wrangler.toml)
 * Binding: LEAD_LIMIT, a per-visitor rate limit (see wrangler.toml)
 */

const ROTOR_URL = "https://api.getrotor.com/leads";
const ROTOR_VERSION = "2026-11-14"; // the version the API key is pinned to
const MAX_BODY_BYTES = 20000;
const NOTES_LIMIT = 2000; // keeps the note readable; Rotor's own limit isn't documented
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The answers each form can't be sent without.
const REQUIRED = {
  quote: ["name", "phone", "email", "Service address", "Service", "Home size"],
  contact: ["name", "email", "message"],
};

// Only these tags can be set from the site, so the public form can't invent new ones.
const PLAN_TAGS = ["Quarterly", "Twice a year", "One-time"];

function text(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function notesFrom(lines) {
  const body = lines
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${value}`)
    .join("\n");
  return body.length > NOTES_LIMIT ? body.slice(0, NOTES_LIMIT - 1) + "…" : body;
}

/** Turns a quote request or contact message into a Rotor lead. Returns null if a required answer is missing or invalid. */
export function toLead(data) {
  const form = data._form === "contact" ? "contact" : "quote";
  if (REQUIRED[form].some((key) => !text(data[key], 255))) return null;

  const name = text(data.name, 255);
  const phone = text(data.phone, 50);
  const email = text(data.email, 255);
  if (!EMAIL_RE.test(email)) return null;
  if ((phone || form === "quote") && phone.replace(/\D/g, "").length < 10) return null;

  if (form === "contact") {
    // A message, not a quote: no service or address, and the message is the note.
    const lead = { name, email, source: "Website", tags: ["Website", "Contact form"] };
    if (/^test\b/i.test(name)) lead.tags.push("TEST");
    if (phone) lead.phone = phone;
    lead.note = notesFrom([
      ["Contact form message", text(data.message, NOTES_LIMIT)],
      ["Name", name],
      ["Email", email],
      ["Phone", phone],
    ]);
    return lead;
  }

  const plan = text(data["Plan interest"], 100);
  const street = text(data["Service address"], 255);
  const town = text(data.Town, 100);
  const service = text(data.Service, 100);

  const tags = ["Website"];
  if (/^test\b/i.test(name)) tags.push("TEST");
  if (PLAN_TAGS.includes(plan)) tags.push(plan);

  // A phone or email Rotor already has updates that lead instead of making a duplicate
  // (Rotor's default: match_on phone then email, on_match "merge").
  const lead = {
    name,
    phone,
    email,
    source: "Website",
    tags,
    // Rotor only accepts service types set up in the account, and OCS has one. Exterior or
    // interior + exterior goes in the note.
    service_types: ["Window Cleaning"],
    property: {
      address: {
        street1: street,
        street2: null,
        // "Other Flathead Valley" isn't a real city, so it stays in the note only.
        city: town && !town.startsWith("Other") ? town : null,
        state: "MT",
        zip: null,
        country: null,
      },
    },
  };

  // Every answer goes in the note. Short answers come first, so free text is what gets cut if it's too long.
  lead.note = notesFrom([
    ["Plan", plan],
    ["Service", service],
    ["Home size", text(data["Home size"], 100)],
    ["Stories", text(data.Stories, 50)],
    ["Approx. panes", text(data["Approx. pane count"], 10)],
    ["Screens", text(data.Screens, 50)],
    ["Condition", text(data.Condition, 300)],
    ["Timing", text(data["Preferred timing"], 100)],
    ["Name", name],
    ["Phone", phone],
    ["Email", email],
    ["Address", street],
    ["Town", town],
    ["Best way to reach", text(data["Best way to reach"], 50)],
    ["Condition notes", text(data["Condition notes"], NOTES_LIMIT)],
    ["Notes", text(data.Notes, NOTES_LIMIT)],
  ]);
  return lead;
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function reply(origin, status, success, error) {
  const body = error ? { success, error } : { success };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

export default {
  async fetch(request, env) {
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
    const origin = request.headers.get("Origin") || "";
    if (!allowed.includes(origin)) return new Response("Forbidden", { status: 403 });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    if (request.method !== "POST") return reply(origin, 405, false, "method");

    // A few requests a minute per visitor is plenty for a person and stops scripted floods.
    if (env.LEAD_LIMIT) {
      const visitor = request.headers.get("CF-Connecting-IP") || "unknown";
      const { success } = await env.LEAD_LIMIT.limit({ key: visitor });
      if (!success) return reply(origin, 429, false, "rate_limited");
    }

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return reply(origin, 413, false, "too_large");

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return reply(origin, 400, false, "invalid");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return reply(origin, 400, false, "invalid");

    // Honeypot filled: pretend it worked and send nothing.
    if (data._honey) return reply(origin, 200, true);

    const lead = toLead(data);
    if (!lead) return reply(origin, 400, false, "invalid");

    if (!env.ROTOR_API_KEY) {
      console.error("ROTOR_API_KEY is not set");
      return reply(origin, 500, false, "unavailable");
    }

    try {
      const res = await fetch(ROTOR_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + env.ROTOR_API_KEY,
          "Rotor-Version": ROTOR_VERSION,
        },
        body: JSON.stringify(lead),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) return reply(origin, 200, true);
      // Status, Rotor's error code and the fields it named only: no customer details in the logs.
      const body = await res.json().catch(() => ({}));
      const error = body.error || {};
      const fields = (error.details || []).map((d) => d.path).join(",");
      console.error("Rotor rejected lead", res.status, error.code || "", fields);
      return reply(origin, 502, false, "unavailable");
    } catch (err) {
      console.error("Rotor request failed", err && err.name);
      return reply(origin, 502, false, "unavailable");
    }
  },
};

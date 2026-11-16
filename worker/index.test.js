// Run with: node --test worker/index.test.js
import test from "node:test";
import assert from "node:assert/strict";
import worker, { toLead } from "./index.js";

const ORIGIN = "https://ocsllc.services";
const env = { ALLOWED_ORIGINS: ORIGIN + ",https://www.ocsllc.services", ROTOR_API_KEY: "rotor_test_key" };

const QUOTE = {
  _form: "quote", _subject: "x", _template: "table",
  "Plan interest": "Quarterly", Service: "Exterior only", "Home size": "1,500–2,500 sq ft",
  Stories: "2 stories", "Approx. pane count": "30", Screens: "Yes", Condition: "Hard water spots, Skylights / glass doors",
  "Condition notes": "South side", name: "TEST Lead", phone: "4065550123", email: "test@example.com",
  "Service address": "123 Main St", Town: "Kalispell", "Preferred timing": "Flexible", "Best way to reach": "Text", Notes: "Dog",
};

function post(body, origin = ORIGIN) {
  return new Request("https://ocs-leads.example.workers.dev", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function stubRotor(status, body = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return calls;
}

test("quote form maps to Rotor's field names, with source Website", () => {
  const lead = toLead(QUOTE);
  assert.equal(lead.name, "TEST Lead");
  assert.equal(lead.phone, "4065550123");
  assert.equal(lead.email, "test@example.com");
  assert.equal(lead.source, "Website");
  assert.deepEqual(lead.property, { address: { street1: "123 Main St", street2: null, city: "Kalispell", state: "MT", zip: null, country: null } });
  assert.deepEqual(lead.service_types, ["Window Cleaning"]);
  assert.equal(lead.notes, undefined);
  assert.deepEqual(lead.tags, ["Website", "TEST", "Quarterly"]);
  assert.equal(lead._subject, undefined);
});

test("every form answer is in the notes", () => {
  const { note: notes } = toLead(QUOTE);
  for (const line of [
    "Plan: Quarterly", "Service: Exterior only", "Home size: 1,500–2,500 sq ft", "Stories: 2 stories",
    "Approx. panes: 30", "Screens: Yes", "Condition: Hard water spots, Skylights / glass doors",
    "Timing: Flexible", "Name: TEST Lead", "Phone: 4065550123", "Email: test@example.com",
    "Address: 123 Main St", "Town: Kalispell", "Best way to reach: Text", "Condition notes: South side",
  ]) assert.ok(notes.includes(line), line);
  assert.match(notes, /Notes: Dog$/);
});

test("'Other Flathead Valley' stays out of the city field but in notes", () => {
  const lead = toLead({ ...QUOTE, Town: "Other Flathead Valley" });
  assert.equal(lead.property.address.city, null);
  assert.match(lead.note, /Town: Other Flathead Valley/);
});

test("'Not sure' plan adds no plan tag", () => {
  assert.deepEqual(toLead({ ...QUOTE, "Plan interest": "Not sure", name: "Pat" }).tags, ["Website"]);
});

test("notes never exceed Rotor's 2000 character limit, and answers survive", () => {
  const lead = toLead({ ...QUOTE, Notes: "x".repeat(5000) });
  assert.equal(lead.note.length, 2000);
  assert.match(lead.note, /Home size/);
});

test("missing or invalid required answers are refused", () => {
  for (const key of ["name", "phone", "email", "Service address", "Service", "Home size"]) {
    assert.equal(toLead({ ...QUOTE, [key]: "" }), null, key);
    assert.equal(toLead({ ...QUOTE, [key]: "   " }), null, key);
  }
  assert.equal(toLead({ ...QUOTE, email: "nope" }), null);
  assert.equal(toLead({ ...QUOTE, phone: "555-0123" }), null);
  assert.equal(toLead({ ...QUOTE, name: ["array"] }), null);
});

test("an invalid submission gets a 400 and never reaches Rotor", async () => {
  const calls = stubRotor(201);
  const res = await worker.fetch(post({ ...QUOTE, phone: "" }), env);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: "invalid" });
  assert.equal(calls.length, 0);
});

test("contact message becomes a lead with the message as the note", () => {
  const lead = toLead({ _form: "contact", name: "Sam", email: "sam@example.com", message: "Do you do storefronts?" });
  assert.deepEqual(lead, {
    name: "Sam", email: "sam@example.com", source: "Website", tags: ["Website", "Contact form"],
    note: "Contact form message: Do you do storefronts?\nName: Sam\nEmail: sam@example.com",
  });
});

test("contact message needs a name, a valid email and a message, but no phone or address", () => {
  const ok = { _form: "contact", name: "Sam", email: "sam@example.com", message: "Hi" };
  assert.ok(toLead(ok));
  for (const key of ["name", "email", "message"]) assert.equal(toLead({ ...ok, [key]: "" }), null, key);
  assert.equal(toLead({ ...ok, email: "nope" }), null);
  assert.equal(toLead({ ...ok, phone: "123" }), null);
  assert.equal(toLead({ ...ok, phone: "406-555-0123" }).phone, "406-555-0123");
});

test("a contact message is sent to Rotor", async () => {
  const calls = stubRotor(201);
  const res = await worker.fetch(post({ _form: "contact", name: "Sam", email: "sam@example.com", message: "Hi" }), env);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(calls[0].init.body).tags[1], "Contact form");
});

test("rate limit: over the limit gets a 429 and never reaches Rotor", async () => {
  const calls = stubRotor(201);
  const seen = [];
  const limited = { ...env, LEAD_LIMIT: { limit: async ({ key }) => { seen.push(key); return { success: seen.length <= 2 }; } } };
  const req = () => { const r = post(QUOTE); r.headers.set("CF-Connecting-IP", "203.0.113.9"); return r; };
  assert.equal((await worker.fetch(req(), limited)).status, 200);
  assert.equal((await worker.fetch(req(), limited)).status, 200);
  const res = await worker.fetch(req(), limited);
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { success: false, error: "rate_limited" });
  assert.deepEqual(seen, ["203.0.113.9", "203.0.113.9", "203.0.113.9"]);
  assert.equal(calls.length, 2);
});

test("sends the key and version header to Rotor, never back to the browser", async () => {
  const calls = stubRotor(201, { status: "success" });
  const res = await worker.fetch(post(QUOTE), env);
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, "https://api.getrotor.com/leads");
  assert.equal(calls[0].init.headers.Authorization, "Bearer rotor_test_key");
  assert.equal(calls[0].init.headers["Rotor-Version"], "2026-11-14");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  const body = await res.text();
  assert.equal(body, '{"success":true}');
});

test("an update to an existing lead (200) also counts as success", async () => {
  stubRotor(200);
  assert.equal((await worker.fetch(post(QUOTE), env)).status, 200);
});

test("Rotor errors report failure so the site can fall back", async () => {
  stubRotor(429, { error: { code: "rate_limited", message: "Too many requests" } });
  const res = await worker.fetch(post(QUOTE), env);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { success: false, error: "unavailable" });
});

test("other sites are refused and nothing reaches Rotor", async () => {
  const calls = stubRotor(201);
  const res = await worker.fetch(post(QUOTE, "https://evil.example"), env);
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
});

test("preflight is answered for the site", async () => {
  const res = await worker.fetch(new Request("https://x.example", { method: "OPTIONS", headers: { Origin: ORIGIN } }), env);
  assert.equal(res.status, 204);
  assert.match(res.headers.get("Access-Control-Allow-Methods"), /POST/);
});

test("honeypot fakes success without calling Rotor", async () => {
  const calls = stubRotor(201);
  const res = await worker.fetch(post({ ...QUOTE, _honey: "bot" }), env);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 0);
});

test("bad JSON, oversized bodies and a missing key all fail cleanly", async () => {
  const calls = stubRotor(201);
  assert.equal((await worker.fetch(post("{nope"), env)).status, 400);
  assert.equal((await worker.fetch(post("x".repeat(20001)), env)).status, 413);
  assert.equal((await worker.fetch(post(QUOTE), { ALLOWED_ORIGINS: ORIGIN })).status, 500);
  assert.equal(calls.length, 0);
});

// Runs on Netlify's servers. The real ntfy topic lives only in the NTFY_TOPIC environment variable.
const crypto = require("crypto");

const hits = new Map(); // best-effort rate limit (per warm server instance)
const QUICK = [
  { text: "Your car is blocking my vehicle. Please come move it.", priority: 5 },
  { text: "Your car’s lights or door appear to be left on or open.", priority: 4 },
  { text: "Something is wrong with your car (damage or suspicious activity). Please check.", priority: 5 }
];
const REPLIES = [
  ["On my way", "I’m on my way!"],
  ["5 minutes", "Give me 5 minutes, I’ll be there."],
  ["Can’t right now", "Sorry, I can’t come right now. Please leave a message."]
];
const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const json = (code, obj) => ({ statusCode: code, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(obj) });

function limited(event) {
  const ip = event.headers["x-nf-client-connection-ip"] || event.headers["client-ip"] || "unknown";
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 3600000);
  if (list.length >= 12 || (list.length && now - list[list.length - 1] < 8000)) return true;
  list.push(now); hits.set(ip, list);
  if (hits.size > 500) hits.clear();
  return false;
}

exports.handler = async (event) => {
  const topic = process.env.NTFY_TOPIC;

  // Diagnostics: open the function's address in a browser.
  //   .../send          -> shows whether NTFY_TOPIC is set (never shows the topic itself)
  //   .../send?test=1   -> sends a test alert to your phone and shows what happened
  if (event.httpMethod === "GET") {
    const test = (event.queryStringParameters || {}).test === "1";
    if (!test || !topic) return json(200, { ok: false, configured: Boolean(topic), note: "Add ?test=1 to send a test alert" });
    if (limited(event)) return json(429, { ok: false });
    try {
      const r = await fetch("https://ntfy.sh/", { method: "POST", body: JSON.stringify({ topic, title: "Test alert", message: "Your car contact function works.", priority: 3, tags: ["white_check_mark"] }) });
      return json(200, { ok: r.ok, configured: true, ntfyStatus: r.status });
    } catch (e) { return json(502, { ok: false, configured: true, error: String((e && e.message) || e) }); }
  }

  if (event.httpMethod !== "POST") return json(405, { ok: false });
  if (!topic) return json(500, { ok: false, error: "NTFY_TOPIC is not set" });
  if (limited(event)) return json(429, { ok: false });

  let b; try { b = JSON.parse(event.body || "{}"); } catch { return json(400, { ok: false }); }
  const sid = clean(b.sid, 32);
  if (!/^[a-z0-9]{8,32}$/.test(sid)) return json(400, { ok: false });

  // Private reply channel for this visitor. Made with a one-way hash, so it never reveals your topic.
  const replyTopic = "r-" + crypto.createHmac("sha256", topic).update(sid).digest("hex").slice(0, 32);
  const replyUrl = "https://ntfy.sh/" + replyTopic;
  const actions = REPLIES.map(([label, body]) => ({ action: "http", label, url: replyUrl, method: "POST", body, clear: true }));

  let msg, out = { ok: true };
  switch (b.type) {
    case "call": {
      const url = "https://meet.jit.si/carcall-" + crypto.randomBytes(9).toString("hex") +
        "#config.startWithVideoMuted=true&config.disableDeepLinking=true&config.prejoinPageEnabled=false&userInfo.displayName=%22Car%20visitor%22";
      msg = { title: "Someone is calling you", message: "A visitor is waiting at your car. Tap to join the call.", priority: 5, tags: ["telephone_receiver", "rotating_light"], click: url };
      out.url = url; break;
    }
    case "quick": {
      const q = QUICK[Number(b.i)]; if (!q) return json(400, { ok: false });
      msg = { title: "Car alert", message: q.text, priority: q.priority, tags: ["car", "warning"], actions };
      out.replyTopic = replyTopic; break;
    }
    case "message": {
      const text = clean(b.text, 500), name = clean(b.name, 60); if (!text) return json(400, { ok: false });
      msg = { title: "Message about your car" + (name ? " from " + name : ""), message: text, priority: 4, tags: ["speech_balloon"], actions };
      out.replyTopic = replyTopic; break;
    }
    case "callback": {
      const raw = clean(b.number, 20), digits = raw.replace(/\D/g, "");
      if (!/^[0-9+\-\s()]+$/.test(raw) || digits.length < 7 || digits.length > 15) return json(400, { ok: false });
      msg = { title: "Call back requested", message: "Please call back: " + raw, priority: 5, tags: ["phone"], click: "tel:" + (raw.startsWith("+") ? "+" : "") + digits, actions };
      out.replyTopic = replyTopic; break;
    }
    default: return json(400, { ok: false });
  }

  try {
    const r = await fetch("https://ntfy.sh/", { method: "POST", body: JSON.stringify({ topic, ...msg }) });
    if (!r.ok) throw new Error(r.status);
  } catch { return json(502, { ok: false }); }
  return json(200, out);
};

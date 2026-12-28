import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BASE = "https://usa.impressiot.com";

const OCR_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "captcha_ocr.py");
// How many images to read before giving up on a batch, and how many
// captcha submissions to make. A wrong captcha does not count toward the
// portal's password lockout; an account/password rejection does, so that
// path is not retried.
const CAPTCHA_BATCH = 4;
const CAPTCHA_POSTS = 3;
const MAX_CAPTCHA_BATCHES = 4;

export const MACHINES = [
  { rtuNumber: "7680787", serial: "SN20251212D7680787usa", locationId: "schiesheim", name: { de: "Schiesheim Rechts", en: "Schiesheim Right" } },
  { rtuNumber: "7680782", serial: "SN20251212D7680782usa", locationId: "schiesheim", name: { de: "Schiesheim Links", en: "Schiesheim Left" } },
  { rtuNumber: "7680800", serial: "SN20251212D7680800usa", locationId: "steinsberg", name: { de: "Steinsberg Rechts", en: "Steinsberg Right" } },
  { rtuNumber: "7680783", serial: "SN20251212D7680783usa", locationId: "steinsberg", name: { de: "Steinsberg Links", en: "Steinsberg Left" } },
];

export function md5(text) {
  return createHash("md5").update(text, "utf8").digest("hex");
}

function portalDeviceId() {
  // Same shape as the web client's getUUID(): hex with '*' separators.
  const hex = "0123456789abcdef";
  const chars = Array.from({ length: 36 }, () => hex[Math.floor(Math.random() * 16)]);
  chars[14] = "4";
  chars[19] = "8";
  chars[8] = chars[13] = chars[18] = chars[23] = "*";
  return chars.join("");
}

async function loginChallenge(deviceId) {
  const url = `${BASE}/auth/loginChallenge?deviceId=${encodeURIComponent(deviceId)}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  const data = json.data || {};
  const image = String(data.captchaImage || "");
  const b64 = image.includes(",") ? image.split(",").pop() : image;
  if (!res.ok || json.code !== 200 || !data.challengeId || !b64) {
    throw new Error(`loginChallenge failed (HTTP ${res.status} code=${json.code}): ${json.msg || res.statusText}`);
  }
  return { deviceId, challengeId: String(data.challengeId), image: Buffer.from(b64, "base64") };
}

function ocrCaptchas(images) {
  const venvPython = "/home/box/agent-data/smartdorf24/captcha-venv/bin/python";
  const python = process.env.IMPRESSIOT_PYTHON || (existsSync(venvPython) ? venvPython : "python3");
  return new Promise((resolve, reject) => {
    const child = spawn(python, [OCR_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => reject(new Error(`captcha OCR failed to start (${python}): ${e.message}`)));
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      const stderr = Buffer.concat(err).toString("utf8").trim();
      const stdout = Buffer.concat(out).toString("utf8");
      if (code !== 0) {
        reject(new Error(`captcha OCR exited ${code}: ${stderr || stdout.slice(0, 400)}`));
        return;
      }
      const lines = stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"));
      try {
        const rows = lines.map((l) => JSON.parse(l));
        if (rows.length !== images.length) {
          reject(new Error(`captcha OCR returned ${rows.length} results for ${images.length} images`));
          return;
        }
        resolve(rows);
      } catch (e) {
        reject(new Error(`captcha OCR returned invalid JSON: ${e.message}`));
      }
    });
    for (const img of images) child.stdin.write(img.toString("base64") + "\n");
    child.stdin.end();
  });
}

// Portal check is case-insensitive. Submit only when both models agree,
// so a single misread is not posted.
function agreedCaptcha(row) {
  const old = String(row?.old || "").trim();
  const beta = String(row?.beta || "").trim();
  if (!/^[A-Za-z0-9]{3,6}$/.test(old) || !/^[A-Za-z0-9]{3,6}$/.test(beta)) return "";
  if (old.toLowerCase() !== beta.toLowerCase()) return "";
  return beta;
}

function isCaptchaReject(msg) {
  return /verification code|验证码/i.test(String(msg || ""));
}

function loginRejected(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

/**
 * Log in the way the current web portal does (xpmweb_new, Dec 2026).
 * POST /auth/login now answers code=-1 "请更新软件" for every client.
 * The page loads GET /auth/loginChallenge, then POST /auth/access with
 * {challengeId, captchaCode, deviceId, username, password: md5}.
 */
export async function login(username, password) {
  const passHex = /^[a-f0-9]{32}$/i.test(password) ? password.toLowerCase() : md5(password);
  let posts = 0;
  let batches = 0;
  while (posts < CAPTCHA_POSTS && batches < MAX_CAPTCHA_BATCHES) {
    batches += 1;
    const challenges = [];
    for (let i = 0; i < CAPTCHA_BATCH; i++) challenges.push(await loginChallenge(portalDeviceId()));
    const reads = await ocrCaptchas(challenges.map((c) => c.image));
    let pick = null;
    for (let i = 0; i < challenges.length; i++) {
      const code = agreedCaptcha(reads[i]);
      if (code) {
        pick = { ...challenges[i], code };
        break;
      }
    }
    if (!pick) {
      console.log("captcha OCR models disagreed; fetching a new batch");
      continue;
    }
    const res = await fetch(BASE + "/auth/access", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        challengeId: pick.challengeId,
        captchaCode: pick.code,
        deviceId: pick.deviceId,
        username,
        password: passHex,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const json = await res.json().catch(() => ({}));
    console.log(`login HTTP ${res.status} code=${json.code} msg=${json.msg || ""}`);
    if (res.ok && json.code === 200 && json.data?.token) return String(json.data.token);
    if (isCaptchaReject(json.msg)) {
      posts += 1;
      console.log(`captcha rejected (${posts}/${CAPTCHA_POSTS})`);
      continue;
    }
    throw loginRejected(`Login failed (HTTP ${res.status}): ${json.msg || res.statusText}`);
  }
  throw loginRejected("Login failed: image captcha was not accepted");
}

export async function api(token, method, path, { body, params, formData } = {}) {
  let url = BASE + path;
  if (params) {
    const qs = new URLSearchParams(params);
    url += (url.includes("?") ? "&" : "?") + qs.toString();
  }
  const headers = { Authorization: token, Accept: "application/json" };
  const opts = { method, headers };
  if (formData) {
    opts.body = formData;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { http: res.status, json, text };
}

/** Error text that keeps the API body when `msg` is missing (non-JSON or a foreign error shape). */
export function apiError(label, http, json, text) {
  const raw = String(text || "").trim() || JSON.stringify(json ?? {});
  const clipped = raw.length > 800 ? raw.slice(0, 800) + "…" : raw;
  return `${label}: HTTP ${http} code=${json?.code} msg=${json?.msg ?? ""} response=${clipped}`;
}

export async function fetchReplenish(token, rtuNumber) {
  const { http, json } = await api(token, "GET", "/rtu/replenishItem", {
    params: { rtuNumber },
  });
  if (http !== 200 || json.code !== 200) {
    throw new Error(`replenishItem ${rtuNumber}: HTTP ${http} code=${json.code} msg=${json.msg}`);
  }
  const row = json.data?.list?.[0];
  if (!row) throw new Error(`replenishItem ${rtuNumber}: empty list`);
  return row;
}

export function berlinToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** Current hour 0–23 in Europe/Berlin. */
export function berlinHour(date = new Date()) {
  const h = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    hour: "2-digit",
    hour12: false,
  }).format(date);
  return Number(h);
}

export function addDaysYmd(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

export function discountWindow(today = berlinToday()) {
  return [0, 1, 2, 3, 4].map((n) => addDaysYmd(today, n));
}

// Tiered (Berlin calendar days from today; hour for the evening cut-over):
//   effDate == today                              => 70%
//   effDate == tomorrow AND Berlin hour >= 18     => 70%  (starts 18:00 the evening before)
//   +1 (before 18:00) .. +2                       => 50%
//   +3 .. +4                                      => 20%
// else 0.
export function tierFor(effYmd, today = berlinToday(), hour = berlinHour()) {
  if (!effYmd) return 0;
  const d = Math.round((Date.parse(effYmd + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000);
  if (d < 0 || d > 4) return 0;
  if (d === 0) return 70;
  if (d === 1 && Number(hour) >= 18) return 70;
  if (d <= 2) return 50;
  return 20;
}

export function tierPrice(original, pct) {
  const p = roundTo005(Number(original) * (1 - pct / 100));
  return Math.max(0.1, Math.round(p * 100) / 100);
}

/** Nearest 0.05 EUR; exact midpoints (.x25 / .x75) round DOWN. Machine rejects 1–2¢ steps. */
export function roundTo005(n) {
  const cents = Number(n) * 100;
  const q = cents / 5;
  const base = Math.floor(q + 1e-9);
  const frac = q - base;
  const steps = frac > 0.5 + 1e-9 ? base + 1 : base; // tie (frac≈0.5) → down
  return Math.round(steps * 5) / 100;
}

export function halfPrice(original) {
  const half = roundTo005(Number(original) * 0.5);
  return Math.max(0.1, Math.round(half * 100) / 100);
}

export function laneKey(rtuNumber, lane) {
  return `${rtuNumber}:${lane}`;
}

// Leadly Backend — MongoDB edition
import { createServer } from "http";
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { MongoClient, ObjectId } from "mongodb";
import { readFile } from "fs/promises";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { gzipSync } from "zlib";

// ─── Public lead map (useleadly.io/page/leadly-map) ───────────────────────
// Static files only: public_map.html + public-map/ (OpenStreetMap listings,
// built by ~/leadly/map/build_public_map.py). No database access.
const APP_DIR = dirname(fileURLToPath(import.meta.url));
// Page names customers can never claim (they would collide with these routes).
const RESERVED_SLUGS = new Set(["leadly-map"]);

// ─── MongoDB ───────────────────────────────────────────────────────────────
const MONGODB_URI = process.env.MONGODB_URI;
let db;

async function getDb() {
  if (db) return db;
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  db = client.db("leadly");
  // indexes
  await db.collection("users").createIndex({ email: 1 }, { unique: true });
  await db.collection("users").createIndex({ token: 1 });
  await db.collection("leads").createIndex({ businessSlug: 1 });
  await db.collection("events").createIndex({ receivedAt: -1 });
  await db.collection("events").createIndex({ event: 1, utmSource: 1 });
  console.log("MongoDB connected");
  return db;
}

// ─── Auth helpers ──────────────────────────────────────────────────────────
function hashPassword(password) {
  return createHmac("sha256", "leadly-secret").update(password).digest("hex");
}
function generateToken() {
  return randomBytes(32).toString("hex");
}
async function getUserFromToken(token) {
  if (!token) return null;
  const database = await getDb();
  return database.collection("users").findOne({ token });
}
// Admin is a flag set directly in the database (users.isAdmin === true).
// No API route writes it, so an account cannot make itself admin.
function isAdmin(user) {
  return !!user && user.isAdmin === true;
}
// Private map layer (SalesHandy / agency / enriched contacts), uploaded to MongoDB by
// ~/leadly/map/upload_private_layer.py. Never shipped as a static file.
let privateLayerCache = { ver: null, gz: null, raw: null, byKey: null };
async function loadPrivateLayer() {
  const col = (await getDb()).collection("admin_private_layer");
  const meta = await col.findOne({ _id: "meta" });
  if (!meta) return null;
  if (privateLayerCache.ver === meta.ver) return privateLayerCache;
  const parts = await col.find({ ver: meta.ver, _id: { $ne: "meta" } }).sort({ n: 1 }).toArray();
  const companies = parts.flatMap(p => p.companies);
  const raw = Buffer.from(JSON.stringify({ ver: meta.ver, updated: meta.updated, stats: meta.stats, companies }));
  // byKey lets the save route look a contact up server-side, so the browser only ever sends ids
  privateLayerCache = { ver: meta.ver, raw, gz: gzipSync(raw), byKey: new Map(companies.map(c => [c.key, c])) };
  return privateLayerCache;
}

// ─── Slug ──────────────────────────────────────────────────────────────────
function generateSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// ─── Stripe ────────────────────────────────────────────────────────────────
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const PRICE_IDS = {
  starter: "price_1TTCAsD9M5I52vZq3tu7za1b",
  pro:     "price_1TTCCyD9M5I52vZqYTNu6boC",
  agency:  "price_1TTCEQD9M5I52vZq9BSth9uA",

  starter_yearly: "price_1U1ZjLD9M5I52vZqb8nt9Mr7",
  pro_yearly:     "price_1U1ZhdD9M5I52vZqZd98zzWn",
  agency_yearly:  "price_1U1ZeqD9M5I52vZqPIyalTXQ",
};
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

// A yearly key ("starter_yearly") is the SAME plan as its monthly sibling
// ("starter") for caps and features -- only the billing cadence differs.
// This strips the "_yearly" suffix so cap/feature logic never needs to
// know two plan names exist for one tier.
function basePlan(planKey) {
  return String(planKey || "").replace(/_yearly$/, "");
}

// reverse map so the webhook can turn a price id back into a plan name.
// Yearly prices resolve to the base plan name; billing interval is tracked
// separately below so cap enforcement (PLAN_CAPS[plan]) never needs a
// "starter_yearly" entry of its own.
const PLAN_BY_PRICE = Object.fromEntries(
  Object.entries(PRICE_IDS).map(([key, price]) => [price, basePlan(key)])
);
// price id -> "monthly" | "yearly", for display and receipts only
const INTERVAL_BY_PRICE = Object.fromEntries(
  Object.entries(PRICE_IDS).map(([key, price]) => [price, key.endsWith("_yearly") ? "yearly" : "monthly"])
);

async function createCheckoutSession(plan, userEmail, interval = "monthly", trialEndsAt = null) {
  // interval "yearly" -> use e.g. "starter_yearly" if it exists, else fall back to monthly
  const priceKey = interval === "yearly" && PRICE_IDS[plan + "_yearly"] ? plan + "_yearly" : plan;
  const priceId   = PRICE_IDS[priceKey] || PRICE_IDS.starter;
  const params = new URLSearchParams({
    "payment_method_types[]": "card",
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    success_url: "https://useleadly.io/dashboard-page?success=true",
    cancel_url:  "https://useleadly.io/pricing",
  });
  if (userEmail) params.set("customer_email", userEmail);
  // stamp the BASE plan (never "..._yearly") so the webhook writes a plan
  // name that PLAN_CAPS already understands
  params.set("metadata[plan]", plan);
  params.set("metadata[interval]", priceKey.endsWith("_yearly") ? "yearly" : "monthly");
  params.set("subscription_data[metadata][plan]", plan);
  params.set("subscription_data[metadata][interval]", priceKey.endsWith("_yearly") ? "yearly" : "monthly");
  if (userEmail) params.set("metadata[email]", userEmail);
  // Honor the free trial the site promises: a free user who upgrades mid-trial
  // is not charged until their 14-day trial ends. Stripe requires trial_end to
  // be at least 48 hours out, so inside the last 2 days checkout charges now.
  if (trialEndsAt) {
    const endSec = Math.floor(new Date(trialEndsAt).getTime() / 1000);
    if (Number.isFinite(endSec) && endSec > Math.floor(Date.now() / 1000) + 48 * 3600) {
      params.set("subscription_data[trial_end]", String(endSec));
    }
  }
  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params,
  });
  return res.json();
}

// ─── Email ─────────────────────────────────────────────────────────────────
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const NOTIFY_EMAIL   = process.env.NOTIFY_EMAIL || "tryleadly@gmail.com";

async function sendLeadEmail(lead, notifyTo) {
  const to = notifyTo || NOTIFY_EMAIL;
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: "Leadly <onboarding@resend.dev>",
      to,
      subject: `New lead: ${lead.name} from ${lead.business || "your page"}`,
      html: `
<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <div style="background:#00e87a;padding:20px;border-radius:12px 12px 0 0">
    <h1 style="color:#080808;margin:0;font-size:24px">New lead captured</h1>
  </div>
  <div style="background:#f5f5f5;padding:24px;border-radius:0 0 12px 12px">
    <table style="width:100%;border-collapse:collapse">
      <tr style="border-bottom:1px solid #e0e0e0"><td style="padding:12px 0;color:#666;width:140px">Name</td><td style="padding:12px 0;font-weight:600">${lead.name || "—"}</td></tr>
      <tr style="border-bottom:1px solid #e0e0e0"><td style="padding:12px 0;color:#666">Email</td><td style="padding:12px 0;font-weight:600"><a href="mailto:${lead.email}" style="color:#00b85f">${lead.email || "—"}</a></td></tr>
      <tr style="border-bottom:1px solid #e0e0e0"><td style="padding:12px 0;color:#666">Phone</td><td style="padding:12px 0;font-weight:600">${lead.phone || "—"}</td></tr>
      <tr style="border-bottom:1px solid #e0e0e0"><td style="padding:12px 0;color:#666">Message</td><td style="padding:12px 0;font-weight:600">${lead.message || "—"}</td></tr>
      <tr><td style="padding:12px 0;color:#666">Source</td><td style="padding:12px 0;font-weight:600">${lead.url || "Leadly"}</td></tr>
    </table>
    <p style="margin-top:16px;color:#999;font-size:12px">Captured: ${new Date(lead.timestamp || Date.now()).toLocaleString()}</p>
  </div>
</div>`,
    }),
  });
}

async function sendWelcomeEmail(user) {
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: "Cole at Leadly <onboarding@resend.dev>",
      to: user.email,
      subject: "Your Leadly page is ready",
      html: `
<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <h1 style="font-size:28px;font-weight:800">Welcome to Leadly, ${user.name}</h1>
  <p style="color:#555;font-size:16px;margin:16px 0">Your free lead capture page is live and ready to share.</p>
  <div style="background:#f5f5f5;border-radius:12px;padding:20px;margin:24px 0">
    <p style="margin:0;font-size:14px;color:#666;margin-bottom:8px">Your lead page URL:</p>
    <a href="https://useleadly.io/page/${user.slug}" style="color:#00b85f;font-weight:700;font-size:16px">
      useleadly.io/page/${user.slug}
    </a>
  </div>
  <p style="color:#555">Share this link on social media, in your email signature, or anywhere you want leads to come from.</p>
  <a href="https://useleadly.io/dashboard-page" style="display:inline-block;background:#00e87a;color:#080808;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700;margin-top:16px">Go to your dashboard →</a>
  <p style="color:#aaa;font-size:12px;margin-top:32px">— Cole at Leadly</p>
</div>`,
    }),
  });
}

// ─── Webhook ───────────────────────────────────────────────────────────────
async function fireWebhook(webhookUrl, lead) {
  if (!webhookUrl) return;
  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...lead, timestamp: new Date().toISOString() }),
    });
  } catch (err) {
    console.log("Webhook error:", err.message);
  }
}

// ─── HTML Pages ────────────────────────────────────────────────────────────
function generateSignupPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Get Started Free — Leadly</title>
<script>
!function (w, d, t) {
  w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie","holdConsent","revokeConsent","grantConsent"],ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e},ttq.load=function(e,n){var r="https://analytics.tiktok.com/i18n/pixel/events.js";ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=r,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};var s=document.createElement("script");s.type="text/javascript",s.async=!0,s.src=r+"?sdkid="+e+"&lib="+t;var a=document.getElementsByTagName("script")[0];a.parentNode.insertBefore(s,a)};
  ttq.load('D901Q0RC77U4748KI7O0');
  ttq.page();
  ttq.track('ViewContent');
}(window, document, 'ttq');
</script>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Inter',sans-serif;background:#080808;color:#f5f5f0;min-height:100vh;display:flex;flex-direction:column}
nav{padding:20px 40px;border-bottom:1px solid rgba(255,255,255,0.08);display:flex;align-items:center;justify-content:space-between}
.logo{font-family:'Archivo',sans-serif;font-weight:800;font-size:22px;text-decoration:none;color:#f5f5f0}
.logo span{color:#00e87a}
.back{color:#888;text-decoration:none;font-size:14px}
.back:hover{color:#fff}
.main{flex:1;display:flex;align-items:center;justify-content:center;padding:40px 24px}
.box{width:100%;max-width:440px}
.badge{display:inline-block;background:rgba(0,232,122,0.1);color:#00e87a;padding:6px 14px;border-radius:100px;font-size:13px;font-weight:600;margin-bottom:24px}
h1{font-family:'Archivo',sans-serif;font-size:32px;font-weight:800;margin-bottom:8px;line-height:1.2}
.sub{color:#888;font-size:15px;margin-bottom:32px}
.tabs{display:flex;gap:8px;margin-bottom:24px;background:rgba(255,255,255,0.05);padding:4px;border-radius:10px}
.tab{flex:1;padding:9px;border-radius:7px;border:none;background:transparent;color:#888;cursor:pointer;font-size:14px;font-family:'Inter',sans-serif;transition:all .15s}
.tab.active{background:#00e87a;color:#000;font-weight:700}
.field{margin-bottom:14px}
label{display:block;font-size:13px;color:#888;margin-bottom:6px;font-weight:500}
input{width:100%;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);color:#fff;padding:13px 16px;border-radius:8px;font-size:15px;outline:none;font-family:'Inter',sans-serif;transition:border-color .15s}
input:focus{border-color:rgba(0,232,122,0.5)}
input::placeholder{color:#555}
.btn{width:100%;background:#00e87a;color:#000;border:none;padding:15px;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer;margin-top:8px;font-family:'Inter',sans-serif;transition:background .15s}
.btn:hover{background:#00c96a}
.btn:disabled{opacity:0.6;cursor:not-allowed}
.error{color:#ff5555;font-size:13px;margin-bottom:12px;padding:10px 14px;background:rgba(255,85,85,0.1);border-radius:6px;display:none}
.divider{text-align:center;color:#444;font-size:13px;margin:20px 0;position:relative}
.divider::before,.divider::after{content:'';position:absolute;top:50%;width:42%;height:1px;background:rgba(255,255,255,0.08)}
.divider::before{left:0}.divider::after{right:0}
.trust{display:flex;gap:20px;margin-top:24px;justify-content:center}
.trust-bar{display:flex;gap:14px;justify-content:center;flex-wrap:wrap;margin:0 0 28px}
.trust-pill{display:inline-flex;align-items:center;gap:6px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);color:#c9c9c4;padding:8px 14px;border-radius:100px;font-size:13px;font-weight:500}
.trust-pill span{color:#00e87a;font-weight:700}
@media(max-width:520px){.trust-bar{gap:8px}.trust-pill{padding:6px 10px;font-size:12px}}
.trust-item{display:flex;align-items:center;gap:6px;color:#666;font-size:13px}
.trust-item span{color:#00e87a}
.price-hook{background:rgba(0,232,122,0.08);border:1px solid rgba(0,232,122,0.25);border-radius:10px;padding:12px 16px;font-size:14px;color:#c9c9c4;margin-bottom:24px;text-align:center;line-height:1.5}
.price-hook b{color:#00e87a}
.price-hook s{color:#777}
.benefits{margin:22px 0 0;padding:0;list-style:none}
.benefits li{display:flex;gap:9px;align-items:flex-start;color:#a8a8a2;font-size:13.5px;line-height:1.45;margin-bottom:9px}
.benefits li span{color:#00e87a;font-weight:700;flex-shrink:0}
.proof-line{text-align:center;color:#666;font-size:12.5px;margin-top:18px}
.pro-tag{display:inline-block;background:rgba(0,232,122,0.12);color:#00e87a;font-size:11px;font-weight:700;padding:1px 7px;border-radius:100px;margin-left:4px;vertical-align:1px}
.faq{margin-top:28px;border-top:1px solid rgba(255,255,255,0.08);padding-top:20px}
.faq h3{font-family:'Archivo',sans-serif;font-size:15px;font-weight:700;margin-bottom:10px;color:#f5f5f0}
.faq details{border-bottom:1px solid rgba(255,255,255,0.06);padding:10px 0}
.faq summary{cursor:pointer;font-size:14px;color:#c9c9c4;font-weight:500}
.faq details p{color:#888;font-size:13.5px;line-height:1.55;margin-top:8px}
.success-box{text-align:center;padding:40px 20px;display:none}
.success-box h2{font-family:'Archivo',sans-serif;font-size:28px;font-weight:800;margin:16px 0 8px}
.success-box p{color:#888;margin-bottom:24px}
.success-box a{display:inline-block;background:#00e87a;color:#000;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700}
</style>
</head>
<body>
<nav>
  <a href="https://useleadly.io" class="logo">Lead<span>ly</span></a>
  <a href="https://useleadly.io" class="back">← Back to home</a>
</nav>
<div class="main">
  <div class="box">
    <div id="form-section">
      <div class="badge">14-day free trial — no credit card</div>
      <h1>Get your first 50 local business leads free</h1>
      <p class="sub">Pick a business type and city. No card required.</p>
      <div class="price-hook"><b>Free for 14 days.</b> Plans from $9/mo after your trial.</div>
      <div class="trust-bar">
        <div class="trust-pill">SSL encrypted</div>
        <div class="trust-pill"><span>✓</span> Cancel anytime</div>
        <div class="trust-pill">Instant setup</div>
      </div>

      <div class="tabs">
        <button class="tab active" onclick="switchTab('signup')">Create account</button>
        <button class="tab" onclick="switchTab('login')">Sign in</button>
      </div>

      <div id="error" class="error"></div>

      <!-- SIGNUP -->
      <div id="signup-fields">
        <div class="field"><label>Email</label><input type="email" id="s-email" placeholder="you@yourbusiness.com" autocomplete="email"></div>
        <div class="field"><label>Password</label><input type="password" id="s-pass" placeholder="At least 8 characters" autocomplete="new-password"></div>
        <button class="btn" id="signup-btn" onclick="doSignup()">Create free account →</button>
        <div class="trust">
          <div class="trust-item"><span>✓</span> No credit card</div>
          <div class="trust-item"><span>✓</span> 14-day free trial</div>
          <div class="trust-item"><span>✓</span> Setup in 60s</div>
        </div>
        <ul class="benefits">
          <li><span>✓</span> Search local businesses by type and city: name, phone, website and rating</li>
          <li><span>✓</span> A free lead capture page that collects inquiries 24/7</li>
          <li><span>✓</span> Send leads to Salesforce, HubSpot or GoHighLevel via Zapier</li>
        </ul>
        <p class="proof-line">Built for freelancers, agencies & local businesses</p>
        <div class="faq">
          <h3>Questions</h3>
          <details><summary>Where does the data come from?</summary><p>Lead searches pull public business listings from Google Maps. The free lead map uses public OpenStreetMap listings.</p></details>
          <details><summary>How fresh is it?</summary><p>Searches run live, so you see the listing as it is on Google right now. The map is rebuilt from OpenStreetMap regularly.</p></details>
          <details><summary>Does it include emails?</summary><p>Searches give you name, phone, website, address and rating, not emails. The map shows an email only when the business published one publicly.</p></details>
          <details><summary>What happens after 14 days?</summary><p>Nothing is charged. Pick a plan to keep going: Starter $9/mo, Pro $29/mo or Agency $79/mo. Cancel anytime.</p></details>
        </div>
      </div>

      <!-- LOGIN -->
      <div id="login-fields" style="display:none">
        <div class="field"><label>Email</label><input type="email" id="l-email" placeholder="you@example.com" autocomplete="email"></div>
        <div class="field"><label>Password</label><input type="password" id="l-pass" placeholder="Your password" autocomplete="current-password"></div>
        <button class="btn" id="login-btn" onclick="doLogin()">Sign in →</button>
      </div>
    </div>

    <div class="success-box" id="success-box">
      <div class="success-mark">Done</div>
      <h2>You're in!</h2>
      <p>One quick step to set up your page…</p>
      <a href="/onboarding-page">Continue →</a>
    </div>
  </div>
</div>

<script>
const API = 'https://leadly-backend-tgbl.onrender.com';

// Pre-fill plan from URL param (e.g. ?plan=pro)
const urlPlan = new URLSearchParams(window.location.search).get('plan');
const urlInterval = new URLSearchParams(window.location.search).get('interval') === 'yearly' ? 'yearly' : 'monthly';

// If already logged in with no specific plan requested, skip straight to dashboard.
// But if they arrived via a pricing link (?plan=pro etc.), they're trying to
// upgrade an existing account -- send them straight to that plan's checkout
// instead of bouncing them to the dashboard and hiding the choice.
if (localStorage.getItem('leadly_token')) {
  // Hide the form immediately so it never flashes on screen while we decide
  // where to send an already-logged-in visitor.
  var formSection = document.getElementById('form-section');
  if (formSection) {
    formSection.style.display = 'none';
    formSection.insertAdjacentHTML('afterend',
      '<div id="redirect-notice" style="text-align:center;padding:60px 20px;color:#9a9a9a;font-size:15px">' +
        (urlPlan ? 'Taking you to checkout…' : 'Loading your dashboard…') +
      '</div>');
  }

  if (urlPlan) {
    fetch(API + '/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('leadly_token') },
      body: JSON.stringify({ plan: urlPlan, interval: urlInterval })
    })
      .then(r => r.json())
      .then(data => { if (data.url) window.location.href = data.url; else window.location.href = '/dashboard-page'; })
      .catch(() => { window.location.href = '/dashboard-page'; });
  } else {
    window.location.href = '/dashboard-page';
  }
}

function switchTab(tab) {
  const isSignup = tab === 'signup';
  document.querySelectorAll('.tab').forEach((b, i) => b.classList.toggle('active', isSignup ? i === 0 : i === 1));
  document.getElementById('signup-fields').style.display = isSignup ? 'block' : 'none';
  document.getElementById('login-fields').style.display  = isSignup ? 'none'  : 'block';
  hideError();
}

function showError(msg) {
  const el = document.getElementById('error');
  el.textContent = msg;
  el.style.display = 'block';
}
function hideError() { document.getElementById('error').style.display = 'none'; }

async function doSignup() {
  hideError();
  const email    = document.getElementById('s-email').value.trim();
  const password = document.getElementById('s-pass').value;

  if (!email || !password) { showError('Please enter your email and a password.'); return; }
  if (password.length < 8) { showError('Password must be at least 8 characters.'); return; }

  const btn = document.getElementById('signup-btn');
  btn.disabled = true; btn.textContent = 'Creating account…';

  try {
    const res  = await fetch(API + '/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, plan: urlPlan || 'free' })
    });
    const data = await res.json();
    if (data.token) {
      localStorage.setItem('leadly_token', data.token); if(data.slug) localStorage.setItem('leadly_slug', data.slug);
      if (window.ttq) ttq.track('CompleteRegistration');
      if (urlPlan && urlPlan !== 'free') {
        // Kick to Stripe checkout
        const ckRes  = await fetch(API + '/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + data.token },
          body: JSON.stringify({ plan: urlPlan, interval: urlInterval })
        });
        const ckData = await ckRes.json();
        if (ckData.url) { window.location.href = ckData.url; return; }
      }
      showSuccess();
    } else {
      showError(data.error || 'Something went wrong. Please try again.');
      btn.disabled = false; btn.textContent = 'Create free account →';
    }
  } catch (e) {
    showError('Network error. Please try again.');
    btn.disabled = false; btn.textContent = 'Create free account →';
  }
}

async function doLogin() {
  hideError();
  const email    = document.getElementById('l-email').value.trim();
  const password = document.getElementById('l-pass').value;
  if (!email || !password) { showError('Please enter your email and password.'); return; }

  const btn = document.getElementById('login-btn');
  btn.disabled = true; btn.textContent = 'Signing in…';

  try {
    const res  = await fetch(API + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (data.token) {
      localStorage.setItem('leadly_token', data.token);
      window.location.href = '/dashboard-page';
    } else {
      showError(data.error || 'Invalid email or password.');
      btn.disabled = false; btn.textContent = 'Sign in →';
    }
  } catch (e) {
    showError('Network error. Please try again.');
    btn.disabled = false; btn.textContent = 'Sign in →';
  }
}

function showSuccess() {
  document.getElementById('form-section').style.display = 'none';
  document.getElementById('success-box').style.display  = 'block';
  setTimeout(() => { window.location.href = '/onboarding-page'; }, 1200);
}

// Enter key support
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  const signupVisible = document.getElementById('signup-fields').style.display !== 'none';
  if (signupVisible) doSignup(); else doLogin();
});
</script>
<script>
window.leadlyTracking = {
  campaignId: 'leadly-email-2026-08',
  trackingPixelUrl: '/api/conversion-pixel',
  MAX_STORED: 50,

  trackPageView: function () {
    this.sendPixel({
      event: 'page_view',
      timestamp: new Date().toISOString(),
      url: window.location.href,
      referrer: document.referrer,
      utmSource: this.getUrlParam('utm_source'),
      utmMedium: this.getUrlParam('utm_medium'),
      utmCampaign: this.getUrlParam('utm_campaign')
    });
  },

  trackSignup: function (email, plan) {
    this.sendPixel({
      event: 'signup',
      timestamp: new Date().toISOString(),
      email: email,
      plan: plan || 'free',
      utmSource: this.getUrlParam('utm_source'),
      utmMedium: this.getUrlParam('utm_medium'),
      utmCampaign: this.getUrlParam('utm_campaign'),
      campaignId: this.campaignId
    });
  },

  trackPaidConversion: function (email, amount, stripePaymentId) {
    this.sendPixel({
      event: 'paid_conversion',
      timestamp: new Date().toISOString(),
      email: email, amount: amount,
      stripePaymentId: stripePaymentId,
      campaignId: this.campaignId
    });
  },

  sendPixel: function (data) {
    try {
      var payload = JSON.stringify(data);
      var ok = false;
      if (navigator.sendBeacon) {
        ok = navigator.sendBeacon(this.trackingPixelUrl, new Blob([payload], { type: 'application/json' }));
      }
      if (!ok) {
        fetch(this.trackingPixelUrl, {
          method: 'POST', keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: payload
        }).catch(function () {});
      }
      var events = JSON.parse(localStorage.getItem('leadly_events') || '[]');
      events.push(data);
      if (events.length > this.MAX_STORED) events = events.slice(-this.MAX_STORED);
      localStorage.setItem('leadly_events', JSON.stringify(events));
    } catch (e) { /* tracking must never break the page */ }
  },

  getUrlParam: function (param) {
    return new URLSearchParams(window.location.search).get(param) || '';
  }
};

document.addEventListener('DOMContentLoaded', function () {
  window.leadlyTracking.trackPageView();
});

document.addEventListener('submit', function (e) {
  if (e.target.id === 'signup-form' || e.target.classList.contains('leadly-signup')) {
    var emailInput = e.target.querySelector('input[type="email"]');
    if (emailInput) window.leadlyTracking.trackSignup(emailInput.value, 'free');
  }
});
</script>
</body>
</html>`;
}

function generateOnboardingPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Set up your page — Leadly</title>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Inter',sans-serif;background:#080808;color:#f5f5f0;min-height:100vh;display:flex;flex-direction:column}
nav{padding:20px 40px;border-bottom:1px solid rgba(255,255,255,0.08)}
.logo{font-family:'Archivo',sans-serif;font-weight:800;font-size:22px;text-decoration:none;color:#f5f5f0}
.logo span{color:#00e87a}
.main{flex:1;display:flex;align-items:center;justify-content:center;padding:40px 24px}
.box{width:100%;max-width:440px}
.badge{display:inline-block;background:rgba(0,232,122,0.1);color:#00e87a;padding:6px 14px;border-radius:100px;font-size:13px;font-weight:600;margin-bottom:24px}
h1{font-family:'Archivo',sans-serif;font-size:32px;font-weight:800;margin-bottom:8px;line-height:1.2}
.sub{color:#888;font-size:15px;margin-bottom:32px}
.field{margin-bottom:14px}
label{display:block;font-size:13px;color:#888;margin-bottom:6px;font-weight:500}
input{width:100%;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);color:#fff;padding:13px 16px;border-radius:8px;font-size:15px;outline:none;font-family:'Inter',sans-serif}
input:focus{border-color:rgba(0,232,122,0.5)}
input::placeholder{color:#555}
.btn{width:100%;background:#00e87a;color:#000;border:none;padding:15px;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer;margin-top:8px;font-family:'Inter',sans-serif}
.btn:disabled{opacity:0.6;cursor:not-allowed}
.error{color:#ff5555;font-size:13px;margin-bottom:12px;padding:10px 14px;background:rgba(255,85,85,0.1);border-radius:6px;display:none}
.hint{color:#555;font-size:13px;margin-top:14px;text-align:center}
.success{display:none}
.success h1{margin-bottom:12px}
.link-box{background:rgba(0,232,122,0.08);border:1px solid rgba(0,232,122,0.3);border-radius:10px;padding:18px 20px;margin:20px 0;word-break:break-all;font-size:16px;color:#00e87a;font-weight:600;text-align:center}
.btn-secondary{width:100%;background:transparent;color:#f5f5f0;border:1px solid rgba(255,255,255,0.15);padding:14px;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;margin-top:10px;font-family:'Inter',sans-serif}
.btn-secondary:hover{background:rgba(255,255,255,0.05)}
.steps{margin:24px 0;padding:20px;background:rgba(255,255,255,0.03);border-radius:10px}
.step{display:flex;gap:12px;align-items:flex-start;margin-bottom:14px;font-size:14px;color:#c9c9c4;line-height:1.5}
.step:last-child{margin-bottom:0}
.step-num{flex-shrink:0;width:22px;height:22px;background:#00e87a;color:#000;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:12px}
.copied{position:fixed;bottom:30px;left:50%;transform:translateX(-50%);background:#00e87a;color:#000;padding:12px 24px;border-radius:100px;font-weight:600;font-size:14px;opacity:0;transition:opacity 0.3s;pointer-events:none;z-index:100}
.copied.show{opacity:1}
</style>
</head>
<body>
<nav><a href="https://useleadly.io" class="logo">Lead<span>ly</span></a></nav>
<div class="main">
  <div class="box">
    <div class="badge">Last step</div>
    <h1>Set up your lead page</h1>
    <p class="sub">This creates your public link — the page you'll share to capture leads.</p>
    <div id="error" class="error"></div>
    <div class="field"><label>Your name</label><input type="text" id="o-name" placeholder="Jane Smith" autocomplete="name"></div>
    <div class="field"><label>Business name</label><input type="text" id="o-biz" placeholder="Smith Marketing" autocomplete="organization"></div>
    <button class="btn" id="o-btn" onclick="save()">Create my lead page →</button>
    <div class="hint">Your link: useleadly.io/page/<span id="slug-preview">your-business</span></div>
    </div>

    <div class="box success" id="success-box">
      <div class="badge">You're live</div>
      <h1>Your lead page is ready</h1>
      <p class="sub">Copy your link below and share it — every visitor who fills out the form becomes a lead in your dashboard.</p>
      <div class="link-box" id="live-link">useleadly.io/page/your-business</div>
      <button class="btn" onclick="copyLink()">Copy my link</button>
      <div class="steps">
        <div class="step"><div class="step-num">1</div><div>Paste your link in your Instagram/TikTok bio, or text it to prospects</div></div>
        <div class="step"><div class="step-num">2</div><div>New leads show up instantly on your dashboard</div></div>
        <div class="step"><div class="step-num">3</div><div>Follow up fast — hot leads convert best in the first hour</div></div>
      </div>
      <button class="btn-secondary" onclick="goToDashboard()">Go to dashboard →</button>
  </div>
  <div class="copied" id="copied-toast">Link copied!</div>
</div>
<script>
const API = 'https://leadly-backend-tgbl.onrender.com';
const token = localStorage.getItem('leadly_token');
if (!token) window.location.href = '/signup-page';

document.getElementById('o-biz').addEventListener('input', function() {
  const s = this.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'your-business';
  document.getElementById('slug-preview').textContent = s;
});

function showError(msg) {
  const el = document.getElementById('error');
  el.textContent = msg; el.style.display = 'block';
}

async function save() {
  document.getElementById('error').style.display = 'none';
  const name = document.getElementById('o-name').value.trim();
  const biz  = document.getElementById('o-biz').value.trim();
  if (!name || !biz) { showError('Please fill in both fields.'); return; }
  const btn = document.getElementById('o-btn');
  btn.disabled = true; btn.textContent = 'Creating…';
  try {
    const res  = await fetch(API + '/update-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify({ name: name, businessName: biz })
    });
    const data = await res.json();
    if (data.success) {
      if (data.slug) localStorage.setItem('leadly_slug', data.slug);
      showSuccessScreen(data.url || ('https://useleadly.io/page/' + data.slug));
    } else {
      showError(data.error || 'Something went wrong.');
      btn.disabled = false; btn.textContent = 'Create my lead page →';
    }
  } catch (e) {
    showError('Network error. Please try again.');
    btn.disabled = false; btn.textContent = 'Create my lead page →';
  }
}

document.addEventListener('keydown', function(e) { if (e.key === 'Enter') save(); });

let liveLinkUrl = '';
function showSuccessScreen(fullUrl) {
  liveLinkUrl = fullUrl;
  document.querySelector('.box:not(.success)').style.display = 'none';
  const successBox = document.getElementById('success-box');
  successBox.style.display = 'block';
  document.getElementById('live-link').textContent = fullUrl.replace(/^https?:\\/\\//, '');
}
function copyLink() {
  navigator.clipboard.writeText(liveLinkUrl).then(() => {
    const t = document.getElementById('copied-toast');
    t.classList.add('show');
    setTimeout(() => t.classList.remove('show'), 2000);
  }).catch(() => {
    // Fallback for older browsers
    const ta = document.createElement('textarea');
    ta.value = liveLinkUrl; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); document.body.removeChild(ta);
    const t = document.getElementById('copied-toast');
    t.classList.add('show');
    setTimeout(() => t.classList.remove('show'), 2000);
  });
}
function goToDashboard() { window.location.href = '/dashboard-page'; }
</script>
</body>
</html>`;
}

function generateDashboardPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Leadly Dashboard</title>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Inter',sans-serif;background:#080808;color:#f5f5f0;min-height:100vh}
nav{padding:16px 40px;border-bottom:1px solid rgba(255,255,255,0.08);display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.logo{font-family:'Archivo',sans-serif;font-weight:800;font-size:22px;text-decoration:none;color:#f5f5f0}
.logo span{color:#00e87a}
.nav-right{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.nav-btn{background:rgba(255,255,255,0.06);color:#fff;border:1px solid rgba(255,255,255,0.12);padding:8px 14px;border-radius:7px;font-weight:600;cursor:pointer;font-size:13px;text-decoration:none;display:inline-block;font-family:'Inter',sans-serif;transition:background .15s}
.nav-btn:hover{background:rgba(255,255,255,0.1)}
.upgrade-btn{background:#00e87a;color:#000;border:none;padding:8px 14px;border-radius:7px;font-weight:700;cursor:pointer;font-size:13px;font-family:'Inter',sans-serif}
.logout{color:#666;cursor:pointer;font-size:13px;background:none;border:none;font-family:'Inter',sans-serif}
.logout:hover{color:#fff}
.container{max-width:1200px;margin:0 auto;padding:40px 24px}
.leads-columns{display:grid;grid-template-columns:1fr 1fr;gap:24px;align-items:start}
@media(max-width:860px){.leads-columns{grid-template-columns:1fr;gap:20px}}
.leads-right{display:flex;flex-direction:column;gap:24px;min-width:0}
.leads-right>.section{margin-bottom:0}
#prospect-results{max-height:480px;overflow-y:auto;overscroll-behavior:contain}
#prospect-results:empty{max-height:none;overflow:visible}
.map-embed-wrap{position:relative;border:1px solid rgba(255,255,255,0.08);border-radius:12px;overflow:hidden;background:#080808;height:640px}
.map-embed-wrap iframe{display:block;width:100%;height:100%;border:0}
.map-embed-full{color:#00e87a;font-size:13px;text-decoration:none;font-weight:600}
.map-embed-full:hover{text-decoration:underline}
@media(max-width:860px){.map-embed-wrap{height:520px}}
@media(max-width:640px){.map-embed-wrap{height:460px}}
@media(max-width:640px){
  nav{padding:14px 20px}
  .container{padding:24px 16px}
  .welcome{font-size:22px}
  .subtitle{margin-bottom:24px}
  .stats{grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:24px}
  .stat-card{padding:16px}
  .stat-num{font-size:28px;min-height:34px}
  .section{padding:18px}
  .url-box{flex-direction:column;align-items:stretch}
  .url-text{width:100%}
  .btn-sm,.btn-ghost{width:100%;text-align:center}
  .section-header{flex-wrap:wrap;gap:6px}
}
@media(max-width:400px){
  .stats{grid-template-columns:1fr}
}
.welcome{font-family:'Archivo',sans-serif;font-size:28px;font-weight:700;margin-bottom:4px}
.subtitle{color:#888;margin-bottom:32px}
.plan-badge{display:inline-block;background:rgba(0,232,122,0.1);color:#00e87a;padding:4px 10px;border-radius:100px;font-size:12px;font-weight:600;margin-left:8px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px;margin-bottom:32px}
.stat-card{background:#111;border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:24px}
.stat-num{font-family:'Inter',sans-serif;font-size:40px;font-weight:700;color:#00e87a;min-height:48px;display:flex;align-items:center}
.stat-label{color:#888;font-size:14px;margin-top:4px}
.section{background:#111;border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:24px;margin-bottom:24px}
.section-header{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
.section h3{font-family:'Archivo',sans-serif;font-size:16px}
.url-box{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.url-text{flex:1;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:10px 14px;color:#00e87a;font-size:14px;word-break:break-all;min-width:0}
.btn-sm{background:#00e87a;color:#000;border:none;padding:10px 16px;border-radius:8px;font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;font-family:'Inter',sans-serif}
.btn-ghost{background:rgba(255,255,255,0.05);color:#fff;border:1px solid rgba(255,255,255,0.15);padding:10px 16px;border-radius:8px;font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;text-decoration:none;display:inline-block}

/* Search */
.search-wrap{position:relative;margin-bottom:16px}
.prospect-search-wrap{display:flex;gap:10px;margin-bottom:16px}
.prospect-search-wrap input{flex:1;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);color:#fff;padding:11px 16px;border-radius:8px;font-size:14px;outline:none;font-family:'Inter',sans-serif}
.prospect-search-wrap input:focus{border-color:rgba(0,232,122,0.4)}
.prospect-search-wrap input::placeholder{color:#555}
.search-go{background:#00e87a;color:#000;border:none;padding:11px 20px;border-radius:8px;font-weight:700;cursor:pointer;font-size:14px;font-family:'Inter',sans-serif;white-space:nowrap}
.prospect-card{background:#1a1a1a;border:1px solid rgba(255,255,255,0.07);border-radius:12px;padding:16px 18px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:flex-start;gap:16px}
.prospect-info .p-name{font-weight:600;font-size:15px;margin-bottom:4px}
.prospect-info .p-addr{color:#888;font-size:13px;margin-bottom:2px}
.prospect-info .p-phone{color:#666;font-size:13px}
.add-lead-btn{background:#00e87a;color:#000;border:none;padding:8px 14px;border-radius:7px;font-weight:700;cursor:pointer;font-size:13px;white-space:nowrap;font-family:'Inter',sans-serif;flex-shrink:0}
.add-lead-btn:disabled{background:#1a4a2e;color:#4a8a5e;cursor:not-allowed}
.prospect-empty{text-align:center;padding:40px;color:#555;font-size:14px}
.searching{text-align:center;padding:30px;color:#888;font-size:14px}
.search-wrap input{width:100%;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);color:#fff;padding:11px 16px 11px 40px;border-radius:8px;font-size:14px;outline:none;font-family:'Inter',sans-serif}
.search-wrap input:focus{border-color:rgba(0,232,122,0.4)}
.search-wrap input::placeholder{color:#555}
.search-icon{position:absolute;left:13px;top:50%;transform:translateY(-50%);color:#555;font-size:15px}

/* Lead cards */
.lead-card{background:#1a1a1a;border:1px solid rgba(255,255,255,0.07);border-radius:12px;padding:18px 20px;margin-bottom:10px;display:flex;gap:16px;align-items:flex-start}
.lead-link{color:#00e87a;text-decoration:none;border-bottom:1px solid rgba(0,232,122,0.3)}
.usage-bar{margin-top:10px;height:6px;background:rgba(255,255,255,0.08);border-radius:99px;overflow:hidden}
.load-more{width:100%;margin-top:10px;padding:12px;background:rgba(0,232,122,0.1);color:#00e87a;border:1px solid rgba(0,232,122,0.35);border-radius:10px;font-weight:600;cursor:pointer;font-size:14px}
.load-more:hover{background:rgba(0,232,122,0.18)}
.load-more:disabled{opacity:.6;cursor:default}
.prospect-count{font-size:12px;color:#888;margin-bottom:8px}
.find-email-btn{margin-top:6px;padding:5px 10px;font-size:12px;background:rgba(0,232,122,0.08);color:#00e87a;border:1px solid rgba(0,232,122,0.25);border-radius:7px;cursor:pointer}
.find-email-btn:hover{background:rgba(0,232,122,0.16)}
.find-email-btn:disabled{opacity:.5;cursor:default;color:#888;border-color:rgba(255,255,255,0.12);background:transparent}
.usage-fill{height:100%;border-radius:99px;transition:width .3s ease}
.lead-link:hover{border-bottom-color:#00e87a}
.lead-avatar{width:40px;height:40px;border-radius:50%;background:rgba(0,232,122,0.15);display:flex;align-items:center;justify-content:center;font-weight:700;color:#00e87a;font-size:16px;flex-shrink:0}
.lead-name{font-weight:600;margin-bottom:3px}
.lead-email{color:#00e87a;font-size:14px;margin-bottom:2px}
.lead-meta{color:#666;font-size:12px}
.lead-hidden{display:none}
.empty{text-align:center;padding:60px;color:#555}
.no-results{text-align:center;padding:40px;color:#555;font-size:14px;display:none}
.lead-body{flex:1;min-width:0}
.delete-lead-btn{background:none;border:none;color:#555;font-size:18px;cursor:pointer;padding:4px 8px;border-radius:6px;line-height:1;flex-shrink:0;font-family:'Inter',sans-serif}
.delete-lead-btn:hover{color:#ff5555;background:rgba(255,85,85,0.1)}

/* Integrations */
.int-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;margin-bottom:20px}
.int-card{background:#1a1a1a;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:16px;text-decoration:none;color:#fff;transition:border-color .15s;display:block}
.int-card:hover{border-color:rgba(0,232,122,0.4)}
.int-card-name{font-weight:600;font-size:14px;margin-bottom:4px}
.int-card-desc{color:#666;font-size:12px}
.webhook-row{display:flex;gap:10px;align-items:center;margin-top:16px;padding-top:16px;border-top:1px solid rgba(255,255,255,0.06)}
.webhook-label{font-size:14px;font-weight:600;white-space:nowrap}
input[type=url]{flex:1;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);color:#fff;padding:9px 13px;border-radius:7px;font-size:14px;outline:none;min-width:0;font-family:'Inter',sans-serif}
input[type=url]:focus{border-color:rgba(0,232,122,0.4)}
.save-int{background:#00e87a;color:#000;border:none;padding:9px 16px;border-radius:7px;font-weight:600;cursor:pointer;font-size:13px;white-space:nowrap;font-family:'Inter',sans-serif}

.toast{position:fixed;bottom:24px;right:24px;background:#00e87a;color:#000;padding:12px 20px;border-radius:10px;font-weight:600;font-size:14px;opacity:0;transition:opacity .3s;pointer-events:none;z-index:999}
.toast.show{opacity:1}


/* ── refinement layer ─────────────────────────────────────────────── */
/* Surfaces: soft top-lit gradient instead of flat fill */
.stat-card, .lead-card, .prospect-card{
  background:linear-gradient(168deg, rgba(255,255,255,0.045) 0%, rgba(255,255,255,0.012) 42%, rgba(255,255,255,0) 100%), #101010;
  transition:border-color .18s ease, transform .18s ease, background .18s ease;
}
.lead-card:hover, .prospect-card:hover{
  border-color:rgba(255,255,255,0.16);
  transform:translateY(-1px);
}

/* Hierarchy: the plan-limit card is the one that matters */
#stats-row{align-items:stretch}
#stats-row .stat-card{display:flex;flex-direction:column;justify-content:center}
#stats-row .stat-card:nth-child(1) .stat-num,
#stats-row .stat-card:nth-child(3) .stat-num{
  color:#f5f5f0;
  font-size:34px;
  font-weight:600;
}
#stats-row .stat-card:nth-child(2){
  border-color:rgba(0,232,122,0.22);
  background:linear-gradient(168deg, rgba(0,232,122,0.07) 0%, rgba(0,232,122,0.015) 45%, rgba(255,255,255,0) 100%), #101010;
}
#stats-row .stat-card:nth-child(2) .stat-num{
  font-size:46px;
  letter-spacing:-0.02em;
}
.stat-label{letter-spacing:.01em}

/* Type: tighten the display face so it reads as a heading, not a label */
.welcome{letter-spacing:-0.02em}

/* Buttons feel pressable */
.add-lead-btn, .search-btn, .upgrade-btn, .load-more, .find-email-btn{
  transition:transform .12s ease, background .18s ease, box-shadow .18s ease;
}
.add-lead-btn:hover:not(:disabled), .upgrade-btn:hover{
  box-shadow:0 4px 14px rgba(0,232,122,0.22);
}
.add-lead-btn:active:not(:disabled), .load-more:active, .find-email-btn:active{transform:translateY(1px)}

/* Usage bar: give it a soft glow so the number and the bar read as one unit */
.usage-fill{box-shadow:0 0 12px rgba(0,232,122,0.35)}

/* Focus visible for keyboard users */
button:focus-visible, input:focus-visible, a:focus-visible{
  outline:2px solid rgba(0,232,122,0.6);
  outline-offset:2px;
}

.prospect-empty{line-height:1.55}

@media (prefers-reduced-motion: reduce){
  *{transition:none !important; animation:none !important}
  .lead-card:hover, .prospect-card:hover{transform:none}
}

/* Re-assert mobile sizing after the refinements above */
@media (max-width:768px){
  #stats-row .stat-card:nth-child(1) .stat-num,
  #stats-row .stat-card:nth-child(3) .stat-num{font-size:24px}
  #stats-row .stat-card:nth-child(2) .stat-num{font-size:32px}
}


/* ── type + form ──────────────────────────────────────────────────── */
body{letter-spacing:-0.011em}
.welcome{font-weight:600;letter-spacing:-0.035em}
.stat-num{letter-spacing:-0.035em;font-variant-numeric:tabular-nums;font-feature-settings:"tnum" 1}
.stat-label{font-size:13px;letter-spacing:0.005em;color:#8a8a8a}
h1,h2,h3{letter-spacing:-0.028em}
.plan-badge{letter-spacing:0.06em;text-transform:uppercase;font-size:10px;font-weight:600}
.meta-key{display:inline-block;min-width:30px;color:#6d6d6d;font-size:11px;letter-spacing:0.07em;text-transform:uppercase;margin-right:8px}
.lead-name,.p-name{letter-spacing:-0.018em;font-weight:600}
.prospect-count{letter-spacing:0.06em;text-transform:uppercase;font-size:10px;color:#7a7a7a}
.success-mark{font-family:'Archivo',sans-serif;font-size:32px;font-weight:700;letter-spacing:-0.03em;color:#00e87a;margin-bottom:8px}

/* Softer geometry — 16px pills read as generic; 10px reads considered */
.stat-card,.lead-card,.prospect-card{border-radius:10px}


/* ── lead ledger ──────────────────────────────────────────────────── */
/* Rows, not a stack of cards: this is a contact list, so read it like one. */
.lead-card{
  background:transparent;
  border:none;
  border-bottom:1px solid rgba(255,255,255,0.07);
  border-radius:0;
  padding:16px 4px;
  margin-bottom:0;
  gap:14px;
  position:relative;
}
.lead-card:hover{background:rgba(255,255,255,0.022);transform:none;border-color:rgba(255,255,255,0.12)}
.lead-card:last-child{border-bottom:none}
.lead-avatar{
  width:30px;height:30px;min-width:30px;border-radius:7px;
  font-size:12px;font-weight:600;letter-spacing:0;
  background:rgba(255,255,255,0.05);color:#9a9a9a;border:1px solid rgba(255,255,255,0.07);
}
.lead-name{font-size:15px;margin-bottom:7px}

/* Key/value rows line up in a column so Tel and Web read as a table */
.lead-meta{font-size:13px;line-height:1.65}
.lead-meta.kv{
  display:grid;
  grid-template-columns:38px minmax(0,1fr);
  align-items:baseline;
  column-gap:14px;
}
.meta-key{
  min-width:0;margin:0;
  color:#6d6d6d;font-size:10px;letter-spacing:0.09em;
  text-transform:uppercase;font-weight:500;
}
/* long tracking URLs get truncated instead of wrapping over three lines */
.lead-meta.kv a.lead-link{
  display:block;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  border-bottom:none;
}
.lead-meta.kv a.lead-link:hover{text-decoration:underline;text-underline-offset:3px}
.lead-email{font-size:13px;color:#f5f5f0;margin-bottom:2px}

/* date sits quietly at the right, not stacked under the buttons */
.lead-date{
  position:absolute;top:17px;right:34px;
  font-size:11px;color:#5f5f5f;letter-spacing:0.02em;white-space:nowrap;
}
.lead-note{
  margin-top:9px;font-size:12px;color:#6a6a6a;line-height:1.5;
}
.find-email-btn{margin-top:10px}
.delete-lead-btn{opacity:0;transition:opacity .15s ease}
.lead-card:hover .delete-lead-btn,
.delete-lead-btn:focus-visible{opacity:1}

/* Prospect results: same ledger logic, lighter */
.prospect-card{
  background:transparent;border:none;
  border-bottom:1px solid rgba(255,255,255,0.07);
  border-radius:0;padding:14px 4px;margin-bottom:0;
}
.prospect-card:hover{background:rgba(255,255,255,0.022);transform:none;border-color:rgba(255,255,255,0.12)}
.prospect-card:last-of-type{border-bottom:none}
.p-addr,.p-phone{font-size:12.5px;line-height:1.6;color:#8a8a8a}

@media (max-width:768px){
  .lead-date{position:static;margin-top:8px}
  .lead-meta.kv{grid-template-columns:34px minmax(0,1fr);column-gap:10px}
  .delete-lead-btn{opacity:1}
}


/* ── usage meter ──────────────────────────────────────────────────── */
/* One figure that matters, two that give it context. Not three equal tiles. */
#stats-row{
  display:grid;
  grid-template-columns:minmax(0,1.6fr) minmax(0,1fr) minmax(0,1fr);
  gap:0;
  background:linear-gradient(168deg, rgba(255,255,255,0.04) 0%, rgba(255,255,255,0.008) 50%, transparent 100%), #0d0d0d;
  border:1px solid rgba(255,255,255,0.08);
  border-radius:12px;
  overflow:hidden;
  margin-bottom:28px;
}
#stats-row .stat-card{
  background:none;border:none;border-radius:0;
  border-left:1px solid rgba(255,255,255,0.06);
  padding:22px 26px;
}
#stats-row .stat-card:first-child{border-left:none}

/* primary: the plan-limit figure leads */
#stats-row .stat-card:nth-child(2){order:-1;border-left:none}
#stats-row .stat-card:nth-child(2) .stat-num{font-size:52px;line-height:1}
#stats-row .stat-card:nth-child(1),
#stats-row .stat-card:nth-child(3){justify-content:center}
#stats-row .stat-card:nth-child(1) .stat-num,
#stats-row .stat-card:nth-child(3) .stat-num{
  font-size:26px;font-weight:500;color:#c9c9c4;min-height:0;
}
#stats-row .stat-label{
  font-size:10px;letter-spacing:0.11em;text-transform:uppercase;
  color:#6d6d6d;margin-top:8px;font-weight:500;
}
#stats-row .usage-bar{margin-top:14px;height:4px;border-radius:2px}
#stats-row .usage-fill{border-radius:2px}

@media (max-width:768px){
  #stats-row{grid-template-columns:1fr 1fr}
  #stats-row .stat-card:nth-child(2){grid-column:1 / -1;border-bottom:1px solid rgba(255,255,255,0.06)}
  #stats-row .stat-card:nth-child(1){border-left:none}
}


/* ── nav links (matches useleadly.io) ─────────────────────────────── */
nav{position:sticky;top:0;z-index:100;background:rgba(10,10,12,0.86);backdrop-filter:blur(16px)}
.nav-links{display:flex;gap:2rem;align-items:center}
.nav-links a{
  font-size:0.9rem;color:#9a9a9a;text-decoration:none;
  letter-spacing:-0.006em;transition:color .2s ease;white-space:nowrap;
}
.nav-links a:hover{color:#f5f5f0}
.nav-links a.is-current{color:#f5f5f0}
@media (max-width:900px){ .nav-links{display:none} }


/* ── trial countdown + lockout ────────────────────────────────────────── */
.trial-countdown{
  font-size:12px;color:#9a9a9a;background:rgba(255,255,255,0.06);
  padding:6px 12px;border-radius:100px;letter-spacing:0.01em;
}
.trial-countdown.trial-warning{color:#ffb020;background:rgba(255,176,32,0.12)}
.trial-lock-overlay{
  position:fixed;inset:0;z-index:500;
  background:rgba(8,8,8,0.88);backdrop-filter:blur(6px);
  display:flex;align-items:center;justify-content:center;
}
.trial-lock-card{
  max-width:420px;padding:36px 32px;text-align:center;
  background:#111;border:1px solid rgba(255,255,255,0.1);border-radius:14px;
}
.trial-lock-title{font-size:20px;font-weight:600;letter-spacing:-0.02em;margin-bottom:10px}
.trial-lock-body{font-size:14px;color:#9a9a9a;line-height:1.5;margin-bottom:22px}

/* ── lead detail drawer ───────────────────────────────────────────────── */
.lead-card{cursor:pointer}
.lead-open-hint{position:absolute;right:34px;bottom:16px;font-size:11px;color:#00e87a;opacity:0;transition:opacity .15s ease;letter-spacing:.02em}
.lead-card:hover .lead-open-hint,.lead-card:focus-visible .lead-open-hint{opacity:.9}
.prospect-card{cursor:pointer;position:relative}
.prospect-card:focus-visible{outline:1px solid rgba(0,232,122,0.5);outline-offset:-1px}
.p-open-hint{font-size:11px;color:#00e87a;opacity:0;transition:opacity .15s ease;letter-spacing:.02em;margin-top:4px}
.prospect-card:hover .p-open-hint,.prospect-card:focus-visible .p-open-hint{opacity:.9}
@media (hover:none){ .p-open-hint{opacity:.7} }
.lead-loc{display:block;color:#9a9a9a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lead-detail{position:fixed;inset:0;z-index:500}
.ld-backdrop{position:absolute;inset:0;background:rgba(0,0,0,0.6);opacity:0;transition:opacity .2s ease}
.ld-panel{position:absolute;top:0;right:0;height:100%;width:min(460px,100%);background:#0d0d0d;border-left:1px solid rgba(255,255,255,0.09);box-shadow:-24px 0 60px rgba(0,0,0,0.5);overflow-y:auto;transform:translateX(24px);opacity:0;transition:transform .22s ease,opacity .22s ease}
.lead-detail.open .ld-backdrop{opacity:1}
.lead-detail.open .ld-panel{transform:none;opacity:1}
.ld-head{display:flex;gap:14px;align-items:center;padding:22px 24px 18px;border-bottom:1px solid rgba(255,255,255,0.07);position:sticky;top:0;background:#0d0d0d;z-index:2}
.ld-avatar{width:40px;height:40px;min-width:40px;font-size:15px;color:#00e87a;background:rgba(0,232,122,0.1);border-color:rgba(0,232,122,0.25)}
.ld-titles{flex:1;min-width:0}
.ld-title{font-family:'Archivo',sans-serif;font-size:19px;font-weight:600;letter-spacing:-0.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ld-sub{font-size:12px;color:#7a7a7a;margin-top:6px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.ld-pill{font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:#00e87a;background:rgba(0,232,122,0.1);padding:3px 8px;border-radius:100px;font-weight:600}
.ld-close{background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);color:#bbb;width:34px;height:34px;border-radius:8px;cursor:pointer;font-size:14px;flex-shrink:0}
.ld-close:hover{color:#fff;background:rgba(255,255,255,0.1)}
.ld-body{padding:20px 24px 28px;display:flex;flex-direction:column;gap:22px}
.ld-label{font-size:10px;letter-spacing:.11em;text-transform:uppercase;color:#6d6d6d;font-weight:600;margin-bottom:10px}
.ld-summary{font-size:14px;line-height:1.6;color:#c9c9c4;background:linear-gradient(168deg,rgba(0,232,122,0.06),rgba(0,232,122,0.01) 60%),#101010;border:1px solid rgba(0,232,122,0.16);border-radius:10px;padding:14px 16px}
.ld-summary strong{color:#f5f5f0;font-weight:600}
.ld-rows{border:1px solid rgba(255,255,255,0.07);border-radius:10px;overflow:hidden}
.ld-row{display:grid;grid-template-columns:78px minmax(0,1fr);gap:12px;padding:12px 14px;border-top:1px solid rgba(255,255,255,0.06);font-size:14px;align-items:baseline}
.ld-row:first-child{border-top:none}
.ld-key{font-size:10px;letter-spacing:.09em;text-transform:uppercase;color:#6d6d6d;font-weight:500}
.ld-val{min-width:0;overflow-wrap:anywhere;color:#f5f5f0}
.ld-val a{color:#00e87a;text-decoration:none}
.ld-val a:hover{text-decoration:underline;text-underline-offset:3px}
.ld-missing{color:#5f5f5f}
.ld-actions{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.ld-btn{display:flex;align-items:center;justify-content:center;padding:12px;border-radius:9px;font-weight:600;font-size:14px;text-decoration:none;font-family:'Inter',sans-serif;cursor:pointer;border:1px solid rgba(255,255,255,0.14);background:rgba(255,255,255,0.05);color:#f5f5f0}
.ld-btn:hover{background:rgba(255,255,255,0.09)}
.ld-btn.primary{background:#00e87a;color:#080808;border-color:#00e87a}
.ld-btn.primary:hover{background:#00c96a}
.ld-btn.disabled,.ld-btn:disabled{opacity:.35;pointer-events:none}
.lead-email-row{display:flex;align-items:center;gap:10px;margin-top:8px;flex-wrap:wrap}
.email-lead-btn{background:rgba(0,232,122,0.12);color:#00e87a;border:1px solid rgba(0,232,122,0.35);border-radius:7px;padding:5px 12px;font-size:12px;font-weight:600;font-family:'Inter',sans-serif;cursor:pointer}
.email-lead-btn:hover{background:rgba(0,232,122,0.2)}
.emailed-tag{font-size:11px;color:#9a9a92;background:rgba(255,255,255,0.06);border-radius:100px;padding:3px 9px}
.cm-wrap{position:fixed;inset:0;z-index:3000;display:flex;align-items:center;justify-content:center;padding:16px}
.cm-backdrop{position:absolute;inset:0;background:rgba(0,0,0,0.65)}
.cm-panel{position:relative;width:100%;max-width:560px;max-height:92vh;overflow:auto;background:#141414;border:1px solid rgba(255,255,255,0.12);border-radius:14px;padding:22px;color:#f5f5f0;font-family:'Inter',sans-serif;box-shadow:0 20px 60px rgba(0,0,0,0.5)}
.cm-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
.cm-title{font-size:17px;font-weight:700}
.cm-x{background:none;border:none;color:#aaa;font-size:18px;cursor:pointer}
.cm-field{display:block;margin-bottom:12px}
.cm-field span{display:block;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#888;margin-bottom:5px}
.cm-field input,.cm-field textarea{width:100%;box-sizing:border-box;background:#0d0d0d;border:1px solid rgba(255,255,255,0.12);border-radius:8px;color:#f5f5f0;padding:10px 12px;font-size:14px;font-family:'Inter',sans-serif}
.cm-field textarea{min-height:190px;resize:vertical;line-height:1.5}
.cm-field input[readonly]{color:#bbb}
.cm-actions{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-top:6px}
.cm-note{font-size:12px;color:#888;margin-top:12px;line-height:1.5}
@media (max-width:520px){.cm-actions{grid-template-columns:1fr}}
.ld-map{height:240px;border-radius:10px;overflow:hidden;border:1px solid rgba(255,255,255,0.08);background:#141414}
.ld-map-empty,.ld-map-loading{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;color:#777;font-size:13px;padding:20px;line-height:1.5;height:auto;min-height:120px}
.ld-map-sub{color:#555;font-size:12px;margin-top:4px}
.ld-map-note{font-size:12px;color:#7a7a7a;margin-top:8px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;line-height:1.5}
.ld-map-note a{color:#00e87a;text-decoration:none;white-space:nowrap}
.ld-map.leaflet-container{background:#141414;font-family:'Inter',sans-serif}
.ld-map .leaflet-tile-pane{filter:invert(1) hue-rotate(180deg) brightness(.9) contrast(.9) saturate(.6)}
.ld-map .leaflet-control-attribution{font-size:9px;background:rgba(8,8,8,0.75);color:#777}
.ld-map .leaflet-control-attribution a{color:#999}
.ld-map .leaflet-bar a{background:#1a1a1a;color:#ddd;border-bottom-color:#2a2a2a}
.leads-head-right{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:flex-end}
/* add / import / export leads */
.lead-tool-btn{display:inline-flex;align-items:center;background:rgba(0,232,122,0.08);color:#00e87a;border:1px solid rgba(0,232,122,0.35);padding:7px 12px;border-radius:8px;font-weight:600;font-size:13px;cursor:pointer;font-family:'Inter',sans-serif;white-space:nowrap}
.lead-tool-btn:hover{background:rgba(0,232,122,0.18)}
/* leads toolbar: [Add | Import | Export] */
.leads-count-pill{display:inline-block;margin-left:10px;padding:2px 9px;border-radius:999px;background:#1a1a1a;border:1px solid #2a2a2a;color:#888;font-size:12px;font-weight:600;vertical-align:middle}
.leads-toolbar{display:flex;flex-direction:column;align-items:stretch;gap:8px;margin:-4px 0 14px;padding:8px;background:#0d0d0d;border:1px solid #1f1f1f;border-radius:11px}
.lt-group{display:flex;align-items:stretch;border:1px solid rgba(0,232,122,0.35);border-radius:9px;overflow:hidden}
.lt-group .lead-tool-btn{flex:1;justify-content:center;border:0;border-radius:0;padding:9px 14px;gap:6px}
.lt-group .lead-tool-btn+.lead-tool-btn{border-left:1px solid rgba(0,232,122,0.25)}
.lt-group .lead-tool-btn.lt-primary{background:#00e87a;color:#04130b;font-weight:700}
.lt-group .lead-tool-btn.lt-primary:hover{background:#2bf393}
.ll-modal-bg{position:fixed;inset:0;background:rgba(0,0,0,0.72);display:flex;align-items:center;justify-content:center;z-index:9000;padding:16px}
.ll-modal{background:#111;border:1px solid #232323;border-radius:14px;max-width:560px;width:100%;max-height:90vh;overflow:auto;padding:22px;color:#eee;font-family:'Inter',sans-serif;box-sizing:border-box}
.ll-modal h3{margin:0 0 6px;font-size:18px}
.ll-sub{color:#888;font-size:13px;line-height:1.5;margin-bottom:12px}
.ll-modal label{display:block;font-size:12px;color:#888;margin:10px 0 4px}
.ll-modal input,.ll-modal textarea,.ll-modal select{width:100%;box-sizing:border-box;background:#0a0a0a;border:1px solid #2a2a2a;color:#eee;border-radius:8px;padding:9px 10px;font-size:14px;font-family:inherit}
.ll-modal input:focus,.ll-modal textarea:focus,.ll-modal select:focus{outline:none;border-color:#00e87a}
.ll-row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
@media(max-width:520px){.ll-row{grid-template-columns:1fr}}
.ll-actions{display:flex;gap:10px;justify-content:flex-end;margin-top:16px}
.ll-primary{background:#00e87a;color:#000;border:0;border-radius:8px;padding:9px 16px;font-weight:700;font-size:14px;cursor:pointer;font-family:inherit}
.ll-primary:disabled{opacity:.5;cursor:default}
.ll-cancel{background:transparent;color:#aaa;border:1px solid #333;border-radius:8px;padding:9px 16px;font-size:14px;cursor:pointer;font-family:inherit}
.ll-modal label.ll-drop{display:block;border:1px dashed #333;border-radius:10px;padding:22px;margin:0;text-align:center;color:#ccc;font-size:14px;cursor:pointer}
.ll-modal label.ll-drop:hover{border-color:#00e87a;color:#00e87a}
.ll-map{display:grid;grid-template-columns:110px 1fr;gap:6px 10px;align-items:center;font-size:13px;margin-top:8px}
.ll-map select{padding:6px 8px;font-size:13px}
.ll-preview{font-size:12px;overflow:auto;margin-top:12px;border:1px solid #222;border-radius:8px}
.ll-preview table{border-collapse:collapse;width:100%}
.ll-preview th,.ll-preview td{padding:5px 8px;border-bottom:1px solid #1d1d1d;text-align:left;white-space:nowrap;max-width:180px;overflow:hidden;text-overflow:ellipsis}
.ll-preview th{color:#888;font-weight:600}
.ll-note{font-size:13px;color:#aaa;margin-top:10px;line-height:1.5}
.ll-note b{color:#00e87a}
.ld-map-wrap{position:relative}
.ld-map.leaflet-container{cursor:zoom-in}
.ld-map-expand{position:absolute;top:8px;right:8px;z-index:800;background:rgba(8,8,8,0.82);color:#f5f5f0;border:1px solid rgba(255,255,255,0.16);border-radius:7px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;font-family:'Inter',sans-serif}
.ld-map-expand:hover{border-color:#00e87a;color:#00e87a}
.fm{position:fixed;inset:0;z-index:450;background:#080808;display:flex;flex-direction:column;opacity:0;transition:opacity .2s ease}
.fm.open{opacity:1}
.fm-head{display:flex;align-items:center;gap:14px;padding:14px 20px;border-bottom:1px solid rgba(255,255,255,0.08);background:#0d0d0d}
.fm-titles{display:flex;align-items:baseline;gap:14px;flex:1;min-width:0}
.fm-title{font-weight:700;font-size:16px;color:#f5f5f0;white-space:nowrap}
.fm-count{font-size:13px;color:#7a7a7a;flex:1;min-width:0}
.fm-close{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);color:#f5f5f0;border-radius:8px;padding:8px 14px;font-weight:600;font-size:13px;cursor:pointer;font-family:'Inter',sans-serif}
.fm-close:hover{background:rgba(255,255,255,0.12)}
.fm-main{flex:1;display:flex;min-height:0;position:relative}
.fm-map{flex:1;min-width:0;background:#141414}
.fm-map.leaflet-container{background:#141414;font-family:'Inter',sans-serif}
.fm-map .leaflet-tile-pane{filter:invert(1) hue-rotate(180deg) brightness(.9) contrast(.9) saturate(.6)}
.fm-map .leaflet-control-attribution{font-size:9px;background:rgba(8,8,8,0.75);color:#777}
.fm-map .leaflet-control-attribution a{color:#999}
.fm-map .leaflet-bar a{background:#1a1a1a;color:#ddd;border-bottom-color:#2a2a2a}
.fm-list{width:340px;border-left:1px solid rgba(255,255,255,0.08);background:#0d0d0d;display:flex;flex-direction:column;min-height:0}
.fm-list-head{padding:14px 18px;border-bottom:1px solid rgba(255,255,255,0.06);font-size:12px;color:#8a8a8a;line-height:1.5}
.fm-list-head strong{color:#f5f5f0}
.fm-handle{display:none}
.fm-items{overflow-y:auto;flex:1}
.fm-item{display:flex;gap:12px;align-items:center;padding:12px 18px;border-bottom:1px solid rgba(255,255,255,0.05);cursor:pointer}
.fm-item:hover,.fm-item:focus{background:rgba(0,232,122,0.06);outline:none}
.fm-item .lead-avatar{width:32px;height:32px;font-size:13px;flex-shrink:0}
.fm-item-txt{min-width:0;flex:1}
.fm-item-name{font-size:14px;font-weight:600;color:#f5f5f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fm-item-sub{font-size:12px;color:#777;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fm-section{padding:14px 18px 6px;font-size:10px;letter-spacing:.11em;text-transform:uppercase;color:#6d6d6d;font-weight:600}
.fm-empty{padding:24px 18px;color:#777;font-size:13px;line-height:1.55}
.fm-status{position:absolute;left:50%;top:14px;transform:translateX(-50%);z-index:800;background:rgba(8,8,8,0.88);border:1px solid rgba(255,255,255,0.12);color:#ccc;font-size:12px;padding:7px 14px;border-radius:100px;pointer-events:none;white-space:nowrap}
.fm-status:empty{display:none}
.fm-pin{width:16px;height:16px;box-sizing:border-box;border-radius:50%;background:#00e87a;border:3px solid #080808;box-shadow:0 0 0 1px rgba(0,232,122,0.6)}
.fm-pin.approx{background:rgba(0,232,122,0.35);border-color:rgba(0,232,122,0.9);box-shadow:none}
.fm-pin.hot{transform:scale(1.4);box-shadow:0 0 0 5px rgba(0,232,122,0.35)}
.fm-cluster{display:flex;align-items:center;justify-content:center;border-radius:50%;background:rgba(0,232,122,0.22);border:2px solid #00e87a;color:#f5f5f0;font-weight:700;font-size:13px;font-family:'Inter',sans-serif;box-sizing:border-box}
@media (max-width:640px){
  .fm-head{padding:12px 14px;gap:10px}
  .fm-title{font-size:15px}
  .fm-titles{flex-direction:column;align-items:flex-start;gap:2px}
  .fm-count{font-size:12px}
  .fm-list{position:absolute;left:0;right:0;bottom:0;width:auto;height:150px;border-left:none;border-top:1px solid rgba(255,255,255,0.12);border-radius:16px 16px 0 0;z-index:900;transition:height .22s ease;box-shadow:0 -16px 40px rgba(0,0,0,0.5)}
  .fm-list.expanded{height:70%}
  .fm-handle{display:block;width:40px;height:4px;border-radius:4px;background:#444;margin:8px auto 0}
  .fm-list-head{cursor:pointer;padding:10px 16px 12px}
  .fm-status{top:10px}
}
@media (max-width:768px){ .lead-open-hint{display:none} }
@media (max-width:640px){
  .ld-panel{top:auto;bottom:0;height:auto;max-height:92vh;width:100%;border-left:none;border-top:1px solid rgba(255,255,255,0.1);border-radius:16px 16px 0 0;transform:translateY(30px)}
  .ld-head{border-radius:16px 16px 0 0}
  .ld-map{height:200px}
}
</style>
</head>
<body>
<div id="app">
  <nav>
    <a href="https://useleadly.io" class="logo">Lead<span>ly</span></a>
    <div style="color:#00e87a;font-size:14px">Loading…</div>
  </nav>
</div>
<div class="toast" id="toast"></div>

<script>
const API = 'https://leadly-backend-tgbl.onrender.com';
const PORTAL = 'https://billing.stripe.com/p/login/eVq6oHaEUd3i27GaGd67S00';
let token = localStorage.getItem('leadly_token');
let allLeads = [];

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2500);
}

async function init() {
  if (!token) { window.location.href = '/signup-page'; return; }
  const res = await fetch(API + '/dashboard', { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 401) { localStorage.removeItem('leadly_token'); window.location.href = '/signup-page'; return; }
  const d = await res.json();
  if (d.onboarded === false) { window.location.href = '/onboarding-page'; return; }
  allLeads = d.leads || [];
  window._stats = { total: d.leadCount ?? 0, month: d.leadsThisMonth ?? 0, cap: d.cap ?? 50 };
  renderDashboard(d);
  renderStats();
  loadSavedIndex();
  if (d.trialLocked) {
    showTrialLock();
  } else if (d.trialEndsAt) {
    startTrialCountdown(d.trialEndsAt);
  }
}

// ── trial countdown + lockout ────────────────────────────────────────────
function startTrialCountdown(trialEndsAt) {
  const el = document.getElementById('trial-countdown');
  if (!el) return;
  const end = new Date(trialEndsAt).getTime();
  function tick() {
    const msLeft = end - Date.now();
    if (msLeft <= 0) { el.textContent = 'Trial expired'; showTrialLock(); clearInterval(timer); return; }
    const days  = Math.floor(msLeft / 86400000);
    const hours = Math.floor((msLeft % 86400000) / 3600000);
    el.textContent = days >= 1
      ? 'Trial: ' + days + 'd ' + hours + 'h left'
      : 'Trial: ' + hours + 'h left';
    el.classList.toggle('trial-warning', days < 3);
  }
  tick();
  const timer = setInterval(tick, 60000); // recheck every minute; no need for per-second ticking
}

function showTrialLock() {
  if (document.getElementById('trial-lock-overlay')) return; // already shown
  const overlay = document.createElement('div');
  overlay.id = 'trial-lock-overlay';
  overlay.className = 'trial-lock-overlay';
  overlay.innerHTML =
    '<div class="trial-lock-card">' +
      '<div class="trial-lock-title">Your 14-day trial has ended</div>' +
      '<div class="trial-lock-body">Upgrade to keep capturing leads and using your dashboard.</div>' +
      '<button class="upgrade-btn" onclick="upgrade()">Upgrade now</button>' +
    '</div>';
  document.body.appendChild(overlay);
}

// ── lead detail: click a lead to see its map, phone, email and summary ────
let leadMap = null, leadPanel = null, currentLeadId = null, leafletPromise = null;

function esc(v) {
  return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function safeUrl(u) {
  u = String(u || '').trim();
  if (!u) return '';
  if (!/^https?:/i.test(u)) u = 'https://' + u;
  return /^https?:[/][/][^/]/i.test(u) ? u : '';
}
function fmtDate(t) {
  return new Date(t || Date.now()).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
}
function isProspect(l) { return l.source === 'prospect_search' || l.message === 'Added from lead search'; }
function leadPlace(l) { return l.location || l.address || (l.geo && l.geo.label) || ''; }
function leadById(id) {
  const m = function (x) { return String(x._id) === String(id); };
  if (previewLead && String(previewLead._id) === String(id)) return previewLead;
  return allLeads.find(m) || mapLeads.find(m) || dbLeads.find(m);
}

// Every saved lead from the database (up to 2,000, same source as the map), so
// lead search knows a business is already saved even when it is older than the
// 20 newest leads the dashboard ships.
let dbLeads = [];
function loadSavedIndex() {
  return fetchMapLeads().then(function (list) {
    dbLeads = list || [];
    if (window._prospects && window._prospects.length && document.getElementById('prospect-results')) renderProspects();
  });
}

function leadCardHtml(l, i) {
  const id = esc(l._id);
  const tel = String(l.phone || '').replace(/[^0-9+]/g, '');
  const web = safeUrl(l.website);
  const place = leadPlace(l);
  let h = '<div class="lead-card" data-idx="' + i + '" data-id="' + id + '" tabindex="0" title="View lead details">' +
    '<div class="lead-avatar">' + esc((l.name || '?').charAt(0).toUpperCase()) + '</div>' +
    '<div class="lead-body">' +
    '<div class="lead-name">' + esc(l.name || 'Unknown') + '</div>';
  if (l.company && l.company !== l.name) h += '<div class="lead-meta">' + esc(l.company) + '</div>';
  if (l.email) h += '<div class="lead-email">' + esc(l.email) + '</div>';
  if (l.phone) h += '<div class="lead-meta kv"><span class="meta-key">Tel</span><a class="lead-link" href="tel:' + esc(tel) + '">' + esc(l.phone) + '</a></div>';
  if (web) h += '<div class="lead-meta kv"><span class="meta-key">Web</span><a class="lead-link" target="_blank" rel="noopener" href="' + esc(web) + '">' + esc(l.website) + '</a></div>';
  if (place) h += '<div class="lead-meta kv"><span class="meta-key">Loc</span><span class="lead-loc">' + esc(place) + '</span></div>';
  if (l.message) h += '<div class="lead-note">' + esc(l.message) + '</div>';
  if (!l.email && l.website) h += '<button class="find-email-btn" id="fe-' + id + '" data-id="' + id + '" onclick="findEmail(this.dataset.id)">Find email</button>';
  if (!l.phone && !l.website && !l.email) h += '<div class="lead-note">No contact info on file</div>';
  if (l.email) h += '<div class="lead-email-row"><button class="email-lead-btn" data-id="' + id + '" onclick="openCompose(this.dataset.id)">Email</button>' +
    (l.emailedAt ? '<span class="emailed-tag">Emailed ' + fmtShort(l.emailedAt) + '</span>' : '') + '</div>';
  h += '<div class="lead-date">' + fmtDate(l.timestamp) + '</div>' +
    '<span class="lead-open-hint">View details &rarr;</span>' +
    '</div>' +
    '<button class="delete-lead-btn" data-id="' + id + '" onclick="deleteLead(this.dataset.id, this)" title="Delete lead">✕</button>' +
    '</div>';
  return h;
}

function fmtShort(t) {
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// ── Compose popup: writes the email here, then hands it to the user's own Gmail,
// Outlook or mail app so it goes from their address and replies land in their inbox.
let composePanel = null;
function composeDraft(l) {
  const d = window._dash || {};
  const NL = String.fromCharCode(10);
  const biz = isProspect(l);
  const first = String(l.name || '').trim().split(' ')[0];
  const lines = [];
  lines.push(biz || !first ? 'Hi there,' : 'Hi ' + first + ',');
  lines.push('');
  if (biz) {
    lines.push('I came across ' + (l.name || 'your business') + ' and wanted to reach out.');
  } else {
    lines.push('Thanks for getting in touch' + (l.message ? ' about "' + l.message + '"' : '') + '.');
  }
  lines.push('Is there a good time this week for a quick call?');
  lines.push('');
  lines.push('Thanks,');
  if (d.name) lines.push(d.name);
  if (d.businessName) lines.push(d.businessName);
  return {
    subject: biz ? 'Quick question for ' + (l.name || 'your team') : 'Following up on your request',
    body: lines.join(NL)
  };
}
function openCompose(id) {
  const l = leadById(id);
  if (!l || !l.email) { toast('No email on file for this lead'); return; }
  closeCompose();
  const draft = composeDraft(l);
  const wrap = document.createElement('div');
  wrap.className = 'cm-wrap';
  wrap.innerHTML =
    '<div class="cm-backdrop" data-cmclose="1"></div>' +
    '<div class="cm-panel" role="dialog" aria-modal="true" aria-labelledby="cm-title">' +
      '<div class="cm-head"><div class="cm-title" id="cm-title">Email ' + esc(l.name || l.email) + '</div>' +
      '<button class="cm-x" data-cmclose="1" aria-label="Close">✕</button></div>' +
      '<label class="cm-field"><span>To</span><input class="cm-to" readonly></label>' +
      '<label class="cm-field"><span>Subject</span><input class="cm-subject"></label>' +
      '<label class="cm-field"><span>Message</span><textarea class="cm-body"></textarea></label>' +
      '<div class="cm-actions">' +
        '<button class="ld-btn primary" data-send="gmail">Open in Gmail</button>' +
        '<button class="ld-btn" data-send="outlook">Open in Outlook</button>' +
        '<button class="ld-btn" data-send="mail">Mail app</button>' +
      '</div>' +
      '<div class="cm-note">Your email opens ready to send from your own account. Nothing goes out until you hit send there.</div>' +
    '</div>';
  wrap.querySelector('.cm-to').value = l.email;
  wrap.querySelector('.cm-subject').value = draft.subject;
  wrap.querySelector('.cm-body').value = draft.body;
  wrap.addEventListener('click', function (e) {
    if (e.target.closest('[data-cmclose]')) { closeCompose(); return; }
    const b = e.target.closest('[data-send]');
    if (b) sendCompose(String(l._id), l.email, b.getAttribute('data-send'));
  });
  wrap.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeCompose(); } });
  document.body.appendChild(wrap);
  composePanel = wrap;
  wrap.querySelector('.cm-subject').focus();
}
function closeCompose() {
  if (composePanel) { composePanel.remove(); composePanel = null; }
}
function sendCompose(id, to, how) {
  const subject = composePanel.querySelector('.cm-subject').value;
  const body = composePanel.querySelector('.cm-body').value;
  const t = encodeURIComponent(to), s = encodeURIComponent(subject), b = encodeURIComponent(body);
  if (how === 'gmail') window.open('https://mail.google.com/mail/?view=cm&fs=1&to=' + t + '&su=' + s + '&body=' + b, '_blank', 'noopener');
  else if (how === 'outlook') window.open('https://outlook.office.com/mail/deeplink/compose?to=' + t + '&subject=' + s + '&body=' + b, '_blank', 'noopener');
  else window.location.href = 'mailto:' + to + '?subject=' + s + '&body=' + b;
  closeCompose();
  markEmailed(id);
}
async function markEmailed(id) {
  try {
    const res = await fetch(API + '/leads/' + id + '/emailed', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    const data = await res.json();
    if (!data.success) return;
    [allLeads, mapLeads].forEach(function (list) {
      (list || []).forEach(function (x) { if (String(x._id) === String(id)) x.emailedAt = data.emailedAt; });
    });
    const idx = allLeads.findIndex(function (x) { return String(x._id) === String(id); });
    const card = document.querySelector('.lead-card[data-id="' + id + '"]');
    if (card && idx >= 0) card.outerHTML = leadCardHtml(allLeads[idx], idx);
    toast('Marked as emailed');
  } catch (e) { /* the email itself still opened; the mark just did not save */ }
}

// Built only from what the lead actually gave us. Nothing is guessed.
function leadSummary(l) {
  const name = '<strong>' + esc(l.name || 'This lead') + '</strong>';
  let s;
  if (l.preview) {
    s = name + ' is a search result you haven&#39;t saved yet' + (l.address ? ', located at ' + esc(l.address) : '') + '. ';
    s += 'Google doesn&#39;t list owners or managers, so add it as a lead, then call the main line and ask for the owner or manager.';
    return s;
  }
  if (isProspect(l)) {
    s = name + ' is a business you added from lead search' + (l.address ? ', located at ' + esc(l.address) : '') + '. ';
    s += 'Google doesn&#39;t list owners or managers, so the person in charge isn&#39;t on file yet. ';
    s += l.phone ? 'Call the main line and ask for the owner or manager.'
      : (l.website ? 'Their website is the best place to find the owner.' : 'There&#39;s no contact info on file yet.');
    return s;
  }
  s = name + ' is the person behind this request. They filled out your lead page on ' + fmtDate(l.timestamp) + '.';
  s += l.message ? ' They asked about: &ldquo;' + esc(l.message) + '&rdquo;.' : ' They didn&#39;t leave a message.';
  s += ' Fastest reply: ' + (l.phone ? 'call or text ' + esc(l.phone) : (l.email ? 'email ' + esc(l.email) : 'no contact info on file')) + '.';
  return s;
}

function openLead(id) {
  const l = leadById(id);
  if (!l) return;
  closeLead(true);
  currentLeadId = String(l._id);
  const prospect = isProspect(l);
  const tel = String(l.phone || '').replace(/[^0-9+]/g, '');
  const web = safeUrl(l.website);
  const place = leadPlace(l);
  function row(key, val) {
    return '<div class="ld-row"><div class="ld-key">' + key + '</div><div class="ld-val">' + (val || '<span class="ld-missing">Not on file</span>') + '</div></div>';
  }
  const webLabel = String(l.website || '').replace(/^https?:[/][/](www[.])?/i, '').replace(/[/]$/, '');
  const pill = l.preview ? 'Search result' : (prospect ? 'Lead search' : 'Your lead page');
  const when = l.preview ? (l.detailsLoading ? 'Loading details…' : 'Not saved yet') : 'Added ' + fmtDate(l.timestamp);
  const h =
    '<div class="ld-backdrop" data-close="1"></div>' +
    '<aside class="ld-panel" role="dialog" aria-modal="true" aria-labelledby="ld-title">' +
      '<div class="ld-head">' +
        '<div class="lead-avatar ld-avatar">' + esc((l.name || '?').charAt(0).toUpperCase()) + '</div>' +
        '<div class="ld-titles"><div class="ld-title" id="ld-title">' + esc(l.name || 'Unknown') + '</div>' +
        '<div class="ld-sub"><span class="ld-pill">' + pill + '</span><span>' + when + '</span></div></div>' +
        '<button class="ld-close" data-close="1" aria-label="Close">✕</button>' +
      '</div>' +
      '<div class="ld-body">' +
        '<section><div class="ld-label">Who&#39;s in charge</div><div class="ld-summary">' + leadSummary(l) + '</div></section>' +
        '<section><div class="ld-label">Contact</div><div class="ld-rows">' +
          row('Phone', l.phone ? '<a href="tel:' + esc(tel) + '">' + esc(l.phone) + '</a>' : '') +
          row('Email', l.email ? '<a href="mailto:' + esc(l.email) + '">' + esc(l.email) + '</a>' : '') +
          (web ? row('Website', '<a href="' + esc(web) + '" target="_blank" rel="noopener">' + esc(webLabel) + '</a>') : '') +
          row(prospect ? 'Address' : 'Location', esc(place)) +
          (l.rating ? row('Rating', esc(l.rating) + '/5') : '') +
        '</div></section>' +
        '<div class="ld-actions">' +
          (l.preview
            ? '<button class="ld-btn primary" data-addp="' + esc(l.pIndex) + '">Add lead</button>' +
              (tel ? '<a class="ld-btn" href="tel:' + esc(tel) + '">Call</a>' : '<span class="ld-btn disabled">Call</span>')
            : (tel ? '<a class="ld-btn primary" href="tel:' + esc(tel) + '">Call</a>' : '<span class="ld-btn primary disabled">Call</span>') +
              (l.email ? '<button class="ld-btn" data-compose="' + esc(l._id) + '">Email</button>'
                : (web ? '<button class="ld-btn" data-find="' + esc(l._id) + '">Find email</button>' : '<span class="ld-btn disabled">Email</span>'))) +
        '</div>' +
        '<section><div class="ld-label">On the map</div><div class="ld-map-wrap"><div class="ld-map ld-map-loading">Loading map…</div>' +
        (l.preview ? '' : '<button class="ld-map-expand" data-fullmap="' + esc(l._id) + '" title="See all your leads on a full-screen map">Full map</button>') +
        '</div><div class="ld-map-note"></div></section>' +
      '</div>' +
    '</aside>';
  const wrap = document.createElement('div');
  wrap.id = 'lead-detail';
  wrap.className = 'lead-detail';
  wrap.innerHTML = h;
  wrap.addEventListener('click', function (e) {
    if (e.target.closest('[data-close]')) { closeLead(); return; }
    const f = e.target.closest('[data-find]');
    if (f) findEmailFromPanel(f);
    const fm = e.target.closest('[data-fullmap]');
    if (fm) openLeadsMap(fm.getAttribute('data-fullmap'));
    const ap = e.target.closest('[data-addp]');
    if (ap) addFromPanel(ap);
    const cp = e.target.closest('[data-compose]');
    if (cp) { const cid = cp.getAttribute('data-compose'); closeLead(true); openCompose(cid); }
  });
  document.body.appendChild(wrap);
  document.body.style.overflow = 'hidden';
  leadPanel = wrap;
  requestAnimationFrame(function () { wrap.classList.add('open'); });
  const closeBtn = wrap.querySelector('.ld-close');
  if (closeBtn) closeBtn.focus();
  showLeadMap(l);
}

function closeLead(immediate) {
  const w = leadPanel;
  leadPanel = null;
  currentLeadId = null;
  if (leadMap) { leadMap.remove(); leadMap = null; }
  document.body.style.overflow = fullMap ? 'hidden' : '';
  if (!w) return;
  w.removeAttribute('id');
  if (immediate) { w.remove(); return; }
  w.classList.remove('open');
  setTimeout(function () { w.remove(); }, 230);
}

async function findEmailFromPanel(btn) {
  const id = btn.getAttribute('data-find');
  btn.disabled = true;
  btn.textContent = 'Searching…';
  await findEmail(id);
  if (currentLeadId !== String(id)) return;
  const l = leadById(id);
  if (l && l.email) openLead(id);
  else btn.textContent = 'No email found';
}

function mapBox() { return leadPanel ? leadPanel.querySelector('.ld-map') : null; }
function mapEmpty(title, sub) {
  const box = mapBox();
  if (!box) return;
  box.className = 'ld-map ld-map-empty';
  box.innerHTML = '<div>' + title + '</div>' + (sub ? '<div class="ld-map-sub">' + sub + '</div>' : '');
}

function showLeadMap(l) {
  const g = l.geo;
  if (g && typeof g.lat === 'number' && typeof g.lng === 'number') { drawLeadMap(l, g); return; }
  if (l.preview) {
    if (l.detailsLoading) return;
    mapEmpty('No map location from Google for this business.', esc(l.address || ''));
    return;
  }
  if (!l.location && !l.address && !l.placeId) {
    mapEmpty('No location on file for this lead.', isProspect(l) ? '' : 'New leads from your page show a City/ZIP or an approximate area here.');
    return;
  }
  const id = String(l._id);
  fetch(API + '/leads/' + encodeURIComponent(id) + '/locate', { method: 'POST', headers: { Authorization: 'Bearer ' + token } })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.geo) l.geo = d.geo;
      if (currentLeadId !== id) return;
      if (d && d.geo) drawLeadMap(l, d.geo);
      else mapEmpty('We couldn&#39;t place this address on the map.', esc(l.location || l.address));
    })
    .catch(function () { if (currentLeadId === id) mapEmpty('Map unavailable right now.', 'Try again in a moment.'); });
}

function drawLeadMap(l, g) {
  const id = String(l._id);
  loadLeaflet().then(function () {
    const box = mapBox();
    if (currentLeadId !== id || !box) return;
    box.className = 'ld-map';
    box.innerHTML = '';
    const approx = g.source === 'ip';
    leadMap = L.map(box, { scrollWheelZoom: false }).setView([g.lat, g.lng], approx ? 10 : 15);
    leadMap.attributionControl.setPrefix(false);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    }).addTo(leadMap);
    if (!l.preview) leadMap.on('click', function () { openLeadsMap(id); });
    if (approx) {
      L.circle([g.lat, g.lng], { radius: 8000, color: '#00e87a', weight: 1.5, fillColor: '#00e87a', fillOpacity: 0.12 }).addTo(leadMap);
    } else {
      L.circleMarker([g.lat, g.lng], { radius: 9, color: '#080808', weight: 3, fillColor: '#00e87a', fillOpacity: 1 }).addTo(leadMap);
    }
    setTimeout(function () { if (leadMap) leadMap.invalidateSize(); }, 260);
    const note = leadPanel && leadPanel.querySelector('.ld-map-note');
    if (note) {
      const how = approx ? 'Approximate area, based on where the form was sent from'
        : (g.source === 'form' ? 'From the City/ZIP the lead entered' : 'From the address on file');
      const q = approx ? (g.lat + ',' + g.lng) : (l.address || l.location || g.label || (g.lat + ',' + g.lng));
      note.innerHTML = '<span>' + how + (g.label ? ': ' + esc(g.label) : '') + '</span>' +
        '<a target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&amp;query=' + encodeURIComponent(q) + '">Open in Google Maps</a>';
    }
  }).catch(function () { if (currentLeadId === id) mapEmpty('Map could not load.', esc(g.label || '')); });
}

function loadLeaflet() {
  if (window.L) return Promise.resolve();
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise(function (resolve, reject) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    css.integrity = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
    css.crossOrigin = '';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    s.integrity = 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=';
    s.crossOrigin = '';
    s.onload = function () { resolve(); };
    s.onerror = function () { leafletPromise = null; reject(new Error('leaflet')); };
    document.head.appendChild(s);
  });
  return leafletPromise;
}

// ── full-screen map of every saved lead ──────────────────────────────────
let fullMap = null, fmMap = null, fmCluster = null, fmMarkers = {}, mapLeads = [], fmGen = 0, clusterPromise = null, fmAutoFit = false;

function hasGeo(l) { return !!(l && l.geo && typeof l.geo.lat === 'number' && typeof l.geo.lng === 'number'); }
function isPhoneView() { return window.innerWidth <= 640; }

function loadCluster() {
  if (window.L && L.markerClusterGroup) return Promise.resolve();
  if (clusterPromise) return clusterPromise;
  clusterPromise = new Promise(function (resolve, reject) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet.markercluster@1.5.3/dist/MarkerCluster.css';
    css.integrity = 'sha256-YU3qCpj/P06tdPBJGPax0bm6Q1wltfwjsho5TR4+TYc=';
    css.crossOrigin = '';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.src = 'https://unpkg.com/leaflet.markercluster@1.5.3/dist/leaflet.markercluster.js';
    s.integrity = 'sha256-Hk4dIpcqOSb0hZjgyvFOP+cEmDXUKKNE/tT542ZbNQg=';
    s.crossOrigin = '';
    s.onload = function () { resolve(); };
    s.onerror = function () { clusterPromise = null; reject(new Error('cluster')); };
    document.head.appendChild(s);
  });
  return clusterPromise;
}

function fetchMapLeads() {
  return fetch(API + '/leads/map', { headers: { Authorization: 'Bearer ' + token } })
    .then(function (r) { if (!r.ok) throw new Error('map ' + r.status); return r.json(); })
    .then(function (d) { return Array.isArray(d.leads) ? d.leads : allLeads.slice(); })
    .catch(function () { return allLeads.slice(); });
}

// The saved-leads map now lives on the Lead Map (one map for everyone). It opens there with
// this account's saved leads switched on; a lead id zooms to that pin and opens it.
function openLeadsMap(focusId) {
  location.href = '/page/leadly-map?mine=1' + (focusId ? '&lead=' + encodeURIComponent(String(focusId)) : '');
}

function closeLeadsMap(immediate) {
  fmGen++;
  if (fmMap) { fmMap.remove(); fmMap = null; }
  fmCluster = null;
  fmMarkers = {};
  const w = fullMap;
  fullMap = null;
  document.body.style.overflow = leadPanel ? 'hidden' : '';
  if (!w) return;
  w.removeAttribute('id');
  if (immediate) { w.remove(); return; }
  w.classList.remove('open');
  setTimeout(function () { w.remove(); }, 210);
}

document.addEventListener('click', function (e) {
  const pc = e.target.closest ? e.target.closest('.prospect-card') : null;
  if (pc && !e.target.closest('a,button,input')) { openProspect(Number(pc.getAttribute('data-pi'))); return; }
  const card = e.target.closest ? e.target.closest('.lead-card') : null;
  if (!card || e.target.closest('a,button,input')) return;
  openLead(card.getAttribute('data-id'));
});
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && leadPanel) { closeLead(); return; }
  if (e.key === 'Escape' && fullMap) { closeLeadsMap(); return; }
  if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('fm-item')) { openLead(e.target.getAttribute('data-id')); return; }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('prospect-card')) {
    e.preventDefault();
    openProspect(Number(e.target.getAttribute('data-pi')));
    return;
  }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('lead-card')) {
    e.preventDefault();
    openLead(e.target.getAttribute('data-id'));
  }
});

function renderDashboard(d) {
  const leadsHtml = allLeads.length === 0
    ? \`<div class="empty"><p>No leads yet.</p><p style="color:#777;font-size:14px;margin-top:8px;line-height:1.55">Search for businesses on the right to add your first one,<br>or share your page link to capture them automatically.</p></div>\`
    : allLeads.map((l, i) => leadCardHtml(l, i)).join('');

  document.getElementById('app').innerHTML = \`
<nav>
  <a href="https://useleadly.io" class="logo">Lead<span>ly</span></a>
  <div class="nav-links">
    <a href="https://useleadly.io/#how-it-works">How it works</a>
    <a href="https://useleadly.io/#features">Features</a>
    <a href="https://useleadly.io/#pricing">Pricing</a>
    <a href="/dashboard-page" class="is-current">Dashboard</a>
  </div>
  <div class="nav-right">
    \${d.trialEndsAt ? \`<span id="trial-countdown" class="trial-countdown"></span>\` : ''}
    \${d.plan === 'free' ? \`<button class="upgrade-btn" onclick="upgrade()">Upgrade</button>\` : ''}
    <a href="\${PORTAL}" target="_blank" class="nav-btn">Manage Subscription</a>
    <button class="nav-btn" onclick="window.location.href='/integrations-page'">Integrations</button>
    <button class="logout" onclick="logout()">Sign out</button>
  </div>
</nav>
<div class="container">
  <div class="welcome">Welcome back, \${d.name}</div>
  <div class="subtitle">\${d.businessName}<span class="plan-badge">\${(d.plan||'free').toUpperCase()}</span></div>

  <div class="stats" id="stats-row"></div>

  <div class="section">
    <h3>Your lead page</h3>
    <div class="url-box" style="margin-top:16px">
      <div class="url-text">\${d.pageUrl}</div>
      <button class="btn-sm" onclick="navigator.clipboard.writeText('\${d.pageUrl}').then(()=>toast('Copied!'))">Copy link</button>
      <a class="btn-ghost" href="\${d.pageUrl}" target="_blank">Visit</a>
    </div>
  </div>

  <div class="leads-columns">
  <div class="section">
    <div class="section-header">
      <h3>Recent leads<span id="leads-total" class="leads-count-pill">\${allLeads.length} total</span></h3>
    </div>
    <div class="leads-toolbar" role="toolbar" aria-label="Lead tools">
      <div class="lt-group" role="group" aria-label="Manage leads">
        <button class="lead-tool-btn lt-primary" onclick="openAddLead()" title="Add one lead by hand">+ Add lead</button>
        <button class="lead-tool-btn" onclick="openImport()" title="Import leads from a CSV, Excel or contacts file">Import</button>
        <button class="lead-tool-btn" onclick="exportLeads()" title="Download all your leads as a CSV">Export</button>
      </div>
    </div>
    <div class="search-wrap">
      <span class="search-icon">&#128269;</span>
      <input type="text" placeholder="Filter your leads by name, email, phone..." oninput="searchLeads(this.value)" id="lead-search">
    </div>
    <div id="leads-list">\${leadsHtml}</div>
    <div class="no-results" id="no-results">No leads match your search.</div>
  </div>

  <div class="leads-right">
  <div class="section">
    <div class="section-header">
      <h3>Find new leads</h3>
      <span style="color:#555;font-size:13px">Search any business type + location</span>
    </div>
    <div class="prospect-search-wrap">
      <input type="text" id="prospect-query" placeholder="e.g. auto repair shops Dallas TX" onkeydown="if(event.key==='Enter')findLeads()">
      <button class="search-go" onclick="findLeads()">Search</button>
    </div>
    <div id="prospect-results"></div>
  </div>

  <div class="section" id="map-embed-section">
    <div class="section-header">
      <h3>Lead map</h3>
      <a class="map-embed-full" href="/page/leadly-map?mine=1" title="Open the Lead Map full screen">Full screen &#8599;</a>
    </div>
    <div class="map-embed-wrap">
      <iframe id="map-embed" title="Leadly Lead Map: your saved leads and businesses near you" loading="lazy" src="/page/leadly-map?mine=1&amp;embed=1"></iframe>
    </div>
  </div>
  </div>
  </div>

</div>\`;
}

function searchLeads(query) {
  const q = query.toLowerCase().trim();
  const cards = document.querySelectorAll('.lead-card');
  let visible = 0;
  cards.forEach((card) => {
    const l = leadById(card.getAttribute('data-id')) || {};
    const match = !q ||
      (l.name  || '').toLowerCase().includes(q) ||
      (l.email || '').toLowerCase().includes(q) ||
      (l.phone || '').toLowerCase().includes(q) ||
      (l.message || '').toLowerCase().includes(q) ||
      leadPlace(l).toLowerCase().includes(q);
    card.style.display = match ? 'flex' : 'none';
    if (match) visible++;
  });
  document.getElementById('no-results').style.display = visible === 0 && q ? 'block' : 'none';
}

async function saveWebhook() {
  const url = document.getElementById('webhook-url').value.trim();
  await fetch(API + '/settings/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ webhookUrl: url })
  });
  toast('Webhook saved!');
}

async function upgrade(plan) {
  // No specific plan passed in -> let the person choose on the pricing page
  // rather than silently picking one for them.
  if (!plan) { window.location.href = 'https://useleadly.io/#pricing'; return; }
  const res  = await fetch(API + '/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ plan })
  });
  const data = await res.json();
  if (data.url) window.location.href = data.url;
}

function logout() { localStorage.removeItem('leadly_token'); window.location.href = '/signup-page'; }

async function deleteLead(id, btn) {
  if (!id || id === 'undefined') { toast('Cannot delete — missing lead ID'); return; }
  const card = btn.closest('.lead-card');
  card.style.opacity = '0.4';
  btn.disabled = true;
  try {
    const res = await fetch(API + '/leads/' + id, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (data.success) {
      allLeads = allLeads.filter(l => String(l._id) !== String(id));
      dbLeads = dbLeads.filter(l => String(l._id) !== String(id));
      card.remove();
      toast('Lead deleted');
      // Counters track leads captured, not leads kept — deleting doesn't refund quota.
      syncLeadHeader();
    } else {
      card.style.opacity = '1';
      btn.disabled = false;
      toast('Failed to delete lead');
    }
  } catch (e) {
    card.style.opacity = '1';
    btn.disabled = false;
    toast('Failed to delete lead');
  }
}

// ── live stat cards ────────────────────────────────────────────────────────
window._stats = { total: 0, month: 0, cap: 50 };

function renderStats() {
  const st = window._stats;
  const unlimited = st.cap === 999999;
  const pct = unlimited ? 0 : Math.min(100, Math.round((st.month / st.cap) * 100));
  const warn = !unlimited && st.month / st.cap >= 0.8;
  const box = document.getElementById('stats-row');
  if (!box) return;
  box.innerHTML =
    '<div class="stat-card"><div class="stat-num">' + st.total + '</div>' +
      '<div class="stat-label">Total captured</div></div>' +
    '<div class="stat-card">' +
      '<div class="stat-num">' + (unlimited ? st.month : st.month + ' / ' + st.cap) + '</div>' +
      '<div class="stat-label">This month' + (unlimited ? '' : ' (plan limit)') + '</div>' +
      (unlimited ? '' :
        '<div class="usage-bar"><div class="usage-fill" style="width:' + pct +
        '%;background:' + (warn ? '#ffb020' : '#00e87a') + '"></div></div>') +
    '</div>' +
    '<div class="stat-card">' +
      '<div class="stat-num">' + (unlimited ? '∞' : Math.max(0, st.cap - st.month)) + '</div>' +
      '<div class="stat-label">Remaining</div>' +
    '</div>';
}

function bumpStats(delta) {
  window._stats.total = Math.max(0, window._stats.total + delta);
  window._stats.month = Math.max(0, window._stats.month + delta);
  renderStats();
}


async function findEmail(id) {
  const btn = document.getElementById('fe-' + id);
  if (btn) { btn.disabled = true; btn.textContent = 'Searching…'; }
  try {
    const res  = await fetch(API + '/leads/' + id + '/find-email', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }
    });
    const data = await res.json();
    if (data.email) {
      const lead = allLeads.find(l => String(l._id) === String(id));
      if (lead) lead.email = data.email;
      if (btn) {
        const row = document.createElement('div');
        row.className = 'lead-email';
        row.textContent = data.email;
        btn.replaceWith(row);
      }
      toast('Found ' + data.email);
    } else {
      if (btn) { btn.disabled = true; btn.textContent = 'No email found'; }
      toast(data.reason || 'No email found on their site');
    }
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = 'Find email'; }
    toast('Lookup failed');
  }
}

async function findLeads() {
  const q = document.getElementById('prospect-query').value.trim();
  if (!q) return;
  window._prospects = [];
  window._nextPageToken = null;
  window._lastQuery = q;
  const box = document.getElementById('prospect-results');
  box.innerHTML = '<div class="searching">Searching...</div>';
  await fetchProspectPage(true);
}

async function loadMoreProspects() {
  const btn = document.getElementById('load-more-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Loading...'; }
  await fetchProspectPage(false);
}

async function fetchProspectPage(isFirst) {
  const box = document.getElementById('prospect-results');
  try {
    const url = window._nextPageToken
      ? API + '/search-places?pagetoken=' + encodeURIComponent(window._nextPageToken)
      : API + '/search-places?q=' + encodeURIComponent(window._lastQuery);
    const res  = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const data = await res.json();

    if (data.placesError) {
      if (isFirst) box.innerHTML = '<div class="prospect-empty">Search unavailable right now. Try again in a moment.</div>';
      return;
    }
    const batch = data.results || [];
    if (isFirst && batch.length === 0) {
      box.innerHTML = '<div class="prospect-empty">No results found. Try a different search.</div>';
      return;
    }
    window._prospects = (window._prospects || []).concat(batch);
    window._nextPageToken = data.nextPageToken || null;
    renderProspects();
  } catch (e) {
    if (isFirst) box.innerHTML = '<div class="prospect-empty">Search failed. Try again.</div>';
    const btn = document.getElementById('load-more-btn');
    if (btn) { btn.disabled = false; btn.textContent = 'Load more'; }
  }
}

function renderProspects() {
  const box = document.getElementById('prospect-results');
  const cards = window._prospects.map((p, i) => {
    const added = !!savedLeadFor(p);
    return \`<div class="prospect-card" data-pi="\${i}" tabindex="0" title="View details">
      <div class="prospect-info">
        <div class="p-name">\${esc(p.name)}</div>
        <div class="p-addr">\${esc(p.address || '')}</div>
        \${p.phone ? \`<div class="p-phone">\${esc(p.phone)}</div>\` : ''}
        \${p.rating ? \`<div class="p-phone">Rating: \${esc(p.rating)}/5</div>\` : ''}
        <div class="p-open-hint">View details &rarr;</div>
      </div>
      <button class="add-lead-btn" id="add-\${i}" onclick="addProspect(\${i})" \${added ? 'disabled' : ''}>\${added ? 'Added' : 'Add lead'}</button>
    </div>\`;
  }).join('');

  const more = window._nextPageToken
    ? \`<button id="load-more-btn" class="load-more" onclick="loadMoreProspects()">Load more</button>\`
    : (window._prospects.length > 20 ? \`<div class="prospect-empty" style="padding:12px">That's all \${window._prospects.length} results.</div>\` : '');

  box.innerHTML = \`<div class="prospect-count">\${window._prospects.length} result\${window._prospects.length === 1 ? '' : 's'}</div>\` + cards + more;
}

async function addProspect(i) {
  const p = window._prospects[i];
  const btn = document.getElementById('add-' + i);
  btn.disabled = true; btn.textContent = 'Adding...';
  try {
    // Text Search never returns phone/website — fetch real contact details first
    let phone = p.phone || '';
    let website = '';
    let address = p.address || '';
    let lat = null, lng = null;
    if (p.placeId) {
      try {
        const dRes = await fetch(API + '/place-details?placeId=' + encodeURIComponent(p.placeId), {
          headers: { Authorization: 'Bearer ' + token }
        });
        const d = await dRes.json();
        if (d.phone) phone = d.phone;
        if (d.website) website = d.website;
        if (d.address) address = d.address;
        if (typeof d.lat === 'number' && typeof d.lng === 'number') { lat = d.lat; lng = d.lng; }
      } catch (e) { /* fall back to whatever we had */ }
    }
    const saveRes = await fetch(API + '/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({
        name: p.name,
        email: '',
        phone: phone,
        address: address,
        website: website,
        lat: lat,
        lng: lng,
        placeId: p.placeId || '',
        rating: p.rating || null,
        message: 'Added from lead search',
        businessSlug: localStorage.getItem('leadly_slug') || 'get-leadly',
        source: 'prospect_search'
      })
    });
    const saveData = await saveRes.json();
    if (!saveRes.ok || saveData.error) {
      btn.disabled = false;
      btn.textContent = 'Add lead';
      if (saveRes.status === 402) {
        toast('Monthly limit reached (' + saveData.used + '/' + saveData.cap + ') — upgrade to add more');
      } else {
        toast(saveData.error || 'Could not add lead');
      }
      return null;
    }
    btn.textContent = 'Added';
    toast('Lead added!');
    bumpStats(1);
    allLeads.unshift({ _id: saveData.id, name: p.name, email: '', phone: phone, address: address, website: website, placeId: p.placeId || '', rating: p.rating || null, searchAddress: p.address || '', message: 'Added from lead search', source: 'prospect_search', geo: saveData.geo || null, timestamp: new Date() });
    refreshLeadList();
    return saveData.id;
  } catch(e) {
    btn.disabled = false; btn.textContent = 'Add lead';
    toast('Failed to add lead');
    return null;
  }
}

// ── click a search result to see it before (or after) adding it ──────────
// No backslashes in this block: it lives inside a server-side template string.
let previewLead = null;

function savedLeadFor(p) {
  if (!p) return null;
  const street = String(p.address || '').split(',')[0].trim().toLowerCase();
  return allLeads.concat(dbLeads).find(function (l) {
    if (p.placeId && l.placeId && l.placeId === p.placeId) return true;
    if (l.name !== p.name) return false;
    if (l.address === p.address || l.searchAddress === p.address) return true;
    return !!street && String(l.address || '').toLowerCase().indexOf(street) === 0;
  }) || null;
}

function openProspect(i) {
  const p = (window._prospects || [])[i];
  if (!p) return;
  const saved = savedLeadFor(p);
  if (saved) { previewLead = null; openLead(saved._id); return; }
  const l = { _id: 'preview-' + i, pIndex: i, preview: true, source: 'prospect_search', name: p.name, address: p.address || '',
    phone: p.phone || '', website: '', rating: p.rating || null, placeId: p.placeId || '', geo: null, detailsLoading: !!p.placeId };
  if (p._details) { Object.assign(l, p._details); l.detailsLoading = false; }
  previewLead = l;
  openLead(l._id);
  if (!l.detailsLoading) return;
  fetch(API + '/place-details?placeId=' + encodeURIComponent(p.placeId), { headers: { Authorization: 'Bearer ' + token } })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      const det = {};
      if (d.phone) det.phone = d.phone;
      if (d.website) det.website = d.website;
      if (d.address) det.address = d.address;
      if (typeof d.lat === 'number' && typeof d.lng === 'number') det.geo = { lat: d.lat, lng: d.lng, source: 'address' };
      p._details = det;
      Object.assign(l, det);
    })
    .catch(function () {})
    .then(function () {
      l.detailsLoading = false;
      if (previewLead === l && currentLeadId === l._id) openLead(l._id);
    });
}

async function addFromPanel(btn) {
  const i = Number(btn.getAttribute('data-addp'));
  btn.disabled = true;
  btn.textContent = 'Adding…';
  const id = await addProspect(i);
  if (id) { previewLead = null; openLead(id); }
  else { btn.disabled = false; btn.textContent = 'Add lead'; }
}

// ── add one lead / import a file / export ────────────────────────────────
// No backslashes in this block: it lives inside a server-side template string.
const NL = String.fromCharCode(10), CR = String.fromCharCode(13), TAB = String.fromCharCode(9), QT = '"';
const IMPORT_MAX = 5000;
function closeModal() { const m = document.getElementById('ll-modal'); if (m) m.remove(); }
function openModal(html) {
  closeModal();
  const bg = document.createElement('div');
  bg.id = 'll-modal'; bg.className = 'll-modal-bg';
  bg.innerHTML = '<div class="ll-modal" role="dialog" aria-modal="true">' + html + '</div>';
  bg.addEventListener('click', function (e) { if (e.target === bg) closeModal(); });
  document.body.appendChild(bg);
}
document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });
function fieldVal(id) { const el = document.getElementById(id); return el ? el.value.trim() : ''; }
function refreshLeadList() {
  document.getElementById('leads-list').innerHTML = allLeads.map(function (l, idx) { return leadCardHtml(l, idx); }).join('');
  syncLeadHeader();
}
// Keeps the "X total" label in step with allLeads.
function syncLeadHeader() {
  const totalEl = document.getElementById('leads-total');
  if (totalEl) totalEl.textContent = allLeads.length + ' total';
}
async function reloadLeads() {
  try {
    const res = await fetch(API + '/dashboard', { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) return;
    const d = await res.json();
    allLeads = d.leads || [];
    window._stats = { total: d.leadCount ?? 0, month: d.leadsThisMonth ?? 0, cap: d.cap ?? 50 };
    renderStats();
    refreshLeadList();
    loadSavedIndex();
  } catch (e) { /* list refreshes on next load */ }
}
// The embedded Lead Map posts this after "Add lead" / "Save to my leads" so the list updates in place.
window.addEventListener('message', function (e) {
  if (e.origin !== location.origin || !e.data || e.data.type !== 'leadly:lead-saved') return;
  reloadLeads();
});
function limitMsg(d) { return 'Monthly limit reached (' + d.used + '/' + d.cap + '). Upgrade to add more'; }

function openAddLead() {
  openModal(
    '<h3>Add a lead</h3><div class="ll-sub">Saves to your leads and counts toward your monthly plan limit.</div>' +
    '<div class="ll-row"><div><label for="al-name">Name</label><input id="al-name" maxlength="120" placeholder="Jane Smith"></div>' +
    '<div><label for="al-company">Business</label><input id="al-company" maxlength="120" placeholder="Smith Roofing"></div></div>' +
    '<div class="ll-row"><div><label for="al-email">Email</label><input id="al-email" type="email" maxlength="160"></div>' +
    '<div><label for="al-phone">Phone</label><input id="al-phone" type="tel" maxlength="40"></div></div>' +
    '<label for="al-address">Address</label><input id="al-address" maxlength="200">' +
    '<div class="ll-row"><div><label for="al-location">City / ZIP</label><input id="al-location" maxlength="120"></div>' +
    '<div><label for="al-website">Website</label><input id="al-website" maxlength="200"></div></div>' +
    '<label for="al-notes">Notes</label><textarea id="al-notes" rows="3" maxlength="1000"></textarea>' +
    '<div class="ll-actions"><button class="ll-cancel" onclick="closeModal()">Cancel</button>' +
    '<button class="ll-primary" id="al-save" onclick="saveManualLead()">Save lead</button></div>'
  );
  document.getElementById('al-name').focus();
}
async function saveManualLead() {
  const lead = {
    name: fieldVal('al-name'), company: fieldVal('al-company'), email: fieldVal('al-email'),
    phone: fieldVal('al-phone'), address: fieldVal('al-address'), location: fieldVal('al-location'),
    website: fieldVal('al-website'), message: fieldVal('al-notes'), source: 'manual'
  };
  if (!lead.name && !lead.company) { toast('Add a name or a business'); return; }
  if (!lead.name) lead.name = lead.company;
  if (lead.email && !/^[^@ ]+@[^@ ]+[.][^@ ]+$/.test(lead.email)) { toast('That email address looks wrong'); return; }
  const btn = document.getElementById('al-save');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const res = await fetch(API + '/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(lead)
    });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.error) {
      btn.disabled = false; btn.textContent = 'Save lead';
      if (res.status === 402 && data.trialExpired) { closeModal(); showTrialLock(); return; }
      toast(res.status === 402 ? limitMsg(data) : (data.error || 'Could not save lead'));
      return;
    }
    closeModal();
    toast('Lead added');
    bumpStats(1);
    lead._id = data.id; lead.geo = data.geo || null; lead.timestamp = new Date();
    allLeads.unshift(lead);
    refreshLeadList();
  } catch (e) {
    btn.disabled = false; btn.textContent = 'Save lead';
    toast('Could not save lead');
  }
}

// Import: CSV / TSV, Excel (.xlsx, parsed in the browser) and contacts (.vcf)
const IMPORT_FIELDS = [['name', 'Name'], ['company', 'Business'], ['email', 'Email'], ['phone', 'Phone'],
  ['address', 'Address'], ['location', 'City / ZIP'], ['website', 'Website'], ['notes', 'Notes']];
const IMPORT_EXACT = {
  name: ['name', 'full name', 'contact', 'contact name', 'display name', 'owner', 'owner name'],
  company: ['business', 'company', 'organization', 'organisation', 'business name', 'company name', 'organization name', 'organization 1 - name'],
  email: ['email', 'e-mail', 'email address', 'e-mail address', 'email 1 - value', 'e-mail 1 - value'],
  phone: ['phone', 'phone number', 'mobile', 'mobile phone', 'cell', 'telephone', 'tel', 'phone 1 - value', 'business phone', 'work phone'],
  address: ['address', 'street', 'street address', 'address 1 - formatted', 'address 1 - street', 'business address', 'business street'],
  location: ['city', 'zip', 'zip code', 'postal code', 'city/zip', 'location', 'address 1 - city', 'business city'],
  website: ['website', 'web', 'url', 'site', 'web page', 'website 1 - value'],
  notes: ['notes', 'note', 'message', 'comments', 'description']
};
const IMPORT_KEYWORDS = [['email', ['mail']], ['phone', ['phone', 'mobile', 'cell']], ['website', ['web', 'url']],
  ['company', ['company', 'organi', 'business']], ['notes', ['note', 'comment']], ['address', ['address', 'street']],
  ['location', ['city', 'zip', 'postal']], ['name', ['name']]];
let importHeaders = null, importRows = null, xlsxPromise = null;

function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (xlsxPromise) return xlsxPromise;
  xlsxPromise = new Promise(function (resolve, reject) {
    const s = document.createElement('script');
    s.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
    s.onload = function () { window.XLSX ? resolve(window.XLSX) : reject(new Error('xlsx')); };
    s.onerror = function () { xlsxPromise = null; reject(new Error('xlsx')); };
    document.head.appendChild(s);
  });
  return xlsxPromise;
}
function detectDelim(text) {
  const first = text.split(NL)[0];
  const counts = [[',', first.split(',').length], [';', first.split(';').length], [TAB, first.split(TAB).length]];
  counts.sort(function (a, b) { return b[1] - a[1]; });
  return counts[0][0];
}
function parseCsv(text) {
  const delim = detectDelim(text);
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === QT) { if (text[i + 1] === QT) { cell += QT; i++; } else q = false; }
      else cell += ch;
    } else if (ch === QT) q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === NL || ch === CR) {
      if (ch === CR && text[i + 1] === NL) i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(function (r) { return r.some(function (c) { return c.trim() !== ''; }); });
}
function vcfVal(v) {
  const BS = String.fromCharCode(92);
  return String(v || '').split(BS + 'n').join(' ').split(BS + 'N').join(' ')
    .split(BS + ',').join(',').split(BS + ';').join(';').split(BS + BS).join(BS).trim();
}
function parseVcf(text) {
  const raw = text.split(CR).join('').split(NL);
  const lines = [];
  raw.forEach(function (l) {
    if ((l.charAt(0) === ' ' || l.charAt(0) === TAB) && lines.length) lines[lines.length - 1] += l.slice(1);
    else lines.push(l);
  });
  const out = [['Name', 'Business', 'Email', 'Phone', 'Address', 'Website', 'Notes']];
  let c = null;
  lines.forEach(function (l) {
    const up = l.trim().toUpperCase();
    if (up === 'BEGIN:VCARD') { c = {}; return; }
    if (up === 'END:VCARD') {
      if (c && (c.fn || c.n || c.org || c.email || c.tel)) out.push([c.fn || c.n || '', c.org || '', c.email || '', c.tel || '', c.adr || '', c.url || '', c.note || '']);
      c = null; return;
    }
    if (!c) return;
    const k = l.indexOf(':');
    if (k < 0) return;
    let prop = l.slice(0, k).split(';')[0].toUpperCase();
    const dot = prop.lastIndexOf('.');
    if (dot >= 0) prop = prop.slice(dot + 1);
    const v = l.slice(k + 1);
    if (prop === 'FN' && !c.fn) c.fn = vcfVal(v);
    else if (prop === 'N' && !c.n) { const p = v.split(';'); c.n = (vcfVal(p[1]) + ' ' + vcfVal(p[0])).trim(); }
    else if (prop === 'ORG' && !c.org) c.org = vcfVal(v.split(';')[0]);
    else if (prop === 'EMAIL' && !c.email) c.email = vcfVal(v);
    else if (prop === 'TEL' && !c.tel) c.tel = vcfVal(v).replace(/^tel:/i, '');
    else if (prop === 'ADR' && !c.adr) c.adr = v.split(';').map(vcfVal).filter(Boolean).join(', ');
    else if (prop === 'URL' && !c.url) c.url = vcfVal(v);
    else if (prop === 'NOTE' && !c.note) c.note = vcfVal(v);
  });
  return out;
}
function guessImportMap(headers) {
  const lc = headers.map(function (h) { return String(h).toLowerCase().trim(); });
  const map = {}, used = {};
  const first = lc.indexOf('first name'), last = lc.indexOf('last name');
  map.hasFirstLast = first >= 0;
  IMPORT_FIELDS.forEach(function (f) {
    for (let i = 0; i < lc.length; i++) {
      if (!used[i] && IMPORT_EXACT[f[0]].indexOf(lc[i]) >= 0) { map[f[0]] = i; used[i] = true; break; }
    }
  });
  if (map.name == null && first >= 0) { map.name = 'fl'; used[first] = true; if (last >= 0) used[last] = true; }
  IMPORT_KEYWORDS.forEach(function (kw) {
    if (map[kw[0]] != null) return;
    for (let i = 0; i < lc.length; i++) {
      if (!used[i] && kw[1].some(function (k) { return lc[i].indexOf(k) >= 0; })) { map[kw[0]] = i; used[i] = true; break; }
    }
  });
  return map;
}
function readImportSel() {
  const sel = {};
  IMPORT_FIELDS.forEach(function (f) { sel[f[0]] = fieldVal('imp-map-' + f[0]); });
  return sel;
}
function importLeadFromRow(r, sel) {
  const lc = importHeaders.map(function (h) { return String(h).toLowerCase().trim(); });
  const cellAt = function (i) { const v = r[i]; return v == null ? '' : String(v).trim(); };
  const o = {};
  IMPORT_FIELDS.forEach(function (f) {
    const v = sel[f[0]];
    if (v === '') o[f[0]] = '';
    else if (v === 'fl') o[f[0]] = (cellAt(lc.indexOf('first name')) + ' ' + cellAt(lc.indexOf('last name'))).trim();
    else o[f[0]] = cellAt(Number(v));
  });
  return o;
}
function importNote(msg) { return '<div class="ll-note">' + msg + '</div>'; }
function openImport() {
  importHeaders = null; importRows = null;
  openModal(
    '<h3>Import leads</h3><div class="ll-sub">Upload a CSV, Excel (.xlsx) or contacts (.vcf) file. The first row should be column headers. ' +
    'Leads you already have are skipped, up to ' + IMPORT_MAX.toLocaleString() + ' rows per file, and imported leads count toward your monthly plan limit.</div>' +
    '<label class="ll-drop" for="imp-file">Choose a file<input type="file" id="imp-file" accept=".csv,.tsv,.txt,.xlsx,.xls,.vcf,text/csv" style="display:none" onchange="readImportFile(this.files[0])"></label>' +
    '<div id="imp-step"></div>'
  );
}
async function readImportFile(file) {
  if (!file) return;
  const step = document.getElementById('imp-step');
  step.innerHTML = importNote('Reading ' + esc(file.name) + '…');
  try {
    const nameLc = file.name.toLowerCase();
    let rows;
    if (/[.]xlsx?$/.test(nameLc)) {
      const X = await loadXlsx();
      const wb = X.read(await file.arrayBuffer(), { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      rows = X.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false })
        .map(function (r) { return r.map(function (c) { return String(c == null ? '' : c); }); })
        .filter(function (r) { return r.some(function (c) { return c.trim() !== ''; }); });
    } else {
      let text = await file.text();
      if (text.charCodeAt(0) === 65279) text = text.slice(1);
      rows = (/[.]vcf$/.test(nameLc) || text.slice(0, 40).toUpperCase().indexOf('BEGIN:VCARD') >= 0) ? parseVcf(text) : parseCsv(text);
    }
    if (!rows || rows.length < 2) { step.innerHTML = importNote('No leads found in that file. The first row should be column headers, with one lead per row below it.'); return; }
    if (rows.length - 1 > IMPORT_MAX) { step.innerHTML = importNote('That file has ' + (rows.length - 1).toLocaleString() + ' rows. Split it into files of ' + IMPORT_MAX.toLocaleString() + ' or fewer.'); return; }
    importHeaders = rows[0].map(function (h) { return String(h).trim(); });
    importRows = rows.slice(1);
    renderImportMapping();
  } catch (e) {
    step.innerHTML = importNote('Could not read that file. Try saving it as a CSV and importing again.');
  }
}
function renderImportMapping() {
  const guess = guessImportMap(importHeaders);
  let h = importNote('<b>' + importRows.length.toLocaleString() + '</b> rows found. Check which column goes where:') + '<div class="ll-map">';
  IMPORT_FIELDS.forEach(function (f) {
    h += '<span>' + f[1] + '</span><select id="imp-map-' + f[0] + '" onchange="renderImportPreview()"><option value="">(skip)</option>';
    if (f[0] === 'name' && guess.hasFirstLast) h += '<option value="fl"' + (guess.name === 'fl' ? ' selected' : '') + '>First + Last name</option>';
    importHeaders.forEach(function (hd, i) {
      h += '<option value="' + i + '"' + (guess[f[0]] === i ? ' selected' : '') + '>' + esc(hd || ('Column ' + (i + 1))) + '</option>';
    });
    h += '</select>';
  });
  h += '</div><div class="ll-preview" id="imp-preview"></div><div id="imp-count"></div>' +
    '<div class="ll-actions"><button class="ll-cancel" onclick="closeModal()">Cancel</button>' +
    '<button class="ll-primary" id="imp-go" onclick="runImport()">Import</button></div>';
  document.getElementById('imp-step').innerHTML = h;
  renderImportPreview();
}
function importableLeads(sel) {
  return importRows.map(function (r) { return importLeadFromRow(r, sel); })
    .filter(function (l) { return l.name || l.company || l.email || l.phone; });
}
function renderImportPreview() {
  const sel = readImportSel();
  const leads = importableLeads(sel);
  const cols = [['name', 'Name'], ['company', 'Business'], ['email', 'Email'], ['phone', 'Phone']];
  let t = '<table><tr>' + cols.map(function (c) { return '<th>' + c[1] + '</th>'; }).join('') + '</tr>';
  leads.slice(0, 5).forEach(function (l) {
    t += '<tr>' + cols.map(function (c) { return '<td>' + esc(l[c[0]]) + '</td>'; }).join('') + '</tr>';
  });
  document.getElementById('imp-preview').innerHTML = t + '</table>';
  const skipped = importRows.length - leads.length;
  document.getElementById('imp-count').innerHTML = importNote(leads.length.toLocaleString() + ' leads ready to import' +
    (skipped ? ', ' + skipped.toLocaleString() + ' empty rows will be skipped' : '') + '. Showing the first ' + Math.min(5, leads.length) + '.');
  const go = document.getElementById('imp-go');
  if (go) go.disabled = !leads.length;
}
async function runImport() {
  const sel = readImportSel();
  if (!sel.name && !sel.company && !sel.email && !sel.phone) { toast('Match at least a name, business, email or phone column'); return; }
  const leads = importableLeads(sel);
  if (!leads.length) { toast('No leads to import'); return; }
  const btn = document.getElementById('imp-go');
  btn.disabled = true; btn.textContent = 'Importing…';
  try {
    const res = await fetch(API + '/leads/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ leads: leads })
    });
    const d = await res.json().catch(function () { return {}; });
    if (!res.ok || d.error) {
      btn.disabled = false; btn.textContent = 'Import';
      if (res.status === 402 && d.trialExpired) { closeModal(); showTrialLock(); return; }
      toast(d.error || 'Import failed');
      return;
    }
    let s = importNote('<b>' + d.imported.toLocaleString() + ' lead' + (d.imported === 1 ? '' : 's') + ' imported.</b>');
    if (d.duplicates) s += importNote(d.duplicates.toLocaleString() + ' skipped because you already have them.');
    if (d.invalid) s += importNote(d.invalid.toLocaleString() + ' skipped with no usable name, email or phone.');
    if (d.overCap) s += importNote(d.overCap.toLocaleString() + ' not imported because your monthly plan limit was reached (' +
      d.used + '/' + d.cap + '). <a href="#" onclick="closeModal();upgrade();return false" style="color:#00e87a">Upgrade</a> to add the rest.');
    document.getElementById('imp-step').innerHTML = s +
      '<div class="ll-actions"><button class="ll-primary" onclick="closeModal()">Done</button></div>';
    toast(d.imported + ' leads imported');
    reloadLeads();
  } catch (e) {
    btn.disabled = false; btn.textContent = 'Import';
    toast('Import failed. Check your connection and try again');
  }
}
async function exportLeads() {
  try {
    toast('Preparing your export…');
    const res = await fetch(API + '/leads/export', { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) { toast('Export failed'); return; }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'leadly-leads-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  } catch (e) { toast('Export failed'); }
}

init();
</script>
</body>
</html>`;
}


function generateIntegrationsPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Integrations — Leadly</title>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Inter',sans-serif;background:#080808;color:#f5f5f0;min-height:100vh}
nav{padding:16px 40px;border-bottom:1px solid rgba(255,255,255,0.08);display:flex;align-items:center;justify-content:space-between;gap:16px}
.logo{font-family:'Archivo',sans-serif;font-weight:800;font-size:22px;text-decoration:none;color:#f5f5f0}
.logo span{color:#00e87a}
.nav-right{display:flex;align-items:center;gap:10px}
.nav-btn{background:rgba(255,255,255,0.06);color:#fff;border:1px solid rgba(255,255,255,0.12);padding:8px 14px;border-radius:7px;font-weight:600;cursor:pointer;font-size:13px;text-decoration:none;display:inline-block;font-family:'Inter',sans-serif}
.back-btn{color:#888;text-decoration:none;font-size:14px;font-family:'Inter',sans-serif}
.back-btn:hover{color:#fff}
.container{max-width:700px;margin:0 auto;padding:40px 24px}
h1{font-family:'Archivo',sans-serif;font-size:28px;font-weight:800;margin-bottom:8px}
.subtitle{color:#888;font-size:15px;margin-bottom:40px}
.int-section{background:#111;border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:28px;margin-bottom:20px}
.int-header{display:flex;align-items:center;gap:14px;margin-bottom:20px}
.int-icon{width:44px;height:44px;border-radius:10px;background:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;padding:8px;box-sizing:border-box}
.int-icon img,.int-icon svg{width:100%;height:100%;object-fit:contain}
.int-title{font-family:'Archivo',sans-serif;font-size:17px;font-weight:700}
.int-desc{color:#888;font-size:13px;margin-top:2px}
.field{margin-bottom:14px}
label{display:block;font-size:13px;color:#888;margin-bottom:6px;font-weight:500}
input[type=url],input[type=text]{width:100%;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);color:#fff;padding:11px 14px;border-radius:8px;font-size:14px;outline:none;font-family:'Inter',sans-serif}
input:focus{border-color:rgba(0,232,122,0.4)}
input::placeholder{color:#555}
.save-btn{background:#00e87a;color:#000;border:none;padding:10px 20px;border-radius:8px;font-weight:700;cursor:pointer;font-size:14px;font-family:'Inter',sans-serif;margin-top:4px}
.save-btn:hover{background:#00c96a}
.how-to{background:rgba(255,255,255,0.03);border-radius:8px;padding:14px;margin-top:14px}
.how-to p{font-size:13px;color:#666;line-height:1.6}
.how-to a{color:#00e87a;text-decoration:none}
.toast{position:fixed;bottom:24px;right:24px;background:#00e87a;color:#000;padding:12px 20px;border-radius:10px;font-weight:600;font-size:14px;opacity:0;transition:opacity .3s;pointer-events:none;z-index:999}
.toast.show{opacity:1}
</style>
</head>
<body>
<nav>
  <a href="https://useleadly.io" class="logo">Lead<span>ly</span></a>
  <div class="nav-right">
    <a href="/dashboard-page" class="back-btn">← Back to dashboard</a>
  </div>
</nav>
<div class="container">
  <h1>Integrations</h1>
  <p class="subtitle">Connect Leadly to your CRM. Every new lead will be sent there automatically.</p>

  <div class="int-section">
    <div class="int-header">
      <div class="int-icon"><svg viewBox="0 0 24 24" fill="#00A1E0" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:100%"><path d="M10 6a4 4 0 0 1 7.3 1.2A3.5 3.5 0 0 1 21 10.5 3.5 3.5 0 0 1 17.5 14H7a4 4 0 0 1-.6-7.95A4 4 0 0 1 10 6z"/></svg></div>
      <div>
        <div class="int-title">Salesforce</div>
        <div class="int-desc">Send leads directly to your Salesforce CRM</div>
      </div>
    </div>
    <div class="field">
      <label>Salesforce Webhook URL</label>
      <input type="url" id="sf-webhook" placeholder="https://hooks.zapier.com/hooks/catch/…">
    </div>
    <button class="save-btn" onclick="save('salesforce', 'sf-webhook')">Save</button>
    <div class="how-to">
      <p>1. Go to <a href="https://zapier.com" target="_blank">Zapier</a> and create a new Zap<br>
      2. Set trigger to "Webhooks by Zapier" → Catch Hook<br>
      3. Set action to Salesforce → Create Lead<br>
      4. Copy the webhook URL and paste it above</p>
    </div>
  </div>

  <div class="int-section">
    <div class="int-header">
      <div class="int-icon"><img src="https://cdn.simpleicons.org/hubspot/FF7A59" alt="HubSpot"></div>
      <div>
        <div class="int-title">HubSpot</div>
        <div class="int-desc">Send leads directly to your HubSpot CRM</div>
      </div>
    </div>
    <div class="field">
      <label>HubSpot Webhook URL</label>
      <input type="url" id="hs-webhook" placeholder="https://hooks.zapier.com/hooks/catch/…">
    </div>
    <button class="save-btn" onclick="save('hubspot', 'hs-webhook')">Save</button>
    <div class="how-to">
      <p>1. Go to <a href="https://zapier.com" target="_blank">Zapier</a> and create a new Zap<br>
      2. Set trigger to "Webhooks by Zapier" → Catch Hook<br>
      3. Set action to HubSpot → Create Contact<br>
      4. Copy the webhook URL and paste it above</p>
    </div>
  </div>

  <div class="int-section">
    <div class="int-header">
      <div class="int-icon"><svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#3B82F6" d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z"/><path fill="#3B82F6" d="M13 7h-2v5.41l3.29 3.3 1.42-1.42L13 11.59z"/></svg></div>
      <div>
        <div class="int-title">GoHighLevel</div>
        <div class="int-desc">Send leads directly to your GoHighLevel account</div>
      </div>
    </div>
    <div class="field">
      <label>GoHighLevel Webhook URL</label>
      <input type="url" id="ghl-webhook" placeholder="https://hooks.zapier.com/hooks/catch/…">
    </div>
    <button class="save-btn" onclick="save('gohighlevel', 'ghl-webhook')">Save</button>
    <div class="how-to">
      <p>1. In GoHighLevel go to Settings → Integrations → Webhooks<br>
      2. Create a new webhook and copy the URL<br>
      3. Paste it above — no Zapier needed</p>
    </div>
  </div>

  <div class="int-section">
    <div class="int-header">
      <div class="int-icon"><img src="https://cdn.simpleicons.org/zapier/FF4A00" alt="Zapier"></div>
      <div>
        <div class="int-title">Zapier / Custom Webhook</div>
        <div class="int-desc">Connect to any app via Zapier or a custom webhook</div>
      </div>
    </div>
    <div class="field">
      <label>Webhook URL</label>
      <input type="url" id="custom-webhook" placeholder="https://hooks.zapier.com/hooks/catch/…">
    </div>
    <button class="save-btn" onclick="save('custom', 'custom-webhook')">Save</button>
  </div>
</div>
<div class="toast" id="toast"></div>
<script>
const API = 'https://leadly-backend-tgbl.onrender.com';
const token = localStorage.getItem('leadly_token');
if (!token) window.location.href = '/signup-page';

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2500);
}

async function save(type, inputId) {
  const url = document.getElementById(inputId).value.trim();
  if (!url) { toast('Please enter a webhook URL'); return; }
  await fetch(API + '/settings/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ webhookUrl: url, webhookType: type })
  });
  toast('Saved!');
}

// Load existing webhooks
async function loadSettings() {
  const res = await fetch(API + '/dashboard', { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 401) { window.location.href = '/signup-page'; return; }
  const d = await res.json();
  const w = d.webhooks || {};
  if (w.salesforce)  document.getElementById('sf-webhook').value = w.salesforce;
  if (w.hubspot)     document.getElementById('hs-webhook').value = w.hubspot;
  if (w.gohighlevel) document.getElementById('ghl-webhook').value = w.gohighlevel;
  if (w.custom)      document.getElementById('custom-webhook').value = w.custom;
}
loadSettings();
</script>
</body>
</html>`;
}

function generateLandingPage(biz) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${biz.businessName} | Get a Free Quote</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Segoe UI',sans-serif;background:#0a0a0a;color:#fff;min-height:100vh}
.hero{padding:60px 24px;text-align:center}
.badge{display:inline-block;background:rgba(0,232,122,0.1);color:#00e87a;padding:6px 16px;border-radius:100px;font-size:13px;margin-bottom:24px}
h1{font-size:clamp(28px,5vw,48px);font-weight:800;margin-bottom:16px}
h1 span{color:#00e87a}
.subtitle{color:#999;font-size:18px;margin-bottom:40px}
.card{max-width:480px;margin:0 auto;background:#111;border:1px solid #222;border-radius:24px;padding:40px}
.card h2{font-size:22px;font-weight:700;margin-bottom:6px}
.card p{color:#999;margin-bottom:24px;font-size:14px}
input{width:100%;background:rgba(255,255,255,0.05);border:1px solid #333;color:#fff;padding:13px 16px;border-radius:8px;font-size:15px;margin-bottom:11px;outline:none}
input:focus{border-color:rgba(0,232,122,0.4)}
input::placeholder{color:#666}
button{width:100%;background:#00e87a;color:#000;border:none;padding:15px;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer}
button:hover{background:#00c96a}
.success{display:none;text-align:center;padding:20px}
.success h3{font-size:22px;margin:12px 0 8px}
.success p{color:#999}
.footer{text-align:center;padding:24px;color:#444;font-size:13px}
.footer a{color:#00e87a;text-decoration:none}
</style>
</head>
<body>
<div class="hero">
  <div class="badge">Fast response guaranteed</div>
  <h1>${biz.businessName}<br><span>Get a Free Quote</span></h1>
  ${biz.description ? `<p class="subtitle">${biz.description}</p>` : ''}
  <div class="card">
    <h2>Request a free quote</h2>
    <p>Fill out the form and we'll get back to you within 24 hours.</p>
    <div id="leadForm">
      <input type="text" id="name" placeholder="Your name" required>
      <input type="email" id="email" placeholder="Email address" required>
      <input type="tel" id="phone" placeholder="Phone number">
      <input type="text" id="location" placeholder="City or ZIP (optional)">
      <input type="text" id="message" placeholder="What do you need help with?">
      <button onclick="submitLead()">Get My Free Quote →</button>
    </div>
    <div class="success" id="success">
      <div class="success-mark">Sent</div>
      <h3>Request Sent!</h3>
      <p>We'll be in touch within 24 hours.</p>
    </div>
  </div>
</div>
<div class="footer">Powered by <a href="https://useleadly.io">Leadly</a></div>
<script>
async function submitLead() {
  const name  = document.getElementById('name').value.trim();
  const email = document.getElementById('email').value.trim();
  if (!name || !email) { alert('Please enter your name and email.'); return; }
  await fetch('https://leadly-backend-tgbl.onrender.com/leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email,
      phone: document.getElementById('phone').value,
      message: document.getElementById('message').value,
      location: document.getElementById('location').value,
      business: '${biz.businessName}',
      businessSlug: '${biz.slug}',
      url: window.location.href
    })
  });
  document.getElementById('leadForm').style.display = 'none';
  document.getElementById('success').style.display  = 'block';
}
</script>
</body>
</html>`;
}

// ─── Plan caps ─────────────────────────────────────────────────────────────
const PLAN_CAPS = { free: 50, starter: 150, pro: 250, agency: 999999 };

// ─── Lead location (map in the lead detail panel) ─────────────────────────
const GEO_UA = "Leadly/1.0 (+https://useleadly.io)";

function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (fwd || req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
}

function isPublicIp(ip) {
  if (!ip || ip === "::1") return false;
  if (/^(10|127|0)\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return false;
  if (/^(fc|fd|fe80)/i.test(ip)) return false;
  return /^[0-9a-f:.]+$/i.test(ip);
}

async function geocodeText(q) {
  const r = await fetch("https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=" + encodeURIComponent(q), {
    headers: { "User-Agent": GEO_UA, "Accept-Language": "en" },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) return null;
  const data = await r.json();
  const hit = Array.isArray(data) ? data[0] : null;
  const lat = Number(hit?.lat), lng = Number(hit?.lon);
  if (!hit || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

async function geocodeIp(ip) {
  if (!isPublicIp(ip)) return null;
  const r = await fetch("https://ipapi.co/" + encodeURIComponent(ip) + "/json/", {
    headers: { "User-Agent": GEO_UA },
    signal: AbortSignal.timeout(4000),
  });
  if (!r.ok) return null;
  const j = await r.json();
  const lat = Number(j?.latitude), lng = Number(j?.longitude);
  if (!j || j.error || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const label = [j.city, j.region_code || j.region, j.country_code === "US" ? "" : j.country_name].filter(Boolean).join(", ");
  return { lat, lng, label };
}

// Free geocoders often miss addresses with suite/office numbers, so try:
// full address -> address without unit parts -> city/state/ZIP (approximate).
const UNIT_RE = /\b(ste|suite|unit|apt|apartment|office|ofc|fl|floor|bldg|building|rm|room|dept|po box)\b\.?\s*#?\s*\d[\w-]*|#\s*[\w-]+/gi;
function addressVariants(full) {
  const out = [];
  const add = (q, approx) => { q = q.replace(/\s+/g, " ").replace(/\s*,\s*/g, ", ").replace(/^,\s*|,\s*$/g, "").trim(); if (q && !out.some((o) => o.q === q)) out.push({ q, approx }); };
  add(full, false);
  const parts = full.split(",").map((p) => p.replace(UNIT_RE, "").trim()).filter(Boolean);
  add(parts.join(", "), false);
  if (parts.length >= 3) add(parts.slice(-3).join(", "), true);
  return out;
}

// Lead-search leads carry a Google place ID, which gives the business's exact pin.
async function placeGeo(placeId) {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key || !placeId) return null;
  const r = await fetch("https://maps.googleapis.com/maps/api/place/details/json?place_id=" + encodeURIComponent(placeId) + "&fields=geometry,formatted_address&key=" + key, {
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) return null;
  const j = await r.json();
  const lat = Number(j?.result?.geometry?.location?.lat), lng = Number(j?.result?.geometry?.location?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return { lat, lng, label: String(j.result.formatted_address || "").slice(0, 160), source: "address", approx: false };
}

// Google place ID -> City/ZIP the visitor typed -> address on file -> approximate visitor IP.
// Only coordinates and a place label are stored, never the IP itself.
async function resolveLeadGeo(lead, ip) {
  try {
    if (lead.placeId) {
      const g = await placeGeo(String(lead.placeId));
      if (g) return lead.address ? { ...g, label: String(lead.address).slice(0, 160) } : g;
    }
    if (lead.location) {
      const g = await geocodeText(String(lead.location).slice(0, 120));
      if (g) return { ...g, label: String(lead.location).slice(0, 120), source: "form", approx: false };
    }
    if (lead.address) {
      const full = String(lead.address).slice(0, 200);
      const tries = addressVariants(full);
      for (let i = 0; i < tries.length; i++) {
        if (i > 0) await new Promise((ok) => setTimeout(ok, 1100)); // Nominatim allows 1 request/sec
        const g = await geocodeText(tries[i].q);
        if (g) return { ...g, label: full.slice(0, 160), source: "address", approx: tries[i].approx };
      }
    }
    if (ip) {
      const g = await geocodeIp(ip);
      if (g) return { ...g, source: "ip", approx: true };
    }
  } catch (err) {
    console.error("Geocode error:", err.message);
  }
  return null;
}

// ─── HTTP Server ───────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;


// ── lifetime lead counters ─────────────────────────────────────────────────
// Captured counts never go down. Deleting a lead removes it from the list but
// does NOT refund monthly quota, otherwise the plan cap can be deleted around.
function monthKey(d = new Date()) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

// Older accounts predate the counters — seed them once from the leads they have.
async function ensureCounters(database, user) {
  if (user.stats && typeof user.stats.allTime === "number") return user.stats;
  const start = new Date();
  const mStart = new Date(start.getFullYear(), start.getMonth(), 1);
  const allTime    = await database.collection("leads").countDocuments({ businessSlug: user.slug });
  const monthCount = await database.collection("leads").countDocuments({
    businessSlug: user.slug, timestamp: { $gte: mStart }
  });
  const stats = { allTime, monthCount, monthKey: monthKey() };
  await database.collection("users").updateOne({ _id: user._id }, { $set: { stats } });
  console.log("Seeded counters for " + user.slug + ": " + JSON.stringify(stats));
  return stats;
}

// Returns this month's captured count, rolling over automatically.
function currentMonthCount(stats) {
  if (!stats) return 0;
  return stats.monthKey === monthKey() ? (stats.monthCount || 0) : 0;
}

// ── lead import / export helpers ───────────────────────────────────────────
const IMPORT_MAX_ROWS = 5000;
function importStr(v, max) {
  if (typeof v !== "string" && typeof v !== "number") return "";
  return String(v).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, max);
}
// One row from the dashboard importer -> a lead document (or null if unusable)
function cleanImportRow(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const lead = {
    name:     importStr(r.name, 120),
    company:  importStr(r.company, 120),
    email:    importStr(r.email, 160).toLowerCase(),
    phone:    importStr(r.phone, 40),
    address:  importStr(r.address, 200),
    location: importStr(r.location, 120),
    website:  importStr(r.website, 200),
    message:  importStr(r.notes ?? r.message, 1000),
  };
  if (lead.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(lead.email)) lead.email = "";
  if (!lead.name) lead.name = lead.company || lead.email || lead.phone;
  if (!lead.name) return null;
  if (lead.company === lead.name) lead.company = "";
  for (const k of Object.keys(lead)) if (!lead[k]) delete lead[k];
  return lead;
}
function normEmail(e) { return String(e || "").trim().toLowerCase(); }
function normPhone(p) { const d = String(p || "").replace(/\D/g, ""); return d.length >= 7 ? d.slice(-10) : ""; }
// CSV cell, with spreadsheet-formula injection blocked (phone numbers like +1 555 stay as-is)
function csvCell(v) {
  let s = v == null ? "" : (v instanceof Date ? v.toISOString() : String(v));
  if (/^[=@\t\r]/.test(s) || (/^[+\-]/.test(s) && !/^[+\-][\d\s().\-]*$/.test(s))) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Only free-plan accounts can be trial-locked. Any paid plan is exempt,
// even if a stale trialEndsAt is still sitting on the user document.
function isTrialLocked(user) {
  if (!user || user.plan !== "free") return false;
  if (!user.trialEndsAt) return false; // accounts created before this feature: never locked
  return new Date(user.trialEndsAt).getTime() < Date.now();
}

const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.writeHead(200); res.end(); return; }

  const url = req.url.split("?")[0];

  // Private app pages: keep them out of Google results.
  if (["/dashboard-page", "/onboarding-page", "/integrations-page"].includes(url)) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  }


  // ── POST /api/conversion-pixel ──────────────────────────────────────────
  // Receives tracking beacons from the signup / lead pages.
  if (req.method === "POST" && url === "/api/conversion-pixel") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on("end", async () => {
      try {
        const evt = JSON.parse(body || "{}");
        if (!evt.event) { res.writeHead(400); res.end("no event"); return; }
        const database = await getDb();
        await database.collection("events").insertOne({
          event:       String(evt.event).slice(0, 60),
          email:       (evt.email || "").toLowerCase().slice(0, 120),
          plan:        evt.plan || null,
          amount:      typeof evt.amount === "number" ? evt.amount : null,
          campaignId:  (evt.campaignId || "").slice(0, 80),
          utmSource:   (evt.utmSource || "").slice(0, 80),
          utmMedium:   (evt.utmMedium || "").slice(0, 80),
          utmCampaign: (evt.utmCampaign || "").slice(0, 80),
          url:         (evt.url || "").slice(0, 400),
          referrer:    (evt.referrer || "").slice(0, 400),
          stripePaymentId: (evt.stripePaymentId || "").slice(0, 80),
          receivedAt:  new Date()
        });
        res.writeHead(204); res.end();
      } catch (err) {
        console.error("pixel error:", err.message);
        res.writeHead(400); res.end("bad payload");
      }
    });
    return;
  }

  // ── GET /api/conversions/metrics ────────────────────────────────────────
  // Reads back what /api/conversion-pixel has collected. Requires login so
  // this data isn't world-readable.
  if (req.method === "GET" && url === "/api/conversions/metrics") {
    const tok  = req.headers.authorization?.replace("Bearer ", "");
    const user = await getUserFromToken(tok);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    try {
      const database = await getDb();
      const events   = database.collection("events");

      const daysParam = parseInt(params.get("days"), 10);
      const days  = Number.isFinite(daysParam) && daysParam > 0 ? Math.min(daysParam, 90) : 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const match = { receivedAt: { $gte: since } };

      const [byEvent, byCampaign, bySource, paidAgg, recentSignups] = await Promise.all([
        events.aggregate([
          { $match: match },
          { $group: { _id: "$event", count: { $sum: 1 } } },
          { $sort: { count: -1 } }
        ]).toArray(),
        events.aggregate([
          { $match: { ...match, campaignId: { $nin: [null, ""] } } },
          { $group: { _id: { campaignId: "$campaignId", event: "$event" }, count: { $sum: 1 } } }
        ]).toArray(),
        events.aggregate([
          { $match: { ...match, utmSource: { $nin: [null, ""] } } },
          { $group: { _id: { utmSource: "$utmSource", event: "$event" }, count: { $sum: 1 } } }
        ]).toArray(),
        events.aggregate([
          { $match: { ...match, event: "paid_conversion" } },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }
        ]).toArray(),
        events.find({ ...match, event: "signup" })
          .sort({ receivedAt: -1 }).limit(20)
          .project({ email: 1, plan: 1, utmSource: 1, utmCampaign: 1, receivedAt: 1 })
          .toArray()
      ]);

      // reshape campaign/source rows from {campaignId,event}->count into a per-campaign funnel
      const foldFunnel = (rows, keyName) => {
        const out = {};
        for (const r of rows) {
          const key = r._id[keyName];
          out[key] = out[key] || { pageViews: 0, signups: 0, paidConversions: 0 };
          if (r._id.event === "page_view")       out[key].pageViews = r.count;
          else if (r._id.event === "signup")      out[key].signups = r.count;
          else if (r._id.event === "paid_conversion") out[key].paidConversions = r.count;
        }
        return out;
      };

      const summary = { page_view: 0, signup: 0, paid_conversion: 0 };
      for (const r of byEvent) summary[r._id] = r.count;

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        rangeDays: days,
        since: since.toISOString(),
        summary,
        conversionRate: summary.page_view
          ? Number(((summary.signup / summary.page_view) * 100).toFixed(2))
          : null,
        revenue: {
          total: paidAgg[0]?.total || 0,
          count: paidAgg[0]?.count || 0
        },
        byCampaign: foldFunnel(byCampaign, "campaignId"),
        bySource:   foldFunnel(bySource, "utmSource"),
        recentSignups: recentSignups.map(e => ({
          email: e.email, plan: e.plan,
          utmSource: e.utmSource, utmCampaign: e.utmCampaign,
          at: e.receivedAt
        }))
      }));
    } catch (err) {
      console.error("metrics error:", err.message);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── POST /stripe-webhook ─────────────────────────────────────────────────
  // Stripe is the ONLY thing allowed to change a user's plan.
  if (req.method === "POST" && url === "/stripe-webhook") {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        // ---- verify signature -------------------------------------------
        if (!STRIPE_WEBHOOK_SECRET) {
          console.error("Webhook: STRIPE_WEBHOOK_SECRET not set");
          res.writeHead(500); res.end("no secret"); return;
        }
        const sigHeader = req.headers["stripe-signature"] || "";
        const parts = {};
        sigHeader.split(",").forEach(kv => {
          const i = kv.indexOf("=");
          if (i > 0) parts[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
        });
        const timestamp = parts.t;
        const provided  = parts.v1;
        if (!timestamp || !provided) {
          res.writeHead(400); res.end("bad signature header"); return;
        }
        const expected = createHmac("sha256", STRIPE_WEBHOOK_SECRET)
          .update(timestamp + "." + raw)
          .digest("hex");
        const a = Buffer.from(expected, "utf8");
        const b = Buffer.from(provided, "utf8");
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          console.error("Webhook: signature mismatch");
          res.writeHead(400); res.end("bad signature"); return;
        }
        // reject events older than 5 minutes (replay protection)
        if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
          res.writeHead(400); res.end("stale"); return;
        }

        const event    = JSON.parse(raw);
        const obj      = event.data?.object || {};
        const database = await getDb();

        const setPlan = async (query, plan, interval) => {
          if (!query) return;
          const setFields = { plan, planUpdatedAt: new Date() };
          if (interval) setFields.billingInterval = interval; // "monthly" | "yearly", display only
          const r = await database.collection("users").updateOne(query, { $set: setFields });
          console.log("Webhook " + event.type + " -> plan=" + plan +
                      (interval ? " interval=" + interval : "") +
                      " matched=" + r.matchedCount);
        };

        // find the account this event belongs to
        const emailOf = o =>
          (o.customer_email || o.customer_details?.email || o.metadata?.email || "").toLowerCase();

        if (event.type === "checkout.session.completed") {
          const plan     = obj.metadata?.plan;
          const interval = obj.metadata?.interval === "yearly" ? "yearly" : "monthly";
          const email    = emailOf(obj);
          if (plan && PLAN_CAPS[plan] && email) {
            await setPlan({ email }, plan, interval);
            // remember the stripe customer so later events can find this user
            if (obj.customer) {
              await database.collection("users").updateOne(
                { email }, { $set: { stripeCustomerId: obj.customer } }
              );
            }
          } else {
            console.error("Webhook: checkout completed but missing plan/email");
          }
        }

        else if (event.type === "customer.subscription.updated") {
          const priceId = obj.items?.data?.[0]?.price?.id;
          const plan    = obj.metadata?.plan || PLAN_BY_PRICE[priceId];
          const active  = ["active", "trialing"].includes(obj.status);
          const query   = obj.customer ? { stripeCustomerId: obj.customer } : null;
          if (query) await setPlan(query, active && plan ? plan : "free");
        }

        else if (event.type === "customer.subscription.deleted") {
          const query = obj.customer ? { stripeCustomerId: obj.customer } : null;
          if (query) await setPlan(query, "free");
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ received: true }));
      } catch (err) {
        console.error("Webhook error:", err.message);
        res.writeHead(400); res.end("error");
      }
    });
    return;
  }

  // ── GET /signup-page ────────────────────────────────────────────────────
  if (req.method === "GET" && url === "/signup-page") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(generateSignupPage());
    return;
  }

  // ── GET /onboarding-page ────────────────────────────────────────────────
  if (req.method === "GET" && url === "/onboarding-page") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(generateOnboardingPage());
    return;
  }

  // ── GET /dashboard-page ─────────────────────────────────────────────────
  if (req.method === "GET" && url === "/dashboard-page") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(generateDashboardPage());
    return;
  }


  // ── GET /integrations-page ──────────────────────────────────────────────
  if (req.method === "GET" && url === "/integrations-page") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(generateIntegrationsPage());
    return;
  }

  // ── GET /api/admin/whoami · GET /api/admin/private-map ──────────────────
  // Admin-only private layer for the lead map. 401 without a valid login,
  // 403 for any account that is not admin. Never cached by browsers or proxies.
  if (req.method === "GET" && (url === "/api/admin/whoami" || url === "/api/admin/private-map")) {
    const tok  = req.headers.authorization?.replace("Bearer ", "");
    const user = await getUserFromToken(tok);
    const noStore = { "Content-Type": "application/json", "Cache-Control": "private, no-store" };
    if (!user) { res.writeHead(401, noStore); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    // whoami answers every signed-in account (admin true/false) so regular users get no console error
    if (url === "/api/admin/whoami") { res.writeHead(200, noStore); res.end(JSON.stringify({ admin: isAdmin(user) })); return; }
    if (!isAdmin(user)) { res.writeHead(403, noStore); res.end(JSON.stringify({ error: "Forbidden" })); return; }
    try {
      const layer = await loadPrivateLayer();
      if (!layer) { res.writeHead(404, noStore); res.end(JSON.stringify({ error: "No private layer uploaded" })); return; }
      if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
        res.writeHead(200, { ...noStore, "Content-Encoding": "gzip", "Vary": "Accept-Encoding, Authorization" });
        res.end(layer.gz);
      } else {
        res.writeHead(200, noStore);
        res.end(layer.raw);
      }
    } catch (e) {
      console.error("private layer error:", e.message);
      res.writeHead(500, noStore); res.end(JSON.stringify({ error: "Could not load the private layer" }));
    }
    return;
  }

  // ── POST /api/admin/private-map/save ────────────────────────────────────
  // Admin-only: copy one private-layer contact into the admin's own saved leads.
  // Body is { key, i } (company key + contact index); every lead field is read from the
  // stored private layer, never from the browser. Exempt from the plan cap, sends no
  // "new lead" email and fires no webhooks. Duplicate = same email (or phone with no email).
  if (req.method === "POST" && url === "/api/admin/private-map/save") {
    const noStore = { "Content-Type": "application/json", "Cache-Control": "private, no-store" };
    const send = (code, obj) => { res.writeHead(code, noStore); res.end(JSON.stringify(obj)); };
    const user = await getUserFromToken(req.headers.authorization?.replace("Bearer ", ""));
    if (!user) { send(401, { error: "Unauthorized" }); req.resume(); return; }
    if (!isAdmin(user)) { send(403, { error: "Forbidden" }); req.resume(); return; }
    let body = "", tooBig = false;
    req.on("data", c => { if (tooBig) return; body += c; if (body.length > 4096) { tooBig = true; send(413, { error: "Too large" }); } });
    req.on("end", async () => {
      if (tooBig) return;
      try {
        let key = null, i = -1;
        try { const b = JSON.parse(body || "{}"); key = typeof b.key === "string" ? b.key : null; i = Number(b.i); } catch { key = null; }
        if (!key || !Number.isInteger(i) || i < 0) return send(400, { error: "Bad request" });
        const layer = await loadPrivateLayer();
        const c = layer?.byKey?.get(key);
        const p = c?.contacts?.[i];
        if (!p) return send(404, { error: "Contact not found. Reload the private layer." });
        if (p.dnc) return send(409, { error: "Marked do not contact", dnc: true });
        const database = await getDb();
        const e = normEmail(p.email), ph = normPhone(p.phone);
        const existing = await database.collection("leads")
          .find({ businessSlug: user.slug }, { projection: { email: 1, phone: 1 } }).toArray();
        const dupe = existing.some(l => e ? normEmail(l.email) === e : (ph && normPhone(l.phone) === ph));
        if (dupe) return send(200, { success: true, duplicate: true });
        const where = [c.city, c.region, c.country].filter(Boolean).join(", ");
        const role = [p.title, c.company].filter(Boolean).join(" at ");
        const lead = {
          name: String(p.name || c.company || "").slice(0, 160),
          company: String(c.company || "").slice(0, 160),
          email: String(p.email || "").slice(0, 200),
          phone: String(p.phone || "").slice(0, 60),
          website: String(c.website || "").slice(0, 300),
          address: where.slice(0, 200),
          message: ("Private map" + (role ? " · " + role : "") + (p.source ? " · " + p.source : "") +
                    (p.sent?.at ? " · emailed " + p.sent.at : "")).slice(0, 500),
          source: "private_map",
          businessSlug: user.slug,
          timestamp: new Date()
        };
        if (Number.isFinite(c.lat) && Number.isFinite(c.lon)) {
          lead.geo = { lat: c.lat, lng: c.lon, label: where.slice(0, 160), source: "private_map", approx: c.precision !== "exact" };
        }
        // Seed the counters first (older accounts lack them), or bumping only allTime below would
        // stop ensureCounters from ever seeding monthCount for this account.
        await ensureCounters(database, user);
        const r = await database.collection("leads").insertOne(lead);
        // Admin saves are exempt from the monthly cap: count all-time only, not this month.
        await database.collection("users").updateOne({ _id: user._id }, { $inc: { "stats.allTime": 1 } });
        send(200, { success: true, id: r.insertedId });
      } catch (err) {
        console.error("private save error:", err.message);
        send(500, { error: "Could not save this lead" });
      }
    });
    return;
  }

  // ── GET /page/leadly-map (public lead map) ─────────────────────────────
  // Must stay above GET /page/:slug.
  if (req.method === "GET" && (url === "/page/leadly-map" || url === "/page/leadly-map/" || url.startsWith("/page/leadly-map/"))) {
    const rest = url.replace(/^\/page\/leadly-map\/?/, "");
    let file, type, cache;
    if (rest === "") { file = "public_map.html"; type = "text/html; charset=utf-8"; cache = "public, max-age=60"; }
    else if (rest === "index.json") { file = "public-map/index.json"; type = "application/json"; cache = "public, max-age=600"; }
    else if (/^data\/[a-z0-9-]+\.json$/.test(rest)) { file = "public-map/" + rest; type = "application/json"; cache = "public, max-age=3600"; }
    if (!file) { res.writeHead(404); res.end("Not found"); return; }
    try {
      const buf = await readFile(join(APP_DIR, file));
      res.writeHead(200, { "Content-Type": type, "Cache-Control": cache });
      res.end(buf);
    } catch (e) { res.writeHead(404); res.end("Not found"); }
    return;
  }

  // ── GET /page/:slug ─────────────────────────────────────────────────────
  if (req.method === "GET" && req.url.startsWith("/page/")) {
    const slug = req.url.replace("/page/", "").split("?")[0];
    const database = await getDb();
    const biz = await database.collection("businesses").findOne({ slug });
    if (!biz) { res.writeHead(404); res.end("Page not found"); return; }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(generateLandingPage(biz));
    return;
  }

  // ── POST /signup ─────────────────────────────────────────────────────────
  if (req.method === "POST" && url === "/signup") {
    let body = ""; req.on("data", c => body += c);
    req.on("end", async () => {
      try {
        const { email, password, plan } = JSON.parse(body);
        if (!email || !password) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Email and password are required" })); return;
        }
        const name         = email.split("@")[0];
        const businessName = name;
        if (password.length < 8) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Password must be at least 8 characters" })); return;
        }
        const database  = await getDb();
        const existing  = await database.collection("users").findOne({ email: email.toLowerCase() });
        if (existing) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "An account with that email already exists" })); return;
        }
        const token    = generateToken();
        const slug     = (generateSlug(businessName) || "user") + "-" + Math.random().toString(36).slice(2, 6);
        // Plan is NEVER taken from the client — only the Stripe webhook may upgrade.
        const userPlan = "free";
        const TRIAL_DAYS = 14;
        const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
        const user     = {
          name, email: email.toLowerCase(),
          password: hashPassword(password),
          token, businessName, slug,
          plan: userPlan,
          trialEndsAt, // only meaningful while plan === "free"; paid plans ignore this entirely
          onboarded: false,
          webhooks: { salesforce: "", hubspot: "", gohighlevel: "", custom: "" },
          createdAt: new Date(),
        };
        await database.collection("users").insertOne(user);
        // Create business doc
        await database.collection("businesses").updateOne(
          { slug },
          { $setOnInsert: { businessName, slug, email: email.toLowerCase(), description: "", city: "", createdAt: new Date() } },
          { upsert: true }
        );
        // Welcome email is sent after onboarding, once the real slug exists
        // Notify admin
        fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_API_KEY}` },
          body: JSON.stringify({
            from: "Leadly <onboarding@resend.dev>",
            to: NOTIFY_EMAIL,
            subject: `New signup: ${name} (${email})`,
            html: `<p><b>${name}</b> (${email}) just signed up for Leadly.<br>Business: ${businessName}<br>Plan: ${userPlan}</p>`
          })
        }).catch(console.error);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, token, slug }));
      } catch (err) {
        console.error("Signup error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Server error. Please try again." }));
      }
    });
    return;
  }

  // ── POST /update-profile ─────────────────────────────────────────────────
  if (req.method === "POST" && url === "/update-profile") {
    let body = ""; req.on("data", c => body += c);
    req.on("end", async () => {
      try {
        const token = req.headers.authorization?.replace("Bearer ", "");
        const user  = await getUserFromToken(token);
        if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
        const { name, businessName } = JSON.parse(body);
        if (!name || !businessName) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Name and business name are required" })); return;
        }
        const database = await getDb();
        let slug = generateSlug(businessName) || "my-business";
        const clash = await database.collection("users").findOne({ slug, email: { $ne: user.email } });
        if (clash || RESERVED_SLUGS.has(slug)) slug = slug + "-" + Math.random().toString(36).slice(2, 6);

        await database.collection("users").updateOne(
          { email: user.email },
          { $set: { name, businessName, slug, onboarded: true } }
        );
        // Move business doc from temp slug to real slug
        if (user.slug !== slug) await database.collection("businesses").deleteOne({ slug: user.slug });
        await database.collection("businesses").updateOne(
          { slug },
          { $set: { businessName, slug, email: user.email },
            $setOnInsert: { description: "", city: "", createdAt: new Date() } },
          { upsert: true }
        );
        // Welcome email now that the real page link exists
        sendWelcomeEmail({ ...user, name, businessName, slug }).catch(console.error);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, slug, url: `https://useleadly.io/page/${slug}` }));
      } catch (err) {
        console.error("update-profile error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Server error" }));
      }
    });
    return;
  }

  // ── POST /login ──────────────────────────────────────────────────────────
  if (req.method === "POST" && url === "/login") {
    let body = ""; req.on("data", c => body += c);
    req.on("end", async () => {
      try {
        const { email, password } = JSON.parse(body);
        const database = await getDb();
        const user     = await database.collection("users").findOne({ email: email.toLowerCase() });
        if (!user || user.password !== hashPassword(password)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid email or password" })); return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, token: user.token, slug: user.slug, name: user.name }));
      } catch (err) {
        console.error("Login error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Server error" }));
      }
    });
    return;
  }

  // ── GET /dashboard ───────────────────────────────────────────────────────
  if (req.method === "GET" && url === "/dashboard") {
    const token   = req.headers.authorization?.replace("Bearer ", "");
    const user    = await getUserFromToken(token);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    const database = await getDb();
    const now      = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const allLeads   = await database.collection("leads").find({ businessSlug: user.slug }).sort({ timestamp: -1 }).toArray();
    const stats      = await ensureCounters(database, user);
    const cap        = PLAN_CAPS[user.plan] || 50;
    // Legacy accounts only ever had a single `webhookUrl` field — treat that as their "custom" slot
    const webhooks = user.webhooks || { salesforce: "", hubspot: "", gohighlevel: "", custom: user.webhookUrl || "" };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      name:          user.name,
      businessName:  user.businessName,
      plan:          user.plan || "free",
      onboarded:     user.onboarded !== false,
      trialEndsAt:   (user.plan === "free" && user.trialEndsAt) ? user.trialEndsAt : null,
      trialLocked:   isTrialLocked(user),
      cap,
      pageUrl:       `https://useleadly.io/page/${user.slug}`,
      webhooks:      webhooks,
      leadCount:      stats.allTime || 0,        // lifetime captured, never decreases
      leadsThisMonth: currentMonthCount(stats),  // counts against the plan cap
      storedLeads:    allLeads.length,           // how many are still in the list
      leads:         allLeads.slice(0, 20),
    }));
    return;
  }

  // ── GET /leads/map ──────────────────────────────────────────────────────
  // Every saved lead for the full-screen map (the dashboard only ships the latest 20).
  if (req.method === "GET" && url === "/leads/map") {
    const tok  = req.headers.authorization?.replace("Bearer ", "");
    const user = await getUserFromToken(tok);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    try {
      const database = await getDb();
      const leads = await database.collection("leads")
        .find({ businessSlug: user.slug }, { projection: { name: 1, email: 1, phone: 1, website: 1, address: 1, location: 1, message: 1, source: 1, placeId: 1, rating: 1, searchAddress: 1, geo: 1, geoMissAt: 1, timestamp: 1 } })
        .sort({ timestamp: -1 }).limit(2000).toArray();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ leads }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  // ── POST /leads/:id/locate ──────────────────────────────────────────────
  // Places an older lead on the map from its City/ZIP or address, then caches it.
  if (req.method === "POST" && url.startsWith("/leads/") && url.endsWith("/locate")) {
    const tok  = req.headers.authorization?.replace("Bearer ", "");
    const user = await getUserFromToken(tok);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    const leadId = url.split("/")[2];
    try {
      if (!ObjectId.isValid(leadId)) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Bad lead id" })); return; }
      const database = await getDb();
      const lead = await database.collection("leads").findOne({ _id: new ObjectId(leadId), businessSlug: user.slug });
      if (!lead) { res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Lead not found" })); return; }
      let geo = lead.geo || null;
      if (!geo) {
        geo = await resolveLeadGeo({ placeId: lead.placeId, location: lead.location, address: lead.address }, null);
        if (geo) await database.collection("leads").updateOne({ _id: lead._id }, { $set: { geo }, $unset: { geoMissAt: "" } });
        else await database.collection("leads").updateOne({ _id: lead._id }, { $set: { geoMissAt: new Date() } });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ geo }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }


  // ── POST /leads/:id/find-email ──────────────────────────────────────────
  // Best-effort: fetch the lead's website and look for a contact address.
  if (req.method === "POST" && url.startsWith("/leads/") && url.endsWith("/find-email")) {
    const tok  = req.headers.authorization?.replace("Bearer ", "");
    const user = await getUserFromToken(tok);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    const leadId = url.split("/")[2];
    try {
      const database = await getDb();
      const lead = await database.collection("leads").findOne({
        _id: new ObjectId(leadId), businessSlug: user.slug
      });
      if (!lead)          { res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Lead not found" })); return; }
      if (!lead.website)  { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ email: "", reason: "no website on file" })); return; }

      let site = String(lead.website).trim();
      if (!/^https?:\/\//i.test(site)) site = "https://" + site;
      let host = "";
      try { host = new URL(site).hostname; } catch { 
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ email: "", reason: "bad website url" })); return;
      }
      // Never let a stored URL point us at internal infrastructure
      if (/^(localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|\[|0\.)/i.test(host)) {
        res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Blocked host" })); return;
      }

      const JUNK        = /\.(png|jpe?g|gif|svg|webp|css|js|woff2?)$/i;
      const BAD_DOMAINS = /(sentry\.|wixpress|example\.com|godaddy|squarespace|schema\.org|w3\.org|yourdomain|domain\.com)/i;
      const BAD_LOCAL   = /^(no-?reply|donotreply|postmaster|abuse|webmaster)@/i;

      const grab = async (target) => {
        const ctl = new AbortController();
        const t   = setTimeout(() => ctl.abort(), 6000);
        try {
          const r = await fetch(target, {
            signal: ctl.signal,
            redirect: "follow",
            headers: { "User-Agent": "Mozilla/5.0 (compatible; LeadlyBot/1.0)" }
          });
          if (!r.ok) return "";
          const ct = r.headers.get("content-type") || "";
          if (!ct.includes("html")) return "";
          return (await r.text()).slice(0, 400000);
        } catch { return ""; }
        finally { clearTimeout(t); }
      };

      const pull = (html) => {
        const found = new Set();
        for (const m of html.matchAll(/mailto:([^"'?>\s]+)/gi)) found.add(m[1]);
        for (const m of html.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) found.add(m[0]);
        return [...found]
          .map(e => e.trim().toLowerCase().replace(/[.,;:)]+$/, ""))
          .filter(e => e.includes("@") && e.length < 80 &&
                       !JUNK.test(e) && !BAD_DOMAINS.test(e) && !BAD_LOCAL.test(e));
      };

      // homepage first, then a contact page if nothing turned up
      let emails = pull(await grab(site));
      if (emails.length === 0) {
        for (const path of ["/contact", "/contact-us", "/about"]) {
          emails = pull(await grab(site.replace(/\/$/, "") + path));
          if (emails.length) break;
        }
      }

      const bare = host.replace(/^www\./, "");
      const pref = /^(info|contact|hello|sales|office|admin|service)@/i;
      emails.sort((a, b) => {
        const ao = a.endsWith("@" + bare) ? 0 : 1, bo = b.endsWith("@" + bare) ? 0 : 1;
        if (ao !== bo) return ao - bo;
        const ap = pref.test(a) ? 0 : 1, bp = pref.test(b) ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return a.length - b.length;
      });

      const email = emails[0] || "";
      if (email) {
        await database.collection("leads").updateOne(
          { _id: new ObjectId(leadId), businessSlug: user.slug },
          { $set: { email, emailSource: "website" } }
        );
      }
      console.log("find-email " + host + " -> " + (email || "none"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ email, reason: email ? "" : "no address found on site" }));
    } catch (err) {
      console.error("find-email error:", err.message);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── POST /settings/webhook ───────────────────────────────────────────────
  if (req.method === "POST" && url === "/settings/webhook") {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const user  = await getUserFromToken(token);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    let body = ""; req.on("data", c => body += c);
    req.on("end", async () => {
      const { webhookUrl, webhookType } = JSON.parse(body);
      const validTypes = ["salesforce", "hubspot", "gohighlevel", "custom"];
      const type = validTypes.includes(webhookType) ? webhookType : "custom";
      const database = await getDb();
      await database.collection("users").updateOne({ token }, { $set: { [`webhooks.${type}`]: webhookUrl || "" } });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
    });
    return;
  }


  // ── GET /search-places ──────────────────────────────────────────────────
  if (req.method === "GET" && url === "/search-places") {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const user  = await getUserFromToken(token);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    const params = new URLSearchParams(req.url.split("?")[1] || "");
    const query  = params.get("q");
    if (!query && !params.get("pagetoken")) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "No query" })); return; }
    try {
      const apiKey = process.env.GOOGLE_PLACES_API_KEY;
      const base   = "https://maps.googleapis.com/maps/api/place/textsearch/json";
      const inToken = params.get("pagetoken");

      // ONE request per call. Page 2/3 are fetched on demand by "Load more",
      // so the first search stays fast.
      const gUrl = inToken
        ? base + "?pagetoken=" + encodeURIComponent(inToken) + "&key=" + apiKey
        : base + "?query=" + encodeURIComponent(query) + "&key=" + apiKey;

      const r    = await fetch(gUrl);
      const data = await r.json();
      console.log("Places: status=" + data.status +
                  " got=" + (data.results || []).length +
                  " nextToken=" + (data.next_page_token ? "yes" : "no") +
                  " q=" + (inToken ? "(page token)" : query));

      if (data.status && data.status !== "OK" && data.status !== "ZERO_RESULTS") {
        console.error("Places error:", data.status, data.error_message || "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results: [], nextPageToken: null, placesError: data.status }));
        return;
      }

      const results = (data.results || []).map(p => ({
        name:    p.name,
        address: p.formatted_address,
        phone:   p.formatted_phone_number || "",
        placeId: p.place_id,
        rating:  p.rating,
      }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results, nextPageToken: data.next_page_token || null }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── GET /place-details ──────────────────────────────────────────────────
  // Text Search doesn't return phone/website — fetch full details for one place
  // right before the user adds it as a lead.
  if (req.method === "GET" && url === "/place-details") {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const user  = await getUserFromToken(token);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    const params  = new URLSearchParams(req.url.split("?")[1] || "");
    const placeId = params.get("placeId");
    if (!placeId) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "No placeId" })); return; }
    try {
      const apiKey = process.env.GOOGLE_PLACES_API_KEY;
      const fields = "formatted_phone_number,international_phone_number,website,formatted_address,geometry";
      const gUrl = "https://maps.googleapis.com/maps/api/place/details/json?place_id=" + encodeURIComponent(placeId) + "&fields=" + fields + "&key=" + apiKey;
      const r = await fetch(gUrl);
      const data = await r.json();
      const p = data.result || {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        phone:   p.formatted_phone_number || p.international_phone_number || "",
        website: p.website || "",
        address: p.formatted_address || "",
        lat:     p.geometry?.location?.lat ?? null,
        lng:     p.geometry?.location?.lng ?? null,
      }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── POST /leads ──────────────────────────────────────────────────────────
  if (req.method === "POST" && url === "/leads") {
    let body = ""; req.on("data", c => body += c);
    req.on("end", async () => {
      try {
        const lead = { ...JSON.parse(body), timestamp: new Date() };
        // Never trust client-sent ids or coordinates as-is
        const sentLat = Number(lead.lat), sentLng = Number(lead.lng);
        delete lead._id; delete lead.geo; delete lead.lat; delete lead.lng;
        if (typeof lead.location === "string" && lead.location.trim()) lead.location = lead.location.trim().slice(0, 120);
        else delete lead.location;
        // If an authenticated user is saving, trust the token over the client-sent slug
        const authTok = req.headers.authorization?.replace("Bearer ", "");
        let authUser = null;
        if (authTok) {
          authUser = await getUserFromToken(authTok);
          if (authUser?.slug) lead.businessSlug = authUser.slug;
        }
        // "Add lead" on the public map is only for signed-in users saving to their own list
        const fromMap = lead.source === "public_map";
        if (fromMap && !authUser) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        // Leads added from Places search arrive with the business's real coordinates
        if (authUser && Number.isFinite(sentLat) && Number.isFinite(sentLng) &&
            Math.abs(sentLat) <= 90 && Math.abs(sentLng) <= 180 && !(sentLat === 0 && sentLng === 0)) {
          lead.geo = { lat: sentLat, lng: sentLng, label: String(lead.address || "").slice(0, 160), source: "address", approx: false };
        }
        const database = await getDb();
        // Look the owner up FIRST so we can enforce their monthly plan cap
        const owner = await database.collection("users").findOne({ slug: lead.businessSlug });
        if (owner && isTrialLocked(owner)) {
          console.log("Trial expired, blocking lead capture for " + owner.slug);
          res.writeHead(402, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Trial expired", trialExpired: true }));
          return;
        }
        if (owner) {
          const stats = await ensureCounters(database, owner);
          const cap   = PLAN_CAPS[owner.plan] || PLAN_CAPS.free;
          const used  = currentMonthCount(stats);
          if (used >= cap) {
            console.log("Cap reached for " + owner.slug + " (" + used + "/" + cap + ")");
            res.writeHead(402, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              error: "Monthly lead limit reached",
              cap, used, plan: owner.plan || "free"
            }));
            return;
          }
        }
        const insertResult = await database.collection("leads").insertOne(lead);
        if (!lead.geo) {
          // Place the lead on the map in the background so the form stays fast.
          // Order: City/ZIP they typed -> saved address -> approximate visitor IP (public form only).
          const ip = authUser ? null : clientIp(req);
          resolveLeadGeo(lead, ip).then(geo => {
            if (geo) return database.collection("leads").updateOne({ _id: insertResult.insertedId }, { $set: { geo } });
          }).catch(err => console.error("Lead geo error:", err.message));
        }
        if (owner) {
          // Count the capture. New month -> start the monthly tally at 1.
          const key   = monthKey();
          const stats = owner.stats || { allTime: 0, monthCount: 0, monthKey: key };
          const sameMonth = stats.monthKey === key;
          await database.collection("users").updateOne({ _id: owner._id }, {
            $set: {
              "stats.allTime":    (stats.allTime || 0) + 1,
              "stats.monthCount": sameMonth ? (stats.monthCount || 0) + 1 : 1,
              "stats.monthKey":   key
            }
          });
        }
        // No "new lead" email for businesses the user added from the map, or a lead
        // the owner typed in themselves (they already know about it)
        if (!fromMap && !(authUser && lead.source === "manual")) {
          const notifyTo = owner?.email || NOTIFY_EMAIL;
          sendLeadEmail(lead, notifyTo).catch(console.error);
        }
        if (owner?.webhooks) {
          Object.values(owner.webhooks).forEach(hookUrl => {
            if (hookUrl) fireWebhook(hookUrl, lead).catch(console.error);
          });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, id: insertResult.insertedId, geo: lead.geo || null }));
      } catch (err) {
        console.error("Lead error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // ── POST /leads/import ──────────────────────────────────────────────────
  // Bulk add from a CSV / Excel / contacts file parsed in the dashboard.
  // Counts against the monthly plan cap like any capture (anything over the
  // cap is reported back, not saved). Duplicates of saved leads use no quota.
  // No per-lead email or webhook: the dashboard shows one summary instead.
  if (req.method === "POST" && url === "/leads/import") {
    const tok  = req.headers.authorization?.replace("Bearer ", "");
    const user = await getUserFromToken(tok);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    let body = "", tooBig = false;
    req.on("data", c => {
      if (tooBig) return;
      body += c;
      if (body.length > 8 * 1024 * 1024) {
        tooBig = true; body = "";
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "File too large. Split it into smaller files." }));
      }
    });
    req.on("end", async () => {
      if (tooBig) return;
      try {
        let rows = null;
        try { rows = JSON.parse(body || "{}").leads; } catch { rows = null; }
        if (!Array.isArray(rows) || !rows.length) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No leads to import" }));
          return;
        }
        if (rows.length > IMPORT_MAX_ROWS) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `Up to ${IMPORT_MAX_ROWS} leads per import. Split the file and try again.` }));
          return;
        }
        if (isTrialLocked(user)) {
          res.writeHead(402, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Trial expired", trialExpired: true }));
          return;
        }
        const database = await getDb();
        const stats = await ensureCounters(database, user);
        const cap   = PLAN_CAPS[user.plan] || PLAN_CAPS.free;
        const used  = currentMonthCount(stats);
        const room  = Math.max(0, cap - used);
        const existing = await database.collection("leads")
          .find({ businessSlug: user.slug }, { projection: { email: 1, phone: 1 } }).toArray();
        const emails = new Set(), phones = new Set();
        for (const l of existing) {
          const e = normEmail(l.email), p = normPhone(l.phone);
          if (e) emails.add(e);
          if (p) phones.add(p);
        }
        const base = Date.now();
        const toInsert = [];
        let duplicates = 0, invalid = 0, overCap = 0;
        rows.forEach((r, i) => {
          const lead = cleanImportRow(r);
          if (!lead) { invalid++; return; }
          const e = normEmail(lead.email), p = normPhone(lead.phone);
          // Same email = same lead. With no email, the same phone number counts as a match.
          if (e ? emails.has(e) : (p && phones.has(p))) { duplicates++; return; }
          if (toInsert.length >= room) { overCap++; return; }
          if (e) emails.add(e);
          if (p) phones.add(p);
          lead.businessSlug = user.slug;
          lead.source = "import";
          lead.timestamp = new Date(base - i); // keeps the file's order in the newest-first list
          toInsert.push(lead);
        });
        const n = toInsert.length;
        if (n) {
          await database.collection("leads").insertMany(toInsert, { ordered: false });
          const key = monthKey();
          const update = stats.monthKey === key
            ? { $inc: { "stats.allTime": n, "stats.monthCount": n } }
            : { $inc: { "stats.allTime": n }, $set: { "stats.monthCount": n, "stats.monthKey": key } };
          await database.collection("users").updateOne({ _id: user._id }, update);
        }
        console.log(`Import for ${user.slug}: ${n} saved, ${duplicates} dupes, ${invalid} invalid, ${overCap} over cap`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          success: true, imported: n, duplicates, invalid, overCap,
          cap, used: used + n, plan: user.plan || "free"
        }));
      } catch (err) {
        console.error("Import error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Import failed" }));
      }
    });
    return;
  }

  // ── GET /leads/export ───────────────────────────────────────────────────
  // Every saved lead as a CSV (UTF-8 with BOM so Excel opens it cleanly).
  if (req.method === "GET" && url === "/leads/export") {
    const tok  = req.headers.authorization?.replace("Bearer ", "");
    const user = await getUserFromToken(tok);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    try {
      const database = await getDb();
      const leads = await database.collection("leads").find({ businessSlug: user.slug }).sort({ timestamp: -1 }).toArray();
      const cols = [["name", "Name"], ["company", "Business"], ["email", "Email"], ["phone", "Phone"], ["address", "Address"],
        ["location", "City / ZIP"], ["website", "Website"], ["message", "Notes"], ["source", "Source"], ["timestamp", "Added"]];
      const lines = [cols.map(c => c[1]).join(",")];
      for (const l of leads) lines.push(cols.map(c => csvCell(l[c[0]])).join(","));
      const day = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="leadly-leads-${day}.csv"`,
      });
      res.end("\uFEFF" + lines.join("\r\n") + "\r\n");
    } catch (err) {
      console.error("Export error:", err.message);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Export failed" }));
    }
    return;
  }

  // ── POST /leads/:id/emailed ──────────────────────────────────────────────
  // The dashboard's Email popup hands the message to the user's own mail app,
  // then calls this to mark the lead as contacted.
  if (req.method === "POST" && url.startsWith("/leads/") && url.endsWith("/emailed")) {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const user  = await getUserFromToken(token);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    const leadId = url.slice("/leads/".length, -"/emailed".length);
    try {
      if (!/^[a-f0-9]{24}$/i.test(leadId)) throw new Error("Bad lead id");
      const emailedAt = new Date();
      const database = await getDb();
      const result = await database.collection("leads").updateOne(
        { _id: new ObjectId(leadId), businessSlug: user.slug },   // own leads only
        { $set: { emailedAt }, $inc: { emailCount: 1 } }
      );
      const ok = result.matchedCount > 0;
      res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ok ? { success: true, emailedAt } : { error: "Lead not found" }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── DELETE /leads ────────────────────────────────────────────────────────
  if (req.method === "DELETE" && url.startsWith("/leads/")) {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const user  = await getUserFromToken(token);
    if (!user) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Unauthorized" })); return; }
    const leadId = url.split("/leads/")[1];
    try {
      const database = await getDb();
      const result = await database.collection("leads").deleteOne({
        _id: new ObjectId(leadId),
        businessSlug: user.slug   // scoped so users can only delete their own leads
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, deleted: result.deletedCount }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── POST /checkout ───────────────────────────────────────────────────────
  if (req.method === "POST" && url === "/checkout") {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const user  = await getUserFromToken(token);
    let body = ""; req.on("data", c => body += c);
    req.on("end", async () => {
      try {
        const { plan, interval } = JSON.parse(body);
        const trialEnd = user && user.plan === "free" ? user.trialEndsAt : null;
        const session  = await createCheckoutSession(plan, user?.email, interval === "yearly" ? "yearly" : "monthly", trialEnd);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ url: session.url }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // ── POST /register-business (legacy) ─────────────────────────────────────
  if (req.method === "POST" && url === "/register-business") {
    let body = ""; req.on("data", c => body += c);
    req.on("end", async () => {
      try {
        const biz      = JSON.parse(body);
        const slug     = generateSlug(biz.businessName);
        const database = await getDb();
        await database.collection("businesses").updateOne({ slug }, { $set: { ...biz, slug, updatedAt: new Date() } }, { upsert: true });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, url: `https://useleadly.io/page/${slug}`, slug }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // ── GET /health ──────────────────────────────────────────────────────────
  if (req.method === "GET" && url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "Leadly API" }));
    return;
  }

  res.writeHead(404); res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`Leadly API running on port ${PORT}`);
  getDb().catch(console.error); // warm up connection
  setTimeout(() => backfillLeadGeo().catch(err => console.error("Geo backfill error:", err.message)), 5000);
});

// Once per boot: pin saved leads that never got coordinates (insert-time lookups
// that failed, or leads saved before pins existed). One at a time so the free
// geocoder is never flooded; a lead that failed in the last 7 days is skipped.
async function backfillLeadGeo() {
  const database = await getDb();
  const col = database.collection("leads");
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const todo = await col.find({
    "geo.lat": { $not: { $type: "number" } },
    $and: [
      { $or: [{ placeId: { $nin: [null, ""] } }, { address: { $nin: [null, ""] } }, { location: { $nin: [null, ""] } }] },
      { $or: [{ geoMissAt: { $exists: false } }, { geoMissAt: { $lt: weekAgo } }] },
    ],
  }, { projection: { placeId: 1, address: 1, location: 1 } }).limit(300).toArray();
  let placed = 0;
  for (const l of todo) {
    const geo = await resolveLeadGeo({ placeId: l.placeId, location: l.location, address: l.address }, null);
    if (geo) { await col.updateOne({ _id: l._id }, { $set: { geo }, $unset: { geoMissAt: "" } }); placed++; }
    else await col.updateOne({ _id: l._id }, { $set: { geoMissAt: new Date() } });
    await new Promise((ok) => setTimeout(ok, 1100)); // Nominatim allows 1 request/sec
  }
  if (todo.length) console.log(`Geo backfill: pinned ${placed} of ${todo.length} unmapped leads`);
}

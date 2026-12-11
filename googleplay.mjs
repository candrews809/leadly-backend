// Google Play Billing: server-side subscription verification for the Leadly Android app.
//
// The app never decides a user's plan. It hands us a Play purchase token; we ask
// Google for the subscription's real state, check it belongs to this Leadly
// account, and only then set the plan. Renewals, cancels and expiries arrive as
// Real-Time Developer Notifications (Pub/Sub push) and are re-checked the same way.
//
// Env:
//   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON  service-account key JSON (Play Console > API access)
//   GOOGLE_PLAY_PACKAGE               defaults to io.useleadly.app
//   GOOGLE_PLAY_RTDN_SECRET           optional; if set, RTDN push URL must carry ?secret=<value>
import { createSign } from "crypto";

export const PLAY_PACKAGE = process.env.GOOGLE_PLAY_PACKAGE || "io.useleadly.app";

// Play subscription product id -> Leadly plan. Base plans inside each product:
// "monthly" and "yearly". These ids must match what is created in Play Console.
export const PLAY_PRODUCTS = { leadly_pro: "pro", leadly_agency: "agency" };

// States that still grant the plan. CANCELED means auto-renew is off but the
// paid period has not ended yet, so expiryTime decides.
const ENTITLED_STATES = new Set([
  "SUBSCRIPTION_STATE_ACTIVE",
  "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
  "SUBSCRIPTION_STATE_CANCELED",
]);

const API_BASE = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

// The id we pass to Play as obfuscatedAccountId at purchase time. Not PII.
export function playAccountIdFor(user) {
  return String(user._id);
}

// ── OAuth (service account JWT -> access token) ──────────────────────────────
let cachedToken = null;
export function _resetTokenCache() { cachedToken = null; }

export async function getAccessToken(fetchImpl = fetch, now = Date.now()) {
  if (cachedToken && cachedToken.exp - 60_000 > now) return cachedToken.token;
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON not set");
  const sa = JSON.parse(raw);
  const iat = Math.floor(now / 1000);
  const enc = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
    iss: sa.client_email, scope: SCOPE,
    aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600,
  });
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key).toString("base64url");
  const r = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: unsigned + "." + sig,
    }).toString(),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("Google token exchange failed (" + r.status + ")");
  cachedToken = { token: j.access_token, exp: now + (j.expires_in || 3600) * 1000 };
  return cachedToken.token;
}

async function play(fetchImpl, path, { method = "GET", body } = {}) {
  const token = await getAccessToken(fetchImpl);
  const r = await fetchImpl(API_BASE + encodeURIComponent(PLAY_PACKAGE) + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) {
    const err = new Error("Google Play API " + method + " failed (" + r.status + ")");
    err.status = r.status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

// ── Google Play Developer API calls ──────────────────────────────────────────
export function getSubscription(purchaseToken, fetchImpl = fetch) {
  return play(fetchImpl, "/purchases/subscriptionsv2/tokens/" + encodeURIComponent(purchaseToken));
}

// Play refunds a purchase that is not acknowledged within 3 days.
export function acknowledgeSubscription(productId, purchaseToken, fetchImpl = fetch) {
  return play(fetchImpl,
    "/purchases/subscriptions/" + encodeURIComponent(productId) +
    "/tokens/" + encodeURIComponent(purchaseToken) + ":acknowledge",
    { method: "POST", body: {} });
}

// Used on account deletion: stops future renewals.
export function cancelSubscription(purchaseToken, fetchImpl = fetch) {
  return play(fetchImpl,
    "/purchases/subscriptionsv2/tokens/" + encodeURIComponent(purchaseToken) + ":cancel",
    { method: "POST", body: { cancellationContext: { cancellationType: "USER_REQUESTED_STOP_RENEWALS" } } });
}

// ── Pure helpers (unit-tested) ───────────────────────────────────────────────
// Turn a SubscriptionPurchaseV2 into what Leadly cares about.
export function entitlement(sub, now = Date.now()) {
  const items = (sub?.lineItems || []).filter(li => PLAY_PRODUCTS[li.productId]);
  items.sort((a, b) => Date.parse(b.expiryTime || 0) - Date.parse(a.expiryTime || 0));
  const li = items[0] || null;
  const expiryMs = li?.expiryTime ? Date.parse(li.expiryTime) : 0;
  const state = sub?.subscriptionState || "SUBSCRIPTION_STATE_UNSPECIFIED";
  const basePlanId = li?.offerDetails?.basePlanId || null;
  return {
    plan: li ? PLAY_PRODUCTS[li.productId] : null,
    productId: li?.productId || null,
    basePlanId,
    interval: basePlanId && basePlanId.includes("year") ? "yearly" : "monthly",
    expiryTime: expiryMs ? new Date(expiryMs) : null,
    autoRenew: !!li?.autoRenewingPlan?.autoRenewEnabled,
    state,
    active: !!li && ENTITLED_STATES.has(state) && expiryMs > now,
    accountId: sub?.externalAccountIdentifiers?.obfuscatedExternalAccountId || null,
    linkedPurchaseToken: sub?.linkedPurchaseToken || null,
    acknowledged: sub?.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    test: !!sub?.testPurchase,
  };
}

// The $set for the users collection after a Play check.
export function userUpdateFromPlay(ent, purchaseToken, now = new Date()) {
  const googlePlay = {
    purchaseToken,
    productId: ent.productId,
    basePlanId: ent.basePlanId,
    state: ent.state,
    expiryTime: ent.expiryTime,
    autoRenew: ent.autoRenew,
    test: ent.test,
    checkedAt: now,
  };
  if (ent.active) {
    return { plan: ent.plan, billingInterval: ent.interval, billingSource: "google_play",
             planUpdatedAt: now, googlePlay };
  }
  // Lapsed: back to free and release the account so the website can bill it again.
  return { plan: "free", billingSource: null, planUpdatedAt: now, googlePlay };
}

// Who may buy in the app. A Stripe payer (or a legacy paid account with no
// billingSource) already has a plan and must never be offered a second one.
export function canBuyInApp(user) {
  if (!user) return false;
  if (user.billingSource === "google_play") return true; // upgrade/restore of their own Play sub
  return (user.plan || "free") === "free";
}

// Pub/Sub push body -> { packageName, purchaseToken, notificationType } or null.
export function parseRtdn(body) {
  try {
    const msg = typeof body === "string" ? JSON.parse(body) : body;
    const data = msg?.message?.data;
    if (!data) return null;
    const n = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    const s = n.subscriptionNotification;
    if (!s?.purchaseToken) return null; // test or one-time-product notification
    return { packageName: n.packageName, purchaseToken: s.purchaseToken, notificationType: s.notificationType };
  } catch {
    return null;
  }
}

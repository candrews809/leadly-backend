// node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "crypto";
import {
  entitlement, userUpdateFromPlay, canBuyInApp, parseRtdn, playAccountIdFor,
  getAccessToken, _resetTokenCache, getSubscription, cancelSubscription, acknowledgeSubscription,
} from "../googleplay.mjs";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const future = "2027-01-10T12:00:00Z";
const past = "2026-12-01T12:00:00Z";
const sub = (over = {}) => ({
  subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
  acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
  externalAccountIdentifiers: { obfuscatedExternalAccountId: "abc123" },
  lineItems: [{ productId: "leadly_pro", expiryTime: future,
                autoRenewingPlan: { autoRenewEnabled: true }, offerDetails: { basePlanId: "monthly" } }],
  ...over,
});

test("active pro monthly grants pro", () => {
  const e = entitlement(sub(), NOW);
  assert.equal(e.plan, "pro"); assert.equal(e.active, true);
  assert.equal(e.interval, "monthly"); assert.equal(e.accountId, "abc123");
  assert.equal(e.acknowledged, false); assert.equal(e.autoRenew, true);
});

test("yearly agency base plan", () => {
  const e = entitlement(sub({ lineItems: [{ productId: "leadly_agency", expiryTime: future, offerDetails: { basePlanId: "yearly" } }] }), NOW);
  assert.equal(e.plan, "agency"); assert.equal(e.interval, "yearly");
});

test("canceled but not yet expired still entitled", () => {
  assert.equal(entitlement(sub({ subscriptionState: "SUBSCRIPTION_STATE_CANCELED" }), NOW).active, true);
});

test("expired, on hold, paused, pending are not entitled", () => {
  for (const s of ["SUBSCRIPTION_STATE_EXPIRED", "SUBSCRIPTION_STATE_ON_HOLD", "SUBSCRIPTION_STATE_PAUSED", "SUBSCRIPTION_STATE_PENDING"]) {
    assert.equal(entitlement(sub({ subscriptionState: s }), NOW).active, false, s);
  }
});

test("active state but expiry in the past is not entitled", () => {
  const e = entitlement(sub({ lineItems: [{ productId: "leadly_pro", expiryTime: past }] }), NOW);
  assert.equal(e.active, false);
});

test("unknown product grants nothing", () => {
  const e = entitlement(sub({ lineItems: [{ productId: "someone_else", expiryTime: future }] }), NOW);
  assert.equal(e.plan, null); assert.equal(e.active, false);
});

test("update: active -> google_play plan; lapsed -> free and released", () => {
  const on = userUpdateFromPlay(entitlement(sub(), NOW), "tok");
  assert.equal(on.plan, "pro"); assert.equal(on.billingSource, "google_play");
  assert.equal(on.googlePlay.purchaseToken, "tok");
  const off = userUpdateFromPlay(entitlement(sub({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED" }), NOW), "tok");
  assert.equal(off.plan, "free"); assert.equal(off.billingSource, null);
});

test("Stripe payers cannot buy in app; free and Play users can", () => {
  assert.equal(canBuyInApp({ plan: "pro" }), false);                          // legacy Stripe payer
  assert.equal(canBuyInApp({ plan: "agency", billingSource: "stripe" }), false);
  assert.equal(canBuyInApp({ plan: "free", billingSource: "stripe" }), true); // canceled Stripe user
  assert.equal(canBuyInApp({ plan: "free" }), true);
  assert.equal(canBuyInApp({ plan: "pro", billingSource: "google_play" }), true);
  assert.equal(canBuyInApp(null), false);
});

test("RTDN parse", () => {
  const data = Buffer.from(JSON.stringify({ packageName: "io.useleadly.app",
    subscriptionNotification: { notificationType: 2, purchaseToken: "tok", subscriptionId: "leadly_pro" } })).toString("base64");
  assert.deepEqual(parseRtdn(JSON.stringify({ message: { data } })),
    { packageName: "io.useleadly.app", purchaseToken: "tok", notificationType: 2 });
  const testMsg = Buffer.from(JSON.stringify({ packageName: "io.useleadly.app", testNotification: { version: "1.0" } })).toString("base64");
  assert.equal(parseRtdn({ message: { data: testMsg } }), null);
  assert.equal(parseRtdn("not json"), null);
});

test("playAccountIdFor uses the user id string", () => {
  assert.equal(playAccountIdFor({ _id: { toString: () => "65f0aa" } }), "65f0aa");
});

test("service-account JWT is signed, exchanged, cached, and API paths are right", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({
    client_email: "svc@proj.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  _resetTokenCache();
  const calls = [];
  const fakeFetch = async (u, opts = {}) => {
    calls.push({ u, opts });
    if (u === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(opts.body).get("assertion");
      const [h, p, s] = assertion.split(".");
      const ok = createVerify("RSA-SHA256").update(h + "." + p).verify(publicKey, Buffer.from(s, "base64url"));
      assert.equal(ok, true, "JWT signature verifies");
      const claims = JSON.parse(Buffer.from(p, "base64url").toString());
      assert.equal(claims.scope, "https://www.googleapis.com/auth/androidpublisher");
      return new Response(JSON.stringify({ access_token: "AT", expires_in: 3600 }), { status: 200 });
    }
    assert.equal(opts.headers.Authorization, "Bearer AT");
    return new Response(u.includes(":") && opts.method === "POST" ? "" : JSON.stringify(sub()), { status: 200 });
  };
  const s = await getSubscription("t/ok", fakeFetch);
  assert.equal(s.subscriptionState, "SUBSCRIPTION_STATE_ACTIVE");
  await acknowledgeSubscription("leadly_pro", "t/ok", fakeFetch);
  await cancelSubscription("t/ok", fakeFetch);
  const tokenCalls = calls.filter(c => c.u.includes("oauth2")).length;
  assert.equal(tokenCalls, 1, "token is cached across calls");
  const api = calls.filter(c => !c.u.includes("oauth2")).map(c => c.u.replace("https://androidpublisher.googleapis.com/androidpublisher/v3/applications/", ""));
  assert.deepEqual(api, [
    "io.useleadly.app/purchases/subscriptionsv2/tokens/t%2Fok",
    "io.useleadly.app/purchases/subscriptions/leadly_pro/tokens/t%2Fok:acknowledge",
    "io.useleadly.app/purchases/subscriptionsv2/tokens/t%2Fok:cancel",
  ]);
  const cancelBody = JSON.parse(calls.at(-1).opts.body);
  assert.equal(cancelBody.cancellationContext.cancellationType, "USER_REQUESTED_STOP_RENEWALS");
});

test("Google API error surfaces with status", async () => {
  _resetTokenCache();
  const f = async (u) => u.includes("oauth2")
    ? new Response(JSON.stringify({ access_token: "AT" }), { status: 200 })
    : new Response("{}", { status: 410 });
  await assert.rejects(getSubscription("gone", f), e => e.status === 410);
});

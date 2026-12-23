# Pricing

Decided 2026-12-22. This replaces the old host license (30-day trial, then $25/year through Stripe).

## What is free

- **The Mothership is free to run.** No license key, trial, grace period, locked mode, or subscription. Nothing renews and nothing expires.
- **The web app (PhoneHome in a browser) is free, for good.**
- **Calls never depend on payment.** Calls, house phones, voicemail, settings, invites, push registration, export, and account deletion work the same on every Mothership.
- **Families who join pay nothing.**
- **Nothing is sold on the website.** PhoneHome's code no longer uses Stripe: checkout, webhooks, the billing portal, prices, the `OWNMS5` promo, referral codes, and referral credits were all removed.
- **Circle billing is unchanged.** An operator can track payments from relatives for hosting (Venmo, Zelle, cash). That happens off-platform; PhoneHome is not involved and takes no cut.

## Planned: one-time purchases in the apps (not built)

Nothing below exists in code yet, and the public site and the apps do not mention it.

- **Where:** only inside the iOS and Android apps, through the App Store and Google Play. Never on the website.
- **What:** native extras, such as ringing when the app is closed. Which extras are paid is not decided in code: today the push relay that makes closed iPhones ring is free for every Mothership (below).
- **Prices,** one-time, in USD. Round numbers only, never .99:
  - **$5** personal: one person.
  - **$10** family: shared through Apple Family Sharing. How the family tier is shared on Android is not decided.
  - **$5** upgrade from personal to family, so personal plus the upgrade costs the same $10 as family.
- **Tax:** in the US and Canada the stores add sales tax on top of these prices at checkout.
- The Mothership and the web app stay free, and calls never depend on these purchases.

## Push relay (free)

Closed iPhones ring through PhoneHome's push gateway. Any self-hosted Mothership can use it:

1. On first boot a Mothership creates its instance id (`phinst_` + 24 hex). It lives in `DATA_DIR/host-license.json`; the file name dates from the host license and is kept so existing Motherships keep their id. Do not delete that file: the id is also how peered Motherships know this one.
2. When a push is due, the Mothership asks control for a token: `POST /v1/push/token` with `{ "instanceId": "phinst_…" }` and nothing else. The first request registers the Mothership.
3. Control returns an Ed25519-signed token (`kind: "push"`, valid 7 days). The Mothership caches it and refreshes it an hour before expiry.
4. The gateway verifies the token with the matching public key and relays the push to Apple.

There is no license, trial, or entitlement check anywhere on this path. Older Motherships that still send a `license` field get a token the same way; the field is ignored.

What control keeps: the instance id, when it first asked for a token, and when it last asked. No IP addresses, emails, or family data are stored.

### Limits

- Control: 60 token requests per hour per client address; 3 new Motherships (instance ids it has not seen) per client address per day; 12 tokens per hour per Mothership.
- Gateway: 120 pushes per minute per Mothership (`PUSH_RATE_PER_MINUTE`).
- Instance ids must match `phinst_` + 24 lowercase hex exactly, so case variants and longer aliases do not count as new Motherships.

There is no per-Mothership secret on this path: an instance id is enough to get a token, as it was during the old 30-day trial. Someone who learns a Mothership's instance id (peered Motherships see it) can get tokens for it and use up its gateway rate limit, but cannot read pushes: payloads are end-to-end encrypted, and the gateway replaces any cleartext caller name or alert text from self-hosted tokens with generic text. A per-Mothership secret registered on first use would close that gap; it is not built.

### Keys

- Control signs with `PUSH_TOKEN_PRIVATE_KEY` (PEM) or `PUSH_TOKEN_PRIVATE_KEY_FILE`. The older names `HOST_LICENSE_PRIVATE_KEY` and `HOST_LICENSE_PRIVATE_KEY_FILE` are still read, so an existing `control.env` keeps working with the same key.
- The gateway has the matching public key built in. `PUSH_TOKEN_PUBLIC_KEY` overrides it; the older `HOST_LICENSE_PUBLIC_KEY` is still read.
- A hub with `MOTHERSHIP_INSTANCE_ID` and `MOTHERSHIP_INSTANCE_SECRET` signs its own gateway requests (HS256) instead, if whoever runs the gateway added that id and secret to the gateway's `MOTHERSHIP_INSTANCE_SECRETS`.

### Hosted-service URLs

Self-hosted Motherships reach control and the push relay via `PHONEHOME_CONTROL_URL` and `PUSH_GATEWAY_URL`. Release builds bake them into `server/dist/service-urls.json` (`server/scripts/write-service-urls.mjs`) from repository variables of the same names, so the public source never hard-codes a host. Without them a Mothership runs fine, but closed iPhones ring only while the app is open.

Env always wins over the baked file: a URL uses it, and an empty value or `off` turns that service off (privacy-minded hosts can stay fully local). A Mothership with its own `APNS_*` key pushes to Apple directly and never uses the relay. Release CI prints a warning when the repository variables are missing.

### Push payload privacy

Each app install keeps a random 32-byte root secret in the Keychain (this device only, never sent). For each Mothership it derives a separate key (HKDF-SHA256, info = Mothership origin) and registers it with that Mothership alongside the push token (`getPushKey()` plugin method). Pushes carry only the call id plus AES-256-GCM ciphertext of caller name, handle, and line ids (`server/src/pushCrypto.ts` ↔ `PhoneHomePushCrypto.swift`). The app decrypts only with the **current** Mothership's key; ciphertext from any other Mothership shows a generic caller, so a former or foreign Mothership cannot impersonate "Mom". Alert text is generic ("Incoming call", "New voicemail"). Older app builds without a key get routing ids and a generic name, never cleartext names. Android (unpublished) gets generic names until its shell decrypts.

The relay forwards only ciphertext or routing ids from self-hosted Motherships: it replaces any cleartext caller name and alert text from a control-issued (self-hosted) token with generic text. HS256 (instance-secret) traffic is unchanged.

## What was removed on 2026-12-22

- **Control plane:** Stripe checkout, webhooks, and billing portals; host-license signing, renewal delivery, and admin issue; referral codes, `OWNMS5`, and referral credits; the Stripe price, coupon, and business-profile scripts and `deploy/wire-stripe-control.sh`; and managed-Mothership provisioning (plans, organizations, subscriptions, entitlements, the provisioner webhook, `/v1/instances/:id/entitlements`, and the managed checkout pages). Provisioning could not work without Stripe: organizations were only created by Stripe webhooks, and instances only for an active Stripe subscription. Managed hosting is not offered ([`managed-mothership.md`](./managed-mothership.md)).
- **Mothership:** the trial/licensed/grace/expired states, license verification and activation, `GET /api/license`, `POST /api/license/activate`, `/api/license/check-renewal`, `/api/license/billing-portal`, the `license` field of `/api/bootstrap`, the renewal checks, and the managed-entitlement polling. Line and Pod limits now come only from `MOTHERSHIP_MAX_*` (defaults: 50 lines, no Pod cap).
- **Web app:** trial and expiry banners, the license panel and paste box, referral sharing, Manage billing, and the trial/buy links.
- **Website:** `buy.html`, `buy-success.html`, and `trial.html` now redirect to `downloads.html`; the checkout proxy (`web/storefront-functions/`) is gone, and `deploy-storefront` no longer needs a `CONTROL_ORIGIN` secret.
- **Home Assistant add-on:** the `host_license`, `host_license_enforce`, and `host_license_buy_url` options.

### Upgrading an existing install

- **Mothership:** nothing to do. Old `trialStartedAt` and `licenseBlob` fields in `host-license.json` are ignored and left in place. `HOST_LICENSE_ENFORCE`, `HOST_LICENSE_BUY_URL`, `HOST_LICENSE_PUBLIC_KEY`, and `HOST_LICENSE_BLOB` do nothing now; remove them from your env file.
- **Control plane:** keep the same signing key. The `STRIPE_*`, `HOST_LICENSE_SUCCESS_URL`/`CANCEL_URL`, `HOST_LICENSE_SPINOFF_PROMO`, `HOST_LICENSE_REFERRAL_CREDIT_CENTS`, `CHECKOUT_INVITE_TOKEN`, `PROVISIONER_WEBHOOK_*`, and `CONTROL_ADMIN_TOKEN` settings do nothing now. An existing `control.db` opens unchanged: the old billing tables (organizations, subscriptions, entitlements, mothership_instances, stripe_events, host_licenses, host_referrers, referral_redemptions) are left in place and never read. Dropping them deletes the records of earlier purchases, so export what you need first.
- **Stripe:** removing the code does not cancel anything in Stripe. Any active subscription keeps renewing until it is cancelled in the Stripe dashboard, and the old webhook endpoint now gets 404s.

## App Store and Play

The apps are free to download and have no in-app purchases yet. The iOS app still checks the App Store storefront (`purchaseLinksAllowed()` in `web/src/app.js`): outside the US the "host your own" card stays neutral and Circle billing is hidden, as before. When in-app purchases are built, they are sold only through the stores, and the website still sells nothing.

## Related

- [`self-host.md`](./self-host.md): running a Mothership
- [`managed-mothership.md`](./managed-mothership.md): running a Mothership on a VPS (managed hosting is not offered)
- [`family-mesh.md`](./family-mesh.md): invites, and peering Motherships for split households
- [`migrate-mothership.md`](./migrate-mothership.md): leave a friend's Mothership and host your own

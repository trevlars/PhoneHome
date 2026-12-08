# Host license (self-hosted Mothership)

PhoneHome’s commercial model for **operators who run their own Mothership**:

- **30-day free trial** (full features from first mothership start)
- **$25/year** signed host license after trial ($20 first year with promo **OWNMS5**)
- **Free iOS / PWA** app (no IAP for the Mothership)
- **You** run the box (HAOS add-on, Docker, or compose) — PhoneHome does not host family databases
- The license pays for the shared **push relay** (closed iPhones ring) and support. It never gates calling: no state blocks calls, house phones, settings, invites, export, or account deletion.

Optional Circle billing (siblings → operator) stays off Stripe; PhoneHome takes no cut.

## Vs Tin Can, watches, and locked phones

PhoneHome is the **home phone reborn** on hardware you already choose — not a proprietary kid gadget with a monthly meter.

| | PhoneHome | Tin Can | Gabb / TickTalk / Gizmo-class |
| --- | --- | --- | --- |
| Kid endpoint | Softphone free, or ~$40 HT801 + any RJ11 analog (vintage, thrift, cordless) | ~$135 proprietary Wi‑Fi Can | ~$130–$180 brand watch / locked phone |
| Network fee | **$25/year** host license for the whole family mesh ($20 yr-1 with OWNMS5) | Can↔Can free; Party Line **$9.99/mo** (~$100–$120/yr) for regular numbers | Often **$10–$25+/mo** per device |
| Who hosts | Your HAOS / NAS / PC | Tin Can cloud | Carrier + brand cloud |
| Lock-in | None — any analog + ATA or softphone | Must use Tin Can handset | Brand device + often brand SIM |
| Outside PSTN / bundled 911 | Not Stage 1 — private mesh; HT801 e911 needs BYO trunk | Party Line / their stack | Carrier 911 on the wearable |

**Year-1 analog kid path ≈ $75–$105** (ATA + thrift/vintage handset + first license year at list), then ~$25/yr software. Softphone-only households skip the kit. With OWNMS5, year one is $5 less.

**Tin Can year-1** for calling regular phones is often ~$235–$255 (device + Party Line). Two kids = two Cans; PhoneHome stays one license.

Market the **full stack and the freedom**, not “just $25.” Link storefront compare: `/compare.html`.

## Trial → pay → renew

1. Download trial from the site (`/trial`) or HAOS trial add-on.
2. Clock starts on **first mothership start** (30 days).
3. Buy at `/buy` (Stripe Checkout, $25/year, auto-renews) → paste the signed license once in Parent → Mothership or the HA options.
4. License states (`server/src/hostLicense.ts`): `trial` → `licensed` → `grace` (30 days after expiry) → `expired`. **Informational only** — there is no locked mode. Calls, analog phones, voicemail, settings, invites, push registration, migrate/export, and account deletion work in every state.
5. What lapses: the **push relay**. Control issues relay tokens only while the trial (30 days from the instance's first relay request) or license (expiry + 30-day grace) covers it. Without a token, apps ring only while open.
6. Renewals: Stripe `invoice.paid` → control signs a new license. The Mothership fetches it from `POST /v1/host-license/latest` when within 30 days of expiry, in grace, or expired (at most daily), and when the operator taps **Check for a renewed license now**.
7. Cancel: operator taps **Manage billing / cancel** (Parent → Mothership) → Mothership asks control for a Stripe customer-portal link (`POST /v1/host-license/portal`, authorized by the Mothership's own signed license).
8. License state and billing UI are **host-only** (`/api/license*` return 403 to other family members; `/api/health` carries no license data). Kids and grandparents never see billing messages.

The verification public key is built into the server (`DEFAULT_HOST_LICENSE_PUBLIC_KEY`), so paid activation works in every package; `HOST_LICENSE_PUBLIC_KEY` overrides it for key rotation. Wildcard (`*`) licenses are rejected everywhere. `HOST_LICENSE_ENFORCE=0` only hides license prompts (lab).

Proprietary. A host license is permission to run one Mothership after the trial (honor system: nothing is switched off). It is not a license to the source. The license funds the push relay, installers, updates (published for everyone), and support.

### Hosted-service URLs

Self-hosted Motherships reach control and the push relay via `PHONEHOME_CONTROL_URL` and `PUSH_GATEWAY_URL`. Release builds bake them into `server/dist/service-urls.json` (`server/scripts/write-service-urls.mjs`) from repository variables of the same names, so the public source never hard-codes a host. Env always overrides the baked file. Without them a Mothership runs fine, but closed iPhones ring only while the app is open and renewals must be pasted.

Env always wins over the baked file: a URL uses it, and an empty value or `off` turns that service off (privacy-minded hosts can stay fully local). A Mothership with its own `APNS_*` key pushes to Apple directly and never uses the relay. Release CI prints a warning when the repository variables are missing.

### Push payload privacy

Each app install keeps a random 32-byte root secret in the Keychain (this device only, never sent). For each Mothership it derives a separate key (HKDF-SHA256, info = Mothership origin) and registers it with that Mothership alongside the push token (`getPushKey()` plugin method). Pushes carry only the call id plus AES-256-GCM ciphertext of caller name, handle, and line ids (`server/src/pushCrypto.ts` ↔ `PhoneHomePushCrypto.swift`). The app decrypts only with the **current** Mothership's key; ciphertext from any other Mothership shows a generic caller, so a former or foreign Mothership cannot impersonate "Mom". Alert text is generic ("Incoming call", "New voicemail"). Older app builds without a key get routing ids and a generic name, never cleartext names. Android (unpublished) gets generic names until its shell decrypts.

The relay forwards only ciphertext or routing ids from self-hosted Motherships: it replaces any cleartext caller name and alert text from a control-issued (self-hosted) token with generic text. Managed (HS256) traffic is unchanged.

### Abuse limits

- Control acts for the **payer of the presented license only**: renewals and the billing portal are looked up from the exact license blob the Mothership presents, never "any license for this instance id" (anyone can buy a license for an instance id they learn).
- Instance ids must match `phinst_` + 24 lowercase hex exactly.
- New relay trials (instance ids control has never seen, presented without a license) are limited to 3 per client per day; all Mothership endpoints share a 60/hour per-client limit.
- The license first-run window (before anyone has signed in) is recorded as claimed once any session exists, so it cannot reopen after every session is logged out.

## Spinoff promo + host referral

- **Guest:** promo **`OWNMS5`** — $5 off once (first year **$20** from $25 list). Applied automatically when checkout sends `source=spinoff` or a valid `ref`, or when the buyer enters the code. Create with `control/scripts/create-host-license-coupon.mjs`.
- **Referrer:** each paid host gets a shareable code (in signed license `ref` claim + buy-success page + operator Parent panel). When someone completes host-license checkout with that `ref`, control credits the referrer’s Stripe customer balance by **$3** (`HOST_LICENSE_REFERRAL_CREDIT_CENTS=300`) toward the next invoice. No self-referral; one credit per referred instance.
- Checkout body: `{ email, instanceId, promoCode?, referralCode?, source? }`.
- Product metadata: `GET /v1/host-license/product` includes `spinoff_promo`, `spinoff_first_year_usd`, `referral_credit_usd`.
- Lookup: `GET /v1/host-license/referral?instanceId=` or `?code=`.

In-app: **Parent → Start your own Mothership** (all parents); operators also see **Your referral code** under Parent → Mothership (from signed license `ref`, or `GET /v1/host-license/referral?instanceId=` for licenses issued before referral codes). Ops: `POST /v1/admin/host-license/backfill-referrals` creates missing codes. Details: [`migrate-mothership.md`](./migrate-mothership.md).

## App Store

The iOS app stays free. License status appears only for the Mothership operator. Purchase and billing links in the iOS app appear only on the US storefront (`purchaseLinksAllowed()`); elsewhere the operator sees status text and is told to use a web browser. Do not sell the host license via IAP inside the app (free companion / external server pattern, guideline 3.1.3(f)).

## One license per mothership

A license is bound to one mothership instance id (generated on first boot). Moving to new hardware: re-issue or transfer via support policy (document: one active instance per subscription).

## Stripe (control plane)

- Price: `STRIPE_PRICE_HOST_ANNUAL` ($25/year)
- Signing: `HOST_LICENSE_PRIVATE_KEY` on control; motherships verify with the built-in public key (or `HOST_LICENSE_PUBLIC_KEY`)
- Checkout: `POST /v1/host-license/checkout` `{ email, instanceId, promoCode?, referralCode?, source? }`
- Success page can fetch `GET /v1/host-license/session/:sessionId` for the blob (+ `referral_code`)
- Renewal (`invoice.paid` after the first year) issues a new signed blob extending `expires_at`; Motherships pull it via `POST /v1/host-license/latest` `{ instanceId, license }`
- Push relay tokens: `POST /v1/push/token` `{ instanceId, license? }` → Ed25519 token (`kind: "push"`, ≤7 days, capped at the entitlement end); 402 `push_not_entitled` when trial/license no longer covers push. Gateway verifies with the same public key (`PUSH_TOKEN_PUBLIC_KEY` override)
- Self-serve billing: `POST /v1/host-license/portal` `{ instanceId, license, returnUrl? }` → Stripe customer portal. Optional `STRIPE_HOST_PORTAL_CONFIGURATION`; otherwise Stripe's default portal configuration must allow cancellation
- Checkout shows an auto-renewal disclosure next to the pay button (`custom_text.submit`)
- Env: `HOST_LICENSE_SPINOFF_PROMO=OWNMS5`, `HOST_LICENSE_REFERRAL_CREDIT_CENTS=300`

Storefront pages in-repo: `web/src/trial.html`, `buy.html`, `downloads.html`, `buy-success.html`, `terms.html`, `refund.html` (also mirrored under `web/storefront-pages/` for Cloudflare Pages). Production alias `phonehome.pages.dev` tracks the Pages **`main`** branch.

The checked-in pages contain placeholders on purpose: `support@example.com`, and no control-plane address. `buy.html` and `buy-success.html` call the same-origin proxy in `web/storefront-functions/` (a Pages Function), which forwards only checkout and the license lookup to the `CONTROL_ORIGIN` secret. Deploy with the script, not raw `wrangler pages deploy`. A raw deploy publishes the placeholders and skips the proxy, which breaks checkout.

```bash
wrangler pages secret put CONTROL_ORIGIN --project-name phonehome   # once; e.g. https://control.your-domain:8443
echo 'SUPPORT_EMAIL=you@your-domain' >> deploy/storefront.local.env  # gitignored
npm run deploy:storefront                                           # production
npm run deploy:storefront -- --branch preview-x                     # preview URL only
```

The script refuses to upload while any placeholder remains or, for production, while `CONTROL_ORIGIN` is unset.

## HAOS

Add-on under [`haos/phonehome/`](../haos/phonehome/) — paste license in add-on options (`host_license`). Analog networking caveats are documented there.

## Related

- [`managed-mothership.md`](./managed-mothership.md) — optional managed-VPS path (not the primary SKU)
- [`family-mesh.md`](./family-mesh.md) — invites; mothership peering for split households
- [`migrate-mothership.md`](./migrate-mothership.md) — leave a friend’s mothership and host your own

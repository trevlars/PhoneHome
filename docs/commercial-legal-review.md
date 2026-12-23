# Commercial legal review gate

This is an engineering checklist, not legal advice. Nothing is sold on the
website: the Mothership and the web app are free, managed hosting is not
offered, and the planned one-time extras would be sold only through the App
Store and Google Play ([`pricing.md`](./pricing.md)). Counsel still needs to
approve the customer-facing documents and the child-privacy flow, and must review
the in-app purchase terms before any are sold.

## Required documents

- Terms of Service for the free Mothership and the apps
- Privacy Policy covering PhoneHome's push relay and control plane
- COPPA parental notice/consent and deletion process
- Data Processing Addendum where applicable
- Acceptable Use Policy
- In-app purchase terms (when built): what is sold, Family Sharing, refunds through the stores
- Handling of host licenses sold before 2026-12-22 (records kept; questions go to support)
- Security and incident-notification commitments
- Operator/PhoneHome support responsibility split

## Required statements

- The Mothership and the web app are free; calls never depend on payment.
- Circle payments are directly between an operator and relatives. PhoneHome
  does not process them or take a percentage.
- PhoneHome Stage 1 does not connect to PSTN and cannot place 911 or other
  emergency calls. It is not a replacement for emergency-capable telephone
  service.
- Parents/guardians create and control child accounts and approved contacts.
- No call recording, transcription, advertising, or call-content analytics.
- What the Mothership operator can access versus what central PhoneHome services
  can access.
- Retention, export, deletion, backup expiry, and account cancellation timing.

## App Store review alignment

Counsel-approved language must remain consistent with App Store review notes,
privacy nutrition labels, `privacy.html`, and the actual data flow:

- Mothership: family accounts, contacts, call metadata, voicemail, device tokens.
- Push gateway: transient device token and minimal wake metadata.
- Control plane: Mothership instance id and first/last push-token time. Older
  databases also keep the records of host licenses sold before 2026-12-22
  (billing email, Stripe customer/subscription ids, license expiry).
- Apple (and, for future in-app purchases, Google) receive only the data
  required for their services.

Do not sell in-app extras or describe these documents as approved until the
reviewer and approval date are recorded here.

## Draft customer pages (engineering)

Storefront drafts pending counsel approval (do not claim “counsel-approved” in ads):

- [`web/src/terms.html`](../web/src/terms.html) → https://phonehome.pages.dev/terms.html
- [`web/src/refund.html`](../web/src/refund.html) → https://phonehome.pages.dev/refund.html
- [`web/src/privacy.html`](../web/src/privacy.html) (indexable)
- Support contact: `support@example.com`

## Approval record

- Reviewer:
- Jurisdiction/scope:
- Approval date:
- Document versions: terms/refund/privacy drafts dated 2026-09-27 (engineering)
- Follow-up date:

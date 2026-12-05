# Collaboration — user stories

TL;DR: Friends build one brand together. The owner sends an invite link, each member owns a lane, and everyone shares one thread and one Brand Brain with the agent. Milestone 8, not built yet. Done when two accounts share a brand, each claims a lane, and the agent flags an unowned step.

| # | As a… | I want to… | So that… | Done when |
| --- | --- | --- | --- | --- |
| 1 | Owner | Invite friends with a link (header → Invite) | We build the brand together | Invitee signs up via the link and lands in the brand as a member; link expires and works once |
| 2 | New member | Tell the agent what I bring when I join | My part is recorded | Agent asks, then saves a lane (name, owner, one-line commitment) shown in the Team tab |
| 3 | Member | Talk in one shared thread with the team and the agent | We stay in sync | Messages show author + avatar; agent answers in my lane's context, stays quiet unless @vybd or it spots a problem |
| 4 | Lane owner | Get my commitment turned into a short checklist | I know what to do next | Agent writes 2–4 tasks per lane; only the owner ticks them; everyone sees progress |
| 5 | Team | Be told when a needed step has no owner | Nothing falls through | Gap callout "Nobody owns this yet" with chips: claim it, quote a job, find someone |
| 6 | Owner | Be the only one who approves and pays for jobs | Spend stays under control | Any member can request a quote; Approve shows only for the owner |
| 7 | Owner | Remove a member without losing their work | The brand keeps its history | Their lanes become unassigned and their messages, brief authorship, and task completion attribution stay with the brand |

Not in v1: real-time co-editing of the brief, equity/splits, private lane threads, email or WhatsApp notifications.

## C5 ownership transfer follow-ups

### Stripe Checkout approval

For a paid quote, the current owner can open Stripe Checkout. The job remains quoted until a paid event arrives. The webhook uses the job ID from the signed event to move the job forward. It does not bind the session to the current brand owner. A hosted link issued before a transfer can therefore still pay for a quoted job after the transfer. The local test checkout verifies current ownership when the user submits payment. [Job approval](../src/lib/services/jobs.ts) · [Stripe webhook](../src/app/api/stripe/webhook/route.ts) · [Test checkout](../src/app/dev/checkout/%5BjobId%5D/page.tsx)

Product needs to decide whether an issued hosted Checkout remains an approval for the brand or whether the incoming owner must approve again. If approvals are revoked at transfer, the implementation needs to account for every outstanding session and define what happens if payment completes while a session is being expired. Stripe supports expiring open sessions. Completed or in-flight payments need an explicit fulfillment or reconciliation policy. C5 retains the current payment behavior pending that decision. [Stripe session expiry](https://docs.stripe.com/api/checkout/sessions/expire)

### Brand Builder ownership and provisioning

Vybd derives its Builder acting user from the local brand owner. Builder checks the remote owner, and the published brand routes expose no supported ownership handoff. The Team tab explains the restriction for linked brands, and the server rejects transfer before changing ownership or membership. [Vybd Builder sync](../src/lib/services/builder-sync.ts) · [Builder brand routes](https://github.com/vybd-commerce/vybd-brand-builder/blob/main/packages/server/src/server/routes/brands.py) · [Builder authorization](https://github.com/vybd-commerce/vybd-brand-builder/blob/main/packages/server/src/server/auth.py)

When provisioning races a transfer on an unlinked brand, Vybd attaches the remote brand only if the local owner still matches. The remote create can finish first under the previous owner and leave a brand with no Vybd link. The Builder team needs to provide supported idempotent provisioning and a way to reconcile or retire an abandoned attempt. For linked transfer, the integration needs an authorized, retry-safe handoff that verifies the expected current owner, preserves the same Builder brand and its brief and research history, and reports the resulting owner so Vybd can reconcile partial failures. Verify these contracts against the deployed Builder service before enabling linked transfers.

Vybd rechecks membership before sending a user-initiated Builder mutation and before committing its local result. A Builder request already in flight may finish remotely. An atomic revocation guarantee across both services would require a Builder-side authorization contract.

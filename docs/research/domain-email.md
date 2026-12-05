# Email addresses on luckout.wtf

Researched 2026-12-02 against Cloudflare's Email Service docs, changelog and Service-Specific Terms; Google's Gmail, Accounts and Workspace help centres and the Workspace pricing page; Yahoo Sender Hub; Microsoft's Tech Community post, licensing news and Learn docs; RFC 7489; Resend's docs, pricing, Acceptable Use Policy and Terms; the AWS SES, Brevo, SMTP2GO, Postmark and Mailgun pricing pages; Zoho's pricing page, its price list JSON, help pages and Terms; the Proton, Fastmail, Migadu, Purelymail, ImprovMX and Forward Email sites; and Apple Support. Nothing was signed up for. No DNS lookups were made for our domain, and no personal data was sent anywhere. Google, Fastmail and Zoho priced pages for an Indian IP, so their figures are India prices.

## Answer in one paragraph

The plan floated in chat stops working next month. In January 2027 Google removes Gmail's "Send mail as" for every non-Google address, and it says it may already refuse new set-ups. That breaks options (a) and (b), whichever SMTP server sits behind them. Option (a) would never have signed as luckout.wtf anyway: Gmail's SMTP authenticates the gmail.com account, so DMARC for luckout.wtf fails. Cloudflare Email Routing still forwards mail into Gmail, but on its own it can't send. So put a real mailbox on the domain. **I recommend Google Workspace Business Base on the Flexible plan: ₹120 a month plus tax for one user** (₹99 with a one-year commitment), with hi@ and support@ as free aliases. It's a new edition sold only in India. Mail goes out signed as luckout.wtf, you read it in Gmail or any IMAP client, and a teammate is one more user. The address that will hold the Bitrefill, KYC and service logins then sits on a paid account with a 99.9% uptime promise, not on a free tier. If it has to cost nothing, use Zoho Mail Forever Free (5 users, 5 GB each, India data centre). Zoho's DKIM setup names no plan limit, so it should sign as luckout.wtf too. But it only works in Zoho's own web and mobile apps, and Zoho's Terms let it close unpaid accounts left idle for 120 days. Move up to Business Starter (₹270) only past 20 users or for a feature Base lacks. When the app starts sending notifications, send them from a subdomain through Resend (free: 3,000 a month, 100 a day) or Cloudflare Email Sending (beta, needs Workers Paid at $5 a month, 3,000 included). Changing providers later means swapping DNS records and importing old mail. The addresses stay the same.

---

## Comparison

Prices per user per month unless stated. "Annual" means a one-year commitment.

|                                                             | Cost                                    | Receive                 | Send                                    | DKIM as luckout.wtf        | IMAP / apps                 | Limits                            | Catches                                                         |
| ----------------------------------------------------------- | --------------------------------------- | ----------------------- | --------------------------------------- | -------------------------- | --------------------------- | --------------------------------- | --------------------------------------------------------------- |
| **(a)** Cloudflare Routing → Gmail, send via smtp.gmail.com | ₹0                                      | Forwarded, no copy kept | Gmail "Send mail as", **ends Jan 2027** | No (gmail.com)             | Gmail                       | 200 rules, 25 MiB                 | DMARC fails for luckout.wtf; new set-ups may already be refused |
| **(b)** Same, send via Resend SMTP                          | ₹0                                      | Same                    | Same, **ends Jan 2027**                 | Yes                        | Gmail                       | Resend: 100/day, 3,000/month      | Dies with send-as; Resend AUP bans a cold first email           |
| Cloudflare Routing + Cloudflare Email Sending (SMTP)        | $5/month Workers Paid (3,000 included)  | Forwarded               | From any SMTP client                    | Yes                        | No mailbox                  | Daily quota starts low            | Beta; Terms allow transactional mail only                       |
| Zoho Mail Forever Free                                      | ₹0                                      | Mailbox, 5 GB           | Yes                                     | Yes (free plan not stated) | Zoho web + mobile apps only | 5 users, 1 domain                 | No IMAP/POP; unpaid accounts idle 120 days can be closed        |
| Zoho Mail Lite                                              | ₹59 ($1), yearly only                   | Mailbox, 5 GB           | Yes                                     | Yes                        | IMAP, POP, ActiveSync       |                                   | Yearly billing only                                             |
| **Workspace Business Base**                                 | ₹120 flexible, ₹99 annual, + tax        | Mailbox, 20 GB pooled   | Yes                                     | Yes                        | Gmail, IMAP, POP            | ≤20 users                         | New, India-only edition                                         |
| Workspace Business Starter                                  | ₹270 annual / ₹325 flexible; $7 / $8.40 | Mailbox, 30 GB pooled   | Yes                                     | Yes                        | Gmail, IMAP                 | ≤300 users                        | 2.7× Base for features we don't need                            |
| Microsoft 365 Business Basic                                | $7 annual (USD list); INR not verified  | Exchange mailbox        | Yes                                     | Yes (2 CNAMEs)             | Outlook, IMAP               |                                   |                                                                 |
| Proton Mail Plus                                            | $3.99 annual, $4.99 monthly             | Mailbox, 15 GB          | Yes                                     | Yes (3 records)            | Proton apps                 | 1 domain, 10 addresses            |                                                                 |
| Fastmail Individual                                         | ₹400 annual, ₹480 monthly               | Mailbox, 60 GB          | Yes                                     | Not checked                | IMAP                        |                                   | Cheaper Basic has no custom domain                              |
| Migadu Micro                                                | $19/year                                | Mailbox, 200 in/day     | 20 out/day                              | Not checked                | IMAP, POP, SMTP             | 5 GB                              | Sends past the cap are rejected                                 |
| Purelymail                                                  | ~$10/year for the account               | Mailbox                 | Yes                                     | Not checked                | IMAP, POP, SMTP             | Soft                              | Small operator; no 24/7 support                                 |
| iCloud+ Custom Email Domain                                 | ₹75 (50 GB)                             | Mailbox                 | Yes                                     | Yes (CNAME)                | Apple Mail, iCloud.com      | 3 addresses per person per domain | Lives in one personal Apple Account                             |
| ImprovMX Free / Light                                       | ₹0 / $50/year                           | Forwarded, 500/day      | No / 750 SMTP sends a month             | Not checked                | None                        | 25 aliases                        | Needs a separate SMTP client to send                            |
| Forward Email Free / paid                                   | ₹0 / from $3/month                      | Forwarded / + storage   | No / Yes                                | Not checked                |                             |                                   | Free plan publishes forwarding targets in DNS                   |

---

## 1. Cloudflare Email Routing, and Cloudflare's own sending

**Routing (receiving).**

- **Free:** inbound mail is "Unlimited" on the Workers Free and Paid plans ([pricing](https://developers.cloudflare.com/email-service/platform/pricing/)).
- **Limits:** 200 routing rules per domain, 200 destination addresses per account (shared across domains), 25 MiB per message. Each rule has one destination, so sending one address to two inboxes takes a Worker ([limits](https://developers.cloudflare.com/email-service/platform/limits/)).
- **Catch-all:** yes. Unmatched addresses can be forwarded, sent to a Worker or dropped, and named rules win. `+tag` subaddressing is optional ([routing rules](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/)).
- **DNS it adds:** three root MX records (`route1/2/3.mx.cloudflare.net`, priority set by Cloudflare), SPF `v=spf1 include:_spf.mx.cloudflare.net ~all`, and a DKIM TXT at `cf2024-1._domainkey` ([domain configuration](https://developers.cloudflare.com/email-service/configuration/domains/)).
- **It needs the root MX to itself.** Onboarding fails with error 2008 if another provider's MX records exist ([troubleshooting](https://developers.cloudflare.com/email-service/reference/troubleshooting/)). So it can't run beside Workspace or Zoho on the root domain.
- **How it forwards:** it rewrites the envelope sender (SRS) and adds an ARC seal ([email lifecycle](https://developers.cloudflare.com/email-service/concepts/email-lifecycle/)). It adds two DKIM signatures, one for `email.cloudflare.net` and one for our domain ([postmaster](https://developers.cloudflare.com/email-service/reference/postmaster/)).
- **What it refuses:** since 3 July 2025, mail that passes neither SPF nor DKIM ([changelog](https://developers.cloudflare.com/email-service/platform/changelog/)). Also mail that fails the sender's DMARC policy, and senders on block lists ([postmaster](https://developers.cloudflare.com/email-service/reference/postmaster/)).
- **Nothing is queued.** If Gmail refuses a message, the refusal goes back to the original sender in the same SMTP session. Non-delivery reports aren't forwarded. _"Restrictive DMARC policies might make forwarded emails fail."_ You can't send or reply as the domain address ([postmaster](https://developers.cloudflare.com/email-service/reference/postmaster/)).
- **Gmail's side:** Google asks forwarders to rewrite the envelope sender, stop spam before forwarding it, and leave DKIM-signed headers alone. It tells users to add the forwarded address under "Send mail as" to cut false spam flags ([forwarding to Gmail](https://support.google.com/mail/answer/175365)). That last tip dies with send-as.
- **Terms:** no SLA and no duty to support. Cloudflare may modify or discontinue Routing at any time and doesn't guarantee delivery ([Service-Specific Terms](https://www.cloudflare.com/service-specific-terms-developer-platform/), "Email Routing").

**Email Sending (Cloudflare's own outbound).**

- **Status:** public beta since 2026-04-16. SMTP submission has been in beta since 2026-06-08 ([changelog](https://developers.cloudflare.com/email-service/platform/changelog/)). It runs at `smtp.mx.cloudflare.net:465` with implicit TLS only. The username is the literal `api_token` and the password is an API token with _Email Sending: Edit_ ([SMTP](https://developers.cloudflare.com/email-service/api/send-emails/smtp/)).
- **Price:** since 2026-11-24 the Workers Free plan can send, but **only to verified destination addresses**, meaning our own inboxes. Workers Paid can send to anyone, with 3,000 a month included and $0.35 per 1,000 after that ([pricing](https://developers.cloudflare.com/email-service/platform/pricing/)). Workers Paid costs at least $5 a month ([Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)). New accounts start on _"a conservative daily quota"_ ([limits](https://developers.cloudflare.com/email-service/platform/limits/)).
- **DNS:** MX, SPF and DKIM (`cf-bounce._domainkey`) go on a `cf-bounce` subdomain. **If the domain has no DMARC record, it adds `_dmarc` with `p=reject`**, which would fail every other unaligned sender ([domain configuration](https://developers.cloudflare.com/email-service/configuration/domains/)).
- **Terms: transactional mail only.** The Email Service may be used only _"to send email messages sent in response to a specific customer interaction to facilitate an agreed-upon transaction or update such customer"_ ([Service-Specific Terms](https://www.cloudflare.com/service-specific-terms-developer-platform/), "Cloudflare Email Service"). The FAQ says the same ([FAQ](https://developers.cloudflare.com/email-service/reference/faq/)). App notifications fit those terms. A note to Bitrefill's legal team doesn't.

## 2. Gmail "Send mail as"

- **It ends in January 2027.** _"You will no longer be able to send mail from third-party email accounts in Gmail on the web or in the Gmail mobile apps."_
  - The notice period began in Q3 2026. During Q3–Q4 2026, _"Gmail may restrict new configurations."_ It is fully removed in January 2027.
  - Gmail-to-Gmail aliases and **Google Workspace "Send as" are not affected**.
  - For businesses, Google suggests a desktop IMAP/SMTP client, the other provider's own interface, or _"Use Google Workspace for a custom domain"_ ([third-party account changes](https://support.google.com/mail/answer/17101213)). The send-as help page carries the same banner ([send from a different address](https://support.google.com/mail/answer/22370)).
- **Gmailify and POP fetching ("Check mail from other accounts")** take no new users after Q1 2026 and stop in January 2027 ([Gmailify & POP](https://support.google.com/mail/answer/16604719)). **Receiving by forwarding is unaffected:** _"Can I still receive email forwarded from a third-party account? Yes."_ ([changes](https://support.google.com/mail/answer/17101213)). So Cloudflare → Gmail keeps working for incoming mail only.
- **What it needs until then:** for a non-Google address you enter an SMTP server, username and password. The common settings are _"SSL with port 465"_ or _"TLS with port 25 or 587"_. Recipients on Outlook may see _"From yourname@gmail.com on behalf of …"_, and out-of-office replies expose the Gmail address ([send from a different address](https://support.google.com/mail/answer/22370)).
- **smtp.gmail.com on a free account:** apps that sign in with only a password are no longer supported ([less secure apps](https://support.google.com/accounts/answer/6010255)). An app password needs 2-Step Verification. It isn't offered with Advanced Protection or security-key-only 2-Step Verification, and it is revoked when the Google password changes ([app passwords](https://support.google.com/accounts/answer/185833)).

## 3. DMARC alignment, and what Gmail, Yahoo and Outlook.com require

- **smtp.gmail.com doesn't align for luckout.wtf.** You authenticate as the Gmail account, so the envelope sender is the @gmail.com address. The only DKIM key Google can sign with is gmail.com's: signing with your own domain is a Workspace admin setting ([set up DKIM](https://support.google.com/a/answer/174124)). DMARC needs the From: domain to match the SPF or the DKIM domain ([RFC 7489 §3.1](https://datatracker.ietf.org/doc/html/rfc7489#section-3.1); Gmail says the same in its [sender guidelines](https://support.google.com/a/answer/81126)). Google doesn't document the signing domain for consumer send-as, so this is inferred. It fits the "on behalf of" behaviour above.
- **Today there is no DMARC record on luckout.wtf**, so receivers have no policy to apply. Such mail is accepted as authenticated for gmail.com, not for us. Once a `p=quarantine` or `p=reject` record exists (Cloudflare Email Sending adds one by itself), it fails.
- **Gmail, all senders:** SPF _or_ DKIM, valid forward and reverse DNS, TLS, spam rate under 0.3%, RFC 5322 formatting. Above 5,000 a day: SPF _and_ DKIM, DMARC (`p=none` is enough), From: aligned, and one-click unsubscribe. Unauthenticated mail _"might be marked as spam or rejected with a 5.7.26 error."_ DKIM keys must be at least 1024 bits ([sender guidelines](https://support.google.com/a/answer/81126)).
- **Yahoo, all senders:** SPF or DKIM, spam rate under 0.3%, valid forward and reverse DNS, RFC 5321/5322. Bulk senders also need both SPF and DKIM, plus a DMARC policy of at least `p=none` that passes, with relaxed alignment acceptable. The page gives no bulk threshold ([Yahoo best practices](https://senders.yahooinc.com/best-practices/)).
- **Outlook.com:** domains sending over 5,000 a day need SPF and DKIM to pass and DMARC at `p=none` or stricter, aligned. Since 5 May 2025 non-compliant mail goes to Junk, with rejection (`550 5.7.515`) to come. Below 5,000 it is advice, not a rule ([Microsoft](https://techcommunity.microsoft.com/blog/microsoftdefenderforoffice365blog/strengthening-email-ecosystem-outlook%E2%80%99s-new-requirements-for-high%E2%80%90volume-senders/4399730)).
- **For us:** at our volume all three only demand SPF or DKIM. Any mailbox provider that signs DKIM as luckout.wtf, with SPF and a `p=none` DMARC record, also meets the bulk rules.

## 4. Resend, and other SMTP relays

**Resend.**

- **Free plan:** $0, **3,000 a month, 100 a day, 3 custom domains**, 30-day data retention, SMTP relay included. Pro is $20 a month for 50,000, with no daily cap and 10 domains ([pricing](https://resend.com/pricing)).
- **SMTP:** `smtp.resend.com`, ports 25, 465, 587, 2465 or 2587, username `resend`, password = API key. It needs a verified domain ([SMTP](https://resend.com/docs/send-with-smtp)). The chat had this right.
- **DNS:** a return-path MX and SPF TXT on `send.<domain>` (Resend may issue CNAMEs instead for domains added after August 2026) plus a DKIM TXT. None of them touch the root MX, so they don't clash with Cloudflare Routing or a mailbox provider ([MX conflicts](https://resend.com/docs/knowledge-base/how-do-i-avoid-conflicting-with-my-mx-records), [add a domain](https://resend.com/docs/add-a-domain)). DKIM is signed by our domain and the return path is our subdomain, so both align under DMARC's default relaxed mode.
- **Terms:** neither the AUP (updated 13 Oct 2026) nor the Terms (27 Aug 2026) limit Resend to transactional mail.
  - The AUP bans _"unsolicited messages of any kind, including cold outreach"_ and says _"All mail must be sent to recipients who have explicitly opted in to receive communications from you."_ Replying to people who wrote to us is fine. A first email to a new partner contact breaks the letter of it.
  - It also requires complaints under 0.08% and bounces under 4%, or the account _"may be shut down without warning"_, and it bans _"Gambling services or products"_ ([AUP](https://resend.com/legal/acceptable-use)).
  - The free tier can be changed or ended _"at any time and without notice"_ ([Terms](https://resend.com/legal/terms-of-service), §6).
  - Resend publishes no guide for using it from a mail client.
- **Resend Inboxes** are new: 3 on every plan, threaded and kept in Resend's dashboard or API. Every mail sent or received counts against the 100-a-day quota. They need the domain's root MX, or forwarding into them ([pricing](https://resend.com/pricing), [Inboxes](https://resend.com/docs/dashboard/inboxes/introduction)). They're built for support queues and agents, not as a person's mailbox.

**Other relays.**

| Relay      | Free tier                                                                                                                                       | Use from a mail client                                                                                                                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Amazon SES | No SES-only free tier on the page. New AWS accounts get up to $200 of credits. $0.10 per 1,000 ([pricing](https://aws.amazon.com/ses/pricing/)) | Not checked                                                                                                                                                                                                                       |
| Brevo      | 300 a day, SMTP included, once Brevo approves the account ([pricing](https://www.brevo.com/pricing/))                                           | Not checked                                                                                                                                                                                                                       |
| SMTP2GO    | 1,000 a month. Sign-up refuses free-mail addresses ([pricing](https://www.smtp2go.com/pricing/))                                                | Supported: it has a [Gmail send-as guide](https://www.smtp2go.com/setupguide/gmail/) and a [notice that send-as ends](https://www.smtp2go.com/blog/gmail-send-mail-as-ending/)                                                    |
| Postmark   | 100 a month. Basic is $15 for 10,000 ([pricing](https://postmarkapp.com/pricing))                                                               | Supported: [Outlook over SMTP](https://postmarkapp.com/support/article/1040-how-to-send-from-outlook-using-smtp) with a sender signature. Refuses [free-mail sign-ups](https://postmarkapp.com/blog/why-cant-i-use-gmail-address) |
| Mailgun    | 100 a day, 1 domain, 1-day logs ([pricing](https://www.mailgun.com/pricing/))                                                                   | Not checked                                                                                                                                                                                                                       |

Once send-as ends, a relay only helps from a desktop client such as Thunderbird or Apple Mail. With Cloudflare Routing there is no mailbox for that client to read, so mail would arrive in Gmail and leave from a second app.

## 5. Real mailboxes on the domain

**Zoho Mail.**

- **Forever Free:** _"Email hosting for one domain for up to 5 users. 5 GB Mail storage per user. IMAP/ POP/ Active Sync not included."_ It is _"Available only in select data centers"_ ([pricing](https://www.zoho.com/mail/zohomail-pricing.html)). Those are the US, EU and India data centres. Free users are limited to webmail and the mobile apps, and adding a sixth user moves everyone onto a paid plan ([compare](https://www.zoho.com/mail/compare/overview.html)). _"For newly signed-up users (Free plan), the IMAP Access feature will not be available"_ ([IMAP](https://www.zoho.com/mail/help/imap-access.html)).
- **DKIM** is signed with our own domain through a selector TXT record, 1024 or 2048 bits. The page doesn't say whether the free plan has it ([DKIM](https://www.zoho.com/mail/help/adminconsole/dkim-configuration.html)).
- **Paid prices** ([Zoho's price list](https://www.zohowebstatic.com/sites/zweb/json/pricing/mail-pricing-val.json)):
  - **Mail Lite: $1 or ₹59** per user per month, yearly billing only. The 10 GB version is $1.25 or ₹75.
  - Mail Premium: $4 or ₹199.
  - Every paid plan includes IMAP, POP and ActiveSync ([compare](https://www.zoho.com/mail/compare/overview.html)).
- **Inactivity:** Zoho's Terms let it _"terminate unpaid user accounts that are inactive for a continuous period of 120 days"_. An account with one active user doesn't count as inactive ([Terms](https://www.zoho.com/terms.html)). Mail's own help page says 180 days ([inactive accounts](https://www.zoho.com/mail/help/inactive-account.html)).
- **Sending limits** are not fixed numbers; they depend on the account's sending reputation ([usage policy](https://www.zoho.com/mail/help/usage-policy.html)).

**Google Workspace.**

- **Business Base:** _"Available only in India"_. Up to 20 users, 20 GB of pooled storage per user, Gmail on your own domain, _"Additional addresses per user"_, Groups, IMAP and POP, a 99.9% uptime guarantee, and email migration ([Business Base edition](https://knowledge.workspace.google.com/admin/getting-started/editions/business-base-edition), updated 2026-11-10).
  - **Price:** ₹99 per user per month on an annual plan, and ₹120 on Flexible (from the page's embedded price data). New customers get 50% off for the first 3 months. Tax is extra ([pricing](https://workspace.google.com/pricing)).
- **Business Starter:** the page shows ₹270 on annual, and its data gives ₹325 on Flexible. The same data marks both as 50% off ₹540 and ₹650 ([pricing](https://workspace.google.com/pricing)). In USD it's $7 annual or $8.40 Flexible ([plan comparison](https://knowledge.workspace.google.com/admin/billing/compare-flexible-and-annual-fixed-term-payment-plans)).
- **Flexible vs annual:** on Flexible you can remove users or cancel at any time. On annual you _"Must pay full commitment (even if you cancel early)"_ ([plan comparison](https://knowledge.workspace.google.com/admin/billing/compare-flexible-and-annual-fixed-term-payment-plans)).
- **Aliases and records:**
  - Up to 30 aliases per user at no extra cost ([aliases](https://support.google.com/a/answer/33327)).
  - DKIM is generated in the Admin console, with default selector `google` ([DKIM](https://support.google.com/a/answer/174124)).
  - MX is `smtp.google.com` ([MX](https://support.google.com/a/answer/174125)), SPF is `v=spf1 include:_spf.google.com ~all` ([SPF](https://support.google.com/a/answer/10685031)).
  - Send-as for Workspace aliases is unaffected by the January change.

**Others.**

- **Microsoft 365 Business Basic:**
  - **Price:** the USD list price rose from $6.00 to $7.00 on 1 July 2026, or $5.40 without Teams ([licensing news](https://www.microsoft.com/en-us/licensing/news/2026-m365-packaging-pricing-updates)). microsoft.com blocked automated reads, so the INR price wasn't checked.
  - **DKIM:** custom-domain DKIM uses two CNAMEs, `selector1._domainkey` and `selector2._domainkey`. It passes DMARC only when aligned with the From: domain ([Learn](https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure)).
- **Proton:** _"All paid Proton Mail plans support adding custom domains"_, and the setup asks for three DKIM records on your domain ([custom domain](https://proton.me/support/custom-domain)). Mail Plus is $4.99 monthly or $3.99 a month on 12-month billing, with 1 custom domain, 10 addresses and 15 GB ([pricing](https://proton.me/mail/pricing)).
- **Fastmail:** Individual is ₹480 monthly or ₹400 a month billed yearly, custom domains included. The cheaper Basic plan has none ([pricing](https://www.fastmail.com/pricing/)).
- **Migadu:**
  - **Micro:** $19 a year for 200 incoming and 20 outgoing messages a day, 5 GB, and unlimited domains and mailboxes. Some features are off.
  - **Mini:** $9 a month or $90 a year, for 1,000 in and 100 out a day.
  - Past a 25% tolerance, outgoing mail is rejected ([pricing](https://www.migadu.com/pricing/)). It offers IMAP, POP and SMTP ([guides](https://www.migadu.com/guides/)).
- **Purelymail:** $10 a year with soft limits, and multiple domains and users at no extra charge ([pricing](https://purelymail.com/pricing)). It offers IMAP, POP3 and SMTP. Its own listed weak points: _"Occasionally, obscure email servers will block emails sent through us"_, and _"We don't have a 24/7 support staff"_ ([home](https://purelymail.com/)).
- **iCloud+ Custom Email Domain:**
  - **Requirements:** iCloud+, an Apple Account with two-factor authentication, and a primary iCloud Mail address. It's available in India ([feature availability](https://www.apple.com/ios/feature-availability/)) and costs ₹75 a month for 50 GB ([iCloud+ prices](https://support.apple.com/en-us/108047)).
  - **Limits:** up to 5 domains, _"a maximum of three active email addresses for a domain"_ per person, and up to 10 addresses per domain. It can be shared with up to five people ([add a domain](https://support.apple.com/guide/icloud/add-a-domain-you-own-mma473945269/icloud), [Custom Email Domain](https://support.apple.com/en-us/102540)).
  - **DKIM:** a CNAME `sig1._domainkey` → `sig1.dkim.<domain>.at.icloudmailadmin.com`, so mail is signed as our domain ([DNS records](https://support.apple.com/en-gb/102374)).
  - **Catch:** the domain lives in one person's Apple Account, so it's the wrong home for company mail.

## 6. Forwarders other than Cloudflare

- **ImprovMX:** the free plan has 1 domain, 25 aliases, 500 forwards a day, no SMTP and 7-day logs. Light is $50 a year and adds 750 SMTP sends a month ([pricing](https://improvmx.com/pricing)).
- **Forward Email:** the free plan is forwarding only (*"you cannot send mail"*). Paid plans start at $3 a month and add sending and 10 GB of storage ([pricing](https://forwardemail.net/en/pricing)). On the free plan the forwarding rules sit in a DNS TXT record, and _"your forwarded addresses will be publicly searchable"_ ([FAQ](https://forwardemail.net/en/faq)).

Neither beats Cloudflare for receiving: Cloudflare is free, has no inbound cap and already hosts our DNS. To send, both need a client that can use their SMTP, and after January Gmail won't be one.

## 7. What else decides it

- **Recovery loops.** Don't make a luckout.wtf address the recovery email of the registrar, Cloudflare, or the Workspace super-admin. If DNS or the mailbox breaks, fixing it would need the mailbox. Use a personal address, a phone and 2-Step Verification there. _(Reasoning, not a cited source.)_
- **Domain lapse.** If luckout.wtf expires, every address and every password reset sent to it stops, and whoever re-registers the domain gets them. Turn on auto-renew. _(Reasoning.)_
- **Forward-only setups lose things quietly.** Cloudflare keeps no copy and doesn't retry. A refusal by Gmail goes back to the sender, so we never see that mail ([postmaster](https://developers.cloudflare.com/email-service/reference/postmaster/)). The service has no SLA and can be withdrawn ([Terms](https://www.cloudflare.com/service-specific-terms-developer-platform/)). Company mail also piles up in a personal inbox.
- **Handing over to a teammate.** With a mailbox provider, a teammate gets a user, an alias or a group, and the history stays with the company. With forwarding into a personal Gmail, the history stays with that person.
- **Switching later.** The addresses never change, so no service needs updating. The work is new MX, SPF and DKIM records, keeping DMARC, and importing old mail (Business Base includes email migration). Cloudflare Routing and a mailbox provider can't share the root MX ([troubleshooting](https://developers.cloudflare.com/email-service/reference/troubleshooting/)). It's one or the other.
- **Later app notifications.** Resend's AUP bans _"Gambling services or products"_ ([AUP](https://resend.com/legal/acceptable-use)). Our glossary already avoids that framing for the Draw. Check the chosen sender's policy against Draw and Cashback emails before relying on it.

---

## Setup for the recommendation: Workspace Business Base

All records go in Cloudflare DNS for luckout.wtf. Don't turn on Cloudflare Email Routing.

1. **Sign up.** At workspace.google.com choose Business Base, Flexible, 1 user. Make the user your own name at luckout.wtf and keep it as the super-admin. Give it a personal recovery phone and email, not a luckout.wtf one. Turn on 2-Step Verification and save the backup codes.
2. **Verify the domain.** Add the `google-site-verification=…` TXT record Google shows, at `@`.
3. **MX.** Add `@  MX  1  smtp.google.com` ([MX](https://support.google.com/a/answer/174125)).
4. **SPF.** Add `@  TXT  "v=spf1 include:_spf.google.com ~all"` ([SPF](https://support.google.com/a/answer/10685031)). Keep a single SPF record. A later sender on a subdomain gets its own record there.
5. **DKIM.** In the Admin console, go to Apps → Google Workspace → Gmail → Authenticate email. Generate a 2048-bit key with selector `google`, add it as TXT at `google._domainkey`, then select **Start authentication**. It can take up to 48 hours ([DKIM](https://support.google.com/a/answer/174124)).
6. **DMARC.** Add `_dmarc  TXT  "v=DMARC1; p=none; rua=mailto:dmarc@luckout.wtf"`. After a few weeks of clean reports, move to `p=quarantine`, then `p=reject`.
7. **Aliases.** In Admin console → Users → _you_ → Alternate email addresses, add `hi`, `support` and `dmarc` (up to 30 are free) ([aliases](https://support.google.com/a/answer/33327)). Then in Gmail Settings → Accounts → Send mail as, add `hi@` and `support@` so you can reply from them.
8. **Test.** From `hi@`, send to a personal Gmail and an Outlook.com address. In Gmail, "Show original" should read SPF, DKIM and DMARC `PASS`, with DKIM `d=luckout.wtf`.

**Later, for app notifications:** put the sender on a subdomain, such as `notify.luckout.wtf`, through Resend or Cloudflare Email Sending. Its records live on that subdomain and don't touch the mailbox's records. Cloudflare only adds its `p=reject` DMARC record if none exists, and step 6 means one will.

## Couldn't verify

- **Whether Gmail already refuses new third-party send-as set-ups.** Google says it "may restrict" them. Not tried.
- **The signing domain for consumer send-as through smtp.gmail.com.** That it is gmail.com is inferred; Google doesn't document it.
- **DKIM on Business Base.** The edition page doesn't list DKIM, and the DKIM help page names no edition limit.
- **Workspace's Flexible prices** (₹120 Base, ₹325 Starter) and Starter's undiscounted ₹540/₹650 come from the pricing page's embedded data, not its visible text. The page showed India prices because our IP is in India.
- **Microsoft 365's INR price and its monthly-commitment price.** microsoft.com blocked automated reads.
- **Zoho:**
  - whether DKIM, aliases (30 per user, per older pages) and groups are on the free plan;
  - the India data centre's MX and SPF values, which appear in the Admin console;
  - the 120-day (Terms) versus 180-day (Mail help) inactivity rules, which disagree.
- **Proton** IMAP through Bridge, and DKIM details for **Fastmail, Migadu and Purelymail**.
- **Whether Resend's 30-day free retention also applies to Inbox threads.**
- **Mail-client use under the SES, Brevo and Mailgun terms.**
- **Yahoo's bulk-sender threshold.**

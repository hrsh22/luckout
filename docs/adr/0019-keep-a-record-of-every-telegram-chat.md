# Keep a record of every Telegram chat

Until now the bot kept nothing of its chats. A chat's history lived in the server's memory for the model's next turn, and went when the chat was quiet for an hour or the server restarted. Every completion of the Agent's model was signed inside NEAR AI's TEE and checked (ADR-0007), and then the signature was thrown away. NEAR AI keeps it only briefly, on the node that answered. So when a customer said "the bot told me X", or "I never got that notice", or tried to use the Agent for something illegal, we had nothing to look at and nothing to show.

So the server keeps a record of every chat with the bot, both ways, for a year. Customers aren't told separately. Keeping records is part of running the bot, to keep it decent and safe, as with any product.

## What is kept

- **Everything that comes in** from a private chat: every update, as Telegram sent it, before the bot handles it. That includes messages the bot ignores (stickers, voice), button taps, and a customer blocking or unblocking the bot. Groups are ignored, as before, and not recorded.
- **Everything the server shows in a chat:** every call to Telegram except those that show nothing (`getUpdates`, `getFile`, the typing indicator…). So: messages, edits, buttons taken off, a tap's answer. Each is saved before it's sent, then updated with Telegram's answer: the message's id, or why it wasn't taken ("403 Forbidden: bot was blocked by the user", "no response"). A send that never got an answer still shows. A customer notice also says what it was about (`checkout:<id>`, `swap:<deposit address>`).
- **Every completion of the Agent's model,** withheld ones too: the exact request and response bytes, NEAR AI's signature, the key it recovers to, and the TEE check it was verified against.
- **Every hourly TEE check,** with NEAR AI's report as it came whenever it holds a signing key that no earlier passing check's report did. That report is the evidence that a key belongs to an attested TEE: our nonce and the key are bound in its Intel TDX quote, checked as before (`apps/server/src/Attestation.ts`).

Card codes are kept as the customer saw them. The record is of what was said, so codes are not left out. They are already stored, sealed, on each purchase.

## How

- **There are two ways out to Telegram, and both are recorded.** The bot's calls go through a grammY transformer (`ChatRecord.calls`). Customer notices and admin alerts go through `Alerts`, which records each one. A test fails if any other server code reaches Telegram, or if the bot is built without the transformer.
- **Sealed at rest.** Message bodies and completions are sealed under REDEMPTION_KEY, each bound to its chat or completion, as Checkout Emails are. Completions are compressed first, since each one repeats the chat so far. TEE checks hold nothing secret, so they aren't sealed. Without REDEMPTION_KEY, chats aren't recorded.
- **Recording never stops a message.** If saving fails, the failure is logged and the message still goes.
- **Kept for a year,** after an unlink too. A daily clean-up deletes anything older, except a TEE check that a completion still kept depends on.
- **Admins read it** on the admin panel's Chats page: each chat in order, with the model's calls between the messages, and a Proof button. The proof is one file holding the exact request and response, the signature, the key, the check and NEAR AI's report. Anyone can check it without trusting us. Hash the two strings with SHA-256, recover the signer from the signature over `model:request-hash:response-hash` (or `request-hash:response-hash` for the gateway), and find that key in the report's TDX quote.

## What it doesn't prove

- **That the customer typed a message.** Telegram signs nothing, and the TEE signs whatever we send it. For what came in, the record is our own word, with Telegram's message ids.
- **What our code wrote.** Notices, Buy lines and card codes come from code, not the model, so only the record vouches for them. The purchases themselves are on Solana.
- **That the record wasn't changed.** It lives in our database. Rejected for now: chaining each row's hash to the last and posting the latest hash to Solana every hour, about two cents a day. Until then, anything not signed in the TEE is only our word against the customer's. That is worth adding once there are many customers. The chain can be worked out over the rows already kept, so nothing has to be prepared for it now.

Also rejected: keeping only the Agent's replies. Disputes are about notices and codes as often as about what the model said.

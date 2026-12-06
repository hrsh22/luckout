# Deploying

Luckout runs on Solana (ADR-0015): one program per environment, a server on our VM, and the web on Vercel.

## Environments

|                             | Staging                                                                                                        | Production                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Branch                      | `staging` (PRs from feature branches, with CI passing)                                                         | `main` (only by PR from `staging`, with CI passing)                            |
| Program                     | `FM2mRU3R8jtCArHTK4fYiSseDmR9vjhJfPa9D5A2sv3F` (build `--features staging`)                                    | `GCeZ67ann5G1hzNijYtqFiHyAJ4dJy2mwFA6g2eQfssr` (build `--features production`) |
| Owner and upgrade authority | `59i8NfY9b2qkeQUzJSSg3c54PLbfYf4XmKEv2YLZxrJW`, the owner's own wallet; its key isn't on the operator's Mac    | a key in the owner's own wallet                                                |
| Guardian (pause only)       | `BcyJnVFpEX3ufMdqWEAuuNJte4TJM7p5q3Ao4Kd5SwVE`, on the operator's Mac                                          | on the operator's Mac                                                          |
| Operator, fee payer         | `B6iF2cR8KUeQNS3Gqd6CskP48UZaqbtFa5eHe6KxfuEc`, `Ex44UESieWATsL8JngBeSi8uEKMTBWeMuAH1bPChVQcH`, made on the VM | made on the VM                                                                 |
| Pay Wallet                  | `9vQpDTkUwS8C4o3jpfS1FjdMoyvpbcyfx4UXgNRYq1RP`, made on the VM; Bitrefill tags it                              | made on the VM; Bitrefill tags it                                              |
| Web (Vercel)                | Preview env vars for branch `staging`, domain `staging.luckout.wtf`                                            | Production env vars, `www.luckout.wtf` (`luckout.wtf` redirects to it)         |
| API                         | `staging-api.luckout.wtf`, VM user `luckout-staging-api`, port 8791                                            | `api.luckout.wtf`, VM user `luckout-api`, port 8788                            |
| Database                    | `luckout_staging_solana` (role `luckout_staging`)                                                              | its own, new for Solana                                                        |
| Privy app                   | `cmwz7cuc801kz0gjsauacf152`                                                                                    | `cmwz93eyl01fi0hgud1cnlncc`                                                    |
| Telegram                    | the staging bot                                                                                                | the mainnet bot                                                                |
| Bitrefill                   | its own guest client; its account's key reads the catalog                                                      | its own guest client; its account's key reads the catalog                      |

Devnet is for local development: the program at `4Tziwbh1vEDremxPViXgEa91FP3Nv4hUyNmLXMzRK2Z3` (built with no feature), a test USDC mint, and only Bitrefill's free test cards.

Staging is a small copy of production on mainnet (ADR-0010): real money in small amounts, its own program, keys and caps, so a release is tried there before it reaches `main`. Nothing is shared that could move money across: each environment has its own program, database, keys, bot, Privy app and Bitrefill client. The NEAR databases and their `.env` backups (`.env.near-<date>`) stay on the VM.

A merge into `staging` deploys staging's server, and a merge into `main` deploys production's, once the `DEPLOY_STAGING` / `DEPLOY_MAINNET` repository variables are `on`. Each site's CI key in `~/.ssh/authorized_keys` runs only `deploy/remote-deploy.sh` with that site's branch, and the script refuses a branch that doesn't match the site's `SOLANA_CLUSTER` and VM user, or one that has moved past the commit CI tested. CI checks each exact state of the code once (its `plan` job): when a PR's merge lands on the branch unchanged, the push deploys at once on the PR's checks; when the branch moved in between, it checks the merge first. Each part of the checks (types, the web's build, the web's tests, the server's tests) also runs only when the files it reads changed (`.github/inputs.sh`), and the VM restarts the server only when what it runs changed: a merge that touched only the web or the docs leaves it running. By hand: `pnpm deploy:staging` or `pnpm deploy:mainnet`. **Programs are deployed by hand, never from CI.**

**The web follows the API.** Vercel deploys no branch by itself, and builds no previews (`apps/web/vercel.json`): its one build at a time on Hobby is kept for `staging` and `main`. CI's `web` job asks Vercel's API (the `VERCEL_TOKEN` secret of the `staging` and `production` environments, and the `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` variables) to build the branch's commit as soon as the checks pass, while the server deploys. Production's build is staged off its domains and promoted only once the `deploy` job succeeded, so the web never runs ahead of the API. Staging's domain belongs to its branch, so Vercel moves it to each staging build as soon as that's ready (about as long as the server takes to deploy); if the server's deploy fails, the job puts the domain back on the build it had. A green run means both are live. With `DEPLOY_MAINNET` or `DEPLOY_STAGING` off, that branch's web isn't deployed either: use Redeploy in Vercel. The token can deploy anything in the Vercel team, so it lives only in those two environments, which only `staging` and `main` can use.

**Releases.** GitHub's Deployments list shows each time staging or production went live (CI's `web` job). Each production deploy is also a GitHub release, tagged with the day it went live (`v2026.12.06`, then `v2026.12.06.2` for a second that day), whose notes list the PRs since the last one. Staging keeps one draft release, **Next release**, listing what production doesn't have yet. `v2026.11.14` is the last NEAR release, retired 2026-12-05.

**The web is built only when it changed**: CI compares the commit the site serves with this one over `apps/web`, `packages`, the root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json` and `.nvmrc` (`.github/inputs.sh`, part `web`). The build skips Next's type check: CI's types part checks the web's types, route types included, before anything deploys. A `NEXT_PUBLIC_*` variable is baked in at build time, so after changing one in Vercel, Redeploy the live deployment.

SSH (22) and CloudPanel (8443) are open only to our Tailscale tailnet; only 80 and 443 are public. The VM is `milesvm` (100.85.5.47, `tag:server`). CI joins as `tag:ci` and reaches only port 22.

## Keys

| Key                                | Holds                                                                                                                                                  | Lives                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner (also the upgrade authority) | the pause, the reserve, Proceeds, the caps, the operator, the Pay Wallet, ownership, upgrades                                                          | the owner's wallet, never on the VM. The server refuses to start if any of its keys is the owner's. The wallet pays its own transactions' fees and signs them alone, so keep a little SOL in it: a wallet that adds its own checks before signing (Phantom's Lighthouse) would break a transaction someone else co-signs. |
| Guardian                           | only the pause: it can't resume, move money or change anything else                                                                                    | the operator's Mac (`~/.luckout/solana-<environment>-guardian.json`), never on the VM; about 0.01 SOL for its fees. The owner names or removes it in the Admin panel.                                                                                                                                                     |
| Upload key                         | writes an upgrade's build to a buffer and hands the buffer to the upgrade authority                                                                    | the operator's Mac (`~/.luckout/solana-<environment>-upload.json`); holds SOL only during an upgrade                                                                                                                                                                                                                      |
| Program keypair                    | only the program's address, used once by the first deploy                                                                                              | the operator's Mac; worthless after the first deploy                                                                                                                                                                                                                                                                      |
| Operator                           | admits and settles Checkouts, and advances a Checkout's own money to the Pay Wallet when its float is short (ADR-0016), within the daily repay cap     | the VM's `.env` (`SOLANA_OPERATOR_SECRET_KEY`)                                                                                                                                                                                                                                                                            |
| Fee payer                          | pays every transaction's fee and the rent of customers' accounts                                                                                       | the VM's `.env` (`SOLANA_FEE_PAYER_SECRET_KEY`); holds SOL                                                                                                                                                                                                                                                                |
| Pay Wallet                         | pays Bitrefill's invoices in USDC; `settle` repays it; pays customers the refunds it owes for cards that failed after an advance                       | the VM's `.env` (`SOLANA_PAY_WALLET_SECRET_KEY`); holds USDC (the fee payer pays its fees)                                                                                                                                                                                                                                |
| Verifier (ADR-0018)                | once the owner names it, co-signs every `settle` that confirms a card and every `advance`, after checking Bitrefill and the chain itself; nothing else | the verifier Worker's `VERIFIER_SECRET_KEY` on Cloudflare, [below](#the-verifier-adr-0018); never on the VM (the server refuses to start with it). Holds nothing and pays nothing.                                                                                                                                        |

The VM's keys are made on the VM, so their secrets never travel: an ed25519 key in Solana's 64-byte form, base58, in `.env` (mode 600). Print only public keys when checking them.

## A new program (staging, then production)

Once per environment. Needs the Solana CLI (Agave 4.4.1) and `solana-verify` on the machine with the owner's key.

1. **The build.** CI's `program-build` job builds each environment reproducibly and uploads `luckout-so-<environment>-<commit>`; its summary shows each build's executable hash. The job runs on every push to `main`, in any run whose PR or push changed `programs/`, and in a manual run (Actions, CI, Run workflow) on any commit. Download it from a green run of the commit being released and check the hash:
   ```sh
   gh run download <run id> -n luckout-so-staging-<commit> -D ~/luckout-so/staging-<commit>
   solana-verify get-executable-hash ~/luckout-so/staging-<commit>/luckout.so   # = the hash in the run's summary
   ```
2. **SOL for the owner.** The program locks about 2.42 SOL of rent (477 KB; refundable if it's ever closed), and the deploy needs as much again for a buffer while it uploads, returned when it finishes: send the owner about 5 SOL. Check with `solana rent <bytes of luckout.so>`.
3. **Deploy**, as the owner, through a paid RPC: through Alchemy it takes minutes, while the public RPC's rate limits stretch it past half an hour:
   ```sh
   solana program deploy ~/luckout-so/staging-<commit>/luckout.so \
     --program-id ~/.luckout/solana-staging-program.json \
     --upgrade-authority ~/.luckout/solana-staging-owner.json --keypair ~/.luckout/solana-staging-owner.json \
     --url "$RPC" --with-compute-unit-price 20000 --max-sign-attempts 50 --use-rpc
   solana program show FM2mRU3R8jtCArHTK4fYiSseDmR9vjhJfPa9D5A2sv3F --url "$RPC"   # authority = the owner
   ```
   If it stops midway, `solana program show --buffers --url "$RPC"` lists the buffer; resume with `--buffer <its keypair>` or close it to get the SOL back (`solana program close <buffer>`).
4. **Anyone can check it** against the source: `solana-verify verify-from-repo -u "$RPC" --program-id <program> https://github.com/hrsh22/luckout --commit-hash <commit> --library-name luckout --mount-path programs -- --features staging`.
5. **Set it up** with `apps/server/scripts/solana-init.ts`, which opens the Pay Wallet's USDC account, calls `initialize` as the upgrade authority and names the guardian. It simulates first, including an initialize with USDT, which a mainnet build must refuse:
   ```sh
   RPC_URL="$RPC" PROGRAM_ID=FM2mRU3R8jtCArHTK4fYiSseDmR9vjhJfPa9D5A2sv3F OWNER_KEY=~/.luckout/solana-staging-owner.json \
     OPERATOR=B6iF2cR8KUeQNS3Gqd6CskP48UZaqbtFa5eHe6KxfuEc PAY_WALLET=9vQpDTkUwS8C4o3jpfS1FjdMoyvpbcyfx4UXgNRYq1RP \
     GUARDIAN=BcyJnVFpEX3ufMdqWEAuuNJte4TJM7p5q3Ao4Kd5SwVE node apps/server/scripts/solana-init.ts          # then again with --send
   ```
   The program starts unpaused, with a $500 daily repay cap (shared by `settle`'s repayments and advances), a 0.5 USDC smallest Lucky Checkout (any Lucky card plays, ADR-0017), a Cashback Cap of the lower of $50 and 20% of the free reserve, and an empty reserve.
6. **Money in place:**
   - the fee payer: about 0.1 SOL for staging (each new customer's account costs about 0.0017 SOL of rent; each Lucky settle 0.0005 SOL for MagicBlock's fee, plus 0.0016 SOL of rent for the round's account, returned when its Draws finish a second later);
   - the Pay Wallet: USDC for the checkouts on their way at once (its float). A bigger checkout is still bought at once: its payment advances the rest from its own money, within the daily repay cap (ADR-0016). The fee payer pays its fees;
   - the reserve, from the owner's USDC, in the Admin panel (Fund);
   - the guardian: about 0.01 SOL.
7. **The server** ([Server settings](#server-settings)), then merge the release into the branch and turn its `DEPLOY_*` variable `on`.
8. **Prove it** with small money: a deposit from an exchange and from a wallet, a Normal card, a Lucky card and a Cart of two, a card through the bot, a Top-Up from another chain, a withdrawal, and the owner actions in the Admin panel.

## Server settings

The `.env` in the repo root on the site user (mode 600). On mainnet the server refuses to start with any required value missing or weak (`MAINNET_REQUIRES` in `apps/server/src/main.ts`), and with keys that don't match the program (`checkKeys`): an operator or Pay Wallet that isn't the program's, or any key that is the owner's. The key check comes before the database, so a server refused there has run no migration.

- `PORT`, `DATABASE_URL`, `WEB_ORIGIN` (and `CORS_ORIGINS` for any other origin)
- `SESSION_SECRET` and `REDEMPTION_KEY` (`openssl rand -hex 32` each; back up `REDEMPTION_KEY`: without it, stored codes can't be read)
- `SOLANA_CLUSTER=mainnet`, `SOLANA_PROGRAM_ID`, `SOLANA_RPC_URL` (a paid RPC; never Reown's, which answers `getBlockHeight` with the slot), and the three keys above. `SOLANA_PRIORITY_MICROLAMPORTS` (default 10,000) raises the priority fee when mainnet is busy. `SOLANA_DAILY_COSIGNS` (default 50) is how many transactions a day the fee payer pays for each customer account. The owner hears of it when all accounts together pass 2,000 in a day.
- `PRIVY_APP_ID`: the environment's Privy app. In Privy's dashboard, "Return user data in an identity token" must be on, and the site's domain allowed.
- Alchemy's Address Activity webhook (optional), so a deposit is swept within seconds. Without it, the sweep every two minutes does the work. In Alchemy's dashboard, under Webhooks, create one for Solana Mainnet that calls `https://<api>/webhooks/deposits`, with no addresses: the server adds each customer's USDC account after their approval, and all of them again after a restart. Each environment needs its own webhook. Set all three or none:
  - `ALCHEMY_WEBHOOK_ID`, the webhook's id
  - `ALCHEMY_WEBHOOK_SIGNING_KEY`, its signing key
  - `ALCHEMY_AUTH_TOKEN`, the team's auth token from the top of the Webhooks page
- Bitrefill: `BITREFILL_API_KEY` (reads the catalog), and a guest client ([below](#a-bitrefill-client-for-guest-checkout-adr-0012)).
- `JUPITER_API_KEY` (USDT and ORE swaps; each environment its own), `ONECLICK_API_KEY` (Top-Ups from other chains)
- `TELEGRAM_BOT_TOKEN`, `ALERT_TELEGRAM_CHAT_ID` (alerts reach a human), `NEAR_AI_API_KEY` (the bot's model)
- `ADMIN_ACCOUNTS`: the Privy wallet addresses (comma-separated) that may open `/admin`
- `VERIFIER_URL` (the Worker's `https://…/cosign`) and `VERIFIER_TOKEN` (`openssl rand -hex 32`, the Worker's too): needed once the owner names a verifier ([below](#the-verifier-adr-0018)). Without them, settlements that confirm cards wait, and the admins hear after 10 minutes.

The database records its cluster and program on first start and refuses another (`DeploymentLock`), so a NEAR database or another program's can't be reused by mistake. It checks before running any migration, so a database it refuses is left as it was.

**Web (Vercel)**, per environment: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SOLANA_CLUSTER=mainnet`, `NEXT_PUBLIC_SOLANA_PROGRAM_ID` (the Admin panel signs owner transactions only for this program) and `NEXT_PUBLIC_PRIVY_APP_ID`.

## Once per site

1. **Site.** In CloudPanel: Add Site → Create a Node.js Site with the site user and app port. Point the API's name at the VM (proxied by Cloudflare), then issue a Let's Encrypt certificate for it.
2. **Timeout, body size and client address.** In the Vhost tab, `proxy_read_timeout 120s;` in `location /`, and under `server_name`:
   ```nginx
   client_max_body_size 64k;
   set_real_ip_from 127.0.0.1;
   ```
   A purchase request waits up to a minute for the card (`PURCHASE_REQUEST_WAIT_MS`), under Cloudflare's 100 s. The second line stops a caller that skips Cloudflare from naming its own address and slipping past the rate limits.
3. **Postgres**, as the admin (`ssh postgres-milesvm`): `createdb -O <role> <database>`, or a new role first.
4. **Node and code**, as the site user:
   ```sh
   git clone git@github.com:hrsh22/luckout.git .   # with a read-only deploy key
   nvm install && nvm alias default "$(cat .nvmrc)"
   pnpm install --frozen-lockfile --filter @luckout/server...
   ```
5. **`.env`** as in [Server settings](#server-settings).
6. **Run:** `pm2 start deploy/ecosystem.config.cjs && pm2 save`; `https://<api>/health` answers 204.
7. **Reboots and backups**, in `crontab -e` (pm2 and pnpm live in `/usr/local/bin`):
   ```cron
   PATH=/usr/local/bin:/usr/bin:/bin
   @reboot bash -c '. ~/.nvm/nvm.sh && cd ~/htdocs/<site> && pm2 resurrect'
   0 3 * * * bash ~/htdocs/<site>/deploy/backup.sh -h 127.0.0.1 -U <role> <database> >> ~/backups/backup.log 2>&1
   ```
   `deploy/backup.sh` keeps a dump only if it is complete, prunes after a good one, and alerts the admin chat when a night's dump fails. Restoring: [RUNBOOK.md](RUNBOOK.md#restoring-from-a-dump).

## A Bitrefill client for guest checkout (ADR-0012)

Staging and production each buy as a guest through their own Bitrefill client. **The first one, by hand, once:** at `https://api.bitrefill.com/oauth/mcp/register`, client name `Luckout` (staging: `Luckout (staging)`), `redirect_uris: ["https://api.luckout.wtf/bitrefill/callback"]` (staging: `https://staging-api.luckout.wtf/bitrefill/callback`), `grant_types: ["client_credentials", "authorization_code", "refresh_token"]`, `token_endpoint_auth_method: "client_secret_post"`. The reply holds the secret. The `.env` takes `BITREFILL_CLIENT_ID`, `BITREFILL_CLIENT_SECRET`, `BITREFILL_CLIENT_SECRET_EXPIRES_AT` (the reply's seconds since 1970, as given; optional), `BITREFILL_REDIRECT_URI`, and `BITREFILL_CLIENT_NAME` (`Luckout`, or `Luckout (staging)`).

**From then on it renews itself.** A secret lasts 90 days and can't be renewed in place, so the server registers a new client, the same way, once the newest has 60 days or less left (about every 30 days), checks that it logs in, and saves it in the database, its secret sealed. The `.env` values are only the first seed; once the database holds a client, they're ignored. Older clients are kept until their secret lapses, each to refresh the Bitrefill Connections made under it, so a customer's Connection lasts 60 to 90 days, then they connect again. The admins hear `Bitrefill login renewed …` each time, and an alert if a renewal fails (deploy/RUNBOOK.md), with weeks still to spare.

## The verifier (ADR-0018)

A Cloudflare Worker (`apps/verifier`) per environment holds the verifier's key and co-signs what repays the Pay Wallet once it has checked it. It needs the owner's Cloudflare account; `wrangler` comes with `pnpm dlx`.

1. **Its key**, on the owner's machine, never the VM: `solana-keygen new --no-bip39-passphrase -o verifier.json`. `solana-keygen pubkey verifier.json` is the address the owner names. The Worker takes the base58 of the file's 64 bytes: `node -e 'const b=require("./verifier.json"),A="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";let n=b.reduce((a,x)=>a*256n+BigInt(x),0n),s="";for(;n;n/=58n)s=A[n%58n]+s;console.log("1".repeat(b.indexOf(b.find(x=>x))) + s)'`. Delete the file once the secret is set below (or keep it offline): the Worker is where the key lives.
2. **Its own Bitrefill guest client** renews itself. It's kept in the Worker's KV namespace `BITREFILL`, which the first deploy creates (`luckout-verifier-staging-bitrefill`, or `luckout-verifier-bitrefill`) and later deploys keep; `wrangler.jsonc` needs no id. A daily Cron Trigger registers a new client, named by `BITREFILL_CLIENT_NAME` in `wrangler.jsonc` (`Luckout verifier`, staging `Luckout verifier (staging)`), with `grant_types: ["client_credentials"]`, once 14 days or less are left, checks that it logs in, and keeps it. A login Bitrefill refuses (`invalid_client`) renews it at once, at most once an hour. The admins' chat hears of each renewal and each failure. Two optional secrets, `BITREFILL_CLIENT_ID` and `BITREFILL_CLIENT_SECRET`, seed it while KV is empty (the first daily check renews the seed, its end unknown); without them the first login registers one.
3. **Log in and set its secrets**, from `apps/verifier`, by name, once per environment (`--env staging` or `--env production`): `pnpm dlx wrangler@4.162.0 login`, then `pnpm dlx wrangler@4.162.0 secret put <NAME> --env staging` for each of
   - `VERIFIER_SECRET_KEY`: the key from step 1;
   - `VERIFIER_TOKEN`: the same value as the server's `VERIFIER_TOKEN`;
   - `SOLANA_RPC_URL`: a paid mainnet RPC (its own API key, if the provider allows);
   - `TELEGRAM_BOT_TOKEN`, `ALERT_TELEGRAM_CHAT_ID`: the environment's bot and admin chat, so it reports refusals and renewals itself;
   - optional, step 2's seed: `BITREFILL_CLIENT_ID`, `BITREFILL_CLIENT_SECRET`.
     `PROGRAM_ID` and `BITREFILL_CLIENT_NAME` are set per environment in `wrangler.jsonc`.
4. **Deploy:** `pnpm deploy:staging` (or `pnpm deploy:production`) in `apps/verifier`. The first deploy creates the KV namespace (wrangler may offer to write its id into `wrangler.jsonc`: either way is fine) and the daily cron. It prints the Worker's address; `curl -X POST https://<it>/cosign` answers 401. `pnpm dlx wrangler@4.162.0 tail --env staging` follows its answers. With an API token instead of `wrangler login`, it needs Workers Scripts and Workers KV Storage, Edit.
5. **The server:** add `VERIFIER_URL=https://<it>/cosign` and `VERIFIER_TOKEN` to the `.env`, then `pm2 reload`.
6. **The owner names it** in the Admin panel: Program → Name a verifier, with step 1's address.

**If the Worker breaks** (or refuses something it shouldn't), the owner removes the verifier in the Admin panel, one wallet transaction: everything settles as before at once. Settlements it refused are `stuck`; press **Retry now** on each (deploy/RUNBOOK.md).

## Updating

CI deploys each branch once its tests pass. By hand, as the site user: `bash deploy/remote-deploy.sh staging` (or `main`). The script refuses if a tracked file was edited on the VM, installs dependencies before restarting anything (and puts the old source back if that fails), reloads, and passes only if `/health` answers from one steady process it started. Its last line names the commit and the one it replaced. The first deploy after this script changes still runs the old copy, which bash already has open.

The server runs database migrations on start. Keep it at one instance (a second process against the same database refuses to start). A reload waits for purchases in progress, up to pm2's `kill_timeout` of 3 minutes. After changing `deploy/ecosystem.config.cjs`: `pm2 startOrReload deploy/ecosystem.config.cjs && pm2 save`.

**Going back:** a failed deploy prints the command, `bash deploy/remote-deploy.sh <branch> <earlier commit>`. Migrations stay: check `git diff <earlier> <failed> -- apps/server/src/Db.ts` first. A new table, or a new nullable or defaulted column, doesn't bother the old code; anything else means fixing forward.

## Upgrading a program

In place: same address, same accounts, new code, so balances never move. The program reserves spare bytes in its accounts and records a layout number, so an upgrade may add a field in the spare bytes; one that changes a layout must also make the older build refuse the new accounts. A release goes to staging's program first, and to production's only after staging has sold with it. The operator uploads the build; the upgrade authority's wallet signs only the upgrade, in the Admin panel, so its key never needs to be on the operator's Mac.

1. **Keep the build running now:** `solana program dump <program> ~/luckout-so/<environment>-before-<date>.so --url "$RPC"`.
2. **The new build** from CI, its hash checked (step 1 of [A new program](#a-new-program-staging-then-production)).
3. **Pause** (Admin → Pause the program, or the guardian: [Pausing in an emergency](#pausing-in-an-emergency)), and wait until nothing is at `admit` and pending Draws have finished.
4. **Upload it** from the operator's Mac. The upload key pays the buffer's rent (`solana rent <bytes of luckout.so>`), which the upgrade hands back to the upgrade authority:
   ```sh
   U=~/.luckout/solana-<environment>-upload.json
   solana program write-buffer ~/luckout-so/<environment>-<commit>/luckout.so -k $U \
     --url "$RPC" --with-compute-unit-price 20000 --max-sign-attempts 50 --use-rpc     # prints the buffer's address
   solana program set-buffer-authority <buffer> --new-buffer-authority <upgrade authority> -k $U --url "$RPC"
   ```
   If the build is bigger than the program's room (the panel says so in step 5), grow the program first; on mainnet anyone may pay for that: `solana program extend <program> <bytes> -k $U --url "$RPC"`.
5. **Upgrade** in the Admin panel: Program → Upgrade the program → paste the buffer → Check the build. The new build's hash must equal the one in CI's summary for the commit. Then the upgrade authority's wallet signs; the panel refuses a transaction that does anything but upgrade this program from that buffer.
6. **Check:** `solana program show <program>`; `solana-verify verify-from-repo` (step 4 of [A new program](#a-new-program-staging-then-production)); the Admin panel reads the reserve, the caps and a customer as before; a small purchase settles and draws.
7. **Resume** in the Admin panel (the owner). If anything is wrong: upload the dumped build from step 1 the same way and upgrade to it.

### The advances release (ADR-0016)

It adds `advance` and `pay_refund`, and changes the Config and Checkout layouts within their spare bytes: every existing account loads as it is, with no advance and no refund owed. The server that uses them needs the upgraded program, so the order is:

1. **Extend** the program first: this build is about 22.5 KB bigger than the one before it (471,440 bytes against 448,944 with `cargo build-sbf --features staging`; take the exact figure from CI's build). The panel's Check the build says how many bytes are missing. About 0.12 SOL of rent at 5.08 SOL per MB.
2. **Upgrade** as above, paused, with nothing at `admit` or `pay`.
3. **Merge** the release into `staging`, so CI deploys the server. Until then the old server keeps working on the new program: it never advances, so it never needs to repay one.
4. **Resume**, and prove it with small money: a checkout bigger than the Pay Wallet's float (it shows one `advance` in the payment), and the Admin panel's advance and refund figures.

Going back after this release works while no Checkout has an advance or a pending refund (the Admin panel shows both as $0): an older build refuses only the Checkouts that advanced. With either outstanding, fix forward.

### The MagicBlock release (ADR-0017)

Draws take their randomness from MagicBlock's VRF instead of ORAO's. Config, Customer and Checkout layouts don't change, so every live account loads as it is. Each round's value sits in a new, short-lived Randomness account. This build can't finish a round asked of ORAO, and the new server can't settle on the old program, so they go out together, with no Checkout open:

1. **Pause** (Admin → Pause the program), and wait until no Checkout is open. Those already admitted settle and draw from ORAO as before, usually within minutes. On the VM, `psql "$DATABASE_URL" -c "SELECT step, count(*) FROM checkouts WHERE step NOT IN ('done', 'rejected') GROUP BY step"` must come back empty.
2. **Stop the server** (`pm2 stop luckout-api`), so nothing settles on the old rules mid-upgrade.
3. **Extend** the program: this build is about 11 KB bigger (482,520 bytes against 471,440 with `cargo build-sbf --features staging`; take the exact figure from CI's build), about 0.056 SOL of rent.
4. **Upgrade** as above. The smallest Lucky Checkout is already 0.5 USDC on staging.
5. **Deploy the server** from the same commit (`bash deploy/remote-deploy.sh staging <commit>`, or merge into `staging` with `DEPLOY_STAGING` on), then **Resume**.
6. **Prove it** with small money: a Lucky card answers with its code and its result together; its Draw Proof names MagicBlock's answer and checks; and the fee payer spent about 0.0005 SOL on the Draw beyond the transactions' fees. Note how long MagicBlock took (the settle's and the answer's slots, on Solana Explorer).

Going back means the ORAO build again, after another pause with no Checkout open: a round asked of MagicBlock can't be finished by it.

### The verifier release (ADR-0018)

It adds `set_verifier` and the verifier's three optional accounts on `settle` and `advance`, and takes 9 spare bytes of Config. No layout changes, so every live account loads as it is, and the server running now keeps working on the new program. In order:

1. **Extend** the program: this build is about 23 KB bigger, about 0.12 SOL of rent. Locally, `cargo build-sbf --features staging` gives 506,200 bytes against 482,520. Take the exact figure from CI's build; the panel's Check the build says how many bytes are missing.
2. **Upgrade** as above.
3. **Merge** the release into `staging`, so CI deploys the server. From then on every payment names its Checkout. With no verifier named, nothing else changes.
4. **Set up the Worker** and the server's two settings ([The verifier](#the-verifier-adr-0018), steps 1–5).
5. **Wait until no Checkout paid before step 3 is still waiting to settle** (its payment names no Checkout, so the verifier would refuse it): on the VM, `psql "$DATABASE_URL" -c "SELECT count(*) FROM checkouts WHERE step IN ('delivery', 'settle') AND updated_at < '<when step 3 deployed>'"` comes back 0.
6. **The owner names the verifier** in the Admin panel.
7. **Prove it** with small money: a Normal card (its settle is co-signed: `wrangler tail` shows a 200), and a checkout bigger than the Pay Wallet's float (its advance is co-signed too). The Program card shows the verifier.

Going back: remove the verifier first (Admin panel), then roll back as usual. A rolled-back build ignores the verifier anyway.

## Pausing in an emergency

- **Stop sales** (Admin panel, any admin): the server stops taking purchases at once. No wallet.
- **The guardian**, from the operator's Mac: the program refuses every new Checkout, whoever sends it, without waiting on the owner. Settling, Draws, Reclaims, deposits and withdrawals go on.
  ```sh
  RPC_URL="$RPC" PROGRAM_ID=<program> GUARDIAN_KEY=~/.luckout/solana-<environment>-guardian.json node apps/server/scripts/solana-pause.ts
  ```
- **The owner** pauses in the Admin panel too, and only the owner resumes.

## Logs

`pm2 logs luckout-api` (add `--lines 200` for more). pm2-logrotate is installed per site user (`pm2 install pm2-logrotate`, `max_size 20M`, `retain 14`, `compress true`).

When something goes wrong with a purchase, see [RUNBOOK.md](RUNBOOK.md).

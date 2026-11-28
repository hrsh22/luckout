#!/bin/sh
# Copies MagicBlock's VRF program, its queue and its oracle's account from mainnet into the tests' fixtures, so the tests
# run against MagicBlock's real code (ADR-0017). Run once before `cargo test`; CI runs it too.
set -eu
cd "$(dirname "$0")/luckout/tests/fixtures"
VRF=Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz
ORACLE=vrfkfM4uoisXZQPrFiS2brY4oMkU9EWjyvmvqaFd5AS
QUEUE=$(solana find-program-derived-address "$VRF" string:queue "pubkey:$ORACLE" u8:0 | cut -d' ' -f1)
DATA=$(solana find-program-derived-address "$VRF" string:oracle "pubkey:$ORACLE" | cut -d' ' -f1)
solana program dump -u m "$VRF" magicblock_vrf.so >/dev/null
solana account -u m "$QUEUE" --output json-compact -o magicblock_queue.json >/dev/null
solana account -u m "$DATA" --output json-compact -o magicblock_oracle.json >/dev/null
echo "MagicBlock's program $(wc -c < magicblock_vrf.so | tr -d ' ') bytes; queue $QUEUE; oracle $ORACLE"

# Security

Pacer holds encrypted hot-wallet keys so copy trades can execute instantly
in Telegram chat. Security is the product's highest priority.

## Key handling

- Per-user Solana keypairs, encrypted at rest with AES-256-GCM (random IV,
  auth tag, versioned format). Only ciphertext is stored.
- The master key lives only in the host's secret store
  (`WALLET_MASTER_KEY`), never in code, logs, or this repository.
  Losing or changing it makes existing wallets impossible to retrieve — back it up.
- Keys are decrypted in memory only at the moment of signing or export,
  and the buffer is wiped afterwards. Secrets are never logged.
- Before signing or showing an exported key, the decrypted keypair's
  public key is verified against the stored wallet address; a mismatch
  stops the operation and shows nothing.
- Export is gated behind an explicit warning + confirmation and is
  audit-logged. Pacer will never ask for your key or seed phrase.

## Money movement

- Trades and withdrawals are idempotent: one confirmation intent executes
  at most once, even under double-taps, webhook replays, or restarts.
  Idempotency keys are ownership-checked — another user can never reset
  or reuse your failed trade.
- Quotes are bound to the authorized trade before signing: a buy may not
  spend more than the authorized size plus a 1% tolerance, the quoted
  minimum-out must be at least 90% of the quoted output, the built
  transaction's quote must not drift materially from the shown quote,
  and sell fees may not exceed proceeds.
- Built transactions are inspected before signing: exactly one required
  signer (the user's wallet), no plain SOL transfers, no token
  approve/set-authority/close-account instructions in the static account
  keys, and instructions whose program is only reachable through an
  address lookup table are refused as unverifiable. This is a denylist
  over static keys, not a full transaction decode — see
  `docs/AUDIT.md` for the exact limits.
- The signed transaction's signature is persisted before submission, and
  the submitted signature must equal it; a mismatch is treated as an
  unknown outcome. Unknown outcomes are never auto-retried, and error
  wording never claims "no money moved" for a submit-stage failure.
- Stale pending trades (no signature), stuck executing limit orders, and
  held auto-sell claims are reaped by the monitor instead of hanging.
- Automation guards (pause, per-wallet toggles, daily cap, order/plan
  state, signal freshness) are re-checked inside the per-user trade
  lock at execution time.
- Withdrawals are rate-limited and show the full destination address on
  a confirmation screen before anything moves. A global per-user rate
  limit (30 updates/minute) applies to all bot interactions.
- Token amounts and on-chain base units are handled as strings/bigints.
  Dollar display, cost basis, and PnL figures use floating-point numbers
  (rounded for display); they never decide how many base units move —
  the quote binding above does.

## Known limits

See `docs/AUDIT.md`: no PIN/step-up auth yet (a compromised Telegram
account can operate the bot — pause and small balances are the
mitigation), single-replica assumptions for in-process locks and flow
state, and the transaction-inspection limits described above.

## Reporting

Found a vulnerability? Please report it privately: use GitHub's private
vulnerability reporting / security advisories for this repository if
enabled, otherwise contact the maintainer through GitHub without posting
sensitive details in a public issue. Do not test against other users'
wallets or funds.

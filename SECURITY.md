# Security notes

Milestone Veil is a hackathon project for BNB Smart Chain testnet with mock
confidential tokens. It must never hold real funds in its current form.

## Privacy invariants

1. Events carry no amounts and no amount handles.
2. Public views return titles, evidence hashes, status, and timestamps only.
3. Milestone amounts and payouts are ACL granted to the builder only.
4. The budget is ACL granted to the funder, plus an auditor only when the
   funder explicitly grants selective disclosure.
5. Remaining and allocated handles are contract only. The remaining handle
   is deliberately distinct from the budget handle, and a cancel grants the
   funder the refund amount actually transferred, never the internal
   remaining handle.
6. Public proofs reveal single booleans through KMS public decryption.
   Finalization is bound to the exact handle requested for that grant and
   consumes it; approvals and cancellations invalidate earlier booleans.
7. Payout solvency is escrow-backed: the recorded budget is the amount
   `confidentialTransferFrom` actually moved into the vault, and approvals
   and refunds book the token's returned `transferred` amount.
8. Funder, builder and reviewer are pairwise distinct addresses; an auditor
   differs from all three. Utilization proofs are funder-requested coarse
   bands (25/50/75/100 percent) only.

## Known limits

1. ACL grants cannot be revoked in the current Zama model, so auditor grants
   must be treated as permanent for that budget handle.
2. Timing, milestone count, titles, and approval cadence are public metadata.
   Amount privacy does not hide program existence or pace.
3. Utilization proof arithmetic cross-multiplies in euint128, so amounts
   near the euint64 ceiling no longer overflow. Amounts themselves are still
   euint64: a requested budget or milestone above the token's representable
   range cannot be expressed.
4. ERC-7984 operators have no per-call amount cap while authorized. The
   funder must set the vault as operator for a short window only, revoke it
   immediately after `createGrant`, and decrypt the budget handle to confirm
   the escrow landed: an underfunded escrow settles as encrypted zero (or a
   capped amount) instead of reverting, by design.
5. The vault trusts the immutable token set at deployment to return honest
   `transferred` handles and to move exactly that amount. A malicious or
   broken token breaks payout accounting; deploy only against the official
   cUSDC mock on BSC testnet.
6. Encrypted zero budgets and milestone amounts cannot be rejected without
   leaking, so they settle as zero payouts indistinguishable onchain. The
   frontend must warn from decrypted values it is authorized to see.
7. The frontend uses the Zama SDK relayer flow and EIP 712 permits.
   Encryption currently runs on the main thread for static hosting, so
   sealing may take time. Never enter a seed phrase or private key.
8. No audit has been performed. Do not deploy to mainnet without independent
   review of the contract, ACL usage, and token integration.

## Reporting

Open a private issue with the repository owner for suspected privacy leaks.
Never include private keys, seed phrases, or real fund details in a report.

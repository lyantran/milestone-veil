# Security notes

Milestone Veil is a hackathon project for BNB Smart Chain testnet with mock
confidential tokens. It must never hold real funds in its current form.

## Privacy invariants

1. Events carry no amounts and no amount handles.
2. Public views return titles, evidence hashes, status, and timestamps only.
3. Milestone amounts and payouts are ACL granted to the builder only.
4. The budget is ACL granted to the funder, plus an auditor only when the
   funder explicitly grants selective disclosure.
5. Remaining and allocated handles are contract only.
6. Public proofs reveal single booleans through KMS public decryption.

## Known limits

1. ACL grants cannot be revoked in the current Zama model, so auditor grants
   must be treated as permanent for that budget handle.
2. Timing, milestone count, titles, and approval cadence are public metadata.
   Amount privacy does not hide program existence or pace.
3. Utilization proof arithmetic multiplies encrypted values. Very large
   amounts near the euint64 ceiling could overflow and must be bounded before
   any production use.
4. The frontend simulator is local and illustrative. Production decryption
   must use the Zama relayer flow with EIP 712 permits and strict origin checks.
5. No audit has been performed. Do not deploy to mainnet without independent
   review of the contract, ACL usage, and token integration.

## Reporting

Open a private issue with the repository owner for suspected privacy leaks.
Never include private keys, seed phrases, or real fund details in a report.

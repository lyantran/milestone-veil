# Milestone Veil pitch

## One line

Public progress. Private pay. A confidential grant vault where everyone can
verify milestones ship and nobody can see what a builder earns.

## The pain

Grant programs publish amounts to prove accountability. That single choice
publishes builder income, budget splits, and negotiating positions forever.
The alternative today is a spreadsheet and trust. Neither option is good.

## The product

Milestone Veil seals every amount as an FHE ciphertext on BNB Smart Chain
testnet with the Zama Protocol. Titles, evidence hashes, decisions, and
timestamps stay public. Budget, milestone amounts, splits, remaining balance,
and payouts stay encrypted and are computed onchain in encrypted form.

Three design choices make confidentiality structural rather than cosmetic:

1. Branchless solvency gate. Approval pays `select(amount ≤ remaining,
   amount, 0)`. An unaffordable approval settles as encrypted zero instead of
   reverting, so transaction success never leaks affordability.
2. Reviewer blindness. Amounts are granted to the builder only. The reviewer
   judges evidence and quality with no price anchor and no favoritism channel.
3. Proof without disclosure. Anyone can verify one solvency boolean and one
   utilization band boolean through KMS public decryption. Auditors can be
   granted the budget handle only, while milestone amounts stay builder only.

Fairness is built in. A rejected milestone can be appealed once with fresh
evidence, and the sealed amount cannot change during appeal. A funder can
cancel and receive the sealed remainder back without revealing it.

## Why now

Confidential token standards and FHE coprocessors finally make encrypted
computation practical on a public chain. Grants are the perfect first wedge
because accountability and income privacy collide there every single day.

## Market wedge

DAO grant programs, ecosystem funds, hackathon prize vaults, and builder
retainers all share the same tension. Milestone Veil starts with grants and
extends naturally to confidential payroll, bounty escrow, and milestone based
procurement.

## Ask

Judge the demo by switching roles. Public sees progress. Builder sees pay.
Reviewer sees work. Auditor sees budget. Nobody sees everything.

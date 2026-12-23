# Three minute demo script

## 0:00 Real deployment

Open the hosted app, connect Rabby on BSC testnet chain 97, and show the
deployed MilestoneVeil address plus BscScan link. State clearly: testnet,
mock cUSDC, no real funds.

## 0:25 Fund the vault

Mint USDCMock, shield it into cUSDC, then create a grant with three distinct
wallets: funder, builder and reviewer. Show the short operator window,
encrypted budget input, escrow transaction and immediate operator revoke.
Decrypt the budget as funder to prove the escrow landed.

## 1:00 Seal milestones

Add milestones with evidence hashes. The builder decrypts their own amount.
Switch to reviewer and show the same milestone sealed. The reviewer judges
work, not price.

## 1:35 Approve and payout

Approve as reviewer. Show the confidential payout transaction, then switch
to builder and decrypt the payout. Public state shows progress and decision
time, never the amount.

## 2:05 Branchless solvency gate

Approve a milestone above the remaining sealed budget. The transaction
succeeds and pays encrypted zero instead of reverting, so the chain does
not become an affordability oracle.

## 2:30 Proofs and auditor

Request and finalize the public solvency boolean through KMS decryption.
Show a coarse utilization band. Grant an auditor and decrypt only the
budget; milestone amounts remain builder only.

## 2:50 Close

Show reject and one appeal if time permits. Close on: public progress,
private pay, real escrow, one public solvency bit.

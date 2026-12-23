# Milestone Veil

**Public progress. Private pay.**

A confidential grant vault for builders, built for the **BNB Chain Privacy
Hackathon, Zama track (Confidential Onchain Finance)** on BNB Smart Chain
testnet (chain 97) with the Zama Protocol (FHE).

![Milestone Veil demo](docs/demo.svg)

## The problem

Grant programs face a bad trade. Publish every amount and you publish every
builder's income, your negotiating position, and your full budget split.
Hide everything and nobody can verify the program actually ships.

Milestone Veil splits the difference with fully homomorphic encryption:

- **Public:** grant title, milestone titles, evidence hashes, approval
  history, timestamps, and one solvency boolean.
- **Sealed forever:** budget, milestone amounts, the split, remaining
  balance, and builder payouts. Every amount is an `euint64` ciphertext
  computed onchain. The contract never sees a plaintext number.

## Why confidentiality is the product, not a feature

1. **Branchless solvency gate.** Approving a milestone computes
   `payout = FHE.select(FHE.le(amount, remaining), amount, 0)`.
   An over-budget approval settles as an encrypted zero instead of
   reverting, so the chain never leaks whether the vault could afford it.
   A revert would be an oracle for the budget. Veil removes the oracle.
2. **Reviewer judges work, not price.** Milestone amounts are ACL-granted
   to the builder only. The reviewer who approves never receives decrypt
   rights, which kills anchoring and favoritism by price.
3. **Selective auditor disclosure.** The funder can ACL-grant an auditor
   the budget handle only. Milestone amounts stay builder-only even then.
4. **Public solvency proof.** Anyone can request proof that
   `allocated <= budget`. Only that boolean becomes publicly decryptable
   via the Zama KMS; it is finalized onchain with `FHE.checkSignatures`,
   bound to the exact handle requested for that grant so proofs cannot be
   replayed or transplanted between grants.
5. **Escrow-backed solvency.** The budget is not a declared number:
   `createGrant` pulls the encrypted budget from the funder via ERC-7984
   `confidentialTransferFrom` and records the amount that actually arrived.
   An unfunded grant can never pay out of another grant's escrow, and
   approvals book the token's returned `transferred` amount, so a silent
   token-layer shortfall never inflates `allocated`.

## How it works

```text
Funder    token.setOperator(vault, shortExpiry), createGrant(encBudget)
            vault pulls escrow via confidentialTransferFrom and records
            the amount that actually arrived as the budget; funder then
            revokes the operator and decrypts the budget to confirm it
Funder    addMilestone(title, evidenceHash, encAmount)   builder-only ACL
Reviewer  approveMilestone(id)
            sufficient = FHE.le(amount, remaining)       encrypted check
            payout     = FHE.select(sufficient, amount, 0)
            remaining -= payout ; allocated += payout    encrypted math
            token.confidentialTransfer(builder, payout)  ERC-7984
Builder   decrypt own amount and payout (EIP-712 permit, KMS ACL)
Anyone    requestSolvencyProof -> publicDecrypt boolean -> finalize
Funder    requestUtilizationProof(25/50/75/100 percent band only)
```

Events carry no amounts and no amount handles. Public views return
progress only. Handle views exist solely for ACL-authorized decryption.

## ACL matrix

| Handle | Funder | Builder | Reviewer | Auditor | Public |
|---|---|---|---|---|---|
| Budget | decrypt | no | no | decrypt if granted | no |
| Milestone amount | no | decrypt | no | no | no |
| Payout | no | decrypt | no | no | no |
| Remaining / allocated | no | no | no | no | no |
| Cancel refund actually transferred | decrypt | no | no | no | no |
| Solvency boolean | yes | yes | yes | yes | yes, after KMS proof |

## BSC testnet configuration (chain 97)

| Item | Value |
|---|---|
| Zama config | `ZamaBscConfig` from `@fhevm/solidity@0.14.9` |
| Confidential token | Official Zama `cUSDCMock` ERC-7984 `0xbD875FBC6048461f703691793049Da082CeF9e78` |
| ACL | `0x9Adac873Ae2f737AF011f0778305Cff0B220ac36` |
| Coprocessor | `0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08` |
| KMS verifier | `0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB` |
| Wrapper registry | `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43` |
| Relayer | Zama testnet relayer, `bscTestnet` preset in `@zama-fhe/sdk` |

Note: there is no cUSDT wrapper on BSC testnet yet, so the demo settles in
Zama's official cUSDC mock. The vault is token-agnostic: pass any ERC-7984
token to the constructor.


## Architecture

```mermaid
flowchart LR
  F[Funder seals budget] --> V[MilestoneVeil vault]
  F --> M[Sealed milestones]
  M --> V
  R[Reviewer approves blind] --> V
  V -->|branchless gate| T[ERC 7984 confidential transfer]
  T --> B[Builder decrypts own pay]
  V -->|one boolean| K[Zama KMS public decryption]
  K --> P[Public solvency proof]
  A[Auditor] -->|budget handle only| V
```

## Why this scores on the Zama track

| Judging lens | Milestone Veil answer |
|---|---|
| Confidentiality is essential | Grant pay is income. Removing encryption destroys the product promise. |
| Real FHE computation | Encrypted comparison, selection, addition, subtraction, and multiplication run onchain. |
| Clear disclosure design | Five roles, one ACL matrix, selective auditor grant, boolean only public proofs. |
| Working product shape | Real Rabby app, deploy from browser, escrow accounting, tests, CI, pitch, and demo script. |
| Distinctive mechanism | Branchless solvency gate removes the affordability oracle that naive designs leak. |

## Comparison

| Approach | Progress proof | Pay privacy | Reviewer price bias | Auditor access |
|---|---|---|---|---|
| Public multisig grants | strong | none | high | full |
| Spreadsheet plus trust | weak | strong | medium | manual |
| Generic shielded payroll | weak | strong | not applicable | unclear |
| Milestone Veil | strong | strong | removed by ACL | selective |

## Fairness and lifecycle

Rejected milestones can be appealed once with fresh evidence while the sealed
amount stays fixed. Funders can rotate reviewers without granting decrypt
rights, cancel a grant for a sealed refund, and publish a utilization band
proof that reveals progress share without revealing amounts. Funder, builder
and reviewer must be distinct addresses and an auditor must differ from all
three, so one wallet holding two roles cannot merge their ACL visibility or
approve its own payout. Utilization bands are coarse (25/50/75/100 percent)
and funder-requested only, so nobody can binary-search the exact utilization
ratio. Proof booleans are invalidated whenever an approval or cancellation
moves funds, so the public never reads a stale snapshot as current.

## Pitch and demo

Read [docs/PITCH.md](docs/PITCH.md) for the submission narrative and
[docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) for the three minute video flow.
Security limits are documented honestly in [SECURITY.md](SECURITY.md).

## Quick start

```bash
npm install
npm run compile   # solc viaIR compile against @fhevm/solidity, writes artifacts/
npm test          # 23 model tests: escrow, solvency gate, ACL, proof binding
npm run build:frontend
npm run demo      # serve the real app at http://localhost:4173
```

Deploy to BSC testnet (needs a funded testnet wallet; signing is manual):

```bash
cp .env.example .env   # set RPC + deployer key for testnet only
npm run deploy:bsc-testnet
```

## What is real, what is mock, what is blocked

- **Real:** `contracts/MilestoneVeil.sol` is genuine Zama FHE Solidity
  (`ZamaBscConfig`, `FHE.fromExternal` input proofs, `FHE.le/select/sub/add`,
  ACL grants, KMS `checkSignatures`). It compiles cleanly with solc 0.8.28
  viaIR against `@fhevm/solidity@0.14.9`: 12,012 bytes bytecode, 66 ABI entries.
- **Real app:** `frontend/` is a static browser app using Rabby through
  EIP-6963, ethers v6 and `@zama-fhe/sdk@3.10.0` with the `bscTestnet`
  preset. It deploys or loads a vault, verifies the official cUSDC mock,
  mints and shields test tokens, encrypts budgets and milestone amounts,
  escrows real confidential tokens, and drives approve, reject, appeal,
  auditor grant, reviewer rotation, cancel refund, role decryption and
  KMS solvency and utilization proofs. Every transaction links to BscScan
  testnet. There is no simulator role switcher: the five roles come from
  the connected address and grant state.
- **Tests:** 23 contract model tests including a 200 round pooled escrow
  invariant fuzz, plus 5 frontend tests for roles, amount parsing,
  evidence hashes, Rabby selection and ABI coverage.
- **Waiting for wallet signature:** the upgraded contract has not yet
  been deployed from this workspace. The app is prepared to deploy it on
  BSC testnet and stop at the Rabby popup. Estimated deploy gas was
  2,090,907 at the checked gas price, about 0.000209 tBNB. A complete
  grant then needs three distinct wallets for funder, builder and
  reviewer, plus an optional fourth auditor wallet.
- **Submission update pending:** do not replace the existing HackQuest
  submission until the deployed contract address, demo transactions and
  new video are verified and approved.

## Repository layout

```text
contracts/MilestoneVeil.sol   FHE grant vault (BSC testnet)
frontend/                     real Rabby and Zama SDK browser app
docs/PITCH.md                 submission pitch
docs/DEMO_SCRIPT.md           three minute video script
SECURITY.md                   privacy invariants and known limits
.github/workflows/ci.yml      compile and test on every push
scripts/compile.js            solc compile + artifact export
scripts/deploy.js             BSC testnet deploy (manual signing)
test/veil-model.test.js       solvency gate + ACL + privacy split tests
docs/demo.svg                 demo screenshot artwork
```

## License

MIT

## Live demo and testnet deployment

- Demo (GitHub Pages): https://lyantran.github.io/milestone-veil/frontend/
- Network: BNB Smart Chain testnet (chain 97), Rabby Wallet, tBNB gas only, mock tokens, no real funds.
- MilestoneVeil vault: [`0x43e0bcD7D8Ca0194BBA89964d0AEd3b44a07E55e`](https://testnet.bscscan.com/address/0x43e0bcD7D8Ca0194BBA89964d0AEd3b44a07E55e)
- Deploy transaction: [`0xdd257eca76de4d6833f62b90f9b18e0f3de0b23bc511874b4eb45baf781a503`](https://testnet.bscscan.com/tx/0xdd257eca76de4d6833f62b90f9b18e0f3de0b23bc511874b4eb45baf781a503) (block 150189280, confirmed)
- cUSDC mock (ERC-7984): `0xbD875FBC6048461f703691793049Da082CeF9e78`
- USDCMock (underlying): `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`

Demo flow: connect Rabby on BSC testnet (the app adds chain 97 via `wallet_addEthereumChain` before switching if needed), load or deploy the vault, mint USDCMock, shield into cUSDC, authorize the vault as operator for a short window, create a sealed grant, add sealed milestones, then reviewer approval pays the builder with amounts sealed end to end.

Submission status: demo and deployment are live; external submission/posting is prepared but not sent pending owner approval.

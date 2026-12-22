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
   via the Zama KMS; it is finalized onchain with `FHE.checkSignatures`.

## How it works

```text
Funder    shield cUSDC mock -> vault, createGrant(encBudget)
Funder    addMilestone(title, evidenceHash, encAmount)   builder-only ACL
Reviewer  approveMilestone(id)
            sufficient = FHE.le(amount, remaining)       encrypted check
            payout     = FHE.select(sufficient, amount, 0)
            remaining -= payout ; allocated += payout    encrypted math
            token.confidentialTransfer(builder, payout)  ERC-7984
Builder   decrypt own amount and payout (EIP-712 permit, KMS ACL)
Anyone    requestSolvencyProof -> publicDecrypt boolean -> finalize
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
| Working product shape | Contract, role simulator, deploy script, tests, CI, pitch, and demo script. |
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
proof that reveals progress share without revealing amounts.

## Pitch and demo

Read [docs/PITCH.md](docs/PITCH.md) for the submission narrative and
[docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) for the three minute video flow.
Security limits are documented honestly in [SECURITY.md](SECURITY.md).

## Quick start

```bash
npm install
npm run compile   # solc viaIR compile against @fhevm/solidity, writes artifacts/
npm test          # logic model tests: solvency gate, ACL matrix, public split
npm run demo      # serve the role-view demo at http://localhost:4173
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
  viaIR against `@fhevm/solidity@0.14.9`: 9,714 bytes bytecode, 51 ABI entries.
- **Mock:** `frontend/index.html` is an interactive local simulator of the
  five role views (public, builder, funder, reviewer, auditor) with live
  approve, reject, appeal, seal, cancel, and decrypt interactions that mirror
  contract semantics. `test/veil-model.test.js` pins those semantics in a JS
  model with 12 tests including a 200 round invariant fuzz, because FHE
  execution needs the Zama coprocessor or the fhEVM Hardhat mock.
- **Blocked on wallet signature:** live BSC testnet deployment and the
  end-to-end encrypted-input flow need the builder to sign with a funded
  testnet wallet. That step is intentionally not automated. The deploy
  script is ready and stops before sending without credentials.
- **Not done yet:** HackQuest submission, 3-minute video, X thread.
  X posting requires explicit approval of the exact text.

## Repository layout

```text
contracts/MilestoneVeil.sol   FHE grant vault (BSC testnet)
frontend/index.html           interactive role simulator, five views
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

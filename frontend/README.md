# Milestone Veil frontend (real app)

Static browser app wired to the real `MilestoneVeil` contract on BNB Smart
Chain testnet (chain 97) with `@zama-fhe/sdk@3.10.0` (ethers adapter, web
relayer, `bscTestnet` preset) and ethers v6. Wallets are discovered through
EIP-6963 with Rabby preferred; the chain is switched or added as 97 before
any signature.

## Build and serve

```bash
npm install            # repo root, installs ethers, @zama-fhe/sdk, esbuild
node frontend/build.mjs
npm run demo           # serves frontend/ at http://localhost:4173
node --test frontend/test/lib.test.mjs
```

`frontend/dist/app.js` is the esbuild bundle. Serve the whole `frontend/`
folder on any static host; append `?vault=0x...` to deep-link a deployment.

## Flow

1. Connect Rabby (or another EIP-6963 wallet) on chain 97.
2. Deploy a new vault from the page, or load an existing address. Loading
   verifies contract code exists and `token()` is Zama's official cUSDC
   mock `0xbD875FBC6048461f703691793049Da082CeF9e78`.
3. Mint USDCMock (the app static-call probes `mint(address,uint256)` then
   `mint(uint256)` and only sends a signature that simulates OK) and shield
   it into cUSDC via `WrappedToken.shield` (approve then wrap when needed).
4. Create a grant: the app authorizes the vault as ERC-7984 operator for
   30 minutes, encrypts the budget as `euint64` bound to the vault and the
   funder, signs `createGrant` (which escrows the budget from the funder
   balance and records what actually arrived), then revokes the operator
   right. Funder, builder and reviewer must be distinct addresses.
5. Add milestones the same way. Approve, reject, submit evidence and the
   one appeal are real contract calls, gated in the UI by the connected
   address's actual role.
6. Decrypt budget (funder or granted auditor), milestone amount and payout
   (builder), the cancel refund (funder), and your own cUSDC balance
   through SDK user decryption; the wallet signs the EIP-712 permit and
   the KMS enforces the ACL.
7. Solvency (anyone) and utilization (funder only, coarse 25/50/75/100
   percent bands) proofs run request, KMS public decryption of the boolean
   handle, then `finalize*Proof` with the decryption proof. Pending
   handles are read back from `solvencyProofHandle` /
   `utilizationProofHandle`, so a finalize can resume after a reload.
8. Grant an auditor, rotate the reviewer, or cancel for a sealed refund.
   Every transaction is listed with signing, pending, confirmed or failed
   status and a BscScan testnet link.

## Roles

Five roles, all derived from chain state: Public (everyone), Funder,
Builder and Reviewer from the grant struct, Auditor from
`auditorGranted[grantId][account]`. There is no simulator role switcher;
switch accounts in the wallet to act as another role.

## Limits

- Testnet only, mock tokens, tBNB gas. Nothing is signed without the
  wallet owner's approval; this code never holds a private key.
- Encryption runs on the main thread (`offloadEncrypt: false`) so the
  static bundle needs no separate worker file; sealing can take a while.
- ERC-7984 operator rights have no per-call amount cap while authorized.
  The app uses a 30 minute window and revokes right after escrow, and the
  revoke can also be sent manually from the funding panel.
- An underfunded escrow settles as encrypted zero or a capped amount
  instead of reverting, and that actual amount becomes the budget.
  Decrypt the budget after creation to confirm it landed in full.
- `src/veilArtifact.js` is generated from `artifacts/MilestoneVeil.json`;
  regenerate it after recompiling the contract.

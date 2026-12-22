# Three minute demo script

## 0:00 Hook

Open on the public view. Say: this grant is fully accountable and fully
private at the same time. Point at approved milestones, evidence hashes, and
sealed amounts. Nothing on this screen reveals pay.

## 0:30 Reviewer blindness

Switch to reviewer. Approve milestone three live. Emphasize that the reviewer
never received decrypt rights, so quality was judged without a price anchor.
Show the public timeline gaining one decision and zero amount data.

## 1:10 Builder decrypt

Switch to builder and decrypt. Only builder amounts and payouts appear.
Switch back to public and show the same screen sealed again. Same chain state,
different ACL, different truth surface.

## 1:45 Branchless gate

Seal a new milestone larger than the remaining budget and approve it. The
transaction succeeds and pays encrypted zero. Explain why a revert would leak
the budget through a simple affordability oracle, and why Veil removes it.

## 2:20 Proofs and auditor

Show the solvency boolean and the utilization band. Switch to auditor and
decrypt the budget only. Milestone amounts remain sealed even for the auditor.

## 2:45 Close

Reject a milestone, appeal it once with fresh evidence, then close on the
line: public progress, private pay. Mention BSC testnet, Zama FHE, ERC 7984
settlement, and that deployment signing is the only manual step left.

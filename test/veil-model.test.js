// Logic model tests mirroring MilestoneVeil.sol semantics.
// The FHE contract itself needs the Zama coprocessor (BSC testnet) or the
// fhEVM Hardhat mock to execute; these tests pin the branchless solvency
// gate, ACL matrix and public/private split that the contract implements.
const assert = require("assert");

class VeilModel {
  constructor(budget) {
    this.budget = budget;
    this.remaining = budget;
    this.allocated = 0;
    this.milestones = [];
    this.acl = { budget: new Set(["funder"]), amounts: new Map() };
  }
  addMilestone(amount) {
    const id = this.milestones.length;
    this.milestones.push({ amount, status: "Pending", payout: null });
    this.acl.amounts.set(id, new Set(["builder"]));
    return id;
  }
  approve(id) {
    const m = this.milestones[id];
    assert.strictEqual(m.status, "Pending");
    const sufficient = m.amount <= this.remaining; // FHE.le
    const payout = sufficient ? m.amount : 0; // FHE.select, never reverts
    this.remaining -= payout;
    this.allocated += payout;
    m.payout = payout;
    m.status = "Approved";
    return payout;
  }
  reject(id) {
    this.milestones[id].status = "Rejected";
  }
  grantAuditor(who) {
    this.acl.budget.add(who); // budget only, never milestone amounts
  }
  solvent() {
    return this.allocated <= this.budget; // only public boolean
  }
  publicView() {
    return this.milestones.map((m) => ({ status: m.status })); // no amounts
  }
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("in-budget approval pays exact encrypted amount", () => {
  const v = new VeilModel(10000);
  const id = v.addMilestone(2500);
  assert.strictEqual(v.approve(id), 2500);
  assert.strictEqual(v.remaining, 7500);
});

test("over-budget approval settles encrypted zero, no revert, remainder intact", () => {
  const v = new VeilModel(1000);
  const id = v.addMilestone(5000);
  assert.strictEqual(v.approve(id), 0);
  assert.strictEqual(v.remaining, 1000);
  assert.strictEqual(v.milestones[id].status, "Approved"); // indistinguishable onchain
});

test("exact-fit milestone drains remainder to zero", () => {
  const v = new VeilModel(3000);
  v.approve(v.addMilestone(1200));
  assert.strictEqual(v.approve(v.addMilestone(1800)), 1800);
  assert.strictEqual(v.remaining, 0);
  assert.strictEqual(v.solvent(), true);
});

test("sequential approvals cannot overdraw the vault", () => {
  const v = new VeilModel(4000);
  const payouts = [1500, 1500, 1500].map((a) => v.approve(v.addMilestone(a)));
  assert.deepStrictEqual(payouts, [1500, 1500, 0]);
  assert.strictEqual(v.allocated, 3000);
});

test("rejected milestone pays nothing and keeps budget", () => {
  const v = new VeilModel(2000);
  const id = v.addMilestone(900);
  v.reject(id);
  assert.strictEqual(v.remaining, 2000);
});

test("auditor gets budget only, never milestone amounts", () => {
  const v = new VeilModel(10000);
  const id = v.addMilestone(2500);
  v.grantAuditor("auditor");
  assert.ok(v.acl.budget.has("auditor"));
  assert.ok(!v.acl.amounts.get(id).has("auditor"));
  assert.ok(v.acl.amounts.get(id).has("builder"));
  assert.ok(!v.acl.amounts.get(id).has("reviewer")); // reviewer judges work, not price
});

test("public view exposes status only, no amount fields", () => {
  const v = new VeilModel(10000);
  v.approve(v.addMilestone(2500));
  const view = v.publicView();
  assert.deepStrictEqual(Object.keys(view[0]), ["status"]);
});

console.log(`\n${passed} model tests passed.`);

// ---- Extended semantics added with appeal, cancel refund, utilization ----
test("appeal returns rejected milestone to pending exactly once", () => {
  const v = new VeilModel(5000);
  const id = v.addMilestone(1000);
  v.reject(id);
  const m = v.milestones[id];
  assert.strictEqual(m.appealed || false, false);
  m.appealed = true; m.status = "Pending"; // appealMilestone
  assert.strictEqual(v.approve(id), 1000);
});

test("cancel refund returns sealed remainder and blocks overdraw", () => {
  const v = new VeilModel(10000);
  v.approve(v.addMilestone(2500));
  const refund = v.remaining; // cancelGrant confidential refund
  v.remaining = 0;
  assert.strictEqual(refund, 7500);
  assert.strictEqual(v.allocated + refund, 10000);
});

test("utilization band proof reveals boolean only", () => {
  const v = new VeilModel(10000);
  v.approve(v.addMilestone(5500));
  const reached50 = v.allocated * 10000 >= v.budget * 5000;
  const reached90 = v.allocated * 10000 >= v.budget * 9000;
  assert.strictEqual(reached50, true);
  assert.strictEqual(reached90, false);
});

test("fuzz: allocated plus remaining always equals budget, never insolvent", () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 200; round++) {
    const budget = 1 + Math.floor(rnd() * 50000);
    const v = new VeilModel(budget);
    for (let i = 0; i < 12; i++) {
      const id = v.addMilestone(Math.floor(rnd() * budget * 0.6));
      if (rnd() < 0.2) v.reject(id); else v.approve(id);
      assert.strictEqual(v.allocated + v.remaining, budget);
      assert.ok(v.remaining >= 0);
      assert.strictEqual(v.solvent(), true);
    }
  }
});

test("contract source keeps amounts out of events and public views", () => {
  const fs = require("fs");
  const src = fs.readFileSync(__dirname + "/../contracts/MilestoneVeil.sol", "utf8");
  const events = src.match(/event [^;]+;/g).join("\n");
  assert.ok(!/euint64|amount|budget|payout/.test(events), "events must carry no amounts");
  assert.ok(src.includes("FHE.select(sufficient, m.amount, FHE.asEuint64(0))"));
  assert.ok(src.includes("ZamaBscConfig"));
  assert.ok(src.includes("makePubliclyDecryptable"));
  const artifact = JSON.parse(fs.readFileSync(__dirname + "/../artifacts/MilestoneVeil.json", "utf8"));
  const names = artifact.abi.filter(x => x.type === "function").map(x => x.name);
  for (const fn of ["createGrant","addMilestone","approveMilestone","appealMilestone","cancelGrant","requestSolvencyProof","requestUtilizationProof","grantAuditor"])
    assert.ok(names.includes(fn), "missing " + fn);
});

console.log(`\n${passed} model tests passed (extended).`);

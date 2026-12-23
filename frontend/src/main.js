import { ethers } from "ethers";
import {
  CHAIN_ID, C_USDC_ABI, C_USDC_MOCK, RPC_URL, USDC_MOCK, USDC_MOCK_ABI,
} from "./config.js";
import {
  ALL_ROLES, MILESTONE_STATUS, ZERO_HANDLE, classifyEvidence, deriveRoles,
  escapeHtml, explorerAddress, explorerTx, formatAmount, formatTimestamp,
  hasRole, parseAmount, shortAddress,
} from "./lib.js";
import { discoverWallets, ensureChain97, getChainId, pickPreferredWallet, requestAccounts } from "./wallet.js";
import {
  confidentialToken, decryptHandle, encryptAmount, publicDecryptWithProof,
  resetZamaSdk, wrappedToken,
} from "./zama.js";
import { VEIL_ABI, VEIL_BYTECODE } from "./veilArtifact.js";

const $ = (id) => document.getElementById(id);
const readProvider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);

const state = {
  wallets: [],
  eip1193: null,
  walletName: "",
  account: null,
  chainId: null,
  signer: null,
  vaultAddress: "",
  vaultTokenOk: false,
  grants: [],
  grantTotal: 0,
  selectedGrantId: null,
  milestones: [],
  isAuditor: false,
  decrypted: new Map(), // `${milestoneId}:amount|payout` or `grant:${id}:budget` -> bigint
  txs: loadJson("mv.txs", []),
  pendingProofs: loadJson("mv.pendingProofs", []),
  chainPendingProofs: [],
  renderedPendingProofs: [],
};

function loadJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function saveJson(key, value) { localStorage.setItem(key, JSON.stringify(value)); }

function notice(message, isError = false) {
  const box = $("notice");
  box.hidden = !message;
  box.textContent = message || "";
  box.classList.toggle("error", isError);
  if (message) box.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function errorText(error) {
  if (error?.code === 4001 || error?.code === "ACTION_REJECTED")
    return "Signature rejected in the wallet. Nothing was sent.";
  return (
    error?.shortMessage || error?.reason || error?.info?.error?.message ||
    error?.message || String(error)
  );
}

// ---------- transaction log ----------
function addTx(label) {
  const entry = { id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, label, status: "signing", hash: "", block: null, error: "", at: Date.now() };
  state.txs.unshift(entry);
  state.txs = state.txs.slice(0, 50);
  renderTxs();
  return entry;
}
function updateTx(entry, patch) {
  Object.assign(entry, patch);
  saveJson("mv.txs", state.txs);
  renderTxs();
}
function renderTxs() {
  $("txLog").innerHTML = state.txs.length
    ? state.txs.map((tx) => `<li>
        <span class="txStatus ${escapeHtml(tx.status)}">${escapeHtml(tx.status)}</span>
        <b>${escapeHtml(tx.label)}</b>
        ${tx.hash ? `· <a href="${explorerTx(tx.hash)}" target="_blank" rel="noreferrer">${shortAddress(tx.hash)}</a>` : ""}
        ${tx.block ? `· block ${tx.block}` : ""}
        ${tx.error ? `· <span class="tag no">${escapeHtml(tx.error)}</span>` : ""}
        <br><small>${new Date(tx.at).toLocaleString()}</small>
      </li>`).join("")
    : "<li>No transactions yet this session.</li>";
}

/** Send an ethers transaction and track signing, pending, confirmed, failed. */
async function runTx(label, send) {
  const entry = addTx(label);
  try {
    const tx = await send();
    updateTx(entry, { status: "pending", hash: tx.hash });
    const receipt = await tx.wait();
    if (receipt.status !== 1) throw new Error("Transaction reverted onchain");
    updateTx(entry, { status: "confirmed", block: Number(receipt.blockNumber) });
    return receipt;
  } catch (error) {
    updateTx(entry, { status: "failed", error: errorText(error) });
    throw error;
  }
}

/** Run a Zama SDK operation that returns after mining; track each submitted hash. */
async function runSdkTx(label, operation) {
  const submitted = [];
  const reportHash = (hash, suffix = "") => {
    const entry = addTx(suffix ? `${label} · ${suffix}` : label);
    updateTx(entry, { status: "pending", hash });
    submitted.push(entry);
  };
  const head = addTx(`${label} · encrypting / waiting for wallet`);
  try {
    const result = await operation(reportHash);
    updateTx(head, { status: "confirmed", hash: result?.txHash || "", error: "" });
    for (const entry of submitted) {
      const receipt = await readProvider.getTransactionReceipt(entry.hash).catch(() => null);
      updateTx(entry, receipt
        ? { status: receipt.status === 1 ? "confirmed" : "failed", block: Number(receipt.blockNumber) }
        : { status: "confirmed" });
    }
    return result;
  } catch (error) {
    updateTx(head, { status: "failed", error: errorText(error) });
    for (const entry of submitted) {
      if (entry.status === "pending") {
        const receipt = await readProvider.getTransactionReceipt(entry.hash).catch(() => null);
        updateTx(entry, receipt && receipt.status === 1
          ? { status: "confirmed", block: Number(receipt.blockNumber) }
          : { status: "failed", error: errorText(error) });
      }
    }
    throw error;
  }
}

async function withBusy(button, work) {
  if (button) button.disabled = true;
  notice("");
  try {
    return await work();
  } catch (error) {
    notice(errorText(error), true);
    throw error;
  } finally {
    if (button) button.disabled = false;
  }
}

// ---------- wallet ----------
async function connectWith(wallet) {
  watchWalletEvents(wallet.provider);
  state.eip1193 = wallet.provider;
  state.walletName = wallet.info.name;
  localStorage.setItem("mv.walletRdns", wallet.info.rdns || "");
  const account = await requestAccounts(state.eip1193);
  await ensureChain97(state.eip1193);
  await bindAccount(account);
  $("walletPicker").hidden = true;
  notice(`Connected ${state.walletName} as ${shortAddress(state.account)} on BSC testnet.`);
  await refreshAll().catch(() => {});
}

async function bindAccount(account) {
  state.account = ethers.getAddress(account);
  state.chainId = await getChainId(state.eip1193);
  const browserProvider = new ethers.BrowserProvider(state.eip1193, CHAIN_ID);
  state.signer = await browserProvider.getSigner(state.account);
  resetZamaSdk();
  renderAccount();
}

function renderAccount() {
  const onChain = state.chainId === CHAIN_ID;
  $("chainPill").classList.toggle("bad", Boolean(state.account) && !onChain);
  $("chainPill").innerHTML = `<i>●</i> BSC testnet · chain 97${state.account ? ` · wallet chain ${state.chainId}` : ""} · Zama FHE`;
  $("connectBtn").textContent = state.account
    ? `${state.walletName || "Wallet"} ${shortAddress(state.account)}`
    : "Connect Rabby";
  $("accountLine").innerHTML = state.account
    ? `Connected <a href="${explorerAddress(state.account)}" target="_blank" rel="noreferrer">${state.account}</a>${onChain ? "" : " · <b>wrong chain, switch to 97 before signing</b>"}`
    : "Not connected. You are browsing as <b>Public</b>: titles, decisions and proof booleans only, never an amount.";
}

$("connectBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    state.wallets = await discoverWallets();
    if (!state.wallets.length)
      throw new Error("No EIP-6963 wallet found. Install or unlock Rabby, then retry.");
    if (state.wallets.length === 1) return connectWith(state.wallets[0]);
    const picker = $("walletPicker");
    picker.hidden = false;
    picker.innerHTML = state.wallets.map((wallet, index) => `
      <button data-wallet="${index}">
        ${wallet.info.icon ? `<img src="${escapeHtml(wallet.info.icon)}" alt="">` : ""}
        ${escapeHtml(wallet.info.name)}${/rabby/i.test(wallet.info.rdns || wallet.info.name) ? " · recommended" : ""}
      </button>`).join("");
    notice("Choose a wallet. Rabby is listed first.");
  }).catch(() => {}),
);

$("walletPicker").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-wallet]");
  if (!button) return;
  withBusy(button, () => connectWith(state.wallets[Number(button.dataset.wallet)])).catch(() => {});
});

const watchedProviders = new WeakSet();
function watchWalletEvents(provider) {
  if (watchedProviders.has(provider)) return;
  watchedProviders.add(provider);
  provider.on?.("accountsChanged", async (accounts) => {
    if (!accounts?.length) {
      state.account = null; state.signer = null; resetZamaSdk(); renderAccount(); renderGrantDetail();
      return;
    }
    await bindAccount(accounts[0]).catch(() => {});
    await refreshAll().catch(() => {});
  });
  provider.on?.("chainChanged", async (hex) => {
    state.chainId = Number.parseInt(hex, 16);
    renderAccount();
    if (state.chainId === CHAIN_ID && state.account)
      await bindAccount(state.account).catch(() => {});
  });
}
function requireWallet() {
  if (!state.account || !state.signer || !state.eip1193)
    throw new Error("Connect Rabby first");
  if (state.chainId !== CHAIN_ID)
    throw new Error("Switch the wallet to BSC testnet (chain 97) first");
}
function requireVault() {
  if (!state.vaultAddress || !ethers.isAddress(state.vaultAddress))
    throw new Error("Deploy or load a vault first");
  if (!state.vaultTokenOk)
    throw new Error("Loaded vault token() is not the official cUSDC mock; refusing to use it");
}
function vaultRead() {
  return new ethers.Contract(state.vaultAddress, VEIL_ABI, readProvider);
}
function vaultWrite() {
  requireWallet(); requireVault();
  return new ethers.Contract(state.vaultAddress, VEIL_ABI, state.signer);
}
function selectedGrant() {
  return state.grants.find((g) => g.id === state.selectedGrantId) || null;
}
function currentRoles() {
  return deriveRoles(state.account, selectedGrant(), state.isAuditor);
}
function evidenceHash(input) {
  const classified = classifyEvidence(input);
  if (classified.kind === "hash") return classified.value;
  const text = classified.kind === "text" ? classified.value : "evidence pending";
  return ethers.keccak256(ethers.toUtf8Bytes(text));
}
function addressInput(id, label) {
  const value = $(id).value.trim();
  if (!ethers.isAddress(value)) throw new Error(`${label} is not a valid address`);
  return ethers.getAddress(value);
}

// ---------- vault ----------
async function loadVault(address) {
  if (!ethers.isAddress(address)) throw new Error("Vault address is invalid");
  state.vaultAddress = ethers.getAddress(address);
  $("vaultAddress").value = state.vaultAddress;
  const code = await readProvider.getCode(state.vaultAddress);
  if (code === "0x") throw new Error("No contract code at that address on BSC testnet");
  const token = await vaultRead().token();
  state.vaultTokenOk = token.toLowerCase() === C_USDC_MOCK.toLowerCase();
  $("vaultTokenCell").innerHTML = state.vaultTokenOk
    ? `cUSDC mock ✓ · <a href="${explorerAddress(state.vaultAddress)}" target="_blank" rel="noreferrer">vault on BscScan</a>`
    : `unexpected token ${shortAddress(token)} ✗`;
  localStorage.setItem("mv.vault", state.vaultAddress);
  if (!state.vaultTokenOk) throw new Error("Vault token() does not match the official cUSDC mock");
  await refreshAll();
}

$("loadVaultBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    await loadVault($("vaultAddress").value.trim());
    notice(`Vault loaded: ${state.grantTotal} grant(s) onchain.`);
  }).catch(() => {}),
);

$("deployBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet();
    // No native confirm() and no ethers populate/estimateGas round-trip
    // through the wallet RPC: both can hang silently before Rabby ever
    // shows a signing popup. Record the attempt immediately, then send
    // eth_sendTransaction straight to the EIP-1193 provider with an
    // explicit gas limit (public-RPC estimate ~2.59M) so the popup is
    // the very next thing the user sees.
    const entry = addTx("Deploy MilestoneVeil vault");
    notice("Deploy request sent to Rabby. Open the Rabby popup and sign to deploy on BSC testnet (tBNB gas only).");
    try {
      const factory = new ethers.ContractFactory(VEIL_ABI, VEIL_BYTECODE);
      const deployTx = await factory.getDeployTransaction(C_USDC_MOCK);
      const hash = await state.eip1193.request({
        method: "eth_sendTransaction",
        params: [{
          from: state.account,
          data: deployTx.data,
          value: "0x0",
          gas: ethers.toBeHex(3_200_000),
        }],
      });
      updateTx(entry, { status: "pending", hash });
      notice("Deploy signed. Waiting for BSC testnet confirmation…");
      const receipt = await readProvider.waitForTransaction(hash, 1, 180_000);
      if (!receipt || receipt.status !== 1)
        throw new Error("Deploy transaction reverted onchain");
      updateTx(entry, { status: "confirmed", block: Number(receipt.blockNumber) });
      const address = receipt.contractAddress;
      if (!address) throw new Error("Deploy mined but receipt has no contract address");
      await loadVault(address);
      notice(`Vault deployed at ${address}. Next: mint, shield, fund the vault, then create a grant.`);
    } catch (error) {
      updateTx(entry, { status: "failed", error: errorText(error) });
      throw error;
    }
  }).catch(() => {}),
);

// ---------- token funding ----------
$("mintBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet();
    const amount = parseAmount($("fundAmount").value);
    const usdc = new ethers.Contract(USDC_MOCK, USDC_MOCK_ABI, state.signer);
    // Probe which mint signature this mock exposes before sending anything.
    const candidates = [
      ["mint(address,uint256)", [state.account, amount]],
      ["mint(uint256)", [amount]],
    ];
    let chosen = null;
    for (const [signature, args] of candidates) {
      try { await usdc[signature].staticCall(...args); chosen = [signature, args]; break; }
      catch { /* try the next signature */ }
    }
    if (!chosen)
      throw new Error("USDCMock mint is not callable from this wallet (no mint signature simulated OK). Use an existing balance or the token faucet.");
    await runTx(`Mint ${formatAmount(amount)} USDCMock`, () => usdc[chosen[0]](...chosen[1]));
    notice("USDCMock minted. Shield it into cUSDC next.");
    await refreshBalances();
  }).catch(() => {}),
);

$("shieldBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet();
    const amount = parseAmount($("fundAmount").value);
    await runSdkTx(`Shield ${formatAmount(amount)} USDC into cUSDC`, (reportHash) =>
      wrappedToken(state.eip1193).shield(amount, {
        approvalStrategy: "exact",
        onApprovalSubmitted: (hash) => reportHash(hash, "approve underlying"),
        onShieldSubmitted: (hash) => reportHash(hash, "wrap"),
      }));
    notice("Shielded into confidential cUSDC. Fund the vault next.");
    await refreshBalances();
  }).catch(() => {}),
);

async function refreshOperatorStatus() {
  const cell = $("operatorStatus");
  if (!state.account || !state.vaultAddress) { cell.textContent = "connect wallet and load a vault"; return false; }
  const token = new ethers.Contract(C_USDC_MOCK, C_USDC_ABI, readProvider);
  const active = await token.isOperator(state.account, state.vaultAddress);
  cell.textContent = active ? "authorized (revoke after grant creation)" : "not authorized";
  cell.className = active ? "open" : "";
  return active;
}

$("authorizeBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet(); requireVault();
    const until = Math.floor(Date.now() / 1000) + 1800;
    await runSdkTx("Authorize vault as cUSDC operator for 30 minutes", (reportHash) =>
      confidentialToken(state.eip1193).setOperator(state.vaultAddress, until)
        .then((result) => { reportHash(result.txHash); return result; }));
    notice("Vault authorized for 30 minutes. Create the grant now, then revoke.");
    await refreshOperatorStatus();
  }).catch(() => {}),
);

$("revokeOperatorBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet(); requireVault();
    const token = new ethers.Contract(C_USDC_MOCK, C_USDC_ABI, state.signer);
    const past = Math.floor(Date.now() / 1000) - 60;
    await runTx("Revoke vault operator right", () => token.setOperator(state.vaultAddress, past));
    notice("Operator right revoked.");
    await refreshOperatorStatus();
  }).catch(() => {}),
);

$("decryptBalanceBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet();
    notice("Sign the decryption permit in your wallet to reveal only your own cUSDC balance.");
    const balance = await confidentialToken(state.eip1193).balanceOf(state.account);
    $("cUsdcBalance").textContent = `${formatAmount(balance)} cUSDC`;
    $("cUsdcBalance").className = "open";
  }).catch(() => {}),
);

async function refreshBalances() {
  if (!state.account) { $("usdcBalance").textContent = "connect wallet"; return; }
  const usdc = new ethers.Contract(USDC_MOCK, USDC_MOCK_ABI, readProvider);
  const balance = await usdc.balanceOf(state.account);
  $("usdcBalance").textContent = `${formatAmount(balance)} USDCMock`;
  await refreshOperatorStatus().catch(() => {});
}

// ---------- grants ----------
function checkTitle(title) {
  if (!title) throw new Error("Title is required");
  if (new TextEncoder().encode(title).length > 128)
    throw new Error("Title exceeds the contract limit of 128 bytes");
}

$("createGrantBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet(); requireVault();
    const title = $("grantTitle").value.trim();
    checkTitle(title);
    const builder = addressInput("grantBuilder", "Builder address");
    const reviewer = addressInput("grantReviewer", "Reviewer address");
    const budget = parseAmount($("grantBudget").value);
    const parties = [state.account, builder, reviewer].map((a) => a.toLowerCase());
    if (new Set(parties).size !== 3)
      throw new Error("Funder, builder and reviewer must be three distinct addresses");
    if ([builder, reviewer].some((a) => [state.vaultAddress, C_USDC_MOCK].includes(a)))
      throw new Error("Builder and reviewer cannot be the vault or token contract");

    // Escrow is pulled by the vault, so it needs a short operator window.
    const tokenRead = new ethers.Contract(C_USDC_MOCK, C_USDC_ABI, readProvider);
    if (!(await tokenRead.isOperator(state.account, state.vaultAddress))) {
      notice("First signature: authorize the vault as cUSDC operator for 30 minutes so it can escrow the sealed budget.");
      const until = Math.floor(Date.now() / 1000) + 1800;
      await runSdkTx("Authorize vault as cUSDC operator for 30 minutes", (reportHash) =>
        confidentialToken(state.eip1193).setOperator(state.vaultAddress, until)
          .then((result) => { reportHash(result.txHash); return result; }));
    }
    notice("Encrypting the sealed budget with the Zama SDK. This can take a while on the main thread.");
    const { encryptedAmount, inputProof } = await encryptAmount(
      state.eip1193, state.vaultAddress, state.account, budget);
    const receipt = await runTx(`Create grant "${title}" and escrow sealed budget`, () =>
      vaultWrite().createGrant(builder, reviewer, title, encryptedAmount, inputProof));
    const created = parseEvent(receipt, "GrantCreated");
    if (created) state.selectedGrantId = Number(created.args.grantId);
    // Revoke the operator right immediately; it has no amount cap.
    try {
      const token = new ethers.Contract(C_USDC_MOCK, C_USDC_ABI, state.signer);
      const past = Math.floor(Date.now() / 1000) - 60;
      await runTx("Revoke vault operator right after escrow", () => token.setOperator(state.vaultAddress, past));
    } catch {
      notice("Grant created, but revoking the operator right failed or was rejected. Use Revoke operator now.", true);
      await refreshAll();
      return;
    }
    notice("Grant created and budget escrowed. Decrypt the budget to confirm the escrow landed in full before adding milestones.");
    await refreshAll();
  }).catch(() => {}),
);

function parseEvent(receipt, name) {
  const iface = new ethers.Interface(VEIL_ABI);
  for (const log of receipt.logs) {
    try {
      const parsed = iface.parseLog(log);
      if (parsed?.name === name) return parsed;
    } catch { /* other contracts' logs */ }
  }
  return null;
}

async function refreshAll() {
  await refreshBalances().catch(() => {});
  if (!state.vaultAddress || !state.vaultTokenOk) { renderGrants(); renderGrantDetail(); return; }
  const vault = vaultRead();
  state.grantTotal = Number(await vault.grantCount());
  $("statGrants").textContent = String(state.grantTotal);
  const first = Math.max(0, state.grantTotal - 100);
  const grants = [];
  for (let id = first; id < state.grantTotal; id += 1) {
    const g = await vault.getGrant(id);
    grants.push({
      id, funder: g.funder ?? g[0], builder: g.builder ?? g[1], reviewer: g.reviewer ?? g[2],
      title: g.title ?? g[3], createdAt: Number(g.createdAt ?? g[4]),
      solventKnown: Boolean(g.solventKnown ?? g[5]), solvent: Boolean(g.solvent ?? g[6]),
      milestoneCount: Number(g.milestones ?? g[7]), cancelled: Boolean(g.cancelled ?? g[8]),
      utilizationKnown: Boolean(g.utilizationKnown ?? g[9]),
      utilizationReached: Boolean(g.utilizationReached ?? g[10]),
      utilizationThresholdBps: Number(g.utilizationThresholdBps ?? g[11]),
    });
  }
  state.grants = grants;
  if (!grants.some((g) => g.id === state.selectedGrantId))
    state.selectedGrantId = grants.length ? grants[grants.length - 1].id : null;
  await refreshSelected();
  renderGrants();
  renderGrantDetail();
}

async function refreshSelected() {
  const grant = selectedGrant();
  state.milestones = [];
  state.isAuditor = false;
  state.chainPendingProofs = [];
  if (!grant) return;
  const vault = vaultRead();
  if (state.account)
    state.isAuditor = Boolean(await vault.auditorGranted(grant.id, state.account));
  const [solvencyHandle, utilizationHandle] = await Promise.all([
    vault.solvencyProofHandle(grant.id),
    vault.utilizationProofHandle(grant.id),
  ]);
  state.chainPendingProofs = [];
  if (solvencyHandle.toLowerCase() !== ZERO_HANDLE)
    state.chainPendingProofs.push({ kind: "solvency", grantId: grant.id, thresholdBps: 0, handle: solvencyHandle, vault: state.vaultAddress });
  if (utilizationHandle.toLowerCase() !== ZERO_HANDLE)
    state.chainPendingProofs.push({ kind: "utilization", grantId: grant.id, thresholdBps: grant.utilizationThresholdBps, handle: utilizationHandle, vault: state.vaultAddress });
  const ids = [];
  for (let offset = 0; ; offset += 100) {
    const page = await vault.grantMilestoneIdsPage(grant.id, offset, 100);
    ids.push(...page);
    if (page.length < 100) break;
  }
  for (const rawId of ids) {
    const id = Number(rawId);
    const m = await vault.getMilestone(id);
    state.milestones.push({
      id, grantId: Number(m.grantId ?? m[0]), title: m.title ?? m[1],
      evidenceHash: m.evidenceHash ?? m[2], status: Number(m.status ?? m[3]),
      decidedAt: Number(m.decidedAt ?? m[4]), appealed: Boolean(m.appealed ?? m[5]),
    });
  }
}

function renderGrants() {
  $("grantList").innerHTML = state.grants.length
    ? state.grants.map((g) => `<button class="grantItem ${g.id === state.selectedGrantId ? "on" : ""}" data-grant="${g.id}">
        <b>#${g.id} · ${escapeHtml(g.title)}</b>${g.cancelled ? ' <span class="tag no">cancelled</span>' : ""}
        <small>funder ${shortAddress(g.funder)} · builder ${shortAddress(g.builder)} · reviewer ${shortAddress(g.reviewer)}</small>
        <small>${g.milestoneCount} milestone(s) · created ${formatTimestamp(g.createdAt)} · budget ▓▓▓▓▓▓ sealed</small>
      </button>`).join("") +
      (state.grantTotal > state.grants.length ? `<p class="hint">Showing the latest ${state.grants.length} of ${state.grantTotal} grants.</p>` : "")
    : "<p class=\"hint\">No grants yet. Fund the vault, then create the first sealed grant.</p>";
}

$("grantList").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-grant]");
  if (!button) return;
  state.selectedGrantId = Number(button.dataset.grant);
  withBusy(button, async () => { await refreshSelected(); renderGrants(); renderGrantDetail(); }).catch(() => {});
});
$("refreshBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, refreshAll).catch(() => {}));

function renderGrantDetail() {
  const grant = selectedGrant();
  const roles = currentRoles();
  $("roleBadges").innerHTML = ALL_ROLES.map((role) =>
    `<span class="roleBadge ${roles.includes(role) ? "on" : ""}">${role}</span>`).join("");
  if (!grant) {
    $("grantDetailTitle").textContent = "Selected grant";
    $("grantDetailHint").textContent = "Select a grant above.";
    $("grantMeta").innerHTML = "";
    $("milestoneList").innerHTML = "<p class=\"hint\">No grant selected.</p>";
    $("solvencyBox").textContent = "Solvency: not proven yet";
    $("utilBox").textContent = "Utilization: not proven yet";
    renderPendingProofs();
    return;
  }
  $("grantDetailTitle").textContent = `Grant #${grant.id} · ${grant.title}`;
  $("grantDetailHint").textContent =
    `You are ${roles.join(" + ")} for this grant, based on ${state.account ? shortAddress(state.account) : "no connected wallet"}.`;
  const budget = state.decrypted.get(`grant:${grant.id}:budget`);
  $("grantMeta").innerHTML = `
    <div class="row"><span>Funder</span><b class="mono">${grant.funder}</b></div>
    <div class="row"><span>Builder</span><b class="mono">${grant.builder}</b></div>
    <div class="row"><span>Reviewer</span><b class="mono">${grant.reviewer}</b></div>
    <div class="row"><span>Budget</span><b class="amt ${budget !== undefined ? "open" : "sealed"}">${budget !== undefined ? `${formatAmount(budget)} cUSDC` : "▓▓▓▓▓▓ sealed"}</b></div>
    <div class="row"><span>Status</span><b>${grant.cancelled ? "Cancelled, sealed remainder refunded" : "Active"}</b></div>`;

  const solvency = $("solvencyBox");
  solvency.textContent = grant.solventKnown
    ? `Solvency proof: allocated ≤ budget ${grant.solvent ? "✓ true" : "✗ false"}`
    : "Solvency: not proven yet";
  solvency.className = `proofBox ${grant.solventKnown ? (grant.solvent ? "good" : "bad") : ""}`;
  const util = $("utilBox");
  util.textContent = grant.utilizationKnown
    ? `Utilization proof: at least ${(grant.utilizationThresholdBps / 100).toFixed(2)}% allocated ${grant.utilizationReached ? "✓ reached" : "✗ not reached"}`
    : "Utilization: not proven yet";
  util.className = `proofBox ${grant.utilizationKnown ? (grant.utilizationReached ? "good" : "bad") : ""}`;

  const isBuilder = hasRole(roles, "Builder");
  const isReviewer = hasRole(roles, "Reviewer");
  $("milestoneList").innerHTML = state.milestones.length
    ? state.milestones.map((m) => {
        const amount = state.decrypted.get(`${m.id}:amount`);
        const payout = state.decrypted.get(`${m.id}:payout`);
        const status = MILESTONE_STATUS[m.status] || String(m.status);
        const tagClass = status === "Approved" ? "ok" : status === "Rejected" ? "no" : "wait";
        return `<div class="ms">
          <div class="msHead">
            <div><b>#${m.id} · ${escapeHtml(m.title)}</b>
              <small>evidence <span class="mono">${shortAddress(m.evidenceHash)}</span>${m.appealed ? " · appealed once" : ""}${m.decidedAt ? ` · decided ${formatTimestamp(m.decidedAt)}` : ""}</small></div>
            <div style="text-align:right">
              <div class="amt ${amount !== undefined ? "open" : "sealed"}">${amount !== undefined ? `${formatAmount(amount)} cUSDC` : "▓▓▓▓▓▓ sealed"}${payout !== undefined ? ` · paid ${formatAmount(payout)}` : ""}</div>
              <span class="tag ${tagClass}">${status}</span>
            </div>
          </div>
          <div class="actions">
            <button class="btn small" data-ms-act="approve" data-ms="${m.id}" ${isReviewer && status === "Pending" && !grant.cancelled ? "" : "disabled"} title="Reviewer only, pending only">Approve (reviewer)</button>
            <button class="btn ghost small" data-ms-act="reject" data-ms="${m.id}" ${isReviewer && status === "Pending" ? "" : "disabled"} title="Reviewer only, pending only">Reject</button>
            <button class="btn ghost small" data-ms-act="decrypt" data-ms="${m.id}" ${isBuilder ? "" : "disabled"} title="Builder only: amount and payout ACL">Decrypt amount / payout</button>
          </div>
          ${isBuilder && (status === "Pending" || (status === "Rejected" && !m.appealed)) ? `
          <div class="evidenceRow">
            <input id="evidence-${m.id}" placeholder="${status === "Rejected" ? "Fresh evidence for the one appeal" : "Evidence text or 0x hash"}">
            <button class="btn ghost small" data-ms-act="${status === "Rejected" ? "appeal" : "evidence"}" data-ms="${m.id}">${status === "Rejected" ? "Appeal once" : "Submit evidence"}</button>
          </div>` : ""}
        </div>`;
      }).join("")
    : "<p class=\"hint\">No milestones yet. The funder seals the first one below.</p>";
  renderPendingProofs();
}

$("addMilestoneBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet(); requireVault();
    const grant = selectedGrant();
    if (!grant) throw new Error("Select a grant first");
    if (!hasRole(currentRoles(), "Funder"))
      throw new Error("Only the grant funder can add milestones. Connect the funder address.");
    const title = $("msTitle").value.trim();
    checkTitle(title);
    const amount = parseAmount($("msAmount").value);
    notice("Encrypting the milestone amount for the builder only.");
    const { encryptedAmount, inputProof } = await encryptAmount(
      state.eip1193, state.vaultAddress, state.account, amount);
    await runTx(`Add milestone "${title}" with sealed amount`, () =>
      vaultWrite().addMilestone(grant.id, title, evidenceHash($("msEvidence").value), encryptedAmount, inputProof));
    notice("Milestone sealed. The builder can decrypt the amount; the reviewer cannot.");
    await refreshAll();
  }).catch(() => {}),
);

$("milestoneList").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-ms-act]");
  if (!button || button.disabled) return;
  const id = Number(button.dataset.ms);
  const action = button.dataset.msAct;
  withBusy(button, async () => {
    requireWallet(); requireVault();
    if (action === "approve") {
      await runTx(`Approve milestone #${id} (branchless sealed payout)`, () => vaultWrite().approveMilestone(id));
      notice("Approved. Payout settled confidentially; an over-budget amount would settle as encrypted zero.");
    } else if (action === "reject") {
      await runTx(`Reject milestone #${id}`, () => vaultWrite().rejectMilestone(id));
      notice("Rejected. The builder may appeal once with fresh evidence.");
    } else if (action === "evidence" || action === "appeal") {
      const hash = evidenceHash($(`evidence-${id}`).value);
      if (action === "evidence")
        await runTx(`Submit evidence for milestone #${id}`, () => vaultWrite().submitEvidence(id, hash));
      else
        await runTx(`Appeal milestone #${id} with fresh evidence`, () => vaultWrite().appealMilestone(id, hash));
      notice(action === "appeal" ? "Appeal filed. Back to pending, sealed amount unchanged." : "Evidence hash updated onchain.");
    } else if (action === "decrypt") {
      const vault = vaultRead();
      const amountHandle = await vault.milestoneAmountHandle(id);
      const payoutHandle = await vault.milestonePayoutHandle(id);
      notice("Sign the decryption permit in your wallet. Only builder-granted handles will open.");
      state.decrypted.set(`${id}:amount`,
        await decryptHandle(state.eip1193, state.vaultAddress, amountHandle));
      if (payoutHandle.toLowerCase() !== ZERO_HANDLE)
        state.decrypted.set(`${id}:payout`,
          await decryptHandle(state.eip1193, state.vaultAddress, payoutHandle));
      notice("Decrypted for the builder view only. Nothing was revealed onchain.");
    }
    await refreshAll();
  }).catch(() => {});
});

// ---------- budget, auditor, lifecycle ----------
$("decryptBudgetBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet(); requireVault();
    const grant = selectedGrant();
    if (!grant) throw new Error("Select a grant first");
    const roles = currentRoles();
    if (!hasRole(roles, "Funder") && !hasRole(roles, "Auditor"))
      throw new Error("Budget decrypt is funder or granted-auditor only. Your address has neither role for this grant.");
    const handle = await vaultRead().budgetHandle(grant.id);
    notice("Sign the decryption permit in your wallet to reveal the budget to yourself only.");
    state.decrypted.set(`grant:${grant.id}:budget`,
      await decryptHandle(state.eip1193, state.vaultAddress, handle));
    renderGrantDetail();
  }).catch(() => {}),
);

$("decryptRefundBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    requireWallet(); requireVault();
    const grant = selectedGrant();
    if (!grant) throw new Error("Select a grant first");
    if (!hasRole(currentRoles(), "Funder"))
      throw new Error("Refund decrypt is funder only.");
    const handle = await vaultRead().refundHandle(grant.id);
    if (handle.toLowerCase() === ZERO_HANDLE)
      throw new Error("No refund yet. The grant has not been cancelled.");
    notice("Sign the decryption permit in your wallet to reveal the refunded amount to yourself only.");
    const refund = await decryptHandle(state.eip1193, state.vaultAddress, handle);
    notice(`Sealed refund actually transferred back: ${formatAmount(refund)} cUSDC.`);
  }).catch(() => {}),
);

$("grantAuditorBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    const grant = selectedGrant();
    if (!grant) throw new Error("Select a grant first");
    const auditor = addressInput("auditorAddress", "Auditor address");
    if ([grant.funder, grant.builder, grant.reviewer, state.vaultAddress, C_USDC_MOCK].includes(auditor))
      throw new Error("Auditor must differ from funder, builder, reviewer, vault and token. The grant is permanent, so choose carefully.");
    await runTx(`Grant auditor ${shortAddress(auditor)} budget-only access`, () =>
      vaultWrite().grantAuditor(grant.id, auditor));
    notice("Auditor granted the budget handle only. Milestone amounts stay builder-only.");
    await refreshAll();
  }).catch(() => {}),
);

$("rotateReviewerBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    const grant = selectedGrant();
    if (!grant) throw new Error("Select a grant first");
    const reviewer = addressInput("rotateReviewerAddress", "New reviewer address");
    if ([grant.funder, grant.builder, state.vaultAddress, C_USDC_MOCK].includes(reviewer))
      throw new Error("New reviewer cannot be the funder, builder, vault or token");
    await runTx(`Rotate reviewer to ${shortAddress(reviewer)}`, () =>
      vaultWrite().rotateReviewer(grant.id, reviewer));
    notice("Reviewer rotated. Rotation grants no decrypt rights.");
    await refreshAll();
  }).catch(() => {}),
);

$("cancelGrantBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    const grant = selectedGrant();
    if (!grant) throw new Error("Select a grant first");
    if (!confirm(`Cancel grant #${grant.id}? The sealed remainder refunds confidentially to the funder.`)) return;
    await runTx(`Cancel grant #${grant.id} with sealed refund`, () => vaultWrite().cancelGrant(grant.id));
    notice("Grant cancelled. Refund amount stayed sealed.");
    await refreshAll();
  }).catch(() => {}),
);

// ---------- public proofs ----------
function renderPendingProofs() {
  const byHandle = new Map();
  for (const pending of [...state.chainPendingProofs, ...state.pendingProofs]) {
    if (pending.vault === state.vaultAddress)
      byHandle.set(pending.handle.toLowerCase(), pending);
  }
  const mine = [...byHandle.values()];
  state.renderedPendingProofs = mine;
  $("pendingProofs").innerHTML = mine.length
    ? `<div class="note"><b>Pending proof finalization</b>${mine.map((pending, index) => `
        <div class="row"><span>${pending.kind} proof · grant #${pending.grantId}${pending.thresholdBps ? ` · ${pending.thresholdBps} bps` : ""} · handle ${shortAddress(pending.handle)}</span>
        <button class="btn ghost small" data-proof-resume="${index}">Decrypt publicly and finalize</button></div>`).join("")}</div>`
    : "";
}

async function finalizeProof(pending) {
  notice("Requesting KMS public decryption of the boolean only.");
  const { clearValue, abiEncodedClearValues, decryptionProof } =
    await publicDecryptWithProof(state.eip1193, pending.handle);
  const method = pending.kind === "solvency" ? "finalizeSolvencyProof" : "finalizeUtilizationProof";
  await runTx(`Finalize ${pending.kind} proof (result: ${clearValue})`, () =>
    vaultWrite()[method](pending.grantId, [pending.handle], abiEncodedClearValues, decryptionProof));
  state.pendingProofs = state.pendingProofs.filter(
    (p) => p.handle.toLowerCase() !== pending.handle.toLowerCase());
  saveJson("mv.pendingProofs", state.pendingProofs);
  notice(`${pending.kind} proof finalized onchain: ${clearValue}. The amounts behind it stayed sealed.`);
  await refreshAll();
}

async function runProof(kind, thresholdBps) {
  requireWallet(); requireVault();
  const grant = selectedGrant();
  if (!grant) throw new Error("Select a grant first");
  if (kind === "utilization" && !hasRole(currentRoles(), "Funder"))
    throw new Error("Utilization proofs are funder only. Connect the funder address.");
  const vault = vaultWrite();
  // A pending handle already onchain is reused; the contract returns the
  // same handle instead of overwriting it.
  let handle = kind === "solvency"
    ? await vaultRead().solvencyProofHandle(grant.id)
    : await vaultRead().utilizationProofHandle(grant.id);
  if (handle.toLowerCase() === ZERO_HANDLE) {
    await runTx(`Request ${kind} proof for grant #${grant.id}`, () =>
      kind === "solvency"
        ? vault.requestSolvencyProof(grant.id)
        : vault.requestUtilizationProof(grant.id, thresholdBps));
    handle = kind === "solvency"
      ? await vaultRead().solvencyProofHandle(grant.id)
      : await vaultRead().utilizationProofHandle(grant.id);
    if (handle.toLowerCase() === ZERO_HANDLE)
      throw new Error("Proof request mined but no pending handle is stored onchain");
  }
  const pending = { kind, grantId: grant.id, thresholdBps: thresholdBps || grant.utilizationThresholdBps || 0, handle, vault: state.vaultAddress, at: Date.now() };
  if (!state.pendingProofs.some((p) => p.handle.toLowerCase() === handle.toLowerCase())) {
    state.pendingProofs.push(pending);
    saveJson("mv.pendingProofs", state.pendingProofs);
  }
  renderPendingProofs();
  await finalizeProof(pending);
}

$("solvencyBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, () => runProof("solvency")).catch(() => {}));
$("utilBtn").addEventListener("click", (event) =>
  withBusy(event.currentTarget, async () => {
    const bps = Number($("utilBps").value);
    if (![2500, 5000, 7500, 10000].includes(bps))
      throw new Error("Utilization proof only supports coarse bands: 25, 50, 75 or 100 percent");
    await runProof("utilization", bps);
  }).catch(() => {}));
$("pendingProofs").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-proof-resume]");
  if (!button) return;
  const pending = state.renderedPendingProofs[Number(button.dataset.proofResume)];
  withBusy(button, async () => { requireWallet(); requireVault(); await finalizeProof(pending); }).catch(() => {});
});

// ---------- boot ----------
$("cUsdcCell").innerHTML = `<a href="${explorerAddress(C_USDC_MOCK)}" target="_blank" rel="noreferrer" class="mono">${C_USDC_MOCK}</a>`;
$("usdcCell").innerHTML = `<a href="${explorerAddress(USDC_MOCK)}" target="_blank" rel="noreferrer" class="mono">${USDC_MOCK}</a>`;
renderAccount();
renderTxs();
renderGrants();
renderGrantDetail();
(async () => {
  const fromQuery = new URLSearchParams(location.search).get("vault");
  const saved = fromQuery || localStorage.getItem("mv.vault");
  if (saved) {
    $("vaultAddress").value = saved;
    await loadVault(saved).catch((error) => notice(`Saved vault not loaded: ${errorText(error)}`, true));
  }
  // Pre-discover wallets so the connect button can label Rabby accurately.
  state.wallets = await discoverWallets().catch(() => []);
  const preferred = pickPreferredWallet(state.wallets);
  if (preferred && !state.account)
    $("connectBtn").textContent = `Connect ${preferred.info.name}`;
})();

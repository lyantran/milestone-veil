// EIP-6963 wallet discovery with a Rabby preference, plus chain-97 guard.
import { ADD_CHAIN_PARAMS, CHAIN_ID, CHAIN_ID_HEX } from "./config.js";
import { pickPreferredWallet } from "./lib.js";

/**
 * Collect EIP-6963 announcements for a short window. Returns
 * [{ info: {uuid,name,icon,rdns}, provider }]. If no wallet announces
 * but a legacy injected provider exists, it is returned as one entry.
 */
export function discoverWallets(timeoutMs = 600) {
  return new Promise((resolve) => {
    const found = new Map();
    const onAnnounce = (event) => {
      const detail = event.detail;
      if (detail?.info?.uuid && detail?.provider) found.set(detail.info.uuid, detail);
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    setTimeout(() => {
      window.removeEventListener("eip6963:announceProvider", onAnnounce);
      const wallets = [...found.values()];
      if (!wallets.length && window.ethereum) {
        wallets.push({
          info: { uuid: "injected", name: "Injected wallet", rdns: "injected", icon: "" },
          provider: window.ethereum,
        });
      }
      // Rabby first so the picker and the default choice agree.
      wallets.sort((a, b) => {
        const score = (w) => (/rabby/i.test(w.info.rdns || w.info.name) ? 0 : 1);
        return score(a) - score(b);
      });
      resolve(wallets);
    }, timeoutMs);
  });
}

export { pickPreferredWallet };

export async function requestAccounts(provider) {
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  if (!accounts?.length) throw new Error("Wallet returned no account");
  return accounts[0];
}

export async function getChainId(provider) {
  const hex = await provider.request({ method: "eth_chainId" });
  return Number.parseInt(hex, 16);
}

/**
 * Add BSC testnet first, then switch. Rabby rejects a switch to an
 * unknown chain with a non-4902 "Unrecognized chain ID" error, so the
 * add must not wait behind a failed switch. Adding an existing chain
 * is a no-op in Rabby/MetaMask.
 */
export async function ensureChain97(provider) {
  if ((await getChainId(provider)) === CHAIN_ID) return;
  await provider.request({
    method: "wallet_addEthereumChain",
    params: [ADD_CHAIN_PARAMS],
  });
  await provider.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: CHAIN_ID_HEX }],
  });
  if ((await getChainId(provider)) !== CHAIN_ID)
    throw new Error("Wallet is not on BSC testnet (chain 97)");
}

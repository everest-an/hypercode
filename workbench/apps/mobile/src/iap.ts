import { Platform } from "react-native";
import {
  fetchProducts,
  finishTransaction,
  getAvailablePurchases,
  initConnection,
  purchaseErrorListener,
  purchaseUpdatedListener,
  requestPurchase,
  type Purchase,
} from "react-native-iap";
import type { MuseApi } from "./api";

export const IAP_PRODUCT_ID = "ai.awareliquid.hypercode.pro.monthly";

let initialized = false;

export async function initIap() {
  if (Platform.OS !== "ios" || initialized) return;
  const connected = await initConnection();
  if (!connected) throw new Error("The App Store is not available right now.");
  initialized = true;
}

export async function loadProProduct(): Promise<
  { displayPrice?: string } | undefined
> {
  if (Platform.OS !== "ios") return undefined;
  try {
    await initIap();
    const read = async () => {
      const products = await fetchProducts({ skus: [IAP_PRODUCT_ID], type: "subs" });
      const list = (products ?? []) as Array<{
        productId?: string;
        id?: string;
        displayPrice?: string;
      }>;
      return list.find((item) => (item.productId ?? item.id) === IAP_PRODUCT_ID);
    };
    // StoreKit occasionally answers the first query before the App Store
    // connection is ready (especially right after launch); retry once before
    // telling the user the subscription is unavailable.
    return (await read()) ?? (await new Promise((r) => setTimeout(r, 800)).then(read));
  } catch (error) {
    // A failed connection must not stay cached as if StoreKit were ready.
    initialized = false;
    throw error;
  }
}

/** react-native-iap exposes the StoreKit 2 signed transaction as purchaseToken on iOS. */
function signedTransaction(purchase: Purchase): string | undefined {
  const token = purchase.purchaseToken;
  return token && token.split(".").length === 3 ? token : undefined;
}

export async function buyPro(): Promise<{
  purchase: Purchase;
  signedTransaction: string;
}> {
  await initIap();
  let cleanup = () => {};
  const result = new Promise<{ purchase: Purchase; signedTransaction: string }>(
    (resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("The App Store did not finish the purchase. Please try again."));
      }, 120_000);
      const updated = purchaseUpdatedListener((purchase) => {
        if (purchase.productId !== IAP_PRODUCT_ID) return;
        const signed = signedTransaction(purchase);
        if (!signed) {
          cleanup();
          reject(new Error("The App Store purchase is missing its signed transaction."));
          return;
        }
        cleanup();
        resolve({ purchase, signedTransaction: signed });
      });
      const failed = purchaseErrorListener((error) => {
        cleanup();
        reject(new Error(error.message || "The App Store purchase did not complete."));
      });
      cleanup = () => {
        clearTimeout(timer);
        updated.remove();
        failed.remove();
      };
    },
  );
  try {
    await requestPurchase({
      request: {
        apple: { sku: IAP_PRODUCT_ID },
        google: { skus: [IAP_PRODUCT_ID] },
      },
      type: "subs",
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return result;
}

export async function activeProPurchases(): Promise<Purchase[]> {
  if (Platform.OS !== "ios") return [];
  await initIap();
  const purchases = await getAvailablePurchases();
  return purchases.filter((purchase) => purchase.productId === IAP_PRODUCT_ID);
}

export async function syncPurchase(api: MuseApi, signed: string) {
  await api.request("/api/billing/appstore", { signedTransactionInfo: signed }, "POST");
}

export async function finishPurchase(purchase: Purchase) {
  await finishTransaction({ purchase, isConsumable: false });
}

/** Restore every active subscription and grant it to the signed-in workspace. */
export async function restorePro(api: MuseApi): Promise<number> {
  const purchases = await activeProPurchases();
  let restored = 0;
  for (const purchase of purchases) {
    const signed = signedTransaction(purchase);
    if (!signed) continue;
    try {
      await syncPurchase(api, signed);
      await finishPurchase(purchase);
      restored += 1;
    } catch {
      // Leave the transaction unfinished so StoreKit can retry it later.
    }
  }
  return restored;
}

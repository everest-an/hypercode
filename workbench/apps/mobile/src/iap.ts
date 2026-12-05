import { Platform } from "react-native";
import {
  finishTransaction,
  getAvailablePurchases,
  getSubscriptions,
  initConnection,
  requestSubscription,
  setup,
  type Purchase,
  type Subscription,
} from "react-native-iap";
import type { MuseApi } from "./api";

export const IAP_PRODUCT_ID = "ai.awareliquid.hypercode.pro.monthly";

let initialized = false;

export async function initIap() {
  if (Platform.OS !== "ios" || initialized) return;
  // StoreKit 2 signs every transaction with Apple's certificate chain, which the
  // server verifies locally. It also gives us `jwsRepresentationIos`.
  setup({ storekitMode: "STOREKIT2_MODE" });
  await initConnection();
  initialized = true;
}

export async function loadProProduct(): Promise<Subscription | undefined> {
  if (Platform.OS !== "ios") return undefined;
  await initIap();
  const subscriptions = await getSubscriptions({ skus: [IAP_PRODUCT_ID] });
  return subscriptions.find((item) => item.productId === IAP_PRODUCT_ID);
}

function firstPurchase(value: Purchase | Purchase[] | null | void): Purchase | undefined {
  if (!value) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

export async function buyPro(): Promise<Purchase> {
  await initIap();
  const result = await requestSubscription({
    sku: IAP_PRODUCT_ID,
    andDangerouslyFinishTransactionAutomaticallyIOS: false,
  });
  let purchase = firstPurchase(result);
  if (!purchase) {
    const active = await getAvailablePurchases({
      onlyIncludeActiveItems: true,
      alsoPublishToEventListener: false,
    });
    purchase = active.find((item) => item.productId === IAP_PRODUCT_ID);
  }
  if (!purchase) throw new Error("The App Store did not return a subscription.");
  return purchase;
}

export async function activeProPurchases(): Promise<Purchase[]> {
  if (Platform.OS !== "ios") return [];
  await initIap();
  const purchases = await getAvailablePurchases({ onlyIncludeActiveItems: true });
  return purchases.filter((item) => item.productId === IAP_PRODUCT_ID);
}

export async function syncPurchase(api: MuseApi, purchase: Purchase) {
  const signed = purchase.jwsRepresentationIos;
  if (!signed) throw new Error("This purchase is missing Apple's signed transaction.");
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
    try {
      await syncPurchase(api, purchase);
      await finishPurchase(purchase);
      restored += 1;
    } catch {
      // Leave the transaction unfinished so StoreKit can retry it later.
    }
  }
  return restored;
}

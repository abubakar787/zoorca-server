// The provider return is an untrusted browser navigation hint. Never settle,
// change state, look up PII, or accept a user-supplied destination on this route.
export function paymentReturnTarget(clientUrl: string, orderId: unknown): string | null {
  try {
    const origin = new URL(clientUrl);
    const localhost = ["localhost", "127.0.0.1"].includes(origin.hostname);
    if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/" ||
      (origin.protocol !== "https:" && !(origin.protocol === "http:" && localhost))) return null;
    const path = typeof orderId === "string" && /^[a-f0-9]{24}$/i.test(orderId)
      ? "/payment/" + orderId.toLowerCase() + "/result" : "/orders";
    return new URL(path, origin.origin).href;
  } catch { return null; }
}
// Preserve existing API JSON return for machine clients. Only explicit HTML
// navigation (such as a hosted checkout browser redirect) receives a 303.
export function wantsPaymentReturnHtml(accept: string | undefined): boolean {
  return (accept ?? "").split(",").some(value => {
    const [media, ...params] = value.trim().toLowerCase().split(";");
    return media === "text/html" && !params.some(param => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param));
  });
}

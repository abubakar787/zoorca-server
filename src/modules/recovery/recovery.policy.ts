// Pure, fail-closed business policy. Browser activity never proves a purchase.
export const DAY = 86_400_000;
export const RETENTION_MS = 7 * DAY;
export const IDLE_MS = 30 * 60_000;
export const stages = ["cart_active","order_interest","checkout_active","abandoned_cart","abandoned_checkout","unpaid_order","payment_pending","payment_expired","payment_failed","payment_review","converted","cancelled","refunded","removed","unavailable"] as const;
export type Stage = typeof stages[number];
export type IntentFacts = {
  lastAt: Date; cartAt?: Date|null; orderNowAt?: Date|null; checkoutAt?: Date|null; removedAt?: Date|null;
};
export type OrderFacts = {
  _id: unknown; buyerId: string; sellerId: string; amountMinor: number; currency: string;
  status: string; paymentStatus: string; paymentId?: unknown; paymentAttemptId?: unknown; paidAt?: unknown; reservationExpiry?: Date; cancelReason?: string|null;
};
export type PaymentFacts = {
  _id: unknown; orderId: unknown; buyerId: string; sellerId: string; amountMinor: number; currency: string;
  provider: string; status: string; paidEver?: boolean; verifiedAt?: unknown; paidAt?: unknown; gatewayPaymentId?: string|null; reviewReason?: string|null;
};
const sameId=(a:unknown,b:unknown)=>a!=null&&b!=null&&String(a)===String(b);
export function matchingPayment(o:OrderFacts,p:PaymentFacts):boolean {
  return sameId(p.orderId,o._id)&&sameId(p._id,o.paymentAttemptId)&&p.buyerId===o.buyerId&&p.sellerId===o.sellerId&&
    Number.isSafeInteger(o.amountMinor)&&o.amountMinor>0&&p.amountMinor===o.amountMinor&&p.currency==="BDT"&&o.currency==="BDT"&&["stripe","sslcommerz"].includes(p.provider);
}
export function classifyIntent(i:IntentFacts,o:OrderFacts|null,p:PaymentFacts|null,available:boolean,now:Date):Stage {
  if(o){
    if(o.status==="refunded"||o.paymentStatus==="refunded"||p?.status==="refunded")return "refunded";
    if(o.paymentStatus==="paid"||o.paidAt!=null||o.paymentId!=null||p?.paidEver===true||p?.status==="paid"){
      return p&&matchingPayment(o,p)&&sameId(o.paymentId,p._id)&&o.paymentStatus==="paid"&&["confirmed","shipped","delivered"].includes(o.status)&&
        p.status==="paid"&&p.paidEver===true&&p.verifiedAt instanceof Date&&p.paidAt instanceof Date&&o.paidAt instanceof Date&&typeof p.gatewayPaymentId==="string"&&p.gatewayPaymentId.length>0&&!p.reviewReason
        ?"converted":"payment_review";
    }
    if(p){
      if(!matchingPayment(o,p)||p.reviewReason||p.status==="review_required")return "payment_review";
      if(p.status==="creating"||p.status==="pending")return "payment_pending";
      if(p.status==="expired"&&p.paidEver===false&&p.verifiedAt instanceof Date)return o.status==="cancelled"&&o.cancelReason==="Buyer cancelled before payment"?"cancelled":"payment_expired";
      return "payment_review";
    }
    if(o.paymentAttemptId!=null)return "payment_review";
    if(o.status==="cancelled")return "cancelled";
    if(o.status!=="pending")return "payment_review";
    if(o.paymentStatus==="failed")return "payment_failed";
    if(o.paymentStatus!=="pending"||!(o.reservationExpiry instanceof Date))return "payment_review";
    return o.reservationExpiry<=now&&now.getTime()-i.lastAt.getTime()>=IDLE_MS?"unpaid_order":"checkout_active";
  }
  const recentAction=Math.max(i.cartAt?.getTime()??0,i.orderNowAt?.getTime()??0,i.checkoutAt?.getTime()??0);
  if(i.removedAt&&i.removedAt.getTime()>=recentAction)return "removed";
  if(!available)return "unavailable";
  const idle=now.getTime()-i.lastAt.getTime()>=IDLE_MS;
  if(i.checkoutAt||i.orderNowAt)return idle?"abandoned_checkout":i.checkoutAt?"checkout_active":"order_interest";
  return idle?"abandoned_cart":"cart_active";
}
export const recoverable=(s:Stage)=>["abandoned_cart","abandoned_checkout","unpaid_order","payment_expired","payment_failed"].includes(s);
export type ConsentFacts={channel:"email"|"phone";fingerprint:string;grantedAt:Date;expiresAt:Date};
export function hasConsent(consent:ConsentFacts|null|undefined,now:Date):boolean {
  return !!consent&&consent.grantedAt instanceof Date&&consent.expiresAt instanceof Date&&consent.expiresAt>now&&consent.grantedAt<=now;
}
export function mayPrepare(stage:Stage,consent:ConsentFacts|null|undefined,available:boolean,state:string,now:Date):boolean {
  return available&&recoverable(stage)&&hasConsent(consent,now)&&state==="new";
}

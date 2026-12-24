// MongoDB helpers stay separate so later gateway adapters reuse the same storage.
import mongoose from "mongoose";
import type { ClientSession } from "mongodb";
import { env } from "../../config/env.js";
import type { PaymentDocument } from "./payment.types.js";
export const database = () => mongoose.connection.getClient().db(env.DB_NAME);
export const payments = () => database().collection<PaymentDocument>("payments");
export const transact = <T>(work: (session: ClientSession) => Promise<T>) =>
  mongoose.connection.getClient().withSession(session => session.withTransaction(() => work(session), {
    readPreference: "primary", writeConcern: { w: "majority" },
  }));

let indexPromise: Promise<void> | undefined;
export const ensurePaymentIndexes = async () => {
  if (!indexPromise) indexPromise = (async () => {
    const p = payments();
    await p.createIndex({ transactionId: 1 }, { unique: true, name: "payment_transaction_unique" });
    // This MVP allows one gateway attempt per order. Retry the same hosted
    // session; after safe expiration, create a NEW order to choose a gateway.
    await p.createIndex({ orderId: 1 }, { unique: true, name: "payment_order_one_attempt" });
    await p.createIndex({ provider: 1, gatewayCheckoutId: 1 }, {
      unique: true, partialFilterExpression: { gatewayCheckoutId: { $type: "string" } }, name: "payment_gateway_checkout_unique",
    });
    await p.createIndex({ provider: 1, gatewayPaymentId: 1 }, {
      unique: true, partialFilterExpression: { gatewayPaymentId: { $type: "string" } }, name: "payment_gateway_reference_unique",
    });
    await p.createIndex({ orderId: 1, paidEver: 1 }, {
      unique: true, partialFilterExpression: { paidEver: true }, name: "payment_one_settlement",
    });
    await p.createIndex({ buyerId: 1, createdAt: -1 }, { name: "payment_buyer_date" });
    await p.createIndex({ sellerId: 1, createdAt: -1 }, { name: "payment_seller_date" });
    await database().collection("providerEvents").createIndex({ paymentId: 1, receivedAt: -1 }, { name: "provider_event_payment_date" });
  })();
  try { await indexPromise; } catch (error) { indexPromise = undefined; throw error; }
};

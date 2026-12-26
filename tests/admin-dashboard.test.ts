import {test} from "node:test";
import assert from "node:assert/strict";
import {adminListingQuery,privateListingQuery,publicListingQuery} from "../src/modules/listings/listing.validation.js";
import {paymentQuerySchema,adminPaymentQuerySchema} from "../src/modules/payments/payment.validation.js";
import {adminOrderQuerySchema,orderQuerySchema} from "../src/modules/orders/order.validation.js";
import {authorize} from "../src/middlewares/authorize.js";
test("seller-id listing filter and order-id transaction filter are admin-only",()=>{
 const id="6b2e7dc5523862cca3c1c4ce";
 assert.equal(adminListingQuery.parse({sellerId:"seller-a"}).sellerId,"seller-a");
 assert.equal(privateListingQuery.safeParse({sellerId:"seller-a"}).success,false);
 assert.equal(publicListingQuery.safeParse({sellerId:"seller-a"}).success,false);
 assert.equal(adminListingQuery.safeParse({sellerId:"../bad"}).success,false);
 assert.equal(adminPaymentQuerySchema.parse({orderId:id}).orderId,id);
 assert.equal(paymentQuerySchema.safeParse({orderId:id}).success,false);
 assert.equal(adminPaymentQuerySchema.safeParse({orderId:"bad"}).success,false);
});
test("admin order filters enforce strict dates and client role scoping",()=>{
 assert.equal(adminOrderQuerySchema.safeParse({buyerId:"buyer-a",sellerId:"seller-a",from:"2026-01-01",to:"2026-12-31"}).success,true);
 assert.equal(orderQuerySchema.safeParse({buyerId:"another"}).success,false);
 assert.equal(adminOrderQuerySchema.safeParse({from:"2026-12-31",to:"2026-01-01"}).success,false);
});
test("admin middleware rejects other roles and anonymous requests",()=>{
 for(const user of [undefined,{role:"buyer"},{role:"seller",sellerStatus:"approved"},{role:"admin"}]){
  let code=0,allowed=false;const response={locals:{authUser:user},status(n:number){code=n;return this;},json(){return this;}};
  authorize("admin")({} as never,response as never,()=>{allowed=true;});
  assert.equal(allowed,user?.role==="admin");assert.equal(code,user?.role==="admin"?0:user?403:401);
 }
});

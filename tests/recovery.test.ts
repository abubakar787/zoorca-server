import {test} from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {ObjectId} from "mongodb";
import {classifyIntent,hasConsent,mayPrepare,IDLE_MS,RETENTION_MS,type IntentFacts,type OrderFacts,type PaymentFacts} from "../src/modules/recovery/recovery.policy.js";
import {activitySchema,consentSchema,followupSchema,recoveryQuery} from "../src/modules/recovery/recovery.validation.js";
import {authorize} from "../src/middlewares/authorize.js";

const now=new Date("2026-12-26T00:00:00.000Z"),past=new Date(now.getTime()-IDLE_MS-1);
const intent:IntentFacts={lastAt:past,cartAt:past,orderNowAt:past,checkoutAt:past};
const order:OrderFacts={_id:"order-a",buyerId:"buyer-a",sellerId:"seller-a",status:"pending",paymentStatus:"pending",currency:"BDT",amountMinor:1000,paymentId:null,paymentAttemptId:null,paidAt:null,reservationExpiry:past};
const paid:PaymentFacts={_id:"payment-a",orderId:"order-a",buyerId:"buyer-a",sellerId:"seller-a",provider:"stripe",currency:"BDT",amountMinor:1000,status:"paid",paidEver:true,verifiedAt:past,paidAt:past,gatewayPaymentId:"verified_capture",reviewReason:null};
const paidOrder={...order,status:"confirmed",paymentStatus:"paid",paymentId:"payment-a",paymentAttemptId:"payment-a",paidAt:past};
const consent={channel:"phone" as const,fingerprint:"hash",grantedAt:past,expiresAt:new Date(now.getTime()+RETENTION_MS)};
const id="6b2e7dc5523862cca3c1c4ce";

test("inactive interests differ from active checkout, removed carts and unavailable stock",()=>{
 assert.equal(classifyIntent(intent,null,null,true,now),"abandoned_checkout");
 assert.equal(classifyIntent({lastAt:now,orderNowAt:now},null,null,true,now),"order_interest");
 assert.equal(classifyIntent({lastAt:past,cartAt:past},null,null,true,now),"abandoned_cart");
 assert.equal(classifyIntent({...intent,removedAt:now},null,null,true,now),"removed");
 assert.equal(classifyIntent(intent,null,null,false,now),"unavailable");
});
test("an incomplete order is not a sale and an unresolved payment is never marked failed",()=>{
 assert.equal(classifyIntent(intent,order,null,true,now),"unpaid_order");
 assert.equal(classifyIntent(intent,{...order,reservationExpiry:new Date(now.getTime()+1000)},null,true,now),"checkout_active");
 assert.equal(classifyIntent(intent,{...order,paymentAttemptId:"payment-a"},null,true,now),"payment_review");
 assert.equal(classifyIntent(intent,{...order,paymentAttemptId:"payment-a"},{...paid,paidEver:false,status:"pending"},true,now),"payment_pending");
 assert.equal(classifyIntent(intent,{...order,paymentAttemptId:"payment-a"},{...paid,paidEver:false,status:"review_required"},true,now),"payment_review");
 assert.equal(classifyIntent(intent,{...order,paymentAttemptId:"payment-a",status:"cancelled",paymentStatus:"failed"},{...paid,paidEver:false,status:"expired"},true,now),"payment_expired");
 assert.equal(classifyIntent(intent,{...order,status:"cancelled",cancelReason:"Buyer cancelled before payment"},null,true,now),"cancelled");
});
test("conversion requires full matching provider-verified settled amount and participants",()=>{
 assert.equal(classifyIntent(intent,paidOrder,paid,false,now),"converted");
 for(const patch of [{amountMinor:999},{buyerId:"other"},{sellerId:"other"},{orderId:"other"},{verifiedAt:null},{gatewayPaymentId:null},{paidEver:false}])
   assert.equal(classifyIntent(intent,paidOrder,{...paid,...patch},false,now),"payment_review");
 assert.equal(classifyIntent(intent,paidOrder,null,false,now),"payment_review");
 assert.equal(classifyIntent(intent,{...paidOrder,status:"refunded",paymentStatus:"refunded"},{...paid,status:"refunded"},false,now),"refunded");
});
test("consent is scoped, time limited, withdrawable and never permits payment review or repeat contact",()=>{
 assert.equal(hasConsent(consent,now),true);
 assert.equal(hasConsent(null,now),false);
 assert.equal(hasConsent({...consent,expiresAt:now},now),false);
 assert.equal(mayPrepare("abandoned_checkout",consent,true,"new",now),true);
 for(const state of ["converted","payment_pending","payment_review","cancelled","removed","refunded"] as const)
   assert.equal(mayPrepare(state,consent,true,"new",now),false);
 assert.equal(mayPrepare("abandoned_checkout",null,true,"new",now),false);
 assert.equal(mayPrepare("abandoned_checkout",consent,true,"contacted",now),false);
 assert.equal(mayPrepare("abandoned_checkout",consent,false,"new",now),false);
});
test("strict input rejects buyer or monetary overrides, unsafe IDs and fabricated contact details",()=>{
 assert.equal(activitySchema.parse({listingId:id,event:"order_now"}).listingId,id);
 for(const extra of [{buyerId:"other"},{amount:0},{paymentStatus:"paid"},{consent:true},{phone:"01700000000"}])assert.equal(activitySchema.safeParse({listingId:id,event:"checkout",...extra}).success,false);
 assert.equal(activitySchema.safeParse({listingId:"bad",event:"checkout"}).success,false);
 assert.equal(consentSchema.safeParse({channel:"phone",value:"01700000000"}).success,false);
 assert.equal(consentSchema.safeParse({channel:null}).success,true);
 assert.equal(followupSchema.safeParse({outcome:"contacted",note:"test",adminId:"other"}).success,false);
 assert.equal(recoveryQuery.safeParse({limit:10000}).success,false);
});
test("recovery analytics are admin-only; event APIs require a buyer or seller",()=>{
 for(const role of [undefined,"buyer","seller","admin"]){
  const user=role?{role}:undefined;
  for(const [roles,expected] of [[["admin"],role==="admin"],[["buyer","seller"],role==="buyer"||role==="seller"]] as const){
   let allowed=false,code=0;const res={locals:{authUser:user},status(n:number){code=n;return this;},json(){return this;}};
   authorize(...roles)({} as never,res as never,()=>{allowed=true;});
   assert.equal(allowed,expected);assert.equal(code,expected?0:role?403:401);
  }
 }
});
test("offline Mongo adapter: consent and removal remain scoped, demo contact is hidden, list exposes no identity",async()=>{
 Object.assign(process.env,{NODE_ENV:"test",DB_NAME:"zoorca_recovery_unit_test",MONGODB_URI:"mongodb://127.0.0.1:27017",BETTER_AUTH_URL:"http://localhost:5000",BETTER_AUTH_SECRET:"unit-test-secret-only-0000000000000000",ZOORCA_RECOVERY_LIVE_CONTACT:"false"});
 const svc=await import("../src/modules/recovery/recovery.service.js");
 const listingId=new ObjectId(id),recordId=new ObjectId("6b2e7dc5523862cca3c1c4cf"),now=new Date(),old=new Date(now.getTime()-IDLE_MS-1000),expires=new Date(now.getTime()+RETENTION_MS);
 const listing={_id:listingId,title:"DEMO — shoe",sellerId:"seller-a",categoryId:new ObjectId(),status:"active",isArchived:false,reservedOrderId:null};
 const a={_id:"buyer-a",name:"Sample buyer",email:"sample@example.test",phone:"+8801700000000",role:"buyer"};
 let row:any={_id:recordId,buyerId:"buyer-a",listingId,title:listing.title,firstAt:old,lastAt:old,expiresAt:expires,checkoutAt:old,consent:null,followup:"new",history:[],preparedAt:null,listing,order:null,payment:null};
 let n=0,scopeChecks=0;
 const intents={
   createIndex:async()=>"",
   deleteOne:async(f:any)=>{assert.equal(f.buyerId,"buyer-a");},
   countDocuments:async()=>0,
   findOne:async(f:any)=>{assert.equal(f.buyerId,"buyer-a");return row;},
   updateOne:async(f:any,u:any)=>{
     if(f.buyerId){assert.equal(f.buyerId,"buyer-a");assert.equal(f.listingId.toString(),id);scopeChecks++;}
     else assert.equal(f._id.toString(),recordId.toString());
     Object.assign(row,u.$set??{});if(u.$push?.history)row.history.push(...u.$push.history.$each);
     n++;return {matchedCount:1};
   },
   aggregate:()=>({toArray:async()=>[row]}),
   find:(f:any)=>{assert.equal(f.buyerId,"buyer-a");return {sort:()=>({limit:()=>({toArray:async()=>[row]})})};}
 };
 const collections:any={purchaseIntents:intents,orders:{createIndex:async()=>""},listings:{findOne:async()=>listing},
  categories:{findOne:async()=>({_id:listing.categoryId})},user:{findOne:async(f:any)=>f.role==="seller"?{_id:"seller-a"}:a}};
 const original=mongoose.connection.getClient;
 mongoose.connection.getClient=(()=>({db:(name:string)=>{assert.equal(name,"zoorca_recovery_unit_test");return {collection:(name:string)=>collections[name]};}})) as unknown as typeof original;
 try{
   await svc.record("buyer-a",{listingId:id,event:"order_now"});
   await svc.setConsent("buyer-a",id,"phone");
   assert.equal(row.consent.channel,"phone");assert.notEqual(row.consent.fingerprint,a.phone);assert.equal(row.consent.fingerprint.length,64);
   assert.ok(!JSON.stringify(row.consent).includes(a.phone));
   row.lastAt=old;
   const mine=await svc.mine("buyer-a");assert.equal(mine[0].consent?.channel,"phone");assert.ok(!JSON.stringify(mine).includes("fingerprint"));
   const result=await svc.list({page:1,limit:12});assert.equal(result.summary.ready,1);assert.equal(result.summary.converted,0);
   assert.ok(!JSON.stringify(result).includes("buyer-a"));assert.ok(!JSON.stringify(result).includes(a.phone));
   const contact=await svc.prepare("admin-a",recordId.toString());assert.equal(contact.demo,true);assert.equal(contact.contact,null);assert.equal(contact.name,null);
   await svc.followup("admin-a",recordId.toString(),"contacted","Demo rehearsal");
   assert.equal(row.followup,"contacted");
   await svc.setConsent("buyer-a",id,null);assert.equal(row.consent,null);
   await assert.rejects(()=>svc.prepare("admin-a",recordId.toString()),/no longer eligible/);
   await svc.record("buyer-a",{listingId:id,event:"removed"});assert.equal(row.followup,"declined");assert.ok(scopeChecks>=4);assert.ok(n>=6);
 }finally{mongoose.connection.getClient=original;}
});

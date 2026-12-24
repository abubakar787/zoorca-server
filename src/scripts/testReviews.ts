import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { setTimeout as delay } from "node:timers/promises";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import type { OrderDocument } from "../modules/orders/order.service.js";
import type { PaymentDocument } from "../modules/payments/payment.types.js";

const base = "http://localhost:5000";
const origin = "http://localhost:3000";
const cookies = new Set<Session>();
type Json = Record<string, unknown>;

class Session {
  private readonly jar = new Map<string, string>();
  token?: string;
  private tokenIssuedAt = 0;

  constructor() { cookies.add(this); }

  async request(method: string, path: string, body?: Json | FormData, bearer = true) {
    if (bearer && this.token && Date.now() - this.tokenIssuedAt >= 10 * 60_000) {
      await this.refreshToken();
    }
    const headers = new Headers({ Origin: origin });
    const cookieValue = [...this.jar].map(([key, value]) => `${key}=${value}`).join("; ");
    if (cookieValue) headers.set("Cookie", cookieValue);
    if (bearer && this.token) headers.set("Authorization", `Bearer ${this.token}`);
    let payload: string | FormData | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body) {
      headers.set("Content-Type", "application/json");
      payload = JSON.stringify(body);
    }
    const response = await fetch(base + path, {
      method, headers, body: payload, redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });

    for (const raw of response.headers.getSetCookie()) {
      const first = raw.split(";", 1)[0];
      const equals = first.indexOf("=");
      if (equals < 1) continue;
      const key = first.slice(0, equals);
      const value = first.slice(equals + 1);
      if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(raw)) this.jar.delete(key);
      else this.jar.set(key, value);
    }

    let json: Json = {};
    try { json = await response.json() as Json; } catch { /* do not print raw body */ }
    return { status: response.status, json, retryAfter: response.headers.get("Retry-After") };
  }

  async login(email: string, password: string) {
    this.jar.clear();
    this.token = undefined;
    const login = await this.request("POST", "/api/auth/sign-in/email", { email, password }, false);
    assert.equal(login.status, 200, "Sign-in failed");
    await this.refreshToken();
  }

  private async refreshToken() {
    const jwt = await this.request("GET", "/api/auth/token", undefined, false);
    assert.equal(jwt.status, 200, "JWT request failed");
    assert.ok(typeof jwt.json.token === "string" && jwt.json.token.split(".").length === 3);
    this.token = jwt.json.token;
    this.tokenIssuedAt = Date.now();
  }

  async logout() {
    try { await this.request("POST", "/api/auth/sign-out", undefined, false); }
    catch { /* cleanup best effort */ }
    this.jar.clear();
    this.token = undefined;
  }
}

const data = (response: { json: Json }): Json => {
  assert.ok(response.json.data && typeof response.json.data === "object");
  return response.json.data as Json;
};

const check = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

const path="/api/v1/reviews";
const adminPath="/api/v1/admin/reviews";
const marker="TEST Review "+randomUUID().slice(0,8);
const status = (
  r: { status: number; json?: Json },
  expected: number
) => {
  if (r.status !== expected) {
    console.log("Response message:", r.json?.message);
  }

  assert.equal(r.status, expected);
};
const record=(x:unknown):x is Json=>!!x && typeof x==="object" && !Array.isArray(x);
const arr=(r:{json:Json})=>{assert(Array.isArray(r.json.data));return r.json.data as Json[];};
const idOf=(d:Json)=>{assert(typeof d.id==="string" && /^[a-fA-F0-9]{24}$/.test(d.id));return d.id;};

async function main(){
  let stage="environment", count=0, connected=false, failed=false;
  const pass=(s:string)=>{count++;console.log("PASS: "+s);};
  const admin=new Session(), buyer=new Session(), seller=new Session(), anon=new Session();
  let order:OrderDocument|undefined, reviewId:string|undefined;
  const accounts=new Map<string,string>();
  const publicFeed=async (url:string)=>{
    const r=await anon.request("GET",url);status(r,200);
    assert(record(r.json.summary) && record(r.json.meta));return r;
  };
  const remove=async (id:string)=>{
    const r=await admin.request("DELETE",adminPath+"/"+id,{reason:"Synthetic review integration test cleanup"});
    status(r,200);return r;
  };
  try{
    check(env.NODE_ENV==="development" && env.DB_NAME==="zoorca_dev","Development only");
    check(env.BETTER_AUTH_URL===base && env.CLIENT_URL===origin,"Expected local development API");
    const a=process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    const b=process.env.ZOORCA_DEMO_BUYER_PASSWORD;
    const s=process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
    check(a&&b&&s,"Demo credentials required");
    await connectDB();connected=true;assert.equal(mongoose.connection.name,"zoorca_dev");
    const db=mongoose.connection.getClient().db(env.DB_NAME);
    await delay(11_000);
    stage="exact demo accounts";
    await admin.login("admin@example.com",a!);
    await buyer.login("buyer1@example.com",b!);
    await seller.login("seller1@example.com",s!);
    for(const [session,email,role] of [
      [admin,"admin@example.com","admin"],[buyer,"buyer1@example.com","buyer"],[seller,"seller1@example.com","seller"],
    ] as const){
      const me=await session.request("GET","/api/v1/auth/me");status(me,200);assert(record(me.json.user));
      const row=await db.collection("user").findOne({email,role,isBanned:{$ne:true}});
      assert(row && String(row._id)===me.json.user.id);
      accounts.set(role,String(row._id));
    }
    status(await seller.request("GET","/api/v1/seller/check"),200);
    status(await admin.request("GET",adminPath),200);
    status(await anon.request("GET",path+"/me"),401);
    status(await admin.request("GET",path+"/me"),403);
    status(await seller.request("GET",adminPath),403);
    status(await buyer.request("GET",adminPath),403);
    pass("Development identities, purchaser access and administrator-only moderation");

    stage="locate retained synthetic verified paid delivered sandbox order";
    // Select only known previous integration-test data. Do not create, settle,
    // ship, deliver, refund, or otherwise modify any payment/order here.
    const fixtureFilter={
      buyerId:accounts.get("buyer")!, sellerId:accounts.get("seller")!,
      "listingSnapshot.title":/^TEST (?:Stripe|SSL) /,
      "listingSnapshot.description":{$in:[
        "Synthetic Stripe sandbox fixture; no shipment.",
        "Synthetic SSLCOMMERZ sandbox fixture; no shipment.",
      ]},
      "shippingAddress.name":"Synthetic Sandbox Buyer",
      "shippingAddress.addressLine":"Synthetic test address; do not deliver",
      "shippingAddress.phone":"01700000000",
    };
    const candidates=await db.collection<OrderDocument>("orders").find({
      ...fixtureFilter,status:"delivered",paymentStatus:"paid",
      paymentId:{$type:"objectId"},paidAt:{$type:"date"},shippedAt:{$type:"date"},deliveredAt:{$type:"date"},
    }).sort({createdAt:-1,_id:-1}).limit(100).toArray();
    for(const o of candidates){
      if(!(o.paymentId instanceof ObjectId) || !o.paymentAttemptId?.equals(o.paymentId))continue;
      const p=await db.collection<PaymentDocument>("payments").findOne({
        _id:o.paymentId,orderId:o._id,buyerId:o.buyerId,sellerId:o.sellerId,
        amountMinor:o.amountMinor,currency:"BDT",status:"paid",paidEver:true,
        provider:{$in:["stripe","sslcommerz"]},verifiedAt:{$type:"date"},paidAt:{$type:"date"},
        gatewayPaymentId:{$type:"string",$ne:""},
      });
      if(!p)continue;
      if(await db.collection("reviews").findOne({orderId:o._id},{projection:{_id:1}}))continue;
      order=o;break;
    }
    if(!order){
      console.error("No unused verified paid/delivered synthetic Stripe/SSL order found. Review test requires a prior verified sandbox order; no real or existing reviewed order will be changed.");
      throw Error("No eligible synthetic order");
    }
    const originalPayment=await db.collection<PaymentDocument>("payments").findOne({_id:order.paymentId!});
    assert(originalPayment);
    const oid=order._id.toHexString();
    const sid=encodeURIComponent(order.sellerId);
    const lid=order.listingId.toHexString();
    const sellerFeed="/api/v1/sellers/"+sid+"/reviews";
    const listingFeed=path+"/listings/"+lid;
    const orderState=path+"/order/"+oid;
    const baselineSeller=await publicFeed(sellerFeed);
    const baselineListing=await publicFeed(listingFeed);
    const sellerSummary=baselineSeller.json.summary;const listingSummary=baselineListing.json.summary;
    assert(record(sellerSummary)&&record(listingSummary));
    const baseSeller=Number(sellerSummary.totalReviews),baseListing=Number(listingSummary.totalReviews);
    assert(Number.isInteger(baseSeller)&&Number.isInteger(baseListing));
    const allowed=await buyer.request("GET",orderState);status(allowed,200);
    assert.equal(data(allowed).eligible,true);assert.equal(data(allowed).review,null);
    pass("Existing real sandbox capture and delivered order verified; no new payment or order mutation");

    stage="strict request and ownership guards";
    const input={orderId:oid,rating:5,comment:marker+" verified sandbox purchase"};
    status(await anon.request("POST",path,input),401);
    status(await admin.request("POST",path,input),403);
    status(await seller.request("POST",path,input),404);
    status(await seller.request("GET",orderState),404);
    for(const bad of [
      {...input,rating:0},{...input,rating:6},{...input,rating:4.5},{...input,rating:"5"},
      {...input,comment:"<script>bad</script>"},{...input,comment:"x"},
      {...input,sellerId:order.sellerId},{...input,reviewerId:order.buyerId},
      {...input,orderId:"bad"}, {...input,removedAt:null},
    ]) status(await buyer.request("POST",path,bad),400);
    status(await buyer.request("POST",path,{...input,orderId:new ObjectId().toHexString()}),404);
    status(await anon.request("GET",sellerFeed+"?rating=6"),400);
    pass("Guest/admin, non-owner purchaser, ID injection, invalid stars and unsafe comment rejected");

    stage="unpaid or cancelled prior synthetic order";
    const unpaid=await db.collection<OrderDocument>("orders").findOne({
      ...fixtureFilter,status:{$ne:"delivered"},paymentStatus:{$in:["pending","failed"]},
    });
    // If old Stripe expiry fixtures were removed, do not create a new order just
    // to fake a failed payment. Use a real retained synthetic cancelled order.
    const negative=unpaid??await db.collection<OrderDocument>("orders").findOne({
      buyerId:order.buyerId,sellerId:order.sellerId,status:"cancelled",paymentStatus:{$in:["pending","failed"]},
      "listingSnapshot.title":/^TEST Order /,
      "shippingAddress.name":"Synthetic Test Buyer",
      "shippingAddress.addressLine":"Synthetic test address, no delivery",
      "shippingAddress.phone":"01700000000",
    });
    assert(negative,"Retained unpaid/cancelled test order required");
    status(await buyer.request("POST",path,{...input,orderId:negative._id.toHexString()}),409);
    const ineligible=await buyer.request("GET",path+"/order/"+negative._id.toHexString());status(ineligible,200);
    assert.equal(data(ineligible).eligible,false);
    pass("Actual persisted unpaid/cancelled synthetic order cannot be reviewed");

    stage="concurrent review create";
    const results=await Promise.all([
      buyer.request("POST",path,input),buyer.request("POST",path,{...input,rating:4}),
    ]);
    assert.deepEqual(results.map(r=>r.status).sort((a,b)=>a-b),[201,409]);
    const created=data(results.find(r=>r.status===201)!);
    reviewId=idOf(created);
    const chosenRating=Number(created.rating);
    assert([4,5].includes(chosenRating));
    assert.equal(created.orderId,oid);assert.equal(created.sellerId,order.sellerId);assert.equal(created.listingId,lid);
    assert.equal(await db.collection("reviews").countDocuments({orderId:order._id}),1);
    const checked=await buyer.request("GET",orderState);status(checked,200);
    assert.equal(data(checked).eligible,false);assert(record(data(checked).review));assert.equal((data(checked).review as Json).id,reviewId);
    pass("Concurrent submission creates exactly one review; IDs derived from verified order");

    stage="public listing and seller ratings";
    const sellerRows=await publicFeed(sellerFeed);
    const listingRows=await publicFeed(listingFeed);
    for(const r of [sellerRows,listingRows]){
      const item=arr(r).find(x=>x.id===reviewId);assert(item);
      assert.equal(item.rating,chosenRating);assert.equal(item.verifiedPurchase,true);assert.equal(item.reviewerName,"Verified buyer");
      assert.deepEqual(Object.keys(item).sort(),["comment","createdAt","id","rating","reviewerName","verifiedPurchase"].sort());
    }
    assert(record(sellerRows.json.summary)&&record(listingRows.json.summary));
    assert.equal(sellerRows.json.summary.totalReviews,baseSeller+1);
    assert.equal(listingRows.json.summary.totalReviews,baseListing+1);
    assert(Array.isArray(sellerRows.json.summary.distribution));
    const distribution=sellerRows.json.summary.distribution as Json[];
    assert.equal(distribution.length,5);
    const total=distribution.reduce((n,x)=>n+Number(x.count),0);
    const weighted=distribution.reduce((n,x)=>n+Number(x.count)*Number(x.rating),0);
    assert.equal(total,baseSeller+1);
    assert.equal(sellerRows.json.summary.averageRating,Math.round(weighted/total*100)/100);
    const filtered=await publicFeed(sellerFeed+"?rating="+chosenRating+"&limit=1");
    assert(arr(filtered).every(x=>x.rating===chosenRating));
    assert(record(filtered.json.summary));assert.equal(filtered.json.summary.totalReviews,baseSeller+1);
    pass("Public historical listing/seller review, exact rating summary, distribution and safe anonymized projection");

    stage="owner and admin histories";
    const own=await buyer.request("GET",path+"/me?page=1&limit=12");status(own,200);
    assert(arr(own).some(x=>x.id===reviewId));
    const other=await seller.request("GET",path+"/me?page=1&limit=12");status(other,200);
    assert(!arr(other).some(x=>x.id===reviewId));
    const adminRows=await admin.request("GET",adminPath+"?q="+encodeURIComponent(marker)+"&visibility=visible");
    status(adminRows,200);assert.equal(arr(adminRows).length,1);assert.equal(arr(adminRows)[0].id,reviewId);
    status(await buyer.request("DELETE",adminPath+"/"+reviewId,{reason:"Unauthorized"}),403);
    status(await seller.request("DELETE",adminPath+"/"+reviewId,{reason:"Unauthorized"}),403);
    status(await admin.request("DELETE",adminPath+"/"+reviewId,{reason:""}),400);
    pass("Owner history isolated; admin review search and moderation authorization enforced");

    stage="soft removal and aggregate consistency";
    const removed=await remove(reviewId);assert.equal(removed.json.changed,true);assert.equal(data(removed).isRemoved,true);
    const afterSeller=await publicFeed(sellerFeed),afterListing=await publicFeed(listingFeed);
    assert(record(afterSeller.json.summary)&&record(afterListing.json.summary));
    assert.equal(afterSeller.json.summary.totalReviews,baseSeller);
    assert.equal(afterListing.json.summary.totalReviews,baseListing);
    assert(!arr(afterSeller).some(x=>x.id===reviewId));assert(!arr(afterListing).some(x=>x.id===reviewId));
    const again=await remove(reviewId);assert.equal(again.json.changed,false);
    status(await buyer.request("POST",path,input),409);
    const hiddenHistory=await buyer.request("GET",path+"/me?visibility=removed");status(hiddenHistory,200);
    assert(arr(hiddenHistory).some(x=>x.id===reviewId && x.isRemoved===true));
    pass("Soft removal immediately updates public aggregates and preserves one-review-per-order uniqueness");

    stage="audit and immutable payment/order history";
    const audit=await db.collection("auditEvents").find({"resource.type":"review","resource.id":reviewId}).toArray();
    assert.equal(audit.filter(x=>x.action==="review.create").length,1);
    assert.equal(audit.filter(x=>x.action==="review.remove").length,1);
    const persisted=await db.collection<OrderDocument>("orders").findOne({_id:order._id});
    assert.deepEqual(persisted,order);
    assert.deepEqual(await db.collection<PaymentDocument>("payments").findOne({_id:order.paymentId!}),originalPayment);
    assert.equal(await db.collection("reviews").countDocuments({orderId:order._id}),1);
    pass("Audit events written once; verified order/payment history is not rewritten");
  }catch(error:unknown){
    failed=true;
    const e=error as {name?:string;actual?:unknown;expected?:unknown};
    console.error("FAIL: "+stage+" ("+(e.name==="AssertionError"?"AssertionError":"Error")+")");
    if(typeof e.actual==="number" && typeof e.expected==="number")console.error("HTTP/value actual: "+e.actual+"; expected: "+e.expected);
    process.exitCode=1;
  }finally{
    let cleanupOk=true;
    // Only remove this exact synthetic review, if created. No prior reviews,
    // payment history, order state, catalog or media objects are modified.
    if(connected&&order){
      try{
        const row=await mongoose.connection.getClient().db(env.DB_NAME).collection("reviews")
          .findOne({orderId:order._id,comment:marker+" verified sandbox purchase"});
        if(row && !row.removedAt)await remove(String(row._id));
      }catch{cleanupOk=false;}
    }
    for(const session of cookies)await session.logout();
    if(connected){try{await mongoose.disconnect();}catch{cleanupOk=false;}}
    if(!cleanupOk){console.error("FAIL: test review cleanup; review marker "+marker);process.exitCode=1;}
    if(!failed&&cleanupOk)console.log("ALL "+count+" REVIEW AND RATING CHECKS PASSED");
    console.log("Synthetic marker: "+marker+". Test review retained as removed after successful cleanup; no payment or order changes.");
  }
}
void main();

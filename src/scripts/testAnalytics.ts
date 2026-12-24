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

const path="/api/v1/analytics";
const obj=(x:unknown):x is Json=>!!x&&typeof x==="object"&&!Array.isArray(x);
const status=(r:{status:number},n:number,label="HTTP result")=>assert.equal(r.status,n,label);
const record=(v:unknown)=>{assert(obj(v));return v;};
const arr=(v:unknown)=>{assert(Array.isArray(v));return v as Json[];};
const numeric=(v:unknown)=>{assert(typeof v==="number"&&Number.isSafeInteger(v)&&v>=0);return v;};
const id=(v:unknown)=>String(v);
const sortRecent=<T extends {_id:unknown;createdAt:Date}>(rows:T[])=>[...rows].sort((a,b)=>
  b.createdAt.getTime()-a.createdAt.getTime()||id(b._id).localeCompare(id(a._id)));
const month=(d:Date)=>{
  const p=new Intl.DateTimeFormat("en-US",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit"}).formatToParts(d);
  return p.find(x=>x.type==="year")?.value+"-"+p.find(x=>x.type==="month")?.value;
};
const labels=(asOf:Date,n:number)=>{
  const [y,m]=month(asOf).split("-").map(Number);
  return Array.from({length:n},(_,i)=>new Date(Date.UTC(y,m-n+i,1)).toISOString().slice(0,7));
};
const within=(d:unknown,asOf:Date,label:string)=>d instanceof Date&&d<=asOf&&month(d)===label;
const dist=(items:Json[],states:string[],classify:(x:Json)=>unknown)=>states.map(status=>({
  status,count:items.filter(r=>{
    const s=classify(r);return status==="other"?!states.includes(String(s))||s==="other":s===status;
  }).length,
}));
const orderStates=["pending","confirmed","shipped","delivered","cancelled","refunded","other"];
const paymentStates=["pending","paid","failed","refunded","other"];
const listingStates=["active","pending","sold","rejected","archived","other"];
const appStates=["pending","approved","rejected","other"];
const sum=(rows:{amountMinor:number}[])=>rows.reduce((n,r)=>n+r.amountMinor,0);
const noPrivate=(value:unknown)=>{
  if(Array.isArray(value)){for(const item of value)noPrivate(item);return;}
  if(!obj(value))return;
  const forbidden=["email","shippingAddress","buyerName","phone","address","password","token","secret","gatewayPaymentId","gatewayCheckoutId",
    "verificationDocumentKey","credential","dedupeKey","reviewerId","removedBy","moderationReason","transactionId","paymentId"];
  for(const [k,v] of Object.entries(value)){assert(!forbidden.includes(k),"Private analytics field");noPrivate(v);}
};

async function main(){
  let stage="environment",passed=0,connected=false,failed=false;
  const pass=(s:string)=>{passed++;console.log("PASS: "+s);};
  const admin=new Session(),buyer=new Session(),seller=new Session(),seller2=new Session(),guest=new Session();
  const db=()=>mongoose.connection.getClient().db(env.DB_NAME);
  const fetchDashboard=async(session:Session,kind:string,months=6)=>{
    const r=await session.request("GET",path+"/"+kind+"?months="+months);status(r,200,kind);
    const d=record(r.json.data);assert.equal(d.currency,"BDT");assert.equal(d.timeZone,"Asia/Dhaka");
    assert.equal(d.salesBasis,"currently_verified_paid_gmv");assert.equal(d.partialRefundsSupported,false);
    assert.equal(d.months,months);noPrivate(d);return d;
  };
  try{
    assert.equal(env.NODE_ENV,"development");assert.equal(env.DB_NAME,"zoorca_dev");
    assert.equal(env.BETTER_AUTH_URL,base);assert.equal(env.CLIENT_URL,origin);
    const a=process.env.ZOORCA_DEMO_ADMIN_PASSWORD,b=process.env.ZOORCA_DEMO_BUYER_PASSWORD,
      s=process.env.ZOORCA_DEMO_SELLER1_PASSWORD,t=process.env.ZOORCA_DEMO_SELLER2_PASSWORD;
    assert(a&&b&&s&&t,"Exact demo credentials required");
    await connectDB();connected=true;assert.equal(mongoose.connection.name,"zoorca_dev");
    await delay(11_000);
    stage="role boundaries";
    const accountIds=new Map<string,string>();
    for(const [session,email,role,password] of [
      [admin,"admin@example.com","admin",a],[buyer,"buyer1@example.com","buyer",b],
      [seller,"seller1@example.com","seller",s],[seller2,"seller2@example.com","seller",t],
    ] as const){
      if(session===seller2)await delay(11_000);
      await session.login(email,password);
      const me=await session.request("GET","/api/v1/auth/me");status(me,200);
      const user=await db().collection("user").findOne({email,role,isBanned:{$ne:true}});
      assert(user&&id(user._id)===record(me.json.user).id);accountIds.set(email,id(user._id));
    }
    status(await seller.request("GET","/api/v1/seller/check"),200);
    status(await seller2.request("GET","/api/v1/seller/check"),200);
    for(const kind of ["user","seller","admin"])status(await guest.request("GET",path+"/"+kind),401);
    for(const [session,kind] of [[buyer,"seller"],[buyer,"admin"],[seller,"admin"],[seller2,"admin"],[admin,"user"],[admin,"seller"]] as const)
      status(await session.request("GET",path+"/"+kind),403);
    pass("Exact authenticated development identities and separate buyer/seller/admin dashboard permissions");

    stage="bounded query and owner injection";
    for(const [session,kind] of [[buyer,"user"],[seller,"seller"],[admin,"admin"]] as const){
      for(const query of ["months=0","months=13","months=1.5","months=no","buyerId=other","sellerId=other","userId=other"])
        status(await session.request("GET",path+"/"+kind+"?"+query),400);
    }
    pass("Invalid date-window size and client-injected scope rejected");

    stage="read-only database reference";
    // Bounded development-only reference calculations using raw stored rows.
    // Do not print private fields or provider identifiers.
    const readSnapshot=async()=>{
      const [orders,payments,listings,users,categories,apps,reviews]=await Promise.all([
        db().collection<OrderDocument>("orders").find({}, {projection:{_id:1,orderNumber:1,buyerId:1,sellerId:1,listingId:1,
          amountMinor:1,currency:1,status:1,paymentStatus:1,paymentId:1,paymentAttemptId:1,paidAt:1,
          "listingSnapshot.title":1,"listingSnapshot.categoryId":1,"listingSnapshot.category":1,createdAt:1}}).sort({_id:1}).limit(10001).toArray(),
        db().collection<PaymentDocument>("payments").find({}, {projection:{_id:1,orderId:1,buyerId:1,sellerId:1,amountMinor:1,
          currency:1,provider:1,status:1,paidEver:1,paidAt:1,verifiedAt:1,gatewayPaymentId:1}}).sort({_id:1}).limit(10001).toArray(),
        db().collection("listings").find({}, {projection:{_id:1,sellerId:1,categoryId:1,status:1,isArchived:1,
          reservedOrderId:1,views:1,createdAt:1}}).sort({_id:1}).limit(10001).toArray(),
        db().collection("user").find({}, {projection:{_id:1,role:1,sellerStatus:1,isBanned:1,sellerSuspended:1,wishlist:1}}).sort({_id:1}).limit(10001).toArray(),
        db().collection("categories").find({}, {projection:{_id:1,name:1,isActive:1}}).sort({_id:1}).limit(10001).toArray(),
        db().collection("sellerApplications").find({}, {projection:{_id:1,status:1,createdAt:1,reviewedAt:1}}).sort({_id:1}).limit(10001).toArray(),
        db().collection("reviews").find({}, {projection:{_id:1,reviewerId:1,orderId:1,listingId:1,rating:1,
          comment:1,removedAt:1,createdAt:1}}).sort({_id:1}).limit(10001).toArray(),
      ]);
      for(const rows of [orders,payments,listings,users,categories,apps,reviews])assert(rows.length<=10000,"Reference test bounded to 10k documents per collection");
      return {orders,payments,listings,users,categories,apps,reviews};
    };
    const baseline=await readSnapshot();
    const allOrders=baseline.orders;
    const paymentById=new Map(baseline.payments.map(p=>[id(p._id),p]));
    const verified=(o:OrderDocument)=>{
      if(!(o.paymentId instanceof ObjectId)||!(o.paymentAttemptId instanceof ObjectId)||!o.paymentId.equals(o.paymentAttemptId)
        ||o.paymentStatus!=="paid"||!["confirmed","shipped","delivered"].includes(o.status)||o.currency!=="BDT"
        ||!(o.paidAt instanceof Date)||!Number.isSafeInteger(o.amountMinor)||o.amountMinor<=0)return undefined;
      const p=paymentById.get(id(o.paymentId));
      return p&&id(p.orderId)===id(o._id)&&p.buyerId===o.buyerId&&p.sellerId===o.sellerId&&p.amountMinor===o.amountMinor&&
        p.currency==="BDT"&&p.status==="paid"&&p.paidEver===true&&["stripe","sslcommerz"].includes(p.provider)&&
        p.paidAt instanceof Date&&p.verifiedAt instanceof Date&&typeof p.gatewayPaymentId==="string"&&!!p.gatewayPaymentId?p:undefined;
    };
    assert(allOrders.some(o=>verified(o)),"Previous verified sandbox purchase required");
    assert(baseline.listings.length>=75,"Seeded demo catalog expected");
    const expectedOrders=(orders:OrderDocument[])=>{
      const paid=orders.filter(o=>verified(o));
      return {totalOrders:orders.length,verifiedPaidOrders:paid.length,minor:sum(paid),
        pendingShipments:paid.filter(o=>o.status==="confirmed").length,
        refundMarkedOrders:orders.filter(o=>o.status==="refunded"||o.paymentStatus==="refunded").length,
        unverifiedPaidOrders:orders.filter(o=>o.paymentStatus==="paid"&&!verified(o)).length};
    };
    const verifyOrder=(dash:Json,orders:OrderDocument[],buyerView=false)=>{
      const x=record(dash.summary),expected=expectedOrders(orders);
      assert.equal(x.totalOrders,expected.totalOrders);assert.equal(x.verifiedPaidOrders,expected.verifiedPaidOrders);
      assert.equal(x.refundMarkedOrders,expected.refundMarkedOrders);assert.equal(x.unverifiedPaidOrders,expected.unverifiedPaidOrders);
      if(buyerView){assert.equal(x.totalSpentMinor,expected.minor);assert.equal(x.totalSpent,expected.minor/100);}
      else{assert.equal(x.paidAmountMinor,expected.minor);assert.equal(x.paidAmount,expected.minor/100);
        assert.equal(x.totalSalesAmountMinor,expected.minor);assert.equal(x.totalSalesAmount,expected.minor/100);
        assert.equal(x.pendingShipments,expected.pendingShipments);}
      assert.deepEqual(dash.orderStatusDistribution,dist(orders as unknown as Json[],orderStates,o=>o.status));
      assert.deepEqual(dash.paymentStatusDistribution,dist(orders as unknown as Json[],paymentStates,o=>o.paymentStatus));
      if(!buyerView){
        assert.deepEqual(dash.paymentMethodBreakdown,["stripe","sslcommerz"].map(provider=>{
          const paid=orders.filter(o=>verified(o)?.provider===provider);
          return {provider,verifiedPaidOrders:paid.length,paidAmountMinor:sum(paid),paidAmount:sum(paid)/100};
        }));
      }
      const recent=arr(dash.recentOrders);
      const expectedRecent=sortRecent(orders).slice(0,5);
      assert.deepEqual(recent.map(o=>o.id),expectedRecent.map(o=>id(o._id)));
      for(const [i,r] of recent.entries()){
        assert.equal(r.amountMinor,expectedRecent[i].amountMinor);assert.equal(r.amount,expectedRecent[i].amountMinor/100);
        assert.equal(r.verifiedPaid,!!verified(expectedRecent[i]));assert.equal(r.status,expectedRecent[i].status);
      }
    };
    const verifyListing=(dash:Json,listingRows:Json[])=>{
      const expected=dist(listingRows,listingStates,r=>r.isArchived===true?"archived":r.status);
      assert.deepEqual(dash.listingStatusDistribution,expected);
      const x=record(dash.summary);assert.equal(x.totalListings,listingRows.length);
      for(const state of ["active","pending","sold","rejected","archived"]){
        assert.equal(x[state+"Listings"],expected.find(r=>r.status===state)?.count);
      }
    };
    const buyerId=accountIds.get("buyer1@example.com")!,sellerId=accountIds.get("seller1@example.com")!,
      otherId=accountIds.get("seller2@example.com")!;
    const buyerOrders=allOrders.filter(o=>o.buyerId===buyerId),sellerOrders=allOrders.filter(o=>o.sellerId===sellerId),
      otherOrders=allOrders.filter(o=>o.sellerId===otherId);
    const sellerListings=baseline.listings.filter(l=>l.sellerId===sellerId);
    const otherListings=baseline.listings.filter(l=>l.sellerId===otherId);
    stage="buyer totals, wishlist and review history";
    const buyerData=await fetchDashboard(buyer,"user");
    verifyOrder(buyerData,buyerOrders,true);
    const buyerRow=baseline.users.find(u=>id(u._id)===buyerId);assert(buyerRow);
    assert.equal(record(buyerData.summary).wishlistCount,Array.isArray(buyerRow.wishlist)?buyerRow.wishlist.length:0);
    const reviews=sortRecent(baseline.reviews.filter(r=>r.reviewerId===buyerId).map(r=>({_id:r._id,createdAt:r.createdAt as Date,rating:r.rating,removedAt:r.removedAt}))).slice(0,5);
    const gotReviews=arr(buyerData.recentReviews);
    assert.deepEqual(gotReviews.map(r=>r.id),reviews.map(r=>id(r._id)));
    for(const [i,r] of gotReviews.entries()){assert.equal(r.rating,reviews[i].rating);assert.equal(r.isRemoved,reviews[i].removedAt!=null);}
    const sellerBuy=await fetchDashboard(seller,"user");
    verifyOrder(sellerBuy,allOrders.filter(o=>o.buyerId===sellerId),true);
    pass("Buyer purchases, verified spending, wishlist and own recent reviews match persisted data; seller purchase view isolated");

    stage="seller isolation and verified revenue";
    const sellerData=await fetchDashboard(seller,"seller"),otherData=await fetchDashboard(seller2,"seller");
    verifyOrder(sellerData,sellerOrders);verifyListing(sellerData,sellerListings);
    verifyOrder(otherData,otherOrders);verifyListing(otherData,otherListings);
    pass("Two approved sellers have independent listing/order distributions, exact paid revenue and pending shipments");

    stage="admin all-time counts and sales";
    const adminData=await fetchDashboard(admin,"admin");
    verifyOrder(adminData,allOrders);verifyListing(adminData,baseline.listings);
    const x=record(adminData.summary),u=baseline.users,apps=baseline.apps;
    const approved=u.filter(v=>v.role==="seller"&&v.sellerStatus==="approved");
    const pending=u.filter(v=>["buyer","seller"].includes(v.role)&&v.sellerStatus==="pending");
    assert.equal(x.totalUsers,u.length);assert.equal(x.buyers,u.filter(v=>v.role==="buyer").length);
    assert.equal(x.sellers,u.filter(v=>v.role==="seller").length);assert.equal(x.admins,u.filter(v=>v.role==="admin").length);
    assert.equal(x.bannedUsers,u.filter(v=>v.isBanned===true).length);
    assert.equal(x.approvedSellerAccounts,approved.length);assert.equal(x.pendingSellerAccounts,pending.length);
    assert.equal(x.totalSellers,approved.length+pending.length);
    assert.equal(x.activeApprovedSellers,approved.filter(v=>v.isBanned!==true&&v.sellerSuspended!==true).length);
    assert.equal(x.suspendedSellers,u.filter(v=>v.role==="seller"&&v.sellerSuspended===true).length);
    assert.equal(x.totalApplications,apps.length);
    for(const st of ["pending","approved","rejected"])assert.equal(x[st+"Applications"],apps.filter(v=>v.status===st).length);
    assert.deepEqual(adminData.applicationStatusDistribution,dist(apps,appStates,v=>v.status));
    assert.equal(x.totalSalesAmountMinor,sum(allOrders.filter(o=>verified(o))));
    pass("Platform users, seller accounts, applications, listings and verified sales GMV match persisted records without double counting");

    stage="Bangladesh monthly series";
    const verifyMonthly=(d:Json,orders:OrderDocument[],n:number,listings?:Json[],apps?:Json[])=>{
      const asOf=new Date(String(d.asOf));assert(Number.isFinite(asOf.getTime()));
      const series=arr(d.monthly);assert.deepEqual(series.map(p=>p.month),labels(asOf,n));
      for(const point of series){
        const label=String(point.month);
        const paid=orders.filter(o=>within(verified(o)?.paidAt,asOf,label));
        assert.equal(point.orders,orders.filter(o=>within(o.createdAt,asOf,label)).length);
        assert.equal(point.verifiedPaidOrders,paid.length);assert.equal(point.paidAmountMinor,sum(paid));assert.equal(point.paidAmount,sum(paid)/100);
        if(listings)assert.equal(point.newListings,listings.filter(r=>within(r.createdAt,asOf,label)).length);
        if(apps){
          assert.equal(point.sellerApplications,apps.filter(r=>within(r.createdAt,asOf,label)).length);
          assert.equal(point.approvedApplications,apps.filter(r=>r.status==="approved"&&within(r.reviewedAt,asOf,label)).length);
          assert.equal(point.rejectedApplications,apps.filter(r=>r.status==="rejected"&&within(r.reviewedAt,asOf,label)).length);
        }
      }
    };
    verifyMonthly(buyerData,buyerOrders,6);
    verifyMonthly(sellerData,sellerOrders,6,sellerListings);
    verifyMonthly(otherData,otherOrders,6,otherListings);
    verifyMonthly(adminData,allOrders,6,baseline.listings,apps);
    const twelve=await fetchDashboard(admin,"admin",12);
    verifyMonthly(twelve,allOrders,12,baseline.listings,apps);
    assert.equal(record(twelve.summary).totalSalesAmountMinor,x.totalSalesAmountMinor);
    pass("Six/twelve calendar months, zero-filled series, Dhaka timezone, orders and paid capture months, listing and application decisions verified");

    stage="category popularity and paid category sales";
    const categoryMap=new Map(baseline.categories.map(c=>[id(c._id),c]));
    const eligible=new Set(approved.filter(v=>v.isBanned!==true&&v.sellerSuspended!==true).map(v=>id(v._id)));
    const popular=new Map<string,{categoryId:string;name:string;listingCount:number;views:number}>();
    for(const l of baseline.listings){
      const c=categoryMap.get(id(l.categoryId));
      if(l.status!=="active"||l.isArchived!==false||l.reservedOrderId!=null||!c||c.isActive!==true||!eligible.has(String(l.sellerId)))continue;
      const key=id(c._id);const row=popular.get(key)??{categoryId:key,name:String(c.name),listingCount:0,views:0};
      row.listingCount++;if(typeof l.views==="number")row.views+=l.views;popular.set(key,row);
    }
    const expectedPopular=[...popular.values()].sort((a,b)=>b.views-a.views||b.listingCount-a.listingCount||a.categoryId.localeCompare(b.categoryId)).slice(0,8);
    assert.deepEqual(adminData.popularCategories,expectedPopular);
    const categorySales=new Map<string,{categoryId:string;name:string;verifiedPaidOrders:number;paidAmountMinor:number;paidAmount:number}>();
    for(const o of allOrders.filter(r=>verified(r))){
      const key=o.listingSnapshot.categoryId;if(typeof key!=="string")continue;
      const row=categorySales.get(key)??{categoryId:key,name:String(categoryMap.get(key)?.name??o.listingSnapshot.category??"Historical category"),
        verifiedPaidOrders:0,paidAmountMinor:0,paidAmount:0};
      row.verifiedPaidOrders++;row.paidAmountMinor+=o.amountMinor;row.paidAmount=row.paidAmountMinor/100;categorySales.set(key,row);
    }
    const expectedSales=[...categorySales.values()].sort((a,b)=>b.verifiedPaidOrders-a.verifiedPaidOrders||b.paidAmountMinor-a.paidAmountMinor||
      a.categoryId.localeCompare(b.categoryId)).slice(0,8);
    assert.deepEqual(adminData.categorySales,expectedSales);
    pass("Category popularity uses public eligible inventory/views; paid category sales use verified order snapshots and exact BDT");

    stage="business data unchanged";
    assert.deepEqual(await readSnapshot(),baseline);
    for(const d of [buyerData,sellerBuy,sellerData,otherData,adminData,twelve])noPrivate(d);
    numeric(x.totalSalesAmountMinor);
    pass("Dashboard responses safe and all checked business records unchanged; no new payments, products, reviews or business writes");
  }catch(error:unknown){
    failed=true;const e=error as {name?:string;actual?:unknown;expected?:unknown};
    console.error("FAIL: "+stage+" ("+(e.name==="AssertionError"?"AssertionError":"Error")+")");
    if(typeof e.actual==="number"&&typeof e.expected==="number")console.error("HTTP/value actual: "+e.actual+"; expected: "+e.expected);
    process.exitCode=1;
  }finally{
    for(const session of cookies)await session.logout();
    if(connected){try{await mongoose.disconnect();}catch{failed=true;process.exitCode=1;}}
    if(!failed)console.log("ALL "+passed+" DASHBOARD ANALYTICS CHECKS PASSED");
  }
}
void main();

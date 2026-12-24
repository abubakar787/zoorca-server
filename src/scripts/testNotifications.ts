import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { setTimeout as delay } from "node:timers/promises";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import type { OrderDocument } from "../modules/orders/order.service.js";
import { notificationTypes } from "../modules/notifications/notification.validation.js";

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

  async register(email: string, password: string, name: string) {
    const r=await this.request("POST","/api/auth/sign-up/email",{email,password,name},false);
    assert.equal(r.status,200,"Disposable signup failed");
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

const path="/api/v1/notifications";
const marker="TEST Notification "+randomUUID().slice(0,8);
const obj=(x:unknown):x is Json=>!!x&&typeof x==="object"&&!Array.isArray(x);
const data=(r:{json:Json})=>{assert(obj(r.json.data));return r.json.data;};
const rows=(r:{json:Json})=>{assert(Array.isArray(r.json.data));return r.json.data as Json[];};
const meta=(r:{json:Json})=>{assert(obj(r.json.meta));return r.json.meta;};
const status=(r:{status:number},n:number,label="HTTP result")=>assert.equal(r.status,n,label);
const safeKeys=["id","type","title","message","resourceType","resourceId","isRead","readAt","createdAt"].sort();
const assertSafe=(r:Json)=>assert.deepEqual(Object.keys(r).sort(),safeKeys);
const types=[...notificationTypes];

async function main(){
  let stage="environment",passed=0,connected=false,failed=false;
  const pass=(s:string)=>{passed++;console.log("PASS: "+s);};
  const admin=new Session(),buyer=new Session(),seller=new Session(),disposable=new Session(),guest=new Session();
  let fixtureUserId:string|undefined;
  const fixtureIds:ObjectId[]=[];
  const db=()=>mongoose.connection.getClient().db(env.DB_NAME);
  const collection=()=>db().collection("notifications");
  const list=async(session:Session,query="")=>{
    const r=await session.request("GET",path+query);status(r,200,"List");return r;
  };
  const count=async(session:Session)=>{
    const r=await session.request("GET",path+"/count");status(r,200,"Unread count");
    return Number(data(r).unreadCount);
  };
  const read=async(session:Session,id:string)=>{
    const r=await session.request("PATCH",path+"/"+id+"/read",{});
    status(r,200,"Read");return r;
  };
  const all=async(session:Session)=>{
    const r=await session.request("PATCH",path+"/read-all");status(r,200,"Read all");return data(r);
  };
  try{
    assert.equal(env.NODE_ENV,"development");assert.equal(env.DB_NAME,"zoorca_dev");
    assert.equal(env.BETTER_AUTH_URL,base);assert.equal(env.CLIENT_URL,origin);
    const a=process.env.ZOORCA_DEMO_ADMIN_PASSWORD,b=process.env.ZOORCA_DEMO_BUYER_PASSWORD,s=process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
    assert(a&&b&&s,"Exact demo passwords required");
    await connectDB();connected=true;assert.equal(mongoose.connection.name,"zoorca_dev");
    await delay(11_000);
    stage="exact existing development identities";
    const identities=new Map<string,string>();
    for(const [session,email,role,password] of [
      [admin,"admin@example.com","admin",a],[buyer,"buyer1@example.com","buyer",b],[seller,"seller1@example.com","seller",s],
    ] as const){
      await session.login(email,password);
      const me=await session.request("GET","/api/v1/auth/me");status(me,200);assert(obj(me.json.user));
      const user=await db().collection("user").findOne({email,role,isBanned:{$ne:true}});
      assert(user&&String(user._id)===me.json.user.id);
      identities.set(role,String(user._id));
      const expected=await collection().countDocuments({userId:String(user._id),type:{$in:types},readAt:null});
      const feed=await list(session);
      assert.equal(meta(feed).unreadCount,expected);assert.equal(await count(session),expected);
      const ids=rows(feed).map(x=>{assertSafe(x);assert(typeof x.id==="string");return new ObjectId(x.id);});
      assert.equal(await collection().countDocuments({_id:{$in:ids},userId:String(user._id)}),ids.length);
    }
    status(await guest.request("GET",path),401);status(await guest.request("GET",path+"/count"),401);
    status(await guest.request("PATCH",path+"/read-all",{}),401);
    pass("Buyer, seller and admin receive only their own persisted notifications; guests denied");

    stage="existing sandbox commerce event evidence";
    // Read-only evidence from previous real sandbox order tests; no payment,
    // fulfillment or notification state transition is triggered here.
    const buyerId=identities.get("buyer")!,sellerId=identities.get("seller")!;
    const previous=await collection().find({userId:{$in:[...identities.values()]}}).sort({_id:1}).toArray();
    const candidates=await db().collection<OrderDocument>("orders").find({
      buyerId,sellerId,status:"delivered",paymentStatus:"paid",
      "listingSnapshot.title":/^TEST (?:Stripe|SSL) /,
      "listingSnapshot.description":{$in:["Synthetic Stripe sandbox fixture; no shipment.","Synthetic SSLCOMMERZ sandbox fixture; no shipment."]},
      "shippingAddress.name":"Synthetic Sandbox Buyer",
      "shippingAddress.addressLine":"Synthetic test address; do not deliver",
      "shippingAddress.phone":"01700000000",
    }).sort({createdAt:-1}).limit(100).toArray();
    let selected:OrderDocument|undefined;
    let evidence:Json[]=[];
    for(const order of candidates){
      const events=await collection().find({resourceType:"order",resourceId:order._id.toHexString(),
        type:{$in:["payment_success","paid_order_received","order_shipped","order_delivered"]}}).toArray();
      if(events.length!==4)continue;
      const matches=(type:string,id:string)=>events.filter(e=>e.type===type&&e.userId===id).length===1;
      if(!matches("payment_success",buyerId)||!matches("order_shipped",buyerId)||
        !matches("paid_order_received",sellerId)||!matches("order_delivered",sellerId))continue;
        if (!(order.paymentId instanceof ObjectId)) continue;
      const paid=await db().collection("payments").findOne({_id:order.paymentId,orderId:order._id,buyerId,sellerId,
        amountMinor:order.amountMinor,status:"paid",paidEver:true,verifiedAt:{$type:"date"}});
      if(!paid)continue;
      const listingNotice=await collection().findOne({userId:sellerId,type:"listing_moderation",resourceType:"listing",
        resourceId:order.listingId.toHexString(),title:"Listing approved"});
      if(!listingNotice)continue;
      selected=order;evidence=[...events,listingNotice];break;
    }
    assert(selected,"Previous verified synthetic sandbox order with persisted notifications required");
    const findVisible=async(session:Session,row:Json)=>{
      const type=String(row.type);let page=1;
      for(;;){
        const r=await list(session,"?type="+encodeURIComponent(type)+"&limit=50&page="+page);
        const item=rows(r).find(x=>x.id===String(row._id));
        if(item){assertSafe(item);assert.equal(item.resourceId,row.resourceId);return;}
        assert(page<Number(meta(r).totalPages)&&page<20,"Persisted event was not found in the permitted owner feed");
        page++;
      }
    };
    for(const event of evidence)await findVisible(event.userId===buyerId?buyer:seller,event);
    pass("Retained sandbox buyer payment/shipment and seller paid order/delivery/listing decision events are visible without duplicating or changing them");

    stage="disposable reader account and isolated records";
    await delay(11_000);
    const email="test-notifications-"+randomUUID()+"@example.com";
    const password=randomUUID()+randomUUID();
    assert.equal(await db().collection("user").countDocuments({email}),0);
    await disposable.register(email,password,marker);
    const me=await disposable.request("GET","/api/v1/auth/me");status(me,200);assert(obj(me.json.user));
    const fixtureUser=await db().collection("user").findOne({email,name:marker,role:"buyer",isBanned:{$ne:true}});
    assert(fixtureUser&&String(fixtureUser._id)===me.json.user.id);
    fixtureUserId=String(fixtureUser._id);
    assert(![...identities.values()].includes(fixtureUserId));
    assert.equal(await collection().countDocuments({userId:fixtureUserId}),0);
    assert.equal(await count(disposable),0);
    const empty=await list(disposable);assert.equal(rows(empty).length,0);assert.equal(meta(empty).total,0);
    const now=new Date();
    for(let i=0;i<4;i++){
      const _id=new ObjectId();fixtureIds.push(_id);
      await collection().insertOne({
        _id,userId:fixtureUserId,type:i===0?"listing_moderation":"seller_application",
        title:i===0?"Listing approved":"Seller application rejected",
        message:"Synthetic reader fixture; not a real listing/application or business event.",
        resourceType:i===0?"listing":"sellerApplication",resourceId:new ObjectId().toHexString(),
        readAt:i===0?new Date(now.getTime()-60_000):null,
        createdAt:new Date(now.getTime()-4000+i*1000),
        dedupeKey:marker+":"+i,internalTestProbe:"must not expose",
      });
    }
    pass("Disposable development buyer starts empty; four synthetic read-status fixtures isolated from existing accounts");

    stage="strict validation and ownership";
    const id=fixtureIds[3].toHexString();
    for(const invalid of ["?page=0","?limit=51","?status=bad","?type=bad","?userId="+buyerId]){
      status(await disposable.request("GET",path+invalid),400);
    }
    status(await disposable.request("GET",path+"/count?userId="+buyerId),400);
    status(await disposable.request("PATCH",path+"/bad/read",{}),400);
    status(await disposable.request("PATCH",path+"/"+id+"/read",{readAt:null}),400);
    status(await disposable.request("PATCH",path+"/read-all",{userId:buyerId}),400);
    status(await disposable.request("PATCH",path+"/read-all?userId="+buyerId,{}),400);
    for(const other of [admin,buyer,seller]){
      status(await other.request("PATCH",path+"/"+id+"/read",{}),404);
      const r=await list(other,"?limit=50");
      assert(rows(r).every(x=>!fixtureIds.some(fid=>fid.toHexString()===x.id)));
    }
    status(await guest.request("PATCH",path+"/"+id+"/read",{}),401);
    status(await disposable.request("PATCH",path+"/"+String(evidence[0]._id)+"/read",{}),404);
    status(await disposable.request("PATCH",path+"/"+new ObjectId().toHexString()+"/read",{}),404);
    assert.equal(await count(disposable),3);
    pass("Unknown fields, malformed ID, invalid filters and cross-account read attempts rejected (including admin)");

    stage="read-only pagination, filters and projection";
    const first=await list(disposable,"?page=1&limit=2"),second=await list(disposable,"?page=2&limit=2");
    assert.deepEqual(rows(first).map(x=>x.id),[fixtureIds[3].toHexString(),fixtureIds[2].toHexString()]);
    assert.deepEqual(rows(second).map(x=>x.id),[fixtureIds[1].toHexString(),fixtureIds[0].toHexString()]);
    assert.equal(meta(first).total,4);assert.equal(meta(first).totalPages,2);assert.equal(meta(first).unreadCount,3);
    for(const item of [...rows(first),...rows(second)]){
      assertSafe(item);assert(item.message!=="Synthetic reader fixture; not a real listing/application or business event.");
      assert(typeof item.resourceId==="string");
    }
    const unread=await list(disposable,"?status=unread");assert.equal(meta(unread).total,3);
    assert(rows(unread).every(x=>x.isRead===false&&x.readAt===null));
    const already=await list(disposable,"?status=read");assert.equal(meta(already).total,1);
    assert.equal(rows(already)[0].id,fixtureIds[0].toHexString());assert.equal(rows(already)[0].isRead,true);
    const filtered=await list(disposable,"?type=listing_moderation");
    assert.equal(meta(filtered).total,1);assert.equal(meta(filtered).unreadCount,3);
    pass("Newest-first pagination, status/type filters, total and account-wide unread badge, safe static projection");

    stage="concurrent mark one read";
    const [r1,r2]=await Promise.all([read(disposable,id),read(disposable,id.toUpperCase())]);
    assert.deepEqual([r1.json.changed,r2.json.changed].sort(),[false,true]);
    const firstRead=data(r1).readAt;assert(typeof firstRead==="string");assert.equal(data(r2).readAt,firstRead);
    assert.equal(data(r1).isRead,true);assert.equal(await count(disposable),2);
    const repeat=await read(disposable,id);assert.equal(repeat.json.changed,false);assert.equal(data(repeat).readAt,firstRead);
    pass("Concurrent and repeated single read is atomic/idempotent; timestamp and unread count correct");

    stage="read all and timestamp preservation";
    const prior=await collection().findOne({_id:fixtureIds[0],userId:fixtureUserId});assert(prior);
    assert.equal((await all(disposable)).updatedCount,2);
    assert.equal((await all(disposable)).updatedCount,0);
    assert.equal(await count(disposable),0);
    const readFeed=await list(disposable,"?status=read"),emptyFeed=await list(disposable,"?status=unread");
    assert.equal(meta(readFeed).total,4);assert.equal(meta(emptyFeed).total,0);assert.equal(meta(emptyFeed).unreadCount,0);
    assert.equal(rows(readFeed).find(x=>x.id===id)?.readAt,firstRead);
    const retained=await collection().findOne({_id:fixtureIds[0],userId:fixtureUserId});
    assert.deepEqual(retained?.readAt,prior.readAt);
    pass("Owner-only Mark All Read changes unread rows once and preserves earlier read timestamps");

    stage="existing record integrity";
    const after=await collection().find({userId:{$in:[...identities.values()]}}).sort({_id:1}).toArray();
    assert.deepEqual(after,previous);
    pass("Existing buyer, seller and admin notification records unchanged");
  }catch(error:unknown){
    failed=true;const e=error as {name?:string;actual?:unknown;expected?:unknown};
    console.error("FAIL: "+stage+" ("+(e.name==="AssertionError"?"AssertionError":"Error")+")");
    if(typeof e.actual==="number"&&typeof e.expected==="number")console.error("HTTP/value actual: "+e.actual+"; expected: "+e.expected);
    process.exitCode=1;
  }finally{
    let cleanupOk=true;
    // Delete only this run's explicitly inserted synthetic notification IDs.
    // Never delete existing notifications, user accounts, payments or orders.
    if(connected&&fixtureUserId&&fixtureIds.length){
      try{
        await collection().deleteMany({userId:fixtureUserId,_id:{$in:fixtureIds},
          dedupeKey:{$in:[0,1,2,3].map(i=>marker+":"+i)}});
        assert.equal(await collection().countDocuments({userId:fixtureUserId,_id:{$in:fixtureIds}}),0);
      }catch{cleanupOk=false;}
    }
    for(const session of cookies)await session.logout();
    if(connected){try{await mongoose.disconnect();}catch{cleanupOk=false;}}
    if(!cleanupOk){console.error("FAIL: isolated notification cleanup; synthetic marker "+marker);process.exitCode=1;}
    if(!failed&&cleanupOk)console.log("ALL "+passed+" NOTIFICATION CHECKS PASSED");
    console.log("Synthetic marker: "+marker+". Disposable buyer may be retained, synthetic read-status records cleaned on success; existing history unchanged.");
  }
}
void main();

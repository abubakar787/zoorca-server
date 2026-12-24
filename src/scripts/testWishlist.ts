import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { setTimeout as delay } from "node:timers/promises";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { getStorageConfig } from "../config/storage-env.js";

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

const path = "/api/v1/wishlist";
const sellerPath = "/api/v1/seller/listings";
const listingAdmin = "/api/v1/admin/listings";
const categoryPath = "/api/v1/admin/categories";
const marker = "TEST Wishlist " + randomUUID().slice(0,8);
const status = (r: {status:number}, expected:number) => assert.equal(r.status,expected);
const idOf = (d:Json) => { assert(typeof d.id==="string" && /^[a-fA-F0-9]{24}$/.test(d.id)); return d.id; };
const arr = (r:{json:Json}) => { assert(Array.isArray(r.json.data)); return r.json.data as Json[]; };
const record = (x:unknown): x is Json => !!x && typeof x==="object" && !Array.isArray(x);

async function main() {
  let stage="environment", checks=0, connected=false, failed=false;
  const pass=(s:string)=>{ checks++; console.log("PASS: "+s); };
  const admin=new Session(), seller=new Session(), buyer=new Session(), anon=new Session();
  const listingIds: string[]=[];
  let categoryId:string|undefined;
  const userRows = new Map<string,ObjectId|string>();
  let buyerBaseline:string[]|undefined, sellerBaseline:string[]|undefined;
  const idsFromDb = async (actorId:ObjectId|string) => {
    const d=await mongoose.connection.getClient().db(env.DB_NAME)
      .collection<{_id:ObjectId|string;wishlist?:string[]}>("user")
      .findOne({_id:actorId},{projection:{wishlist:1}});
    assert(d && (d.wishlist===undefined || Array.isArray(d.wishlist)));
    return [...(d.wishlist??[])];
  };
  const readCount=async (session:Session) => {
    const r=await session.request("GET",path+"/count"); status(r,200);
    const n=data(r).count; assert(typeof n==="number" && Number.isInteger(n)); return n;
  };
  const readState=async (session:Session,id:string) => {
    const r=await session.request("GET",path+"/"+id); status(r,200); return data(r);
  };
  const save=async (session:Session,id:string) => {
    const r=await session.request("PUT",path+"/"+id); status(r,200); return data(r);
  };
  const remove=async (session:Session,id:string) => {
    const r=await session.request("DELETE",path+"/"+id); status(r,200); return data(r);
  };
  const readList=async (session:Session,page=1,limit=12) => {
    const r=await session.request("GET",path+"?page="+page+"&limit="+limit);
    status(r,200); assert(record(r.json.meta)); return r;
  };
  const expectFirst=async (session:Session,id:string,available:boolean,price?:number) => {
    const r=await readList(session,1,1);
    const rows=arr(r); assert.equal(rows.length,1);
    const row=rows[0]; assert.equal(row.listingId,id); assert.equal(row.available,available);
    assert.deepEqual(Object.keys(row).sort(),["available","listing","listingId"].sort());
    if(available) {
      assert(record(row.listing)); assert.equal(row.listing.id,id);
      assert.equal(row.listing.price,price); assert.equal(row.listing.currency,"BDT");
      assert.equal(row.listing.href,"/listings/"+id);
      assert.deepEqual(Object.keys(row.listing).sort(),
        ["category","categorySlug","condition","currency","href","id","imageUrl","location","price","title"].sort());
    } else assert.equal(row.listing,null);
    return row;
  };
  try {
    check(env.NODE_ENV==="development" && env.DB_NAME==="zoorca_dev", "Development only");
    check(env.BETTER_AUTH_URL===base && env.CLIENT_URL===origin, "Expected local server");
    const storage=getStorageConfig();
    check(storage.R2_BUCKET_NAME==="zoorca-media-dev" && storage.R2_PRIVATE_BUCKET_NAME==="zoorca-private-dev", "Development R2 only");
    const a=process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    const b=process.env.ZOORCA_DEMO_BUYER_PASSWORD;
    const s=process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
    check(a && b && s,"Demo credentials needed");
    await connectDB(); connected=true; assert.equal(mongoose.connection.name,"zoorca_dev");
    const db=mongoose.connection.getClient().db(env.DB_NAME);

    stage="exact demo identities and RBAC";
    await delay(11_000);
    await admin.login("admin@example.com",a!);
    await buyer.login("buyer1@example.com",b!);
    await seller.login("seller1@example.com",s!);
    for(const [session,email,role] of [
      [admin,"admin@example.com","admin"], [buyer,"buyer1@example.com","buyer"], [seller,"seller1@example.com","seller"],
    ] as const) {
      const r=await session.request("GET","/api/v1/auth/me");
      status(r,200); assert(record(r.json.user));
      const row=await db.collection<{_id:ObjectId|string}>("user").findOne({email,role,isBanned:{$ne:true}});
      assert(row && String(row._id)===r.json.user.id);
      userRows.set(role,row._id);
    }
    status(await seller.request("GET","/api/v1/seller/check"),200);
    const unknown=new ObjectId().toHexString();
    for(const [method,p] of [["GET",path],["GET",path+"/count"],["GET",path+"/"+unknown],
      ["PUT",path+"/"+unknown],["DELETE",path+"/"+unknown]] as const) {
      status(await anon.request(method,p),401);
      status(await admin.request(method,p),403);
    }
    buyerBaseline=await idsFromDb(userRows.get("buyer")!);
    sellerBaseline=await idsFromDb(userRows.get("seller")!);
    assert.equal(await readCount(buyer),buyerBaseline.length);
    assert.equal(await readCount(seller),sellerBaseline.length);
    // Need room for two synthetic favorites, never remove old saved items.
    assert(buyerBaseline.length<=498 && sellerBaseline.length<=499);
    pass("Owner-only buyer/seller access; admin and guest denied; persisted counts match database");

    stage="request validation and unknown product";
    status(await buyer.request("GET",path+"?limit=21"),400);
    status(await buyer.request("GET",path+"?page=0"),400);
    status(await buyer.request("GET",path+"?userId=another"),400);
    status(await buyer.request("PUT",path+"/invalid"),400);
    status(await buyer.request("PUT",path+"/"+unknown,{userId:"another"}),400);
    status(await buyer.request("DELETE",path+"/"+unknown+"?userId=another"),400);
    status(await buyer.request("PUT",path+"/"+unknown),404);
    assert.equal((await readState(buyer,unknown)).saved,false);
    assert.equal((await remove(buyer,unknown)).changed,false);
    pass("Malformed IDs, body/query owner injection and invalid pagination rejected; missing product cannot be saved");

    stage="create synthetic pending listings";
    // No new media, do not alter any of the 75 original listings.
    const catalog=await seller.request("GET",sellerPath+"?q=ZOORCA_DEMO_CATALOG_V1&limit=50");
    status(catalog,200);
    const fixture=arr(catalog).find(x=>typeof x.title==="string" && x.title.startsWith("DEMO — ") &&
      x.status==="active" && x.isArchived===false && x.isReserved===false && Array.isArray(x.mediaIds) && x.mediaIds.length>0);
    assert(fixture && Array.isArray(fixture.mediaIds));
    const c=await admin.request("POST",categoryPath,{name:marker,description:"Synthetic wishlist integration test"});
    status(c,201); categoryId=idOf(data(c));
    const pending: Json[]=[];
    for(const [suffix,price] of [["A",1120.50],["B",2250.25]] as const) {
      const r=await seller.request("POST",sellerPath,{
        title:marker+" "+suffix,description:"Synthetic wishlist test listing, not commercial inventory.",
        categoryId,condition:"new",price,location:"Cumilla",mediaIds:[fixture.mediaIds[0]],
      });
      status(r,201); const d=data(r); listingIds.push(idOf(d)); pending.push(d);
      assert.equal(d.status,"pending"); status(await buyer.request("PUT",path+"/"+idOf(d)),404);
    }
    pass("Pending products are not saveable");

    stage="approve and concurrent idempotent save";
    for(const d of pending) {
      status(await admin.request("PATCH",listingAdmin+"/"+idOf(d)+"/moderation",{decision:"approved",revision:d.revision}),200);
    }
    const first=listingIds[0], second=listingIds[1];
    assert(first && second);
    const results=await Promise.all([save(buyer,first),save(buyer,first.toUpperCase()),save(buyer,first)]);
    assert(results.every(r=>r.saved===true && r.listingId===first));
    assert.equal(results.filter(r=>r.changed===true).length,1);
    assert.equal(await readCount(buyer),buyerBaseline.length+1);
    assert.deepEqual(await idsFromDb(userRows.get("buyer")!),[first,...buyerBaseline]);
    assert.equal((await readState(buyer,first)).saved,true);
    pass("Approved listing save, canonical ID and concurrent duplicate protection");

    stage="separate seller and buyer ownership";
    assert.equal((await readState(seller,first)).saved,false);
    assert.equal((await save(seller,first)).changed,true);
    assert.equal(await readCount(seller),sellerBaseline.length+1);
    assert.equal((await remove(seller,first)).saved,false);
    assert.equal((await readState(buyer,first)).saved,true);
    assert.equal(await readCount(buyer),buyerBaseline.length+1);
    pass("Seller has an independent wishlist; seller removal cannot change buyer wishlist");

    stage="newest saved pagination and projection";
    assert.equal((await save(buyer,second)).changed,true);
    assert.equal(await readCount(buyer),buyerBaseline.length+2);
    const r=await readList(buyer,1,1); assert(record(r.json.meta));
    assert.equal(r.json.meta.total,buyerBaseline.length+2); assert.equal(r.json.meta.totalPages,buyerBaseline.length+2);
    assert.equal(arr(r)[0]?.listingId,second);
    const p2=await readList(buyer,2,1); assert.equal(arr(p2)[0]?.listingId,first);
    const beyond=await readList(buyer,buyerBaseline.length+3,1); assert.equal(arr(beyond).length,0);
    await expectFirst(buyer,second,true,2250.25);
    pass("Newest-first pagination, count, exact BDT price, bounded safe public product fields");

    stage="public availability on material listing edit";
    const changed=await seller.request("PATCH",sellerPath+"/"+second,{price:2299.99});
    status(changed,200); const pendingEdit=data(changed); assert.equal(pendingEdit.status,"pending");
    await expectFirst(buyer,second,false);
    assert.equal((await readState(buyer,second)).saved,true);
    const duplicate=await save(buyer,second); assert.equal(duplicate.saved,true); assert.equal(duplicate.changed,false);
    assert.equal(await readCount(buyer),buyerBaseline.length+2);
    pass("Pending edit retains save but reveals no hidden title, price or private listing data");

    stage="reapproval and fresh price";
    status(await admin.request("PATCH",listingAdmin+"/"+second+"/moderation",{decision:"approved",revision:pendingEdit.revision}),200);
    await expectFirst(buyer,second,true,2299.99);
    pass("Reapproved listing returns with authoritative changed price");

    stage="category activation and archive visibility";
    status(await admin.request("PATCH",categoryPath+"/"+categoryId,{isActive:false}),200);
    await expectFirst(buyer,second,false);
    status(await admin.request("PATCH",categoryPath+"/"+categoryId,{isActive:true}),200);
    await expectFirst(buyer,second,true,2299.99);
    status(await seller.request("DELETE",sellerPath+"/"+second),200);
    await expectFirst(buyer,second,false);
    assert.equal((await readState(buyer,second)).saved,true);
    pass("Inactive category and archived listing become unavailable without losing saved item");

    stage="remove unavailable product and replay";
    const removed=await remove(buyer,second); assert.equal(removed.changed,true); assert.equal(removed.saved,false);
    assert.equal((await remove(buyer,second)).changed,false);
    status(await seller.request("PUT",path+"/"+second),404);
    assert.equal(await readCount(buyer),buyerBaseline.length+1);
    const finalRemoval=await remove(buyer,first); assert.equal(finalRemoval.changed,true);
    assert.equal((await remove(buyer,first)).changed,false);
    assert.deepEqual(await idsFromDb(userRows.get("buyer")!),buyerBaseline);
    assert.deepEqual(await idsFromDb(userRows.get("seller")!),sellerBaseline);
    assert.equal(await readCount(buyer),buyerBaseline.length);
    assert.equal(await readCount(seller),sellerBaseline.length);
    pass("Idempotent removal of unavailable items; both original wishlists unchanged");
  } catch(error:unknown) {
    failed=true;
    const e=error as {name?:string;actual?:unknown;expected?:unknown};
    console.error("FAIL: "+stage+" ("+(e.name==="AssertionError"?"AssertionError":"Error")+")");
    if(typeof e.actual==="number" && typeof e.expected==="number") console.error("HTTP/value actual: "+e.actual+"; expected: "+e.expected);
    process.exitCode=1;
  } finally {
    let cleanupOk=true;
    // Remove only these synthetic IDs from both owners. Never reset their array.
    for(const id of listingIds) {
      for(const session of [buyer,seller]) {
        try { await remove(session,id); }
        catch { cleanupOk=false; }
      }
      try { status(await seller.request("DELETE",sellerPath+"/"+id),200); }
      catch { cleanupOk=false; }
    }
    if(categoryId) {
      try { status(await admin.request("PATCH",categoryPath+"/"+categoryId,{isActive:false}),200); }
      catch { cleanupOk=false; }
    }
    if(connected && buyerBaseline && sellerBaseline) {
      try {
        assert.deepEqual(await idsFromDb(userRows.get("buyer")!),buyerBaseline);
        assert.deepEqual(await idsFromDb(userRows.get("seller")!),sellerBaseline);
      } catch { cleanupOk=false; }
    }
    for(const session of cookies) await session.logout();
    if(connected) {
      try { await mongoose.disconnect(); } catch { cleanupOk=false; }
    }
    if(!cleanupOk) {
      console.error("FAIL: synthetic cleanup; review only test marker "+marker);
      process.exitCode=1;
    }
    if(!failed && cleanupOk) console.log("ALL "+checks+" WISHLIST CHECKS PASSED");
    console.log("Synthetic marker: "+marker+". Test listings archived and category inactive on successful cleanup; catalog and R2 images unchanged.");
  }
}
void main();

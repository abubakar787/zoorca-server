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

const feedPath = "/api/v1/product-updates";
const adminPath = "/api/v1/admin/product-updates";
const sellerPath = "/api/v1/seller/listings";
const categoryPath = "/api/v1/admin/categories";
const listingAdmin = "/api/v1/admin/listings";
const marker = "TEST Ticker " + randomUUID().slice(0, 8);
const status = (r: {status:number}, expected:number) => assert.equal(r.status, expected);
const idOf = (d: Json) => { assert(typeof d.id === "string" && /^[a-fA-F0-9]{24}$/.test(d.id)); return d.id; };
const arr = (r: {json:Json}) => { assert(Array.isArray(r.json.data)); return r.json.data as Json[]; };
const record = (x: unknown): x is Json => !!x && typeof x === "object" && !Array.isArray(x);

async function main() {
  let stage = "environment";
  let count = 0, connected = false, failed = false;
  const pass = (s: string) => { count++; console.log("PASS: "+s); };
  const admin = new Session(), seller = new Session(), anon = new Session(), buyer = new Session();
  const announcements = new Set<string>();
  let categoryId: string | undefined;
  let listingId: string | undefined;
  const listFeed = async () => {
    const r = await anon.request("GET",feedPath);
    status(r,200); assert(record(r.json.meta));
    const rows=arr(r);
    assert.equal(rows.length,Number(r.json.meta.productCount)+Number(r.json.meta.announcementCount));
    assert.equal(r.json.meta.refreshAfterSeconds,30);
    assert(Number(r.json.meta.productCount)<=10 && Number(r.json.meta.announcementCount)<=5);
    assert.equal(new Set(rows.map(x=>x.id)).size,rows.length);
    return rows;
  };
  const assertProductVisibility = async (visible: boolean, id:string) => {
    const rows=await listFeed();
    const item=rows.find(x=>x.kind==="product" && x.listingId===id);
    assert.equal(!!item,visible);
    return item;
  };
  const createAnnouncement = async (input:Json) => {
    const r=await admin.request("POST",adminPath,input); status(r,201);
    const d=data(r); const id=idOf(d); announcements.add(id); return d;
  };
  const patchAnnouncement = async (id:string, input:Json) => {
    const r=await admin.request("PATCH",adminPath+"/"+id,input); status(r,200); return data(r);
  };
  try {
    check(env.NODE_ENV==="development" && env.DB_NAME==="zoorca_dev", "Development only");
    check(env.BETTER_AUTH_URL===base && env.CLIENT_URL===origin, "Expected local development server");
    const storage=getStorageConfig();
    check(storage.R2_BUCKET_NAME==="zoorca-media-dev" && storage.R2_PRIVATE_BUCKET_NAME==="zoorca-private-dev", "Development R2 only");
    const a=process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
    const s=process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
    const b=process.env.ZOORCA_DEMO_BUYER_PASSWORD;
    check(a && s && b,"Demo credentials required");
    await connectDB(); connected=true; assert.equal(mongoose.connection.name,"zoorca_dev");
    const db=mongoose.connection.getClient().db(env.DB_NAME);

    stage="demo account identity and authorization";
    await delay(11_000);
    await admin.login("admin@example.com",a!);
    await seller.login("seller1@example.com",s!);
    await buyer.login("buyer1@example.com",b!);
    for(const [session,email,role] of [
      [admin,"admin@example.com","admin"], [seller,"seller1@example.com","seller"], [buyer,"buyer1@example.com","buyer"],
    ] as const) {
      const response=await session.request("GET","/api/v1/auth/me");
      status(response,200); assert(record(response.json.user));
      const local=await db.collection("user").findOne({email,role,isBanned:{$ne:true}});
      assert(local && String(local._id)===response.json.user.id);
    }
    status(await seller.request("GET","/api/v1/seller/check"),200);
    status(await admin.request("GET",adminPath),200);
    status(await anon.request("GET",adminPath),401);
    status(await seller.request("GET",adminPath),403);
    status(await buyer.request("POST",adminPath,{message:marker}),403);
    status(await anon.request("POST",adminPath,{message:marker}),401);
    pass("Exact development identities; guest, buyer and seller cannot manage announcements");

    stage="public feed projection and newest order";
    const before=await listFeed();
    const browse=await anon.request("GET","/api/v1/listings?sort=newest&page=1&limit=10");
    status(browse,200);
    const products=before.filter(x=>x.kind==="product");
    assert.equal(products.length,10);
    assert.deepEqual(products.map(x=>x.listingId),arr(browse).map(idOf));
    for(const item of products) {
      const source=arr(browse).find(x=>x.id===item.listingId);
      assert(source && item.title===source.title && item.price===source.price && item.currency==="BDT");
      assert.equal(item.href,"/listings/"+source.id);
      assert.deepEqual(Object.keys(item).sort(),["currency","durationSeconds","href","id","kind","listingId","price","title"].sort());
    }
    status(await anon.request("GET",feedPath+"?limit=9999"),400);
    pass("Latest 10 eligible products match public browse; exact title, BDT price and safe internal route");

    stage="strict announcement validation";
    const future=new Date(Date.now()+3_600_000).toISOString();
    const past=new Date(Date.now()-3_600_000).toISOString();
    const earlier=new Date(Date.now()-7_200_000).toISOString();
    for (const bad of [
      {message:marker,href:"https://example.invalid"},
      {message:marker,href:"//example.invalid"},
      {message:"<img src=x>"},
      {message:marker,priority:1001},
      {message:marker,durationSeconds:2},
      {message:marker,startsAt:future,endsAt:past},
      {message:marker,startsAt:"not-a-date"},
      {message:marker,createdBy:"injected"},
    ]) status(await admin.request("POST",adminPath,bad),400);
    pass("External links, markup, invalid timing/priority and injected fields rejected");

    stage="announcement schedule and public priority";
    const primary=await createAnnouncement({message:marker+" primary",href:"/listings",priority:1000,
      isActive:true,durationSeconds:7,startsAt:past,endsAt:future});
    const secondary=await createAnnouncement({message:marker+" secondary",href:"/categories",priority:999,isActive:true});
    const hidden=await createAnnouncement({message:marker+" hidden",priority:1000});
    const scheduled=await createAnnouncement({message:marker+" scheduled",priority:1000,isActive:true,startsAt:future});
    const expired=await createAnnouncement({message:marker+" expired",priority:1000,isActive:true,startsAt:earlier,endsAt:past});
    assert.deepEqual([primary.state,secondary.state,hidden.state,scheduled.state,expired.state],
      ["live","live","hidden","scheduled","expired"]);
    const publicRows=await listFeed();
    const publicPrimary=publicRows.find(x=>x.id==="announcement:"+primary.id);
    const publicSecondary=publicRows.find(x=>x.id==="announcement:"+secondary.id);
    assert(publicPrimary && publicSecondary);
    assert(publicRows.indexOf(publicPrimary)<publicRows.indexOf(publicSecondary));
    assert.equal(publicPrimary.href,"/listings"); assert.equal(publicPrimary.durationSeconds,7);
    assert.deepEqual(Object.keys(publicPrimary).sort(),["durationSeconds","href","id","kind","message"].sort());
    for(const row of [hidden,scheduled,expired]) assert(!publicRows.some(x=>x.id==="announcement:"+row.id));
    pass("Only live announcements appear; priority, schedule, safe projection and display duration verified");

    stage="admin search and paging";
    const q=encodeURIComponent(marker);
    const r=await admin.request("GET",adminPath+"?q="+q+"&limit=2&page=1");
    status(r,200); assert(record(r.json.meta)); assert.equal(r.json.meta.total,5); assert.equal(r.json.meta.totalPages,3);
    assert.equal(arr(r).length,2);
    const r2=await admin.request("GET",adminPath+"?q="+q+"&limit=2&page=2");
    status(r2,200); const r3=await admin.request("GET",adminPath+"?q="+q+"&limit=2&page=3"); status(r3,200);
    assert.equal(new Set([...arr(r),...arr(r2),...arr(r3)].map(idOf)).size,5);
    const hiddenList=await admin.request("GET",adminPath+"?q="+q+"&visibility=hidden"); status(hiddenList,200);
    assert.deepEqual(arr(hiddenList).map(idOf),[idOf(hidden)]);
    pass("Admin search, paging, state and hidden filter");

    stage="revision and hide";
    const pId=idOf(primary);
    const saved=await patchAnnouncement(pId,{revision:primary.revision,message:marker+" updated",durationSeconds:9});
    assert.equal(saved.revision,2);
    status(await admin.request("PATCH",adminPath+"/"+pId,{revision:primary.revision,isActive:false}),409);
    status(await admin.request("PATCH",adminPath+"/"+pId,{revision:saved.revision,startsAt:future}),400);
    const hiddenSaved=await patchAnnouncement(pId,{revision:saved.revision,isActive:false});
    assert.equal(hiddenSaved.state,"hidden");
    assert(!(await listFeed()).some(x=>x.id==="announcement:"+pId));
    const secondaryHidden=await patchAnnouncement(idOf(secondary),{revision:secondary.revision,isActive:false});
    assert.equal(secondaryHidden.state,"hidden");
    pass("Optimistic revision guard, merged timing validation, edit and immediate hide");

    stage="create synthetic ticker listing";
    // Reuse an existing image owned by this exact demo seller. No new upload,
    // no editing/deletion of the catalog or its R2 objects.
    const catalog=await seller.request("GET",sellerPath+"?q=ZOORCA_DEMO_CATALOG_V1&limit=50");
    status(catalog,200);
    const fixture=arr(catalog).find(x=>typeof x.title==="string" && x.title.startsWith("DEMO — ") &&
      x.status==="active" && x.isArchived===false && x.isReserved===false && Array.isArray(x.mediaIds) && x.mediaIds.length>0);
    assert(fixture && Array.isArray(fixture.mediaIds));
    const category=await admin.request("POST",categoryPath,{name:marker,description:"Synthetic ticker test category"});
    status(category,201); categoryId=idOf(data(category));
    const listing=await seller.request("POST",sellerPath,{
      title:marker,description:"Synthetic ticker test listing; not actual commercial inventory.",
      categoryId,condition:"new",price:1234.56,location:"Cumilla",mediaIds:[fixture.mediaIds[0]],
    });
    status(listing,201); const pending=data(listing); listingId=idOf(pending); assert.equal(pending.status,"pending");
    await assertProductVisibility(false,listingId);
    pass("New pending seller listing excluded from public ticker");

    stage="publish listing";
    const approval=await admin.request("PATCH",listingAdmin+"/"+listingId+"/moderation",{decision:"approved",revision:pending.revision});
    status(approval,200);
    const approved=await assertProductVisibility(true,listingId);
    assert(approved && approved.title===marker && approved.price===1234.56 && approved.currency==="BDT");
    pass("Approved listing immediately enters latest ticker with exact BDT price");

    stage="material edit visibility";
    const edit=await seller.request("PATCH",sellerPath+"/"+listingId,{price:1350.25});
    status(edit,200); const edited=data(edit); assert.equal(edited.status,"pending");
    await assertProductVisibility(false,listingId);
    const review=await admin.request("PATCH",listingAdmin+"/"+listingId+"/moderation",{decision:"approved",revision:edited.revision});
    status(review,200);
    const repriced=await assertProductVisibility(true,listingId);
    assert(repriced && repriced.price===1350.25);
    pass("Material edits hide until reapproval; ticker never uses stale price");

    stage="category eligibility and archive";
    status(await admin.request("PATCH",categoryPath+"/"+categoryId,{isActive:false}),200);
    await assertProductVisibility(false,listingId);
    status(await admin.request("PATCH",categoryPath+"/"+categoryId,{isActive:true}),200);
    await assertProductVisibility(true,listingId);
    status(await seller.request("DELETE",sellerPath+"/"+listingId),200);
    await assertProductVisibility(false,listingId);
    pass("Inactive category and archived listing disappear immediately");

    stage="transactional announcement audit";
    const events=await db.collection("auditEvents").find({
      "resource.type":"productUpdate","resource.id":{$in:[...announcements]},
    }).toArray();
    assert.equal(events.filter(e=>e.action==="productUpdate.create").length,5);
    assert.equal(events.filter(e=>e.action==="productUpdate.update").length,3);
    pass("Five announcement creations and three updates audited; rejected writes did not create audit events");
  } catch(error:unknown) {
    failed=true;
    const e=error as {name?:string;actual?:unknown;expected?:unknown};
    console.error("FAIL: "+stage+" ("+(e.name==="AssertionError"?"AssertionError":"Error")+")");
    if(typeof e.actual==="number" && typeof e.expected==="number") console.error("HTTP/value actual: "+e.actual+"; expected: "+e.expected);
    process.exitCode=1;
  } finally {
    let cleanupOk=true;
    // Preserve synthetic records; hide only our exact test announcements.
    for(const id of announcements) {
      try {
        const r=await admin.request("GET",adminPath+"/"+id); status(r,200);
        const d=data(r);
        if(d.isActive===true) await patchAnnouncement(id,{revision:d.revision,isActive:false});
      } catch { cleanupOk=false; }
    }
    if(listingId) {
      try { status(await seller.request("DELETE",sellerPath+"/"+listingId),200); }
      catch { cleanupOk=false; }
    }
    if(categoryId) {
      try { status(await admin.request("PATCH",categoryPath+"/"+categoryId,{isActive:false}),200); }
      catch { cleanupOk=false; }
    }
    for(const session of cookies) await session.logout();
    if(connected) {
      try { await mongoose.disconnect(); } catch { cleanupOk=false; }
    }
    if(!cleanupOk) {
      console.error("FAIL: synthetic cleanup; review only test marker "+marker);
      process.exitCode=1;
    }
    if(!failed && cleanupOk) console.log("ALL "+count+" PRODUCT UPDATE CHECKS PASSED");
    console.log("Synthetic marker: "+marker+". Test records are retained but hidden/archived on successful cleanup.");
  }
}
void main();

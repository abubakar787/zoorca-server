import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { z } from "zod";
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

// Separate marker from the original 75 fixtures. Never overwrite or delete those records.
const marker = "ZOORCA_PHOTO_DEMO_V1";
const folder = resolve(process.cwd(), "demo-catalog");
const publicPath = "/api/v1/listings";
const adminPath = "/api/v1/admin/listings";
const sellerPath = "/api/v1/seller/listings";
const fixtureSchema = z.object({
  key: z.string().regex(/^[A-Z]{2}\d{2}$/),
  category: z.enum(["footwear","three-piece","t-shirt","saree","panjabi"]),
  title: z.string().min(3).max(120),
  color: z.string().min(1).max(40),
  sizes: z.array(z.string().min(1).max(40)).max(20),
  price: z.number().min(1).max(100000),
  seller: z.union([z.literal(0),z.literal(1)]),
  files: z.array(z.string().regex(/^photos\/[a-z-]+\/[A-Z]{2}\d{2}-\d\.webp$/)).min(1).max(8),
  source: z.string().min(1).max(100),
  featured: z.boolean(),
});
type Fixture = z.infer<typeof fixtureSchema>;
const data = (r:{json:Json}):Json => { assert(r.json.data && typeof r.json.data==="object" && !Array.isArray(r.json.data)); return r.json.data as Json; };
const idOf = (r:Json) => { assert(typeof r.id==="string" && /^[a-f0-9]{24}$/i.test(r.id)); return r.id; };
const description = (f:Fixture) => `Academic demo only, not available for real sale. Price, size and condition are sample values; confirm before commercial use. Image source: ${f.source}. ${marker}_${f.key}`;
const title = (f:Fixture) => "DEMO — " + f.title;
const check = (c:unknown,m:string) => {if(!c) throw Error(m);};

// Normalize/check source assets BEFORE authentication, so missing files cannot cause partial imports.
async function readFixtures() {
  const fixtures = z.array(fixtureSchema).length(27).parse(JSON.parse(await readFile(resolve(folder,"manifest.json"),"utf8")));
  assert.equal(new Set(fixtures.map(f=>f.key)).size,fixtures.length);
  const paths = fixtures.flatMap(f=>f.files);
  assert.equal(new Set(paths).size,paths.length);
  assert.equal(paths.length,37);
  const sharp = (await import("sharp")).default;
  for (const f of fixtures) for (const name of f.files) {
    const path=resolve(folder,name);
    assert(path.startsWith(folder+sep) && name.startsWith(`photos/${f.category}/${f.key}-`));
    const bytes=await readFile(path);
    assert(bytes.length>0 && bytes.length<=5*1024*1024);
    const meta=await sharp(bytes,{limitInputPixels:16_000_000,failOn:"warning"}).metadata();
    assert(meta.format==="webp" && meta.width && meta.height && meta.width*meta.height<=16_000_000 && (meta.pages??1)===1);
  }
  return fixtures;
}
async function upload(session:Session,filename:string) {
  const bytes=await readFile(resolve(folder,filename));
  const form=new FormData();
  form.append("image",new Blob([new Uint8Array(bytes)],{type:"image/webp"}),filename.split("/").at(-1)!);
  // Use the existing rate limiter, never bypass it. Retry explicit temporary 429 only.
  for(let i=0;i<3;i++){
    const result=await session.request("POST","/api/v1/uploads/product",form);
    if(result.status===201) return idOf(data(result));
    const wait=Number(result.retryAfter);
    if(result.status===429 && result.retryAfter && Number.isInteger(wait) && wait>=1 && wait<=300 && i<2){
      console.log(`WAIT: upload limit; retrying in ${wait+1} seconds.`);
      await delay((wait+1)*1000); continue;
    }
    assert.equal(result.status,201); throw Error("Upload failed");
  }
  throw Error("Upload attempts exhausted");
}

let stage="configuration", runId:string|undefined, connected=false;
async function main(){
  // Hard guard: this tool cannot be used to populate production.
  check(env.NODE_ENV==="development" && env.DB_NAME==="zoorca_dev","Development DB required");
  check(env.BETTER_AUTH_URL===base && env.CLIENT_URL===origin,"Loopback URLs required");
  const config=getStorageConfig();
  check(config.R2_BUCKET_NAME==="zoorca-media-dev" && config.R2_PRIVATE_BUCKET_NAME==="zoorca-private-dev","Development buckets required");
  stage="validate manifest and image files";
  const fixtures=await readFixtures();
  console.log("PASS: 27 distinct demo records and 37 WebP images validated.");
  if(process.argv.includes("--validate-only")) return;
  check(process.argv.includes("--publish-demo"),"Explicit demo publish flag required");
  const passwords=[process.env.ZOORCA_DEMO_ADMIN_PASSWORD,process.env.ZOORCA_DEMO_SELLER1_PASSWORD,process.env.ZOORCA_DEMO_SELLER2_PASSWORD];
  check(passwords.every(Boolean),"Demo credentials required");
  stage="connect development database";
  await connectDB(); connected=true;
  assert.equal(mongoose.connection.name,"zoorca_dev");
  const db=mongoose.connection.getClient().db(env.DB_NAME);
  const locks=db.collection<{_id:string;runId:string;createdAt:Date}>("demoSeedLocks");
  const unique=randomUUID();
  // Prevent two concurrent imports on the same dev database.
  await locks.insertOne({_id:marker,runId:unique,createdAt:new Date()}); runId=unique;
  const admin=new Session(), sellers=[new Session(),new Session()] as const, pub=new Session();
  stage="authenticate exact demo accounts";
  await delay(11_000);
  await admin.login("admin@example.com",passwords[0]!);
  await sellers[0].login("seller1@example.com",passwords[1]!);
  await sellers[1].login("seller2@example.com",passwords[2]!);
  assert.equal((await admin.request("GET","/api/v1/admin/check")).status,200);
  const userIds:string[]=[];
  for(const [idx,session] of [admin,...sellers].entries()){
    const r=await session.request("GET","/api/v1/auth/me");
    assert.equal(r.status,200);
    const user=r.json.user as Json;
    const email=["admin@example.com","seller1@example.com","seller2@example.com"][idx]!;
    const role=idx===0?"admin":"seller";
    const row=await db.collection("user").findOne({email,role,isBanned:{$ne:true},...(idx?{sellerStatus:"approved",sellerSuspended:{$ne:true}}:{})});
    assert(row && String(row._id)===user.id && user.role===role);
    if(idx){userIds.push(String(user.id));assert.equal((await session.request("GET","/api/v1/seller/check")).status,200);}
  }
  stage="verify categories";
  const categories=new Map<string,string>();
  for(const slug of new Set(fixtures.map(f=>f.category))){
    const response=await pub.request("GET","/api/v1/categories/"+slug);
    assert.equal(response.status,200);
    const id=idOf(data(response));
    assert(await db.collection("categories").findOne({_id:new ObjectId(id),slug,isActive:true}));
    categories.set(slug,id);
  }
  // Search exact import marker. Never change pre-existing original catalog or other sellers.
  stage="check for previous import and conflicts";
  const previous=await admin.request("GET",adminPath+"?"+new URLSearchParams({q:marker,limit:"50",page:"1"}));
  assert.equal(previous.status,200);
  assert(Array.isArray(previous.json.data));
  const rows=previous.json.data as Json[];
  assert.equal((previous.json.meta as Json).total,rows.length);
  const present=new Map<string,Json>();
  for(const row of rows){
    const f=fixtures.find(x=>String(row.description).includes(marker+"_"+x.key));
    assert(f && !present.has(f.key),"Duplicate or unknown import marker");
    assert.equal(row.sellerId,userIds[f.seller]);
    // Respect later seller edits/deletions: never overwrite their work on a repeat run.
    present.set(f.key,row);
  }
  for(const [idx,id] of userIds.entries()){
    const required=fixtures.filter(f=>f.seller===idx && !present.has(f.key)).reduce((n,f)=>n+f.files.length,0);
    const count=await db.collection("media").countDocuments({ownerId:id});
    check(count+required<=100,"Insufficient development media quota");
  }
  console.log("PASS: exact accounts, five categories, existing markers and media quota checked.");
  let created=0,skipped=0,published=0;
  for(const f of fixtures){
    stage="import "+f.key;
    let item=present.get(f.key);
    if(item){
      const unchanged=item.title===title(f) && item.description===description(f) && item.categoryId===categories.get(f.category) &&
        item.price===f.price && item.condition==="new" && item.location==="Cumilla" &&
        JSON.stringify(item.sizes)===JSON.stringify(f.sizes) && JSON.stringify(item.colors)===JSON.stringify([f.color]) &&
        Array.isArray(item.mediaIds) && item.mediaIds.length===f.files.length;
      if(!unchanged || item.isArchived || item.isReserved || item.status==="sold" || item.status==="rejected"){
        console.log("SKIP: existing record changed, archived, reserved, sold or rejected: "+f.key); skipped++;continue;
      }
      // Only resume an unchanged pending import; active listings retain manual feature changes.
      if(item.status==="active"){console.log("SKIP: already published "+f.key);skipped++;continue;}
      assert.equal(item.status,"pending");
    } else {
      const mediaIds:string[]=[];
      for(const file of f.files) mediaIds.push(await upload(sellers[f.seller],file));
      const r=await sellers[f.seller].request("POST",sellerPath,{
        title:title(f),description:description(f),categoryId:categories.get(f.category),
        condition:"new",price:f.price,location:"Cumilla",mediaIds,sizes:f.sizes,colors:[f.color],
      });
      assert.equal(r.status,201); item=data(r); assert.equal(item.status,"pending");created++;
    }
    // Normal assignment moderation flow with server revision, not a direct DB write.
    const approved=await admin.request("PATCH",adminPath+"/"+idOf(item)+"/moderation",{decision:"approved",revision:item.revision});
    assert.equal(approved.status,200); item=data(approved); assert.equal(item.status,"active");published++;
    if(f.featured){
      const response=await admin.request("PATCH",adminPath+"/"+idOf(item)+"/featured",{isFeatured:true,revision:item.revision});
      assert.equal(response.status,200);
      assert.equal(data(response).isFeatured,true);
    }
    const detail=await pub.request("GET",publicPath+"/"+idOf(item));
    assert.equal(detail.status,200);
    assert.equal((data(detail).images as unknown[]).length,f.files.length);
    console.log("READY: "+f.key+" / "+f.category);
  }
  console.log(`FINISHED — created ${created}, approved ${published}, unchanged or skipped ${skipped}.`);
}
main().catch((error:unknown)=>{
  const e=error as {name?:string;actual?:unknown;expected?:unknown};
  console.error("FAIL: "+stage+" ("+(e.name==="AssertionError"?"AssertionError":"Error")+")");
  if(typeof e.actual==="number" && typeof e.expected==="number")console.error("HTTP/value: "+e.actual+"; expected "+e.expected);
  console.error("No original listings were deleted. If an upload was interrupted, inspect unused media before rerunning.");
  process.exitCode=1;
}).finally(async()=>{
  for(const session of cookies) await session.logout();
  if(connected){
    try {
      if(runId) await mongoose.connection.getClient().db(env.DB_NAME)
        .collection<{_id:string;runId:string}>("demoSeedLocks").deleteOne({_id:marker,runId});
    } catch {console.error("FAIL: import lock cleanup; review before retrying.");process.exitCode=1;}
    finally{await mongoose.disconnect();}
  }
});

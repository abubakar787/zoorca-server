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

const marker = "ZOORCA_DEMO_CATALOG_V1";
const publicPath = "/api/v1/listings";
const adminPath = "/api/v1/admin/listings";
const sellerPath = "/api/v1/seller/listings";
const slugGroups = [
  { slug: "footwear", color: "#50342b", products: [
    ["Classic Oxford Shoes", 2450, "Black", "40,41,42"],
    ["Brown Leather Loafers", 2150, "Brown", "41,42,43"],
    ["Everyday Walking Sneakers", 1850, "White", "39,40,41"],
    ["Cushioned Running Shoes", 2750, "Navy", "40,41,42"],
    ["Pre-owned Casual Trainers", 890, "Grey", "41"],
    ["Pre-owned Leather Sandals", 650, "Tan", "40"],
    ["Minimalist White Sneakers", 1950, "White", "39,40,41"],
    ["Premium Derby Shoes", 2890, "Black", "40,41,42"],
    ["Suede Casual Loafers", 2290, "Tan", "40,42,43"],
    ["Women's Everyday Flats", 1290, "Beige", "36,37,38"],
    ["Lightweight Sports Trainers", 2590, "Teal", "39,40,42"],
    ["Children's Velcro Sneakers", 990, "Blue", "28,30,32"],
    ["Pre-owned Canvas Sneakers", 590, "Blue", "40"],
    ["Pre-owned Formal Derby Shoes", 990, "Brown", "42"],
    ["Pre-owned Slip-on Shoes", 690, "Black", "39"],
  ] },
  { slug: "three-piece", color: "#725080", products: [
    ["Embroidered Cotton Three Piece", 2650, "Lavender", "M,L"],
    ["Printed Lawn Three Piece", 1890, "Sky Blue", "S,M,L"],
    ["Festive Chiffon Three Piece", 3350, "Maroon", "M,L"],
    ["Everyday Cotton Three Piece", 1550.25, "Olive", "M,XL"],
    ["Pre-owned Floral Three Piece", 850, "Pink", "M"],
    ["Pre-owned Classic Lawn Set", 720, "Teal", "L"],
    ["Pastel Floral Cotton Three Piece", 2090, "Peach", "S,M,L"],
    ["Classic Block Print Three Piece", 1895, "Indigo", "M,L"],
    ["Festive Embellished Three Piece", 3790, "Wine", "M,XL"],
    ["Summer Muslin-style Three Piece", 2390, "Mint", "S,M,L"],
    ["Elegant Geometric Lawn Set", 2190, "Cream", "M,L"],
    ["Handwork-style Party Three Piece", 3590, "Rose", "M,L,XL"],
    ["Pre-owned Embroidered Lawn Set", 1150, "Lilac", "M"],
    ["Pre-owned Printed Cotton Set", 790, "Blue", "L"],
    ["Pre-owned Casual Three Piece", 690, "Yellow", "S"],
  ] },
  { slug: "saree", color: "#a54c55", products: [
    ["Traditional Jamdani-style Saree", 3200, "Ivory", "Free Size"],
    ["Soft Cotton Saree", 1650, "Red", "Free Size"],
    ["Festive Silk-style Saree", 2950, "Royal Blue", "Free Size"],
    ["Printed Linen-style Saree", 2250, "Green", "Free Size"],
    ["Pre-owned Cotton Saree", 650, "Mustard", "Free Size"],
    ["Pre-owned Party Saree", 980, "Purple", "Free Size"],
    ["Soft Pastel Cotton Saree", 1790, "Peach", "Free Size"],
    ["Elegant Silk-blend Saree", 3490, "Maroon", "Free Size"],
    ["Contrast Border Cotton Saree", 2090, "Navy", "Free Size"],
    ["Classic Check Weave Saree", 1990, "Olive", "Free Size"],
    ["Festive Floral Saree", 2990, "Pink", "Free Size"],
    ["Contemporary Satin-style Saree", 2690, "Champagne", "Free Size"],
    ["Pre-owned Printed Saree", 750, "Sky Blue", "Free Size"],
    ["Pre-owned Silk-blend Saree", 1190, "Burgundy", "Free Size"],
    ["Pre-owned Traditional Saree", 890, "Cream", "Free Size"],
  ] },
  { slug: "t-shirt", color: "#315d77", products: [
    ["Classic Crew Neck T-Shirt", 650, "Black", "S,M,L,XL"],
    ["Relaxed Fit Cotton T-Shirt", 720, "White", "M,L,XL"],
    ["Everyday Graphic T-Shirt", 790, "Navy", "S,M,L"],
    ["Premium Polo T-Shirt", 1050, "Olive", "M,L,XL"],
    ["Pre-owned Basic T-Shirt", 290, "Grey", "M"],
    ["Pre-owned Casual Polo", 390, "Burgundy", "L"],
    ["Premium Ribbed Crew Neck", 890, "Cream", "S,M,L"],
    ["Everyday Striped T-Shirt", 790, "Blue", "S,M,L,XL"],
    ["Breathable Sports T-Shirt", 990, "Teal", "M,L,XL"],
    ["Oversized Graphic Cotton Tee", 1050, "Charcoal", "M,L,XL"],
    ["Minimal Embroidered T-Shirt", 850, "Sand", "S,M,L"],
    ["Classic Pique Polo Shirt", 1150, "Forest Green", "M,L,XL"],
    ["Pre-owned Oversized Tee", 450, "Navy", "L"],
    ["Pre-owned Printed T-Shirt", 350, "Red", "M"],
    ["Pre-owned Cotton Crew Neck", 320, "White", "S"],
  ] },
  { slug: "panjabi", color: "#286250", products: [
    ["Classic Cotton Panjabi", 1490, "White", "38,40,42"],
    ["Embroidered Festival Panjabi", 2450, "Cream", "40,42,44"],
    ["Textured Formal Panjabi", 1890, "Navy", "38,40,42"],
    ["Everyday Linen-style Panjabi", 1650, "Sage", "40,42"],
    ["Pre-owned Traditional Panjabi", 650, "Black", "40"],
    ["Pre-owned Casual Panjabi", 590, "Beige", "42"],
    ["Premium Textured Panjabi", 2290, "Charcoal", "38,40,42"],
    ["Traditional Contrast Collar Panjabi", 1690, "Cream", "38,40,42"],
    ["Festive Embroidered Panjabi", 2890, "Maroon", "40,42,44"],
    ["Lightweight Summer Panjabi", 1495, "Mint", "38,40,42"],
    ["Contemporary Short Panjabi", 1390, "Grey", "38,40,42"],
    ["Classic Woven Panjabi", 1990, "Indigo", "40,42,44"],
    ["Pre-owned Festive Panjabi", 990, "Ivory", "42"],
    ["Pre-owned Cotton Panjabi", 690, "Brown", "40"],
    ["Pre-owned Printed Panjabi", 790, "Blue", "38"],
  ] },
] as const;
const locations = ["Cumilla", "Dhaka", "Chattogram", "Sylhet", "Rajshahi"] as const;
type Fixture = {
  key: string; title: string; description: string; category: string; color: string;
  sizes: string[]; price: number; location: string; condition: "new" | "used";
  seller: 0 | 1; featured: boolean; bg: string;
};
const fixtures: Fixture[] = slugGroups.flatMap((group, gi) => group.products.map((p, i) => {
  const number = i < 6 ? gi * 6 + i + 1 : 31 + gi * 9 + (i - 6);
  const key = marker + "_" + String(number).padStart(2, "0");
  const condition = (i < 4 || (i >= 6 && i < 12)) ? "new" as const : "used" as const;
  return {
    key, title: "DEMO — " + p[0],
    description: `Academic demonstration only. Not real commercial inventory. ${p[0]}, ${p[2]}, ${condition === "new" ? "new" : "pre-owned"} sample item. ${key}`,
    category: group.slug, price: p[1], color: p[2], sizes: p[3].split(","),
    condition, location: locations[(gi + i) % locations.length],
    seller: (number % 2 === 1 ? 0 : 1) as 0 | 1,
    featured: i === 0 || i === 6, bg: group.color,
  };
})).sort((a,b) => a.key.localeCompare(b.key));
const pathWith = (path: string, values: Record<string, string | number>) =>
  path + "?" + new URLSearchParams(Object.entries(values).map(([k,v]) => [k,String(v)])).toString();
const arr = (r: {json: Json}) => { assert(Array.isArray(r.json.data)); return r.json.data as Json[]; };
const idOf = (r: Json) => { assert(typeof r.id === "string" && /^[a-fA-F0-9]{24}$/.test(r.id)); return r.id; };
const isRecord = (x: unknown): x is Json => !!x && typeof x === "object" && !Array.isArray(x);
const meta = (r: {json: Json}) => { assert(isRecord(r.json.meta)); return r.json.meta; };
const xml = (s: string) => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");

async function uploadDemoImage(session: Session, f: Fixture) {
  // Deliberately labelled illustrative assets, not images of real products.
  const sharp = (await import("sharp")).default;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">
    <rect width="640" height="480" fill="${f.bg}"/>
    <rect x="24" y="24" width="592" height="432" rx="20" fill="none" stroke="#ffffff" stroke-opacity=".32" stroke-width="2"/>
    <text x="44" y="64" font-family="sans-serif" font-size="18" fill="white" letter-spacing="3">ZOORCA / DEMO</text>
    <text x="320" y="210" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="41" fill="white">${xml(f.category.replaceAll("-"," ").toUpperCase())}</text>
    <text x="320" y="258" text-anchor="middle" font-family="sans-serif" font-size="21" fill="white">${xml(f.title.replace("DEMO — ",""))}</text>
    <text x="320" y="302" text-anchor="middle" font-family="sans-serif" font-size="17" fill="white">${xml(f.color)} · ${f.condition.toUpperCase()}</text>
    <text x="44" y="430" font-family="sans-serif" font-size="16" fill="#ffffff">ILLUSTRATIVE • NOT FOR REAL SALE / ${f.key.slice(-2)}</text>
  </svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(png)], {type:"image/png"}), f.key.toLowerCase()+".png");
  // Respect the existing 10 attempts / five minutes per seller upload guard.
  // Retry only explicit 429 responses with a bounded server-supplied delay.
  // Never retry timeouts, provider failures, or owner quota errors.
  for (let attempt = 0; attempt < 3; attempt++) {
    const uploaded = await session.request("POST", "/api/v1/uploads/product", form);
    if (uploaded.status === 201) return idOf(data(uploaded));
    const seconds = Number(uploaded.retryAfter);
    if (uploaded.status === 429 && uploaded.retryAfter && Number.isInteger(seconds) &&
        seconds >= 1 && seconds <= 300 && attempt < 2) {
      console.log("WAIT: development upload limit; retry in " + (seconds + 1) + " seconds.");
      await delay((seconds + 1) * 1000);
      continue;
    }
    assert.equal(uploaded.status, 201);
    throw Error("Unexpected upload response");
  }
  throw Error("Upload attempts exhausted");
}

let stage = "development configuration";
let lockId: string | undefined;
let dbConnected = false;
let counter = 0;
const pass = (s: string) => { counter++; console.log("PASS: " + s); };
async function main() {
  // No automatic seed at startup. This script only runs via the explicit flag.
  if (!process.argv.includes("--seed-demo-catalog")) throw Error("Explicit seed flag required");
  check(env.NODE_ENV === "development" && env.DB_NAME === "zoorca_dev", "Development only");
  check(env.BETTER_AUTH_URL === base && env.CLIENT_URL === origin, "Expected loopback server");
  const storage = getStorageConfig();
  check(storage.R2_BUCKET_NAME === "zoorca-media-dev" && storage.R2_PRIVATE_BUCKET_NAME === "zoorca-private-dev",
    "Development R2 buckets only");
  const a = process.env.ZOORCA_DEMO_ADMIN_PASSWORD;
  const s1 = process.env.ZOORCA_DEMO_SELLER1_PASSWORD;
  const s2 = process.env.ZOORCA_DEMO_SELLER2_PASSWORD;
  check(a && s1 && s2, "Demo credentials required");
  assert.equal(fixtures.length, 75);
  assert.equal(new Set(fixtures.map(f=>f.key)).size, 75);
  await connectDB(); dbConnected = true;
  assert.equal(mongoose.connection.name, "zoorca_dev");
  const db = mongoose.connection.getClient().db(env.DB_NAME);
  const users = db.collection("user");
  const locks = db.collection<{_id:string; runId:string; createdAt:Date}>("demoSeedLocks");
  const runId = randomUUID();
  // Single seed operation at a time. Fail closed if a previous interrupted run owns the lock.
  stage = "acquire development-only catalog seed lock";
  await locks.insertOne({_id:marker,runId,createdAt:new Date()});
  lockId = runId;
  const admin = new Session(), sellers = [new Session(),new Session()] as const, pub = new Session();
  stage = "authenticate exact demo accounts";
  await delay(11_000); // Honor the current Better Auth sign-in rate window.
  await admin.login("admin@example.com", a!);
  await sellers[0].login("seller1@example.com", s1!);
  await sellers[1].login("seller2@example.com", s2!);
  assert.equal((await admin.request("GET","/api/v1/admin/check")).status,200);
  const sellerIds: string[] = [];
  for (const [i,session] of sellers.entries()) {
    const response = await session.request("GET","/api/v1/auth/me");
    assert.equal(response.status,200);
    assert(isRecord(response.json.user));
    const actualId = response.json.user.id;
    assert(typeof actualId === "string");
    const email = i === 0 ? "seller1@example.com" : "seller2@example.com";
    const row = await users.findOne({email,role:"seller",sellerStatus:"approved",sellerSuspended:{$ne:true},isBanned:{$ne:true}});
    assert(row && String(row._id) === actualId);
    sellerIds.push(actualId);
    assert.equal((await session.request("GET","/api/v1/seller/check")).status,200);
  }
  const adminMe = await admin.request("GET","/api/v1/auth/me");
  assert.equal(adminMe.status,200); assert(isRecord(adminMe.json.user));
  const adminRow = await users.findOne({email:"admin@example.com",role:"admin",isBanned:{$ne:true}});
  assert(adminRow && String(adminRow._id) === adminMe.json.user.id);
  pass("Development DB, R2 buckets and exact approved demo account identities verified");

  stage = "verify active category identities";
  const categoryIds = new Map<string,string>();
  for (const group of slugGroups) {
    const r = await pub.request("GET", "/api/v1/categories/" + group.slug);
    assert.equal(r.status,200);
    const categoryId = idOf(data(r));
    const row = await db.collection("categories").findOne({_id:new ObjectId(categoryId),slug:group.slug,isActive:true});
    assert(row);
    categoryIds.set(group.slug,categoryId);
  }
  pass("All five existing active categories verified");

  stage = "preflight existing seed fixtures";
  const existingPages: Json[] = [];
  let existingTotal: number | undefined;
  for (let page=1;page<=2;page++) {
    const existing = await admin.request("GET",pathWith(adminPath,{q:marker,limit:50,page,sort:"newest"}));
    assert.equal(existing.status,200);
    const total = meta(existing).total;
    assert(typeof total==="number" && Number.isInteger(total) && total>=0 && total<=fixtures.length);
    if (existingTotal===undefined) existingTotal=total;
    assert.equal(total,existingTotal);
    existingPages.push(...arr(existing));
    if(existingPages.length===existingTotal) break;
  }
  assert.equal(existingPages.length,existingTotal);
  assert.equal(new Set(existingPages.map(idOf)).size,existingPages.length);
  const current = new Map<string,Json>();
  for (const item of existingPages) {
    const f = fixtures.find(f => item.description === f.description);
    if (!f || current.has(f.key)) throw Error("Unexpected or duplicate demo fixture");
    assert.equal(item.title,f.title);
    assert.equal(item.categoryId,categoryIds.get(f.category));
    assert.equal(item.sellerId,sellerIds[f.seller]);
    assert.equal(item.price,f.price);
    assert.equal(item.currency,"BDT");
    assert.deepEqual(item.sizes,f.sizes);
    assert.deepEqual(item.colors,[f.color]);
    assert(Array.isArray(item.mediaIds) && item.mediaIds.length===1);
    assert(f.featured || item.isFeatured===false);
    assert.equal(item.condition,f.condition);
    assert.equal(item.location,f.location);
    assert.equal(item.isArchived,false);
    assert.equal(item.isReserved,false);
    assert(["pending","active"].includes(String(item.status)));
    current.set(f.key,item);
  }
  for (const [i, sellerId] of sellerIds.entries()) {
    const remaining = fixtures.filter(f => f.seller === i && !current.has(f.key)).length;
    const mediaCount = await db.collection("media").countDocuments({ownerId:sellerId});
    assert(mediaCount + remaining <= 100);
  }
  pass("Existing demo markers and development media quota checked; no conflicting listings will be changed");
  let created=0, reused=0, approved=0;
  for (const f of fixtures) {
    stage = "seed fixture " + f.key.slice(-2);
    let item = current.get(f.key);
    if (!item) {
      const mediaId = await uploadDemoImage(sellers[f.seller],f);
      const result = await sellers[f.seller].request("POST",sellerPath,{
        title:f.title,description:f.description,categoryId:categoryIds.get(f.category),
        condition:f.condition,price:f.price,location:f.location,mediaIds:[mediaId],sizes:f.sizes,colors:[f.color]
      });
      assert.equal(result.status,201);
      item = data(result); assert.equal(item.status,"pending"); created++;
    } else reused++;
    const id = idOf(item);
    if (item.status === "pending") {
      const res = await admin.request("PATCH",adminPath+"/"+id+"/moderation",{decision:"approved",revision:item.revision});
      assert.equal(res.status,200); item = data(res); assert.equal(item.status,"active"); approved++;
    }
    if (f.featured && item.isFeatured !== true) {
      const res = await admin.request("PATCH",adminPath+"/"+id+"/featured",{isFeatured:true,revision:item.revision});
      assert.equal(res.status,200); assert.equal(data(res).isFeatured,true);
    }
    console.log("READY: demo listing " + f.key.slice(-2) + "/75");
  }
  pass("All 75 demo items created or resumed via seller CRUD and admin approval");
  console.log("Created: "+created+" | Reused: "+reused+" | Newly approved: "+approved);

  stage="public pagination and filters";
  const browse = async (parameters:Record<string,string|number>={}) => {
    const response = await pub.request("GET", pathWith(publicPath,{q:marker,...parameters}));
    assert.equal(response.status,200); return response;
  };
  const pages: Awaited<ReturnType<typeof browse>>[] = [];
  for(let page=1;page<=7;page++) pages.push(await browse({page,limit:12,sort:"newest"}));
  assert.deepEqual(pages.map(r=>arr(r).length),[12,12,12,12,12,12,3]);
  assert(pages.every(r=>meta(r).total===75 && meta(r).totalPages===7));
  const publicItems = pages.flatMap(arr);
  assert.equal(new Set(publicItems.map(idOf)).size,75);
  assert.equal(arr(await browse({page:8,limit:12})).length,0);
  assert(publicItems.every(x=>x.status==="active" && !("mediaIds" in x) && !("revision" in x)));
  pass("Public 7 pages: 75 unique approved listings, no private fields");

  for(const g of slugGroups) {
    const first=await browse({category:g.slug,page:1,limit:12});
    const second=await browse({category:g.slug,page:2,limit:12});
    assert.equal(meta(first).total,15);
    assert.equal(meta(second).total,15);
    assert.equal(meta(first).totalPages,2);
    assert.deepEqual([arr(first).length,arr(second).length],[12,3]);
    const catItems=[...arr(first),...arr(second)];
    assert.equal(new Set(catItems.map(idOf)).size,15);
    assert(catItems.every(x=>x.categorySlug===g.slug));
  }
  assert.equal(meta(await browse({condition:"new",limit:50})).total,50);
  assert.equal(meta(await browse({condition:"used",limit:50})).total,25);
  pass("Five category filters with two pages each; 50 new and 25 used");

  const allSorted=async (sort:string) => {
    const first=await browse({sort,page:1,limit:50});
    const second=await browse({sort,page:2,limit:50});
    assert.equal(meta(first).total,75);
    assert.equal(meta(second).total,75);
    const items=[...arr(first),...arr(second)];
    assert.equal(items.length,75);
    assert.equal(new Set(items.map(idOf)).size,75);
    return items;
  };
  const ascending=(await allSorted("price_asc")).map(x=>Number(x.price));
  const descending=(await allSorted("price_desc")).map(x=>Number(x.price));
  assert.deepEqual(ascending,[...ascending].sort((a,b)=>a-b));
  assert.deepEqual(descending,[...descending].sort((a,b)=>b-a));
  const combined=await browse({category:"footwear",condition:"new",location:"Cumilla",minPrice:2450,maxPrice:2450,limit:12});
  assert.equal(meta(combined).total,1);
  assert.equal(arr(combined)[0].price,2450);
  const oldest=(await allSorted("oldest")).map(idOf);
  const newest=(await allSorted("newest")).map(idOf);
  assert.deepEqual(oldest,[...newest].reverse());
  const popular=(await allSorted("popular")).map(x=>Number(x.views));
  assert.equal(popular.length,75);
  assert.deepEqual(popular,[...popular].sort((a,b)=>b-a));
  const invalid=await pub.request("GET",pathWith(publicPath,{q:marker,minPrice:3000,maxPrice:100}));
  assert.equal(invalid.status,400);
  pass("Exact BDT ranges, combined filters, deterministic numeric sorting and invalid range rejection");
  const feature=await pub.request("GET",pathWith(publicPath+"/featured",{q:marker,limit:50}));
  assert.equal(feature.status,200); assert.equal(meta(feature).total,10);
  assert.equal(arr(feature).length,10);
  for (const g of slugGroups) assert.equal(arr(feature).filter(x=>x.categorySlug===g.slug).length,2);
  pass("Ten approved featured demo listings (two per category) available from the existing API");

}
let mainPassed = false;
main().then(()=>{mainPassed=true;}).catch((error:unknown)=>{
  const e=error as {name?:string;actual?:unknown;expected?:unknown;code?:number};
  console.error("FAIL: "+stage+" ("+(e.name==="AssertionError"?"AssertionError":"Error")+")");
  if(typeof e.actual==="number" && typeof e.expected==="number") console.error("HTTP/value actual: "+e.actual+"; expected: "+e.expected);
  if(typeof e.code==="number") console.error("Database numeric code: "+e.code);
  process.exitCode=1;
}).finally(async()=>{
  for(const session of cookies) await session.logout();
  if(dbConnected) {
    try {
      if(lockId) await mongoose.connection.getClient().db(env.DB_NAME)
        .collection<{_id:string;runId:string}>("demoSeedLocks").deleteOne({_id:marker,runId:lockId});
    } catch {
      console.error("FAIL: catalog lock cleanup; review the development-only lock before retrying.");
      process.exitCode=1;
    } finally {
      try { await mongoose.disconnect(); }
      catch { console.error("FAIL: database disconnect"); process.exitCode=1; }
    }
  }
  if(mainPassed && !process.exitCode) {
    console.log(`ALL ${counter} DEMO CATALOG AND SEARCH CHECKS PASSED`);
  }
});

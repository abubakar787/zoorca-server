import { test } from "node:test";
import assert from "node:assert/strict";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { registrationFields, registrationDatabaseHooks, validateSignup } from "../src/lib/registration-policy.js";
import { requireApprovedSeller } from "../src/middlewares/authorize.js";
import { canApply } from "../src/modules/seller-applications/seller-application.guard.js";

test("Better Auth creates buyer and pending seller with actual signup handlers", async()=>{
 const records: Record<string,any[]> = {user:[],account:[],session:[],verification:[]};
 const auth=betterAuth({
  baseURL:"http://localhost:5000",secret:"synthetic-v13-secret-00000000000000000",
  database:memoryAdapter(records), emailAndPassword:{enabled:true,minPasswordLength:8},
  user:{additionalFields:registrationFields}, databaseHooks:registrationDatabaseHooks,
  hooks:{before:createAuthMiddleware(async ctx=>{if(ctx.path==="/sign-up/email")validateSignup(ctx.body);})},
 });
 const signup=async (email:string, extras:Record<string,unknown>)=>auth.handler(new Request("http://localhost:5000/api/auth/sign-up/email",{
  method:"POST",headers:{"Content-Type":"application/json","Origin":"http://localhost:5000"},
  body:JSON.stringify({email,name:"Synthetic tester",password:"SyntheticPass123!",...extras}),
 }));
 assert.equal((await signup("newbuyer@example.invalid",{registrationIntent:"buy"})).status,200);
 assert.equal((await signup("newseller@example.invalid",{registrationIntent:"sell"})).status,200);
 const newBuyer=records.user.find(u=>u.email==="newbuyer@example.invalid");
 const newSeller=records.user.find(u=>u.email==="newseller@example.invalid");
 assert.equal(newBuyer.role,"buyer");
 assert.equal(newSeller.role,"seller");assert.equal(newSeller.sellerStatus,"pending");assert(canApply(newSeller));
 for(const extras of [{registrationIntent:"admin"},{role:"admin"},{registrationIntent:"sell",sellerStatus:"approved"},{isBanned:false},{password:"lowercaseonly123"}]){
  const response=await signup("attack@example.invalid",extras);assert(response.status>=400,response.status.toString());
 }
 assert.equal(records.user.length,2);
 let status=0,proceeded=false;
 requireApprovedSeller({} as any,{locals:{authUser:newSeller},status(n:number){status=n;return this;},json(){return this;}} as any,(()=>{proceeded=true;}) as any);
 assert.equal(status,403);assert(!proceeded);
 const repeated=await signup("newbuyer@example.invalid",{registrationIntent:"sell"});
 assert(repeated.status>=400 || records.user.length===2);
 assert.equal(records.user.find(u=>u.email==="newbuyer@example.invalid").role,"buyer");
});

test("Admin promotion assigns pending only, revokes sessions and records audit; no buyer self-promotion",async()=>{
 const mongoose=(await import("mongoose")).default;
 Object.assign(process.env,{NODE_ENV:"test",DB_NAME:"zoorca_registration_test",MONGODB_URI:"mongodb://127.0.0.1:27017",BETTER_AUTH_URL:"http://localhost:5000",BETTER_AUTH_SECRET:"synthetic-registration-test-secret-0000"});
 const {UserService}=await import("../src/modules/users/user.service.js");
 const {promoteSellerSchema}=await import("../src/modules/users/user.validation.js");
 assert(!promoteSellerSchema.safeParse({reason:"Test",sellerStatus:"approved"}).success);
 const admin={_id:"admin-1",role:"admin",name:"Test admin",email:"admin@example.invalid"};
 const buyer={_id:"buyer-1",role:"buyer",name:"Test buyer",email:"buyer@example.invalid",createdAt:new Date(),updatedAt:new Date(),sellerStatus:null as string|null,isBanned:false};
 let sessionRevoked=0, audit=0, notifications=0;
 const data=[admin,buyer];
 const original=mongoose.connection.getClient;
 const users={
  findOne:async (filter:any)=> data.find(x=>filter._id.$in.includes(x._id)&&(!filter.role||filter.role===x.role))??null,
  findOneAndUpdate:async (filter:any,update:any)=>{assert.equal(filter.role,"buyer");assert.equal(update.$set.role,"seller");assert.equal(update.$set.sellerStatus,"pending");Object.assign(buyer,update.$set);return buyer;},
 };
 const db={collection:(key:string)=>key==="user"?users:key==="session"?{deleteMany:async(filter:any)=>{assert(filter.userId.$in.includes(buyer._id));sessionRevoked++;return {deletedCount:1};}}:key==="auditEvents"?{insertOne:async(doc:any)=>{assert.equal(doc.metadata.nextSellerStatus,"pending");audit++;}}:{insertOne:async(doc:any)=>{assert.equal(doc.userId,buyer._id);notifications++;}}};
 try{
  mongoose.connection.getClient=(()=>({db:()=>db,withSession:async(cb:any)=>cb({withTransaction:async(fn:any)=>fn()})})) as unknown as typeof original;
  assert.equal((await UserService.promoteSeller(buyer._id,buyer._id,{reason:"Test"})).kind,"forbidden");
  assert.equal((await UserService.promoteSeller(admin._id,admin._id,{reason:"Test"})).kind,"forbidden");
  buyer.isBanned=true;assert.equal((await UserService.promoteSeller(admin._id,buyer._id,{reason:"Test"})).kind,"forbidden");buyer.isBanned=false;
  const result=await UserService.promoteSeller(admin._id,buyer._id,{reason:"Test"});assert.equal(result.kind,"ok");
  assert.equal(buyer.role,"seller");assert.equal(buyer.sellerStatus,"pending");
  await UserService.promoteSeller(admin._id,buyer._id,{reason:"Test"});
  assert.equal(sessionRevoked,1);assert.equal(audit,1);assert.equal(notifications,1);
 }finally{mongoose.connection.getClient=original;}
});

test("Explicit hosted demo seed mode never accepts development, real production or runtime by accident",async()=>{
 const {demoSeedMode}=await import("../src/config/demo-seed-policy.js");
 const demo={NODE_ENV:"production",DB_NAME:"zoorca_demo",ZOORCA_HOSTED_DEMO:"true",CLIENT_URL:"https://shop.example.invalid",BETTER_AUTH_URL:"https://api.example.invalid"};
 assert.equal(demoSeedMode([],demo),null);
 assert.equal(demoSeedMode(["--seed-hosted-demo"],demo),"hosted-demo");
 for(const override of [{VERCEL:"1"},{DB_NAME:"zoorca_prod"},{ZOORCA_HOSTED_DEMO:"false"},{CLIENT_URL:"http://localhost:3000"}]) assert.equal(demoSeedMode(["--seed-hosted-demo"],{...demo,...override}),null);
 assert.equal(demoSeedMode([],{NODE_ENV:"development",DB_NAME:"zoorca_dev"}),"development");
});

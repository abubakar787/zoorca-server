import {test} from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {sellerBusinessSchema,updateProfileSchema} from "../src/modules/users/user.validation.js";
import {requireApprovedSeller} from "../src/middlewares/authorize.js";
const payload={businessName:"Zoorca Demo",businessDescription:"Footwear and apparel"};
test("business validation is strict and general profile mutation rejects seller fields",()=>{
 assert.deepEqual(sellerBusinessSchema.parse(payload),payload);
 for(const extra of [{role:"admin"},{userId:"other"},{sellerStatus:"approved"},{isBanned:false}])assert.equal(sellerBusinessSchema.safeParse({...payload,...extra}).success,false);
 assert.equal(sellerBusinessSchema.safeParse({...payload,businessDescription:"<script>"}).success,false);
 assert.equal(updateProfileSchema.safeParse({businessName:"Unauthorized name"}).success,false);
});
test("approved seller guard denies anonymous, buyer, pending, suspended, and administrator",()=>{
 for (const user of [undefined,{role:"buyer"},{role:"seller",sellerStatus:"pending"},{role:"seller",sellerStatus:"approved",sellerSuspended:true},{role:"admin"}]){
  let status=0,next=false;
  const res={locals:{authUser:user},status(n:number){status=n;return this;},json(){return this;}};
  requireApprovedSeller({} as never,res as never,()=>{next=true;});
  assert.equal(next,false);assert.equal(status,user?403:401);
 }
 let allowed=false;requireApprovedSeller({} as never,{locals:{authUser:{role:"seller",sellerStatus:"approved",sellerSuspended:false}}} as never,()=>{allowed=true;});assert.equal(allowed,true);
});
test("business reads and atomic updates are constrained to the current active approved seller",async()=>{
 // Offline only: replace the Mongo client accessor before invoking the service.
 Object.assign(process.env,{NODE_ENV:"test",DB_NAME:"zoorca_v8_unit_test",MONGODB_URI:"mongodb://127.0.0.1:27017",BETTER_AUTH_URL:"http://localhost:5000",BETTER_AUTH_SECRET:"unit-test-secret-only-0000000000000000"});
 const {UserService}=await import("../src/modules/users/user.service.js");
 const original=mongoose.connection.getClient;let writes=0,reads=0,active=true;
 const filterCheck=(filter:Record<string,unknown>)=>{
  assert.deepEqual(filter._id,{$in:["seller-a"]});assert.equal(filter.role,"seller");assert.equal(filter.sellerStatus,"approved");assert.deepEqual(filter.sellerSuspended,{$ne:true});assert.deepEqual(filter.isBanned,{$ne:true});
 };
 const collection={findOne:async(filter:Record<string,unknown>)=>{reads++;filterCheck(filter);return active?{...payload,email:"private@example.test"}:null;},
 findOneAndUpdate:async(filter:Record<string,unknown>,update:{$set:Record<string,unknown>})=>{writes++;filterCheck(filter);assert.deepEqual(Object.keys(update.$set).sort(),["businessDescription","businessName","updatedAt"]);assert.equal(update.$set.businessName,payload.businessName);return active?{...payload,email:"private@example.test"}:null;}};
 mongoose.connection.getClient=(()=>({db:(name:string)=>{assert.equal(name,"zoorca_v8_unit_test");return {collection:(n:string)=>{assert.equal(n,"user");return collection;}};}})) as unknown as typeof original;
 try{assert.deepEqual(await UserService.getSellerBusiness("seller-a"),payload);assert.deepEqual(await UserService.updateSellerBusiness("seller-a",payload),payload);active=false;assert.equal(await UserService.getSellerBusiness("seller-a"),null);assert.equal(await UserService.updateSellerBusiness("seller-a",payload),null);assert.equal(reads,2);assert.equal(writes,2);}finally{mongoose.connection.getClient=original;}
});

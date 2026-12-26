import {test} from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {ObjectId} from "mongodb";
import {createProductUpdateSchema,patchProductUpdateSchema,validSchedule} from "../src/modules/product-updates/product-update.validation.js";

// No database connection or provider calls are made by these tests.
Object.assign(process.env,{NODE_ENV:"test",DB_NAME:"zoorca_public_qa_test",MONGODB_URI:"mongodb://127.0.0.1:27017",BETTER_AUTH_URL:"http://localhost:5000",BETTER_AUTH_SECRET:"synthetic-v12-test-secret-000000000000000"});
const {ReviewService}=await import("../src/modules/reviews/review.service.js");

test("Community review feed bounds recent candidates and enforces current seller, order, payment and moderation gates",async()=>{
 const original=mongoose.connection.getClient;
 let checked=false;
 const fixture={_id:new ObjectId(),rating:5,comment:"Synthetic verified review",createdAt:new Date(),reviewerId:"private-id",sellerId:"private-seller",orderId:new ObjectId(),removedAt:null};
 const fake={createIndex:async()=>"",aggregate:(pipeline:any[],options:{maxTimeMS:number})=>{
  checked=true;assert.equal(pipeline[0].$match.removedAt,null);
  assert.equal(pipeline[2].$limit,100);
  const seller=pipeline.find(p=>p.$lookup?.as==="eligibleSeller");
  assert.equal(seller.$lookup.pipeline[0].$match.sellerStatus,"approved");
  assert.equal(seller.$lookup.pipeline[0].$match.isBanned.$ne,true);
  assert.equal(seller.$lookup.pipeline[0].$match.sellerSuspended.$ne,true);
  const order=pipeline.find(p=>p.$lookup?.as==="verifiedOrder");
  const payment=pipeline.find(p=>p.$lookup?.as==="verifiedPayment");
  assert.equal(order.$lookup.pipeline[0].$match.status,"delivered");
  assert.equal(order.$lookup.pipeline[0].$match.paymentStatus,"paid");
  assert.equal(payment.$lookup.pipeline[0].$match.paidEver,true);
  assert.equal(payment.$lookup.pipeline[0].$match.status,"paid");
  assert.equal(pipeline.at(-1).$limit,3);
  assert.equal(options.maxTimeMS,5000);
  return {toArray:async()=>[fixture]};
 }};
 try{
  mongoose.connection.getClient=(()=>({db:()=>({collection:()=>fake})})) as unknown as typeof original;
  const result=await ReviewService.communityReviews(3);assert(checked);
  assert.equal(result.data[0].verifiedPurchase,true);
  assert.equal(result.data[0].reviewerName,"Verified buyer");
  for(const key of ["reviewerId","sellerId","orderId","removedAt"])assert(!(key in result.data[0]));
 }finally{mongoose.connection.getClient=original;}
});
test("Existing announcement validation enforces schedule and safe destination",()=>{
 const input={message:"New arrivals",href:"/categories",priority:2,durationSeconds:5,isActive:true,startsAt:"2026-12-26T00:00:00.000Z",endsAt:"2026-12-27T00:00:00.000Z"};
 assert(createProductUpdateSchema.safeParse(input).success);
 assert(!createProductUpdateSchema.safeParse({...input,href:"https://example.invalid"}).success);
 assert(!createProductUpdateSchema.safeParse({...input,endsAt:input.startsAt}).success);
 assert(!patchProductUpdateSchema.safeParse({isActive:false}).success);
 assert(!patchProductUpdateSchema.safeParse({revision:2,actorId:"fake"}).success);
 assert(!validSchedule(new Date(input.endsAt),new Date(input.startsAt)));
});

test("All four assignment conditions are accepted by listing and AI queries", async()=>{
 const {conditions,publicListingQuery,createListingSchema}=await import("../src/modules/listings/listing.validation.js");
 const {searchSchema}=await import("../src/modules/ai/ai.validation.js");
 for(const condition of ["new","like-new","used","refurbished"]){
  assert(conditions.safeParse(condition).success);
  assert(publicListingQuery.safeParse({condition}).success);
  assert(createListingSchema.safeParse({title:"Test shoes",description:"Synthetic test product",categoryId:"a".repeat(24),condition,price:100,location:"Cumilla",mediaIds:["b".repeat(24)]}).success);
  assert(searchSchema.safeParse({q:null,category:null,minPrice:null,maxPrice:null,condition,location:null,sort:"newest"}).success);
 }
 assert(!conditions.safeParse("fake").success);
});

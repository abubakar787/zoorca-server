import mongoose from "mongoose";
import {ObjectId} from "mongodb";
import type {Document,Filter,UpdateFilter} from "mongodb";
import {createHmac} from "node:crypto";
import {z} from "zod";
import {env} from "../../config/env.js";
import {classifyIntent,hasConsent,mayPrepare,recoverable,RETENTION_MS,IDLE_MS,stages,type ConsentFacts,type IntentFacts,type OrderFacts,type PaymentFacts} from "./recovery.policy.js";
import type {Activity,RecoveryQuery} from "./recovery.validation.js";
export class RecoveryError extends Error {
  constructor(public readonly status:number,message:string){super(message);this.name="RecoveryError";}
}
type Channel="email"|"phone";
type Followup="new"|"contacted"|"resolved"|"declined";
type History={outcome:"prepared"|"contacted"|"resolved"|"declined";note:string;at:Date;adminId:string};
interface Intent extends IntentFacts {
  _id:ObjectId;buyerId:string;listingId:ObjectId;title:string;firstAt:Date;expiresAt:Date;
  consent:ConsentFacts|null;followup:Followup;history:History[];preparedAt:Date|null;
}
interface Listing { _id:ObjectId; title:string; sellerId:string; categoryId:ObjectId; status:string; isArchived:boolean; reservedOrderId?:ObjectId|null; }
interface Account { _id:ObjectId|string; role:string; name:string; email:string; phone?:string|null; emailVerified?:boolean; phoneVerified?:boolean; isBanned?:boolean; sellerStatus?:string; sellerSuspended?:boolean; }
type Joined=Intent&{listing:Listing|null;order:OrderFacts|null;payment:PaymentFacts|null};
const db=()=>mongoose.connection.getClient().db(env.DB_NAME);
const intents=()=>db().collection<Intent>("purchaseIntents");
const catalog=()=>db().collection<Listing>("listings");
const accounts=()=>db().collection<Account>("user");
const ids=(id:string)=>/^[a-fA-F0-9]{24}$/.test(id)?[id,new ObjectId(id)]:[id];
const expiry=(now:Date)=>new Date(now.getTime()+RETENTION_MS);
const maxActive=100;
const maxRows=500;
let indexes:Promise<void>|undefined;
async function ensureIndexes(){
  if(!indexes)indexes=(async()=>{
    await intents().createIndex({buyerId:1,listingId:1},{unique:true,name:"recovery_buyer_listing"});
    await intents().createIndex({expiresAt:1},{expireAfterSeconds:0,name:"recovery_ttl"});
    await intents().createIndex({lastAt:-1,_id:-1},{name:"recovery_recent"});
    await db().collection("orders").createIndex({buyerId:1,listingId:1,createdAt:-1},{name:"recovery_order_match"});
  })();
  try{await indexes;}catch(e){indexes=undefined;throw e;}
}
async function eligibleListing(id:string,buyerId:string){
  const listing=await catalog().findOne({_id:new ObjectId(id),status:"active",isArchived:false,sellerId:{$ne:buyerId}},{projection:{_id:1,title:1,sellerId:1,categoryId:1,status:1,isArchived:1,reservedOrderId:1}});
  if(!listing)throw new RecoveryError(404,"Listing unavailable");
  const [seller,category]=await Promise.all([
    accounts().findOne({_id:{$in:ids(listing.sellerId)},role:"seller",sellerStatus:"approved",sellerSuspended:{$ne:true},isBanned:{$ne:true}},{projection:{_id:1}}),
    db().collection("categories").findOne({_id:listing.categoryId,isActive:true},{projection:{_id:1}}),
  ]);
  if(!seller||!category)throw new RecoveryError(404,"Listing unavailable");
  return listing;
}
async function buyer(id:string){
  const a=await accounts().findOne({_id:{$in:ids(id)},role:{$in:["buyer","seller"]},isBanned:{$ne:true}},{projection:{_id:1,name:1,email:1,phone:1,emailVerified:1,phoneVerified:1,role:1}});
  if(!a)throw new RecoveryError(403,"Account unavailable");
  return a;
}
function contactValue(a:Account,channel:Channel){
  const v=channel==="email"?a.email?.trim():a.phone?.trim();
  if(!v||!(channel==="email"?z.email().max(254).safeParse(v).success:/^\+?[0-9][0-9 ()-]{6,24}$/.test(v)))throw new RecoveryError(409,"Add a valid contact in your profile first");
  return v;
}
const fingerprint=(channel:Channel,value:string)=>createHmac("sha256",env.BETTER_AUTH_SECRET).update(channel+"\0"+value).digest("hex");
const base=(buyerId:string,listing:Listing,now:Date)=>({buyerId,listingId:listing._id,title:listing.title,firstAt:now,expiresAt:expiry(now),lastAt:now,consent:null,followup:"new" as const,history:[],preparedAt:null});
async function upsert(buyerId:string,listing:Listing,now:Date,set:Partial<Intent>){
  const filter={buyerId,listingId:listing._id};
  // TTL removal is asynchronous; explicitly discard expired records before reuse.
  await intents().deleteOne({...filter,expiresAt:{$lte:now}});
  const old=await intents().findOne(filter,{projection:{_id:1}});
  if(!old&&await intents().countDocuments({buyerId,expiresAt:{$gt:now}},{limit:maxActive})>=maxActive)throw new RecoveryError(429,"Recent activity limit reached");
  const initial=base(buyerId,listing,now);
  // Do not assign the same field in $set and $setOnInsert.
  const insert=Object.fromEntries(Object.entries(initial).filter(([k])=>!(k in set)));
  try{await intents().updateOne(filter,{$setOnInsert:insert,$set:set} as UpdateFilter<Intent>,{upsert:true});}
  catch(e){
    if((e as {code?:number}).code!==11000)throw e;
    await intents().updateOne(filter,{$set:set});
  }
}
export async function record(buyerId:string,input:Activity){
  await ensureIndexes();
  const now=new Date(),listingId=new ObjectId(input.listingId),filter={buyerId,listingId,expiresAt:{$gt:now}};
  if(input.event==="removed"){
    await intents().updateOne(filter,{$set:{removedAt:now,lastAt:now,consent:null,preparedAt:null,followup:"declined"}});
    return;
  }
  const listing=await eligibleListing(input.listingId,buyerId);
  const field=input.event==="cart"?"cartAt":input.event==="order_now"?"orderNowAt":"checkoutAt";
  // Multiple clicks/reloads are one buyer/listing intent, not manufactured orders.
  await upsert(buyerId,listing,now,{title:listing.title,lastAt:now,expiresAt:expiry(now),[field]:now});
}
export async function setConsent(buyerId:string,listingId:string,channel:Channel|null){
  await ensureIndexes();
  const now=new Date(),filter={buyerId,listingId:new ObjectId(listingId),expiresAt:{$gt:now}};
  if(!channel){await intents().updateOne(filter,{$set:{consent:null,preparedAt:null,followup:"declined"}});return;}
  const [listing,a]=await Promise.all([eligibleListing(listingId,buyerId),buyer(buyerId)]);
  const hash=fingerprint(channel,contactValue(a,channel));
  const old=await intents().findOne(filter);
  if(old&&hasConsent(old.consent,now)&&old.consent?.channel===channel&&old.consent.fingerprint===hash)return;
  // Permission is scoped to this listing and lasts no longer than seven days.
  await upsert(buyerId,listing,now,{consent:{channel,fingerprint:hash,grantedAt:now,expiresAt:expiry(now)},followup:"new",preparedAt:null,checkoutAt:now,lastAt:now,expiresAt:expiry(now)});
}
export async function mine(buyerId:string){
  await ensureIndexes();
  const now=new Date();
  const rows=await intents().find({buyerId,expiresAt:{$gt:now}},{projection:{listingId:1,title:1,lastAt:1,consent:1,expiresAt:1}}).sort({lastAt:-1}).limit(maxActive).toArray();
  return rows.map(r=>({listingId:r.listingId.toHexString(),title:r.title,lastAt:r.lastAt,expiresAt:r.expiresAt,
    consent:hasConsent(r.consent,now)?{channel:r.consent!.channel,expiresAt:r.consent!.expiresAt}:null}));
}
const join:Document[]=[
  {$lookup:{from:"listings",localField:"listingId",foreignField:"_id",pipeline:[{$project:{title:1,status:1,isArchived:1,sellerId:1,categoryId:1,reservedOrderId:1}}],as:"listingRows"}},
  {$lookup:{from:"orders",let:{b:"$buyerId",l:"$listingId",t:"$firstAt"},pipeline:[
    {$match:{$expr:{$and:[{$eq:["$buyerId","$$b"]},{$eq:["$listingId","$$l"]},{$gte:["$createdAt","$$t"]}]}}},
    {$sort:{createdAt:-1,_id:-1}},{$limit:1},
    {$project:{buyerId:1,sellerId:1,amountMinor:1,currency:1,status:1,paymentStatus:1,paymentId:1,paymentAttemptId:1,paidAt:1,reservationExpiry:1,cancelReason:1}}
  ],as:"orderRows"}},
  {$set:{listing:{$ifNull:[{$arrayElemAt:["$listingRows",0]},null]},order:{$ifNull:[{$arrayElemAt:["$orderRows",0]},null]}}},
  {$lookup:{from:"payments",localField:"order._id",foreignField:"orderId",pipeline:[{$project:{orderId:1,buyerId:1,sellerId:1,amountMinor:1,currency:1,provider:1,status:1,paidEver:1,verifiedAt:1,paidAt:1,gatewayPaymentId:1,reviewReason:1}}],as:"paymentRows"}},
  {$set:{payment:{$ifNull:[{$arrayElemAt:["$paymentRows",0]},null]}}},{$unset:["listingRows","orderRows","paymentRows"]}
];
// Contact information is never included in an activity listing. Admins must
// explicitly request a current, consented contact for a recoverable intent.
function view(r:Joined,now:Date){
  const available=r.listing?.status==="active"&&r.listing.isArchived===false&&
    (r.listing.reservedOrderId==null||(r.order!=null&&String(r.listing.reservedOrderId)===String(r.order._id)));
  const stage=classifyIntent(r,r.order,r.payment,available,now);
  const consent=hasConsent(r.consent,now);
  return {id:r._id.toHexString(),listingId:r.listingId.toHexString(),title:r.title,firstAt:r.firstAt,lastAt:r.lastAt,expiresAt:r.expiresAt,stage,
    cart:!!r.cartAt,orderNow:!!r.orderNowAt,checkout:!!r.checkoutAt,
    consent,channel:consent?r.consent!.channel:null,followup:r.followup,
    ready:now.getTime()-r.lastAt.getTime()>=IDLE_MS&&mayPrepare(stage,r.consent,available,r.followup,now),
    demo:/^DEMO\b/i.test(r.title),
    history:r.history.map(({outcome,note,at})=>({outcome,note,at}))};
}
export async function list(query:RecoveryQuery){
  await ensureIndexes();
  const now=new Date();
  // Bound join cost and disclose the sample limit. Metrics describe latest
  // distinct signed-in buyer/listing pairs, not unique customers or raw clicks.
  const rows=await intents().aggregate<Joined>([{$match:{expiresAt:{$gt:now}}},{$sort:{lastAt:-1,_id:-1}},{$limit:maxRows+1},...join],{maxTimeMS:15000}).toArray();
  const all=rows.slice(0,maxRows).map(r=>view(r,now));const truncated=rows.length>maxRows;
  const summary={tracked:all.length,cart:all.filter(r=>r.cart).length,orderNow:all.filter(r=>r.orderNow).length,checkout:all.filter(r=>r.checkout).length,
    converted:all.filter(r=>r.stage==="converted").length,recoverable:all.filter(r=>recoverable(r.stage)).length,ready:all.filter(r=>r.ready).length,
    pending:all.filter(r=>r.stage==="payment_pending"||r.stage==="payment_review").length,
    stages:stages.map(stage=>({stage,count:all.filter(r=>r.stage===stage).length})),truncated,asOf:now};
  const filtered=all.filter(r=>(!query.stage||r.stage===query.stage)&&(!query.followup||(query.followup==="ready"?r.ready:r.followup===query.followup)));
  return {data:filtered.slice((query.page-1)*query.limit,query.page*query.limit),meta:{page:query.page,limit:query.limit,total:filtered.length,totalPages:Math.ceil(filtered.length/query.limit)},summary};
}
async function current(id:string,now:Date){
  const rows=await intents().aggregate<Joined>([{$match:{_id:new ObjectId(id),expiresAt:{$gt:now}}},...join],{maxTimeMS:5000}).toArray();
  if(!rows[0])throw new RecoveryError(404,"Activity expired or not found");
  return rows[0];
}
const demoContact=(title:string)=>/^DEMO\b/i.test(title)||process.env.ZOORCA_RECOVERY_LIVE_CONTACT!=="true"||process.env.ZOORCA_HOSTED_DEMO==="true";
export async function prepare(adminId:string,id:string){
  await ensureIndexes();
  const now=new Date(),r=await current(id,now),v=view(r,now);
  if(!v.ready||!r.consent)throw new RecoveryError(409,"This activity is no longer eligible for follow-up");
  // Recheck the user, listing, category, permission and unchanged contact.
  const [a]=await Promise.all([buyer(r.buyerId),eligibleListing(r.listingId.toHexString(),r.buyerId)]);
  const value=contactValue(a,r.consent.channel);
  if(fingerprint(r.consent.channel,value)!==r.consent.fingerprint)throw new RecoveryError(409,"Contact changed; obtain fresh consent");
  const grant=r.consent;
  const changed=await intents().updateOne({_id:r._id,expiresAt:{$gt:now},followup:"new","consent.fingerprint":grant.fingerprint,"consent.grantedAt":grant.grantedAt,"consent.expiresAt":{$gt:now},
    $or:[{preparedAt:null},{preparedAt:{$lte:new Date(now.getTime()-10*60_000)}}]},{
    $set:{preparedAt:now},$push:{history:{$each:[{outcome:"prepared",note:"Contact permission rechecked",adminId,at:now}],$slice:-20}}
  });
  if(!changed.matchedCount)throw new RecoveryError(409,"Consent or follow-up changed, or contact was just accessed");
  // Recheck authoritative payment/order state again immediately before disclosure.
  const latest=await current(id,new Date());
  if(!view(latest,new Date()).ready||latest.consent?.fingerprint!==grant.fingerprint||latest.consent.grantedAt.getTime()!==grant.grantedAt.getTime())throw new RecoveryError(409,"Activity changed; refresh");
  const latestBuyer=await buyer(r.buyerId);
  const latestContact=contactValue(latestBuyer,grant.channel);
  if(fingerprint(grant.channel,latestContact)!==grant.fingerprint)throw new RecoveryError(409,"Contact changed; obtain fresh consent");
  const demo=demoContact(r.title);
  if(!demo && !(grant.channel==="email"?latestBuyer.emailVerified===true:latestBuyer.phoneVerified===true))
    throw new RecoveryError(409,"Contact channel is not verified; no real contact can be shown");
  return {channel:grant.channel,demo,contact:demo?null:latestContact,name:demo?null:latestBuyer.name,consentExpiresAt:grant.expiresAt};
}
export async function followup(adminId:string,id:string,outcome:"contacted"|"resolved"|"declined",note:string){
  await ensureIndexes();
  const now=new Date(),r=await current(id,now);
  const v=view(r,now);
  if(r.followup==="resolved"||r.followup==="declined")throw new RecoveryError(409,"Follow-up already closed");
  if(outcome==="contacted"&&(!v.ready||!r.preparedAt||now.getTime()-r.preparedAt.getTime()>10*60_000))throw new RecoveryError(409,"Recheck valid permission and payment status before recording contact");
  const filter:Filter<Intent>={_id:r._id,expiresAt:{$gt:now},followup:r.followup};
  if(outcome==="contacted"){
    const a=await buyer(r.buyerId),grant=r.consent!;
    if(fingerprint(grant.channel,contactValue(a,grant.channel))!==grant.fingerprint)throw new RecoveryError(409,"Contact changed; obtain fresh consent");
    if(!demoContact(r.title)&&!(grant.channel==="email"?a.emailVerified===true:a.phoneVerified===true))throw new RecoveryError(409,"Contact channel is not verified");
    filter["consent.grantedAt"]=r.consent!.grantedAt;filter["consent.expiresAt"]={$gt:now};filter.preparedAt=r.preparedAt;}
  const changed=await intents().updateOne(filter,{$set:{followup:outcome,preparedAt:null,...(outcome==="declined"||outcome==="resolved"?{consent:null}:{})},$push:{history:{$each:[{outcome,note,adminId,at:now}],$slice:-20}}});
  if(!changed.matchedCount)throw new RecoveryError(409,"Activity changed; refresh");
}

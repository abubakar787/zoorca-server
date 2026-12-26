import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import type { ClientSession, Document, Filter } from "mongodb";
import { env } from "../../config/env.js";
import { orderCollection } from "../orders/order.service.js";
import type { OrderDocument } from "../orders/order.service.js";
import type { PaymentDocument } from "../payments/payment.types.js";
import { ListingError, ListingService } from "../listings/listing.service.js";
import type { CreateReviewInput, PublicReviewQuery, OwnerReviewQuery, AdminReviewQuery } from "./review.validation.js";

interface ReviewDocument {
  _id: ObjectId;
  orderId: ObjectId;
  reviewerId: string;
  sellerId: string;
  listingId: ObjectId;
  rating: number;
  comment: string;
  removedAt: Date | null;
  removedBy: string | null;
  moderationReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class ReviewError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "ReviewError";
  }
}

const client = () => mongoose.connection.getClient();
const db = () => client().db(env.DB_NAME);
const reviews = () => db().collection<ReviewDocument>("reviews");
const payments = () => db().collection<PaymentDocument>("payments");
const tx = <T>(work: (session: ClientSession) => Promise<T>) =>
  client().withSession(session => session.withTransaction(() => work(session), {
    readPreference: "primary", writeConcern: { w: "majority" },
  }));

// Shared typed conditions for creation and public aggregation.
const deliveredPaidOrderMatch: Filter<OrderDocument> = {
  status: "delivered", paymentStatus: "paid", currency: "BDT",
  paidAt: { $type: "date" }, shippedAt: { $type: "date" }, deliveredAt: { $type: "date" },
  paymentId: { $type: "objectId" }, paymentAttemptId: { $type: "objectId" },
  amountMinor: { $gt: 0 }, $expr: { $eq: ["$paymentId", "$paymentAttemptId"] },
};
const verifiedPaymentMatch: Filter<PaymentDocument> = {
  status: "paid", paidEver: true, currency: "BDT",
  provider: { $in: ["stripe","sslcommerz"] },
  paidAt: { $type: "date" }, verifiedAt: { $type: "date" },
  gatewayPaymentId: { $type: "string", $ne: "" },
};

let indexPromise: Promise<void> | undefined;
const ensureIndexes = async () => {
  if (!indexPromise) {
    indexPromise = (async () => {
      // A removed review still consumes its order's single review slot.
      await reviews().createIndex({ orderId: 1 }, { unique: true, name: "review_order_unique" });
      await reviews().createIndex({ reviewerId: 1, createdAt: -1, _id: -1 }, { name: "review_owner_date" });
      await reviews().createIndex({ sellerId: 1, removedAt: 1, createdAt: -1, _id: -1 }, { name: "review_seller_visible_date" });
      await reviews().createIndex({ listingId: 1, removedAt: 1, createdAt: -1, _id: -1 }, { name: "review_listing_visible_date" });
      await reviews().createIndex({ createdAt: -1, _id: -1 }, { name: "review_admin_date" });
    })();
  }
  try { await indexPromise; }
  catch (error) { indexPromise = undefined; throw error; }
};

type Actor = { _id: ObjectId | string; role: "buyer" | "seller" | "admin"; isBanned?: boolean };
const actor = async (id: string, role: "purchase" | "admin", session?: ClientSession) => {
  const ids: (ObjectId|string)[] = /^[a-fA-F0-9]{24}$/.test(id) ? [id,new ObjectId(id)] : [id];
  const found = await db().collection<Actor>("user").findOne({
    _id: { $in: ids }, isBanned: { $ne: true },
    role: role === "admin" ? "admin" : { $in: ["buyer","seller"] },
  }, { session, projection: { _id: 1, role: 1 } });
  if (!found) throw new ReviewError(403,"Access forbidden");
  return { id: String(found._id), role: found.role };
};
const ownerOrder = async (reviewerId: string, id: string, session?: ClientSession) => {
  const order = await orderCollection().findOne({ _id: new ObjectId(id), buyerId: reviewerId }, { session });
  if (!order) throw new ReviewError(404,"Order not found");
  return order;
};
const eligible = async (order: OrderDocument, session?: ClientSession) => {
  if (!await orderCollection().findOne({ _id: order._id, buyerId: order.buyerId, ...deliveredPaidOrderMatch },
    { session, projection: { _id: 1 } })) return false;
  if (!(order.paymentId instanceof ObjectId) || !Number.isSafeInteger(order.amountMinor)) return false;
  return !!await payments().findOne({
    _id: order.paymentId, orderId: order._id, buyerId: order.buyerId, sellerId: order.sellerId,
    amountMinor: order.amountMinor, ...verifiedPaymentMatch,
  }, { session, projection: { _id: 1 } });
};

const ownerView = (r: ReviewDocument) => ({
  id: r._id.toHexString(), orderId: r.orderId.toHexString(), sellerId: r.sellerId,
  listingId: r.listingId.toHexString(), rating: r.rating, comment: r.comment,
  isRemoved: !!r.removedAt, removedAt: r.removedAt, moderationReason: r.moderationReason,
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});
const adminView = (r: ReviewDocument) => ({ ...ownerView(r), reviewerId: r.reviewerId, removedBy: r.removedBy });
const publicView = (r: ReviewDocument) => ({
  id: r._id.toHexString(), rating: r.rating, comment: r.comment,
  reviewerName: "Verified buyer", verifiedPurchase: true, createdAt: r.createdAt,
});
const audit = (a: {id:string;role:string}, action: "create"|"remove", r: ReviewDocument, session: ClientSession) =>
  db().collection("auditEvents").insertOne({
    actor: a, action: "review."+action, resource: {type:"review",id:r._id.toHexString()},
    timestamp: new Date(), metadata: {rating:r.rating,isRemoved:!!r.removedAt},
  }, {session});

const create = async (id: string, input: CreateReviewInput) => {
  await ensureIndexes();
  try {
    return await tx(async session => {
      const a=await actor(id,"purchase",session);
      const order=await ownerOrder(a.id,input.orderId,session);
      if (await reviews().findOne({orderId:order._id},{session,projection:{_id:1}})) {
        throw new ReviewError(409,"This order already has a review");
      }
      if (!await eligible(order,session)) throw new ReviewError(409,"Verified paid and delivered order required");
      const now=new Date();
      const r:ReviewDocument={
        _id:new ObjectId(), orderId:order._id, reviewerId:a.id, sellerId:order.sellerId,
        listingId:order.listingId,rating:input.rating,comment:input.comment,
        removedAt:null,removedBy:null,moderationReason:null,createdAt:now,updatedAt:now,
      };
      await reviews().insertOne(r,{session});
      await audit(a,"create",r,session);
      return ownerView(r);
    });
  } catch(error) {
    if ((error as {code?:number})?.code===11000) throw new ReviewError(409,"This order already has a review");
    throw error;
  }
};

const forOrder = async (id:string,orderId:string) => {
  await ensureIndexes();
  const a=await actor(id,"purchase");
  const order=await ownerOrder(a.id,orderId);
  const r=await reviews().findOne({orderId:order._id,reviewerId:a.id});
  return { eligible: !r && await eligible(order), review:r?ownerView(r):null };
};

const remove = async (id:string,reviewId:string,reason:string) => {
  await ensureIndexes();
  return tx(async session => {
    const a=await actor(id,"admin",session);
    const before=await reviews().findOne({_id:new ObjectId(reviewId)},{session});
    if (!before) throw new ReviewError(404,"Review not found");
    if (before.removedAt) return {data:adminView(before),changed:false};
    const now=new Date();
    const fields={removedAt:now,removedBy:a.id,moderationReason:reason,updatedAt:now};
    const result=await reviews().updateOne({_id:before._id,removedAt:null},{$set:fields},{session});
    if(result.matchedCount!==1) throw new ReviewError(409,"Review changed; reload");
    const after={...before,...fields};
    await audit(a,"remove",after,session);
    return {data:adminView(after),changed:true};
  });
};
const adminDetail = async (id:string) => {
  await ensureIndexes();
  const r=await reviews().findOne({_id:new ObjectId(id)});
  if(!r) throw new ReviewError(404,"Review not found");
  return adminView(r);
};

const escapeRegex = (value:string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),"i");
const privateList = async (query:OwnerReviewQuery|AdminReviewQuery,reviewerId?:string) => {
  await ensureIndexes();
  const filter:Filter<ReviewDocument>={};
  if(reviewerId!==undefined) filter.reviewerId=reviewerId;
  if(query.rating!==undefined) filter.rating=query.rating;
  if(query.visibility) filter.removedAt=query.visibility==="visible"?null:{$ne:null};
  if("q" in query && query.q) filter.comment=escapeRegex(query.q);
  const [rows,total]=await Promise.all([
    reviews().find(filter,{maxTimeMS:10_000}).sort({createdAt:-1,_id:-1})
      .skip((query.page-1)*query.limit).limit(query.limit).toArray(),
    reviews().countDocuments(filter,{maxTimeMS:10_000}),
  ]);
  return {data:rows.map(r=>reviewerId===undefined?adminView(r):ownerView(r)),meta:{
    page:query.page,limit:query.limit,total,totalPages:Math.ceil(total/query.limit),
  }};
};
const own = async (id:string,query:OwnerReviewQuery) => privateList(query,(await actor(id,"purchase")).id);
const adminList = (query:AdminReviewQuery) => privateList(query);

// Historical purchase feedback belongs to the seller even after a listing is
// sold or archived; the review does not expose the listing detail. Check the
// same current eligible seller rule as the existing public seller store.
const publicSeller = async (id:string) => {
  try {
    const store=await ListingService.store(id,{q:"",page:1,limit:1,sort:"newest"});
    return store.seller.id;
  } catch(error) {
    if(error instanceof ListingError && error.status===404) throw new ReviewError(404,"Seller not found");
    throw error;
  }
};

// Keep public ratings grounded in the current order/payment evidence even if
// a later refund invalidates an old purchase. Do not expose joined records.
const verifiedPublicPipeline: Document[] = [
  { $lookup: {
    from:"orders",localField:"orderId",foreignField:"_id",
    let:{buyerId:"$reviewerId",sellerId:"$sellerId",listingId:"$listingId"},
    pipeline:[
      {$match:deliveredPaidOrderMatch},
      {$match:{$expr:{$and:[
        {$eq:["$buyerId","$$buyerId"]},{$eq:["$sellerId","$$sellerId"]},{$eq:["$listingId","$$listingId"]},
      ]}}},
      {$project:{_id:1,paymentId:1,buyerId:1,sellerId:1,amountMinor:1,currency:1}},
    ],as:"verifiedOrder",
  }},
  {$unwind:"$verifiedOrder"},
  {$lookup:{
    from:"payments",localField:"verifiedOrder.paymentId",foreignField:"_id",
    let:{orderId:"$verifiedOrder._id",buyerId:"$verifiedOrder.buyerId",sellerId:"$verifiedOrder.sellerId",
      amountMinor:"$verifiedOrder.amountMinor",currency:"$verifiedOrder.currency"},
    pipeline:[
      {$match:verifiedPaymentMatch},
      {$match:{$expr:{$and:[
        {$eq:["$orderId","$$orderId"]},{$eq:["$buyerId","$$buyerId"]},{$eq:["$sellerId","$$sellerId"]},
        {$eq:["$amountMinor","$$amountMinor"]},{$eq:["$currency","$$currency"]},
      ]}}},
      {$project:{_id:1}},
    ],as:"verifiedPayment",
  }},
  {$match:{"verifiedPayment.0":{$exists:true}}},
  {$unset:["verifiedOrder","verifiedPayment"]},
];

const communitySellerGate:Document[]=[
  {$lookup:{from:"user",let:{sellerId:"$sellerId"},pipeline:[
    {$match:{role:"seller",sellerStatus:"approved",sellerSuspended:{$ne:true},isBanned:{$ne:true}}},
    {$match:{$expr:{$eq:[{$toString:"$_id"},"$$sellerId"]}}},
    {$project:{_id:1}},{$limit:1},
  ],as:"eligibleSeller"}},
  {$match:{"eligibleSeller.0":{$exists:true}}},{$unset:"eligibleSeller"},
];
const publicList = async (scope:{sellerId:string;listingId?:ObjectId},query:PublicReviewQuery) => {
  await ensureIndexes();
  const ratingMatch:Document[]=query.rating===undefined?[]:[{$match:{rating:query.rating}}];
  const [result]=await reviews().aggregate<{
    rows:ReviewDocument[]; filtered:{count:number}[]; ratings:{_id:number;count:number}[];
  }>([
    {$match:{...scope,removedAt:null,rating:{$in:[1,2,3,4,5]}}},
    ...verifiedPublicPipeline,
    {$facet:{
      rows:[...ratingMatch,{$sort:{createdAt:-1,_id:-1}},{$skip:(query.page-1)*query.limit},{$limit:query.limit}],
      filtered:[...ratingMatch,{$count:"count"}],
      ratings:[{$group:{_id:"$rating",count:{$sum:1}}}],
    }},
  ],{maxTimeMS:10_000}).toArray();
  const distribution=[1,2,3,4,5].map(rating=>({rating,count:result?.ratings.find(x=>x._id===rating)?.count??0}));
  const totalReviews=distribution.reduce((sum,x)=>sum+x.count,0);
  const weighted=distribution.reduce((sum,x)=>sum+x.rating*x.count,0);
  const total=result?.filtered[0]?.count??0;
  return {
    data:(result?.rows??[]).map(publicView),
    meta:{page:query.page,limit:query.limit,total,totalPages:Math.ceil(total/query.limit)},
    summary:{totalReviews,averageRating:totalReviews?Math.round(weighted/totalReviews*100)/100:null,distribution},
  };
};
const sellerReviews = async(id:string,query:PublicReviewQuery) => publicList({sellerId:await publicSeller(id)},query);
const listingReviews = async(id:string,query:PublicReviewQuery) => {
  const listing=await db().collection<{_id:ObjectId;sellerId:string}>("listings").findOne(
    {_id:new ObjectId(id)},{projection:{sellerId:1}});
  if(!listing) throw new ReviewError(404,"Listing not found");
  return publicList({sellerId:await publicSeller(listing.sellerId),listingId:listing._id},query);
};
// Home feed is optional and bounded. Look at recent visible candidates, then
// recheck seller, delivery and verified payment before exposing review text.
const communityReviews=async(limit:number)=>{
  await ensureIndexes();
  const rows=await reviews().aggregate<ReviewDocument>([
    {$match:{removedAt:null,rating:{$in:[1,2,3,4,5]}}},
    {$sort:{createdAt:-1,_id:-1}},{$limit:100},
    ...communitySellerGate,...verifiedPublicPipeline,{$limit:limit},
  ],{maxTimeMS:5000}).toArray();
  return {data:rows.map(publicView)};
};
export const ReviewService={create,forOrder,own,adminList,adminDetail,remove,sellerReviews,listingReviews,communityReviews};

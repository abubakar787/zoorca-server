import mongoose from "mongoose";
import type { Document } from "mongodb";
import { env } from "../../config/env.js";
import { WishlistService, WishlistError } from "../wishlist/wishlist.service.js";
import { amount,distribution,LISTING_STATES,monthWindow,ORDER_STATES,PAYMENT_STATES,safeInteger,TIME_ZONE } from "./analytics.policy.js";
import type { AnalyticsQuery } from "./analytics.validation.js";

export class AnalyticsError extends Error{
  constructor(public readonly status:number,message:string){super(message);this.name="AnalyticsError";}
}
const db=()=>mongoose.connection.getClient().db(env.DB_NAME);
const currency="BDT" as const;
const options={maxTimeMS:15_000};
type Window=ReturnType<typeof monthWindow>;
type Count={_id:string;count:number};
type MonthCount={_id:string;count:number};
type MonthMoney=MonthCount&{minor:number};
type Metric={status:string;count:number};
const total=(rows:Metric[])=>safeInteger(rows.reduce((sum,row)=>sum+row.count,0));
const countOf=(rows:Metric[],status:string)=>rows.find(x=>x.status===status)?.count??0;
const monthly=(field:string,window:Window,extra:Document[]=[]):Document[]=>[
  ...extra,{$match:{[field]:{$gte:window.start,$lte:window.asOf,$type:"date"}}},
  {$group:{_id:{$dateToString:{date:"$"+field,format:"%Y-%m",timezone:TIME_ZONE}},count:{$sum:1}}},
  {$sort:{_id:1}},
];
const inMonth=(rows:MonthCount[]|undefined,label:string)=>safeInteger(rows?.find(row=>row._id===label)?.count??0);
const moneyInMonth=(rows:MonthMoney[]|undefined,label:string)=>safeInteger(rows?.find(row=>row._id===label)?.minor??0);

// A paid flag alone is not revenue. Require matching verified provider record,
// exact order/attempt/amount/currency/participants and currently paid lifecycle.
const verifyPayment:Document[]=[
  {$lookup:{
    from:"payments",localField:"paymentId",foreignField:"_id",
    let:{oid:"$_id",buyer:"$buyerId",seller:"$sellerId",minor:"$amountMinor"},
    pipeline:[
      {$match:{status:"paid",paidEver:true,currency:"BDT",provider:{$in:["stripe","sslcommerz"]},
        verifiedAt:{$type:"date"},paidAt:{$type:"date"},gatewayPaymentId:{$type:"string",$ne:""}}},
      {$match:{$expr:{$and:[
        {$eq:["$orderId","$$oid"]},{$eq:["$buyerId","$$buyer"]},{$eq:["$sellerId","$$seller"]},{$eq:["$amountMinor","$$minor"]},
      ]}}},{$project:{_id:1,paidAt:1,provider:1}},
    ],as:"verifiedPayment",
  }},
  {$set:{verifiedPaid:{$and:[
    {$eq:["$paymentStatus","paid"]},{$in:["$status",["confirmed","shipped","delivered"]]},{$eq:["$currency","BDT"]},
    {$eq:[{$type:"$paymentId"},"objectId"]},{$eq:["$paymentId","$paymentAttemptId"]},
    {$eq:[{$type:"$paidAt"},"date"]},{$eq:[{$size:"$verifiedPayment"},1]},
    {$let:{vars:{minor:{$cond:[{$isNumber:"$amountMinor"},"$amountMinor",0]}},in:{$and:[
      {$gt:["$$minor",0]},{$lte:["$$minor",Number.MAX_SAFE_INTEGER]},{$eq:["$$minor",{$trunc:"$$minor"}]},
    ]}}},
  ]},captureAt:{$arrayElemAt:["$verifiedPayment.paidAt",0]},captureProvider:{$arrayElemAt:["$verifiedPayment.provider",0]}}},
  {$unset:"verifiedPayment"},
];

type RecentOrder={
  id:string;orderNumber:string;listingId:string;title:string;amountMinor:number;status:string;
  paymentStatus:string;verifiedPaid:boolean;createdAt:Date;
};
type CategorySale={categoryId:string;name:string;count:number;minor:number};
type OrderResult={
  states:Count[];paymentStates:Count[];providerMoney:MonthMoney[];money:{count:number;minor:number;pendingShipments:number}[];
  exceptions:{refundMarkedOrders:number;unverifiedPaidOrders:number}[];
  ordersByMonth:MonthCount[];paidByMonth:MonthMoney[];recent:RecentOrder[];categorySales:CategorySale[];
};
const orders=async(scope:Document,window:Window,includeCategorySales=false)=>{
  const categorySales:Document[]=includeCategorySales?[
    {$match:{verifiedPaid:true,"listingSnapshot.categoryId":{$type:"string"}}},
    {$group:{_id:"$listingSnapshot.categoryId",fallback:{$first:"$listingSnapshot.category"},
      count:{$sum:1},minor:{$sum:"$amountMinor"}}},
    {$sort:{count:-1,minor:-1,_id:1}},{$limit:8},
    {$set:{categoryObjectId:{$convert:{input:"$_id",to:"objectId",onError:null,onNull:null}}}},
    {$lookup:{from:"categories",localField:"categoryObjectId",foreignField:"_id",pipeline:[{$project:{_id:0,name:1}}],as:"category"}},
    {$project:{_id:0,categoryId:"$_id",name:{$ifNull:[{$arrayElemAt:["$category.name",0]},{$ifNull:["$fallback","Historical category"]}]},count:1,minor:1}},
  ]:[{$limit:1},{$match:{_id:{$exists:false}}}];
  const [result]=await db().collection("orders").aggregate<OrderResult>([
    {$match:scope},...verifyPayment,
    {$facet:{
      states:[{$group:{_id:"$status",count:{$sum:1}}}],
      paymentStates:[{$group:{_id:"$paymentStatus",count:{$sum:1}}}],
      providerMoney:[{$match:{verifiedPaid:true}},{$group:{_id:"$captureProvider",count:{$sum:1},minor:{$sum:"$amountMinor"}}}],
      money:[{$match:{verifiedPaid:true}},{$group:{_id:null,count:{$sum:1},minor:{$sum:"$amountMinor"},
        pendingShipments:{$sum:{$cond:[{$eq:["$status","confirmed"]},1,0]}}}}],
      exceptions:[{$group:{_id:null,
        refundMarkedOrders:{$sum:{$cond:[{$or:[{$eq:["$status","refunded"]},{$eq:["$paymentStatus","refunded"]}]},1,0]}},
        unverifiedPaidOrders:{$sum:{$cond:[{$and:[{$eq:["$paymentStatus","paid"]},{$eq:["$verifiedPaid",false]}]},1,0]}},
      }}],
      ordersByMonth:monthly("createdAt",window),
      paidByMonth:[
        {$match:{verifiedPaid:true,captureAt:{$gte:window.start,$lte:window.asOf,$type:"date"}}},
        {$group:{_id:{$dateToString:{date:"$captureAt",format:"%Y-%m",timezone:TIME_ZONE}},count:{$sum:1},minor:{$sum:"$amountMinor"}}},
        {$sort:{_id:1}},
      ],
      recent:[{$sort:{createdAt:-1,_id:-1}},{$limit:5},{$project:{
        _id:0,id:{$toString:"$_id"},orderNumber:1,listingId:{$toString:"$listingId"},
        title:"$listingSnapshot.title",amountMinor:1,status:1,paymentStatus:1,verifiedPaid:1,createdAt:1,
      }}],
      categorySales,
    }},
  ],options).toArray();
  const orderStatusDistribution=distribution(ORDER_STATES,result?.states);
  const money=result?.money[0];
  const paidMinor=safeInteger(money?.minor??0);
  const orderStats={
    totalOrders:total(orderStatusDistribution),
    verifiedPaidOrders:safeInteger(money?.count??0),
    paidAmountMinor:paidMinor,paidAmount:amount(paidMinor),
    pendingShipments:safeInteger(money?.pendingShipments??0),
    refundMarkedOrders:safeInteger(result?.exceptions[0]?.refundMarkedOrders??0),
    unverifiedPaidOrders:safeInteger(result?.exceptions[0]?.unverifiedPaidOrders??0),
  };
  return {
    orderStats,orderStatusDistribution,paymentStatusDistribution:distribution(PAYMENT_STATES,result?.paymentStates),
    paymentMethodBreakdown:["stripe","sslcommerz"].map(provider=>{
      const row=result?.providerMoney.find(r=>r._id===provider);const minor=safeInteger(row?.minor??0);
      return {provider,verifiedPaidOrders:safeInteger(row?.count??0),paidAmountMinor:minor,paidAmount:amount(minor)};
    }),
    monthly:window.labels.map(month=>{
      const minor=moneyInMonth(result?.paidByMonth,month);
      return {month,orders:inMonth(result?.ordersByMonth,month),
        verifiedPaidOrders:inMonth(result?.paidByMonth,month),paidAmountMinor:minor,paidAmount:amount(minor)};
    }),
    recentOrders:(result?.recent??[]).map(r=>({id:r.id,orderNumber:r.orderNumber,listingId:r.listingId,
      title:r.title,amountMinor:safeInteger(r.amountMinor),amount:amount(r.amountMinor),currency,
      status:r.status,paymentStatus:r.paymentStatus,verifiedPaid:r.verifiedPaid,createdAt:r.createdAt})),
    categorySales:(result?.categorySales??[]).map(r=>({categoryId:r.categoryId,name:r.name,
      verifiedPaidOrders:safeInteger(r.count),paidAmountMinor:safeInteger(r.minor),paidAmount:amount(r.minor)})),
  };
};

type ListingResult={states:Count[];created:MonthCount[]};
const listings=async(scope:Document,window:Window)=>{
  const [result]=await db().collection("listings").aggregate<ListingResult>([
    {$match:scope},{$facet:{
      states:[{$group:{_id:{$cond:[{$eq:["$isArchived",true]},"archived","$status"]},count:{$sum:1}}}],
      created:monthly("createdAt",window),
    }},
  ],options).toArray();
  const listingStatusDistribution=distribution(LISTING_STATES,result?.states);
  const listingStats={totalListings:total(listingStatusDistribution),
    activeListings:countOf(listingStatusDistribution,"active"),pendingListings:countOf(listingStatusDistribution,"pending"),
    soldListings:countOf(listingStatusDistribution,"sold"),rejectedListings:countOf(listingStatusDistribution,"rejected"),
    archivedListings:countOf(listingStatusDistribution,"archived")};
  return {listingStats,listingStatusDistribution,listingTrend:result?.created??[]};
};

type UserStats={totalUsers:number;buyers:number;sellers:number;admins:number;bannedUsers:number;
  pendingSellerAccounts:number;approvedSellerAccounts:number;activeApprovedSellers:number;suspendedSellers:number};
const users=async():Promise<UserStats&{totalSellers:number}>=>{
  const role=(value:string)=>({$sum:{$cond:[{$eq:["$role",value]},1,0]}});
  const approved={$and:[{$eq:["$role","seller"]},{$eq:["$sellerStatus","approved"]}]};
  const [row]=await db().collection("user").aggregate<UserStats>([
    {$group:{_id:null,totalUsers:{$sum:1},buyers:role("buyer"),sellers:role("seller"),admins:role("admin"),
      bannedUsers:{$sum:{$cond:[{$eq:["$isBanned",true]},1,0]}},
      pendingSellerAccounts:{$sum:{$cond:[{$and:[{$in:["$role",["buyer","seller"]]},{$eq:["$sellerStatus","pending"]}]},1,0]}},
      approvedSellerAccounts:{$sum:{$cond:[approved,1,0]}},
      activeApprovedSellers:{$sum:{$cond:[{$and:[approved,
        {$ne:[{$ifNull:["$isBanned",false]},true]},{$ne:[{$ifNull:["$sellerSuspended",false]},true]}]},1,0]}},
      suspendedSellers:{$sum:{$cond:[{$and:[{$eq:["$role","seller"]},{$eq:["$sellerSuspended",true]}]},1,0]}},
    }},
    {$project:{_id:0}},
  ],options).toArray();
  const result:UserStats={totalUsers:safeInteger(row?.totalUsers??0),buyers:safeInteger(row?.buyers??0),
    sellers:safeInteger(row?.sellers??0),admins:safeInteger(row?.admins??0),bannedUsers:safeInteger(row?.bannedUsers??0),
    pendingSellerAccounts:safeInteger(row?.pendingSellerAccounts??0),approvedSellerAccounts:safeInteger(row?.approvedSellerAccounts??0),
    activeApprovedSellers:safeInteger(row?.activeApprovedSellers??0),suspendedSellers:safeInteger(row?.suspendedSellers??0)};
  return {...result,totalSellers:safeInteger(result.pendingSellerAccounts+result.approvedSellerAccounts)};
};

const applications=async(window:Window)=>{
  const [result]=await db().collection("sellerApplications").aggregate<{
    states:Count[];submitted:MonthCount[];approved:MonthCount[];rejected:MonthCount[];
  }>([
    {$facet:{
      states:[{$group:{_id:"$status",count:{$sum:1}}}],
      submitted:monthly("createdAt",window),
      approved:monthly("reviewedAt",window,[{$match:{status:"approved"}}]),
      rejected:monthly("reviewedAt",window,[{$match:{status:"rejected"}}]),
    }},
  ],options).toArray();
  const applicationStatusDistribution=distribution(["pending","approved","rejected","other"],result?.states);
  return {applicationStats:{totalApplications:total(applicationStatusDistribution),
    pendingApplications:countOf(applicationStatusDistribution,"pending"),
    approvedApplications:countOf(applicationStatusDistribution,"approved"),
    rejectedApplications:countOf(applicationStatusDistribution,"rejected")},
    applicationStatusDistribution,submitted:result?.submitted??[],approved:result?.approved??[],rejected:result?.rejected??[]};
};

const popularCategories=async()=>{
  // Same currently public eligibility criteria used by public ListingService.
  const rows=await db().collection("listings").aggregate<{categoryId:string;name:string;listingCount:number;views:number}>([
    {$match:{status:"active",isArchived:false,reservedOrderId:null}},
    {$lookup:{from:"categories",localField:"categoryId",foreignField:"_id",
      pipeline:[{$match:{isActive:true}},{$project:{name:1}}],as:"category"}},
    {$unwind:"$category"},
    {$lookup:{from:"user",let:{sellerId:"$sellerId"},pipeline:[
      {$match:{role:"seller",sellerStatus:"approved",sellerSuspended:{$ne:true},isBanned:{$ne:true},
        $expr:{$eq:[{$toString:"$_id"},"$$sellerId"]}}},
      {$project:{_id:1}},
    ],as:"seller"}},
    {$match:{"seller.0":{$exists:true}}},
    {$group:{_id:"$category._id",name:{$first:"$category.name"},listingCount:{$sum:1},views:{$sum:"$views"}}},
    {$sort:{views:-1,listingCount:-1,_id:1}},{$limit:8},
    {$project:{_id:0,categoryId:{$toString:"$_id"},name:1,listingCount:1,views:1}},
  ],options).toArray();
  return rows.map(r=>({categoryId:r.categoryId,name:r.name,listingCount:safeInteger(r.listingCount),views:safeInteger(r.views)}));
};
const recentReviews=async(id:string)=>{
  const rows=await db().collection("reviews").aggregate<{
    id:string;orderId:string;listingId:string;rating:number;comment:string;removedAt:Date|null;createdAt:Date;
  }>([
    {$match:{reviewerId:id}},{$sort:{createdAt:-1,_id:-1}},{$limit:5},
    {$project:{_id:0,id:{$toString:"$_id"},orderId:{$toString:"$orderId"},listingId:{$toString:"$listingId"},
      rating:1,comment:1,removedAt:1,createdAt:1}},
  ],options).toArray();
  return rows.map(r=>({id:r.id,orderId:r.orderId,listingId:r.listingId,rating:r.rating,
    comment:r.comment,isRemoved:r.removedAt!=null,createdAt:r.createdAt}));
};
const header=(window:Window)=>({currency,timeZone:TIME_ZONE,asOf:window.asOf,months:window.labels.length,
  dataMode:env.NODE_ENV==="development"?"development":"configured_database",
  salesBasis:"currently_verified_paid_gmv",partialRefundsSupported:false});
const user=async(id:string,query:AnalyticsQuery)=>{
  const window=monthWindow(new Date(),query.months);
  try{
    const [o,w,r]=await Promise.all([orders({buyerId:id},window),WishlistService.count(id),recentReviews(id)]);
    const {paidAmount,paidAmountMinor,totalOrders,verifiedPaidOrders,refundMarkedOrders,unverifiedPaidOrders}=o.orderStats;
    return {...header(window),summary:{totalOrders,totalSpentMinor:paidAmountMinor,totalSpent:paidAmount,verifiedPaidOrders,
      refundMarkedOrders,unverifiedPaidOrders,wishlistCount:w.count},
      orderStatusDistribution:o.orderStatusDistribution,paymentStatusDistribution:o.paymentStatusDistribution,monthly:o.monthly,recentOrders:o.recentOrders,recentReviews:r};
  }catch(error){if(error instanceof WishlistError)throw new AnalyticsError(error.status,error.message);throw error;}
};
const seller=async(id:string,query:AnalyticsQuery)=>{
  const window=monthWindow(new Date(),query.months);
  const [o,l]=await Promise.all([orders({sellerId:id},window),listings({sellerId:id},window)]);
  return {...header(window),summary:{...l.listingStats,...o.orderStats,totalSalesAmountMinor:o.orderStats.paidAmountMinor,
      totalSalesAmount:o.orderStats.paidAmount},
    orderStatusDistribution:o.orderStatusDistribution,paymentStatusDistribution:o.paymentStatusDistribution,listingStatusDistribution:l.listingStatusDistribution,
    paymentMethodBreakdown:o.paymentMethodBreakdown,
    monthly:o.monthly.map(r=>({...r,newListings:inMonth(l.listingTrend,r.month)})),recentOrders:o.recentOrders};
};
const admin=async(query:AnalyticsQuery)=>{
  const window=monthWindow(new Date(),query.months);
  const [o,l,u,a,p]=await Promise.all([orders({},window,true),listings({},window),users(),applications(window),popularCategories()]);
  return {...header(window),summary:{...u,...l.listingStats,...o.orderStats,...a.applicationStats,
      totalSalesAmountMinor:o.orderStats.paidAmountMinor,totalSalesAmount:o.orderStats.paidAmount},
    orderStatusDistribution:o.orderStatusDistribution,paymentStatusDistribution:o.paymentStatusDistribution,listingStatusDistribution:l.listingStatusDistribution,
    paymentMethodBreakdown:o.paymentMethodBreakdown,
    applicationStatusDistribution:a.applicationStatusDistribution,
    monthly:o.monthly.map(r=>({...r,newListings:inMonth(l.listingTrend,r.month),
      sellerApplications:inMonth(a.submitted,r.month),approvedApplications:inMonth(a.approved,r.month),
      rejectedApplications:inMonth(a.rejected,r.month)})),
    popularCategories:p,categorySales:o.categorySales,recentOrders:o.recentOrders};
};
export const AnalyticsService={user,seller,admin};

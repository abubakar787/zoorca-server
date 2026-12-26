import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import type { Document, Filter } from "mongodb";
import { env } from "../../config/env.js";
import { notificationTypes } from "./notification.validation.js";
import type { NotificationQuery, NotificationType } from "./notification.validation.js";

interface NotificationDocument {
  _id: ObjectId;
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  resourceType: "sellerApplication" | "listing" | "order" | "user";
  resourceId: string;
  readAt: Date | null;
  dedupeKey?: string;
  createdAt: Date;
}
export class NotificationError extends Error {
  constructor(public readonly status: number,message: string){
    super(message);this.name="NotificationError";
  }
}
const db=()=>mongoose.connection.getClient().db(env.DB_NAME);
const notifications=()=>db().collection<NotificationDocument>("notifications");
const scope=(userId:string):Filter<NotificationDocument>=>({
  userId,type:{$in:[...notificationTypes]},
});
let indexes:Promise<void>|undefined;
const ensureIndexes=async()=>{
  if(!indexes){
    indexes=(async()=>{
      // Exactly the same producer-side index as seller application module.
      await notifications().createIndex({dedupeKey:1},{
        name:"notification_dedupe",unique:true,partialFilterExpression:{dedupeKey:{$type:"string"}},
      });
      await notifications().createIndex({userId:1,createdAt:-1,_id:-1},{name:"notification_owner_recent"});
      await notifications().createIndex({userId:1,readAt:1,createdAt:-1,_id:-1},{name:"notification_owner_read_recent"});
    })();
  }
  try{await indexes;}catch(error){indexes=undefined;throw error;}
};

// Only known static business-event text is exposed; do not pass through
// arbitrary stored fields, provider response, auth IDs, or dedupe keys.
const copyOf=(n:NotificationDocument):{title:string;message:string;resourceType:NotificationDocument["resourceType"]}=>{
  switch(n.type){
    case "seller_application":
      if(n.title==="Seller verification available") return {
        title:"Seller verification available",message:"An administrator enabled your pending seller role. Complete your verification application before selling.",resourceType:"sellerApplication",
      };
      if(n.title==="Seller application approved") return {
        title:"Seller application approved",message:"Your seller application was approved. Please sign in again to access seller features.",resourceType:"sellerApplication",
      };
      if(n.title==="Seller application rejected") return {
        title:"Seller application rejected",message:"Your seller application was rejected. Review your application status before reapplying.",resourceType:"sellerApplication",
      };
      return {title:"Seller application updated",message:"Review your application status for details.",resourceType:"sellerApplication"};
    case "listing_moderation":
      for(const decision of ["approved","rejected","archived"]){
        if(n.title==="Listing "+decision)return {
          title:"Listing "+decision,message:"Your product listing has been "+decision+". Review your listing for details.",resourceType:"listing",
        };
      }
      return {title:"Listing updated",message:"Review your listing for details.",resourceType:"listing"};
    case "payment_success":
      return {title:"Payment confirmed",message:"Your order payment is verified.",resourceType:"order"};
    case "paid_order_received":
      return {title:"New paid order",message:"You received a verified paid order.",resourceType:"order"};
    case "order_shipped":
      return {title:"Order shipped",message:"Your order has been shipped.",resourceType:"order"};
    case "order_delivered":
      return {title:"Order delivered",message:"Your buyer confirmed delivery.",resourceType:"order"};
  }
};
const view=(n:NotificationDocument)=>{
  const copy=copyOf(n);
  const resourceId=typeof n.resourceId==="string" && /^[a-fA-F0-9]{24}$/.test(n.resourceId)
    && n.resourceType===copy.resourceType ? n.resourceId.toLowerCase() : null;
  return {id:n._id.toHexString(),type:n.type,...copy,resourceId,
    isRead:n.readAt!=null,readAt:n.readAt??null,createdAt:n.createdAt};
};
const projection={_id:1,type:1,title:1,resourceType:1,resourceId:1,readAt:1,createdAt:1} as const;

type CountRow={count:number};
const list=async(userId:string,query:NotificationQuery)=>{
  await ensureIndexes();
  const selected:Filter<NotificationDocument>={};
  if(query.status==="unread") selected.readAt=null;
  if(query.status==="read") selected.readAt={$ne:null};
  if(query.type) selected.type=query.type;
  const filterRows:Document[]=Object.keys(selected).length?[{$match:selected}]:[];
  const [result]=await notifications().aggregate<{
    rows:NotificationDocument[];total:CountRow[];unread:CountRow[];
  }>([
    {$match:scope(userId)},
    {$facet:{
      rows:[...filterRows,{$sort:{createdAt:-1,_id:-1}},{$skip:(query.page-1)*query.limit},
        {$limit:query.limit},{$project:projection}],
      total:[...filterRows,{$count:"count"}],
      unread:[{$match:{readAt:null}},{$count:"count"}],
    }},
  ],{maxTimeMS:10_000}).toArray();
  const total=result?.total[0]?.count??0;
  return {data:(result?.rows??[]).map(view),meta:{page:query.page,limit:query.limit,
    total,totalPages:Math.ceil(total/query.limit),unreadCount:result?.unread[0]?.count??0}};
};
const count=async(userId:string)=>{
  await ensureIndexes();
  const unreadCount=await notifications().countDocuments({...scope(userId),readAt:null},{maxTimeMS:10_000});
  return {unreadCount};
};
const read=async(userId:string,id:string)=>{
  await ensureIndexes();
  const owned={...scope(userId),_id:new ObjectId(id)};
  const changed=await notifications().findOneAndUpdate({...owned,readAt:null},{$set:{readAt:new Date()}},
    {returnDocument:"after",includeResultMetadata:false,projection});
  if(changed)return {data:view(changed),changed:true};
  // Already read is a successful no-op, but missing/foreign stays 404.
  const existing=await notifications().findOne(owned,{projection});
  if(!existing)throw new NotificationError(404,"Notification not found");
  return {data:view(existing),changed:false};
};
const readAll=async(userId:string)=>{
  await ensureIndexes();
  // No write touches another user, already-read records, or unknown event types.
  const updated=await notifications().updateMany({...scope(userId),readAt:null},{$set:{readAt:new Date()}});
  return {updatedCount:updated.modifiedCount};
};
export const NotificationService={list,count,read,readAll};

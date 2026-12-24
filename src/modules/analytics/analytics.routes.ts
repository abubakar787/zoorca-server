import { Router } from "express";
import type { Request,RequestHandler,Response } from "express";
import type { AuthenticatedUser } from "../../types/auth.js";
import { authorize,requireApprovedSeller } from "../../middlewares/authorize.js";
import { AnalyticsError,AnalyticsService as Service } from "./analytics.service.js";
import { analyticsQuery } from "./analytics.validation.js";

const actor=(res:Response)=>(res.locals.authUser as AuthenticatedUser).id;
const query=(req:Request)=>{
  const parsed=analyticsQuery.safeParse(req.query);
  if(!parsed.success)throw new AnalyticsError(400,"Invalid analytics request");
  return parsed.data;
};
const run=(work:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{
  try{await work(req,res);}
  catch(error){
    if(error instanceof AnalyticsError){res.status(error.status).json({success:false,message:error.message});return;}
    console.error("Analytics request failed",{name:error instanceof Error?error.name:"UnknownError"});
    res.status(500).json({success:false,message:"Analytics request failed"});
  }
};
export const createAnalyticsRoutes=(authenticate:RequestHandler)=>{
  const router=Router();
  router.use((_req,res,next)=>{res.setHeader("Cache-Control","private, no-store");next();});
  router.use(authenticate);
  router.get("/user",authorize("buyer","seller"),run(async(req,res)=>{
    res.json({success:true,data:await Service.user(actor(res),query(req))});
  }));
  router.get("/seller",authorize("seller"),requireApprovedSeller,run(async(req,res)=>{
    res.json({success:true,data:await Service.seller(actor(res),query(req))});
  }));
  router.get("/admin",authorize("admin"),run(async(req,res)=>{
    res.json({success:true,data:await Service.admin(query(req))});
  }));
  return router;
};

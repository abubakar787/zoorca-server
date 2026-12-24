import { Router } from "express";
import type { Request,Response,RequestHandler } from "express";
import { z } from "zod";
import type { AuthenticatedUser } from "../../types/auth.js";
import { authorize } from "../../middlewares/authorize.js";
import { NotificationError,NotificationService as Service } from "./notification.service.js";
import { noFields,notificationId,notificationQuery } from "./notification.validation.js";

const actor=(res:Response)=>(res.locals.authUser as AuthenticatedUser).id;
const parse=<T>(schema:z.ZodType<T>,value:unknown):T=>{
  const parsed=schema.safeParse(value);
  if(!parsed.success)throw new NotificationError(400,"Invalid notification request");
  return parsed.data;
};
const run=(handler:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{
  try{await handler(req,res);}
  catch(error){
    if(error instanceof NotificationError){
      res.status(error.status).json({success:false,message:error.message});return;
    }
    console.error("Notification request failed",{name:error instanceof Error?error.name:"UnknownError"});
    res.status(500).json({success:false,message:"Notification request failed"});
  }
};
const emptyMutation=(req:Request)=>{
  parse(noFields,req.query);
  parse(noFields,req.body===undefined?{}:req.body);
};
export const createNotificationRoutes=(authenticate:RequestHandler)=>{
  const router=Router();
  router.use((_req,res,next)=>{res.setHeader("Cache-Control","private, no-store");next();});
  router.use(authenticate,authorize("buyer","seller","admin"));
  router.get("/",run(async(req,res)=>{
    res.json({success:true,...await Service.list(actor(res),parse(notificationQuery,req.query))});
  }));
  router.get("/count",run(async(req,res)=>{
    parse(noFields,req.query);
    res.json({success:true,data:await Service.count(actor(res))});
  }));
  router.patch("/read-all",run(async(req,res)=>{
    emptyMutation(req);
    res.json({success:true,data:await Service.readAll(actor(res))});
  }));
  router.patch("/:id/read",run(async(req,res)=>{
    emptyMutation(req);
    res.json({success:true,...await Service.read(actor(res),parse(notificationId,req.params.id))});
  }));
  return router;
};

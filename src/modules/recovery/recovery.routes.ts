import {Router,type Request,type Response,type RequestHandler} from "express";
import {z} from "zod";
import {authorize} from "../../middlewares/authorize.js";
import type {AuthenticatedUser} from "../../types/auth.js";
import {RecoveryError,record,mine,setConsent,list,prepare,followup} from "./recovery.service.js";
import {activitySchema,consentSchema,empty,followupSchema,listingIdSchema,recoveryQuery} from "./recovery.validation.js";
const actor=(res:Response)=>(res.locals.authUser as AuthenticatedUser).id;
const parse=<T>(schema:z.ZodType<T>,value:unknown):T=>{
  const result=schema.safeParse(value);
  if(!result.success)throw new RecoveryError(400,"Invalid activity request");
  return result.data;
};
const run=(handler:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{
  try{await handler(req,res);}catch(e){
    if(e instanceof RecoveryError){res.status(e.status).json({success:false,message:e.message});return;}
    console.error("Recovery request failed",{name:e instanceof Error?e.name:"UnknownError"});
    res.status(500).json({success:false,message:"Activity service unavailable"});
  }
};
const noCache:RequestHandler=(_req,res,next)=>{res.setHeader("Cache-Control","private, no-store");next();};
export const createRecoveryRoutes=(authenticate:RequestHandler)=>{
  const r=Router();r.use(noCache,authenticate,authorize("buyer","seller"));
  r.post("/events",run(async(req,res)=>{parse(empty,req.query);await record(actor(res),parse(activitySchema,req.body));res.json({success:true});}));
  r.get("/me",run(async(req,res)=>{parse(empty,req.query);res.json({success:true,data:await mine(actor(res))});}));
  r.put("/consent/:id",run(async(req,res)=>{parse(empty,req.query);await setConsent(actor(res),parse(listingIdSchema,req.params.id),parse(consentSchema,req.body).channel);res.json({success:true});}));
  return r;
};
export const createAdminRecoveryRoutes=(authenticate:RequestHandler)=>{
  const r=Router();r.use(noCache,authenticate,authorize("admin"));
  r.get("/",run(async(req,res)=>{res.json({success:true,...await list(parse(recoveryQuery,req.query))});}));
  r.get("/summary",run(async(req,res)=>{parse(empty,req.query);const result=await list({page:1,limit:1});res.json({success:true,data:result.summary});}));
  r.post("/:id/prepare",run(async(req,res)=>{parse(empty,req.query);parse(empty,req.body);res.json({success:true,data:await prepare(actor(res),parse(listingIdSchema,req.params.id))});}));
  r.patch("/:id/follow-up",run(async(req,res)=>{parse(empty,req.query);const input=parse(followupSchema,req.body);await followup(actor(res),parse(listingIdSchema,req.params.id),input.outcome,input.note);res.json({success:true});}));
  return r;
};

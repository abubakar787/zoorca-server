import { Router } from "express";
import type { Request, Response, RequestHandler } from "express";
import { z } from "zod";
import { authorize } from "../../middlewares/authorize.js";
import type { AuthenticatedUser } from "../../types/auth.js";
import { ReviewError, ReviewService as Service } from "./review.service.js";
import { reviewId,sellerId,createReviewSchema,removeReviewSchema,publicReviewQuery,ownerReviewQuery,adminReviewQuery } from "./review.validation.js";

const actor=(res:Response)=>(res.locals.authUser as AuthenticatedUser).id;
const parse = <T>(
  schema: z.ZodType<T>,
  value: unknown
): T => {
  const result = schema.safeParse(value);

  if (!result.success) {
    console.warn(
      "REVIEW VALIDATION ERROR:",
      result.error.issues.map(issue => ({
        field: issue.path.map(String).join(".") || "(root)",
        code: issue.code
      }))
    );

    throw new ReviewError(400, "Invalid review request");
  }

  return result.data;
};
const noCache:RequestHandler=(_req,res,next)=>{res.setHeader("Cache-Control","no-store");next();};
const run=(handler:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{
  try{await handler(req,res);}
  catch(error){
    if(error instanceof ReviewError){res.status(error.status).json({success:false,message:error.message});return;}
    console.error("Review request failed",{name:error instanceof Error?error.name:"UnknownError"});
    res.status(500).json({success:false,message:"Review request failed"});
  }
};
export const createReviewRoutes=(authenticate:RequestHandler)=>{
  const router=Router();
  const purchaser=authorize("buyer","seller");
  router.use(noCache);
  router.get("/community",run(async(req,res)=>{
    res.json({success:true,...await Service.communityReviews(parse(z.strictObject({limit:z.coerce.number().int().min(1).max(6).default(3)}),req.query).limit)});
  }));
  router.get("/listings/:listingId",run(async(req,res)=>{
    res.json({success:true,...await Service.listingReviews(parse(reviewId,req.params.listingId),parse(publicReviewQuery,req.query))});
  }));
  router.get("/me",authenticate,purchaser,run(async(req,res)=>{
    res.json({success:true,...await Service.own(actor(res),parse(ownerReviewQuery,req.query))});
  }));
  router.get("/order/:orderId",authenticate,purchaser,run(async(req,res)=>{
    parse(z.strictObject({}),req.query);
    res.json({success:true,data:await Service.forOrder(actor(res),parse(reviewId,req.params.orderId))});
  }));
  router.post("/",authenticate,purchaser,run(async(req,res)=>{
    parse(z.strictObject({}),req.query);
    res.status(201).json({success:true,data:await Service.create(actor(res),parse(createReviewSchema,req.body))});
  }));
  return router;
};
export const createPublicSellerReviewRoutes=()=>{
  const router=Router();
  router.use(noCache);
  router.get("/:sellerId/reviews",run(async(req,res)=>{
    res.json({success:true,...await Service.sellerReviews(parse(sellerId,req.params.sellerId),parse(publicReviewQuery,req.query))});
  }));
  return router;
};
export const createAdminReviewRoutes=(authenticate:RequestHandler)=>{
  const router=Router();
  router.use(noCache,authenticate,authorize("admin"));
  router.get("/",run(async(req,res)=>{
    res.json({success:true,...await Service.adminList(parse(adminReviewQuery,req.query))});
  }));
  router.get("/:id",run(async(req,res)=>{
    res.json({success:true,data:await Service.adminDetail(parse(reviewId,req.params.id))});
  }));
  router.delete("/:id",run(async(req,res)=>{
    parse(z.strictObject({}),req.query);
    const {reason}=parse(removeReviewSchema,req.body);
    res.json({success:true,...await Service.remove(actor(res),parse(reviewId,req.params.id),reason)});
  }));
  return router;
};

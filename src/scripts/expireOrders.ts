import "dotenv/config";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { OrderService } from "../modules/orders/order.service.js";

async function main() {
  try {
    if (env.NODE_ENV !== "development" || env.DB_NAME !== "zoorca_dev") {
      throw new Error("Maintenance script is limited to the development database");
    }
    await connectDB();
    const result = await OrderService.expireDue(100);
    console.log("Expired reservation maintenance:", result);
  } catch (error) {
    console.error("Reservation maintenance failed:", error instanceof Error ? error.name : "UnknownError");
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
void main();

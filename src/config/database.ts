import mongoose from "mongoose";
import { env } from "./env.js";

export const connectDB = async (): Promise<void> => {
  await mongoose.connect(env.MONGODB_URI, {
    dbName: env.DB_NAME,
  });

  console.log(`MongoDB connected: ${mongoose.connection.name}`);
};

export const isDatabaseConnected = (): boolean => {
  return mongoose.connection.readyState === 1;
};
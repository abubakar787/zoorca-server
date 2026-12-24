import mongoose from "mongoose";
import { env } from "./env.js";

export const connectDB = async (): Promise<void> => {
  await mongoose.connect(env.MONGODB_URI, {
    dbName: env.DB_NAME,
    ...(process.env.VERCEL === "1" ? { maxPoolSize: 5, minPoolSize: 0, serverSelectionTimeoutMS: 10_000 } : {}),
  });

  console.log(`MongoDB connected: ${mongoose.connection.name}`);
};

export const isDatabaseConnected = (): boolean => {
  return mongoose.connection.readyState === 1;
};
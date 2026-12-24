import { getRuntimeApp } from "./app.js";
import { env } from "./config/env.js";

const startServer = async (): Promise<void> => {
  try {
    const app = await getRuntimeApp();
    app.listen(env.PORT, () => {
      console.log(`Zoorca server is running at http://localhost:${env.PORT}`);
      console.log("Better Auth initialized successfully");
    });
  } catch (error) {
    console.error("Server startup failed:", error instanceof Error ? error.name : "Unknown error");
    process.exit(1);
  }
};
void startServer();

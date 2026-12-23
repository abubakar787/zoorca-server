import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { connectDB } from "./config/database.js";
import { createAuth } from "./lib/auth.js";

const startServer = async (): Promise<void> => {
  try {
    // Step 1: Connect database
    await connectDB();

    // Step 2: Initialize authentication
    const auth = createAuth();

    // Step 3: Create Express app
    const app = createApp(auth);

    // Step 4: Start server
    app.listen(env.PORT, () => {
      console.log(
        `Zoorca server is running at http://localhost:${env.PORT}`
      );

      console.log("Better Auth initialized successfully");
    });
  } catch (error) {
    console.error(
      "Server startup failed:",
      error instanceof Error ? error.name : "Unknown error"
    );

    process.exit(1);
  }
};

startServer();
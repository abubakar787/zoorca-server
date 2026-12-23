import app from "./app.js";
import { env } from "./config/env.js";
import { connectDB } from "./config/database.js";

const startServer = async (): Promise<void> => {
  try {
    await connectDB();

    app.listen(env.PORT, () => {
      console.log(
        `Zoorca server is running at http://localhost:${env.PORT}`
      );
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
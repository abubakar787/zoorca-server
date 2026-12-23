import app from "./app.js";
import { env } from "./config/env.js";

app.listen(env.PORT, () => {
  console.log(
    `Zoorca server is running at http://localhost:${env.PORT}`
  );
});
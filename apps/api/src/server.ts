import { app } from "./app.ts";

app.listen(3000, "127.0.0.1", () => {
  console.log("EventRelay API listening on http://127.0.0.1:3000");
});

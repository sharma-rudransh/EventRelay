import { app } from "./app.ts";

app.listen(
  4000,
  process.env.EVENTRELAY_COMPOSE === "1" ? "0.0.0.0" : "127.0.0.1",
  () => {
    console.log("EventRelay mock receiver listening on http://127.0.0.1:4000");
  },
);

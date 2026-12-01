import express from "express";

export const app = express();
app.disable("x-powered-by");

app.get("/health", (_req, res) => {
  res.set("Cache-Control", "no-store").json({ status: "ok" });
});

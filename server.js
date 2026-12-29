import "dotenv/config";
import express from "express";
import cors from "cors";
import { v2 as cloudinary } from "cloudinary";

import imageRoutes from "./routes/images.js";

const app = express();

// MIDDLEWARE
app.use(
  cors({
    origin: [
      "http://localhost:5173",
      "http://localhost:5174",
      "https://rcmblossom.com",
      "https://www.rcmblossom.com",
    ],
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.use(express.json());

// CLOUDINARY CONFIG
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// CLOUDINARY CONFIG CHECK
console.log("\n=================================");
console.log("☁️ CLOUDINARY CONFIG");
console.log("=================================");
console.log("Cloud name:", process.env.CLOUDINARY_CLOUD_NAME);
console.log(
  "API key:",
  process.env.CLOUDINARY_API_KEY ? "Loaded ✅" : "Missing ❌"
);
console.log(
  "API secret:",
  process.env.CLOUDINARY_API_SECRET ? "Loaded ✅" : "Missing ❌"
);

// ROUTES
app.use("/api/images", imageRoutes);
app.use("/api/gallery", imageRoutes);

// HOME
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Rotary Gallery Backend Running 🚀",
  });
});

// HEALTH (for keep-alive ping & uptime checks)
const handleHealth = (req, res) => {
  res.json({
    success: true,
    server: "running",
    cloudinary: process.env.CLOUDINARY_CLOUD_NAME
      ? "configured"
      : "not configured",
    timestamp: new Date().toISOString(),
  });
};

app.get("/health", handleHealth);
app.get("/api/health", handleHealth);

// 404
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

// GLOBAL ERROR HANDLER
app.use((err, req, res, next) => {
  console.error("Unhandled Server Error:", err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal server error",
  });
});

// SERVER (Run app.listen only in local development, not on Vercel)
if (!process.env.VERCEL && process.env.NODE_ENV !== "production") {
  const PORT = process.env.PORT || 5000;

  app.listen(PORT, () => {
    console.log("\n=================================");
    console.log(`🚀 Server running: http://localhost:${PORT}`);
    console.log(`📸 Image API: http://localhost:${PORT}/api/images`);
    console.log(`🖼️ Gallery API: http://localhost:${PORT}/api/gallery`);
    console.log("=================================\n");
  });
}

// Export Express app for Vercel Serverless
export default app;
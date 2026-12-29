import express from "express";
import { v2 as cloudinary } from "cloudinary";
import multer from "multer";
import supabase from "../config/supabase.js";

const router = express.Router();

// Use memory storage for Vercel serverless (no local uploads/ folder needed)
const upload = multer({ storage: multer.memoryStorage() });

// Root folder in Cloudinary that the admin can upload into
const ROOT_FOLDER = "Rotary";

// Short-lived in-memory cache for folder tree (supports ?refresh=true)
let folderCache = {
  data: null,
  expiresAt: 0,
};
const FOLDER_CACHE_TTL_MS = 60 * 1000;

function invalidateFolderCache() {
  folderCache = { data: null, expiresAt: 0 };
}

function formatEventDateString(rawDate) {
  if (!rawDate) return null;
  const isoDate = String(rawDate).slice(0, 10);
  const parsed = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

// Helper: Buffer-a direct-a Cloudinary-ku upload panna (Vercel safe)
function uploadBufferToCloudinary(buffer, folder) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: "image" },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    stream.end(buffer);
  });
}

// ======================================================
// FOLDER FETCHING (dynamic + recursive + paginated)
// ======================================================

async function fetchDirectSubFolders(parentPath) {
  let folders = [];
  let nextCursor;

  do {
    const result = await cloudinary.api.sub_folders(parentPath, {
      max_results: 500,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    });

    folders = folders.concat(result.folders || []);
    nextCursor = result.next_cursor;
  } while (nextCursor);

  return folders;
}

// Walks the whole tree under parentPath. Sibling branches load in parallel.
async function getAllSubFolders(parentPath) {
  const direct = await fetchDirectSubFolders(parentPath);

  const nested = await Promise.all(
    direct.map((folder) => getAllSubFolders(folder.path))
  );

  return direct.concat(...nested);
}

// Helper: Folder path-la irunthu Category, Year, Event Date, Event Name dynamic-a pirikka
function parseFolderMetadata(folder, overrides = {}) {
  const pathParts = folder.split("/").filter(Boolean);
  const category =
    overrides.category || (pathParts.length > 2 ? pathParts[2] : "Events");

  const yearMatch = folder.match(/(?:20\d{2})/);
  const year = overrides.year
    ? Number(overrides.year)
    : Number(yearMatch ? yearMatch[0] : new Date().getFullYear());

  const rawFolderName = pathParts[pathParts.length - 1] || "General Event";

  let event_date = overrides.event_date || null;
  if (!event_date) {
    let parsedDate = new Date().toISOString().split("T")[0];
    const dateMatch = rawFolderName.match(
      /(\d{1,2})(?:-\d{1,2})?[,\s-]+([a-zA-Z]{3})[,\s-]+(20\d{2})/
    );
    if (dateMatch) {
      const day = dateMatch[1].padStart(2, "0");
      const monthStr = dateMatch[2].toLowerCase();
      const yr = dateMatch[3];
      const months = {
        jan: "01",
        feb: "02",
        mar: "03",
        apr: "04",
        may: "05",
        jun: "06",
        jul: "07",
        aug: "08",
        sep: "09",
        oct: "10",
        nov: "11",
        dec: "12",
      };
      const month = months[monthStr] || "01";
      parsedDate = `${yr}-${month}-${day}`;
    } else {
      const isoMatch = rawFolderName.match(/(20\d{2})-(\d{2})-(\d{2})/);
      if (isoMatch) {
        parsedDate = isoMatch[0];
      }
    }
    event_date = parsedDate;
  }

  let event_name = overrides.event_name || null;
  if (!event_name) {
    const splitByDelimiter = rawFolderName.match(
      /^\d{1,2}(?:-\d{1,2})?-[a-zA-Z]{3}-20\d{2}(?:\(\d+\))?[_\-\s]+(.+)$/
    );
    if (splitByDelimiter && splitByDelimiter[1]) {
      event_name = splitByDelimiter[1].trim();
    } else {
      event_name = rawFolderName
        .replace(/\(\d+\)/g, "")
        .replace(/[-_]/g, " ")
        .replace(/\b\w/g, (l) => l.toUpperCase());
    }
  }

  return { category, year, event_date, event_name };
}

// ======================================================
// GET /folders
// ======================================================
router.get("/folders", async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === "true";
    const now = Date.now();

    if (!forceRefresh && folderCache.data && folderCache.expiresAt > now) {
      return res.status(200).json({
        success: true,
        cached: true,
        count: folderCache.data.length,
        folders: folderCache.data,
      });
    }

    const subFolders = await getAllSubFolders(ROOT_FOLDER);
    const folders = subFolders.map((f) => ({ name: f.name, path: f.path }));

    folderCache = {
      data: folders,
      expiresAt: now + FOLDER_CACHE_TTL_MS,
    };

    return res.status(200).json({
      success: true,
      cached: false,
      count: folders.length,
      folders,
    });
  } catch (err) {
    console.error("❌ IMAGES FOLDER FETCH ERROR:", err);
    return res.status(500).json({
      success: false,
      message: err?.error?.message || err.message || "Failed to fetch folders",
    });
  }
});

// ======================================================
// GET /grouped?baseFolder=...
// ======================================================
router.get("/grouped", async (req, res) => {
  try {
    const baseFolder = req.query.baseFolder;
    if (!baseFolder) {
      return res.status(400).json({
        success: false,
        message: "baseFolder is required",
      });
    }

    const decodedBase = decodeURIComponent(baseFolder);

    const { data, error } = await supabase
      .from("gallery_images")
      .select(
        "id, folder, event_date, event_name, cloudinary_public_id, image_url, width, height, created_at"
      )
      .ilike("folder", `${decodedBase}%`)
      .order("event_date", { ascending: false })
      .order("created_at", { ascending: true });

    if (error) throw error;

    const groupsMap = new Map();

    for (const row of data || []) {
      const folderPath = row.folder || decodedBase;
      if (!groupsMap.has(folderPath)) {
        const subName = folderPath.split("/").pop() || "";
        const formattedDate = formatEventDateString(row.event_date) || subName;

        groupsMap.set(folderPath, {
          folder: subName,
          fullFolder: folderPath,
          rawEventDate: row.event_date
            ? String(row.event_date).slice(0, 10)
            : "1970-01-01",
          date: formattedDate,
          eventName: row.event_name || subName,
          images: [],
        });
      }

      groupsMap.get(folderPath).images.push({
        id: row.id,
        public_id: row.cloudinary_public_id,
        url: row.image_url,
        width: row.width,
        height: row.height,
        created_at: row.created_at,
      });
    }

    const groups = Array.from(groupsMap.values()).sort((a, b) =>
      b.rawEventDate.localeCompare(a.rawEventDate)
    );

    return res.json({
      success: true,
      groups,
    });
  } catch (error) {
    console.error("❌ IMAGES GROUPED FETCH ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================================
// GET /?folder=...
// ======================================================
router.get("/", async (req, res) => {
  try {
    const folder = req.query.folder;

    if (!folder) {
      return res.status(400).json({
        success: false,
        message: "Folder name is required",
      });
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;

    const decodedFolder = decodeURIComponent(folder);

    const { data, error, count } = await supabase
      .from("gallery_images")
      .select(
        "id, folder, cloudinary_public_id, image_url, width, height, created_at",
        { count: "exact" }
      )
      .ilike("folder", `%${decodedFolder}%`)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      throw error;
    }

    const images = (data || []).map((img) => ({
      id: img.id,
      folder: img.folder,
      cloudinary_public_id: img.cloudinary_public_id,
      public_id: img.cloudinary_public_id,
      image_url: img.image_url,
      url: img.image_url,
      width: img.width,
      height: img.height,
      created_at: img.created_at,
    }));

    const total = count || images.length;

    return res.json({
      success: true,
      images,
      total,
      page,
      limit,
      hasMore: offset + images.length < total,
    });
  } catch (error) {
    console.error("❌ IMAGES FETCH ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================================
// POST /upload (Admin Gallery upload - duplicate-safe upsert)
// ======================================================
router.post("/upload", upload.any(), async (req, res) => {
  const files = req.files || [];

  try {
    const folder = req.body.folder;

    if (!folder) {
      return res.status(400).json({
        success: false,
        message: "Folder name is required for upload",
      });
    }

    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No files uploaded",
      });
    }

    const meta = parseFolderMetadata(folder, req.body);

    const results = await Promise.allSettled(
      files.map((file) => uploadBufferToCloudinary(file.buffer, folder))
    );

    const rowsToInsert = [];
    let failedCount = 0;

    for (const r of results) {
      if (r.status === "fulfilled") {
        const cloudResult = r.value;
        rowsToInsert.push({
          folder,
          category: meta.category,
          year: meta.year,
          event_name: meta.event_name,
          event_date: meta.event_date,
          cloudinary_public_id: cloudResult.public_id,
          image_url: cloudResult.secure_url,
          width: cloudResult.width,
          height: cloudResult.height,
        });
      } else {
        failedCount++;
        console.error("❌ One file failed:", r.reason?.message || r.reason);
      }
    }

    if (rowsToInsert.length === 0) {
      return res.status(500).json({
        success: false,
        message: "All uploads failed. Check backend console.",
      });
    }

    const { data: dbData, error: dbError } = await supabase
      .from("gallery_images")
      .upsert(rowsToInsert, { onConflict: "cloudinary_public_id" })
      .select();

    if (dbError) {
      console.error("❌ Supabase batch upsert error during upload:", dbError);
      return res.status(500).json({
        success: false,
        message: dbError.message,
      });
    }

    invalidateFolderCache();

    const uploadedImages = (dbData || []).map((row) => ({
      id: row.id,
      public_id: row.cloudinary_public_id,
      url: row.image_url,
    }));

    return res.json({
      success: true,
      message:
        failedCount > 0
          ? `${uploadedImages.length} photos uploaded, ${failedCount} failed.`
          : `${uploadedImages.length} photos uploaded successfully to Database & Cloudinary!`,
      images: uploadedImages,
    });
  } catch (error) {
    console.error("❌ IMAGES UPLOAD ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================================
// POST /sync (Manual bulk sync if ever needed)
// ======================================================
router.post("/sync", async (req, res) => {
  try {
    const { folder } = req.body;

    if (!folder) {
      return res.status(400).json({
        success: false,
        message: "Folder path is required",
      });
    }

    const cloudinaryRes = await cloudinary.search
      .expression(
        `(folder:"${folder}/*" OR folder:"${folder}") AND resource_type:image`
      )
      .sort_by("public_id", "asc")
      .max_results(500)
      .execute();

    const resources = cloudinaryRes.resources || [];
    if (resources.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No images found in Cloudinary for this folder",
      });
    }

    const { data: existingRows, error: fetchError } = await supabase
      .from("gallery_images")
      .select("cloudinary_public_id")
      .ilike("folder", `${folder}%`);

    if (fetchError) throw fetchError;

    const existingIds = new Set(
      (existingRows || []).map((row) => row.cloudinary_public_id)
    );

    const existingResources = resources.filter((item) =>
      existingIds.has(item.public_id)
    );
    const newResources = resources.filter(
      (item) => !existingIds.has(item.public_id)
    );

    const CHUNK_SIZE = 10;
    for (let i = 0; i < existingResources.length; i += CHUNK_SIZE) {
      const chunk = existingResources.slice(i, i + CHUNK_SIZE);
      await Promise.all(
        chunk.map((item) => {
          const itemFolder =
            item.asset_folder ||
            item.folder ||
            item.public_id.split("/").slice(0, -1).join("/") ||
            folder;
          const meta = parseFolderMetadata(itemFolder, req.body);

          return supabase
            .from("gallery_images")
            .update({
              folder: itemFolder,
              event_name: meta.event_name,
              event_date: meta.event_date,
              category: meta.category,
              year: meta.year,
            })
            .eq("cloudinary_public_id", item.public_id);
        })
      );
    }

    invalidateFolderCache();

    if (newResources.length === 0) {
      return res.status(200).json({
        success: true,
        message: "Folder synced! All event names & images are up to date.",
        syncedCount: 0,
      });
    }

    const dbPayload = newResources.map((item) => {
      const itemFolder =
        item.asset_folder ||
        item.folder ||
        item.public_id.split("/").slice(0, -1).join("/") ||
        folder;
      const meta = parseFolderMetadata(itemFolder, req.body);

      return {
        folder: itemFolder,
        category: meta.category,
        year: meta.year,
        event_name: meta.event_name,
        event_date: meta.event_date,
        cloudinary_public_id: item.public_id,
        image_url: item.secure_url,
        width: item.width,
        height: item.height,
      };
    });

    const { data: insertedData, error: insertError } = await supabase
      .from("gallery_images")
      .upsert(dbPayload, { onConflict: "cloudinary_public_id" })
      .select();

    if (insertError) throw insertError;

    return res.status(201).json({
      success: true,
      message: `${insertedData.length} new image(s) and metadata synced successfully!`,
      syncedCount: insertedData.length,
    });
  } catch (error) {
    console.error("❌ IMAGES SYNC ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ======================================================
// POST /webhook (Auto-sync from Cloudinary Dashboard)
// ======================================================
router.post("/webhook", async (req, res) => {
  try {
    const event = req.body;
    const type = event.notification_type;

    if (type === "upload") {
      const publicId = event.public_id;
      const folder =
        event.asset_folder ||
        event.folder ||
        publicId.split("/").slice(0, -1).join("/");

      if (!folder || !folder.startsWith(ROOT_FOLDER)) {
        return res.status(200).json({ ignored: true });
      }

      const meta = parseFolderMetadata(folder);

      const { error } = await supabase.from("gallery_images").upsert(
        {
          folder,
          category: meta.category,
          year: meta.year,
          event_name: meta.event_name,
          event_date: meta.event_date,
          cloudinary_public_id: publicId,
          image_url: event.secure_url,
          width: event.width,
          height: event.height,
        },
        { onConflict: "cloudinary_public_id" }
      );

      if (error) throw error;
      invalidateFolderCache();
      console.log(`✅ Auto-synced upload: ${publicId}`);
    }

    if (type === "delete") {
      const resources = event.resources || [];
      const publicIds = resources.map((r) => r.public_id).filter(Boolean);

      if (publicIds.length > 0) {
        const { error } = await supabase
          .from("gallery_images")
          .delete()
          .in("cloudinary_public_id", publicIds);

        if (error) throw error;
        invalidateFolderCache();
        console.log(`🗑️ Auto-deleted from DB: ${publicIds.join(", ")}`);
      }
    }

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("❌ WEBHOOK ERROR:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ======================================================
// DELETE /delete
// ======================================================
router.delete("/delete", async (req, res) => {
  try {
    const { id, public_id } = req.body;

    if (!id && !public_id) {
      return res.status(400).json({
        success: false,
        message: "Image ID or public_id is required to delete an image",
      });
    }

    let query = supabase.from("gallery_images").delete();
    if (id) {
      query = query.eq("id", id);
    } else {
      query = query.eq("cloudinary_public_id", public_id);
    }

    const { error: dbError } = await query;

    if (dbError) {
      console.error("❌ Supabase delete error:", dbError);
      return res.status(500).json({
        success: false,
        message: dbError.message,
      });
    }

    if (public_id) {
      const result = await cloudinary.uploader.destroy(public_id);
      console.log("☁️ Cloudinary destroy result:", result);
    }

    invalidateFolderCache();

    return res.json({
      success: true,
      message: "Image deleted successfully from Cloudinary and Database!",
    });
  } catch (error) {
    console.error("❌ IMAGES DELETE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

export default router;
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const express = require("express");
const multer = require("multer");
const sharp = require("sharp");

const app = express();
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");
const uploadDir = path.join(rootDir, "tmp", "uploads");
const outputDir = path.join(rootDir, "tmp", "outputs");
const maxUploadBytes = 60 * 1024 * 1024;
const maxFiles = 20;
const outputFiles = new Map();

const supportedMimeTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/tiff",
  "image/heic",
  "image/heif"
]);

const extensionByFormat = {
  jpeg: ".jpg",
  jpg: ".jpg",
  png: ".png",
  webp: ".webp",
  avif: ".avif"
};
const allowedCropPercents = [100, 90, 80, 70, 60, 50];
const defaultCropPercents = [100, 90, 80, 70];
const minOutputEdge = 64;
const crc32Table = createCrc32Table();

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname) || "";
      cb(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: {
    fileSize: maxUploadBytes,
    files: maxFiles
  },
  fileFilter: (_req, file, cb) => {
    if (supportedMimeTypes.has(file.mimetype)) {
      cb(null, true);
      return;
    }

    cb(new Error(`Unsupported file type: ${file.mimetype || "unknown"}`));
  }
});

app.use(express.static(publicDir));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/compress", upload.array("images", maxFiles), async (req, res, next) => {
  try {
    const targetBytes = parseTargetBytes(req.body.targetSize, req.body.unit);
    const compressionOptions = parseCompressionOptions(req.body);
    const files = req.files || [];

    if (!files.length) {
      res.status(400).json({ error: "Please upload at least one image." });
      return;
    }

    const results = [];

    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];

      try {
        const result = await compressImage(file, targetBytes, index, compressionOptions);
        results.push(result);
      } catch (error) {
        results.push({
          index,
          originalName: file.originalname,
          ok: false,
          error: error.message
        });
      } finally {
        await removeIfExists(file.path);
      }
    }

    const batch = await createBatchDownload(results);
    res.json({ results, batch });
  } catch (error) {
    next(error);
  }
});

app.get("/download/:id", async (req, res) => {
  const record = outputFiles.get(req.params.id);

  if (!record) {
    res.status(404).send("File not found or expired.");
    return;
  }

  try {
    await fs.access(record.path);
    res.download(record.path, record.downloadName);
  } catch {
    outputFiles.delete(req.params.id);
    res.status(404).send("File not found or expired.");
  }
});

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    res.status(400).json({ error: error.message });
    return;
  }

  res.status(400).json({ error: error.message || "Compression failed." });
});

async function compressImage(file, targetBytes, index, options) {
  const originalName = normalizeFileName(file.originalname);
  const originalSize = file.size;
  const metadata = await sharp(file.path).metadata();
  const dimensions = getOrientedDimensions(metadata);
  const sourceFormat = normalizeFormat(metadata.format, originalName);
  const outputFormat = getOutputFormat(sourceFormat);
  const outputExt = extensionByFormat[outputFormat] || ".jpg";

  if (options.mode === "crop" && (!dimensions.width || !dimensions.height)) {
    throw new Error("Unable to determine image dimensions for crop mode.");
  }

  const percents = options.mode === "crop" ? options.cropPercents : [100];
  const variants = [];

  for (const cropPercent of percents) {
    try {
      variants.push(await compressVariant({
        filePath: file.path,
        originalName,
        originalSize,
        targetBytes,
        metadata,
        dimensions,
        outputFormat,
        outputExt,
        cropPercent,
        mode: options.mode,
        resizeBox: options.resizeBox
      }));
    } catch (error) {
      variants.push({
        ok: false,
        cropPercent,
        label: `${cropPercent}%`,
        error: error.message
      });
    }
  }

  const firstOk = variants.find((variant) => variant.ok);

  if (!firstOk) {
    throw new Error("Unable to process this image.");
  }

  return {
    index,
    ok: true,
    originalName,
    originalSize,
    mode: options.mode,
    width: dimensions.width,
    height: dimensions.height,
    compressedSize: firstOk.compressedSize,
    outputWidth: firstOk.outputWidth,
    outputHeight: firstOk.outputHeight,
    quality: firstOk.quality,
    resized: firstOk.resized,
    cropped: firstOk.cropped,
    fixedSize: Boolean(options.resizeBox),
    withinTarget: variants.some((variant) => variant.ok && variant.withinTarget),
    message: options.mode === "crop"
      ? "Generated crop variants."
      : firstOk.message,
    downloadName: firstOk.downloadName,
    downloadUrl: firstOk.downloadUrl,
    variants
  };
}

async function compressVariant(options) {
  const cropRegion = getCropRegion(options.dimensions, options.cropPercent);
  const outputId = crypto.randomUUID();
  const useOriginal = options.mode === "normal" && !options.resizeBox && options.originalSize <= options.targetBytes;
  const originalExt = path.extname(options.originalName) || options.outputExt;
  const fileSuffix = getVariantFileSuffix(options.mode, options.cropPercent, useOriginal);
  const downloadExt = useOriginal ? originalExt : options.outputExt;
  const downloadName = `${safeBaseName(options.originalName)}-${fileSuffix}${downloadExt}`;
  const outputPath = path.join(outputDir, `${outputId}${downloadExt}`);
  const cropWidth = cropRegion ? cropRegion.width : options.dimensions.width;
  const cropHeight = cropRegion ? cropRegion.height : options.dimensions.height;

  if (useOriginal) {
    await fs.copyFile(options.filePath, outputPath);
    registerOutput(outputId, outputPath, downloadName);

    return {
      ok: true,
      cropPercent: options.cropPercent,
      label: `${options.cropPercent}%`,
      compressedSize: options.originalSize,
      outputWidth: options.dimensions.width,
      outputHeight: options.dimensions.height,
      quality: null,
      resized: false,
      cropped: false,
      withinTarget: true,
      message: "Original image is already within the target size.",
      downloadName,
      downloadUrl: `/download/${outputId}`,
      downloadId: outputId
    };
  }

  const compressed = await findBestCompression(
    options.filePath,
    options.outputFormat,
    options.metadata,
    options.targetBytes,
    cropRegion,
    options.resizeBox
  );
  await fs.writeFile(outputPath, compressed.buffer);
  registerOutput(outputId, outputPath, downloadName);

  return {
    ok: true,
    cropPercent: options.cropPercent,
    label: `${options.cropPercent}%`,
    compressedSize: compressed.buffer.length,
    outputWidth: compressed.width,
    outputHeight: compressed.height,
    quality: compressed.quality,
    resized: compressed.resized,
    cropped: options.cropPercent < 100,
    cropWidth,
    cropHeight,
    withinTarget: compressed.buffer.length <= options.targetBytes,
    message: compressed.buffer.length <= options.targetBytes
      ? "Compressed to the target size."
      : "Could not reach the target size without making the image extremely small.",
    downloadName,
    downloadUrl: `/download/${outputId}`,
    downloadId: outputId
  };
}

async function findBestCompression(inputPath, format, metadata, targetBytes, cropRegion = null, resizeBox = null) {
  const dimensions = getCompressionDimensions(metadata, cropRegion, resizeBox);
  const originalWidth = dimensions.width;
  const originalHeight = dimensions.height;
  const lossy = isLossyFormat(format);
  let scale = 1;
  let fallback = null;

  for (let attempt = 0; attempt < 32; attempt += 1) {
    const width = originalWidth ? Math.max(1, Math.round(originalWidth * scale)) : null;
    const height = originalHeight ? Math.max(1, Math.round(originalHeight * scale)) : null;

    if (format === "png") {
      const lossless = await renderImage(inputPath, format, {
        width,
        height,
        quality: 100,
        pngPalette: false,
        cropRegion
      });
      const losslessCandidate = {
        buffer: lossless,
        quality: 100,
        scale,
        width: width || originalWidth,
        height: height || originalHeight,
        resized: dimensions.resized || scale < 0.999
      };

      if (lossless.length <= targetBytes) {
        return losslessCandidate;
      }
    }

    const searched = lossy || format === "png"
      ? await binarySearchQuality(inputPath, format, targetBytes, width, height, scale, originalWidth, originalHeight, cropRegion, dimensions.resized)
      : await binarySearchQuality(inputPath, "jpeg", targetBytes, width, height, scale, originalWidth, originalHeight, cropRegion, dimensions.resized);

    if (searched.best) {
      if (isPreferredQuality(format, searched.best.quality)) {
        return searched.best;
      }

      fallback = pickBestValid(fallback, searched.best, format);
    }

    if (!originalWidth || !originalHeight || Math.min(width, height) <= minOutputEdge) {
      break;
    }

    scale *= 0.9;
  }

  if (fallback) {
    return fallback;
  }

  throw new Error("Could not reach the target size.");
}

async function binarySearchQuality(inputPath, format, targetBytes, width, height, scale, originalWidth, originalHeight, cropRegion, baseResized) {
  const qualityRange = getQualityRange(format);
  let low = qualityRange.min;
  let high = qualityRange.max;
  let best = null;

  while (low <= high) {
    const quality = Math.floor((low + high) / 2);
    const buffer = await renderImage(inputPath, format, {
      width,
      height,
      quality,
      pngPalette: format === "png",
      cropRegion
    });
    const candidate = {
      buffer,
      quality,
      scale,
      width: width || originalWidth,
      height: height || originalHeight,
      resized: baseResized || scale < 0.999
    };

    if (buffer.length <= targetBytes) {
      best = candidate;
      low = quality + 1;
    } else {
      high = quality - 1;
    }
  }

  return { best };
}

async function renderImage(inputPath, format, options) {
  let image = sharp(inputPath, { animated: false }).rotate();

  if (options.cropRegion) {
    image = image.extract(options.cropRegion);
  }

  if (options.width || options.height) {
    image = image.resize({
      width: options.width,
      height: options.height,
      withoutEnlargement: true,
      fit: "cover"
    });
  }

  if (format === "jpeg" || format === "jpg") {
    return image.jpeg({
      quality: options.quality,
      mozjpeg: true
    }).toBuffer();
  }

  if (format === "webp") {
    return image.webp({
      quality: options.quality,
      effort: 6
    }).toBuffer();
  }

  if (format === "avif") {
    return image.avif({
      quality: options.quality,
      effort: 8
    }).toBuffer();
  }

  if (format === "png") {
    const pngOptions = {
      compressionLevel: 9,
      adaptiveFiltering: true,
      effort: 10
    };

    if (options.pngPalette) {
      pngOptions.palette = true;
      pngOptions.quality = options.quality;
    }

    return image.png(pngOptions).toBuffer();
  }

  return image.jpeg({
    quality: options.quality,
    mozjpeg: true
  }).toBuffer();
}

function parseTargetBytes(value, unit = "KB") {
  const numericValue = Number(value);

  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    throw new Error("Target size must be a positive number.");
  }

  const normalizedUnit = String(unit).toUpperCase();
  const multiplier = normalizedUnit === "MB" ? 1024 * 1024 : 1024;
  const bytes = Math.round(numericValue * multiplier);

  if (bytes < 5 * 1024) {
    throw new Error("Target size must be at least 5 KB.");
  }

  if (bytes > 50 * 1024 * 1024) {
    throw new Error("Target size must not exceed 50 MB.");
  }

  return bytes;
}

function parseCompressionOptions(body) {
  const mode = body.mode === "crop" ? "crop" : "normal";
  const resizeBox = parseResizeBox(body);

  if (mode === "normal") {
    return {
      mode,
      cropPercents: [100],
      resizeBox
    };
  }

  return {
    mode,
    cropPercents: parseCropPercents(body.cropPercents),
    resizeBox
  };
}

function parseResizeBox(body) {
  if (!parseBoolean(body.useFixedSize)) {
    return null;
  }

  const width = parsePixelDimension(body.targetWidth, "Output width");
  const height = parsePixelDimension(body.targetHeight, "Output height");

  return {
    width,
    height,
    mode: "cover",
    lockAspectRatio: parseBoolean(body.lockAspectRatio)
  };
}

function parsePixelDimension(value, label) {
  const dimension = Number(value);

  if (!Number.isInteger(dimension) || dimension <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }

  if (dimension > 20000) {
    throw new Error(`${label} must not exceed 20000 px.`);
  }

  return dimension;
}

function parseBoolean(value) {
  return value === true || value === "true" || value === "1" || value === "on";
}

function parseCropPercents(value) {
  const rawValues = Array.isArray(value)
    ? value.flatMap((item) => String(item).split(","))
    : String(value || "").split(",");
  const requested = new Set(
    rawValues
      .map((item) => Number(item.trim()))
      .filter((item) => allowedCropPercents.includes(item))
  );
  const selected = allowedCropPercents.filter((item) => requested.has(item));

  return selected.length ? selected : defaultCropPercents;
}

function normalizeFormat(format, originalName) {
  const normalized = String(format || "").toLowerCase();

  if (normalized === "jpg") {
    return "jpeg";
  }

  if (extensionByFormat[normalized] || normalized === "tiff" || normalized === "heif") {
    return normalized;
  }

  const ext = path.extname(originalName).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") {
    return "jpeg";
  }
  if (ext === ".png") {
    return "png";
  }
  if (ext === ".webp") {
    return "webp";
  }
  if (ext === ".avif") {
    return "avif";
  }

  return "jpeg";
}

function getOutputFormat(sourceFormat) {
  if (sourceFormat === "jpeg" || sourceFormat === "png" || sourceFormat === "webp" || sourceFormat === "avif") {
    return sourceFormat;
  }

  return "jpeg";
}

function getCompressionDimensions(metadata, cropRegion, resizeBox) {
  const sourceDimensions = cropRegion
    ? {
      width: cropRegion.width,
      height: cropRegion.height
    }
    : getOrientedDimensions(metadata);

  if (!resizeBox || !sourceDimensions.width || !sourceDimensions.height) {
    return {
      ...sourceDimensions,
      resized: false
    };
  }

  const resizeScale = Math.min(
    resizeBox.width / sourceDimensions.width,
    resizeBox.height / sourceDimensions.height,
    1
  );

  return {
    width: Math.max(1, Math.round(sourceDimensions.width * resizeScale)),
    height: Math.max(1, Math.round(sourceDimensions.height * resizeScale)),
    resized: resizeScale < 0.999
  };
}

function getOrientedDimensions(metadata) {
  const width = metadata.width || null;
  const height = metadata.height || null;

  if (!width || !height) {
    return { width, height };
  }

  if ([5, 6, 7, 8].includes(metadata.orientation)) {
    return {
      width: height,
      height: width
    };
  }

  return { width, height };
}

function getCropRegion(dimensions, cropPercent) {
  if (cropPercent >= 100) {
    return null;
  }

  if (!dimensions.width || !dimensions.height) {
    throw new Error("Unable to determine image dimensions for crop mode.");
  }

  const ratio = cropPercent / 100;
  const width = Math.max(1, Math.round(dimensions.width * ratio));
  const height = Math.max(1, Math.round(dimensions.height * ratio));

  return {
    left: Math.max(0, Math.floor((dimensions.width - width) / 2)),
    top: Math.max(0, Math.floor((dimensions.height - height) / 2)),
    width,
    height
  };
}

function getVariantFileSuffix(mode, cropPercent, useOriginal) {
  if (mode === "crop") {
    return `crop-${cropPercent}-compressed`;
  }

  return useOriginal ? "original" : "compressed";
}

function isLossyFormat(format) {
  return format === "jpeg" || format === "jpg" || format === "webp" || format === "avif";
}

function getQualityRange(format) {
  if (format === "avif") {
    return { min: 18, max: 82 };
  }

  if (format === "png") {
    return { min: 20, max: 100 };
  }

  return { min: 20, max: 96 };
}

function getPreferredQuality(format) {
  if (format === "avif") {
    return 60;
  }

  if (format === "png") {
    return 82;
  }

  return 82;
}

function isPreferredQuality(format, quality) {
  return quality >= getPreferredQuality(format);
}

function pickBestValid(current, candidate, format) {
  if (!current) {
    return candidate;
  }

  const preferredQuality = getPreferredQuality(format);
  const currentPreferred = current.quality >= preferredQuality;
  const candidatePreferred = candidate.quality >= preferredQuality;

  if (candidatePreferred && !currentPreferred) {
    return candidate;
  }

  if (!candidatePreferred && currentPreferred) {
    return current;
  }

  const currentPixels = getPixels(current);
  const candidatePixels = getPixels(candidate);

  if (candidatePreferred && currentPreferred) {
    return candidatePixels > currentPixels ? candidate : current;
  }

  if (candidate.quality - current.quality >= 8) {
    return candidate;
  }

  if (current.quality - candidate.quality >= 8) {
    return current;
  }

  return candidatePixels > currentPixels ? candidate : current;
}

function getPixels(candidate) {
  return (candidate.width || 0) * (candidate.height || 0);
}

function safeBaseName(originalName) {
  const parsed = path.parse(originalName).name || "image";
  const normalized = parsed.replace(/[\\/:*?"<>|]+/g, "-").trim();
  return normalized || "image";
}

function normalizeFileName(fileName) {
  const decoded = Buffer.from(fileName, "latin1").toString("utf8");

  if (!decoded.includes("\uFFFD") && countCjk(decoded) > countCjk(fileName)) {
    return decoded;
  }

  return fileName;
}

function countCjk(value) {
  const matches = String(value).match(/[\u3400-\u9fff]/g);
  return matches ? matches.length : 0;
}

async function createBatchDownload(results) {
  const entries = collectBatchEntries(results);

  if (entries.length <= 1) {
    return null;
  }

  const zipBuffer = await createZipBuffer(entries);
  const outputId = crypto.randomUUID();
  const downloadName = `compressed-images-${formatTimestamp(new Date())}.zip`;
  const outputPath = path.join(outputDir, `${outputId}.zip`);

  await fs.writeFile(outputPath, zipBuffer);
  registerOutput(outputId, outputPath, downloadName);

  return {
    count: entries.length,
    size: zipBuffer.length,
    downloadName,
    downloadUrl: `/download/${outputId}`
  };
}

function collectBatchEntries(results) {
  const usedNames = new Set();
  const entries = [];

  for (const result of results) {
    if (!result.ok) {
      continue;
    }

    const variants = Array.isArray(result.variants) && result.variants.length
      ? result.variants
      : [result];

    for (const variant of variants) {
      if (variant.ok === false || !variant.downloadId) {
        continue;
      }

      const record = outputFiles.get(variant.downloadId);
      if (!record) {
        continue;
      }

      entries.push({
        path: record.path,
        name: uniqueZipEntryName(record.downloadName, usedNames)
      });
    }
  }

  return entries;
}

function uniqueZipEntryName(fileName, usedNames) {
  const cleanName = safeZipEntryName(fileName);

  if (!usedNames.has(cleanName)) {
    usedNames.add(cleanName);
    return cleanName;
  }

  const parsed = path.parse(cleanName);
  let counter = 2;
  let candidate = `${parsed.name}-${counter}${parsed.ext}`;

  while (usedNames.has(candidate)) {
    counter += 1;
    candidate = `${parsed.name}-${counter}${parsed.ext}`;
  }

  usedNames.add(candidate);
  return candidate;
}

function safeZipEntryName(fileName) {
  const normalized = String(fileName || "image").replace(/[\\/:*?"<>|]+/g, "-").trim();
  return normalized || "image";
}

async function createZipBuffer(entries) {
  const fileParts = [];
  const centralParts = [];
  let offset = 0;
  const timestamp = getDosTimestamp(new Date());

  for (const entry of entries) {
    const data = await fs.readFile(entry.path);
    const nameBuffer = Buffer.from(entry.name, "utf8");
    const crc = crc32(data);
    const localHeader = createZipLocalHeader(nameBuffer, data.length, crc, timestamp);
    const centralHeader = createZipCentralHeader(nameBuffer, data.length, crc, timestamp, offset);

    fileParts.push(localHeader, nameBuffer, data);
    centralParts.push(centralHeader, nameBuffer);
    offset += localHeader.length + nameBuffer.length + data.length;
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const endRecord = createZipEndRecord(entries.length, centralSize, offset);

  return Buffer.concat([...fileParts, ...centralParts, endRecord]);
}

function createZipLocalHeader(nameBuffer, size, crc, timestamp) {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x0800, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt16LE(timestamp.time, 10);
  header.writeUInt16LE(timestamp.date, 12);
  header.writeUInt32LE(crc >>> 0, 14);
  header.writeUInt32LE(size, 18);
  header.writeUInt32LE(size, 22);
  header.writeUInt16LE(nameBuffer.length, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function createZipCentralHeader(nameBuffer, size, crc, timestamp, offset) {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(0x0800, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(timestamp.time, 12);
  header.writeUInt16LE(timestamp.date, 14);
  header.writeUInt32LE(crc >>> 0, 16);
  header.writeUInt32LE(size, 20);
  header.writeUInt32LE(size, 24);
  header.writeUInt16LE(nameBuffer.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(offset, 42);
  return header;
}

function createZipEndRecord(entryCount, centralSize, centralOffset) {
  const record = Buffer.alloc(22);
  record.writeUInt32LE(0x06054b50, 0);
  record.writeUInt16LE(0, 4);
  record.writeUInt16LE(0, 6);
  record.writeUInt16LE(entryCount, 8);
  record.writeUInt16LE(entryCount, 10);
  record.writeUInt32LE(centralSize, 12);
  record.writeUInt32LE(centralOffset, 16);
  record.writeUInt16LE(0, 20);
  return record;
}

function crc32(buffer) {
  let crc = 0xffffffff;

  for (const byte of buffer) {
    crc = (crc >>> 8) ^ crc32Table[(crc ^ byte) & 0xff];
  }

  return (crc ^ 0xffffffff) >>> 0;
}

function createCrc32Table() {
  const table = new Uint32Array(256);

  for (let index = 0; index < 256; index += 1) {
    let value = index;

    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }

    table[index] = value >>> 0;
  }

  return table;
}

function getDosTimestamp(date) {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

function formatTimestamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join("");
}

function registerOutput(id, filePath, downloadName) {
  outputFiles.set(id, {
    path: filePath,
    downloadName,
    createdAt: Date.now()
  });
}

async function removeIfExists(filePath) {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

async function cleanupOldFiles() {
  const expiresAt = Date.now() - 2 * 60 * 60 * 1000;

  for (const [id, record] of outputFiles.entries()) {
    if (record.createdAt < expiresAt) {
      await removeIfExists(record.path);
      outputFiles.delete(id);
    }
  }

  for (const dir of [uploadDir, outputDir]) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }

      const filePath = path.join(dir, entry.name);
      const stat = await fs.stat(filePath).catch(() => null);
      if (stat && stat.mtimeMs < expiresAt) {
        await removeIfExists(filePath);
      }
    }
  }
}

async function start() {
  await fs.mkdir(uploadDir, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });
  await cleanupOldFiles();

  setInterval(() => {
    cleanupOldFiles().catch((error) => {
      console.error("Cleanup failed:", error);
    });
  }, 30 * 60 * 1000).unref();

  app.listen(port, host, () => {
    console.log(`Image compressor running at http://${host}:${port}`);
  });
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});

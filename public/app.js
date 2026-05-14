const form = document.querySelector("#compress-form");
const fileInput = document.querySelector("#file-input");
const dropzone = document.querySelector("#dropzone");
const targetSizeInput = document.querySelector("#target-size");
const targetUnitInput = document.querySelector("#target-unit");
const compressButton = document.querySelector("#compress-button");
const fileList = document.querySelector("#file-list");
const rowTemplate = document.querySelector("#file-row-template");
const batchActions = document.querySelector("#batch-actions");
const batchDownload = document.querySelector("#batch-download");
const batchSummary = document.querySelector("#batch-summary");
const modeInputs = Array.from(document.querySelectorAll("input[name='mode']"));
const cropOptions = document.querySelector("#crop-options");
const cropPercentInputs = Array.from(document.querySelectorAll("input[name='cropPercents']"));
const useFixedSizeInput = document.querySelector("#use-fixed-size");
const fixedSizeFields = document.querySelector("#fixed-size-fields");
const targetWidthInput = document.querySelector("#target-width");
const targetHeightInput = document.querySelector("#target-height");
const lockAspectRatioInput = document.querySelector("#lock-aspect-ratio");

let selectedFiles = [];
let activeAspectRatio = null;
let syncingSizeInputs = false;

modeInputs.forEach((input) => {
  input.addEventListener("change", syncModeControls);
});

useFixedSizeInput.addEventListener("change", syncFixedSizeControls);
lockAspectRatioInput.addEventListener("change", () => {
  syncLockedDimension(targetWidthInput.value ? "width" : "height");
});
targetWidthInput.addEventListener("input", () => {
  syncLockedDimension("width");
});
targetHeightInput.addEventListener("input", () => {
  syncLockedDimension("height");
});

fileInput.addEventListener("change", () => {
  setSelectedFiles(Array.from(fileInput.files || []));
});

dropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropzone.classList.add("is-dragging");
});

dropzone.addEventListener("dragleave", () => {
  dropzone.classList.remove("is-dragging");
});

dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropzone.classList.remove("is-dragging");

  const files = Array.from(event.dataTransfer.files || []).filter((file) => file.type.startsWith("image/"));
  fileInput.value = "";
  setSelectedFiles(files);
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!selectedFiles.length) {
    renderNotice("请先选择至少一张图片。", "warning");
    return;
  }

  const targetSize = Number(targetSizeInput.value);
  if (!Number.isFinite(targetSize) || targetSize <= 0) {
    renderNotice("请输入有效的目标大小。", "error");
    return;
  }

  const mode = getSelectedMode();
  const cropPercents = getSelectedCropPercents();

  if (mode === "crop" && !cropPercents.length) {
    renderNotice("请至少选择一个截取比例。", "warning");
    return;
  }

  const fixedSize = getFixedSizeOptions();
  if (fixedSize.error) {
    renderNotice(fixedSize.error, "warning");
    return;
  }

  setBusy(true);
  hideBatchDownload();
  markRowsPending();

  const payload = new FormData();
  payload.append("targetSize", String(targetSize));
  payload.append("unit", targetUnitInput.value);
  payload.append("mode", mode);

  if (mode === "crop") {
    payload.append("cropPercents", cropPercents.join(","));
  }

  if (fixedSize.enabled) {
    payload.append("useFixedSize", "true");
    payload.append("targetWidth", String(fixedSize.width));
    payload.append("targetHeight", String(fixedSize.height));
    payload.append("lockAspectRatio", lockAspectRatioInput.checked ? "true" : "false");
    payload.append("resizeMode", "cover");
  }

  selectedFiles.forEach((file) => {
    payload.append("images", file, file.name);
  });

  try {
    const response = await fetch("/api/compress", {
      method: "POST",
      body: payload
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(data.error || "压缩失败。");
    }

    applyResults(data.results || []);
    applyBatchDownload(data.batch);
  } catch (error) {
    renderNotice(error.message || "压缩失败。", "error");
  } finally {
    setBusy(false);
  }
});

function setSelectedFiles(files) {
  selectedFiles = files;
  activeAspectRatio = null;
  renderFiles();
  updateAspectRatioFromFirstFile();
}

function renderFiles() {
  fileList.textContent = "";
  hideBatchDownload();

  if (!selectedFiles.length) {
    renderNotice("还没有选择图片。", "idle");
    return;
  }

  selectedFiles.forEach((file, index) => {
    const row = createRow(file, index);
    fileList.append(row);
  });
}

function createRow(file, index) {
  const fragment = rowTemplate.content.cloneNode(true);
  const row = fragment.querySelector(".file-row");
  row.dataset.index = String(index);
  row.querySelector(".thumb").src = URL.createObjectURL(file);
  row.querySelector(".thumb").alt = file.name;
  row.querySelector(".file-name").textContent = file.name;
  row.querySelector(".original-size").textContent = formatBytes(file.size);
  row.querySelector(".status-badge").textContent = "等待";
  row.querySelector(".message").textContent = "准备压缩。";
  return row;
}

function markRowsPending() {
  hideBatchDownload();

  document.querySelectorAll(".file-row").forEach((row) => {
    const badge = row.querySelector(".status-badge");
    badge.className = "status-badge";
    badge.textContent = "处理中";
    row.querySelector(".compressed-size").textContent = "-";
    row.querySelector(".dimensions").textContent = "-";
    row.querySelector(".quality").textContent = "-";
    row.querySelector(".message").textContent = "正在压缩，请稍候。";
    row.querySelector(".variant-list").textContent = "";
    const link = row.querySelector(".download-link");
    link.hidden = true;
    link.removeAttribute("href");
  });
}

function applyBatchDownload(batch) {
  if (!batch || !batch.downloadUrl) {
    hideBatchDownload();
    return;
  }

  batchDownload.href = batch.downloadUrl;
  batchDownload.download = batch.downloadName || "";
  batchSummary.textContent = `${batch.count} 个文件，${formatBytes(batch.size)}`;
  batchActions.hidden = false;
}

function hideBatchDownload() {
  batchActions.hidden = true;
  batchDownload.removeAttribute("href");
  batchDownload.removeAttribute("download");
  batchSummary.textContent = "";
}

function applyResults(results) {
  if (!results.length) {
    renderNotice("没有收到压缩结果。", "error");
    return;
  }

  results.forEach((result) => {
    const row = document.querySelector(`.file-row[data-index="${result.index}"]`);
    if (!row) {
      return;
    }

    const badge = row.querySelector(".status-badge");
    const link = row.querySelector(".download-link");
    const variants = Array.isArray(result.variants) && result.variants.length
      ? result.variants
      : [result];
    const successfulVariants = variants.filter((variant) => variant.ok !== false);

    if (!result.ok || !successfulVariants.length) {
      badge.className = "status-badge error";
      badge.textContent = "失败";
      row.querySelector(".message").textContent = result.error || "压缩失败。";
      return;
    }

    const firstVariant = successfulVariants[0];
    const hasFailures = variants.length !== successfulVariants.length;
    const allWithinTarget = successfulVariants.every((variant) => variant.withinTarget);
    const dimensionText = formatDimensions(result);

    badge.className = hasFailures || !allWithinTarget ? "status-badge warning" : "status-badge success";
    badge.textContent = hasFailures ? "部分完成" : (allWithinTarget ? "完成" : "未达标");
    row.querySelector(".compressed-size").textContent = variants.length > 1
      ? `${successfulVariants.length} 个版本`
      : formatVariantSize(firstVariant, result.originalSize);
    row.querySelector(".dimensions").textContent = dimensionText;
    row.querySelector(".quality").textContent = variants.length > 1
      ? "多版本"
      : formatQuality(firstVariant.quality);
    row.querySelector(".message").textContent = result.message || "";
    renderVariantList(row, variants, result.originalSize);

    if (variants.length === 1 && firstVariant.downloadUrl) {
      link.href = firstVariant.downloadUrl;
      link.download = firstVariant.downloadName || "";
      link.hidden = false;
    } else {
      link.hidden = true;
      link.removeAttribute("href");
    }
  });
}

function renderVariantList(row, variants, originalSize) {
  const list = row.querySelector(".variant-list");
  list.textContent = "";

  if (variants.length <= 1) {
    return;
  }

  variants.forEach((variant) => {
    const item = document.createElement("div");
    item.className = "variant-item";

    const label = document.createElement("span");
    label.className = "variant-label";
    label.textContent = variant.label || `${variant.cropPercent || 100}%`;

    const meta = document.createElement("span");
    meta.className = "variant-meta";
    meta.textContent = variant.ok === false
      ? (variant.error || "压缩失败")
      : [
        formatVariantSize(variant, originalSize),
        formatVariantDimensions(variant),
        `质量 ${formatQuality(variant.quality)}`
      ].join(" · ");

    const state = document.createElement("span");
    state.className = variant.ok === false
      ? "variant-state error"
      : (variant.withinTarget ? "variant-state success" : "variant-state warning");
    state.textContent = variant.ok === false ? "失败" : (variant.withinTarget ? "达标" : "未达标");

    item.append(label, meta, state);

    if (variant.ok !== false && variant.downloadUrl) {
      const link = document.createElement("a");
      link.className = "variant-download";
      link.href = variant.downloadUrl;
      link.download = variant.downloadName || "";
      link.textContent = "下载";
      item.append(link);
    }

    list.append(item);
  });
}

function renderNotice(message, type) {
  fileList.textContent = "";
  const notice = document.createElement("p");
  notice.className = `empty-notice ${type}`;
  notice.textContent = message;
  fileList.append(notice);
}

function setBusy(isBusy) {
  compressButton.disabled = isBusy;
  compressButton.textContent = isBusy ? "压缩中..." : "开始压缩";
}

function syncModeControls() {
  const showCropOptions = getSelectedMode() === "crop";
  cropOptions.hidden = !showCropOptions;
  cropOptions.setAttribute("aria-hidden", showCropOptions ? "false" : "true");
  cropPercentInputs.forEach((input) => {
    input.disabled = !showCropOptions;
  });
}

function syncFixedSizeControls() {
  const enabled = useFixedSizeInput.checked;
  fixedSizeFields.hidden = !enabled;
  fixedSizeFields.setAttribute("aria-hidden", enabled ? "false" : "true");
  targetWidthInput.disabled = !enabled;
  targetHeightInput.disabled = !enabled;
  lockAspectRatioInput.disabled = !enabled;

  if (enabled) {
    updateAspectRatioFromFirstFile();
    syncLockedDimension("width");
  }
}

function getSelectedMode() {
  const selected = modeInputs.find((input) => input.checked);
  return selected ? selected.value : "normal";
}

function getSelectedCropPercents() {
  return cropPercentInputs
    .filter((input) => input.checked)
    .map((input) => input.value);
}

function getFixedSizeOptions() {
  if (!useFixedSizeInput.checked) {
    return { enabled: false };
  }

  const width = Number(targetWidthInput.value);
  const height = Number(targetHeightInput.value);

  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    return {
      enabled: true,
      error: "开启固定输出尺寸后，请填写有效的宽度和高度。"
    };
  }

  return {
    enabled: true,
    width,
    height
  };
}

function syncLockedDimension(changedField) {
  if (syncingSizeInputs || !useFixedSizeInput.checked || !lockAspectRatioInput.checked || !activeAspectRatio) {
    return;
  }

  syncingSizeInputs = true;

  if (changedField === "width") {
    const width = Number(targetWidthInput.value);
    if (Number.isFinite(width) && width > 0) {
      targetHeightInput.value = String(Math.max(1, Math.round(width / activeAspectRatio)));
    }
  } else {
    const height = Number(targetHeightInput.value);
    if (Number.isFinite(height) && height > 0) {
      targetWidthInput.value = String(Math.max(1, Math.round(height * activeAspectRatio)));
    }
  }

  syncingSizeInputs = false;
}

async function updateAspectRatioFromFirstFile() {
  if (!selectedFiles.length) {
    activeAspectRatio = null;
    return;
  }

  try {
    const dimensions = await loadImageDimensions(selectedFiles[0]);
    activeAspectRatio = dimensions.width / dimensions.height;

    if (useFixedSizeInput.checked && lockAspectRatioInput.checked) {
      if (targetWidthInput.value) {
        syncLockedDimension("width");
      } else if (targetHeightInput.value) {
        syncLockedDimension("height");
      }
    }
  } catch {
    activeAspectRatio = null;
  }
}

function loadImageDimensions(file) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const objectUrl = URL.createObjectURL(file);

    image.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({
        width: image.naturalWidth,
        height: image.naturalHeight
      });
    };

    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Unable to load image dimensions."));
    };

    image.src = objectUrl;
  });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) {
    return "-";
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatDimensions(result) {
  if (!result.width || !result.height) {
    return "-";
  }

  if (!result.outputWidth || !result.outputHeight) {
    return `${result.width}x${result.height}`;
  }

  if (result.width === result.outputWidth && result.height === result.outputHeight) {
    return `${result.width}x${result.height}`;
  }

  return `${result.width}x${result.height} -> ${result.outputWidth}x${result.outputHeight}`;
}

function formatVariantDimensions(variant) {
  if (!variant.outputWidth || !variant.outputHeight) {
    return "-";
  }

  return `${variant.outputWidth}x${variant.outputHeight}`;
}

function formatVariantSize(variant, originalSize) {
  if (!Number.isFinite(variant.compressedSize)) {
    return "-";
  }

  const ratio = originalSize
    ? Math.round((1 - variant.compressedSize / originalSize) * 100)
    : 0;

  return `${formatBytes(variant.compressedSize)} (${ratio}%)`;
}

function formatQuality(quality) {
  return quality ? `${quality}` : "原图";
}

syncModeControls();
syncFixedSizeControls();
renderFiles();

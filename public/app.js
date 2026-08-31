const uploadForm = document.getElementById("uploadForm");
const imagesInput = document.getElementById("images");
const fileCount = document.getElementById("fileCount");
const previewGrid = document.getElementById("previewGrid");
const uploadStatus = document.getElementById("uploadStatus");
const reviewSection = document.getElementById("reviewSection");
const duplicateBanner = document.getElementById("duplicateBanner");
const titleInput = document.getElementById("title");
const descriptionInput = document.getElementById("description");
const detectedCategoryInput = document.getElementById("detectedCategory");
const regenerateBtn = document.getElementById("regenerateBtn");
const approveBtn = document.getElementById("approveBtn");
const regenInstruction = document.getElementById("regenInstruction");
const reviewStatus = document.getElementById("reviewStatus");
const refreshCatalogBtn = document.getElementById("refreshCatalogBtn");
const catalogTableBody = document.querySelector("#catalogTable tbody");
const catalogStatus = document.getElementById("catalogStatus");
const validationModal = document.getElementById("validationModal");
const validationModalMessage = document.getElementById("validationModalMessage");
const validationModalBody = document.getElementById("validationModalBody");
const closeValidationModal = document.getElementById("closeValidationModal");

let selectedFiles = [];
let primaryIndex = 0;
let currentSessionId = null;

function closeModal() {
  validationModal.classList.add("hidden");
  validationModalBody.innerHTML = "";
}

closeValidationModal.addEventListener("click", closeModal);
validationModal.querySelector(".modal-backdrop").addEventListener("click", closeModal);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !validationModal.classList.contains("hidden")) {
    closeModal();
  }
});

imagesInput.addEventListener("change", () => {
  selectedFiles = Array.from(imagesInput.files);
  primaryIndex = 0;
  renderPreviews();
  fileCount.textContent = `${selectedFiles.length} image${selectedFiles.length === 1 ? "" : "s"} selected`;
});

function renderPreviews() {
  previewGrid.innerHTML = "";
  selectedFiles.forEach((file, i) => {
    const url = URL.createObjectURL(file);
    const item = document.createElement("div");
    item.className = `preview-item${i === primaryIndex ? " selected" : ""}`;
    item.innerHTML = `
      <img src="${url}" alt="Preview ${i + 1}" />
      ${i === primaryIndex ? '<span class="badge">Primary</span>' : ""}
    `;
    item.addEventListener("click", () => {
      primaryIndex = i;
      renderPreviews();
    });
    previewGrid.appendChild(item);
  });
}

function setStatus(el, message, type = "info") {
  el.textContent = message;
  el.className = `status ${type}`;
}

uploadForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (selectedFiles.length < 5 || selectedFiles.length > 10) {
    setStatus(uploadStatus, "Please select 5-10 images.", "error");
    return;
  }

  const formData = new FormData(uploadForm);
  // Remove the file input entries because we need to append them with the correct field name.
  formData.delete("images");
  selectedFiles.forEach((file) => formData.append("images", file));
  formData.set("primaryIndex", primaryIndex);

  const submitBtn = document.getElementById("uploadBtn");
  submitBtn.disabled = true;
  setStatus(uploadStatus, "Running pipeline... this may take a few seconds.", "info");
  reviewSection.classList.add("hidden");
  duplicateBanner.classList.add("hidden");

  try {
    const res = await fetch("/api/products/upload", {
      method: "POST",
      body: formData,
    });
    const data = await res.json();

    if (!res.ok) {
      const err = new Error(data.reason || data.error || "Upload failed");
      err.details = data.details;
      err.failedAt = data.failedAt;
      throw err;
    }

    currentSessionId = data.sessionId;
    populateReview(data.generatedListing, data.duplicateWarning);
    reviewSection.classList.remove("hidden");
    setStatus(uploadStatus, "Pipeline complete. Review the generated listing below.", "success");
    loadCatalog();
  } catch (err) {
    const stage = err.failedAt ? ` at stage: ${err.failedAt}` : "";
    setStatus(uploadStatus, `Upload failed${stage}. ${err.message}`, "error");
    if (err.details && Array.isArray(err.details)) {
      showValidationFailures(err.failedAt, err.details);
    }
  } finally {
    submitBtn.disabled = false;
  }
});

function showValidationFailures(failedAt, details) {
  const failedResults = details
    .map((result, i) => ({ ...result, index: i }))
    .filter((result) => !result.valid);

  validationModalMessage.textContent = `Pipeline failed at ${failedAt}. ${failedResults.length} image(s) rejected. Fix or replace them and try again.`;
  validationModalBody.innerHTML = "";

  if (failedResults.length === 0) {
    validationModalBody.innerHTML = "<p>No specific image details available.</p>";
  }

  failedResults.forEach((result) => {
    const file = selectedFiles[result.index];
    const url = file ? URL.createObjectURL(file) : "";
    const item = document.createElement("div");
    item.className = "modal-item";
    item.innerHTML = `
      <img src="${url}" alt="Image ${result.index + 1}" />
      <div class="info">
        <div class="error">Image ${result.index + 1}: ${result.reason || "Failed validation"}</div>
        ${result.metrics ? `<div class="metrics">${formatMetrics(result.metrics)}</div>` : ""}
      </div>
    `;
    validationModalBody.appendChild(item);
  });

  validationModal.classList.remove("hidden");
}

function formatMetrics(metrics) {
  return Object.entries(metrics)
    .map(([key, value]) => `${key}: ${value}`)
    .join("<br>");
}

function populateReview(listing, duplicateWarning) {
  titleInput.value = listing.title || "";
  descriptionInput.value = listing.description || "";
  detectedCategoryInput.value = listing.detectedCategory || "";

  if (duplicateWarning?.matches?.length) {
    duplicateBanner.classList.remove("hidden");
    duplicateBanner.innerHTML = `
      <h4>Possible duplicate${duplicateWarning.matches.length > 1 ? "s" : ""} detected</h4>
      <ul>
        ${duplicateWarning.matches
          .map(
            (m) =>
              `<li>${m.title || "Untitled"} (${m.matchType}${
                m.textSimilarity ? `, score ${m.textSimilarity}` : ""
              })</li>`
          )
          .join("")}
      </ul>
    `;
  } else {
    duplicateBanner.classList.add("hidden");
    duplicateBanner.innerHTML = "";
  }
}

regenerateBtn.addEventListener("click", async () => {
  if (!currentSessionId) return;
  regenerateBtn.disabled = true;
  setStatus(reviewStatus, "Regenerating...", "info");

  try {
    const res = await fetch(`/api/products/${currentSessionId}/regenerate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: regenInstruction.value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Regeneration failed");

    titleInput.value = data.generatedListing.title || "";
    descriptionInput.value = data.generatedListing.description || "";
    detectedCategoryInput.value = data.generatedListing.detectedCategory || "";
    setStatus(reviewStatus, "Listing regenerated.", "success");
  } catch (err) {
    setStatus(reviewStatus, err.message, "error");
  } finally {
    regenerateBtn.disabled = false;
  }
});

approveBtn.addEventListener("click", async () => {
  if (!currentSessionId) return;
  approveBtn.disabled = true;
  setStatus(reviewStatus, "Publishing...", "info");

  try {
    const res = await fetch(`/api/products/${currentSessionId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: titleInput.value,
        description: descriptionInput.value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Approval failed");

    setStatus(reviewStatus, `Published! Product ID: ${data.productId}`, "success");
    reviewSection.classList.add("hidden");
    uploadForm.reset();
    selectedFiles = [];
    primaryIndex = 0;
    previewGrid.innerHTML = "";
    fileCount.textContent = "No images selected";
    currentSessionId = null;
    loadCatalog();
  } catch (err) {
    setStatus(reviewStatus, err.message, "error");
  } finally {
    approveBtn.disabled = false;
  }
});

async function loadCatalog() {
  catalogTableBody.innerHTML = "";
  setStatus(catalogStatus, "Loading catalog...", "info");

  try {
    const res = await fetch("/api/products");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to load catalog");

    if (!data.products?.length) {
      setStatus(catalogStatus, "No products published yet.", "info");
      return;
    }

    data.products.forEach((p) => {
      const row = document.createElement("tr");
      const thumb = p.thumbnailUrl
        ? `<img class="catalog-thumb" src="${p.thumbnailUrl}" alt="" />`
        : '<span class="catalog-thumb" style="display:inline-block;"></span>';
      row.innerHTML = `
        <td>${thumb}</td>
        <td>${p.title || "Untitled"}</td>
        <td>${p.category || "-"}</td>
        <td>${p.createdAt ? new Date(p.createdAt).toLocaleString() : "-"}</td>
      `;
      catalogTableBody.appendChild(row);
    });

    setStatus(catalogStatus, `${data.products.length} product(s) found.`, "success");
  } catch (err) {
    setStatus(catalogStatus, err.message, "error");
  }
}

refreshCatalogBtn.addEventListener("click", loadCatalog);

loadCatalog();

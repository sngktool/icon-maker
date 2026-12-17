// ================================
// FrameLab User Interface
// ================================

// ▼ Worker API
const WORKER_LIST_API = "https://framelab.sngk-tool.workers.dev?mode=list";

// ▼ DOM elements
const imageInput = document.getElementById("imageInput");
const frameSelect = document.getElementById("frameSelect");
const frameOptions = document.getElementById("frameOptions");
const selectedFrameName = document.getElementById("selectedFrameName");
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const saveBtn = document.getElementById("saveBtn");

const resetBtn = document.getElementById("resetBtn");

// ▼ Image objects / frame data
let baseImage = null;
let frameImage = null;
let frames = [];
let selectedFrameUrl = "";
let frameLoadToken = 0;

// ▼ 外側透明領域のマスク
let frameOuterMask = null;
let frameMaskStatus = "none"; // "ready" / "ambiguous" / "none"

// ▼ Transform parameters
let scale = 1;
let minScale = 0.3;
let maxScale = 4;
let offsetX = 0;
let offsetY = 0;

// ================================
// ▼ Fetch frame list from Worker
// ================================
async function loadFrames() {
  try {
    const res = await fetch(WORKER_LIST_API, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    if (!data.success || !data.data || !Array.isArray(data.data.frames)) {
      throw new Error("フレーム一覧の形式が正しくありません。");
    }

    frames = data.data.frames.filter(frame => frame && frame.url);
    renderFrameOptions();

    // 画像が先に選択されていた場合も、最初のフレームを自動適用
    if (baseImage && !selectedFrameUrl && frames.length > 0) {
      selectFrame(frames[0].url);
    }
  } catch (err) {
    console.error("フレーム一覧取得エラー:", err);
    frames = [];
    renderFrameOptions();
  }
}

// ================================
// ▼ Frame thumbnails
// ================================
function renderFrameOptions() {
  frameOptions.replaceChildren();
  frameSelect.innerHTML = '<option value="">未選択</option>';

  frames.forEach((frame) => {
    const name = frame.displayName || frame.filename || "名称未設定";

    const option = document.createElement("option");
    option.value = frame.url;
    option.textContent = name;
    frameSelect.appendChild(option);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "frame-option";
    button.setAttribute("aria-pressed", String(frame.url === selectedFrameUrl));
    button.setAttribute("aria-label", name);

    const image = document.createElement("img");
    image.src = frame.url;
    image.alt = "";
    image.loading = "lazy";
    image.crossOrigin = "anonymous";

    const caption = document.createElement("span");
    caption.textContent = name;

    button.append(image, caption);
    button.addEventListener("click", () => selectFrame(frame.url));
    frameOptions.appendChild(button);
  });

  updateSelectedFrameUI();
}

function updateSelectedFrameUI() {
  frameSelect.value = selectedFrameUrl;
  const selectedFrame = frames.find(frame => frame.url === selectedFrameUrl);
  if (selectedFrame) {
    const name = selectedFrame.displayName || selectedFrame.filename || "名称未設定";
    selectedFrameName.textContent = `フレーム名：${name}`;
    selectedFrameName.hidden = false;
  } else {
    selectedFrameName.textContent = "";
    selectedFrameName.hidden = true;
  }
  frameOptions.querySelectorAll(".frame-option").forEach((button, index) => {
    const frame = frames[index];
    button.setAttribute("aria-pressed", String(Boolean(frame && frame.url === selectedFrameUrl)));
  });
}

// ================================
// ▼ Detect outer transparent area
// ================================
// 画像の外周につながっている透明部分だけを検出します。
// 三日月型など、内側との境界が曖昧な場合は加工せず、写真のはみ出しを許容します。
function solve3x3(matrix, vector) {
  const a = matrix.map((row, i) => [...row, vector[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-9) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];

    const divisor = a[col][col];
    for (let j = col; j < 4; j++) a[col][j] /= divisor;

    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      for (let j = col; j < 4; j++) a[row][j] -= factor * a[col][j];
    }
  }
  return [a[0][3], a[1][3], a[2][3]];
}

function fitCircle(points) {
  if (points.length < 12) return null;

  let sumX = 0, sumY = 0, sumXX = 0, sumYY = 0, sumXY = 0;
  let sumXXX = 0, sumYYY = 0, sumXYY = 0, sumXXY = 0;

  for (const p of points) {
    const x = p.x, y = p.y;
    const xx = x * x, yy = y * y;
    sumX += x; sumY += y;
    sumXX += xx; sumYY += yy; sumXY += x * y;
    sumXXX += xx * x; sumYYY += yy * y;
    sumXYY += x * yy; sumXXY += xx * y;
  }

  const n = points.length;
  const solution = solve3x3(
    [[sumXX, sumXY, sumX], [sumXY, sumYY, sumY], [sumX, sumY, n]],
    [-(sumXXX + sumXYY), -(sumXXY + sumYYY), -(sumXX + sumYY)]
  );
  if (!solution) return null;

  const cx = -solution[0] / 2;
  const cy = -solution[1] / 2;
  const radiusSquared = cx * cx + cy * cy - solution[2];
  if (!(radiusSquared > 0)) return null;

  return { cx, cy, radius: Math.sqrt(radiusSquared) };
}

// 外周の輪郭点から円を推定する。
// 円周が上・下・左・右のどこで途切れていても、残っている弧を使う。
function buildOuterTransparentMask(image) {
  const w = image.naturalWidth;
  const h = image.naturalHeight;
  if (!w || !h) return { status: "none", canvas: null };

  const source = document.createElement("canvas");
  source.width = w;
  source.height = h;
  const sourceCtx = source.getContext("2d", { willReadFrequently: true });
  sourceCtx.drawImage(image, 0, 0, w, h);

  let pixels;
  try {
    pixels = sourceCtx.getImageData(0, 0, w, h).data;
  } catch (error) {
    console.warn("フレームの透明領域を判定できないため、通常表示にします。", error);
    return { status: "ambiguous", canvas: null };
  }

  // 四隅が不透明なら、背景画像を含むフレームとして背景を維持する
  const corners = [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]];
  let opaqueCorners = 0;
  for (const [x, y] of corners) {
    if (pixels[(y * w + x) * 4 + 3] > 16) opaqueCorners++;
  }
  if (opaqueCorners >= 2) return { status: "none", canvas: null };

  const alphaAt = (x, y) => pixels[(y * w + x) * 4 + 3];
  const edgePoints = [];
  const step = Math.max(1, Math.floor(Math.min(w, h) / 450));

  // 透明領域に接している不透明画素を輪郭候補として抽出
  for (let y = 1; y < h - 1; y += step) {
    for (let x = 1; x < w - 1; x += step) {
      if (alphaAt(x, y) <= 16) continue;
      if (
        alphaAt(x - 1, y) <= 16 || alphaAt(x + 1, y) <= 16 ||
        alphaAt(x, y - 1) <= 16 || alphaAt(x, y + 1) <= 16
      ) {
        edgePoints.push({ x, y });
      }
    }
  }

  if (edgePoints.length < 40) {
    return { status: "ambiguous", canvas: null };
  }

  // 仮中心から見た各角度方向で、最も外側にある輪郭点を選ぶ。
  // 内側の写真窓の輪郭や装飾の内側を、外周として拾いにくくする。
  const originX = (w - 1) / 2;
  const originY = (h - 1) / 2;
  const binCount = 180;
  const bins = Array.from({ length: binCount }, () => null);

  for (const p of edgePoints) {
    const dx = p.x - originX;
    const dy = p.y - originY;
    const angle = (Math.atan2(dy, dx) + Math.PI) / (Math.PI * 2);
    const index = Math.min(binCount - 1, Math.floor(angle * binCount));
    const distance = dx * dx + dy * dy;
    if (!bins[index] || distance > bins[index].distance) {
      bins[index] = { x: p.x, y: p.y, distance };
    }
  }

  let points = bins.filter(Boolean).map(({ x, y }) => ({ x, y }));
  if (points.length < 28) {
    return { status: "ambiguous", canvas: null };
  }

  // 初回フィット後、円周から大きく外れた装飾の突起を除外して再フィット
  let circle = fitCircle(points);
  if (!circle) return { status: "ambiguous", canvas: null };

  for (let iteration = 0; iteration < 3; iteration++) {
    const residuals = points.map(p =>
      Math.abs(Math.hypot(p.x - circle.cx, p.y - circle.cy) - circle.radius)
    ).sort((a, b) => a - b);

    const median = residuals[Math.floor(residuals.length * 0.5)];
    const tolerance = Math.max(Math.min(w, h) * 0.012, median * 2.8);
    const inliers = points.filter(p =>
      Math.abs(Math.hypot(p.x - circle.cx, p.y - circle.cy) - circle.radius) <= tolerance
    );

    if (inliers.length < 24 || inliers.length / points.length < 0.42) {
      return { status: "ambiguous", canvas: null };
    }

    const refined = fitCircle(inliers);
    if (!refined) return { status: "ambiguous", canvas: null };
    circle = refined;
    points = inliers;
  }

  // 円周の広い範囲に点が分布しているか確認。
  // 一方向の短い弧だけでは円を確定せず、誤切り抜きを避ける。
  const occupiedAngles = new Set(points.map(p => {
    const angle = (Math.atan2(p.y - circle.cy, p.x - circle.cx) + Math.PI) / (Math.PI * 2);
    return Math.floor(angle * 36) % 36;
  }));
  if (occupiedAngles.size < 10) {
    return { status: "ambiguous", canvas: null };
  }

  const minDimension = Math.min(w, h);
  if (
    circle.cx < -minDimension * 0.12 || circle.cx > w + minDimension * 0.12 ||
    circle.cy < -minDimension * 0.12 || circle.cy > h + minDimension * 0.12 ||
    circle.radius < minDimension * 0.35 || circle.radius > minDimension * 0.62
  ) {
    return { status: "ambiguous", canvas: null };
  }

  // 推定した円周より少し内側を写真の表示範囲にする
  // 中心位置は推定値から動かさず、半径だけを控えめに縮小する。
  const centerX = circle.cx;
  const centerY = circle.cy;
  const radius = circle.radius * 0.98;
  const mask = document.createElement("canvas");
  mask.width = w;
  mask.height = h;
  const maskCtx = mask.getContext("2d");
  const maskData = maskCtx.createImageData(w, h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - centerX;
      const dy = y - centerY;
      if (dx * dx + dy * dy > radius * radius) {
        const k = (y * w + x) * 4;
        maskData.data[k] = 255;
        maskData.data[k + 1] = 255;
        maskData.data[k + 2] = 255;
        maskData.data[k + 3] = 255;
      }
    }
  }

  maskCtx.putImageData(maskData, 0, 0);
  return { status: "ready", canvas: mask };
}

// 写真だけを一時キャンバスに描き、外側透明領域を除去してから合成する。
// 保存時の白背景まで消してしまわないよう、destination-outは写真レイヤー内だけで使う。
function drawPhotoWithOuterMask(targetCtx, targetWidth, targetHeight, image, x, y, width, height) {
  if (!frameOuterMask || frameMaskStatus !== "ready") {
    targetCtx.drawImage(image, x, y, width, height);
    return;
  }

  const photoLayer = document.createElement("canvas");
  photoLayer.width = targetWidth;
  photoLayer.height = targetHeight;
  const photoCtx = photoLayer.getContext("2d");

  photoCtx.drawImage(image, x, y, width, height);
  photoCtx.globalCompositeOperation = "destination-out";
  photoCtx.drawImage(frameOuterMask, 0, 0, targetWidth, targetHeight);
  photoCtx.globalCompositeOperation = "source-over";

  targetCtx.drawImage(photoLayer, 0, 0);
}

function selectFrame(url) {
  selectedFrameUrl = url || "";
  frameImage = null;
  frameOuterMask = null;
  frameMaskStatus = "none";
  const token = ++frameLoadToken;
  updateSelectedFrameUI();

  if (!url) {
    redraw();
    return;
  }

  const nextImage = new Image();
  nextImage.crossOrigin = "anonymous";
  nextImage.onload = () => {
    if (token !== frameLoadToken) return;

    frameImage = nextImage;
    const result = buildOuterTransparentMask(nextImage);
    frameMaskStatus = result.status;
    frameOuterMask = result.canvas;

    if (frameMaskStatus === "ambiguous") {
      console.info("このフレームは透明領域の内外を判別できないため、通常表示にします。");
    }

    redraw();
  };

  nextImage.onerror = () => {
    if (token !== frameLoadToken) return;
    console.error("フレーム画像を読み込めませんでした:", url);
    frameImage = null;
    frameOuterMask = null;
    frameMaskStatus = "none";
    selectedFrameUrl = "";
    updateSelectedFrameUI();
    redraw();
  };

  const separator = url.includes("?") ? "&" : "?";
  nextImage.src = `${url}${separator}t=${Date.now()}`;
}

// ================================
// ▼ Canvas resizing
// ================================
function resizeCanvas() {
  const size = canvas.clientWidth;
  if (!size) return;
  if (canvas.width === size && canvas.height === size) return;

  canvas.width = size;
  canvas.height = size;
  redraw();
}


// LINE案内のURLコピー（Clipboard APIが使えない場合は選択状態にする）
const lineGuideCopyButton = document.getElementById("lineGuideCopy");
if (lineGuideCopyButton) {
  lineGuideCopyButton.addEventListener("click", async () => {
    const urlField = document.getElementById("lineGuideUrl");
    const status = document.getElementById("lineGuideCopyStatus");
    urlField.focus();
    urlField.select();
    urlField.setSelectionRange(0, urlField.value.length);

    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(urlField.value);
      } else if (!document.execCommand("copy")) {
        throw new Error("copy unavailable");
      }
      status.textContent = "コピーしました！ブラウザのアドレス欄に貼り付けて開いてください。";
      status.hidden = false;
    } catch (error) {
      status.textContent = "自動コピーできませんでした。上のURLを長押ししてコピーしてください。";
      status.hidden = false;
    }
  });
}

window.addEventListener("DOMContentLoaded", () => {
  loadFrames();
  requestAnimationFrame(resizeCanvas);

  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("line")) {
    document.body.classList.add("line-browser");

    const lineGuide = document.getElementById("lineGuide");
    lineGuide.style.display = "block";
    lineGuide.classList.add("line-guide-line");
  }
});

window.addEventListener("resize", resizeCanvas);

// ================================
// ▼ Load baseImage
// ================================
imageInput.addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onerror = () => alert("画像を読み込めませんでした。");
  reader.onload = () => {
    const nextImage = new Image();
    nextImage.onload = () => {
      baseImage = nextImage;

      const cw = canvas.width;
      const ch = canvas.height;
      const iw = baseImage.width;
      const ih = baseImage.height;

      const fitScale = Math.min(cw / iw, ch / ih);
      scale = fitScale;
      minScale = fitScale * 0.3;
      offsetX = cw / 2 - (iw * scale) / 2;
      offsetY = ch / 2 - (ih * scale) / 2;

      // 選択済みフレームがなければ、最初の登録フレームを自動適用
      if (!selectedFrameUrl && frames.length > 0) {
        selectFrame(frames[0].url);
      } else {
        redraw();
      }
    };
    nextImage.onerror = () => alert("画像を読み込めませんでした。");
    nextImage.src = reader.result;
  };
  reader.readAsDataURL(file);
});

// ================================
// ▼ Pinch distance / center
// ================================
function getDistance(touches) {
  const dx = touches[0].clientX - touches[1].clientX;
  const dy = touches[0].clientY - touches[1].clientY;
  return Math.sqrt(dx * dx + dy * dy);
}

function getCenter(touches) {
  return {
    x: (touches[0].clientX + touches[1].clientX) / 2,
    y: (touches[0].clientY + touches[1].clientY) / 2
  };
}

let isDragging = false;
let lastX = null;
let lastY = null;
let lastDist = null;

// ================================
// ▼ Touch: drag / pinch zoom
// ================================
canvas.addEventListener("touchstart", (e) => {
  const rect = canvas.getBoundingClientRect();

  if (e.touches.length === 1) {
    isDragging = true;
    lastX = e.touches[0].clientX - rect.left;
    lastY = e.touches[0].clientY - rect.top;
  } else if (e.touches.length === 2) {
    isDragging = false;
    lastDist = getDistance(e.touches);
  }
}, { passive: true });

canvas.addEventListener("touchmove", (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();

  if (e.touches.length === 2) {
    const dist = getDistance(e.touches);
    const center = getCenter(e.touches);
    const cx = center.x - rect.left;
    const cy = center.y - rect.top;

    if (lastDist === null) lastDist = dist;
    const oldScale = scale;
    const delta = (dist - lastDist) * 0.004;
    scale = Math.max(minScale, Math.min(maxScale, scale + delta));

    const zoomRatio = scale / oldScale;
    offsetX = cx - (cx - offsetX) * zoomRatio;
    offsetY = cy - (cy - offsetY) * zoomRatio;

    lastDist = dist;
    redraw();
    return;
  }

  if (e.touches.length === 1 && isDragging) {
    const x = e.touches[0].clientX - rect.left;
    const y = e.touches[0].clientY - rect.top;
    offsetX += x - lastX;
    offsetY += y - lastY;
    lastX = x;
    lastY = y;
    redraw();
  }
}, { passive: false });

canvas.addEventListener("touchend", (e) => {
  if (e.touches.length === 1) {
    const rect = canvas.getBoundingClientRect();
    lastX = e.touches[0].clientX - rect.left;
    lastY = e.touches[0].clientY - rect.top;
    isDragging = true;
  } else {
    isDragging = false;
    lastX = null;
    lastY = null;
  }
  lastDist = null;
});

// ================================
// ▼ PC: Drag move
// ================================
canvas.addEventListener("mousedown", (e) => {
  if (e.button !== 0) return;
  const rect = canvas.getBoundingClientRect();
  isDragging = true;
  lastX = e.clientX - rect.left;
  lastY = e.clientY - rect.top;
});

canvas.addEventListener("mousemove", (e) => {
  if (!isDragging) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;

  offsetX += x - lastX;
  offsetY += y - lastY;
  lastX = x;
  lastY = y;
  redraw();
});

window.addEventListener("mouseup", () => { isDragging = false; });
canvas.addEventListener("mouseleave", () => { isDragging = false; });

// ================================
// ▼ PC: Wheel zoom
// ================================
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;

  const oldScale = scale;
  const delta = e.deltaY > 0 ? -0.05 : 0.05;
  scale = Math.max(minScale, Math.min(maxScale, scale + delta));
  const zoomRatio = scale / oldScale;

  offsetX = mx - (mx - offsetX) * zoomRatio;
  offsetY = my - (my - offsetY) * zoomRatio;
  redraw();
}, { passive: false });

// ================================
// ▼ Drawing process
// ================================
function redraw() {
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (baseImage) {
    const drawW = baseImage.width * scale;
    const drawH = baseImage.height * scale;
    drawPhotoWithOuterMask(
      ctx, canvas.width, canvas.height,
      baseImage, offsetX, offsetY, drawW, drawH
    );
  }

  if (frameImage && frameImage.complete && frameImage.naturalWidth > 0) {
    ctx.drawImage(frameImage, 0, 0, canvas.width, canvas.height);
  }
}

// ================================
// ▼ High-resolution save（Safari＝表示のみ）
// ================================
function saveHighRes() {
  if (!baseImage) {
    alert("画像が選択されていません。");
    return;
  }

  const scaleFactor = 3;
  const saveCanvas = document.createElement("canvas");
  saveCanvas.width = canvas.width * scaleFactor;
  saveCanvas.height = canvas.height * scaleFactor;
  const sctx = saveCanvas.getContext("2d");

  // 既存仕様を維持：保存画像の背景は白
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(0, 0, saveCanvas.width, saveCanvas.height);

  const drawW = baseImage.width * scale * scaleFactor;
  const drawH = baseImage.height * scale * scaleFactor;
  const x = offsetX * scaleFactor;
  const y = offsetY * scaleFactor;

  drawPhotoWithOuterMask(
    sctx, saveCanvas.width, saveCanvas.height,
    baseImage, x, y, drawW, drawH
  );

  if (frameImage && frameImage.complete && frameImage.naturalWidth > 0) {
    sctx.drawImage(frameImage, 0, 0, saveCanvas.width, saveCanvas.height);
  }

  const now = new Date();
  const filename =
    `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}` +
    `${String(now.getDate()).padStart(2, "0")}_` +
    `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}` +
    `${String(now.getSeconds()).padStart(2, "0")}.png`;

  const ua = navigator.userAgent;
  const isSafari = /^((?!chrome|android).)*safari/i.test(ua);

  if (isSafari) {
    saveCanvas.toBlob((blob) => {
      if (!blob) {
        alert("画像を保存できませんでした。");
        return;
      }
      const blobURL = URL.createObjectURL(blob);
      window.location.href = blobURL;
      alert("Safariでは画像が表示されます。表示された画像を長押しして保存してください。");
    }, "image/png");
    return;
  }

  saveCanvas.toBlob((blob) => {
    if (!blob) {
      alert("画像を保存できませんでした。");
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, "image/png");
}

// ================================
// ▼ Full reset
// ================================
resetBtn.addEventListener("click", () => {
  baseImage = null;
  frameImage = null;
  frameOuterMask = null;
  frameMaskStatus = "none";
  selectedFrameUrl = "";
  frameLoadToken++;

  scale = 1;
  minScale = 0.3;
  offsetX = 0;
  offsetY = 0;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  imageInput.value = "";
  frameSelect.value = "";
  updateSelectedFrameUI();
});

// ================================
// ▼ Save button
// ================================
saveBtn.addEventListener("click", saveHighRes);

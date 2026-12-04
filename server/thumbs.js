"use strict";
/**
 * 缩略图：用 sharp 生成 webp 缓存到磁盘，第二次访问直接读缓存。
 * RAW（NEF/DNG 等）sharp 读不了，先用 exiftool 把文件里内嵌的 JPEG 预览抠出来再缩放。
 */
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const sharp = require("sharp");
const lib = require("./library");
const edits = require("./edits");
const {
  createThumbScheduler,
  isThumbJobCancelled,
} = require("./thumb-scheduler");

/* libvips 读完一张原图，会把文件句柄 / 内存映射留着（它默认缓存最近用过的文件）。
   留着的话，系统就不许把这张照片「移动」进回收站 —— 删照片会莫名失败，
   而普通删除（DeleteFile）却能成功，特别难查。
   这边的缩略图本来就落盘缓存了，不需要 libvips 再缓存一份，直接关掉。 */
sharp.cache(false);

const THUMB_DIR = lib.THUMB_DIR;
const PREVIEW_DIR = lib.PREVIEW_DIR;
const EDIT_DIR = lib.EDIT_DIR;
const SIZES = [48, 128, 200, 400, 600, 800, 1600];
const ATLAS_THUMB_SIZE = 48;
const ATLAS_CELL_SIZE = 48;
const ATLAS_COLUMNS = 8;
const ATLAS_CONCURRENCY = 6;
const ATLAS_FORMAT_VERSION = 3;
const inflight = new Map();
const posterInflight = new Map();
const atlasInflight = new Map();

/* 所有缩略图生成都过这道闸门：可见区（前台）永远优先，后台预生成只吃剩下的名额。
   详见 thumb-scheduler.js。 */
const thumbScheduler = createThumbScheduler();

/* 权重按「大概要吃掉多少 CPU」给：视频要 ffmpeg 抽帧，RAW 要 exiftool 抠内嵌预览，
   普通 JPEG 最快。一个名额大致等于一张普通照片的工作量。 */
function thumbJobWeight(item) {
  if (item?.kind === "video") return 3;
  if (item?.path && lib.isRaw(item.path)) return 2;
  return 1;
}

/**
 * 统一入口：按 key 去重 + 排队 + 开工。
 * lane = "interactive"（默认）表示用户正在看，排前台；
 * lane = "background" 表示预热，只用空闲名额，并且可以随连接断开一起取消。
 */
function runThumbJob(key, lane, weight, signal, task) {
  const existing = inflight.get(key);
  if (existing) {
    /* 后台预热排到一半、用户正好滚到这一格：提到前台队首，
       顺便脱离那一批的取消信号，别把用户正在等的图给取消掉。 */
    if (lane !== "background") thumbScheduler.promote(key);
    return existing;
  }
  const job = thumbScheduler.submit({ key, lane, weight, signal, task });
  inflight.set(key, job);
  const clear = () => {
    if (inflight.get(key) === job) inflight.delete(key);
  };
  job.then(clear, clear);
  return job;
}

/* ffmpeg 用来给视频抽一张封面；放在项目 vendor 目录里，或者用 FFMPEG_PATH 指定 */
const FFMPEG = [
  process.env.FFMPEG_PATH,
  path.join(__dirname, "..", "vendor", "ffmpeg.exe"),
  path.join(__dirname, "..", "node_modules", "ffmpeg-static", "ffmpeg.exe"),
  "ffmpeg",
]
  .filter(Boolean)
  .find((p) => p === "ffmpeg" || fs.existsSync(p));

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const { signal, ...execOptions } = opts;
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", abort);
      resolve(value);
    };
    const child = require("node:child_process").execFile(
      cmd,
      args,
      {
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "buffer",
        ...execOptions,
      },
      (err, stdout) => finish(err && !stdout ? null : stdout),
    );
    const abort = () => {
      try {
        child.kill();
      } catch {}
      finish(null);
    };
    signal?.addEventListener?.("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

const exists = (p) => {
  try {
    return fs.statSync(p).size > 0;
  } catch {
    return false;
  }
};

async function rawPreviewOrientation(item) {
  const direct = Number(item?.orientation);
  if (direct >= 1 && direct <= 8) return direct;
  const itemId = Number(item?.id);
  if (Number.isInteger(itemId)) {
    const stored = Number(lib.getItem(itemId)?.orientation);
    if (stored >= 1 && stored <= 8) return stored;
  }
  if (!item?.path) return 1;
  const argfile = lib.writeArgfile([item.path], `orient${item.id || "raw"}`);
  try {
    const raw = await lib.runExiftool([
      "-j",
      "-n",
      "-Orientation",
      "-@",
      argfile,
    ]);
    const orientation = Number(JSON.parse(raw || "[]")[0]?.Orientation);
    return orientation >= 1 && orientation <= 8 ? orientation : 1;
  } catch {
    return 1;
  } finally {
    try {
      fs.unlinkSync(argfile);
    } catch {}
  }
}

async function applyPreviewOrientation(file, orientation) {
  if (orientation < 2 || orientation > 8) return;
  const argfile = lib.writeArgfile(
    [
      "-overwrite_original",
      "-m",
      `-EXIF:Orientation#=${orientation}`,
      path.resolve(file),
    ],
    `orient-write-${Date.now()}`,
  );
  let result;
  try {
    result = await lib.runExiftoolDetailed(["-@", argfile]);
  } finally {
    try {
      fs.unlinkSync(argfile);
    } catch {}
  }
  if (!result.ok) throw new Error("无法写入 RAW 预览方向");
}

/** 从 RAW / HEIC 里抠出分辨率最高的内嵌预览图，结果缓存到磁盘 */
async function extractEmbeddedPreview(item) {
  const orientation = await rawPreviewOrientation(item);
  const out = path.join(PREVIEW_DIR, `${item.id}-raw-v3-${orientation}.jpg`);
  try {
    await fsp.access(out);
    return out;
  } catch {
    /* 还没抽过，往下走 */
  }
  await fsp.mkdir(PREVIEW_DIR, { recursive: true });
  const argfile = lib.writeArgfile([item.path], `prev${item.id}`);
  let tmp = "";
  try {
    const candidates = [];
    for (const tag of [
      "-JpgFromRaw",
      "-OtherImage",
      "-PreviewImage",
      "-ThumbnailImage",
    ]) {
      const buf = await lib.runExiftool(["-b", tag, "-@", argfile], {
        encoding: "buffer",
      });
      if (!Buffer.isBuffer(buf) || buf.length < 1024) continue;
      /* exiftool 偶尔会在二进制前面带上别的字节，从 JPEG 文件头开始截 */
      const soi = buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
      const data = soi > 0 ? buf.subarray(soi) : buf;
      if (data.length < 1024) continue;
      try {
        const metadata = await sharp(data, { failOn: "none" }).metadata();
        const width = Number(metadata.width) || 0;
        const height = Number(metadata.height) || 0;
        candidates.push({
          data,
          score: width * height,
          bytes: data.length,
        });
      } catch {}
    }
    const best = candidates.sort(
      (a, b) => b.score - a.score || b.bytes - a.bytes,
    )[0];
    if (!best) return null;
    tmp = out + ".part.jpg";
    await fsp.writeFile(tmp, best.data);
    await applyPreviewOrientation(tmp, orientation);
    await fsp.rename(tmp, out);
    tmp = "";
    return out;
  } catch {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    return null;
  } finally {
    try {
      fs.unlinkSync(argfile);
    } catch {}
  }
}

async function render(inputPath, size, outPath, fit = "cover") {
  const tmp = outPath + ".part";
  await sharp(inputPath, { failOn: "none", limitInputPixels: false })
    .rotate()
    .resize({
      width: size,
      height: size,
      fit,
      position: "attention",
      withoutEnlargement: true,
    })
    .webp({ quality: 82 })
    .toFile(tmp);
  await fsp.rename(tmp, outPath);
}

/**
 * 照片墙专用缩略图：从原图或可读取预览中按归一化正方形裁剪，
 * 输出独立缓存，不改变普通图库使用的缩略图。
 */
async function renderPhotoWallCrop(inputPath, size, outPath, crop) {
  const tmp = outPath + ".part";
  const source = sharp(inputPath, { failOn: "none", limitInputPixels: false });
  const metadata = await source.metadata();
  const orientation = Number(metadata.orientation) || 1;
  const rotatedWidth =
    orientation >= 5 && orientation <= 8
      ? Number(metadata.height) || 0
      : Number(metadata.width) || 0;
  const rotatedHeight =
    orientation >= 5 && orientation <= 8
      ? Number(metadata.width) || 0
      : Number(metadata.height) || 0;
  if (!(rotatedWidth > 0 && rotatedHeight > 0)) throw new Error("照片尺寸无效");
  const normalized = {
    x: Math.min(1, Math.max(0, Number(crop?.x) || 0.5)),
    y: Math.min(1, Math.max(0, Number(crop?.y) || 0.5)),
    size: Math.min(1, Math.max(0.5, Number(crop?.size) || 1)),
  };
  const shortEdge = Math.min(rotatedWidth, rotatedHeight);
  const square = Math.max(1, Math.round(shortEdge * normalized.size));
  const centerX = normalized.x * rotatedWidth;
  const centerY = normalized.y * rotatedHeight;
  const left = Math.round(
    Math.min(rotatedWidth - square, Math.max(0, centerX - square / 2)),
  );
  const top = Math.round(
    Math.min(rotatedHeight - square, Math.max(0, centerY - square / 2)),
  );
  await source
    .rotate()
    .extract({ left, top, width: square, height: square })
    .resize({
      width: size,
      height: size,
      fit: "cover",
      withoutEnlargement: true,
    })
    .webp({ quality: size >= 1600 ? 91 : 86 })
    .toFile(tmp);
  await fsp.rename(tmp, outPath);
}

/**
 * 纵向画廊派生图：按固定宽高比从原图取最大可用区域。
 * 9:16 保底边，其余居中；输出本身已经是目标比例。
 */
async function renderFixedWallCrop(inputPath, size, outPath, crop) {
  const tmp = outPath + ".part";
  const source = sharp(inputPath, { failOn: "none", limitInputPixels: false });
  const metadata = await source.metadata();
  const orientation = Number(metadata.orientation) || 1;
  const rotatedWidth =
    orientation >= 5 && orientation <= 8
      ? Number(metadata.height) || 0
      : Number(metadata.width) || 0;
  const rotatedHeight =
    orientation >= 5 && orientation <= 8
      ? Number(metadata.width) || 0
      : Number(metadata.height) || 0;
  if (!(rotatedWidth > 0 && rotatedHeight > 0)) throw new Error("照片尺寸无效");
  const aspect = Math.min(4, Math.max(0.25, Number(crop?.aspect) || 1));
  let width = rotatedWidth;
  let height = Math.round(width / aspect);
  if (height > rotatedHeight) {
    height = rotatedHeight;
    width = Math.round(height * aspect);
  }
  width = Math.max(1, Math.min(rotatedWidth, width));
  height = Math.max(1, Math.min(rotatedHeight, height));
  const left = Math.round(
    Math.min(rotatedWidth - width, (rotatedWidth - width) / 2),
  );
  const top =
    crop?.anchor === "bottom"
      ? Math.max(0, rotatedHeight - height)
      : Math.round(
          Math.min(rotatedHeight - height, (rotatedHeight - height) / 2),
        );
  const outputWidth = Math.max(1, Math.round(size));
  const outputHeight = Math.max(1, Math.round(outputWidth / aspect));
  await source
    .rotate()
    .extract({ left, top, width, height })
    .resize({
      width: outputWidth,
      height: outputHeight,
      fit: "cover",
      withoutEnlargement: true,
    })
    .webp({ quality: size >= 1600 ? 91 : 86 })
    .toFile(tmp);
  await fsp.rename(tmp, outPath);
}

/** 视频封面：从视频开头抽第一帧。相簿缩略图和查看器开场图共用这一张。 */
async function videoPoster(item) {
  const out = path.join(PREVIEW_DIR, `${item.id}-first.jpg`);
  if (exists(out)) return out;
  if (posterInflight.has(item.id)) return posterInflight.get(item.id);
  const job = (async () => {
    await fsp.mkdir(PREVIEW_DIR, { recursive: true });
    /* 注意：ffmpeg 靠扩展名判断输出格式，临时文件也得是 .jpg 结尾 */
    const tmp = out.replace(/\.jpg$/, ".part.jpg");
    await run(FFMPEG, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      item.path,
      "-map",
      "0:v:0",
      "-an",
      "-sn",
      "-frames:v",
      "1",
      "-vf",
      "scale='min(1600,iw)':-2",
      "-y",
      tmp,
    ]);
    if (!exists(tmp)) return null;
    await fsp.rename(tmp, out);
    return out;
  })();
  posterInflight.set(item.id, job);
  try {
    return await job;
  } finally {
    posterInflight.delete(item.id);
  }
}

async function videoOpeningPoster(item) {
  const poster = item ? lib.getVideoPoster(item.id) : null;
  if (poster) {
    try {
      const file = await ensureVideoPosterThumb(item, 1600, "inside", poster);
      if (file) return file;
    } catch {
      /* 自定义帧暂时生成失败时继续使用标准开场封面。 */
    }
  }
  /* 裁剪后查看器的开场图也要与相簿封面一致，不能先闪一下未裁剪画面。 */
  if (Number(item?.editRevision) > 0) {
    const edit = lib.getItemEdit(item.id);
    if (edit) return ensureEditedThumb(item, 1600, "inside", edit);
  }
  return videoPoster(item);
}

/** 借 Windows 自带的解码器转一张 JPEG：HEIC、TIFF 这些 sharp 读不了的格式靠它 */
async function windowsJpeg(
  item,
  { maxEdge = 2560, quality = 88, suffix = "", signal = null } = {},
) {
  const out = path.join(PREVIEW_DIR, `${item.id}${suffix}.jpg`);
  if (exists(out)) return out;
  await fsp.mkdir(PREVIEW_DIR, { recursive: true });
  const tmp = out + ".part";
  const q = (p) => `'${String(p).replace(/'/g, "''")}'`;
  const script = [
    "Add-Type -AssemblyName PresentationCore",
    `$src = ${q(item.path)}`,
    `$dst = ${q(tmp)}`,
    "try {",
    "  $dec = [System.Windows.Media.Imaging.BitmapDecoder]::Create((New-Object System.Uri($src))," +
      " [System.Windows.Media.Imaging.BitmapCreateOptions]::None," +
      " [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad)",
    "  $frame = $dec.Frames[0]",
    ...(Number(maxEdge) > 0
      ? [
          `  $scale = [Math]::Min(1.0, [Math]::Min(${Number(maxEdge)} / $frame.PixelWidth, ${Number(maxEdge)} / $frame.PixelHeight))`,
        ]
      : ["  $scale = 1.0"]),
    "  if ($scale -lt 1.0) {",
    "    $frame = New-Object System.Windows.Media.Imaging.TransformedBitmap($frame," +
      " (New-Object System.Windows.Media.ScaleTransform($scale, $scale)))",
    "  }",
    "  $enc = New-Object System.Windows.Media.Imaging.JpegBitmapEncoder",
    `  $enc.QualityLevel = ${Math.min(100, Math.max(1, Number(quality) || 88))}`,
    "  $enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($frame))",
    "  $fs = [IO.File]::Create($dst)",
    "  $enc.Save($fs)",
    "  $fs.Close()",
    "} catch { exit 1 }",
  ].join("\n");
  await run("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
    signal,
  });
  if (!exists(tmp)) return null;
  await fsp.rename(tmp, out);
  return out;
}

async function windowsPreview(item, options = {}) {
  return windowsJpeg(item, {
    maxEdge: 2560,
    quality: 88,
    signal: options.signal || null,
  });
}

async function windowsFullPreview(item, options = {}) {
  return windowsJpeg(item, {
    maxEdge: 0,
    quality: 96,
    suffix: "-full",
    signal: options.signal || null,
  });
}

const WIC_SOURCE_EXT = new Set([".heic", ".heif", ".tif", ".tiff"]);

async function editSource(item, { full = false } = {}) {
  if (!item) return null;
  /* 视频编辑器使用首帧作为静态裁剪底图；查看和导出仍使用原视频。 */
  if (item.kind === "video") return videoPoster(item);
  if (item.kind !== "photo") return null;
  /* RAW 编辑器与查看器共用同一张内嵌 JPEG，保证裁剪框坐标系一致。
     这里不碰传感器原始数据，完成时也只保存软件内几何参数。 */
  if (lib.isRaw(item.path)) return extractEmbeddedPreview(item);
  if (WIC_SOURCE_EXT.has(path.extname(item.path).toLowerCase())) {
    return full ? windowsFullPreview(item) : windowsPreview(item);
  }
  return item.path;
}

function editedThumbPath(item, size, fit, revision) {
  const dir = path.join(EDIT_DIR, "thumbs");
  return path.join(
    dir,
    `${item.id}-${revision}-${size}-${fit === "cover" ? "cover" : "inside"}.webp`,
  );
}

async function ensureEditedThumb(item, size, fit, edit) {
  const px = SIZES.includes(size) ? size : 400;
  const revision = Number(edit?.revision) || Number(item.editRevision) || 1;
  const outPath = editedThumbPath(item, px, fit, revision);
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0) return outPath;
  } catch {}
  const key = `edit-thumb:${item.id}@${revision}@${px}@${fit}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const input = await editSource(item);
    if (!input) return null;
    await edits.renderImage(input, outPath, edit.recipe, {
      maxSize: px,
      fit,
    });
    return outPath;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

async function ensureEditedView(item, edit) {
  const revision = Number(edit?.revision) || Number(item.editRevision) || 1;
  const outPath = path.join(EDIT_DIR, "view", `${item.id}-${revision}.jpg`);
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0) return outPath;
  } catch {}
  const key = `edit-view:${item.id}@${revision}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const input = await editSource(item);
    if (!input) return null;
    await edits.renderImage(input, outPath, edit.recipe, {
      maxSize: 2560,
      fit: "inside",
    });
    return outPath;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/* 视频预览必须等 FFmpeg 完整收尾后才能交给浏览器。只判断文件大小不够：
   生成中的 MP4 已经有内容，却还没有 moov 索引，浏览器会直接报错。 */
async function isCompleteMp4(filePath, knownStat = null) {
  let handle = null;
  try {
    const stat = knownStat || (await fsp.stat(filePath));
    if (!stat.isFile() || stat.size < 8) return false;
    handle = await fsp.open(filePath, "r");
    const header = Buffer.alloc(16);
    let offset = 0;
    let hasMoov = false;
    while (offset + 8 <= stat.size) {
      const { bytesRead } = await handle.read(
        header,
        0,
        Math.min(header.length, stat.size - offset),
        offset,
      );
      if (bytesRead < 8) return false;
      let atomSize = header.readUInt32BE(0);
      const atomType = header.toString("ascii", 4, 8);
      let headerSize = 8;
      if (atomSize === 1) {
        if (bytesRead < 16) return false;
        const largeSize = header.readBigUInt64BE(8);
        if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) return false;
        atomSize = Number(largeSize);
        headerSize = 16;
      } else if (atomSize === 0) {
        atomSize = stat.size - offset;
      }
      if (atomSize < headerSize) return false;
      const atomEnd = offset + atomSize;
      if (!Number.isSafeInteger(atomEnd) || atomEnd > stat.size) return false;
      if (atomType === "moov") hasMoov = true;
      offset = atomEnd;
    }
    return hasMoov && offset === stat.size;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function ensureEditedVideoView(item, edit) {
  const revision = Number(edit?.revision) || Number(item.editRevision) || 1;
  /* 文件名带编码方案版本，旧版本生成的不兼容预览不会被继续复用。 */
  const outPath = path.join(
    EDIT_DIR,
    "video",
    `${item.id}-${revision}-avc1-aac.mp4`,
  );
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0 && (await isCompleteMp4(outPath, stat))) return outPath;
    /* 旧版本可能留下了写到一半的正式文件。确认无效后移除，
       下一次请求会重新生成而不是持续拿到坏缓存。 */
    await fsp.rm(outPath, { force: true });
  } catch {}
  const key = `edit-video-view:${item.id}@${revision}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const tempPath = `${outPath}.${process.pid}.part.mp4`;
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.rm(tempPath, { force: true });
    try {
      await edits.renderVideo(item.path, tempPath, edit.recipe, {
        includeTone: false,
        maxSize: 1440,
        preset: "veryfast",
        crf: 22,
      });
      if (!(await isCompleteMp4(tempPath))) {
        throw new Error("裁剪后的视频没有完成写入");
      }
      /* Windows 上先拿掉旧缓存，再把完整临时文件改名到正式位置。
         播放请求只会看到旧文件或完整的新文件，不会看到正在写入的最终文件。 */
      await fsp.rm(outPath, { force: true });
      await fsp.rename(tempPath, outPath);
      return outPath;
    } finally {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

function compatibleVideoPath(item) {
  const version = [
    Number(item?.mtime) || 0,
    Number(item?.size) || 0,
    Number(item?.editRevision) || 0,
  ].join("-");
  return path.join(
    EDIT_DIR,
    "video",
    `${item.id}-compat-v1-${version}-avc1-aac.mp4`,
  );
}

async function ensureCompatibleVideo(
  item,
  {
    maxHeight = 1080,
    preset = "veryfast",
    crf = 24,
    timeout = 20 * 60 * 1000,
  } = {},
) {
  if (!item || item.kind !== "video" || !item.path) {
    throw new Error("这不是可播放的视频");
  }
  const outPath = compatibleVideoPath(item);
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0 && (await isCompleteMp4(outPath, stat))) return outPath;
    await fsp.rm(outPath, { force: true });
  } catch {}

  const key = `compatible-video:${item.id}@${Number(item.mtime) || 0}:${Number(item.size) || 0}:${Number(item.editRevision) || 0}`;
  if (inflight.has(key)) return inflight.get(key);

  const job = (async () => {
    const input = await viewableFile(item);
    if (!input) throw new Error("这个视频暂时无法读取");
    const tempPath = `${outPath}.${process.pid}.part.mp4`;
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.rm(tempPath, { force: true });
    try {
      await edits.renderVideo(
        input,
        tempPath,
        {},
        {
          includeTone: false,
          maxSize: Math.max(360, Math.round(maxHeight)),
          preset,
          crf,
          timeout,
        },
      );
      if (!(await isCompleteMp4(tempPath))) {
        throw new Error("兼容视频没有完成写入");
      }
      await fsp.rm(outPath, { force: true });
      await fsp.rename(tempPath, outPath);
      return outPath;
    } finally {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

async function ensureEditedMaster(item, edit, size = 2400) {
  const revision = Number(edit?.revision) || Number(item.editRevision) || 1;
  const outPath = path.join(
    EDIT_DIR,
    "master",
    `${item.id}-${revision}-${size}.webp`,
  );
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0) return outPath;
  } catch {}
  const key = `edit-master:${item.id}@${revision}@${size}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const input = await editSource(item);
    if (!input) return null;
    await edits.renderImage(input, outPath, edit.recipe, {
      maxSize: size,
      fit: "inside",
    });
    return outPath;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

async function renderEditedPhoto(item, outputPath, edit) {
  const input = await editSource(item, { full: true });
  if (!input) throw new Error("这个格式不能生成编辑后的照片");
  return edits.renderImage(input, outputPath, edit.recipe, {
    maxSize: 0,
    fit: "inside",
    includeTone: true,
  });
}

async function renderEditedLiveVideo(videoItem, photoEdit, outputPath) {
  if (!videoItem || videoItem.kind !== "video" || !photoEdit) return null;
  return edits.renderVideo(videoItem.path, outputPath, photoEdit.recipe, {
    includeTone: false,
  });
}

async function renderEditedVideo(videoItem, edit, outputPath) {
  if (!videoItem || videoItem.kind !== "video" || !edit) return null;
  return edits.renderVideo(videoItem.path, outputPath, edit.recipe, {
    includeTone: false,
  });
}

function videoPosterThumbPath(item, size, fit, revision) {
  return path.join(
    EDIT_DIR,
    "thumbs",
    `${item.id}-poster-${revision}-${size}-${fit === "cover" ? "cover" : "inside"}.webp`,
  );
}

async function ensureVideoPosterThumb(item, size, fit, poster) {
  if (!item || item.kind !== "video" || !poster) return null;
  const px = SIZES.includes(size) ? size : 400;
  const revision = Number(poster.revision) || 0;
  const outPath = videoPosterThumbPath(item, px, fit, revision);
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0) return outPath;
  } catch {}
  const key = `video-poster:${item.id}@${revision}@${px}@${fit}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await edits.renderImage(item.path, outPath, poster.recipe, {
      maxSize: px,
      fit,
      includeTone: false,
      seekSeconds: poster.frameTime,
    });
    return outPath;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/* 原图（没编辑、没自定义视频封面）的缩略图缓存路径。 */
function plainThumbPath(item, px, fit) {
  return path.join(
    THUMB_DIR,
    String(px),
    `${item.id}${fit === "inside" ? "-fit" : ""}${
      lib.isRaw(item.path) ? "-raw-v3" : ""
    }.webp`,
  );
}

/* 这一格该走哪条链路：自定义视频封面 > 已编辑 > 原图，三者的缓存文件名各不相同。 */
function editedThumbContext(item) {
  if (
    ["photo", "video"].includes(item?.kind) &&
    Number(item.editRevision) > 0
  ) {
    const edit = lib.getItemEdit(item.id);
    if (edit) return { kind: "edit", edit };
  }
  return { kind: "plain" };
}

function thumbJobContext(item) {
  if (item?.kind === "video") {
    const poster = lib.getVideoPoster(item.id);
    if (poster) return { kind: "poster", poster };
  }
  return editedThumbContext(item);
}

function thumbCachePath(item, px, fit, ctx) {
  if (ctx.kind === "poster") {
    return videoPosterThumbPath(
      item,
      px,
      fit,
      Number(ctx.poster.revision) || 0,
    );
  }
  if (ctx.kind === "edit") {
    const revision =
      Number(ctx.edit?.revision) || Number(item.editRevision) || 1;
    return editedThumbPath(item, px, fit, revision);
  }
  return plainThumbPath(item, px, fit);
}

async function generatePlainThumb(item, px, fit, outPath, job) {
  /* 排队这段时间里，别的请求可能已经把它生成好了，别白跑一次 sharp。 */
  if (exists(outPath)) return outPath;
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  /* 按可能性排队试：原文件 → 内嵌预览（RAW）→ ffmpeg 抽帧（视频）→ Windows 解码器（HEIC） */
  const attempts = [];
  /* 微型预览优先从已经生成的大缩略图缩小，避免为了 48px 再解码一次原图。
     这对一万张图库的首次 L0 预热尤其重要。 */
  if (px <= 200) {
    /* 从“够用且最小”的缓存开始缩小：48px 不需要先解码 400px，
       优先用 128px 能把冷启动的解码量和缩放时间一起压下来。 */
    for (const sourceSize of [128, 200, 400]) {
      if (sourceSize <= px) continue;
      const sourcePath = plainThumbPath(item, sourceSize, fit);
      if (!exists(sourcePath)) continue;
      attempts.push(async () => sourcePath);
      break;
    }
  }
  if (item.kind === "video") {
    attempts.push(() => videoPoster(item));
  } else if (lib.isRaw(item.path)) {
    attempts.push(() => extractEmbeddedPreview(item));
    attempts.push(() => windowsPreview(item, { signal: job?.signal }));
  } else {
    attempts.push(async () => item.path);
    attempts.push(() => extractEmbeddedPreview(item));
    attempts.push(() => windowsPreview(item, { signal: job?.signal }));
  }
  for (const attempt of attempts) {
    /* 这一批预热已经作废（用户滚走了 / 连接断了），剩下的尝试不必再做。 */
    if (job?.cancelled?.()) return null;
    try {
      const input = await attempt();
      if (!input) continue;
      await render(input, px, outPath, fit);
      return outPath;
    } catch {
      /* 这一种不行，换下一种 */
    }
  }
  return null;
}

async function generateThumbJob(item, px, fit, initialContext, job) {
  if (job?.cancelled?.()) return null;
  let ctx = initialContext;
  /* 排队期间状态可能变了（刚编辑过 / 刚设了视频封面），开工时重新判一次。 */
  if (ctx.kind === "poster") {
    try {
      const file = await ensureVideoPosterThumb(item, px, fit, ctx.poster);
      if (file) return file;
    } catch {
      /* 自定义帧暂时生成失败时继续使用标准缩略图链路。 */
    }
    ctx = editedThumbContext(item);
  }
  if (ctx.kind === "edit") return ensureEditedThumb(item, px, fit, ctx.edit);
  return generatePlainThumb(item, px, fit, plainThumbPath(item, px, fit), job);
}

/**
 * 拿到（必要时生成）缩略图文件路径。
 * 返回 null 表示这个文件做不出缩略图，前端画占位块。
 * options.lane = "background" 表示这是后台预热：可以让路，也可以被取消；
 * options.signal 作废时，还没开工的任务会被丢掉，把名额让给可见区。
 */
async function ensureThumb(item, size, fit = "cover", options = {}) {
  const px = SIZES.includes(size) ? size : 400;
  const ctx = thumbJobContext(item);
  const outPath = thumbCachePath(item, px, fit, ctx);
  try {
    const st = await fsp.stat(outPath);
    if (st.size > 0) return outPath;
  } catch {
    /* 需要生成 */
  }
  const lane = options?.lane === "background" ? "background" : "interactive";
  return runThumbJob(
    `${item.id}@${px}@${fit}`,
    lane,
    thumbJobWeight(item),
    options?.signal || null,
    (job) => generateThumbJob(item, px, fit, thumbJobContext(item), job),
  );
}

/**
 * 把最多 64 张 L0 拼成一页图集。格子固定为 64×64，照片按原始比例居中，
 * 没有内容的部分保持透明。前端只需要一次图片请求就能铺满一整段视野。
 */
async function ensureThumbAtlas(
  ids,
  {
    cellSize = ATLAS_CELL_SIZE,
    columns = ATLAS_COLUMNS,
    lane = "interactive",
    signal = null,
  } = {},
) {
  if (signal?.aborted) return null;
  const cell = Math.max(48, Math.min(96, Number(cellSize) || ATLAS_CELL_SIZE));
  const cols = Math.max(1, Math.min(12, Number(columns) || ATLAS_COLUMNS));
  const maxItems = Math.min(64, cols * cols);
  const itemVersion = (item) =>
    [
      item.id,
      Number(item.mtime) || 0,
      Number(item.size) || 0,
      Number(item.editRevision) || 0,
      Number(item.videoPosterRevision) || 0,
    ].join(":");
  const items = [
    ...(Array.isArray(ids) ? ids : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0)
      .slice(0, maxItems),
  ]
    .map((id) => lib.getItem(id))
    .filter(Boolean);
  if (!items.length) return null;
  const expectedVersions = items.map(itemVersion);
  const pageSize = cell * cols;
  const signature = crypto
    .createHash("sha1")
    .update(
      expectedVersions.join("|") + `@v${ATLAS_FORMAT_VERSION}@${cell}@${cols}`,
    )
    .digest("hex")
    .slice(0, 24);
  const dir = path.join(THUMB_DIR, "atlas");
  const outPath = path.join(dir, `${signature}.webp`);
  const manifestPath = path.join(dir, `${signature}.json`);
  if (exists(outPath) && exists(manifestPath)) {
    /* mtime 作为图集 LRU 的访问时间。缓存命中时轻触一次，批量清理时就不会
       优先删掉最近仍在浏览的页面。 */
    const touched = new Date();
    void Promise.all([
      fsp.utimes(outPath, touched, touched).catch(() => {}),
      fsp.utimes(manifestPath, touched, touched).catch(() => {}),
    ]);
    return outPath;
  }
  const existing = atlasInflight.get(signature);
  if (existing) return existing;

  let partPath = "";
  let manifestPartPath = "";
  const itemsStillCurrent = () =>
    items.every((item, index) => {
      const current = lib.getItem(item.id);
      return current && itemVersion(current) === expectedVersions[index];
    });
  const job = (async () => {
    await fsp.mkdir(dir, { recursive: true });
    /* 上次可能在图片改名后、清单写入前退出。没有清单的页无法安全失效，
       不要直接复用。 */
    if (exists(outPath) && !exists(manifestPath)) {
      await fsp.rm(outPath, { force: true }).catch(() => {});
    }
    const layers = [];
    let next = 0;
    let missing = 0;
    const workers = Array.from(
      { length: Math.min(ATLAS_CONCURRENCY, items.length) },
      async () => {
        while (next < items.length) {
          if (signal?.aborted) return;
          const index = next++;
          const item = items[index];
          const file = await ensureThumb(item, ATLAS_THUMB_SIZE, "inside", {
            lane,
            signal,
          });
          if (signal?.aborted) return;
          if (!file) {
            missing += 1;
            continue;
          }
          const resized = await sharp(file)
            .resize(cell, cell, {
              fit: "inside",
              background: { r: 0, g: 0, b: 0, alpha: 0 },
              withoutEnlargement: false,
            })
            .png()
            .toBuffer({ resolveWithObject: true });
          const col = index % cols;
          const row = Math.floor(index / cols);
          layers.push({
            input: resized.data,
            left: col * cell + Math.floor((cell - resized.info.width) / 2),
            top: row * cell + Math.floor((cell - resized.info.height) / 2),
          });
        }
      },
    );
    await Promise.all(workers);
    if (signal?.aborted) return null;
    /* 一张图集会把整页标记为“已有预览”。只要有一格没生成，
       就不能返回带透明洞的半成品，否则这一格会遮住逐张 L0 回退。 */
    if (missing) return null;
    /* 生成过程中原图可能刚好被替换 / 删除。落盘前再核一次版本，
       避免旧任务在失效后把已经过期的图集重新写回来。 */
    if (!itemsStillCurrent()) return null;
    partPath = `${outPath}.${process.pid}.${Date.now()}.part`;
    await sharp({
      create: {
        width: pageSize,
        height: pageSize,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite(layers)
      .webp({ quality: 72, alphaQuality: 80 })
      .toFile(partPath);
    await fsp.rename(partPath, outPath);
    partPath = "";
    if (!itemsStillCurrent()) {
      await fsp.rm(outPath, { force: true }).catch(() => {});
      return null;
    }
    manifestPartPath = `${manifestPath}.${process.pid}.${Date.now()}.part`;
    await fsp.writeFile(
      manifestPartPath,
      JSON.stringify({
        version: ATLAS_FORMAT_VERSION,
        itemIds: items.map((item) => Number(item.id)),
        cellSize: cell,
        columns: cols,
      }),
    );
    await fsp.rename(manifestPartPath, manifestPath);
    manifestPartPath = "";
    return outPath;
  })();
  atlasInflight.set(signature, job);
  try {
    return await job;
  } catch (err) {
    if (partPath) await fsp.rm(partPath, { force: true }).catch(() => {});
    if (manifestPartPath)
      await fsp.rm(manifestPartPath, { force: true }).catch(() => {});
    if (!exists(manifestPath))
      await fsp.rm(outPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (atlasInflight.get(signature) === job) atlasInflight.delete(signature);
  }
}

/**
 * 图集按内容签名落盘。照片编辑、相册顺序变化会自然产生新页，旧页不能无限
 * 留着。这里按最近访问时间做有界清理，只删成对文件，避免留下半个页。
 */
async function pruneThumbAtlasCache({
  maxFiles = 768,
  maxBytes = 256 * 1024 * 1024,
} = {}) {
  const dir = path.join(THUMB_DIR, "atlas");
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { removedFiles: 0, remainingFiles: 0, remainingBytes: 0 };
  }
  const groups = new Map();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^([a-f0-9]{24})\.(webp|json)$/i.exec(entry.name);
    if (!match) continue;
    const signature = match[1].toLowerCase();
    if (!groups.has(signature)) {
      groups.set(signature, { signature, files: [], bytes: 0, mtimeMs: 0 });
    }
    const group = groups.get(signature);
    const fullPath = path.join(dir, entry.name);
    let stat;
    try {
      stat = await fsp.stat(fullPath);
    } catch {
      continue;
    }
    group.files.push({ path: fullPath, bytes: stat.size });
    group.bytes += stat.size;
    group.mtimeMs = Math.max(group.mtimeMs, Number(stat.mtimeMs) || 0);
  }

  const ordered = [...groups.values()].sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remainingFiles = ordered.reduce(
    (sum, group) => sum + group.files.length,
    0,
  );
  let remainingBytes = ordered.reduce((sum, group) => sum + group.bytes, 0);
  let removedFiles = 0;
  for (const group of ordered) {
    if (remainingFiles <= maxFiles && remainingBytes <= maxBytes) break;
    if (atlasInflight.has(group.signature)) continue;
    for (const file of group.files) {
      try {
        await fsp.rm(file.path, { force: true });
        remainingFiles -= 1;
        remainingBytes = Math.max(0, remainingBytes - file.bytes);
        removedFiles += 1;
      } catch {}
    }
  }
  return { removedFiles, remainingFiles, remainingBytes };
}

async function ensurePhotoWallThumb(item, size, crop = null) {
  if (!item || item.kind !== "photo") return null;
  const px = Math.min(2400, Math.max(200, Number(size) || 600));
  const normalized = {
    x: Math.min(1, Math.max(0, Number(crop?.x) || 0.5)),
    y: Math.min(1, Math.max(0, Number(crop?.y) || 0.5)),
    size: Math.min(1, Math.max(0.5, Number(crop?.size) || 1)),
    updatedAt: Number(crop?.updatedAt) || 0,
  };
  const version = normalized.updatedAt
    ? String(normalized.updatedAt)
    : `${normalized.x.toFixed(5)}-${normalized.y.toFixed(5)}-${normalized.size.toFixed(5)}`;
  const editRevision = Number(item.editRevision) || 0;
  const dir = path.join(THUMB_DIR, "photo-wall");
  const outPath = path.join(
    dir,
    `${item.id}-${version}-${editRevision}-${px}.webp`,
  );
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0) return outPath;
  } catch {
    /* 需要生成 */
  }

  const key = `photo-wall:${item.id}@${version}@${editRevision}@${px}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    await fsp.mkdir(dir, { recursive: true });
    const attempts = [];
    const edit = editRevision > 0 ? lib.getItemEdit(item.id) : null;
    if (edit) {
      attempts.push(() => ensureEditedMaster(item, edit, Math.max(px, 2048)));
    } else if (lib.isRaw(item.path)) {
      attempts.push(() => extractEmbeddedPreview(item));
      attempts.push(() => windowsPreview(item));
    } else {
      attempts.push(async () => item.path);
      attempts.push(() => extractEmbeddedPreview(item));
      attempts.push(() => windowsPreview(item));
    }
    try {
      for (const attempt of attempts) {
        try {
          const input = await attempt();
          if (!input) continue;
          await renderPhotoWallCrop(input, px, outPath, normalized);
          return outPath;
        } catch {
          /* 尝试下一种解码路径 */
        }
      }
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, job);
  return job;
}

async function ensureFixedWallThumb(
  item,
  size,
  crop = null,
  wallKind = "masonry",
) {
  if (!item || item.kind !== "photo") return null;
  const directoryName =
    wallKind === "filmroll"
      ? "filmroll-wall"
      : wallKind === "mosaic"
        ? "mosaic-wall"
        : "masonry-wall";
  const px = Math.min(2400, Math.max(200, Number(size) || 600));
  const ratioKey = String(crop?.ratioKey || "1:1");
  const aspect = Number(crop?.aspect) || 1;
  const anchor = crop?.anchor === "bottom" ? "bottom" : "center";
  const updatedAt = Number(crop?.updatedAt) || 0;
  const version = [
    ratioKey.replace(":", "-"),
    anchor,
    updatedAt || "auto",
  ].join("-");
  const editRevision = Number(item.editRevision) || 0;
  const dir = path.join(THUMB_DIR, directoryName);
  const outPath = path.join(
    dir,
    `${item.id}-${version}-${editRevision}-${px}.webp`,
  );
  try {
    const stat = await fsp.stat(outPath);
    if (stat.size > 0) return outPath;
  } catch {
    /* 需要生成 */
  }
  const key = `${directoryName}:${item.id}@${version}@${editRevision}@${px}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    await fsp.mkdir(dir, { recursive: true });
    const attempts = [];
    const edit = editRevision > 0 ? lib.getItemEdit(item.id) : null;
    if (edit) {
      attempts.push(() => ensureEditedMaster(item, edit, Math.max(px, 2048)));
    } else if (lib.isRaw(item.path)) {
      attempts.push(() => extractEmbeddedPreview(item));
      attempts.push(() => windowsPreview(item));
    } else {
      attempts.push(async () => item.path);
      attempts.push(() => extractEmbeddedPreview(item));
      attempts.push(() => windowsPreview(item));
    }
    try {
      for (const attempt of attempts) {
        try {
          const input = await attempt();
          if (!input) continue;
          await renderFixedWallCrop(input, px, outPath, {
            aspect,
            anchor,
          });
          return outPath;
        } catch {
          /* 尝试下一种解码路径 */
        }
      }
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, job);
  return job;
}

function dropPhotoWallThumbs(itemId) {
  const dir = path.join(THUMB_DIR, "photo-wall");
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(`${Number(itemId)}-`) && name.endsWith(".webp")) {
        try {
          fs.rmSync(path.join(dir, name), { force: true });
        } catch {}
      }
    }
  } catch {}
}

function dropMasonryWallThumbs(itemId) {
  dropWallThumbs("masonry-wall", itemId);
}

function dropFilmrollWallThumbs(itemId) {
  dropWallThumbs("filmroll-wall", itemId);
}

function dropMosaicWallThumbs(itemId) {
  dropWallThumbs("mosaic-wall", itemId);
}

function dropWallThumbs(directoryName, itemId) {
  const dir = path.join(THUMB_DIR, directoryName);
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(`${Number(itemId)}-`) && name.endsWith(".webp")) {
        try {
          fs.rmSync(path.join(dir, name), { force: true });
        } catch {}
      }
    }
  } catch {}
}

const ensureMasonryWallThumb = (item, size, crop = null) =>
  ensureFixedWallThumb(item, size, crop, "masonry");

const ensureFilmrollWallThumb = (item, size, crop = null) =>
  ensureFixedWallThumb(item, size, crop, "filmroll");

const ensureMosaicWallThumb = (item, size, crop = null) =>
  ensureFixedWallThumb(item, size, crop, "mosaic");

function dropEditedCaches(itemId) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) return;
  for (const dirName of ["thumbs", "view", "video", "master"]) {
    const dir = path.join(EDIT_DIR, dirName);
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!new RegExp(`^${id}-`).test(name)) continue;
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {}
    }
  }
}

/** 浏览器能直接显示的格式；其余（RAW/HEIC/TIFF）查看大图时统一走 1600 缩略图 */
const DIRECT_VIEW = new Set([
  ".jpg",
  ".jpeg",
  ".jfif",
  ".png",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
]);
const canViewOriginal = (filePath) =>
  DIRECT_VIEW.has(path.extname(filePath).toLowerCase());

/** 查看大图时实际要喂给浏览器的文件：能直接显示就用原图，否则给转换出来的副本 */
async function viewableFile(item) {
  if (item.kind === "video") {
    if (Number(item.editRevision) > 0) {
      const edit = lib.getItemEdit(item.id);
      if (edit) return ensureEditedVideoView(item, edit);
    }
    return item.path;
  }
  if (Number(item.editRevision) > 0) {
    const edit = lib.getItemEdit(item.id);
    if (edit) return ensureEditedView(item, edit);
  }
  if (canViewOriginal(item.path)) return item.path;
  if (lib.isRaw(item.path)) return await extractEmbeddedPreview(item);
  return await windowsPreview(item);
}

module.exports = {
  ensureThumb,
  ensureThumbAtlas,
  pruneThumbAtlasCache,
  thumbScheduler,
  isThumbJobCancelled,
  ensurePhotoWallThumb,
  ensureMasonryWallThumb,
  ensureFilmrollWallThumb,
  ensureMosaicWallThumb,
  dropPhotoWallThumbs,
  dropMasonryWallThumbs,
  dropFilmrollWallThumbs,
  dropMosaicWallThumbs,
  dropEditedCaches,
  viewableFile,
  canViewOriginal,
  extractEmbeddedPreview,
  videoPoster,
  videoOpeningPoster,
  windowsPreview,
  windowsFullPreview,
  editSource,
  renderEditedPhoto,
  renderEditedLiveVideo,
  renderEditedVideo,
  ensureCompatibleVideo,
  ensureVideoPosterThumb,
  SIZES,
  THUMB_DIR,
  FFMPEG,
};

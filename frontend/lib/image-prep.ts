// Prepare a PNG/WebP for sending as a WhatsApp photo.
//
// WhatsApp phones paint transparent pixels black, while the portal paints them
// in the bubble colour. A screenshot whose canvas is mostly transparent (some
// snipping/annotation tools pad the capture) therefore arrives at the client as
// a small picture in a big black box, and in the portal as a small picture
// with empty space under it. Before upload we:
//   1. crop away fully transparent margins, and
//   2. paint any remaining see-through pixels on white,
// so the client sees exactly what the agent sent. Images without any
// transparency go out byte-for-byte unchanged; any failure also falls back to
// the original file.

const TRANSPARENT_CAPABLE: Record<string, true> = { "image/png": true, "image/webp": true };
// Skip pathological sizes rather than allocating a huge canvas (~40 MP).
const MAX_PIXELS = 40_000_000;

export async function prepareImageForSend(file: File): Promise<File> {
  if (!TRANSPARENT_CAPABLE[file.type]) return file;
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return file;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    if (!width || !height || width * height > MAX_PIXELS) return file;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0);
    const data = ctx.getImageData(0, 0, width, height).data;

    let top = height;
    let left = width;
    let right = -1;
    let bottom = -1;
    let seeThrough = false;
    for (let y = 0; y < height; y++) {
      const row = y * width * 4;
      for (let x = 0; x < width; x++) {
        const a = data[row + x * 4 + 3];
        if (a === 255) {
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
          continue;
        }
        seeThrough = true;
        if (a === 0) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
    // Opaque image: send untouched. Fully transparent: nothing sensible to crop.
    if (!seeThrough || right < 0) return file;

    const w = right - left + 1;
    const h = bottom - top + 1;
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const octx = out.getContext("2d");
    if (!octx) return file;
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, w, h);
    octx.drawImage(canvas, left, top, w, h, 0, 0, w, h);

    const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
    if (!blob) return file;
    const name = /\.[^./\\]+$/.test(file.name)
      ? file.name.replace(/\.[^./\\]+$/, ".png")
      : `${file.name || "image"}.png`;
    return new File([blob], name, { type: "image/png", lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}

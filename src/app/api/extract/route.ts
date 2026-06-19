/**
 * SERVER-ONLY route: POST /api/extract
 *
 * Multipart form upload (field name "file") of a single DOCUMENT. Extracts its
 * plain text and returns it. Images are encoded client-side and must NEVER be
 * uploaded here.
 *
 *   200 -> { kind:"document", name, mime, size, text }
 *   400 -> missing/invalid file
 *   413 -> file exceeds MAX_UPLOAD_BYTES
 *   415 -> not a supported document type
 *   500 -> extraction failed
 */

import { NextResponse } from "next/server";

import { extractDocument, isSupportedDocument } from "@/lib/extract";
import { MAX_UPLOAD_BYTES } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected a multipart/form-data request." },
      { status: 400 },
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: "Missing `file` upload." },
      { status: 400 },
    );
  }

  if (file.size === 0) {
    return NextResponse.json(
      { error: "Uploaded file is empty." },
      { status: 400 },
    );
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json(
      { error: `File exceeds the ${MAX_UPLOAD_BYTES} byte upload limit.` },
      { status: 413 },
    );
  }

  if (!isSupportedDocument(file.type, file.name)) {
    return NextResponse.json(
      { error: `Unsupported document type: ${file.type || "unknown"}.` },
      { status: 415 },
    );
  }

  try {
    const text = await extractDocument(file, file.name, file.type);
    return NextResponse.json(
      {
        kind: "document" as const,
        name: file.name,
        mime: file.type,
        size: file.size,
        text,
      },
      { status: 200 },
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to extract document text.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

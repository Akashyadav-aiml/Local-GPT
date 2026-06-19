/**
 * SERVER-ONLY document text extraction.
 *
 * Turns an uploaded document (PDF / DOCX / plain-text family) into a single
 * plain-text string, length-capped to {@link MAX_DOCUMENT_CHARS} so it stays
 * within the prompt's context budget. Images are NOT handled here — they are
 * base64-encoded client-side and never reach this code.
 *
 * Routing is by MIME first, falling back to the filename extension, because
 * browsers frequently report empty / generic MIME types for code and data files.
 */

import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

import { MAX_DOCUMENT_CHARS, type AttachmentKind } from "@/types";

/** Lower-cased extension (without the dot), or "" when there is none. */
function getExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

const IMAGE_MIME_PREFIX = "image/";
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
]);

const PDF_EXTENSIONS: ReadonlySet<string> = new Set(["pdf"]);
const PDF_MIMES: ReadonlySet<string> = new Set(["application/pdf"]);

const DOCX_EXTENSIONS: ReadonlySet<string> = new Set(["docx", "doc"]);
const DOCX_MIMES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/msword",
]);

/**
 * Textual files we can read directly via `file.text()`. Covers prose, data and
 * a broad set of source-code extensions.
 */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  // prose / data
  "txt",
  "md",
  "markdown",
  "mdx",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "ndjson",
  "log",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "env",
  "rtf",
  // source code
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "c",
  "h",
  "cpp",
  "cc",
  "cxx",
  "hpp",
  "cs",
  "php",
  "swift",
  "m",
  "mm",
  "scala",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "sql",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "vue",
  "svelte",
  "lua",
  "pl",
  "r",
  "dart",
  "ex",
  "exs",
  "erl",
  "clj",
  "hs",
  "graphql",
  "gql",
  "dockerfile",
]);

/** True when the MIME type denotes textual content we can read directly. */
function isTextualMime(mime: string): boolean {
  const m = mime.toLowerCase();
  if (m.startsWith("text/")) return true;
  return (
    m === "application/json" ||
    m === "application/ld+json" ||
    m === "application/xml" ||
    m === "application/xhtml+xml" ||
    m === "application/yaml" ||
    m === "application/x-yaml" ||
    m === "application/javascript" ||
    m === "application/x-javascript" ||
    m === "application/typescript" ||
    m === "application/sql" ||
    m === "application/x-sh" ||
    m === "application/x-csv" ||
    m === "application/csv" ||
    m === "application/toml"
  );
}

function isPdf(mime: string, ext: string): boolean {
  return PDF_MIMES.has(mime.toLowerCase()) || PDF_EXTENSIONS.has(ext);
}

function isDocx(mime: string, ext: string): boolean {
  return DOCX_MIMES.has(mime.toLowerCase()) || DOCX_EXTENSIONS.has(ext);
}

function isTextual(mime: string, ext: string): boolean {
  return isTextualMime(mime) || TEXT_EXTENSIONS.has(ext);
}

/** Detect whether a file should be treated as an image or a document. */
export function detectKind(mime: string, name: string): AttachmentKind {
  const ext = getExtension(name);
  if (mime.toLowerCase().startsWith(IMAGE_MIME_PREFIX)) return "image";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  return "document";
}

/**
 * Whether {@link extractDocument} can produce text for this file. Returns false
 * for images and unknown / binary types.
 */
export function isSupportedDocument(mime: string, name: string): boolean {
  const ext = getExtension(name);
  if (mime.toLowerCase().startsWith(IMAGE_MIME_PREFIX)) return false;
  if (IMAGE_EXTENSIONS.has(ext)) return false;
  return isPdf(mime, ext) || isDocx(mime, ext) || isTextual(mime, ext);
}

/** Collapse unpdf's per-page text (string | string[]) into one string. */
function joinPdfText(text: string | string[]): string {
  return Array.isArray(text) ? text.join("\n\n") : text;
}

/**
 * Extract plain text from a document file, truncated to
 * {@link MAX_DOCUMENT_CHARS}. Throws a clear Error for unsupported / binary
 * types (images included) so the route can answer 415.
 */
export async function extractDocument(
  file: File | Blob,
  name: string,
  mime: string,
): Promise<string> {
  const ext = getExtension(name);

  if (mime.toLowerCase().startsWith(IMAGE_MIME_PREFIX) || IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(
      "Images are not text-extractable; send them to a vision model instead.",
    );
  }

  let text: string;
  if (isPdf(mime, ext)) {
    const pdf = await getDocumentProxy(new Uint8Array(await file.arrayBuffer()));
    const result = await extractText(pdf, { mergePages: true });
    text = joinPdfText(result.text);
  } else if (isDocx(mime, ext)) {
    const { value } = await mammoth.extractRawText({
      buffer: Buffer.from(await file.arrayBuffer()),
    });
    text = value;
  } else if (isTextual(mime, ext)) {
    text = await file.text();
  } else {
    throw new Error(
      `Unsupported document type: ${mime || "unknown"}${ext ? ` (.${ext})` : ""}.`,
    );
  }

  return text.length > MAX_DOCUMENT_CHARS
    ? text.slice(0, MAX_DOCUMENT_CHARS)
    : text;
}

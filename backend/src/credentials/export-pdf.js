// Builds the "Download PDF" file for Credentials: every credential of the
// chosen projects, AES-256 encrypted (PDF 1.7 ext 3) with a password the
// person exporting chooses, a CONFIDENTIAL footer naming them on every page.
//
// Uses pdfkit's built-in Helvetica/Courier (no font files to ship). Those
// cover Latin-1 plus common punctuation; anything else prints as "?" and the
// field is marked so nobody trusts a mangled password.

import crypto from "node:crypto";
import PDFDocument from "pdfkit";

const MARGIN = 50;
const LABEL_W = 150;
const GAP = 12;
const INK = "#111111";
const MUTED = "#666666";
const RULE = "#DDDDDD";
// Beyond Latin-1, the WinAnsi characters people actually type.
const WINANSI_EXTRA = new Set([..."€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ"]);

/** Replaces characters the standard PDF fonts can't draw; reports if any were. */
export function toWinAnsi(s) {
  let lossy = false;
  let out = "";
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff) || WINANSI_EXTRA.has(ch) || ch === "\n") out += ch;
    else if (ch === "\t") out += "    ";
    else {
      lossy = true;
      out += "?";
    }
  }
  return { text: out, lossy };
}

function stamp(ms) {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/**
 * @param {{ groups: { project: { name: string, status: string, tags: string[] },
 *           credentials: { summary: string, fields: { name: string, value: string }[] }[] }[],
 *           scopeLabel: string, exportedBy: string, password: string, now?: number }} input
 * @returns {Promise<Buffer>}
 */
export function buildCredentialsPdf({ groups, scopeLabel, exportedBy, password, now = Date.now() }) {
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: MARGIN, bottom: MARGIN + 20, left: MARGIN, right: MARGIN },
    bufferPages: true,
    pdfVersion: "1.7ext3",
    userPassword: password,
    ownerPassword: crypto.randomBytes(24).toString("hex"),
    permissions: {
      printing: "highResolution",
      copying: true,
      modifying: false,
      annotating: false,
      fillingForms: false,
      contentAccessibility: true,
      documentAssembly: false,
    },
    info: { Title: "4XBO Credentials", Author: exportedBy, Subject: scopeLabel, Producer: "4XBO Support" },
  });
  const chunks = [];
  doc.on("data", (b) => chunks.push(b));
  const done = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  // Name of the project being printed, repeated at the top of a page it
  // spills onto so a loose page still says whose logins these are.
  let continuing = null;
  const ensure = (h) => {
    if (doc.y + h <= bottom()) return;
    doc.addPage();
    if (continuing) {
      doc.font("Helvetica-Bold").fontSize(9).fillColor(MUTED)
        .text(`${continuing} (continued)`, MARGIN, doc.y, { width });
      doc.moveDown(0.3);
    }
  };
  const credentialCount = groups.reduce((n, g) => n + g.credentials.length, 0);

  // Cover block
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(20).text("4XBO Credentials");
  doc.moveDown(0.2).font("Helvetica").fontSize(10).fillColor("#B00020")
    .text("CONFIDENTIAL. Contains live passwords. Do not forward, print casually or store unencrypted.");
  doc.moveDown(0.8).fillColor(MUTED).fontSize(10);
  for (const [k, v] of [
    ["Scope", scopeLabel],
    ["Exported by", exportedBy],
    ["Exported at", stamp(now)],
    ["Contents", `${groups.length} project${groups.length === 1 ? "" : "s"}, ${credentialCount} credential${credentialCount === 1 ? "" : "s"}`],
  ]) {
    const y = doc.y;
    doc.fillColor(MUTED).text(k, MARGIN, y, { width: 90 });
    doc.fillColor(INK).text(toWinAnsi(v).text, MARGIN + 90, y, { width: width - 90 });
  }
  doc.moveDown(1);

  if (groups.length === 0) {
    doc.fillColor(MUTED).fontSize(11).text("No credentials in this scope.");
  }

  for (const { project, credentials } of groups) {
    continuing = null;
    ensure(70);
    doc.moveDown(0.6);
    const top = doc.y;
    doc.moveTo(MARGIN, top).lineTo(MARGIN + width, top).lineWidth(1.5).strokeColor(INK).stroke();
    doc.moveDown(0.4).fillColor(INK).font("Helvetica-Bold").fontSize(15)
      .text(toWinAnsi(project.name).text + (project.status === "inactive" ? "  (inactive)" : ""), MARGIN, doc.y, { width });
    if (project.tags?.length) {
      doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(toWinAnsi(project.tags.join(" · ")).text, { width });
    }
    if (credentials.length === 0) {
      doc.moveDown(0.4).font("Helvetica").fontSize(10).fillColor(MUTED).text("No credentials.");
    }

    for (const c of credentials) {
      // Keep a credential's heading with at least its first two fields.
      continuing = toWinAnsi(project.name).text;
      ensure(26 + Math.min(c.fields.length, 2) * 16);
      doc.moveDown(0.7).font("Helvetica-Bold").fontSize(11.5).fillColor(INK)
        .text(toWinAnsi(c.summary).text, MARGIN, doc.y, { width });
      doc.moveDown(0.25);
      for (const f of c.fields) {
        const name = toWinAnsi(f.name);
        const value = toWinAnsi(f.value);
        doc.font("Courier").fontSize(10);
        const h = Math.max(doc.heightOfString(value.text, { width: width - LABEL_W - GAP }), 12);
        ensure(h + (value.lossy ? 12 : 0) + 6);
        const y = doc.y;
        doc.font("Helvetica").fontSize(9.5).fillColor(MUTED).text(name.text, MARGIN, y + 0.5, { width: LABEL_W });
        doc.font("Courier").fontSize(10).fillColor(INK).text(value.text, MARGIN + LABEL_W + GAP, y, {
          width: width - LABEL_W - GAP,
        });
        if (value.lossy || name.lossy) {
          doc.font("Helvetica-Oblique").fontSize(8).fillColor("#B00020")
            .text("Some characters can't be shown in a PDF (printed as ?). Copy this one from the portal.", MARGIN + LABEL_W + GAP, doc.y, {
              width: width - LABEL_W - GAP,
            });
        }
        const end = Math.max(doc.y, y + h) + 4;
        doc.moveTo(MARGIN, end).lineTo(MARGIN + width, end).lineWidth(0.5).strokeColor(RULE).stroke();
        doc.y = end + 4;
      }
    }
  }

  // Footer on every page, now that the page count is known.
  const range = doc.bufferedPageRange();
  const footer = toWinAnsi(`CONFIDENTIAL · Exported by ${exportedBy} · ${stamp(now)}`).text;
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const y = doc.page.height - MARGIN;
    doc.page.margins.bottom = 0;
    doc.font("Helvetica").fontSize(8).fillColor(MUTED);
    doc.text(footer, MARGIN, y, { width: width - 80, lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, MARGIN + width - 80, y, { width: 80, align: "right", lineBreak: false });
  }
  doc.end();
  return done;
}

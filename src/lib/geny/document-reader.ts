import { inflateRawSync } from "zlib";

export type ParsedAttachmentResult =
  | {
      kind: "image";
      buffer: Buffer;
      mimeType: string;
      fileName: string;
    }
  | {
      kind: "pdf";
      buffer: Buffer;
      mimeType: "application/pdf";
      fileName: string;
    }
  | {
      kind: "extracted_text";
      extractedText: string;
      fileName: string;
    }
  | {
      kind: "unsupported";
      userMessage: string;
    };

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_INLINE_PDF_BYTES = 10 * 1024 * 1024; // 10 MB para PDF inline base64

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x0*A;/gi, "\n")
    .replace(/&#10;/g, "\n")
    .replace(/&#13;/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'");
}

function readZipEntries(zipBuffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();

  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBuffer.length - 65558);
  for (let i = zipBuffer.length - 22; i >= minSearch; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return entries;

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= zipBuffer.length; i++) {
    if (zipBuffer.readUInt32LE(ptr) !== 0x02014b50) break;

    const compressionMethod = zipBuffer.readUInt16LE(ptr + 10);
    const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
    const fileNameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);

    const entryName = zipBuffer
      .subarray(ptr + 46, ptr + 46 + fileNameLen)
      .toString("utf8");

    ptr += 46 + fileNameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > zipBuffer.length) continue;
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > zipBuffer.length) continue;

    const compressedSlice = zipBuffer.subarray(
      dataStart,
      dataStart + compressedSize
    );

    try {
      if (compressionMethod === 0) {
        entries.set(entryName, Buffer.from(compressedSlice));
      } else if (compressionMethod === 8) {
        entries.set(entryName, inflateRawSync(compressedSlice));
      }
    } catch {
      // Ignorar entrada individual dañada
    }
  }

  return entries;
}

function colLettersToIndex(colLetters: string): number {
  let idx = 0;
  for (let i = 0; i < colLetters.length; i++) {
    idx = idx * 26 + (colLetters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

/**
 * Detecta qué índices de estilo (s="...") en xl/styles.xml corresponden a fechas en Excel
 * para convertir seriales como 46365 -> '2026-12-09'.
 */
function parseExcelDateStyleIndices(stylesXml: string): Set<number> {
  const dateStyleIndices = new Set<number>();
  const customDateNumFmts = new Set<number>();

  // Formatos estándar de fecha/hora en OOXML: 14..22, 27..36, 45..47, 50..58
  const isBuiltInDateFmt = (id: number) =>
    (id >= 14 && id <= 22) ||
    (id >= 27 && id <= 36) ||
    (id >= 45 && id <= 47) ||
    (id >= 50 && id <= 58);

  const numFmtRegex = /<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]+)"/g;
  let nfMatch: RegExpExecArray | null;
  while ((nfMatch = numFmtRegex.exec(stylesXml)) !== null) {
    const id = Number(nfMatch[1]);
    const code = decodeXmlEntities(nfMatch[2])
      .replace(/"[^"]*"/g, "")
      .replace(/\[[^\]]*\]/g, "")
      .toLowerCase();
    // Si contiene tokens de año/día/mes y no es formato numérico puro (# o 0.00)
    if (/[yd]/.test(code) && !/[#0]\.[0#]/.test(code)) {
      customDateNumFmts.add(id);
    }
  }

  const cellXfsBlock = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  if (cellXfsBlock) {
    const xfRegex = /<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g;
    let xfMatch: RegExpExecArray | null;
    let xfIdx = 0;
    while ((xfMatch = xfRegex.exec(cellXfsBlock[1])) !== null) {
      const attrs = xfMatch[1] || "";
      const nfIdMatch = attrs.match(/\bnumFmtId="(\d+)"/);
      if (nfIdMatch) {
        const nfId = Number(nfIdMatch[1]);
        if (isBuiltInDateFmt(nfId) || customDateNumFmts.has(nfId)) {
          dateStyleIndices.add(xfIdx);
        }
      }
      xfIdx++;
    }
  }

  return dateStyleIndices;
}

function excelSerialToIsoDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 20000 || serial > 80000) {
    return null;
  }
  // Excel epoch 1899-12-30 (compensando bug histórico de 1900 leap year)
  const utcDays = Math.floor(serial - 25569);
  const ms = utcDays * 86400 * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function extractXlsxText(zipBuffer: Buffer): string {
  const entries = readZipEntries(zipBuffer);
  if (entries.size === 0) return "";

  // 1. Leer sharedStrings.xml (soportando tanto <si>...</si> como <si/> vacío)
  const sharedStrings: string[] = [];
  const sharedBuf = entries.get("xl/sharedStrings.xml");
  if (sharedBuf) {
    const xml = sharedBuf.toString("utf8");
    const siRegex = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
    let siMatch: RegExpExecArray | null;
    while ((siMatch = siRegex.exec(xml)) !== null) {
      const inner = siMatch[1] || "";
      const parts: string[] = [];
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRegex.exec(inner)) !== null) {
        parts.push(decodeXmlEntities(tMatch[1]));
      }
      sharedStrings.push(parts.join("").trim());
    }
  }

  // 2. Leer estilos de fecha desde xl/styles.xml
  const stylesBuf = entries.get("xl/styles.xml");
  const dateStyleIndices = stylesBuf
    ? parseExcelDateStyleIndices(stylesBuf.toString("utf8"))
    : new Set<number>();

  // 3. Mapear orden real y nombres de pestañas usando xl/workbook.xml + xl/_rels/workbook.xml.rels
  const relsMap = new Map<string, string>();
  const relsBuf = entries.get("xl/_rels/workbook.xml.rels");
  if (relsBuf) {
    const relsXml = relsBuf.toString("utf8");
    const relRegex = /<Relationship\b([^>]*?)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRegex.exec(relsXml)) !== null) {
      const attrs = rm[1] || "";
      const id = attrs.match(/\bId="([^"]+)"/)?.[1];
      const target = attrs.match(/\bTarget="([^"]+)"/)?.[1];
      if (id && target) {
        const normalizedTarget = target.startsWith("/")
          ? target.replace(/^\/+/, "")
          : target.startsWith("xl/")
            ? target
            : `xl/${target.replace(/^\.\//, "")}`;
        relsMap.set(id, normalizedTarget);
      }
    }
  }

  const orderedSheets: Array<{ title: string; entryKey: string }> = [];
  const wbBuf = entries.get("xl/workbook.xml");
  if (wbBuf) {
    const wbXml = wbBuf.toString("utf8");
    const shRegex = /<sheet\b([^>]*?)\/?>/g;
    let sm: RegExpExecArray | null;
    let fallbackIdx = 1;
    while ((sm = shRegex.exec(wbXml)) !== null) {
      const attrs = sm[1] || "";
      const rawName = attrs.match(/\bname="([^"]+)"/)?.[1];
      const rId = attrs.match(/\br:id="([^"]+)"/)?.[1];
      const title = rawName ? decodeXmlEntities(rawName) : `Hoja ${fallbackIdx}`;
      const mappedKey = (rId && relsMap.get(rId)) || `xl/worksheets/sheet${fallbackIdx}.xml`;
      if (entries.has(mappedKey)) {
        orderedSheets.push({ title, entryKey: mappedKey });
      }
      fallbackIdx++;
    }
  }

  if (orderedSheets.length === 0) {
    const fallbackKeys = Array.from(entries.keys())
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number(a.match(/sheet(\d+)\.xml/i)?.[1] || 0);
        const nb = Number(b.match(/sheet(\d+)\.xml/i)?.[1] || 0);
        return na - nb;
      });
    fallbackKeys.forEach((k, idx) => {
      orderedSheets.push({ title: `Hoja ${idx + 1}`, entryKey: k });
    });
  }

  const outputBlocks: string[] = [];

  orderedSheets.slice(0, 8).forEach(({ title: sheetTitle, entryKey }) => {
    const sheetBuf = entries.get(entryKey);
    if (!sheetBuf) return;
    const xml = sheetBuf.toString("utf8");

    const rowsText: string[] = [];
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rowMatch: RegExpExecArray | null;

    while ((rowMatch = rowRegex.exec(xml)) !== null && rowsText.length < 250) {
      const rowXml = rowMatch[1];
      const cells: string[] = [];
      const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cellMatch: RegExpExecArray | null;
      let nextColIdx = 0;

      while ((cellMatch = cellRegex.exec(rowXml)) !== null) {
        const attrs = cellMatch[1] || "";
        const cellInner = cellMatch[2] || "";

        const refMatch = attrs.match(/\br="([A-Z]+)\d+"/);
        const colIdx = refMatch
          ? Math.min(40, colLettersToIndex(refMatch[1]))
          : nextColIdx;
        nextColIdx = colIdx + 1;

        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch ? typeMatch[1] : "";
        const styleMatch = attrs.match(/\bs="(\d+)"/);
        const styleIdx = styleMatch ? Number(styleMatch[1]) : -1;

        let val = "";
        if (cellType === "inlineStr") {
          const tParts: string[] = [];
          const tReg = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tReg.exec(cellInner)) !== null) {
            tParts.push(decodeXmlEntities(tm[1]));
          }
          val = tParts.join("").trim();
        } else {
          const vMatch = cellInner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1].trim()) : "";
          if (cellType === "s") {
            const sIdx = Number(rawV);
            val =
              Number.isFinite(sIdx) && sharedStrings[sIdx] !== undefined
                ? sharedStrings[sIdx]
                : rawV;
          } else if (cellType === "b") {
            val = rawV === "1" ? "TRUE" : "FALSE";
          } else if (cellType === "str" || cellType === "e") {
            val = rawV;
          } else {
            const num = Number(rawV);
            const isoDate =
              rawV !== "" &&
              !cellType &&
              styleIdx >= 0 &&
              dateStyleIndices.has(styleIdx)
                ? excelSerialToIsoDate(num)
                : null;

            if (isoDate) {
              val = isoDate;
            } else if (
              rawV !== "" &&
              !cellType &&
              Number.isFinite(num) &&
              rawV.includes(".") &&
              rawV.split(".")[1].length > 6
            ) {
              val = String(Math.round(num * 10000) / 10000);
            } else {
              val = rawV;
            }
          }
        }

        while (cells.length <= colIdx) {
          cells.push("");
        }
        cells[colIdx] = val.replace(/\s+/g, " ").trim();
      }

      while (cells.length > 0 && cells[cells.length - 1] === "") {
        cells.pop();
      }
      if (cells.some((c) => c !== "")) {
        rowsText.push(cells.join(" | "));
      }
    }

    if (rowsText.length > 0) {
      outputBlocks.push(`### Pestaña: ${sheetTitle}\n${rowsText.join("\n")}`);
    }
  });

  return outputBlocks.join("\n\n").trim();
}

function extractDocxText(zipBuffer: Buffer): string {
  const entries = readZipEntries(zipBuffer);
  const docXmlBuf = entries.get("word/document.xml");
  if (!docXmlBuf) return "";

  return decodeXmlEntities(
    docXmlBuf
      .toString("utf8")
      .replace(/<\/w:tr>/g, "\n")
      .replace(/<\/w:tc>/g, " | ")
      .replace(/<\/w:p>/g, "\n\n")
      .replace(/<w:br[^>]*\/>/g, "\n")
      .replace(/<w:tab[^>]*\/>/g, "\t")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeSmartPlainText(buf: Buffer): string {
  // UTF-16LE BOM (común en "Texto Unicode .txt/.csv" de Excel)
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  // UTF-8 (con o sin BOM) y fallback a Latin-1 / Windows-1252 si hay acentos españoles no-UTF8
  const start =
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      ? 3
      : 0;
  const slice = buf.subarray(start);
  const utf8Text = slice.toString("utf8");
  if (utf8Text.includes("\uFFFD")) {
    return slice.toString("latin1");
  }
  return utf8Text;
}

export function parseUserDocumentAttachment(params: {
  buffer: Buffer;
  fileName?: string | null;
  mimeType?: string | null;
}): ParsedAttachmentResult {
  const fileName = (params.fileName || "archivo").trim();
  const lowerName = fileName.toLowerCase();
  const mime = (params.mimeType || "").toLowerCase().trim();

  if (params.buffer.length > MAX_ATTACHMENT_BYTES) {
    return {
      kind: "unsupported",
      userMessage:
        "El archivo supera el límite de **15 MB** por mensaje 💜. Envíame una versión más ligera en **Excel (.xlsx)**, **CSV**, **PDF** o capturas de pantalla para revisarlo juntos.",
    };
  }

  // 1. Imágenes enviadas como archivo sin comprimir
  if (
    mime.startsWith("image/") ||
    /\.(png|jpe?g|webp|gif)$/i.test(lowerName)
  ) {
    const resolvedMime = mime.startsWith("image/")
      ? mime
      : lowerName.endsWith(".png")
        ? "image/png"
        : lowerName.endsWith(".webp")
          ? "image/webp"
          : "image/jpeg";
    return {
      kind: "image",
      buffer: params.buffer,
      mimeType: resolvedMime,
      fileName,
    };
  }

  // 2. Documentos PDF
  if (
    mime === "application/pdf" ||
    lowerName.endsWith(".pdf") ||
    params.buffer.subarray(0, 4).toString("utf8") === "%PDF"
  ) {
    if (params.buffer.length > MAX_INLINE_PDF_BYTES) {
      return {
        kind: "unsupported",
        userMessage:
          `El PDF **${fileName}** pesa más de **10 MB** 💜. Envíame únicamente las páginas que quieras revisar o exporta tu bitácora en **Excel (.xlsx)** / **CSV**.`,
      };
    }
    return {
      kind: "pdf",
      buffer: params.buffer,
      mimeType: "application/pdf",
      fileName,
    };
  }

  // 3. Archivos Excel antiguos (.xls binario OLE2 97-2003)
  if (
    lowerName.endsWith(".xls") &&
    params.buffer.subarray(0, 4).toString("hex") === "d0cf11e0"
  ) {
    return {
      kind: "unsupported",
      userMessage:
        `Recibí tu archivo **${fileName}**, pero está guardado en formato Excel antiguo (\`.xls\` 97-2003) 💜.\n\n` +
        `En Excel dale **Guardar como → Libro de Excel (.xlsx)**, **CSV (.csv)** o **PDF (.pdf)** y vuelve a adjuntármelo aquí para analizar todas tus columnas al instante.`,
    };
  }

  // 4. Hojas de cálculo Excel modernas (.xlsx)
  if (
    lowerName.endsWith(".xlsx") ||
    mime.includes("spreadsheetml") ||
    (params.buffer.subarray(0, 2).toString("utf8") === "PK" &&
      params.buffer.includes(Buffer.from("xl/workbook.xml")))
  ) {
    const text = extractXlsxText(params.buffer);
    if (!text) {
      return {
        kind: "unsupported",
        userMessage:
          `No encontré filas con datos legibles dentro de **${fileName}** 💜. Verifica que la hoja no esté vacía o protegida con contraseña, o envíamela en **CSV / PDF**.`,
      };
    }
    return {
      kind: "extracted_text",
      extractedText: text.slice(0, 45_000),
      fileName,
    };
  }

  // 5. Documentos Word (.docx)
  if (
    lowerName.endsWith(".docx") ||
    mime.includes("wordprocessingml") ||
    (params.buffer.subarray(0, 2).toString("utf8") === "PK" &&
      params.buffer.includes(Buffer.from("word/document.xml")))
  ) {
    const text = extractDocxText(params.buffer);
    if (!text) {
      return {
        kind: "unsupported",
        userMessage:
          `No pude extraer texto legible de **${fileName}** 💜. Si contiene solo imágenes escaneadas, guárdalo como **PDF** o envíame capturas de pantalla.`,
      };
    }
    return {
      kind: "extracted_text",
      extractedText: text.slice(0, 45_000),
      fileName,
    };
  }

  // 6. Archivos de texto plano / CSV / TSV / Markdown (soportando UTF-8, Windows-1252 / Latin-1 y UTF-16 de Excel)
  if (
    /\.(csv|tsv|txt|md|json)$/i.test(lowerName) ||
    mime.startsWith("text/") ||
    mime === "application/csv"
  ) {
    const text = decodeSmartPlainText(params.buffer)
      .replace(/\u0000/g, "")
      .trim();
    if (!text) {
      return {
        kind: "unsupported",
        userMessage: `El archivo **${fileName}** parece estar vacío 💜.`,
      };
    }
    return {
      kind: "extracted_text",
      extractedText: text.slice(0, 45_000),
      fileName,
    };
  }

  return {
    kind: "unsupported",
    userMessage:
      `Recibí tu archivo **${fileName}**, pero ese formato no puedo abrirlo directamente 💜.\n\n` +
      `Puedo analizar tus archivos en:\n` +
      `• **Excel (.xlsx)** o **CSV (.csv)** (ideal para tu bitácora)\n` +
      `• **PDF (.pdf)** o **Word (.docx)**\n` +
      `• **Fotos / capturas de pantalla**, notas de voz y texto.`,
  };
}

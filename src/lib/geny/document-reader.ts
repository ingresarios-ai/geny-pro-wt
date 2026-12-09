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
      // Ignorar entrada dañada individual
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

function extractXlsxText(zipBuffer: Buffer): string {
  const entries = readZipEntries(zipBuffer);
  if (entries.size === 0) return "";

  // 1. Leer sharedStrings.xml si existe
  const sharedStrings: string[] = [];
  const sharedBuf = entries.get("xl/sharedStrings.xml");
  if (sharedBuf) {
    const xml = sharedBuf.toString("utf8");
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let siMatch: RegExpExecArray | null;
    while ((siMatch = siRegex.exec(xml)) !== null) {
      const inner = siMatch[1];
      const parts: string[] = [];
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRegex.exec(inner)) !== null) {
        parts.push(decodeXmlEntities(tMatch[1]));
      }
      sharedStrings.push(parts.join("").trim());
    }
  }

  // 2. Leer nombres de pestañas desde xl/workbook.xml
  const sheetNames: string[] = [];
  const wbBuf = entries.get("xl/workbook.xml");
  if (wbBuf) {
    const wbXml = wbBuf.toString("utf8");
    const shRegex = /<sheet\b[^>]*name="([^"]+)"/g;
    let shMatch: RegExpExecArray | null;
    while ((shMatch = shRegex.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(shMatch[1]));
    }
  }

  // 3. Recorrer hojas xl/worksheets/sheet1.xml, sheet2.xml...
  const sheetKeys = Array.from(entries.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)\.xml/i)?.[1] || 0);
      const nb = Number(b.match(/sheet(\d+)\.xml/i)?.[1] || 0);
      return na - nb;
    })
    .slice(0, 8);

  const outputBlocks: string[] = [];

  sheetKeys.forEach((sheetKey, sheetIdx) => {
    const sheetBuf = entries.get(sheetKey);
    if (!sheetBuf) return;
    const xml = sheetBuf.toString("utf8");
    const sheetTitle = sheetNames[sheetIdx] || `Hoja ${sheetIdx + 1}`;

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
          } else {
            // Redondear decimales largos flotantes de Excel para legibilidad
            const num = Number(rawV);
            if (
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

      // Recortar celdas vacías finales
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
        "El archivo supera el límite de **15 MB** por mensaje 💜. Envíame una versión más ligera, en **Excel (.xlsx)**, **CSV**, **PDF** o capturas de pantalla para revisarlo juntos.",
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

  // 6. Archivos de texto plano / CSV / TSV / Markdown
  if (
    /\.(csv|tsv|txt|md|json)$/i.test(lowerName) ||
    mime.startsWith("text/") ||
    mime === "application/csv"
  ) {
    const text = params.buffer
      .toString("utf8")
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

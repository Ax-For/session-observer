#!/usr/bin/env node
/**
 * File scanning, JSONL line reading, and streaming utilities.
 * Handles recursive directory walking and incremental file event caching.
 */
const fs = require("fs");
const path = require("path");
const config = require("./config");
const { getSourceAdapter, resolveSourceAdapterForFile } = require("../shared/source-adapters");
const { locationFor } = require("./source-locations");
const { isDshCompressed, dshChunks, readDshBytes } = require("./zstd-frames");

/**
 * Recursively list source logs, including separately attributed child agents.
 */
function listJsonlFiles(dir, { zstd = false, dsh = false } = {}) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(current, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && (full.endsWith(".jsonl") || (zstd && full.endsWith(".jsonl.zst")) || (dsh && isDshCompressed(full)))) {
        out.push(full);
      }
    }
  }
  return out;
}

/**
 * Read a specific line from a JSONL file by line number.
 */
function readJsonlLine(file, targetLine) {
  if (!fs.existsSync(file) || !(targetLine > 0)) return "";
  if (isDshCompressed(file)) {
    let text = "";
    forEachCompleteJsonlLine(file, (line, number, locator) => {
      if (number !== targetLine) return;
      if (!locator.truncated) text = line;
      return false;
    }, { maxLineBytes: config.EVENT_DETAIL_MAX_LINE_BYTES });
    return text;
  }
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(64 * 1024);
  const parts = [];
  let currentLine = 1;
  let collecting = currentLine === targetLine;

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;

      let segmentStart = 0;
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] !== 10) continue;

        if (collecting) {
          parts.push(Buffer.from(buffer.subarray(segmentStart, index)));
          return Buffer.concat(parts).toString("utf8").replace(/\r$/, "");
        }

        currentLine += 1;
        segmentStart = index + 1;
        collecting = currentLine === targetLine;
      }

      if (collecting && segmentStart < bytesRead) {
        parts.push(Buffer.from(buffer.subarray(segmentStart, bytesRead)));
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  return collecting && parts.length ? Buffer.concat(parts).toString("utf8").replace(/\r$/, "") : "";
}

/**
 * Read a JSONL record by byte offset. Reverse event scans use this to avoid a
 * full line-count pass on very large active transcript files.
 */
function readJsonlLineAtOffset(file, offset, maxBytes = 0) {
  const startOffset = Number(offset);
  if (!fs.existsSync(file) || !Number.isFinite(startOffset) || startOffset < 0) return "";
  const byteLimit = Math.max(0, Number(maxBytes) || 0);
  if (isDshCompressed(file)) {
    const limit = byteLimit || config.EVENT_DETAIL_MAX_LINE_BYTES;
    const parts = [];
    let length = 0;
    readDshBytes(file, startOffset, limit + 1, (chunk) => {
      const newline = chunk.indexOf(10);
      const piece = newline >= 0 ? chunk.subarray(0, newline) : chunk;
      length += piece.length;
      if (length <= limit && piece.length) parts.push(piece);
      return newline < 0 && length <= limit;
    });
    return length <= limit ? Buffer.concat(parts).toString("utf8").replace(/\r$/, "") : "";
  }
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(64 * 1024);
  const parts = [];
  let position = startOffset;

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;

      let segmentEnd = bytesRead;
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] === 10) {
          segmentEnd = index;
          break;
        }
      }

      const collectedBytes = position - startOffset + segmentEnd;
      if (byteLimit > 0 && collectedBytes > byteLimit) return "";
      if (segmentEnd > 0) parts.push(Buffer.from(buffer.subarray(0, segmentEnd)));
      if (segmentEnd < bytesRead) break;
      position += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }

  return parts.length ? Buffer.concat(parts).toString("utf8").replace(/\r$/, "") : "";
}

/**
 * Iterate over every line of a JSONL file, calling `onLine` per line.
 * Return `false` from `onLine` to stop early.
 */
function forEachJsonlLine(file, onLine) {
  if (!fs.existsSync(file)) return;
  if (isDshCompressed(file)) {
    return forEachCompleteJsonlLine(file, (line, number, locator) => locator.truncated ? undefined : onLine(line, number),
      { maxLineBytes: config.EVENT_DETAIL_MAX_LINE_BYTES });
  }
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(64 * 1024);
  let parts = [];
  let lineNumber = 1;

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;

      let segmentStart = 0;
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] !== 10) continue;

        parts.push(Buffer.from(buffer.subarray(segmentStart, index)));
        const keepGoing = onLine(
          Buffer.concat(parts).toString("utf8").replace(/\r$/, ""),
          lineNumber
        );
        parts = [];
        lineNumber += 1;
        segmentStart = index + 1;
        if (keepGoing === false) return;
      }

      if (segmentStart < bytesRead) {
        parts.push(Buffer.from(buffer.subarray(segmentStart, bytesRead)));
      }
    }

    if (parts.length) {
      onLine(Buffer.concat(parts).toString("utf8").replace(/\r$/, ""), lineNumber);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Iterate only complete JSONL lines. A trailing partial line is returned instead
 * of parsed, which avoids dropping data while a log file is still being written.
 */
function forEachCompleteJsonlLine(file, onLine, options = {}) {
  const startOffset = Math.max(0, Number(options.startOffset) || 0);
  const initialLineNumber = Math.max(0, Number(options.initialLineNumber) || 0);
  const initialTailBuffer = String(options.initialTailBuffer || "");
  const endOffset = Number.isFinite(options.endOffset) ? options.endOffset : Infinity;
  const result = {
    lineCount: initialLineNumber,
    tailBuffer: "",
    endedWithNewline: options.initialEndedWithNewline === true,
  };
  if (!options.regularFileOnly && !fs.existsSync(file)) return result;
  const compressed = isDshCompressed(file);
  const regularOnly = options.regularFileOnly || compressed;
  const fd = fs.openSync(file, regularOnly ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : "r");
  const stat = regularOnly && fs.fstatSync(fd);
  if (regularOnly && !stat.isFile()) { fs.closeSync(fd); throw new Error("Source is not a regular file"); }
  let parts = [];
  let partsLength = 0;
  let truncatedBytes = 0;
  let lineNumber = initialLineNumber + 1;
  let byteOffset = startOffset;
  let lineByteOffset = Number.isFinite(Number(options.initialLineByteOffset))
    ? Math.max(0, Number(options.initialLineByteOffset))
    : startOffset;
  const maxLineBytes = Number(options.maxLineBytes) || 0;

  let prefix = Buffer.alloc(0);
  const pushSegment = (segment) => {
    if (!segment.length) return;
    if (maxLineBytes > 0) {
      const keep = Math.min(segment.length, maxLineBytes - partsLength);
      const required = partsLength + keep;
      if (prefix.length < required) {
        const next = Buffer.allocUnsafe(Math.min(maxLineBytes, Math.max(required, prefix.length * 2)));
        prefix.copy(next, 0, 0, partsLength);
        prefix = next;
      }
      segment.copy(prefix, partsLength, 0, keep);
      partsLength = required;
      truncatedBytes += segment.length - keep;
    } else {
      parts.push(Buffer.from(segment));
      partsLength += segment.length;
    }
  };

  const retainedBytes = () => maxLineBytes > 0 ? prefix.subarray(0, partsLength) : Buffer.concat(parts, partsLength);

  const emitLine = (lastSegment) => {
    const byteLength = partsLength + truncatedBytes + lastSegment.length;
    let bytes = maxLineBytes > 0 ? lastSegment.subarray(0, maxLineBytes) : lastSegment;
    if (partsLength) {
      pushSegment(lastSegment);
      bytes = retainedBytes();
    }
    const line = bytes.toString("utf8").replace(/\r$/, "");
    const keepGoing = onLine(line, lineNumber, {
      byteOffset: lineByteOffset,
      byteLength,
      truncated: bytes.length < byteLength,
    });
    result.lineCount = lineNumber;
    result.endedWithNewline = true;
    parts = [];
    partsLength = 0;
    truncatedBytes = 0;
    lineNumber += 1;
    return keepGoing;
  };

  if (initialTailBuffer) {
    pushSegment(Buffer.from(initialTailBuffer));
    result.endedWithNewline = false;
  }

  function* plainChunks() {
    const buffer = Buffer.alloc(64 * 1024);
    while (true) {
      const readLength = Math.min(buffer.length, endOffset - byteOffset);
      if (readLength <= 0) return;
      const bytesRead = fs.readSync(fd, buffer, 0, readLength, byteOffset);
      if (bytesRead <= 0) {
        if (options.regularFileOnly && Number.isFinite(endOffset)) throw new Error("Source truncated during history scan");
        return;
      }
      yield buffer.subarray(0, bytesRead);
    }
  }

  try {
    const chunks = compressed ? dshChunks(fd, Math.min(stat.size, endOffset), result) : plainChunks();
    for (const buffer of chunks) {
      const bytesRead = buffer.length;
      let segmentStart = 0;
      for (let index = buffer.indexOf(10); index !== -1; index = buffer.indexOf(10, segmentStart)) {
        const keepGoing = emitLine(buffer.subarray(segmentStart, index));
        segmentStart = index + 1;
        lineByteOffset = byteOffset + segmentStart;
        if (keepGoing === false) return result;
      }

      if (segmentStart < bytesRead) {
        pushSegment(buffer.subarray(segmentStart, bytesRead));
        result.endedWithNewline = false;
      }
      byteOffset += bytesRead;
    }

    if (partsLength) {
      result.tailBuffer = retainedBytes().toString("utf8").replace(/\r$/, "");
    }
    if (result.partialFrame || result.skippedFrames) result.endedWithNewline = false;
  } finally {
    fs.closeSync(fd);
  }

  return result;
}

/**
 * Scan a fixed prefix backwards. Offsets delimit complete lines, so a large
 * or still-growing last line never needs to be assembled in memory.
 */
function forEachCompleteJsonlLineReverse(file, onLine, options = {}) {
  const countLines = options.countLines !== false;
  const result = { lineCount: countLines ? 0 : null, endedWithNewline: false, stoppedEarly: false };
  if (!fs.existsSync(file)) return result;
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const maxLineBytes = Math.max(0, Number(options.maxLineBytes) || 0);
  let prefix = Buffer.alloc(0);
  try {
    const limit = Number.isSafeInteger(options.endOffset) ? Math.max(0, options.endOffset) : Infinity;
    const size = Math.min(fs.fstatSync(fd).size, limit);
    if (!size) return result;
    if (countLines) {
      for (let offset = 0; offset < size;) {
        const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!read) break;
        const chunk = buffer.subarray(0, read);
        for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) result.lineCount++;
        offset += read;
      }
    }
    let number = result.lineCount;
    let lineEnd = null;
    function emit(start, chunk, chunkStart) {
      if (lineEnd == null) return true;
      const byteLength = lineEnd - start;
      const keep = maxLineBytes ? Math.min(byteLength, maxLineBytes) : byteLength;
      const offset = start - chunkStart;
      let bytes = chunk.subarray(offset, offset + keep);
      if (bytes.length < keep) {
        if (prefix.length < keep) prefix = Buffer.allocUnsafe(keep);
        const read = fs.readSync(fd, prefix, 0, keep, start);
        if (read !== keep) return false;
        bytes = prefix.subarray(0, keep);
      }
      const more = onLine(bytes.toString("utf8").replace(/\r$/, ""), number, {
        byteOffset: start, byteLength, truncated: keep < byteLength,
      });
      if (number != null) number--;
      return more !== false;
    }

    for (let end = size; end > 0;) {
      const start = Math.max(0, end - buffer.length);
      const read = fs.readSync(fd, buffer, 0, end - start, start);
      if (read !== end - start) break;
      const chunk = buffer.subarray(0, read);
      if (end === size) result.endedWithNewline = chunk[read - 1] === 10;
      let i = chunk.lastIndexOf(10);
      while (i !== -1) {
        if (!emit(start + i + 1, chunk, start)) { result.stoppedEarly = true; return result; }
        lineEnd = start + i;
        i = i > 0 ? chunk.lastIndexOf(10, i - 1) : -1;
      }
      if (start === 0 && !emit(0, chunk, start)) result.stoppedEarly = true;
      end = start;
    }
  } finally {
    fs.closeSync(fd);
  }
  return result;
}

/**
 * Get a stat-based signature for a file path to detect changes.
 */
function getPathSignature(target) {
  if (!fs.existsSync(target)) return "missing";
  const stat = fs.statSync(target);
  return `${stat.size}:${stat.mtimeMs}`;
}

/**
 * Resolve a transcript's source and parser, including configured roots.
 */
function resolveParserForFile(filePath, parsers) {
  const location = locationFor(filePath);
  const adapter = location ? getSourceAdapter(location.sourceType) : resolveSourceAdapterForFile(filePath);
  const parser = parsers[adapter.parserKey] || parsers.parseCodexLineToEvent;
  const sessionsDir = location?.path || {
    codex: config.SESSIONS_DIR, claude: config.CLAUDE_PROJECTS_DIR, qwen: config.QWEN_PROJECTS_DIR, dsh: config.DSH_SESSIONS_DIR,
  }[adapter.key] || config.SESSIONS_DIR;
  return { adapter, parser, sessionsDir };
}

module.exports = {
  listJsonlFiles,
  readJsonlLine,
  readJsonlLineAtOffset,
  forEachJsonlLine,
  forEachCompleteJsonlLine,
  forEachCompleteJsonlLineReverse,
  getPathSignature,
  resolveParserForFile,
};

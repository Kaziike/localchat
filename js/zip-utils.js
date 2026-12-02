(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.LocalChatZip = factory();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    // Precompute CRC-32 table
    const CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        CRC32_TABLE[i] = c >>> 0;
    }

    function crc32(bytes) {
        let crc = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) {
            crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    const ALREADY_COMPRESSED_EXT = /\.(zip|rar|7z|gz|bz2|xz|zst|jpe?g|png|gif|webp|avif|heic|mp4|mov|m4v|webm|mkv|avi|mp3|aac|ogg|flac|m4a|pdf|docx|xlsx|pptx|apk|ipa|woff2?)$/i;

    function sanitizeZipPath(rawPath) {
        if (typeof rawPath !== 'string') return '';
        const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
        const parts = normalized.split('/').filter(seg => seg && seg !== '.' && seg !== '..');
        return parts.join('/');
    }

    function sanitizeFolderName(name) {
        const cleaned = String(name || 'folder')
            .replace(/[\\/:*?"<>|]+/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120);
        return cleaned || 'folder';
    }

    function encodeDosDateTime(timestampMs) {
        const date = new Date(timestampMs || Date.now());
        const year = Math.max(1980, Math.min(2107, date.getFullYear()));
        const month = date.getMonth() + 1;
        const day = date.getDate();
        const hours = date.getHours();
        const minutes = date.getMinutes();
        const seconds = Math.floor(date.getSeconds() / 2);

        const dosTime = (hours << 11) | (minutes << 5) | seconds;
        const dosDate = ((year - 1980) << 9) | (month << 5) | day;
        return { dosTime, dosDate };
    }

    function encodeUtf8(str) {
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(str);
        }
        const buf = Buffer.from(str, 'utf8');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }

    async function readBytes(source) {
        if (source instanceof Uint8Array) return source;
        if (source instanceof ArrayBuffer) return new Uint8Array(source);
        if (typeof Buffer !== 'undefined' && Buffer.isBuffer(source)) {
            return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        }
        if (source && typeof source.arrayBuffer === 'function') {
            return new Uint8Array(await source.arrayBuffer());
        }
        if (typeof source === 'string') {
            return encodeUtf8(source);
        }
        return new Uint8Array(0);
    }

    async function deflateRawBytes(inputBytes) {
        if (typeof CompressionStream === 'function') {
            try {
                const cs = new CompressionStream('deflate-raw');
                const writer = cs.writable.getWriter();
                const writePromise = writer.write(inputBytes).then(() => writer.close());
                const reader = cs.readable.getReader();
                const chunks = [];
                let totalLen = 0;
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (value) {
                        chunks.push(value);
                        totalLen += value.byteLength;
                    }
                }
                await writePromise;
                const out = new Uint8Array(totalLen);
                let offset = 0;
                for (const c of chunks) {
                    out.set(c, offset);
                    offset += c.byteLength;
                }
                return out;
            } catch (e) {
                return null;
            }
        }
        // Node.js fallback for testing environments without global CompressionStream
        if (typeof process !== 'undefined' && process.versions && process.versions.node) {
            try {
                const zlib = require('zlib');
                const compressed = zlib.deflateRawSync(inputBytes, { level: 6 });
                return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
            } catch (e) {
                return null;
            }
        }
        return null;
    }

    function makeAbortError() {
        const err = new Error('Đã hủy nén thư mục.');
        err.name = 'AbortError';
        return err;
    }

    /**
     * Tạo nội dung nhị phân chuẩn ZIP (UTF-8 filename flag 0x0800, CRC32, Deflate-Raw hoặc Store).
     * entries: Array<{ path: string, file?: Blob|File|Uint8Array|ArrayBuffer|string, isDirectory?: boolean, lastModified?: number }>
     */
    async function buildZipBuffer(entries, options = {}) {
        const { onProgress, signal, compress = true } = options;
        const safeEntries = Array.isArray(entries) ? entries : [];
        const totalFiles = safeEntries.filter(e => e && !e.isDirectory).length;

        const localParts = [];
        const centralParts = [];
        const seenPaths = new Set();
        let offset = 0;
        let processedFiles = 0;
        let originalBytes = 0;
        let compressedBytes = 0;

        for (let i = 0; i < safeEntries.length; i++) {
            if (signal && signal.aborted) {
                throw makeAbortError();
            }
            const entry = safeEntries[i];
            if (!entry || !entry.path) continue;

            const isDir = Boolean(entry.isDirectory);
            let cleanPath = sanitizeZipPath(entry.path);
            if (!cleanPath) continue;
            if (isDir && !cleanPath.endsWith('/')) {
                cleanPath += '/';
            }
            if (seenPaths.has(cleanPath)) continue;
            seenPaths.add(cleanPath);

            const nameBytes = encodeUtf8(cleanPath);
            const rawBytes = isDir ? new Uint8Array(0) : await readBytes(entry.file);
            if (signal && signal.aborted) {
                throw makeAbortError();
            }

            const crc = crc32(rawBytes);
            const uncompressedSize = rawBytes.byteLength;
            originalBytes += uncompressedSize;

            let method = 0; // STORE
            let payloadBytes = rawBytes;

            if (
                compress &&
                !isDir &&
                uncompressedSize > 64 &&
                !ALREADY_COMPRESSED_EXT.test(cleanPath)
            ) {
                const deflated = await deflateRawBytes(rawBytes);
                if (deflated && deflated.byteLength < uncompressedSize) {
                    method = 8; // DEFLATE
                    payloadBytes = deflated;
                }
            }

            const compressedSize = payloadBytes.byteLength;
            compressedBytes += compressedSize;

            const lastMod = entry.lastModified || (entry.file && entry.file.lastModified) || Date.now();
            const { dosTime, dosDate } = encodeDosDateTime(lastMod);
            const gpFlag = 0x0800; // UTF-8 filename encoding
            const versionNeeded = method === 8 ? 20 : 10;

            // Local File Header (30 bytes + filename)
            const localHeader = new Uint8Array(30 + nameBytes.length);
            const lv = new DataView(localHeader.buffer);
            lv.setUint32(0, 0x04034b50, true); // signature
            lv.setUint16(4, versionNeeded, true);
            lv.setUint16(6, gpFlag, true);
            lv.setUint16(8, method, true);
            lv.setUint16(10, dosTime, true);
            lv.setUint16(12, dosDate, true);
            lv.setUint32(14, crc, true);
            lv.setUint32(18, compressedSize, true);
            lv.setUint32(22, uncompressedSize, true);
            lv.setUint16(26, nameBytes.length, true);
            lv.setUint16(28, 0, true); // extra length
            localHeader.set(nameBytes, 30);

            localParts.push(localHeader);
            if (payloadBytes.byteLength > 0) {
                localParts.push(payloadBytes);
            }

            // Central Directory File Header (46 bytes + filename)
            const centralHeader = new Uint8Array(46 + nameBytes.length);
            const cv = new DataView(centralHeader.buffer);
            cv.setUint32(0, 0x02014b50, true); // signature
            cv.setUint16(4, 20, true); // version made by
            cv.setUint16(6, versionNeeded, true);
            cv.setUint16(8, gpFlag, true);
            cv.setUint16(10, method, true);
            cv.setUint16(12, dosTime, true);
            cv.setUint16(14, dosDate, true);
            cv.setUint32(16, crc, true);
            cv.setUint32(20, compressedSize, true);
            cv.setUint32(24, uncompressedSize, true);
            cv.setUint16(28, nameBytes.length, true);
            cv.setUint16(30, 0, true); // extra length
            cv.setUint16(32, 0, true); // comment length
            cv.setUint16(34, 0, true); // disk number
            cv.setUint16(36, 0, true); // internal attrs
            cv.setUint32(38, isDir ? 0x10 : 0x20, true); // external attrs (DOS directory / archive)
            cv.setUint32(42, offset, true); // local header offset
            centralHeader.set(nameBytes, 46);

            centralParts.push(centralHeader);
            offset += localHeader.byteLength + payloadBytes.byteLength;

            if (!isDir) {
                processedFiles++;
                if (typeof onProgress === 'function') {
                    const percent = totalFiles > 0 ? Math.min(99, Math.round((processedFiles / totalFiles) * 100)) : 100;
                    onProgress({
                        processedFiles,
                        totalFiles,
                        currentPath: cleanPath,
                        percent
                    });
                }
            }
        }

        const centralDirOffset = offset;
        let centralDirSize = 0;
        for (const c of centralParts) {
            centralDirSize += c.byteLength;
        }

        // End of Central Directory Record (22 bytes)
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(4, 0, true); // disk number
        ev.setUint16(6, 0, true); // central dir disk
        ev.setUint16(8, centralParts.length, true);
        ev.setUint16(10, centralParts.length, true);
        ev.setUint32(12, centralDirSize, true);
        ev.setUint32(16, centralDirOffset, true);
        ev.setUint16(20, 0, true); // comment length

        const totalSize = offset + centralDirSize + eocd.byteLength;
        const zipBytes = new Uint8Array(totalSize);
        let writePos = 0;
        for (const part of localParts) {
            zipBytes.set(part, writePos);
            writePos += part.byteLength;
        }
        for (const part of centralParts) {
            zipBytes.set(part, writePos);
            writePos += part.byteLength;
        }
        zipBytes.set(eocd, writePos);

        if (typeof onProgress === 'function') {
            onProgress({
                processedFiles: totalFiles,
                totalFiles,
                currentPath: '',
                percent: 100
            });
        }

        return {
            bytes: zipBytes,
            entryCount: centralParts.length,
            fileCount: processedFiles,
            originalBytes,
            compressedBytes: zipBytes.byteLength
        };
    }

    async function createZipFile(folderName, entries, options = {}) {
        const cleanName = sanitizeFolderName(folderName);
        const zipName = cleanName.toLowerCase().endsWith('.zip') ? cleanName : `${cleanName}.zip`;
        const result = await buildZipBuffer(entries, options);

        let fileObj;
        if (typeof File === 'function') {
            fileObj = new File([result.bytes], zipName, {
                type: 'application/zip',
                lastModified: Date.now()
            });
        } else {
            fileObj = new Blob([result.bytes], { type: 'application/zip' });
            fileObj.name = zipName;
        }

        return {
            file: fileObj,
            zipName,
            fileCount: result.fileCount,
            entryCount: result.entryCount,
            originalBytes: result.originalBytes,
            compressedBytes: result.compressedBytes
        };
    }

    // Đọc toàn bộ FileSystemDirectoryEntry đệ quy (kéo thả thư mục từ máy tính)
    function readAllDirectoryEntries(dirReader) {
        return new Promise((resolve, reject) => {
            const all = [];
            function readNext() {
                dirReader.readEntries(batch => {
                    if (!batch || batch.length === 0) {
                        resolve(all);
                    } else {
                        all.push(...batch);
                        readNext();
                    }
                }, reject);
            }
            readNext();
        });
    }

    function readFileEntry(fileEntry) {
        return new Promise((resolve, reject) => {
            fileEntry.file(resolve, reject);
        });
    }

    async function collectFilesFromDirectoryEntry(dirEntry, basePath = '') {
        const results = [];
        const folderPath = basePath ? `${basePath}/${dirEntry.name}` : dirEntry.name;
        const reader = dirEntry.createReader();
        const children = await readAllDirectoryEntries(reader);

        if (children.length === 0) {
            results.push({ path: `${folderPath}/`, isDirectory: true });
            return results;
        }

        for (const child of children) {
            if (child.isFile) {
                try {
                    const file = await readFileEntry(child);
                    results.push({
                        path: `${folderPath}/${child.name}`,
                        file,
                        isDirectory: false,
                        lastModified: file.lastModified
                    });
                } catch (e) {
                    // Bỏ qua file không đọc được quyền truy cập
                }
            } else if (child.isDirectory) {
                const subEntries = await collectFilesFromDirectoryEntry(child, folderPath);
                results.push(...subEntries);
            }
        }
        return results;
    }

    function groupFolderInputFiles(fileList) {
        const files = Array.from(fileList || []);
        if (files.length === 0) return [];

        const folderMap = new Map();
        files.forEach(file => {
            const relPath = sanitizeZipPath(file.webkitRelativePath || file.name);
            const firstSlash = relPath.indexOf('/');
            const folderName = firstSlash > 0 ? relPath.slice(0, firstSlash) : 'ThuMuc';
            if (!folderMap.has(folderName)) {
                folderMap.set(folderName, []);
            }
            folderMap.get(folderName).push({
                path: relPath || `${folderName}/${file.name}`,
                file,
                isDirectory: false,
                lastModified: file.lastModified
            });
        });

        return Array.from(folderMap.entries()).map(([folderName, entries]) => ({
            folderName,
            entries
        }));
    }

    return {
        crc32,
        sanitizeZipPath,
        sanitizeFolderName,
        buildZipBuffer,
        createZipFile,
        collectFilesFromDirectoryEntry,
        groupFolderInputFiles
    };
});

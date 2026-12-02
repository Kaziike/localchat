const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const zipUtils = require('../js/zip-utils.js');
const mdUtils = require('../js/markdown-utils.js');

// Helper: Parse a ZIP buffer to verify headers, UTF-8 names, CRC32 and decompressed payloads
function parseZipEntries(zipBytes) {
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    const entries = [];
    let offset = 0;

    while (offset + 4 <= zipBytes.byteLength) {
        const sig = view.getUint32(offset, true);
        if (sig !== 0x04034b50) break;

        const gpFlag = view.getUint16(offset + 6, true);
        const method = view.getUint16(offset + 8, true);
        const crc = view.getUint32(offset + 14, true);
        const compSize = view.getUint32(offset + 18, true);
        const uncompSize = view.getUint32(offset + 22, true);
        const nameLen = view.getUint16(offset + 26, true);
        const extraLen = view.getUint16(offset + 28, true);

        const nameStart = offset + 30;
        const name = Buffer.from(zipBytes.subarray(nameStart, nameStart + nameLen)).toString('utf8');
        const dataStart = nameStart + nameLen + extraLen;
        const rawPayload = zipBytes.subarray(dataStart, dataStart + compSize);

        let contentBytes;
        if (method === 0) {
            contentBytes = rawPayload;
        } else if (method === 8) {
            contentBytes = new Uint8Array(zlib.inflateRawSync(rawPayload));
        } else {
            throw new Error(`Unsupported compression method: ${method}`);
        }

        assert.equal(contentBytes.byteLength, uncompSize, `Size mismatch for ${name}`);
        assert.equal(zipUtils.crc32(contentBytes), crc, `CRC32 mismatch for ${name}`);
        assert.equal((gpFlag & 0x0800) !== 0, true, `UTF-8 flag should be set for ${name}`);

        entries.push({ name, method, content: Buffer.from(contentBytes).toString('utf8') });
        offset = dataStart + compSize;
    }

    return entries;
}

test('zip-utils: builds valid ZIP archive with nested UTF-8 folders, empty dirs, and deflation', async () => {
    const repeatedText = 'Xin chào thế giới LocalChat Wi-Fi! '.repeat(40);
    const progressEvents = [];

    const result = await zipUtils.buildZipBuffer(
        [
            { path: 'Báo cáo/readme.md', file: '# Tiêu đề\n\nNội dung **quan trọng**.' },
            { path: 'Báo cáo/sub/data.txt', file: repeatedText },
            { path: 'Báo cáo/empty_dir/', isDirectory: true },
            { path: 'Báo cáo/already.png', file: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]) }
        ],
        {
            onProgress: (ev) => progressEvents.push(ev)
        }
    );

    assert.equal(result.fileCount, 3);
    assert.equal(result.entryCount, 4);
    assert.ok(progressEvents.length >= 3);
    assert.equal(progressEvents[progressEvents.length - 1].percent, 100);

    const parsed = parseZipEntries(result.bytes);
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].name, 'Báo cáo/readme.md');
    assert.equal(parsed[0].content, '# Tiêu đề\n\nNội dung **quan trọng**.');
    assert.equal(parsed[1].name, 'Báo cáo/sub/data.txt');
    assert.equal(parsed[1].content, repeatedText);
    assert.equal(parsed[1].method, 8, 'Compressible text file should use DEFLATE');
    assert.equal(parsed[2].name, 'Báo cáo/empty_dir/');
    assert.equal(parsed[3].name, 'Báo cáo/already.png');
    assert.equal(parsed[3].method, 0, 'Already-compressed PNG should use STORE');

    // On Windows, also verify PowerShell Expand-Archive can extract our ZIP cleanly
    if (process.platform === 'win32') {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localchat-zip-test-'));
        const zipPath = path.join(tmpDir, 'test.zip');
        const outDir = path.join(tmpDir, 'extracted');
        try {
            fs.writeFileSync(zipPath, result.bytes);
            execFileSync('powershell.exe', [
                '-NoProfile',
                '-Command',
                `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${outDir}' -Force`
            ], { stdio: 'pipe' });
            const extractedMd = fs.readFileSync(path.join(outDir, 'Báo cáo', 'readme.md'), 'utf8');
            assert.equal(extractedMd, '# Tiêu đề\n\nNội dung **quan trọng**.');
            const extractedTxt = fs.readFileSync(path.join(outDir, 'Báo cáo', 'sub', 'data.txt'), 'utf8');
            assert.equal(extractedTxt, repeatedText);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }
});

test('zip-utils: sanitizes dangerous paths and groups webkitRelativePath folder files', () => {
    assert.equal(zipUtils.sanitizeZipPath('/../../etc/passwd'), 'etc/passwd');
    assert.equal(zipUtils.sanitizeZipPath('Folder\\Sub\\file.txt'), 'Folder/Sub/file.txt');
    assert.equal(zipUtils.sanitizeFolderName('Dự án: 2026/05*'), 'Dự án_ 2026_05_');

    const grouped = zipUtils.groupFolderInputFiles([
        { name: 'a.txt', webkitRelativePath: 'ProjectA/a.txt', lastModified: 1000 },
        { name: 'b.txt', webkitRelativePath: 'ProjectA/src/b.txt', lastModified: 2000 },
        { name: 'c.txt', webkitRelativePath: 'ProjectB/c.txt', lastModified: 3000 }
    ]);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].folderName, 'ProjectA');
    assert.equal(grouped[0].entries.length, 2);
    assert.equal(grouped[1].folderName, 'ProjectB');
    assert.equal(grouped[1].entries.length, 1);
});

test('markdown-utils: renders rich formatted text and Markdown elements accurately', () => {
    // Bold, italic, strikethrough, inline code, newlines
    const basic = mdUtils.renderMarkdown('Dòng 1 **in đậm** và *in nghiêng* và ~~gạch~~ và `code`\nDòng 2 ***đậm nghiêng***');
    assert.ok(basic.includes('<strong>in đậm</strong>'));
    assert.ok(basic.includes('<em>in nghiêng</em>'));
    assert.ok(basic.includes('<del>gạch</del>'));
    assert.ok(basic.includes('<code class="md-inline-code">code</code>'));
    assert.ok(basic.includes('<br>'));
    assert.ok(basic.includes('<strong><em>đậm nghiêng</em></strong>'));

    // Preserve snake_case identifiers without turning underscores into italics
    const snake = mdUtils.renderMarkdown('Biến my_variable_name không bị nghiêng');
    assert.ok(!snake.includes('<em>'));
    assert.ok(snake.includes('my_variable_name'));

    // Headings, lists, task lists, blockquotes, fenced code blocks, tables, links
    const doc = [
        '# Tiêu đề chính',
        '## Mục phụ',
        '> Đây là trích dẫn',
        '- Mục 1',
        '- [x] Hoàn thành',
        '- [ ] Chưa xong',
        '1. Bước một',
        '2. Bước hai',
        '```js',
        'const x = 1 < 2;',
        '```',
        '| Cột A | Cột B |',
        '| --- | ---: |',
        '| Giá trị 1 | 100 |',
        '[Trang chủ](https://example.com/docs?a=1&b=2)'
    ].join('\n');

    const html = mdUtils.renderMarkdown(doc);
    assert.ok(html.includes('<h1 class="md-heading md-h1">Tiêu đề chính</h1>'));
    assert.ok(html.includes('<h2 class="md-heading md-h2">Mục phụ</h2>'));
    assert.ok(html.includes('<blockquote class="md-blockquote">Đây là trích dẫn</blockquote>'));
    assert.ok(html.includes('class="md-task-item is-checked"'));
    assert.ok(html.includes('<ol class="md-list"><li>Bước một</li><li>Bước hai</li></ol>'));
    assert.ok(html.includes('<pre><code>const x = 1 &lt; 2;</code></pre>'));
    assert.ok(html.includes('<table class="md-table">'));
    assert.ok(html.includes('style="text-align:right"'));
    assert.ok(html.includes('<a href="https://example.com/docs?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Trang chủ</a>'));
});

test('markdown-utils: blocks XSS vectors and unsafe URL protocols', () => {
    const xss1 = mdUtils.renderMarkdown('<script>alert(1)</script> **safe**');
    assert.ok(!xss1.includes('<script>'));
    assert.ok(xss1.includes('&lt;script&gt;'));
    assert.ok(xss1.includes('<strong>safe</strong>'));

    const xss2 = mdUtils.renderMarkdown('[Click me](javascript:alert(1))');
    assert.ok(!xss2.includes('href="javascript:'));

    const xss3 = mdUtils.renderMarkdown('<img src=x onerror=alert(1)>');
    assert.ok(!xss3.includes('<img'));

    const plain = mdUtils.renderPlainText('**không in đậm**\nDòng 2 https://example.com');
    assert.ok(!plain.includes('<strong>'));
    assert.ok(plain.includes('<br>'));
    assert.ok(plain.includes('<a href="https://example.com"'));
});

test('markdown-utils: helper functions stripMarkdownToPlain, hasMarkdownFormatting, file type checks', () => {
    assert.equal(mdUtils.stripMarkdownToPlain('# Tiêu đề\n**Xin chào** *bạn* [link](https://a.com)'), 'Tiêu đề Xin chào bạn link');
    assert.equal(mdUtils.hasMarkdownFormatting('Chào bạn'), false);
    assert.equal(mdUtils.hasMarkdownFormatting('**Chào bạn**'), true);
    assert.equal(mdUtils.hasMarkdownFormatting('Dòng 1\nDòng 2'), true);
    assert.equal(mdUtils.isMarkdownFile('README.md'), true);
    assert.equal(mdUtils.isMarkdownFile('notes.MARKDOWN'), true);
    assert.equal(mdUtils.isMarkdownFile('photo.png'), false);
    assert.equal(mdUtils.isZipFile('folder.zip'), true);
});

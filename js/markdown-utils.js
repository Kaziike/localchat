(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.LocalChatMarkdown = factory();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    function escapeHtml(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function isSafeUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return false;
        const trimmed = rawUrl.trim();
        return /^(https?:\/\/|mailto:)/i.test(trimmed);
    }

    function isMarkdownFile(fileName) {
        return /\.(md|markdown|mdown|mkd)$/i.test(fileName || '');
    }

    function isZipFile(fileName) {
        return /\.(zip|rar|7z|tar|gz|tgz)$/i.test(fileName || '');
    }

    function renderPlainText(text) {
        const escaped = escapeHtml(text || '').replace(/\r\n?/g, '\n');
        const urlRegex = /(https?:\/\/[^\s<]+[^<.,:;"')\]\s])/g;
        const linked = escaped.replace(
            urlRegex,
            url => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
        );
        return linked.replace(/\n/g, '<br>');
    }

    function formatInlineMarkdown(rawText) {
        if (!rawText) return '';
        const tokens = [];
        function stash(html) {
            const idx = tokens.length;
            tokens.push(html);
            return `\u0000MDTOK${idx}\u0000`;
        }

        let str = escapeHtml(rawText);

        // 1. Inline code (`code`) — protect from further inline formatting
        str = str.replace(/`([^`\n]+)`/g, (_, code) => {
            return stash(`<code class="md-inline-code">${code}</code>`);
        });

        // 2. Markdown links: [label](url)
        str = str.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, rawHref) => {
            const decodedHref = rawHref.replace(/&amp;/g, '&');
            if (!isSafeUrl(decodedHref)) {
                return match;
            }
            const safeHref = escapeHtml(decodedHref);
            // Allow nested bold/italic inside link label
            const formattedLabel = applyBasicEmphasis(label);
            return stash(`<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${formattedLabel}</a>`);
        });

        // 3. Bare URLs (http/https)
        str = str.replace(/(https?:\/\/[^\s<]+[^<.,:;"')\]\s])/g, (url) => {
            return stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
        });

        // 4. Emphasis: bold+italic, bold, italic, strikethrough
        str = applyBasicEmphasis(str);

        // 5. Restore stashed tokens
        str = str.replace(/\u0000MDTOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || '');
        return str;
    }

    function applyBasicEmphasis(str) {
        // Bold + Italic: ***text*** or ___text___
        str = str.replace(/\*\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*\*/g, '<strong><em>$1</em></strong>');
        str = str.replace(/(^|[^\w])___([^\s_](?:[\s\S]*?[^\s_])?)___(?=[^\w]|$)/g, '$1<strong><em>$2</em></strong>');

        // Bold: **text** or __text__
        str = str.replace(/\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*/g, '<strong>$1</strong>');
        str = str.replace(/(^|[^\w])__([^\s_](?:[\s\S]*?[^\s_])?)__(?=[^\w]|$)/g, '$1<strong>$2</strong>');

        // Strikethrough: ~~text~~
        str = str.replace(/~~([^\s~](?:[\s\S]*?[^\s~])?)~~/g, '<del>$1</del>');

        // Italic: *text* or _text_ (avoid matching snake_case_words)
        str = str.replace(/(^|[^*])\*([^\s*](?:[^*]*?[^\s*])?)\*(?!\*)/g, '$1<em>$2</em>');
        str = str.replace(/(^|[^\w])_([^\s_](?:[^_]*?[^\s_])?)_(?=[^\w]|$)/g, '$1<em>$2</em>');

        return str;
    }

    function isTableSeparatorLine(line) {
        const trimmed = line.trim();
        if (!trimmed.includes('-')) return false;
        const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
        const cells = stripped.split('|').map(c => c.trim());
        return cells.length >= 1 && cells.every(c => /^:?-{3,}:?$/.test(c));
    }

    function splitTableRow(line) {
        const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
        return trimmed.split('|').map(c => c.trim());
    }

    function parseTableAlignments(sepLine) {
        return splitTableRow(sepLine).map(cell => {
            const left = cell.startsWith(':');
            const right = cell.endsWith(':');
            if (left && right) return 'center';
            if (right) return 'right';
            if (left) return 'left';
            return '';
        });
    }

    function isBlockStart(lines, idx) {
        const line = lines[idx];
        if (line === undefined) return true;
        const trimmed = line.trim();
        if (!trimmed) return true;
        if (/^```/.test(trimmed)) return true;
        if (/^#{1,6}\s+/.test(trimmed)) return true;
        if (/^>\s?/.test(trimmed)) return true;
        if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) return true;
        if (/^[-*+]\s+/.test(trimmed)) return true;
        if (/^\d+\.\s+/.test(trimmed)) return true;
        if (
            trimmed.includes('|') &&
            idx + 1 < lines.length &&
            isTableSeparatorLine(lines[idx + 1])
        ) {
            return true;
        }
        return false;
    }

    /**
     * Render Markdown thành HTML an toàn (chống XSS 100%).
     * Hỗ trợ: heading, bold, italic, strikethrough, inline code, fenced code blocks,
     * blockquote, unordered/ordered/task lists, tables, horizontal rule, links, auto-links và xuống dòng.
     */
    function renderMarkdown(rawText) {
        if (rawText === null || rawText === undefined) return '';
        const text = String(rawText).replace(/\r\n?/g, '\n');
        const lines = text.split('\n');
        const htmlBlocks = [];
        let i = 0;

        while (i < lines.length) {
            const line = lines[i];
            const trimmed = line.trim();

            // Blank line
            if (!trimmed) {
                i++;
                continue;
            }

            // 1. Fenced code block: ```lang
            const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_+#.-]*)\s*$/);
            if (fenceMatch) {
                const lang = fenceMatch[1] || '';
                const codeLines = [];
                i++;
                while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
                    codeLines.push(lines[i]);
                    i++;
                }
                if (i < lines.length && /^```\s*$/.test(lines[i].trim())) {
                    i++;
                }
                const escapedCode = escapeHtml(codeLines.join('\n'));
                const langLabel = lang ? `<span class="md-code-lang">${escapeHtml(lang)}</span>` : '<span class="md-code-lang">code</span>';
                htmlBlocks.push(
                    `<div class="md-code-block">` +
                    `<div class="md-code-header">${langLabel}<button type="button" class="md-copy-code-btn" title="Sao chép mã"><i class="ph ph-copy" aria-hidden="true"></i> Sao chép</button></div>` +
                    `<pre><code>${escapedCode}</code></pre>` +
                    `</div>`
                );
                continue;
            }

            // 2. Heading: # .. ######
            const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
            if (headingMatch) {
                const level = headingMatch[1].length;
                const headingText = headingMatch[2].replace(/\s+#+\s*$/, '');
                htmlBlocks.push(`<h${level} class="md-heading md-h${level}">${formatInlineMarkdown(headingText)}</h${level}>`);
                i++;
                continue;
            }

            // 3. Horizontal rule
            if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
                htmlBlocks.push('<hr class="md-hr">');
                i++;
                continue;
            }

            // 4. Table
            if (
                trimmed.includes('|') &&
                i + 1 < lines.length &&
                isTableSeparatorLine(lines[i + 1])
            ) {
                const headers = splitTableRow(lines[i]);
                const alignments = parseTableAlignments(lines[i + 1]);
                i += 2;
                const rows = [];
                while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
                    rows.push(splitTableRow(lines[i]));
                    i++;
                }
                const thHtml = headers.map((cell, idx) => {
                    const align = alignments[idx] ? ` style="text-align:${alignments[idx]}"` : '';
                    return `<th${align}>${formatInlineMarkdown(cell)}</th>`;
                }).join('');
                const bodyHtml = rows.map(row => {
                    const tdHtml = headers.map((_, idx) => {
                        const align = alignments[idx] ? ` style="text-align:${alignments[idx]}"` : '';
                        return `<td${align}>${formatInlineMarkdown(row[idx] || '')}</td>`;
                    }).join('');
                    return `<tr>${tdHtml}</tr>`;
                }).join('');
                htmlBlocks.push(
                    `<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`
                );
                continue;
            }

            // 5. Blockquote (> ...)
            if (/^>\s?/.test(trimmed)) {
                const quoteLines = [];
                while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
                    quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
                    i++;
                }
                const innerHtml = quoteLines.map(ql => formatInlineMarkdown(ql)).join('<br>');
                htmlBlocks.push(`<blockquote class="md-blockquote">${innerHtml}</blockquote>`);
                continue;
            }

            // 6. Unordered list (- / * / +) including Task Lists (- [ ] / - [x])
            if (/^[-*+]\s+/.test(trimmed)) {
                const items = [];
                let hasTask = false;
                while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                    const itemRaw = lines[i].replace(/^\s*[-*+]\s+/, '');
                    const taskMatch = itemRaw.match(/^\[([ xX])\]\s+(.*)$/);
                    if (taskMatch) {
                        hasTask = true;
                        const checked = taskMatch[1].toLowerCase() === 'x';
                        items.push(
                            `<li class="md-task-item${checked ? ' is-checked' : ''}">` +
                            `<input type="checkbox" disabled${checked ? ' checked' : ''} aria-label="Task">` +
                            `<span>${formatInlineMarkdown(taskMatch[2])}</span></li>`
                        );
                    } else {
                        items.push(`<li>${formatInlineMarkdown(itemRaw)}</li>`);
                    }
                    i++;
                }
                htmlBlocks.push(`<ul class="md-list${hasTask ? ' md-task-list' : ''}">${items.join('')}</ul>`);
                continue;
            }

            // 7. Ordered list (1. ...)
            if (/^\d+\.\s+/.test(trimmed)) {
                const items = [];
                while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                    const itemRaw = lines[i].replace(/^\s*\d+\.\s+/, '');
                    items.push(`<li>${formatInlineMarkdown(itemRaw)}</li>`);
                    i++;
                }
                htmlBlocks.push(`<ol class="md-list">${items.join('')}</ol>`);
                continue;
            }

            // 8. Paragraph (preserving single line breaks inside paragraph)
            const paraLines = [];
            while (i < lines.length && !isBlockStart(lines, i)) {
                paraLines.push(formatInlineMarkdown(lines[i]));
                i++;
            }
            if (paraLines.length > 0) {
                htmlBlocks.push(`<p class="md-p">${paraLines.join('<br>')}</p>`);
            } else {
                // Safety fallback so loop always advances
                htmlBlocks.push(`<p class="md-p">${formatInlineMarkdown(lines[i])}</p>`);
                i++;
            }
        }

        return htmlBlocks.join('');
    }

    /**
     * Kiểm tra xem chuỗi có chứa cú pháp định dạng Markdown hoặc nhiều dòng không.
     */
    function hasMarkdownFormatting(text) {
        if (!text || typeof text !== 'string') return false;
        return (
            /\n/.test(text) ||
            /(^|\n)\s*(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+|```|-{3,}|\*{3,})/.test(text) ||
            /(\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|`[^`\n]+`|\[[^\]]+\]\(https?:\/\/[^)]+\))/.test(text) ||
            /(^|[^*])\*[^\s*][^*\n]*?\*(?!\*)/.test(text) ||
            /(^|[^\w])_[^\s_][^_\n]*?_(?=[^\w]|$)/.test(text)
        );
    }

    /**
     * Chuyển chuỗi Markdown thành văn bản thuần ngắn gọn cho preview sidebar / tin nhắn ghim.
     */
    function stripMarkdownToPlain(text) {
        if (!text || typeof text !== 'string') return '';
        return text
            .replace(/```[a-zA-Z0-9_+#.-]*\n?([\s\S]*?)```/g, '$1')
            .replace(/`([^`]+)`/g, '$1')
            .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
            .replace(/(\*\*\*|___)(.+?)\1/g, '$2')
            .replace(/(\*\*|__)(.+?)\1/g, '$2')
            .replace(/~~(.+?)~~/g, '$1')
            .replace(/(^|[^*])\*([^\s*][^*]*?)\*(?!\*)/g, '$1$2')
            .replace(/(^|[^\w])_([^\s_][^_]*?)_(?=[^\w]|$)/g, '$1$2')
            .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+\.\s+)/gm, '')
            .replace(/\r?\n+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    return {
        escapeHtml,
        isSafeUrl,
        isMarkdownFile,
        isZipFile,
        renderPlainText,
        renderMarkdown,
        hasMarkdownFormatting,
        stripMarkdownToPlain
    };
});

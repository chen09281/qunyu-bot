#!/usr/bin/env python3
"""Extract readable text from a QQ attachment using only the Python standard library.

Reads ``{"path", "ext", "maxChars"}`` from stdin and writes
``{"text", "truncated", "warning"}`` or ``{"error"}`` to stdout.
"""

import csv
import io
import json
import os
import posixpath
import re
import sys
import zipfile
import zlib
import xml.etree.ElementTree as ET

DEFAULT_MAX_CHARS = 24000
MAX_INPUT_BYTES = 10 * 1024 * 1024
MAX_XML_BYTES = 8 * 1024 * 1024
SUPPORTED = ('txt', 'md', 'csv', 'json', 'docx', 'xlsx', 'pdf')
PDF_EMPTY_WARNING = '该 PDF 可能是扫描图片或加密文档，暂无可提取文字，可截图后发送识图。'

W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
S = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
R = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'


def fail(message):
    print(json.dumps({'error': message}, ensure_ascii=False))
    return 0


def local_name(tag):
    return str(tag).rsplit('}', 1)[-1]


def decode_text(data):
    for encoding in ('utf-8-sig', 'gb18030'):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode('utf-8', errors='replace')


def clean_text(text):
    text = text.replace('\u0000', '')
    text = re.sub(r'[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]', '', text)
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    text = re.sub(r'[ \t]+\n', '\n', text)
    text = re.sub(r'\n{3,}', '\n\n', text)
    return text.strip()


def truncate(text, max_chars):
    text = clean_text(text)
    if len(text) > max_chars:
        return text[:max_chars], True
    return text, False


def read_plain(data):
    return decode_text(data), ''


def read_json(data):
    text = decode_text(data)
    try:
        parsed = json.loads(text)
    except ValueError:
        return text, 'JSON 格式不完整，已按纯文本读取'
    return json.dumps(parsed, ensure_ascii=False, indent=2), ''


def read_csv(data):
    text = decode_text(data)
    rows = []
    try:
        for row in csv.reader(io.StringIO(text)):
            cells = [re.sub(r'\s+', ' ', str(cell)).strip()[:500] for cell in row]
            if not any(cells):
                continue
            rows.append(' | '.join(cells))
            if len(rows) >= 5000:
                break
    except csv.Error:
        pass
    return '\n'.join(rows), ''


def zip_member(archive, name):
    info = archive.getinfo(name)
    if info.file_size > MAX_XML_BYTES:
        raise ValueError('压缩包成员过大')
    return archive.read(name)


def paragraph_text(node):
    parts = []
    for child in node.iter():
        tag = local_name(child.tag)
        if tag == 't':
            parts.append(child.text or '')
        elif tag == 'tab':
            parts.append('\t')
        elif tag in ('br', 'cr'):
            parts.append('\n')
    return ''.join(parts).strip()


def table_rows(node):
    rows = []
    for row in node.findall(W + 'tr'):
        cells = []
        for cell in row.findall(W + 'tc'):
            parts = [paragraph_text(paragraph) for paragraph in cell.findall(W + 'p')]
            cells.append(' '.join(part for part in parts if part))
        if any(cells):
            rows.append(' | '.join(cells))
    return rows


def read_docx(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        root = ET.fromstring(zip_member(archive, 'word/document.xml'))
    lines = []
    body = root.find(W + 'body')
    if body is not None:
        for child in body:
            tag = local_name(child.tag)
            if tag == 'p':
                text = paragraph_text(child)
                if text:
                    lines.append(text)
            elif tag == 'tbl':
                lines.extend(table_rows(child))
    if not lines:
        for paragraph in root.iter(W + 'p'):
            text = paragraph_text(paragraph)
            if text:
                lines.append(text)
    return '\n'.join(lines), ''


def read_shared_strings(archive):
    try:
        root = ET.fromstring(zip_member(archive, 'xl/sharedStrings.xml'))
    except KeyError:
        return []
    return [''.join(node.text or '' for node in item.iter(S + 't')).strip() for item in root.findall(S + 'si')]


def column_index(reference):
    letters = re.match(r'[A-Z]+', reference or '')
    if not letters:
        return None
    index = 0
    for char in letters.group(0):
        index = index * 26 + (ord(char) - 64)
    return index - 1


def cell_value(cell, shared):
    kind = cell.get('t')
    if kind == 'inlineStr':
        return ''.join(node.text or '' for node in cell.iter(S + 't')).strip()
    value = cell.find(S + 'v')
    if value is None or value.text is None:
        return ''
    raw = value.text.strip()
    if kind == 's':
        try:
            return shared[int(raw)]
        except (ValueError, IndexError):
            return ''
    if kind == 'b':
        return 'TRUE' if raw == '1' else 'FALSE'
    return raw


def sheet_rows(root, shared):
    lines = []
    data = root.find(S + 'sheetData')
    if data is None:
        return lines
    for row in data.findall(S + 'row'):
        cells = {}
        position = 0
        for cell in row.findall(S + 'c'):
            index = column_index(cell.get('r'))
            if index is None:
                index = position
            position = index + 1
            value = cell_value(cell, shared)
            if value:
                cells[index] = value
        if not cells:
            continue
        width = min(max(cells) + 1, 200)
        lines.append(' | '.join(cells.get(index, '') for index in range(width)).rstrip(' |'))
    return lines


def workbook_sheets(archive):
    try:
        root = ET.fromstring(zip_member(archive, 'xl/workbook.xml'))
    except KeyError:
        return []
    relations = {}
    try:
        rel_root = ET.fromstring(zip_member(archive, 'xl/_rels/workbook.xml.rels'))
        for relation in rel_root:
            relations[relation.get('Id')] = relation.get('Target') or ''
    except KeyError:
        pass
    sheets = []
    for sheet in root.iter(S + 'sheet'):
        sheets.append((sheet.get('name') or '', relations.get(sheet.get(R + 'id')) or ''))
    return sheets


def worksheet_path(target):
    if not target:
        return ''
    target = target.lstrip('/')
    if target.startswith('xl/'):
        return posixpath.normpath(target)
    return posixpath.normpath(posixpath.join('xl', target))


def read_xlsx(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        shared = read_shared_strings(archive)
        names = [info.filename for info in archive.infolist()]
        sheet_files = sorted((name for name in names if re.match(r'xl/worksheets/sheet\d+\.xml$', name)),
                             key=lambda name: int(re.search(r'(\d+)\.xml$', name).group(1)))
        blocks, used = [], set()
        for index, (title, target) in enumerate(workbook_sheets(archive), 1):
            path = worksheet_path(target)
            if path not in names:
                path = sheet_files[index - 1] if index - 1 < len(sheet_files) else ''
            if not path:
                continue
            used.add(path)
            rows = sheet_rows(ET.fromstring(zip_member(archive, path)), shared)
            blocks.append('【工作表：%s】\n%s' % (title or '工作表%d' % index, '\n'.join(rows) if rows else '（空工作表）'))
        for name in sheet_files:
            if name not in used:
                rows = sheet_rows(ET.fromstring(zip_member(archive, name)), shared)
                blocks.append('【工作表：%s】\n%s' % (name.rsplit('/', 1)[-1], '\n'.join(rows) if rows else '（空工作表）'))
    return '\n\n'.join(blocks), ''


def pdf_literal(value):
    mapping = {0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 40, 0x29: 41, 0x5c: 92}
    result = bytearray()
    index = 0
    while index < len(value):
        char = value[index]
        if char != 0x5c:
            result.append(char)
            index += 1
            continue
        index += 1
        if index >= len(value):
            break
        code = value[index]
        index += 1
        if code in mapping:
            result.append(mapping[code])
        elif 0x30 <= code <= 0x37:
            digits = bytes([code])
            while index < len(value) and len(digits) < 3 and 0x30 <= value[index] <= 0x37:
                digits += bytes([value[index]])
                index += 1
            result.append(int(digits, 8) & 0xff)
        elif code in (0x0a, 0x0d):
            if code == 0x0d and index < len(value) and value[index] == 0x0a:
                index += 1
        else:
            result.append(code)
    return bytes(result)


def pdf_bytes(raw):
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        return raw.decode('latin-1')


def pdf_hex(value):
    digits = re.sub(rb'[^0-9A-Fa-f]', b'', value)
    if len(digits) % 2:
        digits += b'0'
    raw = bytes.fromhex(digits.decode('ascii')) if digits else b''
    try:
        return raw.decode('utf-16-be')
    except UnicodeDecodeError:
        return raw.decode('latin-1')


def pdf_stream_text(chunk):
    lines = []
    for block in re.findall(rb'BT(.*?)ET', chunk, re.DOTALL):
        current = []
        for match in re.finditer(rb'\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]*>|T[dDm]|T\*|\'|"', block):
            token = match.group(0)
            if token.startswith(b'('):
                current.append(pdf_bytes(pdf_literal(token[1:-1])))
            elif token.startswith(b'<'):
                current.append(pdf_hex(token[1:-1]))
            elif current:
                lines.append(''.join(current))
                current = []
        if current:
            lines.append(''.join(current))
    return '\n'.join(line.strip() for line in lines if line.strip())


def pdf_streams(data):
    parts = []
    for match in re.finditer(rb'stream\r?\n(.*?)endstream', data, re.DOTALL):
        header = data[max(0, match.start() - 300):match.start()]
        chunk = match.group(1)
        if b'/FlateDecode' in header:
            try:
                chunk = zlib.decompressobj().decompress(chunk, MAX_XML_BYTES)
            except zlib.error:
                try:
                    chunk = zlib.decompressobj(-15).decompress(chunk, MAX_XML_BYTES)
                except zlib.error:
                    continue
        parts.append(pdf_stream_text(chunk))
    return clean_text('\n'.join(part for part in parts if part))


def read_pdf(data):
    texts = []
    try:
        from pypdf import PdfReader
    except Exception:
        PdfReader = None
    if PdfReader is not None:
        try:
            for page in PdfReader(io.BytesIO(data)).pages:
                try:
                    texts.append(page.extract_text() or '')
                except Exception:
                    continue
        except Exception:
            texts = []
    text = clean_text('\n'.join(texts)) or pdf_streams(data)
    if not text:
        return '', PDF_EMPTY_WARNING
    return text, ''


READERS = {'txt': read_plain, 'md': read_plain, 'csv': read_csv, 'json': read_json,
           'docx': read_docx, 'xlsx': read_xlsx, 'pdf': read_pdf}


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return fail('附件解析请求无效')
    if not isinstance(payload, dict):
        return fail('附件解析请求无效')
    extension = str(payload.get('ext') or '').lower().lstrip('.')
    if extension not in SUPPORTED:
        return fail('不支持的文件类型，仅支持 TXT、Markdown、CSV、JSON、DOCX、XLSX 和 PDF')
    try:
        max_chars = int(payload.get('maxChars') or DEFAULT_MAX_CHARS)
    except (TypeError, ValueError):
        max_chars = DEFAULT_MAX_CHARS
    if max_chars < 1:
        max_chars = DEFAULT_MAX_CHARS
    max_chars = min(max_chars, 200000)
    path = payload.get('path')
    if not isinstance(path, str) or not path or len(path) > 4096 or '\x00' in path or not os.path.isabs(path):
        return fail('附件路径无效')
    if os.path.islink(path) or not os.path.isfile(path):
        return fail('附件文件不存在或不可读取')
    if os.path.getsize(path) > MAX_INPUT_BYTES:
        return fail('文件不能超过 10 MiB，请压缩后重试')
    with open(path, 'rb') as handle:
        data = handle.read(MAX_INPUT_BYTES + 1)
    if len(data) > MAX_INPUT_BYTES:
        return fail('文件不能超过 10 MiB，请压缩后重试')
    try:
        text, warning = READERS[extension](data)
    except Exception:
        return fail('附件解析失败，请检查文件是否完整或另存后重试')
    text, truncated = truncate(text, max_chars)
    if truncated:
        warning = (warning + ' ' if warning else '') + '文件内容较长，已截断为前 %d 个字符' % max_chars
    if not warning and not text:
        warning = '文件中没有可提取的文字。'
    print(json.dumps({'text': text, 'truncated': truncated, 'warning': warning}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())

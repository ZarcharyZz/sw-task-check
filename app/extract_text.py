import base64
import io
import json
import os
import sys
import urllib.request
import zipfile
from pathlib import Path

from PIL import Image
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.paragraph import Paragraph
from lxml import etree


def load_settings():
    settings_path = Path(__file__).resolve().parents[1] / 'data' / 'settings.json'
    defaults = {
        'ocrEnabled': True,
        'ocrModel': 'qwen3.5:9b',
        'ollamaBase': 'http://127.0.0.1:11434',
        'ocrMaxPages': 20,
    }
    try:
        defaults.update(json.loads(settings_path.read_text(encoding='utf-8')))
    except Exception:
        pass
    return defaults


SETTINGS = load_settings()


def ollama_vision_ocr(image: Image.Image) -> str:
    if not SETTINGS.get('ocrEnabled', True):
        return ''
    model = str(SETTINGS.get('ocrModel') or 'qwen3.5:9b')
    base = str(SETTINGS.get('ollamaBase') or 'http://127.0.0.1:11434').rstrip('/')
    if image.width > 2400 or image.height > 2400:
        image.thumbnail((2400, 2400))
    buffer = io.BytesIO()
    image.convert('RGB').save(buffer, format='JPEG', quality=88)
    payload = json.dumps({
        'model': model,
        'prompt': '请对图片做 OCR，只输出图片中可见的文字，按原排版顺序输出；不要解释，不要 Markdown。',
        'images': [base64.b64encode(buffer.getvalue()).decode('ascii')],
        'stream': False,
        'keep_alive': 0,
        'options': {'temperature': 0},
    }).encode('utf-8')
    request = urllib.request.Request(
        base + '/api/generate',
        data=payload,
        headers={'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(request, timeout=300) as response:
        data = json.loads(response.read().decode('utf-8'))
    return str(data.get('response') or '').strip()


def ocr_image_file(path: Path) -> str:
    try:
        with Image.open(path) as img:
            return ollama_vision_ocr(img)
    except Exception as exc:
        print(f'Image OCR failed: {exc}', file=sys.stderr)
        return ''


def extract_pdf(path: Path) -> str:
    text_parts = []
    try:
        from pypdf import PdfReader
        reader = PdfReader(str(path))
        text_parts = [(page.extract_text() or '') for page in reader.pages]
    except Exception as exc:
        print(f'PDF text extraction failed: {exc}', file=sys.stderr)
        text_parts = []

    need_ocr = not any(len(part.strip()) >= 20 for part in text_parts)
    if not need_ocr:
        return '\n'.join(text_parts)

    ocr_parts = []
    max_pages = int(SETTINGS.get('ocrMaxPages') or 20)
    try:
        try:
            import pymupdf as fitz
        except ImportError:
            import fitz
        doc = fitz.open(str(path))
        for index in range(min(len(doc), max_pages)):
            page = doc.load_page(index)
            pix = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
            img = Image.frombytes('RGB', (pix.width, pix.height), pix.samples)
            ocr_text = ollama_vision_ocr(img)
            if ocr_text:
                ocr_parts.append(f'[OCR 第{index + 1}页]\n{ocr_text}')
        doc.close()
    except Exception as exc:
        print(f'PDF OCR failed: {exc}', file=sys.stderr)

    if ocr_parts:
        return '\n\n'.join(ocr_parts)
    return '\n'.join(text_parts)


W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
XML_NS = {'w': W_NS, 'm': M_NS}


def _comment_map(path: Path) -> dict:
    """word/comments.xml -> {comment id: plain text}. Missing file is normal."""
    out = {}
    try:
        with zipfile.ZipFile(path) as archive:
            if 'word/comments.xml' not in archive.namelist():
                return out
            root = etree.fromstring(archive.read('word/comments.xml'))
            for node in root.findall('w:comment', XML_NS):
                cid = node.get(qn('w:id'))
                text = ''.join(t.text or '' for t in node.iter(qn('w:t'))).strip()
                if cid and text:
                    out[cid] = text
    except Exception as exc:
        print(f'Comment extraction failed: {exc}', file=sys.stderr)
    return out


def _linearize_math(node) -> str:
    """OMML -> readable linear formula, preserving sub/superscript and fractions."""
    try:
        q = etree.QName(node)
        ns, tag = q.namespace, q.localname
    except Exception:
        return ''
    if ns == M_NS:
        if tag == 't':
            return node.text or ''
        if tag in ('sSub', 'sSup'):
            kids = [k for k in node if not etree.QName(k).localname.endswith('Pr')]
            if len(kids) >= 2:
                base = _linearize_math(kids[0])
                sub = _linearize_math(kids[1])
                return f'{base}_{{{sub}}}' if tag == 'sSub' else f'{base}^{{{sub}}}'
        if tag == 'd':
            return '(' + ''.join(_linearize_math(k) for k in node
                                 if not etree.QName(k).localname.endswith('Pr')) + ')'
        if tag == 'f':
            kids = [k for k in node if not etree.QName(k).localname.endswith('Pr')]
            num = _linearize_math(kids[0]) if kids else ''
            den = _linearize_math(kids[1]) if len(kids) > 1 else ''
            return f'({num})/({den})'
        if tag == 'rad':
            kids = [k for k in node if not etree.QName(k).localname.endswith('Pr')]
            return 'sqrt(' + ''.join(_linearize_math(k) for k in kids) + ')'
        if tag == 'func':
            kids = [k for k in node if not etree.QName(k).localname.endswith('Pr')]
            return ''.join(_linearize_math(k) for k in kids)
    return ''.join(_linearize_math(k) for k in node)


def _paragraph_text(paragraph, comments: dict) -> str:
    """Paragraph text with revision state, OMML formulas and comment anchors kept."""
    parts, buf, state = [], '', None

    def flush():
        nonlocal buf, state
        if buf:
            if state == 'ins':
                parts.append('[修订插入:' + buf + ']')
            elif state == 'del':
                parts.append('[修订删除:' + buf + ']')
            else:
                parts.append(buf)
            buf = ''

    def walk(element, rev_state):
        nonlocal buf, state
        for child in element:
            try:
                q = etree.QName(child)
                ns, tag = q.namespace, q.localname
            except Exception:
                continue
            if ns == W_NS and tag in ('ins', 'del'):
                flush()
                walk(child, 'ins' if tag == 'ins' else 'del')
                flush()
                continue
            if ns == M_NS and tag in ('oMath', 'oMathPara'):
                flush()
                formula = _linearize_math(child).strip()
                if formula:
                    parts.append('[公式:' + formula + ']')
                continue
            if ns == W_NS and tag in ('t', 'delText'):
                if rev_state != state:
                    flush()
                    state = rev_state
                buf += child.text or ''
                continue
            if ns == W_NS and tag in ('tab', 'br', 'cr'):
                flush()
                parts.append('\t' if tag == 'tab' else '\n')
                continue
            if tag.endswith('Pr') or tag in ('commentRangeStart', 'commentRangeEnd',
                                             'commentReference', 'bookmarkStart', 'bookmarkEnd'):
                continue
            walk(child, rev_state)

    walk(paragraph._p, None)
    flush()
    text = ''.join(parts)
    cids = []
    for node in paragraph._p.iter(qn('w:commentRangeStart'), qn('w:commentReference')):
        cid = node.get(qn('w:id'))
        if cid and cid in comments and cid not in cids:
            cids.append(cid)
    for index, cid in enumerate(cids, 1):
        text += f'\n[批注{index}: {comments[cid]}]'
    style = getattr(paragraph, 'style', None)
    name = getattr(style, 'name', '') or ''
    if name.startswith('Heading') or name.startswith('标题'):
        text = f'[标题:{name}] ' + text
    return text


def extract_docx(path: Path) -> str:
    parts = []
    comments = _comment_map(path)
    try:
        from docx import Document
        doc = Document(str(path))
        for child in doc.element.body.iterchildren():
            if child.tag == qn('w:p'):
                parts.append(_paragraph_text(Paragraph(child, doc), comments))
            elif child.tag == qn('w:tbl'):
                table = Table(child, doc)
                parts.append('[表格]')
                for row in table.rows:
                    cells = [cell.text.replace('\n', ' ') for cell in row.cells]
                    parts.append('\t'.join(cells))
                parts.append('[/表格]')
    except Exception as exc:
        print(f'DOCX structured extraction failed: {exc}', file=sys.stderr)

    max_images = int(SETTINGS.get('ocrMaxImages') or 4)
    ocr_parts = []
    try:
        with zipfile.ZipFile(path) as archive:
            supported = ('.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp')
            media = [n for n in archive.namelist()
                     if n.startswith('word/media/') and n.lower().endswith(supported)]
            skipped_emf = [n for n in archive.namelist()
                           if n.startswith('word/media/') and n.lower().endswith(('.emf', '.wmf'))]
            if skipped_emf:
                print(f'Skipped {len(skipped_emf)} EMF/WMF vector images (PIL unsupported); '
                      'export as PNG for figure OCR.', file=sys.stderr)
            for index, name in enumerate(media[:max_images]):
                data = archive.read(name)
                try:
                    with Image.open(io.BytesIO(data)) as img:
                        ocr_text = ollama_vision_ocr(img)
                    if ocr_text:
                        ocr_parts.append(f'[OCR 图片{index + 1}]\n{ocr_text}')
                except Exception as exc:
                    print(f'Embedded image OCR failed ({name}): {exc}', file=sys.stderr)
    except Exception as exc:
        print(f'DOCX image extraction failed: {exc}', file=sys.stderr)

    return '\n'.join(parts + ocr_parts)


def extract(path: Path, fast: bool = False) -> str:
    """fast=True：仅做文件名/形式快速审查所需的轻量文本层读取，不做任何 OCR 与大模型推理。"""
    suffix = path.suffix.lower()
    limit = 6000
    if suffix in {'.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm'}:
        return path.read_text(encoding='utf-8', errors='ignore')[:limit]
    if suffix in {'.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp'}:
        return '' if fast else ocr_image_file(path)
    if suffix == '.pdf':
        if fast:
            # 仅读取文本层，不触发视觉 OCR；限制页数与字符，保证秒级
            try:
                from pypdf import PdfReader
                reader = PdfReader(str(path))
                parts = [(page.extract_text() or '') for page in reader.pages[:5]]
                return '\n'.join(parts)[:limit]
            except Exception as exc:
                print(f'Fast PDF read failed: {exc}', file=sys.stderr)
                return ''
        return extract_pdf(path)
    if suffix == '.docx':
        if fast:
            # 仅抽取段落/表格文本，跳过嵌入图片 OCR
            try:
                import zipfile
                from lxml import etree
                with zipfile.ZipFile(path) as archive:
                    if 'word/document.xml' not in archive.namelist():
                        return ''
                    root = etree.fromstring(archive.read('word/document.xml'))
                    return ''.join(root.itertext())[:limit]
            except Exception as exc:
                print(f'Fast DOCX read failed: {exc}', file=sys.stderr)
                return ''
        return extract_docx(path)
    if suffix == '.doc':
        import extract_doc
        return extract_doc.extract_doc(path)
    return ''


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print('')
        raise SystemExit(0)
    fast = '--fast' in sys.argv[2:]
    try:
        print(extract(Path(sys.argv[1]), fast=fast))
    except Exception as exc:
        print(f'Extraction failed: {exc}', file=sys.stderr)
        print('')

# -*- coding: utf-8 -*-
"""把审核报告 docx 转为 HTML 片段用于在线预览。
用法：preview_docx.py <in.docx> <out.html>
"""
import html, re, sys
from pathlib import Path
from docx import Document
from docx.oxml.ns import qn

IN = Path(sys.argv[1])
OUT = Path(sys.argv[2])
_BAD = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffe\uffff]")
def clean(s):
    return _BAD.sub("", str(s or ""))
def esc(s):
    return html.escape(clean(s), quote=True)

doc = Document(str(IN))
parts = []
for child in doc.element.body.iterchildren():
    tag = child.tag
    if tag == qn("w:p"):
        # 读取段落样式与文本
        style = ""
        pPr = child.find(qn("w:pPr"))
        if pPr is not None:
            pStyle = pPr.find(qn("w:pStyle"))
            if pStyle is not None:
                style = pStyle.get(qn("w:val")) or ""
        text = "".join(t.text or "" for t in child.iter(qn("w:t")))
        text = clean(text)
        if not text.strip():
            continue
        bold = any(r.find(qn("w:rPr")) is not None and r.find(qn("w:rPr")).find(qn("w:b")) is not None
                   for r in child.iter(qn("w:r")))
        if style.startswith("Heading") or style == "Title":
            lvl = 3 if style in ("Heading2", "Heading3") else 2
            parts.append(f"<h{lvl}>{esc(text)}</h{lvl}>")
        elif style == "ListBullet":
            parts.append(f"<p class='pv-bullet'>• {esc(text)}</p>")
        else:
            parts.append(f"<p{' class=\"pv-bold\"' if bold else ''}>{esc(text)}</p>")
    elif tag == qn("w:tbl"):
        rows = []
        for ri, tr in enumerate(child.findall(qn("w:tr"))):
            cells = []
            for tc in tr.findall(qn("w:tc")):
                txt = "\n".join("".join(t.text or "" for t in p.iter(qn("w:t"))) for p in tc.findall(qn("w:p")))
                tag_name = "th" if ri == 0 else "td"
                cells.append(f"<{tag_name}>{esc(txt).replace(chr(10), '<br>')}</{tag_name}>")
            rows.append("<tr>" + "".join(cells) + "</tr>")
        if rows:
            parts.append("<table class='pv-table'>" + "".join(rows) + "</table>")

OUT.write_text("<div class='pv-doc'>" + "".join(parts) + "</div>", encoding="utf-8")
print("PREVIEW", OUT, OUT.stat().st_size)

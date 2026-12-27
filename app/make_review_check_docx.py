# -*- coding: utf-8 -*-
"""生成复核意见书 Word（初稿审核意见 + 复核意见 + 逐条确认清单）。

用法：make_review_check_docx.py <payload.json> <out.docx>
"""
import json, re, sys
from pathlib import Path
from docx import Document
from docx.shared import Pt, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn

_XML_BAD = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffe\uffff]")
def clean(obj):
    if isinstance(obj, str):
        return _XML_BAD.sub("", obj)
    if isinstance(obj, list):
        return [clean(x) for x in obj]
    if isinstance(obj, dict):
        return {clean(k): clean(v) for k, v in obj.items()}
    return obj

PAYLOAD = Path(sys.argv[1])
OUT = Path(sys.argv[2])
d = clean(json.loads(PAYLOAD.read_text(encoding="utf-8")))
doc = Document()
CN_NUM = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"]
_sec = 0

def font(run, size=None, bold=False, color=None):
    run.font.name = "Microsoft YaHei"
    run._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
    if size:
        run.font.size = Pt(size)
    run.bold = bold
    if color:
        run.font.color.rgb = color

def h(text):
    global _sec
    _sec += 1
    p = doc.add_heading(f"{CN_NUM[_sec] if _sec < len(CN_NUM) else _sec}、{text}", level=1)
    for r in p.runs:
        font(r, bold=True)
    return p

def h2(text):
    p = doc.add_heading(text, level=2)
    for r in p.runs:
        font(r, bold=True)
    return p

def para(text, bold=False, size=10.5):
    p = doc.add_paragraph()
    r = p.add_run(str(text if text not in (None, "") else "—"))
    font(r, size=size, bold=bold)
    return p

def kv(label, value):
    p = doc.add_paragraph()
    r = p.add_run(f"{label}：")
    font(r, bold=True)
    r2 = p.add_run(str(value if value not in (None, "") else "—"))
    font(r2)
    return p

def bullets(items):
    for it in items or []:
        p = doc.add_paragraph(str(it), style="List Bullet")
        for r in p.runs:
            font(r, size=10)

title = doc.add_heading(str(d.get("docTitle") or "复核意见书"), level=0)
title.alignment = WD_ALIGN_PARAGRAPH.CENTER
for r in title.runs:
    font(r, size=18, bold=True)
sub = doc.add_paragraph()
sub.alignment = WD_ALIGN_PARAGRAPH.CENTER
font(sub.add_run(str(d.get("subtitle") or "")), size=10, color=RGBColor(0x66, 0x66, 0x66))

h("基本信息")
for k, label in [
    ("caseNo", "案号"), ("taskTitle", "任务名称"), ("category", "审核分类"),
    ("jurisdiction", "法域/专利局"), ("ownerName", "任务创建人"), ("reviewerName", "复核人"),
    ("analysisModel", "主审模型"), ("crossCheckModel", "交叉复核模型"),
    ("startedAt", "初稿开始时间"), ("completedAt", "初稿完成时间"), ("submittedAt", "复核提交时间"),
    ("draftReport", "初稿审核报告"), ("draftResult", "初稿结论"),
]:
    kv(label, d.get(k))

h("初稿审核意见（大模型产出）")
op = d.get("draftOpinion") or {}
kv("初稿结论", op.get("finalResult") or d.get("draftResult"))
kv("双模型交叉状态", op.get("crossCheckStatus"))
kv("主审摘要", op.get("localSummary"))
kv("交叉复核摘要", op.get("crossSummary"))
kv("形式审查结论", op.get("formConclusion"))
for diff in op.get("differences") or []:
    bullets([f"差异说明：{diff}"])
h2("形式问题审查清单（必审）")
bullets(d.get("draftFormChecklist") or [])
h2("实质问题审查清单")
bullets(d.get("draftSubstantiveChecklist") or [])
h2("适用法规与流程依据")
bullets(d.get("draftWorkflowBasis") or [])

h("复核意见（复核人产出）")
kv("复核结论", d.get("reviewConclusion"))
kv("复核总说明", d.get("reviewOpinion"))

h("逐条问题复核清单")
for group, label in [("formIssues", "形式问题"), ("substantiveIssues", "实质问题")]:
    items = d.get(group) if isinstance(d.get(group), list) else None
    if items is None:
        items = [i for i in (d.get("issues") or []) if i.get("type") == label]
    h2(f"{label}（{len(items)} 项）")
    for i in items:
        p = doc.add_paragraph()
        font(p.add_run(f"[{i.get('index', '?')}] {i.get('description', '')}"), bold=True)
        kv("类型/严重度/分类", f"{i.get('type', '')} / {i.get('severity', '')} / {i.get('category', '')}")
        kv("定位", i.get("location"))
        kv("原文证据", (i.get("evidence") or "")[:600])
        kv("初稿来源/状态", f"{i.get('source', '')} / {i.get('confirmation', '')} / {i.get('status', '')}")
        kv("复核确认", i.get("confirmed"))
        kv("复核说明", i.get("note"))

h("阶段产物")
bullets([
    f"阶段一 · 大模型初稿审核报告：{d.get('draftReport') or '—'}",
    "阶段二 · 复核意见书：本文件",
])

doc.save(str(OUT))

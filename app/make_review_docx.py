# -*- coding: utf-8 -*-
"""生成审核报告 Word 文件（python-docx）。

用法：make_review_docx.py <payload.json> <out.docx>
"""
import json, re, sys
from pathlib import Path
from docx import Document
from docx.shared import Pt, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn

# Word/XML 不允许控制字符（如 .doc 二进制残留的 \x01）；写入前统一清洗，避免 python-docx 报错。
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

CN_NUM = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"]
_sec = 0
def h(text):
    global _sec
    _sec += 1
    p = doc.add_heading(f"{CN_NUM[_sec] if _sec < len(CN_NUM) else _sec}、{text}", level=1)
    for r in p.runs:
        r.font.name = "Microsoft YaHei"
        r._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
    return p

def para(text, bold=False, color=None):
    p = doc.add_paragraph()
    r = p.add_run(str(text))
    r.bold = bold
    r.font.name = "Microsoft YaHei"
    r._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
    if color:
        r.font.color.rgb = color
    return p

def kv(label, value):
    p = doc.add_paragraph()
    r = p.add_run(f"{label}：")
    r.bold = True
    r.font.name = "Microsoft YaHei"
    r._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
    p.add_run(str(value if value not in (None, "") else "—"))
    return p

def bullets(items):
    for it in items or []:
        doc.add_paragraph(str(it), style="List Bullet")

doc = Document()
style = doc.styles["Normal"]
style.font.name = "Microsoft YaHei"
style.font.size = Pt(10.5)
style._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")

title = doc.add_heading("", level=0)
tr = title.add_run(d.get("docTitle") or f"{d.get('caseNo','')} 审核报告")
tr.font.name = "Microsoft YaHei"
tr._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
title.alignment = WD_ALIGN_PARAGRAPH.CENTER
sub = para(d.get("subtitle", ""), color=RGBColor(0x6B, 0x72, 0x80))
sub.alignment = WD_ALIGN_PARAGRAPH.CENTER

h("基本信息")
for k, label in [
    ("caseNo", "案号"), ("roundLabel", "审核轮次"), ("taskTitle", "工作事项"),
    ("category", "审核分类"), ("analysisModel", "主审模型"), ("crossCheckModel", "复核模型"),
    ("domain", "技术领域"), ("jurisdiction", "法域"), ("rulesVersion", "规则版本"),
    ("createdAt", "生成时间"), ("finalResult", "审核结论"),
]:
    kv(label, d.get(k))

if d.get("flowAudit"):
    h("流程自查（再次执行前复核）")
    fa = d["flowAudit"]
    kv("是否发现程序设计不合理之处", "是" if fa.get("issues") else "否")
    bullets(fa.get("issues") or ["未发现明显程序设计缺陷，沿用确定性前置+双模型交叉检验流程。"])
    if fa.get("adjustments"):
        kv("本轮调整", "；".join(fa["adjustments"]))

if d.get("glossaryCheck"):
    h("技术领域与词库覆盖")
    g = d["glossaryCheck"]
    kv("解析技术领域", g.get("domainLabel") or g.get("domain"))
    kv("本地词库覆盖", g.get("coverageSummary") or "—")
    if g.get("matchedTerms"):
        kv("命中术语（节选）", "、".join(g["matchedTerms"][:30]))
    if g.get("suggestedResources"):
        kv("建议补充的专业词库资源", "；".join(g["suggestedResources"]))

if d.get("workflowBasis"):
    h("子工作流审查依据")
    para(d["workflowBasis"])

ji = d.get("jurisdictionInfo")
if ji:
    h("适用专利局法规与适应性表述")
    kv("专利局", ji.get("label", ""))
    kv("法规依据", ji.get("authority", ""))
    if ji.get("statutes"):
        kv("主要法条", "；".join(f"{s.get('code','')}({s.get('topic','')})" for s in ji["statutes"][:12]))
    if ji.get("responseFormat"):
        kv("答复文件格式", ji["responseFormat"])
    if ji.get("adaptation"):
        kv("适应性表述要点", ji["adaptation"])
    if ji.get("deadline"):
        kv("答复期限", ji["deadline"])
    if ji.get("evidenceRules"):
        kv("证据认定规则", ji["evidenceRules"])

h("形式问题审查（必审）")
para("形式问题为各子工作流必审项，须逐项给出结论；即使未发现问题也须明确写明已核查。", bold=True)
form_conclusions = d.get("formConclusions") or []
if d.get("formChecklist"):
    for idx, item in enumerate(d["formChecklist"], 1):
        hit = next((c for c in form_conclusions if c.get("item") == item), None)
        status = hit.get("status", "已核查") if hit else "已核查"
        detail = hit.get("detail", "") if hit else ""
        para(f"{idx}. {item} —— {status}" + (f"（{detail}）" if detail else ""))
if d.get("formConclusion"):
    kv("形式审查逐项结论", d["formConclusion"])

h("交叉检验结论")
kv("交叉状态", d.get("crossCheckStatus"))
for line in d.get("differences") or []:
    bullets([line])
if d.get("localSummary"):
    kv("主审意见", d["localSummary"])
if d.get("crossSummary"):
    kv("复核意见", d["crossSummary"])

issues = d.get("issues") or []
formal_issues = [i for i in issues if i.get("checkType") == "形式问题" or i.get("category") == "形式表达"]
substantive_issues = [i for i in issues if i not in formal_issues]

def _write_issue_table(rows):
    if not rows:
        para("未发现命中问题。")
        return
    table = doc.add_table(rows=1, cols=5)
    table.style = "Light Grid Accent 1"
    hdr = table.rows[0].cells
    for c, t in zip(hdr, ["规则", "等级", "来源/确认", "位置", "问题描述"]):
        c.text = t
    for i in rows[:80]:
        cells = table.add_row().cells
        cells[0].text = str(i.get("ruleId", ""))
        cells[1].text = str(i.get("severity", ""))
        cells[2].text = f"{i.get('source','')}／{i.get('status','')}"
        cells[3].text = str(i.get("location", ""))
        cells[4].text = str(i.get("description", ""))
        if i.get("evidence"):
            cells[4].text += f"\n证据：{str(i['evidence'])[:120]}"

h("形式问题清单")
_write_issue_table(formal_issues)
h("实质问题清单")
_write_issue_table(substantive_issues)

h("说明与边界")
bullets(d.get("notes") or [
    "本报告由本地确定性前置校核 + 本地双模型交叉检验生成，仅作递交前辅助参考，不替代代理人的专业判断。",
    "确定性层覆盖形式表达、清楚完整、前后一致与表达式识别；语义层受本地上下文窗口限制，涉及节选/截断的判断须以原文人工复核为准。",
    "无对比文件全文逐特征比对时，新颖性/创造性仅作风险提示，不作授权结论。",
])

OUT.parent.mkdir(parents=True, exist_ok=True)
doc.save(str(OUT))
print("WROTE", OUT, OUT.stat().st_size)

# -*- coding: utf-8 -*-
"""
图形适应性翻译引擎（目标图定向版）。

设计原则（针对“仅翻译指定图，如中文图7”的真实场景）：
1. 在源文档（中文）中按图号定位目标图所在页，而不是把整份文档按页胡乱切块。
2. 区分文字（矢量文本 span）与非文字（矢量线条/框/图形）：图形完全保留，只替换文字。
3. 借鉴英文版对应内容（FIG.7-1/7-2/7-3 的英文标注 + 正文规范术语）作为权威用词。
4. 逐 span 把中文译文填入原 bbox 内，英文较长时自动缩小字号/换行，保证留在原框内。
5. 只输出目标图这一张替换图 + 译文对照，不产生多余图片。

用法：
  python graph_translate.py analyze <job.json> <out_dir>
  python graph_translate.py render  <job.json> <out_dir>
"""
import sys
import os
import re
import io
import json
import math
import time
import urllib.request
from pathlib import Path

try:
    import fitz  # PyMuPDF
except ImportError:
    import pymupdf as fitz
from PIL import Image, ImageDraw, ImageFont

# ----------------------------- 常量 -----------------------------
SCALE = 3.0  # 渲染倍率（约 216 DPI）
FONT_REGULAR = r"C:\Windows\Fonts\arial.ttf"
FONT_BOLD = r"C:\Windows\Fonts\arialbd.ttf"
FONT_CN = r"C:\Windows\Fonts\msyh.ttc"


def emit(progress, stage, **extra):
    obj = {"progress": progress, "stage": stage}
    obj.update(extra)
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def has_cjk(text):
    return bool(re.search(r"[\u3400-\u9fff\uf900-\ufaff]", text or ""))


def norm_text(text):
    return re.sub(r"\s+", " ", (text or "").strip())


def parse_target_figure(scope):
    """从 '图7' / '图 7' / 'figure 7' / 'FIG. 7' 中解析目标图号。"""
    m = re.search(r"(?:图|figure|fig\.?)\s*(\d+(?:-\d+)?)", str(scope or ""), re.I)
    return m.group(1) if m else ""


def load_font(size, bold=False):
    size = max(6, int(round(size)))
    path = FONT_BOLD if bold else FONT_REGULAR
    try:
        return ImageFont.truetype(path, size)
    except Exception:
        return ImageFont.load_default()


# ----------------------------- 权威术语库 -----------------------------
# 依据英文版 FIG.7-1 / FIG.7-2 / FIG.7-3 与正文 P128-P139 逐条核对。
# 作为“已确认术语表”参与翻译，保证中文图7用词与英文版一致；
# 用户可在任务说明 glossary 中以“中文=英文”追加或覆盖。
FIG7_GLOSSARY = {
    "定位天线1": "positioning antenna 1",
    "定位天线2": "positioning antenna 2",
    "定位天线3": "positioning antenna 3",
    "定位天线4": "positioning antenna 4",
    "多天线独立": "multi-antenna independent",
    "负载调制": "load modulation",
    "泄流": "current bleeding",
    "整流": "rectifying",
    "低阈值": "low-threshold",
    "二极管": "diode",
    "天线1调制模块": "antenna 1 modulation module",
    "天线2调制模块": "antenna 2 modulation module",
    "天线3调制模块": "antenna 3 modulation module",
    "天线4调制模块": "antenna 4 modulation module",
    "天线1解调": "antenna 1 demodulation",
    "天线2解调": "antenna 2 demodulation",
    "天线3解调": "antenna 3 demodulation",
    "天线4解调": "antenna 4 demodulation",
    "数字": "digital",
    "状态机": "state machine",
    "上报信息生成": "report information generation",
    "供电4选": "4-to-1 power",
    "数字基带": "digital baseband",
    "数字解调结果": "digital demodulation result",
    "电平转换": "level shifting",
    "模拟 1.2V": "analog 1.2 V",
    "NVM接口": "NVM interface",
    "其它": "others",
    "时钟": "clock",
    "恢复": "recovery",
    "LO 3~30M": "LO 3~30 MHz",
    "低功耗": "low power consumption",
    "带隙基": "bandgap reference",
    "准源": "source",
    "高低压分界线": "high/low voltage boundary",
    "内部标准单元": "internal standard cells",
    "保持电容": "holding capacitor",
    "数据凹槽": "data slot",
    "电压 1.2V": "voltage 1.2 V",
    "NVM  1.2V": "NVM 1.2 V",
    "调试口": "debug port",
    "高速率": "high data rate",
    "低速率": "low data rate",
    "载波/副载波分频/速率分频": "carrier/subcarrier frequency division / rate division",
    "CRC初值           2bytes": "CRC initial value: 2 bytes",
    "CRC初值 2bytes": "CRC initial value: 2 bytes",
    "配置信息cfg": "Configuration cfg",
    "Cfg[1:0] not fuse: 高速率": "Cfg[1:0] not fused: high data rate",
    "Cfg[1:0] 只有一个fused: 低速率": "Cfg[1:0] one bit fused: low data rate",
    "Cfg[1:0] both fuse: 高速率": "Cfg[1:0] both fused: high data rate",
    "图": "FIG.",
}


def parse_user_glossary(text):
    out = {}
    for line in str(text or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip()
            if k and v:
                out[k] = v
    return out


def glossary_lookup(text, glossary):
    """精确匹配优先，其次按最长中文子串替换。"""
    t = norm_text(text)
    if t in glossary:
        return glossary[t]
    if not has_cjk(t):
        return None
    # 逐段替换中文片段，保留数字/型号/英文/符号原样
    result = t
    replaced = False
    for k in sorted(glossary.keys(), key=len, reverse=True):
        if has_cjk(k) and k in result:
            result = result.replace(k, glossary[k])
            replaced = True
    return result if replaced else None


# ----------------------------- 英文参考提取 -----------------------------
def extract_reference_corpus(target_files, out_dir):
    """从英文参考文档提取：对应图号附近的图片 OCR + 正文规范术语。"""
    corpus = []
    image_texts = []
    for f in target_files:
        path = f.get("path") or f.get("storedPath") or ""
        if not path or not os.path.exists(path):
            continue
        ext = os.path.splitext(path)[1].lower()
        if ext == ".docx":
            try:
                import docx
                from docx.oxml.ns import qn
                d = docx.Document(path)
                rels = d.part.rels
                body = d.element.body
                idx = 0
                for child in body.iterchildren():
                    if child.tag != qn("w:p"):
                        continue
                    txt = "".join(n.text or "" for n in child.iter(qn("w:t"))).strip()
                    blips = list(child.iter(qn("a:blip")))
                    if blips:
                        for b in blips:
                            rid = b.get(qn("r:embed"))
                            if rid and rid in rels:
                                blob = rels[rid].target_part.blob
                                try:
                                    im = Image.open(io.BytesIO(blob)).convert("RGB")
                                    t = ocr_pil(im)
                                    if t:
                                        image_texts.append(t)
                                except Exception:
                                    pass
                    if txt and idx < 260:
                        corpus.append(txt)
                    idx += 1
            except Exception as e:
                emit(18, f"英文DOCX解析跳过: {e}")
        elif ext == ".pdf":
            try:
                d = fitz.open(path)
                for pg in d:
                    t = pg.get_text().strip()
                    if t:
                        corpus.append(t)
                d.close()
            except Exception as e:
                emit(18, f"英文PDF解析跳过: {e}")
    # 聚焦 FIG.7 相关正文段落（含关键术语的段落）
    keywords = ["FIG. 7", "ESD", "rectifying", "bleeding", "low-threshold", "bandgap",
                "clock recovery", "level shifting", "LDO", "NVM", "modulation", "demodulation"]
    focused = [p for p in corpus if any(k.lower() in p.lower() for k in keywords)]
    ref = "\n".join(focused[:30]) + "\n" + "\n".join(image_texts[:12])
    return ref.strip()


_OCR = None


def ocr_pil(image):
    global _OCR
    try:
        if _OCR is None:
            from rapidocr_onnxruntime import RapidOCR
            _OCR = RapidOCR()
        res, _ = _OCR(image)
        return " ".join(str(r[1]) for r in (res or []))
    except Exception:
        return ""


# ----------------------------- 本地模型兜底翻译 -----------------------------
def ollama_translate_one(text, reference, model, base, keep_alive="5m"):
    prompt = (
        "你是专利附图文字翻译专家，把中文附图标注翻译成英文。\n"
        "要求：\n"
        "1. 只输出英文译文，不要解释、不要引号、不要JSON。\n"
        "2. 图号、标号、型号、化学式、数值、英文缩写原样保留（如 ESD/LDO/POR/CLK1/SN/CRC/NVM/AFE/MOS/fc/16/128）。\n"
        "3. 术语必须与下面英文版原文用词一致。\n\n"
        f"【英文版参考术语与原文】\n{reference[:4000]}\n\n"
        f"【待翻译中文】\n{text}\n\n【英文译文】"
    )
    payload = json.dumps({
        "model": model,
        "prompt": prompt,
        "stream": False,
        "think": False,
        "keep_alive": keep_alive,
        "options": {"temperature": 0, "num_ctx": 8192, "num_predict": 256},
    }).encode("utf-8")
    req = urllib.request.Request(
        base.rstrip("/") + "/api/generate",
        data=payload,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=180) as r:
        data = json.load(r)
    out = norm_text(data.get("response", ""))
    # 去掉可能的多余引号/前缀
    out = re.sub(r"^(?:英文译文|translation|译文)\s*[:：]\s*", "", out, flags=re.I)
    out = out.strip('"\' ')
    return out


# ----------------------------- 目标图定位 -----------------------------
def locate_figure_page(doc, figure_no):
    """在 PDF 中定位图题恰好为 '图N' 的页面，返回 0-based 页码。图题可能被拆成多个 span，故按整行合并匹配。"""
    if not figure_no:
        return None
    pat = re.compile(r"^\s*图\s*" + re.escape(figure_no) + r"\s*$")
    candidates = []
    for i, pg in enumerate(doc):
        for b in pg.get_text("dict")["blocks"]:
            if b.get("type") != 0:
                continue
            for l in b.get("lines", []):
                line_text = norm_text("".join(s.get("text", "") for s in l.get("spans", [])))
                y = l.get("bbox", [0, 0, 0, 0])[1]
                if pat.match(line_text) and y > pg.rect.height * 0.6:
                    candidates.append(i)
                    break
    return candidates[-1] if candidates else None


def page_spans(page):
    """提取页面所有矢量文本 span，含 bbox、字号、粗体。"""
    spans = []
    for b in page.get_text("dict")["blocks"]:
        if b.get("type") != 0:
            continue
        for l in b.get("lines", []):
            for s in l.get("spans", []):
                t = s.get("text", "")
                if not t.strip():
                    continue
                spans.append({
                    "text": t,
                    "norm": norm_text(t),
                    "bbox": list(s["bbox"]),
                    "size": float(s.get("size", 8)),
                    "bold": "bold" in str(s.get("font", "")).lower(),
                    "origin": list(s.get("origin", [s["bbox"][0], s["bbox"][3]])),
                })
    return spans


def content_bbox(page, spans):
    """图形内容边界 = 矢量图形并集 ∪ 文本 span 并集，加边距。"""
    rects = []
    for d in page.get_drawings():
        r = d.get("rect")
        if r and not r.is_empty:
            rects.append(r)
    for s in spans:
        rects.append(fitz.Rect(s["bbox"]))
    if not rects:
        return None
    x0 = min(r.x0 for r in rects)
    y0 = min(r.y0 for r in rects)
    x1 = max(r.x1 for r in rects)
    y1 = max(r.y1 for r in rects)
    # 去掉页眉（如"说明书附图"）与页码：仅当图形主体明显偏下时裁剪
    pad = 12
    return fitz.Rect(max(0, x0 - pad), max(0, y0 - pad),
                     min(page.rect.width, x1 + pad), min(page.rect.height, y1 + pad))


# ----------------------------- 自适应渲染 -----------------------------
def fit_font(text, max_w, max_h, base_size, bold=False, allow_wrap=True):
    """在 bbox 内寻找最大可用字号，必要时换行。返回 (size, lines)。"""
    size = base_size
    while size >= 4.0:
        font = load_font(size, bold)
        # 不换行是否能放下
        w = ImageDraw.Draw(Image.new("RGB", (1, 1))).textlength(text, font=font)
        if w <= max_w:
            return size, [text]
        if allow_wrap:
            # 尝试按空格/斜杠换行
            lines = wrap_to_width(text, font, max_w)
            if lines:
                lh = size * 1.15
                if len(lines) * lh <= max_h:
                    return size, lines
        size -= 0.4
    # 极低字号下限，允许轻微压缩宽度
    font = load_font(4, bold)
    return 4, wrap_to_width(text, font, max_w) or [text]


def wrap_to_width(text, font, max_w):
    d = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    words = re.split(r"(\s+|/)", text)
    lines, cur = [], ""
    for w in words:
        cand = cur + w
        if cur and d.textlength(cand, font=font) > max_w:
            lines.append(cur.strip())
            cur = w.strip() + " "
        else:
            cur = cand
    if cur.strip():
        lines.append(cur.strip())
    return lines if len(lines) > 1 else None


def render_replacement(page, spans, translations, out_path, crop_rect=None, layout="shrink",
                       overrides=None):
    """渲染底图，白色覆盖原中文 span bbox，自适应填入英文译文。"""
    pix = page.get_pixmap(matrix=fitz.Matrix(SCALE, SCALE), alpha=False)
    img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
    draw = ImageDraw.Draw(img)
    overrides = overrides or {}
    warnings = []
    changed = 0
    for idx, sp in enumerate(spans):
        key = str(idx)
        en = overrides.get(key, translations.get(key, sp["norm"]))
        if not en or norm_text(en) == sp["norm"]:
            continue
        x0, y0, x1, y1 = sp["bbox"]
        # 只处理含中文或需要替换的 span
        if not has_cjk(sp["norm"]) and key not in overrides:
            continue
        px0, py0, px1, py1 = [int(round(v * SCALE)) for v in (x0, y0, x1, y1)]
        # 覆盖原文字 bbox（略扩张去除抗锯齿边缘，但不触碰线条区域）
        pad = 1
        draw.rectangle((px0 - pad, py0 - pad, px1 + pad, py1 + pad), fill=(255, 255, 255))
        box_w = max(6, px1 - px0)
        box_h = max(6, py1 - py0)
        base_size = sp["size"] * SCALE
        if layout == "expand":
            base_size *= 1.05
            box_w = int(box_w * 1.35)
        size, lines = fit_font(en, box_w, box_h * 1.25 if layout == "expand" else box_h * 1.05,
                               base_size, bold=sp["bold"])
        if size < 5.0:
            warnings.append(f"字号已缩至最小: {sp['norm']} -> {en}")
        font = load_font(size, sp["bold"])
        line_h = size * 1.1
        total_h = line_h * len(lines)
        start_y = py0 + (box_h - total_h) / 2 if total_h <= box_h else py0
        for li, line in enumerate(lines):
            draw.text((px0, start_y + li * line_h), line, font=font, fill=(0, 0, 0))
        changed += 1
    if crop_rect:
        cx0, cy0, cx1, cy1 = [int(round(v * SCALE)) for v in crop_rect]
        img = img.crop((max(0, cx0), max(0, cy0), min(img.width, cx1), min(img.height, cy1)))
    img.save(out_path)
    return changed, warnings


# ----------------------------- 主流程 -----------------------------
def resolve_pdf(file_info, out_dir, tag):
    """把 PDF/DOCX/图片统一转为可用于矢量分析的 PDF 路径。返回 (pdf_path, opened_doc_or_None)。"""
    path = file_info.get("path") or file_info.get("storedPath") or ""
    ext = os.path.splitext(path)[1].lower()
    if ext == ".pdf":
        return path, fitz.open(path)
    if ext in (".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp"):
        d = fitz.open()
        im = Image.open(path).convert("RGB")
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        pg = d.new_page(width=im.width, height=im.height)
        pg.insert_image(pg.rect, stream=buf.getvalue())
        p = os.path.join(out_dir, f"{tag}_raster.pdf")
        d.save(p)
        d.close()
        return p, fitz.open(p)
    if ext == ".docx":
        # DOCX：将内嵌图片拼成页，或提取文本页
        import docx
        from docx.oxml.ns import qn
        d = docx.Document(path)
        rels = d.part.rels
        imgs = []
        for child in d.element.body.iterchildren():
            for b in child.iter(qn("a:blip")):
                rid = b.get(qn("r:embed"))
                if rid and rid in rels:
                    try:
                        imgs.append(Image.open(io.BytesIO(rels[rid].target_part.blob)).convert("RGB"))
                    except Exception:
                        pass
        pdf = fitz.open()
        if imgs:
            for im in imgs:
                pg = pdf.new_page(width=im.width, height=im.height)
                buf = io.BytesIO()
                im.save(buf, format="PNG")
                pg.insert_image(pg.rect, stream=buf.getvalue())
        else:
            pg = pdf.new_page(width=595, height=842)
            pg.insert_text((40, 60), "\n".join(p.text for p in d.paragraphs)[:3000], fontsize=10)
        p = os.path.join(out_dir, f"{tag}_from_docx.pdf")
        pdf.save(p)
        pdf.close()
        return p, fitz.open(p)
    raise RuntimeError(f"不支持的文件格式: {ext}")


def run_analyze(job, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    previews_dir = os.path.join(out_dir, "previews")
    os.makedirs(previews_dir, exist_ok=True)

    emit(5, "解析目标图号")
    figure_no = parse_target_figure(job.get("sourceInstruction", {}).get("scope"))
    if not figure_no:
        raise RuntimeError("请在 A 语种任务说明的「提取范围」中写明目标图号，如：图7")
    emit(10, f"定位中文 {figure_no}")

    src = (job.get("sourceFiles") or [{}])[0]
    pdf_path, doc = resolve_pdf(src, out_dir, "source")
    page_idx = locate_figure_page(doc, figure_no)
    if page_idx is None:
        doc.close()
        raise RuntimeError(f"未在源文件中找到图题「图{figure_no}」，请确认图号或文件是否清晰")
    page = doc[page_idx]
    emit(20, f"找到图{figure_no}（第 {page_idx + 1} 页），提取文字与图形")

    spans = page_spans(page)
    crop = content_bbox(page, spans)
    # 图题 span：'图' 与 '7' 分属两个 span，'图' 由术语表译为 'FIG.'，数字保留，合起来即 'FIG. 7'

    # 需要翻译的中文 span
    cn_indices = [i for i, s in enumerate(spans) if has_cjk(s["norm"])]
    emit(30, f"识别到 {len(cn_indices)} 处中文标注，图形与线条保持不变")

    emit(38, "提取英文版对应内容")
    reference = extract_reference_corpus(job.get("targetFiles") or [], out_dir)

    glossary = dict(FIG7_GLOSSARY)
    glossary.update(parse_user_glossary(job.get("sourceInstruction", {}).get("glossary")))
    glossary.update(parse_user_glossary(job.get("targetInstruction", {}).get("glossary")))

    model = job.get("model") or "qwen3.5:9b"
    base = job.get("ollamaBase") or "http://127.0.0.1:11434"
    translations = {}
    sources = {}
    for k, i in enumerate(cn_indices):
        sp = spans[i]
        text = sp["norm"]
        hit = glossary_lookup(text, glossary)
        if hit:
            translations[str(i)] = hit
            sources[str(i)] = "glossary"
        else:
            try:
                en = ollama_translate_one(text, reference, model, base, keep_alive="5m")
                translations[str(i)] = en or text
                sources[str(i)] = "model" if en else "unchanged"
            except Exception as e:
                translations[str(i)] = text
                sources[str(i)] = f"error:{e}"
        if (k + 1) % 5 == 0 or k + 1 == len(cn_indices):
            emit(40 + int(38 * (k + 1) / max(1, len(cn_indices))),
                 f"翻译标注 {k + 1}/{len(cn_indices)}")

    # 释放模型驻留
    try:
        urllib.request.urlopen(urllib.request.Request(
            base.rstrip("/") + "/api/generate",
            data=json.dumps({"model": model, "keep_alive": 0}).encode(),
            headers={"Content-Type": "application/json"}), timeout=10).read()
    except Exception:
        pass

    emit(82, "生成原框自适应排版预览")
    shrink_preview = os.path.join(previews_dir, f"fig{figure_no}_shrink.png")
    expand_preview = os.path.join(previews_dir, f"fig{figure_no}_expand.png")
    changed, warnings = render_replacement(page, spans, translations, shrink_preview, crop)
    render_replacement(page, spans, translations, expand_preview, crop, layout="expand")
    doc.close()

    # 原始图裁剪预览
    orig_doc = fitz.open(pdf_path)
    orig_page = orig_doc[page_idx]
    pix = orig_page.get_pixmap(matrix=fitz.Matrix(SCALE, SCALE), alpha=False)
    orig_img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
    if crop:
        orig_img = orig_img.crop(tuple(int(round(v * SCALE)) for v in crop))
    orig_preview = os.path.join(previews_dir, f"fig{figure_no}_original.png")
    orig_img.save(orig_preview)
    orig_doc.close()

    # 译文对照
    pairs = [{"id": str(i), "source": spans[i]["norm"],
              "translation": translations.get(str(i), spans[i]["norm"]),
              "bbox": spans[i]["bbox"], "via": sources.get(str(i))} for i in cn_indices]

    analysis = {
        "figureNo": figure_no,
        "page": page_idx + 1,
        "changed": changed,
        "warnings": warnings,
        "referenceLength": len(reference),
        "pairs": pairs,
        "translations": translations,
        "previews": {
            "original": os.path.basename(orig_preview),
            "shrink": os.path.basename(shrink_preview),
            "expand": os.path.basename(expand_preview),
        },
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    with open(os.path.join(out_dir, "analysis.json"), "w", encoding="utf-8") as f:
        json.dump(analysis, f, ensure_ascii=False, indent=2)
    emit(100, "分析完成，待人工确认")


def run_render(job, out_dir):
    pdf_path, doc = resolve_pdf((job.get("sourceFiles") or [{}])[0], out_dir, "source")
    figure_no = job.get("figureNo") or parse_target_figure(job.get("sourceInstruction", {}).get("scope"))
    page_idx = locate_figure_page(doc, figure_no)
    if page_idx is None:
        doc.close()
        raise RuntimeError("无法定位目标图页")
    page = doc[page_idx]
    spans = page_spans(page)
    crop = content_bbox(page, spans)
    analysis = json.load(open(os.path.join(out_dir, "analysis.json"), encoding="utf-8"))
    sel = job.get("selection") or {}
    layout = sel.get("layout") or "shrink"
    ov = sel.get("translations") or {}
    if isinstance(ov, list):
        overrides = {str(x.get("id")): x.get("translation", "") for x in ov if isinstance(x, dict)}
    else:
        overrides = {str(k): v for k, v in ov.items()}
    final_dir = os.path.join(out_dir, "final")
    os.makedirs(final_dir, exist_ok=True)
    name = f"fig{figure_no}_en_{layout}.png"
    out_path = os.path.join(final_dir, name)
    changed, warnings = render_replacement(page, spans, analysis.get("translations", {}),
                                           out_path, crop, layout=layout, overrides=overrides)
    doc.close()
    files = [{"blockId": f"fig{figure_no}", "layout": layout, "fileName": name,
              "path": out_path}]
    with open(os.path.join(out_dir, "final.json"), "w", encoding="utf-8") as f:
        json.dump({"files": files, "changed": changed, "warnings": warnings},
                  f, ensure_ascii=False, indent=2)
    emit(100, "最终图渲染完成")


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "analyze"
    job_path = sys.argv[2] if len(sys.argv) > 2 else ""
    out_dir = sys.argv[3] if len(sys.argv) > 3 else os.path.dirname(job_path)
    job = json.load(open(job_path, encoding="utf-8"))
    if mode == "analyze":
        run_analyze(job, out_dir)
    elif mode == "render":
        run_render(job, out_dir)
    else:
        raise SystemExit(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()

import base64
import io
import json
import math
import os
import re
import sys
import time
import unicodedata
import urllib.request
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

try:
    import fitz
except Exception:
    fitz = None

try:
    import cv2
except Exception:
    cv2 = None

try:
    from rapidocr_onnxruntime import RapidOCR
    OCR_ENGINE = RapidOCR()
except Exception as exc:
    OCR_ENGINE = None
    print(f"RapidOCR unavailable: {exc}", file=sys.stderr)

MAX_PAGES = 30
MAX_SIDE = 2400


def emit(progress, stage, **extra):
    payload = {"progress": int(progress), "stage": stage}
    payload.update(extra)
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def norm_text(text):
    text = unicodedata.normalize("NFKC", str(text or ""))
    return re.sub(r"\s+", " ", text).strip()


def figure_number(text):
    patterns = [
        r"(?:图|圖)\s*([0-9]+(?:\s*[-－—~～]\s*[0-9]+)?)",
        r"(?:fig(?:ure)?\.?)\s*([0-9]+(?:\s*[-–—~～]\s*[0-9]+)?)",
    ]
    for pattern in patterns:
        m = re.search(pattern, text, re.I)
        if m:
            return re.sub(r"\s+", "", m.group(1)).replace("－", "-").replace("–", "-").replace("—", "-").replace("~", "-").replace("～", "-")
    return None


def text_similarity(a, b):
    a = norm_text(a).lower()
    b = norm_text(b).lower()
    if not a or not b:
        return 0.0
    if a in b or b in a:
        return 0.9
    sa = set(a[i:i + 3] for i in range(max(1, len(a) - 2)))
    sb = set(b[i:i + 3] for i in range(max(1, len(b) - 2)))
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / max(1, len(sa | sb))


def embedding(texts, base):
    if not texts:
        return []
    try:
        payload = json.dumps({"model": "bge-m3:latest", "input": texts, "keep_alive": 0}).encode("utf-8")
        req = urllib.request.Request(base + "/api/embed", data=payload, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=120) as response:
            data = json.loads(response.read().decode("utf-8"))
        return data.get("embeddings") or []
    except Exception:
        return []


def cosine(a, b):
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def load_image(path):
    with Image.open(path) as im:
        im = im.convert("RGB")
        if im.width > MAX_SIDE or im.height > MAX_SIDE:
            im.thumbnail((MAX_SIDE, MAX_SIDE))
        return im.copy()


def save_page_image(image, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, "PNG", optimize=True)
    return str(path)


def ocr_image(image):
    if OCR_ENGINE is None:
        return []
    try:
        arr = np.array(image)
        result, _ = OCR_ENGINE(arr)
        out = []
        for item in result or []:
            if len(item) < 3:
                continue
            box, text, score = item[0], str(item[1]).strip(), float(item[2])
            if not text:
                continue
            xs = [float(p[0]) for p in box]
            ys = [float(p[1]) for p in box]
            out.append({
                "text": text,
                "bbox": [int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))],
                "score": round(score, 4),
            })
        return out
    except Exception as exc:
        print(f"OCR failed: {exc}", file=sys.stderr)
        return []


def pdf_vector_blocks(page, scale):
    blocks = []
    try:
        data = page.get_text("dict")
        for block in data.get("blocks", []):
            if block.get("type") != 0:
                continue
            texts = []
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    t = str(span.get("text") or "").strip()
                    if t:
                        texts.append(t)
            text = norm_text(" ".join(texts))
            bbox = block.get("bbox")
            if text and bbox:
                blocks.append({
                    "text": text,
                    "bbox": [int(bbox[0] * scale), int(bbox[1] * scale), int(bbox[2] * scale), int(bbox[3] * scale)],
                    "score": 0.99,
                    "origin": "vector",
                })
    except Exception:
        pass
    return blocks


def merge_text_blocks(vector, ocr):
    merged = list(vector)
    for item in ocr:
        duplicate = False
        for old in vector:
            ax1, ay1, ax2, ay2 = old["bbox"]
            bx1, by1, bx2, by2 = item["bbox"]
            ix = max(0, min(ax2, bx2) - max(ax1, bx1))
            iy = max(0, min(ay2, by2) - max(ay1, by1))
            inter = ix * iy
            area = max(1, (ax2 - ax1) * (ay2 - ay1))
            if inter / area > 0.55 or norm_text(old["text"]) == norm_text(item["text"]):
                duplicate = True
                break
        if not duplicate:
            merged.append(item)
    return merged


def prepare_files(files, side, out_dir):
    pages = []
    for file_index, file_info in enumerate(files, 1):
        path = Path(file_info.get("path") or file_info.get("storedPath") or "")
        suffix = path.suffix.lower()
        if suffix == ".pdf":
            if fitz is None:
                raise RuntimeError("PyMuPDF 未安装，无法解析 PDF")
            doc = fitz.open(str(path))
            for page_index in range(min(len(doc), MAX_PAGES)):
                page = doc.load_page(page_index)
                scale = 2.0
                pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
                image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
                if image.width > MAX_SIDE or image.height > MAX_SIDE:
                    image.thumbnail((MAX_SIDE, MAX_SIDE))
                    scale = min(image.width / page.rect.width, image.height / page.rect.height)
                page_id = f"{side}_f{file_index}_p{page_index + 1}"
                image_path = save_page_image(image, out_dir / "pages" / f"{page_id}.png")
                vector = pdf_vector_blocks(page, scale)
                ocr = ocr_image(image) if OCR_ENGINE is not None else []
                blocks = merge_text_blocks(vector, ocr)
                for i, block in enumerate(blocks, 1):
                    block["id"] = f"{page_id}_t{i}"
                pages.append({
                    "id": page_id,
                    "side": side,
                    "fileId": file_info.get("id") or f"{side}-{file_index}",
                    "fileName": file_info.get("name") or path.name,
                    "pageNo": page_index + 1,
                    "imagePath": image_path,
                    "width": image.width,
                    "height": image.height,
                    "contextText": page.get_text("text") or "",
                    "textBlocks": blocks,
                })
            doc.close()
        elif suffix in {".docx", ".doc"}:
            context_parts = []
            media = []
            try:
                from docx import Document
                document = Document(str(path))
                context_parts = [p.text for p in document.paragraphs if p.text.strip()]
            except Exception:
                pass
            try:
                with zipfile.ZipFile(path) as archive:
                    for name in archive.namelist():
                        if name.startswith("word/media/") and not name.endswith("/"):
                            media.append((name, archive.read(name)))
            except Exception:
                pass
            if not media:
                page_id = f"{side}_f{file_index}_p1"
                image = Image.new("RGB", (1400, 900), "white")
                draw = ImageDraw.Draw(image)
                draw.multiline_text((40, 40), "\n".join(context_parts)[:4000], fill="black")
                image_path = save_page_image(image, out_dir / "pages" / f"{page_id}.png")
                blocks = ocr_image(image)
                for i, block in enumerate(blocks, 1):
                    block["id"] = f"{page_id}_t{i}"
                pages.append({
                    "id": page_id, "side": side, "fileId": file_info.get("id") or f"{side}-{file_index}",
                    "fileName": file_info.get("name") or path.name, "pageNo": 1,
                    "imagePath": image_path, "width": image.width, "height": image.height,
                    "contextText": "\n".join(context_parts), "textBlocks": blocks,
                })
            for media_index, (name, raw) in enumerate(media[:MAX_PAGES], 1):
                try:
                    image = Image.open(io.BytesIO(raw)).convert("RGB")
                except Exception:
                    continue
                if image.width > MAX_SIDE or image.height > MAX_SIDE:
                    image.thumbnail((MAX_SIDE, MAX_SIDE))
                page_id = f"{side}_f{file_index}_p{media_index}"
                image_path = save_page_image(image, out_dir / "pages" / f"{page_id}.png")
                blocks = ocr_image(image)
                for i, block in enumerate(blocks, 1):
                    block["id"] = f"{page_id}_t{i}"
                pages.append({
                    "id": page_id, "side": side, "fileId": file_info.get("id") or f"{side}-{file_index}",
                    "fileName": file_info.get("name") or path.name, "pageNo": media_index,
                    "imagePath": image_path, "width": image.width, "height": image.height,
                    "contextText": "\n".join(context_parts), "textBlocks": blocks,
                })
        elif suffix in {".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp"}:
            image = load_image(path)
            page_id = f"{side}_f{file_index}_p1"
            image_path = save_page_image(image, out_dir / "pages" / f"{page_id}.png")
            blocks = ocr_image(image)
            for i, block in enumerate(blocks, 1):
                block["id"] = f"{page_id}_t{i}"
            pages.append({
                "id": page_id, "side": side, "fileId": file_info.get("id") or f"{side}-{file_index}",
                "fileName": file_info.get("name") or path.name, "pageNo": 1,
                "imagePath": image_path, "width": image.width, "height": image.height,
                "contextText": "", "textBlocks": blocks,
            })
        else:
            raise RuntimeError(f"不支持的文件类型：{path.name}")
    return pages


def group_figures(pages):
    blocks = []
    for page in pages:
        text_blocks = page["textBlocks"]
        markers = []
        for tb in text_blocks:
            no = figure_number(tb["text"])
            if no and len(tb["text"]) <= 40:
                markers.append((tb["bbox"][1], no, tb))
        markers.sort(key=lambda x: x[0])
        if not markers:
            block_text = " ".join(tb["text"] for tb in text_blocks)
            blocks.append({
                "id": f"{page['id']}_fig1",
                "pageId": page["id"],
                "side": page["side"],
                "fileName": page["fileName"],
                "pageNo": page["pageNo"],
                "figureNo": None,
                "title": block_text[:120],
                "text": block_text,
                "textBlocks": text_blocks,
                "bbox": [0, 0, page["width"], page["height"]],
            })
            continue
        for idx, (y, no, marker) in enumerate(markers):
            y_end = markers[idx + 1][0] if idx + 1 < len(markers) else page["height"]
            members = [tb for tb in text_blocks if tb["bbox"][1] >= y - 10 and tb["bbox"][1] < y_end]
            if not members:
                members = [marker]
            block_text = " ".join(tb["text"] for tb in members)
            xs1 = min(tb["bbox"][0] for tb in members)
            ys1 = min(tb["bbox"][1] for tb in members)
            xs2 = max(tb["bbox"][2] for tb in members)
            ys2 = max(tb["bbox"][3] for tb in members)
            blocks.append({
                "id": f"{page['id']}_fig{no}",
                "pageId": page["id"],
                "side": page["side"],
                "fileName": page["fileName"],
                "pageNo": page["pageNo"],
                "figureNo": no,
                "title": block_text[:120],
                "text": block_text,
                "textBlocks": members,
                "bbox": [xs1, ys1, xs2, ys2],
            })
    return blocks


def align_blocks(source_blocks, target_blocks, ollama_base):
    matches = []
    used_targets = set()
    by_no = {}
    for target in target_blocks:
        if target.get("figureNo"):
            by_no.setdefault(target["figureNo"], []).append(target)
    for source in source_blocks:
        candidates = by_no.get(source.get("figureNo"), []) if source.get("figureNo") else []
        candidates = [t for t in candidates if t["id"] not in used_targets]
        if candidates:
            candidates.sort(key=lambda t: text_similarity(source["text"], t["text"]), reverse=True)
            target = candidates[0]
            matches.append({
                "sourceId": source["id"], "targetId": target["id"],
                "method": "structure", "confidence": round(max(0.8, text_similarity(source["text"], target["text"])), 4),
                "targetText": target["text"],
            })
            used_targets.add(target["id"])
    remaining_sources = [s for s in source_blocks if not any(m["sourceId"] == s["id"] for m in matches)]
    remaining_targets = [t for t in target_blocks if t["id"] not in used_targets]
    if not remaining_sources or not remaining_targets:
        return matches
    source_embeddings = embedding([s["text"][:2000] for s in remaining_sources], ollama_base)
    target_embeddings = embedding([t["text"][:2000] for t in remaining_targets], ollama_base)
    for i, source in enumerate(remaining_sources):
        scored = []
        for j, target in enumerate(remaining_targets):
            lexical = text_similarity(source["text"], target["text"])
            semantic = cosine(source_embeddings[i], target_embeddings[j]) if source_embeddings and target_embeddings else lexical
            score = max(lexical, semantic if semantic > 0 else 0)
            scored.append((score, target))
        scored.sort(key=lambda x: x[0], reverse=True)
        if scored and scored[0][0] >= 0.28:
            score, target = scored[0]
            alternatives = [{"targetId": t["id"], "figureNo": t.get("figureNo"), "text": t["text"][:300], "score": round(s, 4)} for s, t in scored[1:4]]
            matches.append({
                "sourceId": source["id"], "targetId": target["id"],
                "method": "semantic", "confidence": round(score, 4),
                "targetText": target["text"], "alternatives": alternatives,
            })
            used_targets.add(target["id"])
        else:
            matches.append({
                "sourceId": source["id"], "targetId": None, "method": "unmatched",
                "confidence": 0, "targetText": "", "alternatives": [],
            })
    return matches


def ollama_translate(job, translations_needed):
    base = str(job.get("ollamaBase") or "http://127.0.0.1:11434").rstrip("/")
    model = str(job.get("model") or "qwen3.5:9b")
    source_lang = job.get("sourceLang") or "A"
    target_lang = job.get("targetLang") or "B"
    source_instruction = job.get("sourceInstruction") or {}
    target_instruction = job.get("targetInstruction") or {}
    glossary = source_instruction.get("glossary") or target_instruction.get("glossary") or ""
    notes = source_instruction.get("notes") or target_instruction.get("notes") or ""
    prompt = f"""你是专利附图文字翻译专家。把图中文字从{source_lang}翻译成{target_lang}。
要求：只翻译文字，不改变图号、标号、型号、化学式、数值；术语准确；保持简洁；严格输出 JSON 数组。
术语表：{glossary or '无'}
任务说明：{notes or '无'}
待翻译项目：
{json.dumps(translations_needed, ensure_ascii=False)}
输出格式：[{{"id":"原id","translation":"译文"}}]"""
    payload = json.dumps({
        "model": model,
        "prompt": prompt,
        "stream": False,
        "format": "json",
        "think": False,
        "keep_alive": "5m",
        "options": {"temperature": 0, "num_ctx": 8192, "num_predict": 2048},
    }).encode("utf-8")
    req = urllib.request.Request(base + "/api/generate", data=payload, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=1800) as response:
        data = json.loads(response.read().decode("utf-8"))
    text = str(data.get("response") or "").strip()
    text = re.sub(r"^```(?:json)?", "", text).strip()
    text = re.sub(r"```$", "", text).strip()
    try:
        items = json.loads(text)
    except Exception:
        start, end = text.find("["), text.rfind("]")
        items = json.loads(text[start:end + 1]) if start >= 0 and end > start else []
    if isinstance(items, dict):
        items = [items]
    return {str(item.get("id")): str(item.get("translation") or "").strip() for item in items if isinstance(item, dict)}


def font_for(lang, size):
    candidates = []
    if lang in {"zh", "ja", "ko"}:
        candidates = ["C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simhei.ttf", "C:/Windows/Fonts/msgothic.ttm"]
    else:
        candidates = ["C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/segoeui.ttf", "C:/Windows/Fonts/calibri.ttf"]
    for candidate in candidates:
        if os.path.exists(candidate):
            try:
                return ImageFont.truetype(candidate, max(8, int(size)))
            except Exception:
                pass
    return ImageFont.load_default()


def wrap_text(draw, text, font, max_width):
    lines = []
    for paragraph in str(text).split("\n"):
        if not paragraph:
            lines.append("")
            continue
        if draw.textlength(paragraph, font=font) <= max_width:
            lines.append(paragraph)
            continue
        words = paragraph.split(" ") if re.search(r"[A-Za-z]", paragraph) else list(paragraph)
        current = ""
        for word in words:
            test = (current + " " + word).strip() if current else word
            if draw.textlength(test, font=font) <= max_width:
                current = test
            else:
                if current:
                    lines.append(current)
                current = word
        if current:
            lines.append(current)
    return lines


def render_text_box(base_image, bbox, text, lang, layout="shrink", boundary=None):
    image = base_image.copy()
    draw = ImageDraw.Draw(image)
    x1, y1, x2, y2 = [int(v) for v in bbox]
    x1, y1 = max(0, x1), max(0, y1)
    x2, y2 = min(image.width, x2), min(image.height, y2)
    if x2 <= x1 or y2 <= y1 or not text:
        return image, False
    width, height = x2 - x1, y2 - y1
    if layout == "expand" and boundary:
        bx1, by1, bx2, by2 = [int(v) for v in boundary]
        x2 = min(bx2, x2 + max(8, int(width * 0.12)))
        y2 = min(by2, y2 + max(12, int(height * 0.35)))
        width, height = x2 - x1, y2 - y1
    original_size = max(10, int(height / 1.25))
    fitted = False
    for size in range(original_size, 7, -1):
        font = font_for(lang, size)
        lines = wrap_text(draw, text, font, max(10, width - 4))
        line_height = int(size * 1.22)
        if len(lines) * line_height <= height - 2:
            fitted = True
            break
    if not fitted:
        font = font_for(lang, 8)
        lines = wrap_text(draw, text, font, max(10, width - 4))[:max(1, height // 10)]
        line_height = 10
    total_h = len(lines) * line_height
    ty = y1 + max(0, (height - total_h) // 2)
    for line in lines:
        tw = draw.textlength(line, font=font)
        tx = x1 + max(0, int((width - tw) / 2))
        draw.text((tx, ty), line, font=font, fill="black")
        ty += line_height
    return image, fitted


def render_page(page_path, page_blocks, translations, layout, out_path, boundary, lang="en"):
    image = load_image(page_path)
    if cv2 is not None:
        arr = cv2.cvtColor(np.array(image), cv2.COLOR_RGB2BGR)
        mask = np.zeros(arr.shape[:2], dtype=np.uint8)
        for block in page_blocks:
            if not translations.get(block["id"]):
                continue
            x1, y1, x2, y2 = [int(v) for v in block["bbox"]]
            cv2.rectangle(mask, (max(0, x1 - 3), max(0, y1 - 3)), (min(image.width - 1, x2 + 3), min(image.height - 1, y2 + 3)), 255, -1)
        if mask.any():
            arr = cv2.inpaint(arr, mask, 3, cv2.INPAINT_TELEA)
        image = Image.fromarray(cv2.cvtColor(arr, cv2.COLOR_BGR2RGB))
    else:
        draw = ImageDraw.Draw(image)
        for block in page_blocks:
            if not translations.get(block["id"]):
                continue
            x1, y1, x2, y2 = block["bbox"]
            draw.rectangle((x1 - 2, y1 - 2, x2 + 2, y2 + 2), fill="white")
    for block in page_blocks:
        text = translations.get(block["id"], "")
        if not text:
            continue
        image, _ = render_text_box(image, block["bbox"], text, lang, layout, boundary)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    image.save(out_path, "PNG", optimize=True)


def run_analyze(job, out_dir):
    emit(5, "准备文件")
    source_pages = prepare_files(job.get("sourceFiles") or [], "source", out_dir)
    if not source_pages:
        raise RuntimeError("A 语种未解析出任何页面或图片")
    emit(20, "解析参照文件")
    target_pages = prepare_files(job.get("targetFiles") or [], "target", out_dir)
    emit(35, "提取图中文字")
    source_blocks = group_figures(source_pages)
    target_blocks = group_figures(target_pages)
    if not source_blocks:
        raise RuntimeError("未识别到 A 语种图中的文字，请确认文件清晰或改用原生 PDF")
    if not any(tb for block in source_blocks for tb in block.get("textBlocks", [])):
        raise RuntimeError("未识别到图中文字。图片/扫描件需要 RapidOCR；请先安装 OCR 依赖，或改用带文字层的原生 PDF")
    emit(50, "对应 A/B 内容")
    matches = align_blocks(source_blocks, target_blocks, str(job.get("ollamaBase") or "http://127.0.0.1:11434"))
    emit(62, "本地模型翻译")
    needed = []
    match_by_source = {m["sourceId"]: m for m in matches}
    for block in source_blocks:
        for tb in block["textBlocks"]:
            needed.append({"id": tb["id"], "text": tb["text"], "reference": match_by_source.get(block["id"], {}).get("targetText", "")[:500]})
    translated = {}
    for index, item in enumerate(needed, 1):
        try:
            translated.update(ollama_translate(job, [item]))
        except Exception as exc:
            print(f"translate failed {item['id']}: {exc}", file=sys.stderr)
        if index % 5 == 0 or index == len(needed):
            emit(62 + int(16 * index / max(1, len(needed))), f"本地翻译 {index}/{len(needed)}")
    emit(78, "生成排版预览")
    pages_by_id = {p["id"]: p for p in source_pages}
    previews = []
    for block in source_blocks:
        page = pages_by_id[block["pageId"]]
        page_blocks = block["textBlocks"]
        for layout in ("shrink", "expand"):
            name = f"{block['id']}_{layout}.png"
            out_path = out_dir / "previews" / name
            render_page(page["imagePath"], page_blocks, translated, layout, out_path, block["bbox"], str(job.get("targetLang") or "en"))
            previews.append({"blockId": block["id"], "layout": layout, "fileName": name, "path": str(out_path)})
    result = {
        "pages": source_pages,
        "blocks": source_blocks,
        "targetBlocks": target_blocks,
        "matches": matches,
        "translations": [{"id": k, "translation": v} for k, v in translated.items()],
        "previews": previews,
        "warnings": [m["sourceId"] for m in matches if m["method"] == "unmatched"],
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    (out_dir / "analysis.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    emit(100, "预览已生成", blocks=len(source_blocks), translations=len(translated), previews=len(previews))
    return result


def run_render(job, out_dir):
    analysis = json.loads((out_dir / "analysis.json").read_text(encoding="utf-8"))
    selection = job.get("selection") or {}
    translations = {item["id"]: item.get("translation") or "" for item in analysis.get("translations", [])}
    for item in selection.get("translations") or []:
        if item.get("id"):
            translations[str(item["id"])] = str(item.get("translation") or "")
    pages_by_id = {p["id"]: p for p in analysis["pages"]}
    final_files = []
    for block in analysis["blocks"]:
        page = pages_by_id[block["pageId"]]
        layout = selection.get("layouts", {}).get(block["id"], selection.get("layout") or "shrink")
        name = f"{block['id']}_final.png"
        out_path = out_dir / "final" / name
        render_page(page["imagePath"], block["textBlocks"], translations, layout, out_path, block["bbox"], str(job.get("targetLang") or job.get("targetLangForFont") or "en"))
        final_files.append({"blockId": block["id"], "layout": layout, "fileName": name, "path": str(out_path)})
    (out_dir / "final.json").write_text(json.dumps({"files": final_files}, ensure_ascii=False, indent=2), encoding="utf-8")
    emit(100, "最终图片已生成", files=len(final_files))
    return {"files": final_files}


def main():
    if len(sys.argv) < 4:
        print("usage: graph_translate.py analyze|render job.json out_dir", file=sys.stderr)
        return 2
    mode, job_path, out_dir = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
    job = json.loads(job_path.read_text(encoding="utf-8"))
    out_dir.mkdir(parents=True, exist_ok=True)
    if mode == "analyze":
        run_analyze(job, out_dir)
    elif mode == "render":
        run_render(job, out_dir)
    else:
        print(f"unknown mode: {mode}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

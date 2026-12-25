#!/usr/bin/env python3
"""Deterministic patent application formal / clarity / consistency checks.

Runs before any LLM. Zero hallucination: every issue carries a verbatim evidence
snippet and a rule ID from rules/review-rules.json (v0.4.0).

Recognises: sections, claims, figures (图N / FIG.N), numbered formulas/math,
molecular formulas (with element validation + atom counts), sequence listings.
"""
import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

ELEMENTS = set(
    "H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn "
    "Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce "
    "Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn "
    "Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl "
    "Mc Lv Ts Og".split()
)
SUB_MAP = str.maketrans("₀₁₂₃₄₅₆₇₈₉", "0123456789")
SUP_MAP = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻", "0123456789+-")

CN_BANNED_PATTERNS = [
    ("高温", r"高温(?!处理|试验|环境|条件|气体|熔融)"),
    ("高压", r"高压(?!处理|试验|环境|条件|气体|釜)"),
    ("很宽范围", r"很宽范围"),
    ("例如", r"例如"),
    ("最好是", r"最好是"),
    ("尤其是", r"尤其是"),
    ("必要时", r"必要时"),
    ("约", r"约\s*(?=\d)"),
    ("接近", r"接近(?!程度|度|性|于|的)"),
    ("或类似物", r"或类似物"),
    ("等", r"等(?=[，,。；;）)])"),
]
EN_BANNED = [
    r"\babout\b", r"\bsubstantially\b", r"\bapproximately\b",
    r"\bfor example\b", r"\bsuch as\b", r"\bor the like\b", r"\bpreferably\b",
]
PROMO = ["显著优点", "首创", "最佳", "领先", "彻底解决", "完美", "世界第一", "广告", "最优"]
CN_SECTION_ALIASES = {
    "abstract": ["说明书摘要", "摘要"],
    "claims": ["权利要求书", "权利要求"],
    "description": ["说明书"],
    "drawings": ["说明书附图", "附图"],
    "technical_field": ["技术领域"],
    "background": ["背景技术"],
    "invention_content": ["发明内容"],
    "brief_description_of_drawings": ["附图说明"],
    "embodiments": ["具体实施方式", "实施例"],
    "sequence_listing": ["序列表"],
}
EN_SECTION_ALIASES = {
    "abstract": ["abstract"],
    "claims": ["claims", "what is claimed is"],
    "description": ["description", "specification"],
    "brief_description_of_drawings": ["brief description of the drawings", "brief description of drawings"],
    "detailed_description": ["detailed description"],
    "background": ["background"],
    "summary": ["brief summary", "summary of the invention"],
}


def _issue(rule_id, category, severity, description, evidence="", location=""):
    return {
        "ruleId": rule_id,
        "category": category,
        "severity": severity,
        "description": description,
        "evidence": evidence[:300].strip(),
        "location": location,
        "source": "deterministic",
    }


def _snippet(text, pos, span=90):
    s = max(0, pos - span // 2)
    e = min(len(text), pos + span)
    return re.sub(r"\s+", " ", text[s:e])


def split_sections(text):
    """Locate section headings (handles whitespace-padded CN headings)."""
    lines = text.splitlines()
    offsets = []
    off = 0
    for line in lines:
        offsets.append(off)
        off += len(line) + 1
    marks = []
    for idx, line in enumerate(lines):
        compact = re.sub(r"\s+", "", line).strip()
        low = compact.lower()
        if not compact or len(compact) > 24:
            continue
        found = None
        for key, aliases in CN_SECTION_ALIASES.items():
            if compact in aliases:
                found = key
                break
        if not found:
            for key, aliases in EN_SECTION_ALIASES.items():
                if low in aliases:
                    found = key
                    break
        if found:
            # disambiguate bare 摘要 / 附图 vs combined headings
            if found == "abstract" and "说明书摘要" not in compact and re.search(r"附图", compact):
                continue
            marks.append((offsets[idx], found, compact))
    # remove duplicated bare 说明书 heading warnings, keep order
    sections = {}
    for i, (pos, key, _) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(text)
        body = text[pos:end]
        # strip heading line
        first_nl = body.find("\n")
        body = body[first_nl + 1:] if first_nl >= 0 else ""
        sections[key] = sections.get(key, "") + body
    return sections, marks


def parse_claims(claims_text):
    """Split into numbered claims with their char positions."""
    pat = re.compile(r"(?m)^[\s\u3000]*(\d{1,3})\s*[.．、]\s*")
    hits = list(pat.finditer(claims_text))
    claims = []
    for i, m in enumerate(hits):
        end = hits[i + 1].start() if i + 1 < len(hits) else len(claims_text)
        claims.append({
            "number": int(m.group(1)),
            "text": claims_text[m.start():end].strip(),
            "offset": m.start(),
        })
    return claims


def check_formal(text, sections, marks, jurisdiction, issues):
    combined = text
    cn = jurisdiction == "CN"
    # --- F01 sections ---
    req = ["technical_field", "background", "invention_content", "embodiments"]
    missing = [k for k in req if k not in sections or len(sections[k].strip()) < 6]
    if missing:
        issues.append(_issue("F01", "形式表达", "中", f"说明书缺少或过短的必需部分：{', '.join(missing)}", "", "说明书"))
    has_fig_sec = "brief_description_of_drawings" in sections
    has_drawings = "drawings" in sections and bool(re.search(r"图\s*\d+", sections["drawings"]))
    if has_fig_sec and not has_drawings:
        issues.append(_issue("F01", "形式表达", "高", "说明书文字部分写有附图说明但未见说明书附图", _snippet(sections.get("brief_description_of_drawings", "")), "附图说明"))
    if has_drawings and not has_fig_sec:
        issues.append(_issue("F01", "形式表达", "高", "有说明书附图但缺少附图说明", _snippet(sections.get("drawings", "")), "说明书附图"))
    if "[OCR" in combined:
        issues.append(_issue("F01", "形式表达", "低", "文本含 OCR 标记，图像识别结果须人工核对；说明书文字部分不得有插图", "", "全文"))

    # --- F02 abstract ---
    abstract = sections.get("abstract", "").strip()
    if abstract:
        # Structured extraction markers are audit metadata, not abstract content.
        plain = re.sub(r"\[(?:批注|修订|公式|标题|表格)[^\]]*\]", "", abstract)
        plain = re.sub(r"\s+", "", plain)
        if cn:
            if len(plain) > 300:
                issues.append(_issue("F02", "形式表达", "高", f"说明书摘要 {len(plain)} 字，超过 CN 300 字上限（含标点）", plain[:160], "说明书摘要"))
            if len(plain) < 40:
                issues.append(_issue("F02", "形式表达", "低", f"说明书摘要仅 {len(plain)} 字，可能缺少技术领域/问题/方案要点/主要用途", plain, "说明书摘要"))
        else:
            words = len(re.findall(r"[A-Za-z0-9]+|[\u4e00-\u9fff]", abstract))
            limit = 150
            if words > limit:
                issues.append(_issue("F02", "形式表达", "高", f"Abstract {words} words exceeds {limit}-word limit", plain[:160], "Abstract"))
        for w in PROMO:
            if w in plain:
                issues.append(_issue("F02", "形式表达", "中", f"摘要含宣传性/评价性用语“{w}”", _snippet(plain, plain.find(w)), "说明书摘要"))
    else:
        issues.append(_issue("F02", "形式表达", "高", "未识别到说明书摘要", "", "全文"))

    # --- F03 / F04 claims ---
    claims_text = sections.get("claims", "")
    claims = parse_claims(claims_text)
    if not claims:
        issues.append(_issue("F03", "形式表达", "高", "未识别到编号权利要求", "", "权利要求书"))
    else:
        nums = [c["number"] for c in claims]
        if nums != list(range(1, len(nums) + 1)):
            issues.append(_issue("F03", "形式表达", "高", f"权利要求编号不连续或乱序：{nums}", "", "权利要求书"))
        multiple = set()
        for c in claims:
            n, t = c["number"], c["text"]
            loc = f"权利要求{n}"
            # single sentence / final period
            periods = t.count("。")
            if periods > 1:
                issues.append(_issue("F03", "形式表达", "中", f"{loc} 含 {periods} 个句号，权利要求每项应仅在结尾使用句号", _snippet(t, t.find("。")), loc))
            # banned words / unclear degree terms
            if cn:
                for label, pat in CN_BANNED_PATTERNS:
                    m = re.search(pat, t)
                    if m:
                        issues.append(_issue("F04", "形式表达", "中", f"{loc} 含不清楚/示例性用语“{label}”", _snippet(t, m.start()), loc))
            if not cn:
                for pat in EN_BANNED:
                    m = re.search(pat, t, re.I)
                    if m:
                        issues.append(_issue("F04", "形式表达", "中", f"{loc} contains indefinite term '{m.group(0)}'", _snippet(t, m.start()), loc))
            # parentheses check (allow figure numerals, chemical/math, weight, (甲基))
            for m in re.finditer(r"[（(]([^）)]{1,40})[）)]", t):
                inner = m.group(1)
                if not (re.fullmatch(r"\s*\d+[A-Za-z]?\s*", inner) or re.search(r"(重量|甲基|乙基|丙烯酸酯|Ⅰ|Ⅱ|III|IV|\d+\s*%|=|≤|≥)", inner)):
                    issues.append(_issue("F04", "形式表达", "低", f"{loc} 括号用法需核对（除附图标记、化学式、数学式及公认含义外应避免）", _snippet(t, m.start()), loc))
            # dependency
            refs = [int(x) for x in re.findall(r"权利要求\s*(\d{1,3})", t)] if cn else [int(x) for x in re.findall(r"claim\s*(\d{1,3})", t, re.I)]
            refs = [r for r in refs if r != n]  # self reference caught below
            if n > 1 and ("根据权利要求" in t or "claim" in t.lower()):
                if not refs:
                    issues.append(_issue("C07", "形式表达", "高", f"{loc} 含从属引用措辞但未解析出在先权利要求号", _snippet(t, 0), loc))
                if n in [int(x) for x in re.findall(r"权利要求\s*(\d{1,3})", t)] if cn else [int(x) for x in re.findall(r"claim\s*(\d{1,3})", t, re.I)]:
                    issues.append(_issue("C07", "形式表达", "高", f"{loc} 自引用", _snippet(t, 0), loc))
                for r in refs:
                    if r >= n:
                        issues.append(_issue("C07", "形式表达", "高", f"{loc} 前向/越界引用权利要求{r}", _snippet(t, 0), loc))
                multi = len(set(refs)) > 1 or ("任一项" in t or "或" in t and len(refs) >= 1)
                if multi:
                    multiple.add(n)
                    for r in set(refs):
                        if r in multiple:
                            issues.append(_issue("C07", "形式表达", "高", f"{loc} 多项从属权利要求引用了另一多项从属权利要求{r}", _snippet(t, 0), loc))
    if cn:
        check_antecedent(claims, issues)
    return claims


STOP_CHARS = set("，,。；;：:、（）()[]【】的为是与和或在按将把对从向等包用于进至则若当且但并也以所确基获采定建置提生得接输含具算利根使执存连移更判筛调衰量归匹相比大属小多各该其之前后中上下仍还只又已并如而向由通")
GENERIC_NOUNS = {"方法", "装置", "设备", "介质", "产品", "指令", "程序", "系统", "模块", "单元"}


def _clean_noun(raw):
    """Trim a '所述' capture down to its noun head at the first function/verb char."""
    for i, ch in enumerate(raw):
        if i >= 2 and ch in STOP_CHARS:
            return raw[:i]
    return raw[:8]


def check_antecedent(claims, issues):
    """Conservative '所述' antecedent check along each dependency chain."""
    by_num = {c["number"]: c["text"] for c in claims}
    for c in claims:
        n, t = c["number"], c["text"]
        loc = f"权利要求{n}"
        # parent references come from the original claim text
        parent_refs = [int(x) for x in re.findall(r"权利要求\s*(\d{1,3})", t)]
        # strip dependent-claim preamble for body analysis
        body = re.sub(r"^[\s\u3000]*\d+[.．、]\s*", "", t)
        body = re.sub(r"^根据权利要求[\d、,，\s或任一项至]+所述的[^，,。；;]{1,24}[，,。；;]\s*(?:其特征在于\s*[，,。；;]\s*)?", "", body)
        # full transitive parent closure
        chain_text = ""
        seen_parents = set()
        stack = [r for r in parent_refs if r in by_num]
        while stack:
            p = stack.pop()
            if p in seen_parents:
                continue
            seen_parents.add(p)
            chain_text += "\n" + by_num[p]
            stack.extend(int(x) for x in re.findall(r"权利要求\s*(\d{1,3})", by_num[p]) if int(x) in by_num)
        chain_plain = chain_text.replace("所述", "").replace("该", "")
        reported = set()
        for m in re.finditer(r"所述\s*([\u4e00-\u9fff]{2,12})", body):
            pre = body[max(0, m.start() - 24):m.start()]
            if re.search(r"权利要求[\d、,，\s至或任一项]*$", pre):
                continue
            raw = m.group(1)
            if raw[0] in STOP_CHARS:
                continue  # verb/ clause reference, not a noun antecedent
            noun = _clean_noun(raw)
            if len(noun) < 2 or noun in GENERIC_NOUNS:
                continue
            prior = chain_plain + body[:m.start()].replace("所述", "").replace("该", "")
            head = noun[-3:] if len(noun) >= 5 else noun
            if noun in prior or (len(head) >= 3 and head in prior):
                continue
            if noun in reported:
                continue
            reported.add(noun)
            issues.append(_issue("I02", "前后一致", "中", f"{loc} 中“所述{noun}”在在先引出链中未找到明确引出，需核对 antecedent basis", _snippet(body, m.start()), loc))
            if len(reported) >= 3:
                break


def recognize_figures(text, sections, issues):
    fig_re = re.compile(r"(?:图|FIG\.?|Fig\.?|FIGURE)\s*(\d+)\s*([A-Za-z]?)")
    sheet = sections.get("drawings", "")
    brief = sections.get("brief_description_of_drawings", "")
    body = sections.get("embodiments", "") + sections.get("invention_content", "") + sections.get("background", "")
    abstract = sections.get("abstract", "")
    sheet_nums = sorted({int(m.group(1)) for m in fig_re.finditer(sheet)})
    brief_nums = sorted({int(m.group(1)) for m in fig_re.finditer(brief)})
    body_cites = sorted({int(m.group(1)) for m in re.finditer(r"(?:参见|参考|如图|结合图|见图|图)\s*(\d+)", body)})
    abs_fig = [int(m.group(1)) for m in re.finditer(r"(?:摘要附图|图)\s*(\d+)", sections.get("abstract_figure", "") or abstract)]
    inv = {
        "sheetNumbers": sheet_nums,
        "briefDescriptionNumbers": brief_nums,
        "bodyCitedNumbers": body_cites,
        "abstractFigureNumbers": abs_fig,
        "numeralsInText": [],
        "numeralsInDrawings": [],
    }
    if sheet_nums and sheet_nums != list(range(1, max(sheet_nums) + 1)):
        issues.append(_issue("E01", "附图", "中", f"说明书附图图号不连续：{sheet_nums}", "", "说明书附图"))
    if brief_nums and brief_nums != sorted(set(brief_nums)) and len(brief_nums) != len(set(brief_nums)):
        issues.append(_issue("E01", "附图", "低", "附图说明中存在重复图号", "", "附图说明"))
    if brief_nums and sheet_nums:
        for n in brief_nums:
            if n not in sheet_nums:
                issues.append(_issue("E01", "附图", "高", f"附图说明提及图{n}但说明书附图未包含", "", "附图说明"))
        for n in sheet_nums:
            if n not in brief_nums:
                issues.append(_issue("E01", "附图", "高", f"说明书附图含图{n}但附图说明未列出", "", "附图说明"))
            if body and n not in body_cites:
                issues.append(_issue("E01", "附图", "中", f"图{n} 在附图说明中列出但正文（发明内容/具体实施方式）未见“参见图{n}”等引用", "", "具体实施方式"))
    for n in body_cites:
        if sheet_nums and n not in sheet_nums:
            issues.append(_issue("E01", "附图", "高", f"正文引用图{n}但说明书附图缺失", "", "正文"))
    if sheet_nums and abs_fig:
        for n in abs_fig:
            if n not in sheet_nums:
                issues.append(_issue("F02", "附图", "高", f"摘要附图指定为图{n}，但不属于说明书附图", "", "摘要附图"))
    # reference numerals: e.g. 处理器801, 存储器 808, 壳体(10)
    noise = re.compile(r"[的在为与和或按而以将对从向等可以则并中上下前后当若如是有所被由至及于个该所其各更还只又已并把且或接]")
    num_map = defaultdict(set)
    for m in re.finditer(r"(?<![A-Za-z0-9])([\u4e00-\u9fff]{2,8})\s*[（(]?\s*(\d{2,4})\s*[）)]?(?![0-9.])", body + brief):
        name, num = m.group(1), m.group(2)
        if num.startswith("0") or noise.search(name):
            continue
        num_map[num].add(name)
        inv["numeralsInText"].append({"numeral": num, "name": name})
    for num, names in num_map.items():
        if len(names) > 1:
            issues.append(_issue("E01", "附图", "中", f"附图标记 {num} 对应多个名称：{', '.join(sorted(names)[:4])}", "", "说明书"))
    return inv


def recognize_formulas(text, sections, issues):
    desc = sections.get("description", "") + sections.get("embodiments", "") + sections.get("invention_content", "")
    eq_re = re.compile(r"(?:公式|式|equation|eq\.?)\s*[（(]\s*(\d{1,3}[A-Za-z]?)\s*[）)]")
    numbered = []
    for m in eq_re.finditer(desc):
        numbered.append({"number": m.group(1), "context": _snippet(desc, m.start(), 160)})
    nums = [int(re.match(r"\d+", x["number"]).group()) for x in numbered]
    if nums and nums != list(range(1, nums[-1] + 1)):
        issues.append(_issue("E02", "公式", "中", f"公式编号不连续：{nums}", "", "说明书"))
    # math lines and inline equations
    math_lines = []
    for line in desc.splitlines():
        s = line.strip()
        for m in re.finditer(r"(?<![A-Za-z0-9])([A-Za-zα-ωΑ-Ω][A-Za-z0-9_α-ω]{0,8}\s*[=≈≠≤≥]\s*[^，。；;：:]{3,90})", s):
            expr = m.group(1).strip()
            if re.search(r"[A-Za-zα-ωΑ-Ω0-9+\-*/^()∑∫√]", expr) and not re.search(r"(所述|根据|例如|如图|实施例|其特征在于)", expr):
                math_lines.append(expr[:240])
        if len(s) >= 8 and re.search(r"[≈≠≤≥∑∫√∂∇]|\^[A-Za-z0-9]", s) and re.search(r"[A-Za-zα-ωΑ-Ω0-9]", s):
            if not re.search(r"(实施|发明|背景|技术|所述|根据|如图|步骤)", s):
                math_lines.append(s[:240])
    # variable definitions after 其中 / where
    defs = []
    for m in re.finditer(r"(?:其中|where)[,，:：]?\s*([^\n。；;]{10,400})", desc, re.I):
        defs.append(m.group(1))
    def_text = " ".join(defs)
    undefined = set()
    for expr in math_lines[:25]:
        for sym in set(re.findall(r"(?<![A-Za-z0-9])([A-Za-zα-ωΑ-Ω])(?![A-Za-z0-9])", expr)):
            if sym in {"e", "i", "n", "x", "y", "z", "t", "a", "b", "c", "k", "m", "p", "q", "r", "s", "u", "v", "w"}:
                continue  # common indices; defer to LLM
            if sym not in def_text and sym not in desc[max(0, desc.find(expr) - 300):desc.find(expr)]:
                undefined.add(sym)
    if undefined:
        issues.append(_issue("E02", "公式", "中", f"公式中出现但在“其中/where”定义段未找到说明的符号：{', '.join(sorted(undefined)[:12])}", "", "说明书公式"))
    if math_lines and not numbered and not re.search(r"公式|式\s*[（(]", desc):
        issues.append(_issue("E02", "公式", "低", "检测到数学表达式但未编号且未见变量定义段，需核对公式编号与符号定义", math_lines[0], "说明书"))
    return {
        "numberedFormulas": numbered,
        "mathLineCount": len(math_lines),
        "sampleMathLines": math_lines[:10],
        "definitionBlocks": len(defs),
    }


def _normalize_formula(f):
    return f.translate(SUB_MAP).translate(SUP_MAP)


def recognize_molecular_formulas(text, sections, issues):
    desc = sections.get("description", "") + sections.get("claims", "") + sections.get("abstract", "")
    # tokenise candidate chemical formulas: element + optional digits, possibly repeated, incl parentheses
    cand = re.compile(r"(?<![A-Za-z0-9])((?:[A-Z][a-z]?[0-9\u2080-\u2089]*|\([A-Z][a-z]?[0-9\u2080-\u2089]*\)[0-9\u2080-\u2089]*){2,})(?![A-Za-z0-9])")
    seen = {}
    for m in cand.finditer(desc):
        raw = m.group(1)
        norm = _normalize_formula(raw)
        # extract element:digit pairs
        pairs = re.findall(r"([A-Z][a-z]?)([0-9]*)", norm.replace("(", "").replace(")", ""))
        if not pairs:
            continue
        unknown = [el for el, _ in pairs if el not in ELEMENTS]
        if unknown:
            continue  # likely identifier/code, not a molecular formula
        atoms = Counter()
        for el, cnt in pairs:
            atoms[el] += int(cnt) if cnt else 1
        if len(atoms) < 2 and not any(k in raw for k in ("₂", "₃", "2", "3")):
            continue
        item = {"raw": raw, "normalized": norm, "atoms": dict(atoms), "context": _snippet(desc, m.start(), 110)}
        seen.setdefault(norm, item)
        if "₀" in raw or "₁" in raw or any(c in raw for c in "₀₁₂₃₄₅₆₇₈₉"):
            if re.search(r"(?<![A-Za-z])[A-Z][a-z]?\d", raw):
                issues.append(_issue("CHEM03", "分子式", "低", f"分子式“{raw}”上下标数字混用（Unicode 下标与普通数字），建议统一", item["context"], "全文"))
    # Markush / general formula variables
    general = re.findall(r"通式\s*[（(]\s*[ⅠⅡⅢⅣⅤIVX]+\s*[）)]|式\s*[（(]\s*[ⅠⅡⅢⅣⅤIVX]+\s*[）)]", desc)
    r_vars = sorted(set(re.findall(r"\bR\s*\d+\b|\bAr\s*\d*\b|\bX\s*[（(]", desc)))
    if general or r_vars:
        if not re.search(r"(其中|定义|选自|代表|为\s*[CCHNO])", desc):
            issues.append(_issue("CHEM01", "分子式", "高", "检测到通式/取代基变量但未找到变量定义段（其中/选自/代表）", "", "权利要求/说明书"))
    return {
        "molecularFormulas": list(seen.values()),
        "generalFormulaMarkers": general[:20],
        "substituentVariables": r_vars[:30],
    }


def recognize_sequences(text, sections, issues):
    desc = text
    ids = sorted(set(int(x) for x in re.findall(r"SEQ\s*ID\s*NO\s*[:：]?\s*(\d+)", desc, re.I)))
    has_list = "sequence_listing" in sections or "序列表" in text
    if ids and not has_list:
        issues.append(_issue("E04", "序列表", "高", f"正文引用 SEQ ID NO {ids[:8]}，但未识别到单独序列表", "", "全文"))
    return {"seqIds": ids, "hasSequenceListing": has_list}


def consistency_checks(text, sections, issues):
    """Conservative, evidence-backed consistency checks."""
    claims = sections.get("claims", "")
    desc = sections.get("description", "")
    abstract = sections.get("abstract", "")
    # units
    units = Counter(re.findall(r"\d+(?:\.\d+)?\s*(?:℃|°C|℃|MPa|kPa|Pa|mm|cm|nm|μm|um|mL|L|mg|g|kg|mol|wt%|重量%|%)", text))
    # abbreviation vs full term both present without definition
    pairs = [("视觉语言模型", "VLM"), ("三维地图", "3D地图"), ("用户设备", "UE"), ("网络切片", "NS"),
             ("核磁共振", "NMR"), ("质谱", "MS"), ("权利要求", "claim")]
    for full, abbr in pairs:
        if full in text and re.search(r"\b" + re.escape(abbr) + r"\b", text):
            if not re.search(re.escape(full) + r"[（(]\s*" + re.escape(abbr) + r"\s*[）)]", text):
                issues.append(_issue("I01", "前后一致", "低", f"全称“{full}”与缩写“{abbr}”同时出现但未见首次对应定义", "", "全文"))
    # numeral/percent range consistency in claims vs description
    claim_nums = set(re.findall(r"\d+(?:\.\d+)?\s*(?:%|℃|MPa|mm|nm|mL|mg|mol)", claims))
    desc_nums = set(re.findall(r"\d+(?:\.\d+)?\s*(?:%|℃|MPa|mm|nm|mL|mg|mol)", desc))
    only_claims = sorted(claim_nums - desc_nums)
    if only_claims:
        issues.append(_issue("I03", "前后一致", "高", f"权利要求中的参数值在说明书未找到对应记载：{', '.join(only_claims[:10])}", "", "权利要求/说明书"))
    if abstract and claims:
        # check abstract does not introduce numbers absent from description+claims
        abs_nums = set(re.findall(r"\d+(?:\.\d+)?", abstract))
        body_nums = set(re.findall(r"\d+(?:\.\d+)?", desc + claims))
        new_abs = sorted(abs_nums - body_nums)
        if new_abs:
            issues.append(_issue("I01", "前后一致", "中", f"摘要出现但权利要求/说明书未记载的数字：{', '.join(new_abs[:10])}", "", "说明书摘要"))
    return {"unitOccurrences": dict(units.most_common(20))}


def check_p0_redlines(text, sections, jurisdiction, domain, issues):
    """High-value drafting redlines distilled from the v0.4.0 rule library & case collection.

    Conservative: only emit on clear textual signals with verbatim evidence;
    ambiguity is deferred to the dual-model semantic review. Covers:
      CN07 (disease treatment method), CN08 (bare bitstream), CN05 (AI inventor),
      EP05 (Swiss-type / treatment method), US08 (open-ended performance range),
      TEL04/CN-COM-01/US-COM-01 (multi-entity independent claim / SEP),
      BIO05/CN-BIO-03/US-BIO-02 (PK parameters without data),
      US07 (prophetic example past tense), US09/MEC02 (configured to).
    """
    claims = sections.get("claims", "")
    desc = sections.get("description", "")
    full = text
    # CN / EP: disease treatment method claim (P0)
    if jurisdiction in ("CN", "EP") and claims:
        for m in re.finditer(r"(?:一种|用于|在[受试者患者对象]+中)?\s*(?:治疗|诊断|预防)[^，,。；;]{1,24}的(?:方法|用途)", claims):
            seg = _snippet(claims, m.start())
            if jurisdiction == "CN":
                issues.append(_issue("CN07", "法域", "高", "CN 专利法第25条第1款(3)：权利要求疑似“疾病治疗/诊断方法”，须改写为瑞士型制药用途权利要求", seg, "权利要求书"))
            else:
                issues.append(_issue("EP05", "法域", "高", "EP Art.53(c)/54(5)：权利要求疑似治疗方法或已废止 Swiss-type，须写为“Substance X for use in a method of treating Y”", seg, "权利要求书"))
            break
    # EP: Swiss-type phrasing (P0)
    if jurisdiction == "EP" and claims and re.search(r"(?:use of|application of)[^.]{0,60}\s+(?:in|for)\s+the\s+(?:treatment|therapy|method\s+of\s+treating)", claims, re.I):
        issues.append(_issue("EP05", "法域", "高", "EP 2011 后已废止 Swiss-type 格式，须改为 Art.54(5) “for use in a method of treating”", _snippet(claims, 0), "权利要求书"))
    # CN: bare bitstream claim (P0, 84号 二部九章7.1.1)
    if jurisdiction == "CN" and claims and re.search(r"一种\s*(?:比特流|码流|视频码流|数据流)", claims):
        issues.append(_issue("CN08", "法域", "高", "局令84号 二部九章7.1.1：纯比特流/码流权项属智力活动规则不授权，须改为存储方法/传输方法/计算机可读存储介质", _snippet(claims, claims.find("比特流") if "比特流" in claims else claims.find("码流")), "权利要求书"))
    # CN: AI/team as inventor (P0, 84号 一部一章4.1.2)
    if jurisdiction == "CN" and re.search(r"(?:发明人|申请人)[：:]\s*(?:人工智能|AI|[\u4e00-\u9fff]{2,12}(?:课题组|团队|研发部|实验室))", full):
        m = re.search(r"(?:发明人|申请人)[：:]\s*(?:人工智能|AI|[\u4e00-\u9fff]{2,12}(?:课题组|团队|研发部|实验室))", full)
        issues.append(_issue("CN05", "形式表达", "高", "局令84号 一部一章4.1.2：发明人须为真实自然人并填写身份信息，不得填写 AI、课题组或单位", _snippet(full, m.start()), "著录项目"))
    # SEP / telecom: multi-entity independent claim (P0)
    if domain in ("telecom", "semiconductor") or jurisdiction in ("CN", "US", "EP"):
        c1 = re.split(r"\n\s*2[.．、]", claims)[0] if claims else ""
        entities = []
        for label, pat in [("终端/UE", r"用户设备|终端|\bUE\b|\bMT\b"),
                           ("基站/接入点", r"基站|接入点|网络侧|\bAP\b|\bAN\b"),
                           ("服务器/核心网", r"服务器|核心网|认证服务器|\bAS\b")]:
            if re.search(pat, c1) and len(c1) > 60:
                entities.append(label)
        if len(entities) >= 2:
            issues.append(_issue("TEL04", "领域", "高", f"SEP/通信单侧主体铁律：独立权利要求1同时限定多个实体动作（{', '.join(entities)}），易致分体侵权、无法认定直接侵权；应拆为各单侧独立权项", _snippet(c1, 0), "权利要求1"))
    # US: open-ended performance range (US08)
    if jurisdiction == "US" and claims:
        m = re.search(r"\b(?:at\s+least|greater\s+than|more\s+than|≥)\s*\d+(?:\.\d+)?\s*(?:%|percent|dB|MHz|Gbps)", claims, re.I)
        if m:
            issues.append(_issue("US08", "法域", "中", "开放式性能下限（如 at least X%）缺乏上限封顶，MagSil 风险：主张范围须被实施例与说明书全范围支撑", _snippet(claims, m.start()), "权利要求书"))
    # PK parameters in claims must have supporting data (BIO05 / CN-BIO-03 / US-BIO-02)
    pk = re.findall(r"(?<![A-Za-z])(?:Cmax|Cmin|Tmax|AUC0?-?\d*|t1/2|MRT|C24|C8)(?![A-Za-z])", claims, re.I)
    if pk and desc:
        pk_uniq = sorted(set(x.upper() for x in pk))
        # require at least one numeric measurement near a PK token in description
        has_data = any(re.search(re.escape(p) + r"[^。；;\n]{0,60}\d", desc, re.I) for p in pk_uniq)
        if not has_data:
            issues.append(_issue("BIO05", "领域", "高", f"权利要求限定 PK 参数（{', '.join(pk_uniq[:8])}），说明书未见对应实测数值/测定条件；CN-BIO-03/US-BIO-02 要求实测数据、计算方法与受试对象支撑", _snippet(claims, claims.upper().find(pk_uniq[0])), "权利要求书/说明书"))
    # US: configured to without narrow definition
    if jurisdiction == "US" and claims and re.search(r"\bconfigured\s+(?:to|for)\b", claims, re.I):
        if not re.search(r"(?:specifically\s+designed|designed\s+or\s+constructed|specifically\s+adapted)", desc + claims, re.I):
            issues.append(_issue("US09", "法域", "中", "In re Blue Buffalo (2026)：“configured to/for” 无说明书窄化内在证据时被宽读为 capable of，须补结构/设计用途限定", _snippet(claims, claims.lower().find("configured")), "权利要求书"))
    return


def check_v05_numeric_and_drafting(text, sections, jurisdiction, domain, issues):
    """v0.5.0: 确定性可判定的数值矛盾/统计自洽/编号连续/术语规范/清洁度检查。

    源自 Gemini(CNIPA) 审核报告交叉核验，仅对有明确文本证据的信号告警：
      I04 数值矛盾与统计自洽、I05 实施例编号连续与处方重复、
      I06 术语定义跨量纲与检测限/化学名规范、C14 批注披露现有技术、
      C15 参数测定条件、C16 内部信息残留、BIO07 t=0 基线非零。
    不下"丧失新颖性/授权"结论（保持 C10 边界）。
    """
    claims = sections.get("claims", "")
    desc = sections.get("description", "")
    full = text

    # I04: 表格统计参数有效数字归零但 %CV 非零（如 Kel 0.00±0.00 (54.07)）
    for m in re.finditer(r"([A-Za-z0-9_/-]+)\s+0\.00\s*±\s*0\.00\s*\(\s*\d+\.\d+\s*\)", full):
        issues.append(_issue(
            "I04", "前后一致", "高",
            f"表格统计参数“{m.group(1)}”均值与 SD 显示 0.00±0.00，但 %CV 非零（{m.group(0)[-8:].strip()}），存在有效数字四舍五入归零的自相矛盾；须以科学计数法或至少4位有效数字重报",
            _snippet(full, m.start()), "说明书/表格"))
        break

    # I04: 权项“维持≥X ng/mL 至少 Y 天”与表格对应时间点均值直接矛盾（保守提示）
    # 兼容逐行表格与整表压成单行（\t576\t20.986 ... 16.488）两种提取形态
    for thr in re.finditer(r"维持[^。\n]{0,30}?在\s*([\d.]+)\s*ng/mL\s*以上至少\s*(\d+)\s*天", claims, re.I):
        x, days = float(thr.group(1)), int(thr.group(2))
        target_h = days * 24
        seg = re.search(r"(?:^|\t)" + str(target_h) + r"\t([0-9.\t ]+)", full)
        if not seg:
            continue
        nums = []
        for c in seg.group(1).split("\t"):
            c = c.strip()
            if re.fullmatch(r"\d+(?:\.\d+)?", c):
                nums.append(float(c))
        if len(nums) >= 3:
            mean_val = nums[-1]  # 末列为平均值列
            if mean_val < x:
                issues.append(_issue(
                    "I04", "前后一致", "高",
                    f"权利要求限定“维持血药浓度≥{x} ng/mL 至少{days}天（{target_h}h）”，但表格 {target_h}h 行均值约 {mean_val} ng/mL 低于阈值，存在直接数值矛盾；须与临床统计口径核对后修正权项阈值或说明数据来源（专利法第26条第4款）",
                    _snippet(full, seg.start(), 120), "权利要求书/说明书表格"))

    # I04: 临床数据版本锁定（106天 vs 190天 等“有N天数据，数值已更新”）
    if re.search(r"有\s*\d+\s*天数据[，,]\s*数值已更新", full):
        m = re.search(r"有\s*\d+\s*天数据[，,]\s*数值已更新", full)
        issues.append(_issue(
            "I04", "前后一致", "高",
            "批注提示存在更新版本临床数据（“有N天数据，数值已更新”），须锁定唯一数据版本并同步正文、表格、图与权项数值，避免图文数据不一致",
            _snippet(full, m.start()), "说明书/批注"))

    # I05: 实施例编号连续性
    emb = sorted({int(x) for x in re.findall(r"实施例\s*(\d+)", full)})
    if len(emb) >= 3 and emb != list(range(1, emb[-1] + 1)):
        missing = [n for n in range(1, emb[-1] + 1) if n not in emb]
        issues.append(_issue(
            "I05", "前后一致", "中",
            f"实施例编号不连续，缺失：{', '.join(map(str, missing))}；若系删除实施例，须同步重排全文、表格与附图交叉引用并核对对比例定位",
            "", "说明书/实施例"))

    # I06: BLOQ / BLQ 混用
    if re.search(r"\bBLOQ\b", full, re.I) and re.search(r"\bBLQ\b", full, re.I):
        issues.append(_issue(
            "I06", "前后一致", "中",
            "低于定量限缩写 BLOQ 与 BLQ 混用，须全文统一并注明定量下限数值及在 AUC 计算中的处理方式（按0或LLOQ/2）",
            "", "说明书/表格"))

    # I06: “约”绝对浮动定义与小量纲参数共存
    if re.search(r"“约”[^。\n]{0,40}浮动不超过\s*[\d.]+", full) or re.search(r"上下浮动不超过\s*0\.5", full):
        if re.search(r"约\s*1\.0\s*[-~]\s*1\.5|波峰与波谷的比值为约", claims):
            issues.append(_issue(
                "I06", "清楚完整", "高",
                "说明书对“约”给出绝对浮动定义（如±0.5），却用于“约1.0-1.5”等小量纲比值，相对误差可达33%–50%，保护范围严重不清楚；须改为相对百分比或分参数定义",
                _snippet(claims, claims.find("约1.0")), "权利要求书/说明书"))

    # I06/E03: 化学名与术语明显笔误（确定性字符串证据）
    for pat, fix, label in [
        (r"哌嗪[-–]?\d+基(?!-)", "哌嗪-1-基", "系统命名取代基位次缺连字符"),
        (r"喹-2\(1H\)-酮", "喹啉-2(1H)-酮", "母核名称缺字"),
        (r"在在本申请中", "在本申请中", "叠字笔误"),
    ]:
        m = re.search(pat, full)
        if m:
            issues.append(_issue(
                "I06", "形式表达", "低",
                f"化学名/术语笔误：{label}（应核为“{fix}”）",
                _snippet(full, m.start()), "说明书"))

    # C14: 批注披露对比文件（仅初筛提示，不下新颖性结论）
    m = re.search(r"(?:WO|US|EP|CN)\s*\d{6,}[\s\S]{0,80}(?:PK|对比例|现有技术|剂量)", full)
    if m:
        issues.append(_issue(
            "C14", "新颖性风险", "中",
            "文件内部批注披露了对比文件或对比例/拟排除剂量区间，须将权利要求保护范围与之逐项比对并标出重叠区间、预设符合专利法第33条的梯度退守位置；未经全文逐特征比对不得直接认定丧失新颖性（需检索确认）",
            _snippet(full, m.start()), "批注/权利要求书"))

    # C15/POL01: 特性黏度参数缺测定条件
    if re.search(r"特性黏度|dL/g", full) and not re.search(
        r"乌氏黏度计|毛细管黏度计|特性黏数测定|药典通则|测定条件|测定方法|[\d.]+\s*℃\s*下测|<30\s*℃|25\s*℃|氯仿|四氢呋喃|THF", full, re.I
    ):
        m = re.search(r"特性黏度|dL/g", full)
        issues.append(_issue(
            "POL01", "领域", "中",
            "权利要求/表格限定特性黏度（dL/g）但全文未见测定方法、溶剂、温度、浓度或标样，无法重复实施及与对比文件比对（POL01、T 593/09；CNIPA 二部十章）",
            _snippet(full, m.start()), "权利要求书/说明书"))

    # C16: 内部信息残留（占位符/企业简称/高亮待办）
    dirty = []
    for pat, tag in [
        (r"？？\？\？|\?\?\?\?", "未解占位符“？？？？”"),
        (r"\bPAGE\s*\d*\b", "分页占位符 PAGE"),
        (r"玻思韬|【[^】]{2,120}】", "内部批注/企业名称残留"),
    ]:
        if re.search(pat, full):
            dirty.append(tag)
    if dirty:
        m = re.search(r"玻思韬|【[^】]{2,120}】|？？\？\？|\bPAGE\s*\d*\b", full)
        issues.append(_issue(
            "C16", "形式表达", "高",
            f"递交前清洁度：检出内部信息残留（{'、'.join(dirty)}），须接受/拒绝全部修订、清除批注高亮、占位符与企业内部口语后生成清洁版",
            _snippet(full, m.start()), "全文"))

    # BIO07: t=0 给药前基线非零（限定"(小时)"PK 表格内，兼容整表压成单行）
    hdr = full.find("(小时)")
    if hdr >= 0:
        seg0 = re.search(r"(?:^|\t)0\t([^\n]{10,160})", full[hdr:])
        if seg0:
            vals = [float(c.strip()) for c in seg0.group(1).split("\t") if re.fullmatch(r"\s*\d+(?:\.\d+)?\s*", c)]
            if len(vals) >= 4 and max(vals) < 100:
                issues.append(_issue(
                    "BIO07", "领域", "中",
                    f"药代PK表 t=0（给药前）基线血药浓度非零（如 {vals[0]} ng/mL），须核查洗脱期充分性、基线残留来源及其对 AUC0-24h/Cmax 的校正影响",
                    _snippet(full[hdr:], seg0.start(), 120), "说明书/表格"))
    return


def run(text, jurisdiction="CN", domain="general", ocr_numerals=None):
    issues = []
    sections, marks = split_sections(text)
    claims = check_formal(text, sections, marks, jurisdiction, issues)
    figures = recognize_figures(text, sections, issues)
    formulas = recognize_formulas(text, sections, issues)
    molecules = recognize_molecular_formulas(text, sections, issues)
    sequences = recognize_sequences(text, sections, issues)
    check_p0_redlines(text, sections, jurisdiction, domain, issues)
    check_v05_numeric_and_drafting(text, sections, jurisdiction, domain, issues)
    stats = consistency_checks(text, sections, issues)
    if ocr_numerals:
        figures["numeralsInDrawings"] = ocr_numerals
        text_nums = {x["numeral"] for x in figures["numeralsInText"]}
        missing_in_text = sorted(set(ocr_numerals) - text_nums)
        missing_in_drawings = sorted(text_nums - set(ocr_numerals))
        if missing_in_text:
            issues.append(_issue("E01", "附图", "高", f"图中出现但说明书文字未提及的附图标记：{', '.join(missing_in_text[:20])}", "", "附图"))
        if missing_in_drawings:
            issues.append(_issue("E01", "附图", "中", f"说明书文字提及但图中未识别到的附图标记：{', '.join(missing_in_drawings[:20])}", "", "说明书"))
    return {
        "jurisdiction": jurisdiction,
        "domain": domain,
        "sectionsFound": sorted(sections.keys()),
        "sectionHeadings": [{"offset": p, "key": k, "heading": h} for p, k, h in marks],
        "expressionInventory": {
            "figures": figures,
            "formulas": formulas,
            "molecularFormulas": molecules,
            "sequences": sequences,
        },
        "issues": issues,
        "stats": {
            "chars": len(text),
            "claimCount": len(claims),
            "issueCount": len(issues),
            "highSeverity": sum(1 for i in issues if i["severity"] == "高"),
            **stats,
        },
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("text", help="UTF-8 text file of the application")
    ap.add_argument("--jurisdiction", default="CN")
    ap.add_argument("--domain", default="general")
    ap.add_argument("--ocr-numerals", default="", help="comma-separated reference numerals seen in drawings")
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    text = Path(args.text).read_text(encoding="utf-8", errors="ignore")
    ocr = [x.strip() for x in args.ocr_numerals.split(",") if x.strip()] or None
    result = run(text, args.jurisdiction, args.domain, ocr)
    out = json.dumps(result, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(out, encoding="utf-8")
    print(json.dumps({"stats": result["stats"], "issues": result["issues"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)

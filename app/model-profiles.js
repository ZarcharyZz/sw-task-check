'use strict';

// 模型能力画像：按任务类型给出差异化描述与适用场景。
// 维度评级为相对档次(1-5)，结合本机 6GB 显存与 num_ctx=4096 的实际运行条件。
// 说明：图形/公式识别由解析层 OCR 管道(extract_text.py，默认 ocrModel=qwen3.5:9b)完成，
// 审核模型接收抽取后的文本与结构化表达清单，故「图形识别」维度描述的是与 OCR 管道的配合度。

const DIMENSIONS = [
  { key: 'context', label: '上下文与长文本' },
  { key: 'formCheck', label: '形式错误检查' },
  { key: 'semantic', label: '语义理解与判别' },
  { key: 'vision', label: '图形/公式识别配合' },
  { key: 'speed', label: '速度与资源' },
];

// 每个模型在各维度的 { level, text }
const PROFILES = {
  'qwen3:14b': {
    params: '14B', label: 'Qwen3 14B（推荐）', speed: 1,
    dims: {
      context: { level: 4, text: '4096 上下文内长说明书/权项稳定；超长文本按节选+确定性清单分段覆盖' },
      formCheck: { level: 5, text: '编号连续、引用、句号、禁用词、“所述”在先引出等形式项判别最稳' },
      semantic: { level: 5, text: '清楚/支持/公开充分/创造性风险等实质判别与规则遵循能力强' },
      vision: { level: 4, text: '配合 OCR 提取的附图/公式/分子式/序列表清单做一致性核查' },
      speed: { level: 3, text: '本机主力，显存占用适中，速度与准确率平衡' },
    },
  },
  'qwen2.5:14b': {
    params: '14B', label: 'Qwen2.5 14B', speed: 1,
    dims: {
      context: { level: 4, text: '上下文表现与 Qwen3 14B 接近，长文本处理稳定' },
      formCheck: { level: 4, text: '形式错误识别可靠，与 Qwen3 差异化的判断口径适合交叉验证' },
      semantic: { level: 4, text: '语义判别扎实，与 Qwen3 结论分歧时可暴露边界争议点' },
      vision: { level: 3, text: '配合 OCR 结构化清单核查，图形相关结论偏保守' },
      speed: { level: 3, text: '默认交叉复核模型，与 Qwen3 自动错开' },
    },
  },
  'gemma4:12b': {
    params: '12B', label: 'Gemma4 12B', speed: 1.1,
    dims: {
      context: { level: 3, text: '上下文略短，超长申请文件建议优先 14B' },
      formCheck: { level: 3, text: '可覆盖常见形式项，细粒度编号/引用规则不如 14B 严格' },
      semantic: { level: 3, text: '语义理解尚可，适合作为仲裁或轻量复核' },
      vision: { level: 3, text: '配合 OCR 清单核查，复杂图表说明支持一般' },
      speed: { level: 4, text: '体量较轻，显存友好、响应略快' },
    },
  },
  'qwen3.5:9b': {
    params: '9B', label: 'Qwen3.5 9B（最快）', speed: 0.6,
    dims: {
      context: { level: 3, text: '上下文较短，适合短文本/摘要/单项核查' },
      formCheck: { level: 3, text: '可查明显形式问题，复杂权项引用链易漏检' },
      semantic: { level: 3, text: '深度实质判别与法条适用弱于 14B' },
      vision: { level: 5, text: '解析/OCR 默认视觉模型，图片、扫描件、图文混排识别最好' },
      speed: { level: 5, text: '速度最快，解析与亮点抽取默认模型，适合批量与简单任务' },
    },
  },
  'qwen3.5:27b-q4_K_M': {
    params: '27B', label: 'Qwen3.5 27B（本机显存不足·已停用）', speed: 4,
    unsupported: true,
    dims: {
      context: { level: 5, text: '参数量最高，长文本与复杂逻辑承载最强（受 num_ctx 限制）' },
      formCheck: { level: 5, text: '形式项逐条核对最细致，适合高风险递交前终检' },
      semantic: { level: 5, text: '实质审查、创造性/法条论证与证据认定能力最强' },
      vision: { level: 4, text: '配合 OCR 清单核查；视觉识别仍由解析层 9b 承担' },
      speed: { level: 1, text: '17.5GB 量化权重，6GB 显存下需频繁卸载/CPU 回退，加载慢、易超时' },
    },
  },
};

// 按任务类型：重点关注维度 + 类别说明 + 每模型适用场景
const CATEGORY_PROFILES = {
  '申请文件审核': {
    keyDimensions: ['formCheck', 'semantic', 'context', 'vision'],
    note: '本事项先做形式必审（说明书五部分、摘要字数、权项编号/引用/禁用词、附图标记一致），再做实质审查（清楚/支持/公开充分/单一性/新颖性创造性风险），并核对结构化表达清单（附图/公式/分子式/序列）。建议优先 14B：形式逐条核对最稳、实质判别强；仅在追求极限精度且能接受长耗时时选 27B。',
    scenario: {
      'qwen3:14b': '推荐用于绝大多数申请文件：形式必审逐项核对 + 实质审查 + 表达清单一致性，准确率与耗时最均衡。',
      'qwen2.5:14b': '作为交叉复核模型，与 Qwen3 口径互补，暴露形式/实质边界争议。',
      'gemma4:12b': '适合结构较简单、形式项较少的案件做快速复核或冲突仲裁。',
      'qwen3.5:9b': '仅适合短摘要、单项形式预审或批量初筛；完整申请文件实质审查不建议。',
      'qwen3.5:27b-q4_K_M': '适合高风险、复杂权项或向重要局递交前的终检；耗时显著增加，需耐心等待。',
    },
  },
  '翻译审核': {
    keyDimensions: ['semantic', 'context', 'formCheck'],
    note: '本事项按「信达雅」审核：先确保技术含义与保护范围不偏移（信），再核对术语一致、漏译/增译、数值单位与双语段落对应（形式必审），并对照子领域专业词库。建议 14B 保证术语与语义准确；9B 适合短段落或术语快速比对。',
    scenario: {
      'qwen3:14b': '推荐：术语一致性、漏译/增译与权利要求特征逐项对应判别最稳，语义保真度好。',
      'qwen2.5:14b': '交叉复核译文语义与范围是否偏移，适合中英双语对照。',
      'gemma4:12b': '适合短段落通顺性（达/雅）复核，长权利要求书建议 14B。',
      'qwen3.5:9b': '适合快速术语比对、短句漏译初筛；复杂长句保护范围判别不足。',
      'qwen3.5:27b-q4_K_M': '适合法律术语等效、长复杂权利要求的高精度信达雅终审，耗时较长。',
    },
  },
  '通知书答复审核': {
    keyDimensions: ['semantic', 'context', 'formCheck'],
    note: '本事项需结合发文专利局法规，逐项把握通知书认定、对比文件公开内容与特征比对、法条适用、三步法/问题-解决方案、事实理由证据认定及适应该局的表述。语义判别与法条理解是核心，建议 14B；复杂答辩策略可选 27B。',
    scenario: {
      'qwen3:14b': '推荐：三步法、区别特征与法条适用判别稳，能给出贴合发文局的答辩要点。',
      'qwen2.5:14b': '交叉复核对比文件比对与创造性逻辑，暴露论证薄弱点。',
      'gemma4:12b': '适合答复格式、期限、编号等形式项复核或轻量仲裁。',
      'qwen3.5:9b': '适合通知书要素与期限的快速形式核查；实质答辩逻辑建议 14B。',
      'qwen3.5:27b-q4_K_M': '适合多对比文件组合、复杂法条争议的高精度答辩策略推演，耗时较长。',
    },
  },
  '其他': {
    keyDimensions: ['formCheck', 'semantic'],
    note: '通用递交前校验：主体信息一致、期限、缺件、格式签章等形式必审，再核查内容完整与前后一致。默认 14B 即可稳定覆盖。',
    scenario: {
      'qwen3:14b': '推荐：通用形式与实质核查均衡覆盖。',
      'qwen2.5:14b': '交叉复核，口径互补。',
      'gemma4:12b': '轻量复核或仲裁。',
      'qwen3.5:9b': '简单事项快速处理。',
      'qwen3.5:27b-q4_K_M': '仅在高风险复杂事项考虑。',
    },
  },
};

function optionsFor(category, installed, defaultModel, estimateFor) {
  const cp = CATEGORY_PROFILES[category] || CATEGORY_PROFILES['其他'];
  const raw = Object.keys(PROFILES);
  return raw.map((name) => {
    const p = PROFILES[name];
    return {
      name,
      params: p.params,
      label: p.label,
      note: cp.scenario[name] || '',
      scenario: cp.scenario[name] || '',
      speed: p.speed,
      dims: Object.fromEntries(DIMENSIONS.map((d) => [d.key, p.dims[d.key]])),
      installed: installed.size ? installed.has(name) : true,
      isDefault: name === defaultModel,
      estMinutes: estimateFor(name),
    };
  });
}

module.exports = {
  DIMENSIONS,
  PROFILES,
  CATEGORY_PROFILES,
  optionsFor,
};

'use strict';

// 确定性语种识别：基于文字系统（汉字/假名/谚文/拉丁）与特征词，
// 返回与界面语种选框一致的取值：中文 / 英文 / 日文 / 德文 / 法文 / 韩文 / 未知。
const LANGS = ['中文', '英文', '日文', '德文', '法文', '韩文'];

function countScripts(text) {
  const s = String(text || '').slice(0, 20000);
  let han = 0, kana = 0, hangul = 0, latin = 0, cyrillic = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c >= 0x3040 && c <= 0x30ff) kana += 1;           // 平假名 + 片假名
    else if (c >= 0xac00 && c <= 0xd7af || c >= 0x1100 && c <= 0x11ff) hangul += 1;
    else if (c >= 0x4e00 && c <= 0x9fff || c >= 0x3400 && c <= 0x4dbf) han += 1;
    else if (/[A-Za-zÀ-ÿ]/.test(ch)) latin += 1;
    else if (c >= 0x0400 && c <= 0x04ff) cyrillic += 1;
  }
  return { han, kana, hangul, latin, cyrillic, total: han + kana + hangul + latin + cyrillic };
}

function latinLang(text) {
  const s = String(text || '').slice(0, 20000);
  const lower = s.toLowerCase();
  let de = 0, fr = 0, en = 0;
  if (/[äöüß]/i.test(s)) de += 4;
  if (/[éèêàçœùâîôëï]/i.test(s)) fr += 4;
  const deWords = lower.match(/\b(der|die|das|und|ist|für|mit|von|zu|eine?|vorrichtung|verfahren|anspruch|erfindung|wobei|nach)\b/g) || [];
  const frWords = lower.match(/\b(le|la|les|de|du|des|un|une|et|pour|dans|procédé|dispositif|invention|revendication|selon)\b/g) || [];
  const enWords = lower.match(/\b(the|of|and|in|to|a|for|with|claim|method|apparatus|composition|comprising|wherein|invention|said)\b/g) || [];
  de += deWords.length;
  fr += frWords.length;
  en += enWords.length * 0.6; // 英文专利/通用词基线
  if (de >= fr && de >= en && de >= 2) return '德文';
  if (fr >= de && fr >= en && fr >= 2) return '法文';
  return '英文';
}

function detectLanguage(text) {
  const c = countScripts(text);
  if (c.total < 12) return { lang: '未知', script: 'none', confidence: 'low', chars: c.total };
  if (c.kana >= 8) return { lang: '日文', script: 'kana', confidence: 'high', chars: c.total };
  if (c.hangul >= 8) return { lang: '韩文', script: 'hangul', confidence: 'high', chars: c.total };
  if (c.han >= c.latin && c.han >= 12) return { lang: '中文', script: 'han', confidence: 'high', chars: c.total };
  if (c.latin >= 12) {
    const lang = latinLang(text);
    const confidence = (lang === '英文' && c.han < 6) ? 'high' : 'medium';
    return { lang, script: 'latin', confidence, chars: c.total };
  }
  return { lang: '未知', script: 'mixed', confidence: 'low', chars: c.total };
}

// 汇总一组文件的语种：优先明确识别（高置信），取多数；无法判定返回「未知」
function summarizeLanguages(entries) {
  const valid = (entries || []).filter((e) => e && e.lang && e.lang !== '未知');
  if (!valid.length) return { lang: '未知', confidence: 'low', files: entries || [] };
  const score = new Map();
  for (const e of valid) {
    const w = e.confidence === 'high' ? 2 : 1;
    score.set(e.lang, (score.get(e.lang) || 0) + w);
  }
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
  return { lang: ranked[0][0], confidence: ranked[0][1] >= 2 ? 'high' : 'medium', files: entries || [] };
}

module.exports = { LANGS, detectLanguage, summarizeLanguages, countScripts };

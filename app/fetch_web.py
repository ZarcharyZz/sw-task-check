#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""抓取网页/超链接正文，输出 JSON：{title, text, finalUrl, error}。"""
import json
import sys
import re
import requests
from bs4 import BeautifulSoup

MAX_BYTES = 3 * 1024 * 1024
TIMEOUT = 20
HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
}


def main():
    url = sys.argv[1].strip()
    out = {'title': '', 'text': '', 'finalUrl': '', 'error': ''}
    if not re.match(r'^https?://', url, re.I):
        out['error'] = '仅支持 http/https 链接'
        print(json.dumps(out, ensure_ascii=False))
        return
    try:
        r = requests.get(url, headers=HEADERS, timeout=TIMEOUT, stream=True, allow_redirects=True)
        if r.status_code >= 400:
            out['error'] = f'HTTP {r.status_code}'
            print(json.dumps(out, ensure_ascii=False))
            return
        ctype = r.headers.get('Content-Type', '').lower()
        chunks = []
        size = 0
        for chunk in r.iter_content(chunk_size=65536):
            size += len(chunk)
            if size > MAX_BYTES:
                break
            chunks.append(chunk)
        raw = b''.join(chunks)
        out['finalUrl'] = r.url
        if 'pdf' in ctype or raw[:4] == b'%PDF':
            out['error'] = 'PDF 链接请下载文件后以 PDF 方式导入'
            print(json.dumps(out, ensure_ascii=False))
            return
        enc = r.encoding or 'utf-8'
        try:
            html = raw.decode(enc, errors='replace')
        except LookupError:
            html = raw.decode('utf-8', errors='replace')
        soup = BeautifulSoup(html, 'html.parser')
        out['title'] = (soup.title.get_text(' ', strip=True) if soup.title else '')[:200]
        for tag in soup(['script', 'style', 'noscript', 'iframe', 'svg']):
            tag.decompose()
        text = soup.get_text('\n', strip=True)
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        out['text'] = '\n'.join(lines)[:40000]
    except Exception as exc:
        out['error'] = f'{type(exc).__name__}: {str(exc)[:160]}'
    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    main()

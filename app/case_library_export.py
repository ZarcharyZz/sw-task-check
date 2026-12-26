#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""案例集汇总分析 Excel 导出：输入 payload JSON 路径与输出 xlsx 路径。"""
import json
import sys
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

HEAD_FILL = PatternFill('solid', fgColor='1F4E79')
HEAD_FONT = Font(color='FFFFFF', bold=True, size=11)
TITLE_FONT = Font(bold=True, size=14, color='1F4E79')
THIN = Side(style='thin', color='D9E2F3')
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
WRAP = Alignment(wrap_text=True, vertical='top')


def style_header(ws, row=1):
    for cell in ws[row]:
        cell.fill = HEAD_FILL
        cell.font = HEAD_FONT
        cell.alignment = Alignment(vertical='center', horizontal='center')
        cell.border = BORDER


def write_dim(ws, title, rows, col1='维度', col2='数量'):
    ws.append([title])
    ws.cell(ws.max_row, 1).font = TITLE_FONT
    ws.append([col1, col2])
    style_header(ws, ws.max_row)
    for r in rows or []:
        ws.append([r.get('label', ''), r.get('count', 0)])
    ws.append([])
    ws.column_dimensions['A'].width = 32
    ws.column_dimensions['B'].width = 14


def main():
    payload_path, out_path = sys.argv[1], sys.argv[2]
    with open(payload_path, encoding='utf-8') as f:
        d = json.load(f)
    stats = d.get('stats', {})
    filt = d.get('filter', {})
    meta = d.get('meta', {})
    items = stats.get('filtered', [])

    wb = Workbook()
    # Sheet 1: 概览
    ws = wb.active
    ws.title = '汇总概览'
    ws.append(['案例集汇总与分析报告'])
    ws.cell(1, 1).font = Font(bold=True, size=16, color='1F4E79')
    ws.append([])
    info = [
        ('统计范围', filt.get('month') or (f"{filt.get('from') or '不限'} ~ {filt.get('to') or '不限'}")),
        ('事项', filt.get('workType') if filt.get('workType') not in (None, '', 'all') else '全部事项'),
        ('国别', filt.get('jurisdiction') if filt.get('jurisdiction') not in (None, '', 'all') else '全部国别'),
        ('阶段', filt.get('stage') if filt.get('stage') not in (None, '', 'all') else '全部阶段'),
        ('生成时间', meta.get('generatedAt', '')),
        ('导出人', f"{meta.get('exporterName', '')} ({meta.get('exporterUsername', '')})"),
        ('案例总数', stats.get('total', 0)),
        ('外部导入', stats.get('bySource', {}).get('import', 0)),
        ('审核并入', stats.get('bySource', {}).get('review', 0)),
        ('亮点条目', stats.get('highlightTotal', 0)),
    ]
    for k, v in info:
        ws.append([k, v])
    ws.column_dimensions['A'].width = 20
    ws.column_dimensions['B'].width = 46

    # Sheet 2: 多维统计
    ws2 = wb.create_sheet('多维统计')
    dims = [
        ('按事项类型', stats.get('byWorkType')),
        ('按国别/专利局', stats.get('byJurisdiction')),
        ('按阶段', stats.get('byStage')),
        ('按语种', stats.get('byLanguage')),
        ('按错误类型', stats.get('byErrorType')),
        ('按技术领域', stats.get('byDomain')),
        ('按月趋势', stats.get('byMonth')),
    ]
    for title, rows in dims:
        write_dim(ws2, title, rows)

    # Sheet 3: 案例明细
    ws3 = wb.create_sheet('案例明细')
    headers = ['日期', '案号', '标题', '事项', '国别', '阶段', '语种', '错误类型', '技术领域', '来源', '摘要', '来源文件/链接']
    ws3.append(headers)
    style_header(ws3)
    for it in items:
        c = it.get('classification') or {}
        ws3.append([
            str(it.get('createdAt', ''))[:10],
            it.get('caseNo', ''),
            it.get('title', ''),
            c.get('workType', ''),
            c.get('jurisdiction', ''),
            c.get('stage', ''),
            '/'.join(c.get('languages') or []),
            '、'.join(c.get('errorTypes') or []),
            c.get('domain', ''),
            '审核并入' if it.get('source') == 'review' else '外部导入',
            str(it.get('summary', ''))[:300],
            it.get('url') or it.get('sourceLabel', ''),
        ])
    widths = [12, 18, 34, 10, 10, 14, 14, 24, 14, 10, 44, 36]
    for i, w in enumerate(widths, 1):
        ws3.column_dimensions[get_column_letter(i)].width = w
    for row in ws3.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = WRAP
            cell.border = BORDER
    ws3.freeze_panes = 'A2'

    # Sheet 4: 亮点清单
    ws4 = wb.create_sheet('亮点清单')
    ws4.append(['日期', '案号', '标题', '亮点类型', '亮点内容'])
    style_header(ws4)
    for it in items:
        for h in (it.get('highlights') or []):
            ws4.append([
                str(it.get('createdAt', ''))[:10],
                it.get('caseNo', ''),
                it.get('title', ''),
                h.get('type', ''),
                h.get('text', ''),
            ])
    for i, w in enumerate([12, 18, 34, 14, 80], 1):
        ws4.column_dimensions[get_column_letter(i)].width = w
    for row in ws4.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = WRAP
            cell.border = BORDER
    ws4.freeze_panes = 'A2'

    wb.save(out_path)
    print('OK', out_path)


if __name__ == '__main__':
    main()

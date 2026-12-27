# -*- coding: utf-8 -*-
"""
生成"一键下载全部案例"的两个全量文件：
  - 全部指导性案例.md   （带封面说明 + 目录 + 全文）
  - 全部指导性案例.pdf  （带封面 + 目录 + 页码）

依赖：pip3 install weasyprint
字体：自动使用系统 Noto Sans CJK SC；若无则回退。
"""
import json, os, re, html, time
from weasyprint import HTML, CSS

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)
DATA = os.path.join(ROOT, 'data')
OUT = os.path.join(ROOT, 'downloads')
os.makedirs(OUT, exist_ok=True)

meta = json.loads(open(os.path.join(DATA, 'cases-meta.js'), encoding='utf-8').read().replace('window.CASE_META=', '', 1).rstrip(';'))
full = json.loads(open(os.path.join(DATA, 'cases-full.js'), encoding='utf-8').read().replace('window.CASE_FULL=', '', 1).rstrip(';'))
updated = '2026-12-11'
idx_path = os.path.join(ROOT, 'index.html')
if os.path.exists(idx_path):
    m = re.search(r"window.__UPDATE_DATE__='([^']+)'", open(idx_path, encoding='utf-8').read())
    if m: updated = m.group(1)

court = [x for x in meta if x['org'] == '最高法']
jcy = [x for x in meta if x['org'] == '最高检']


def eff(x):
    return '不再参照' if x.get('status') and '不再' in x['status'] else '有效'


# 去掉正文小节末尾残留的"--- 原文：URL"（官方原文统一在每篇页脚显示一次）
import re as _re
_ORI = _re.compile(r'\s*---\s*原文：\s*https?://\S+\s*$')
def secs_of(x):
    out = {}
    for k, v in full.get(x['id'], {}).items():
        if isinstance(v, str):
            v = _ORI.sub('', v).rstrip()
        if v:
            out[k] = v
    return out


# ==================== Markdown ====================
def build_md():
    L = []
    L.append('# 指导性案例汇编（最高人民法院 + 最高人民检察院）\n')
    L.append('> **封面**\n')
    L.append(f'> 数据更新：{updated}\n')
    L.append(f'> 收录：共 {len(meta)} 篇 —— 最高法指导案例 {len(court)} 篇（1–{max(x["no"] for x in court)} 号），最高检检例 {len(jcy)} 篇（1–{max(x["no"] for x in jcy)} 号）\n')
    L.append('> 效力说明：每篇均标注效力状态（有效 / 不再参照）。标注"不再参照"的案例已被最高人民法院通知不再参照适用，引用时请留意。\n')
    L.append('> 来源：最高人民法院官网、最高人民检察院官网（每篇附官方原文链接）\n\n')
    L.append('---\n\n## 目录\n')
    for title, arr in [('一、最高人民法院指导性案例', court), ('二、最高人民检察院指导性案例（检例）', jcy)]:
        L.append(f'\n### {title}\n')
        for x in arr:
            L.append(f'- {x["label"]}　{x["title"]}' + ('　【不再参照】' if eff(x) == '不再参照' else '') + '\n')
    L.append('\n---\n')
    for title, arr in [('最高人民法院指导性案例', court), ('最高人民检察院指导性案例（检例）', jcy)]:
        L.append(f'\n# {title}\n')
        for x in arr:
            secs = secs_of(x)
            L.append(f'\n## {x["label"]}：{x["title"]}\n')
            L.append(f'**效力状态：{eff(x)}**　|　{x["org"]}　|　{x.get("batch", "")}　|　{x.get("date", "")}\n\n')
            if x.get('kw'):
                L.append(f'**关键词**：{x["kw"]}\n\n')
            order = ['关键词', '裁判要点', '要旨', '基本案情', '检察机关履职过程', '检察履职情况',
                     '诉讼过程', '裁判结果', '监督结果', '处理结果', '裁判理由', '指导意义',
                     '警示与指导意义', '相关法条']
            done = set()
            for k in order:
                if k in secs and secs[k] and k not in done:
                    L.append(f'### {k}\n\n{secs[k]}\n\n')
                    done.add(k)
            for k in secs:
                if k not in done and secs[k]:
                    L.append(f'### {k}\n\n{secs[k]}\n\n')
            if x.get('src'):
                L.append(f'官方原文：{x["src"]}\n')
    path = os.path.join(OUT, '全部指导性案例.md')
    open(path, 'w', encoding='utf-8').write('\n'.join(L))
    print(f'  Markdown: {path} ({os.path.getsize(path)//1024} KB)')
    return path


# ==================== PDF ====================
CSS_TEXT = '''
@font-face { font-family: 'CJK'; src: local('Noto Sans CJK SC'); }
* { font-family: 'CJK','Noto Sans CJK SC','PingFang SC','Microsoft YaHei',sans-serif; }
@page { size: A4; margin: 16mm 15mm 16mm 15mm;
  @bottom-center { content: counter(page); font-size: 9pt; color:#888; }
  @bottom-right { content: "指导性案例汇编"; font-size: 8pt; color:#aaa; }
}
@page cover { margin:0; @bottom-center{content:none;} @bottom-right{content:none;} }
.cover { page: cover; height: 297mm; box-sizing:border-box; padding:45mm 22mm;
  background:linear-gradient(160deg,#8b1a1a,#5c0f0f); color:#fff; }
.cover .mark{font-size:15pt;letter-spacing:6px;opacity:.8;border:2px solid rgba(255,255,255,.6);
  width:60px;height:60px;display:flex;align-items:center;justify-content:center;border-radius:50%;margin-bottom:40px}
.cover h1{font-size:34pt;line-height:1.35;margin:0 0 18px;font-weight:800;text-align:center}
.cover .sub{font-size:16pt;opacity:.9;margin-bottom:50px;text-align:center}
.cover .stats{font-size:12pt;line-height:2;opacity:.9;text-align:center}
.cover .foot{position:absolute;bottom:35mm;left:0;right:0;text-align:center;font-size:10pt;opacity:.7}
.toc { page-break-after: always; }
.toc h2{color:#8b1a1a;border-bottom:2px solid #8b1a1a;padding-bottom:8px}
.toc h3{color:#333;margin-top:16px;font-size:12pt}
.toc .it{font-size:9pt;line-height:1.65;color:#444;display:flex;justify-content:space-between;border-bottom:1px dotted #ddd;padding:1.5px 0}
.toc .off{color:#b91c1c;font-weight:700}
.sec-title{font-size:16pt;color:#fff;background:#8b1a1a;padding:8px 14px;margin:24px 0 16px;
  break-after:avoid;page-break-after:avoid}
.case{margin-bottom:16px;break-inside:auto;orphans:2;widows:2}
.case .chd{background:#fbf1f1;border-left:4px solid #8b1a1a;padding:8px 12px;margin:0 0 8px;
  break-inside:avoid;page-break-inside:avoid;break-after:avoid;page-break-after:avoid}
.case.jcy .chd{background:#fbf5e8;border-left-color:#b8912f}
.case .no{display:inline-block;background:#8b1a1a;color:#fff;font-size:9pt;font-weight:700;padding:2px 10px;border-radius:4px}
.case.jcy .no{background:#b8912f}
.case .eff{font-size:8.5pt;font-weight:700;padding:1px 8px;border-radius:3px;background:#dcfce7;color:#166534;margin-left:6px}
.case .eff.off{background:#fee2e2;color:#b91c1c}
.case h3{font-size:14pt;margin:8px 0 2px;color:#14171b;line-height:1.5;text-align:center;font-weight:800;
  break-after:avoid;page-break-after:avoid}
.case .meta{font-size:8.5pt;color:#888;margin:4px 0;text-align:center}
.case h4{font-size:10.5pt;color:#8b1a1a;margin:11px 0 3px;break-after:avoid;page-break-after:avoid}
.case.jcy h4{color:#8a5a12}
.case p{font-size:9.5pt;line-height:1.7;color:#333;margin:0 0 5px;text-align:justify;orphans:2;widows:2}
.case .src{font-size:8pt;color:#999;word-break:break-all;margin-top:4px;
  break-before:avoid;page-break-before:avoid}
.case .kw{font-size:9pt;color:#555}
'''



def build_pdf():
    print(f'  正在排版 PDF（{len(meta)} 篇，可能需 1–3 分钟）…')
    parts = []
    parts.append(f'''<section class="cover">
      <div class="mark">法</div>
      <h1>指导性案例汇编</h1>
      <div class="sub">最高人民法院 · 最高人民检察院</div>
      <div class="stats">
        共收录 {len(meta)} 篇<br>
        最高人民法院指导性案例 {len(court)} 篇（1–{max(x["no"] for x in court)} 号）<br>
        最高人民检察院检例 {len(jcy)} 篇（1–{max(x["no"] for x in jcy)} 号）<br>
        数据更新：{updated}
      </div>
      <div class="foot">每篇均标注效力状态 · 附官方原文链接</div>
    </section>''')
    # 目录
    toc = ['<section class="toc"><h2>目录</h2>']
    for t, arr in [('最高人民法院指导性案例', court), ('最高人民检察院指导性案例（检例）', jcy)]:
        toc.append(f'<h3>{t}（{len(arr)} 篇）</h3>')
        for x in arr:
            off = eff(x) == '不再参照'
            toc.append(f'<div class="it"><span>{html.escape(x["label"])}　{html.escape(x["title"])}</span>' +
                       ('<span class="off">不再参照</span>' if off else '') + '</div>')
    toc.append('</section>')
    parts.append(''.join(toc))
    # 正文
    for t, arr in [('最高人民法院指导性案例', court), ('最高人民检察院指导性案例（检例）', jcy)]:
        parts.append(f'<div class="sec-title">{t}</div>')
        for x in arr:
            jcls = ' jcy' if x['org'] == '最高检' else ''
            off = eff(x) == '不再参照'
            h = f'<article class="case{jcls}">'
            # 头部块：编号 + 效力 + 居中标题 + 元信息，整体不分页
            h += '<div class="chd">'
            h += f'<span class="no">{html.escape(x["label"])}</span>'
            h += f'<span class="eff{" off" if off else ""}">{"⚠ 不再参照" if off else "✓ 有效"}</span>'
            h += f'<h3>{html.escape(x["title"])}</h3>'
            metabits = [x['org'], x.get('batch', ''), x.get('date', '')]
            h += '<div class="meta">' + '　'.join(html.escape(bb) for bb in metabits if bb) + '</div>'
            h += '</div>'
            secs = secs_of(x)
            if x.get('kw'):
                h += f'<p class="kw"><b>关键词：</b>{html.escape(x["kw"])}</p>'
            order = ['关键词', '裁判要点', '要旨', '基本案情', '检察机关履职过程', '检察履职情况',
                     '诉讼过程', '裁判结果', '监督结果', '处理结果', '裁判理由', '指导意义',
                     '警示与指导意义', '相关法条']
            done = set()
            for k in order:
                if k in secs and secs[k] and k not in done:
                    txt = html.escape(secs[k]).replace('\n', '<br>')
                    h += f'<h4>{html.escape(k)}</h4><p>{txt}</p>'
                    done.add(k)
            for k in secs:
                if k not in done and secs[k]:
                    txt = html.escape(secs[k]).replace('\n', '<br>')
                    h += f'<h4>{html.escape(k)}</h4><p>{txt}</p>'
            # 官方原文：短锚文本 + 完整 URL 同行小字，不因长 URL 单独成页
            if x.get('src'):
                url = html.escape(x['src'])
                h += f'<p class="src">官方原文：<a href="{url}">点击查看</a>　{url}</p>'
            h += '</article>'
            parts.append(h)
    doc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' + ''.join(parts) + '</body></html>'
    path = os.path.join(OUT, '全部指导性案例.pdf')
    HTML(string=doc).write_pdf(path, stylesheets=[CSS(string=CSS_TEXT)])
    print(f'  PDF: {path} ({os.path.getsize(path)//1024} KB)')
    return path


if __name__ == '__main__':
    print('=' * 50)
    print('生成全量下载文件（带封面、目录、页码）')
    print('=' * 50)
    build_md()
    build_pdf()
    print('完成。')

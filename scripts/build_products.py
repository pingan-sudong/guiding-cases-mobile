# -*- coding: utf-8 -*-
"""
指导性案例库 · 离线成品生成脚本（build_products.py）

作用：把 data/ 下的结构化数据一次性排版成"可直接下载"的成品文件，
      前端不再需要现场生成 PDF（原先 551 篇要 700MB、必然卡死）。

输出（默认 ./exports/）：
  最高人民法院指导性案例全册.pdf / .docx / .md
  最高人民检察院指导性案例全册.pdf / .docx / .md
  全部指导性案例.pdf / .docx / .md

排版依据《党政机关公文格式》GB/T 9704-2012：
  A4；上 37mm / 下 35mm / 左 28mm / 右 26mm；
  标题 方正小标宋 二号(22pt) 居中；
  正文 仿宋_GB2312 三号(16pt)，固定行距 28pt，首行缩进 2 字符；
  一级小标题 黑体三号；页码 四号宋体居中。

五项排版修复：
  1) 标题不落末页 —— 标题块 break-after:avoid + orphans/widows 2
  2) 无空页       —— 不使用强制分页符，靠 break-before 控制
  3) 网址不独占页 —— 长 URL 与上一段捆绑（break-before:avoid）+ word-break
  4) 行距段距     —— 统一定值，不随字号漂移
  5) 中英混排     —— text-align:justify + 西文不断词
  商标图样        —— 〔商标图样N〕按 case-images.js 原位插图并限宽

用法：
  python3 scripts/build_products.py                 # 全部机构 + 全部格式
  python3 scripts/build_products.py --org 最高检
  python3 scripts/build_products.py --fmt pdf,md
"""
import argparse
import base64
import io
import json
import os
import re
import sys
import time

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)
DATA = os.path.join(ROOT, 'data')
OUT = os.path.join(ROOT, 'exports')

# ---------------------------------------------------------------- 数据读取

def _load_js_json(path, *prefixes):
    """读取 window.X = {...} 形式的 js，也兼容裸 JSON（缺前缀的半成品）。"""
    if not os.path.exists(path):
        return None
    raw = open(path, encoding='utf-8').read().strip()
    raw = re.sub(r'^\s*/\*.*?\*/', '', raw, flags=re.S).strip()   # 去掉文件头注释
    for p in prefixes:
        raw = re.sub(r'^\s*window\.' + p + r'\s*=\s*', '', raw)
    raw = raw.rstrip(';').strip()
    return json.loads(raw)


def load_all():
    meta = _load_js_json(os.path.join(DATA, 'cases-meta.js'), 'CASE_META', 'CASES_META')
    full = _load_js_json(os.path.join(DATA, 'cases-full.js'), 'CASE_FULL', 'CASES_FULL')
    images = _load_js_json(os.path.join(ROOT, 'case-images.js'), 'CASE_IMAGE_MAP') or {}
    if meta is None or full is None:
        sys.exit('缺少 data/cases-meta.js 或 data/cases-full.js')
    return meta, full, images


# 正文字段的标准顺序（检察院与法院字段不同，按存在与否取用）
SECTION_ORDER = [
    '关键词', '裁判要点', '要旨', '基本案情', '检察机关履职过程', '检察履职情况',
    '诉讼过程', '裁判结果', '监督结果', '处理结果', '裁判理由', '指导意义',
    '警示与指导意义', '相关法条',
]

_ORIGIN_TAIL = re.compile(r'\s*---\s*原文：\s*https?://\S+\s*$')
_PLACEHOLDER = re.compile(r'〔商标图样\s*(\d+)\s*〕')


def sections_of(case_id, full):
    """把 cases-full 的字典还原成有序的 (字段, 正文) 列表。"""
    d = full.get(case_id) or {}
    out, done = [], set()
    for k in SECTION_ORDER:
        if k in d and d[k]:
            out.append((k, _ORIGIN_TAIL.sub('', str(d[k])).rstrip()))
            done.add(k)
    for k, v in d.items():
        if k not in done and v:
            out.append((k, _ORIGIN_TAIL.sub('', str(v)).rstrip()))
    return out


def case_image_groups(images, case_id):
    """把一个案例的图片组按原段落索引顺序拉平，与正文占位符出现顺序一一对应。"""
    per = images.get(case_id) or {}
    out = []
    for k in sorted(per.keys(), key=lambda x: int(x) if str(x).isdigit() else 0):
        for grp in per[k]:
            out.append(grp if isinstance(grp, list) else [grp])
    return out


def iter_cases(meta, org=None):
    arr = [x for x in meta if org in (None, 'all') or x.get('org') == org]
    court = [x for x in arr if x.get('org') == '最高法']
    jcy = [x for x in arr if x.get('org') == '最高检']
    court.sort(key=lambda x: x.get('no') or 0)
    jcy.sort(key=lambda x: x.get('no') or 0)
    return court, jcy


def eff_label(x):
    return '不再参照' if x.get('status') and '不再' in x['status'] else '有效'


# ---------------------------------------------------------------- Markdown

def build_md(court, jcy, full, images, org_name, path):
    total = len(court) + len(jcy)
    L = ['# %s\n' % org_name, '']
    L.append('> 数据更新：%s　|　共 %d 篇（最高法 %d 篇 / 最高检 %d 篇）\n'
             % (time.strftime('%Y-%m-%d'), total, len(court), len(jcy)))
    L.append('> 来源：最高人民法院、最高人民检察院官网公开案例（每篇附官方原文链接）\n')
    L.append('\n---\n\n## 目录\n')
    for title, arr in (('最高人民法院指导性案例', court), ('最高人民检察院指导性案例', jcy)):
        if not arr:
            continue
        L.append('\n### %s（%d 篇）\n' % (title, len(arr)))
        for x in arr:
            L.append('- %s　%s\n' % (x['label'], x['title']))
    L.append('\n---\n')

    for title, arr in (('最高人民法院指导性案例', court), ('最高人民检察院指导性案例（检例）', jcy)):
        if not arr:
            continue
        L.append('\n# %s\n' % title)
        for x in arr:
            L.append('\n## %s　%s\n' % (x['label'], x['title']))
            L.append('**效力状态：%s**　|　%s　|　%s　|　%s\n\n'
                     % (eff_label(x), x.get('org', ''), x.get('batch', ''), x.get('date', '')))
            if x.get('kw'):
                L.append('**关键词**：%s\n\n' % x['kw'])
            for i, (key, text) in enumerate(sections_of(x['id'], full)):
                body = _PLACEHOLDER.sub(
                    lambda m: '［商标图样 %s：原图见 PDF / Word 版］' % m.group(1), text)
                L.append('### %s\n\n%s\n\n' % (key, body))
            if x.get('src'):
                L.append('官方原文：%s\n' % x['src'])
    open(path, 'w', encoding='utf-8').write('\n'.join(L))
    return os.path.getsize(path)


# ---------------------------------------------------------------- HTML / PDF

def font_dir_css():
    """扫描 fonts/ 目录，找到公文标准字体就直接内嵌；找不到则用思源宋体/黑体替代。"""
    d = os.path.join(ROOT, 'fonts')
    want = [('FS', ('仿宋', 'FangSong', 'fangsong', 'FZFS')),
            ('XBS', ('小标宋', 'XiaoBiaoSong', 'FZXBS', 'xiaobiaosong')),
            ('HT', ('黑体', 'SimHei', 'simhei', 'FZHT'))]
    found = {}
    if os.path.isdir(d):
        for fn in sorted(os.listdir(d)):
            if not fn.lower().endswith(('.ttf', '.otf', '.ttc')):
                continue
            for key, keys in want:
                if key in found:
                    continue
                if any(k.lower() in fn.lower() for k in keys):
                    found[key] = os.path.join(d, fn)
    css = []
    for key in ('FS', 'XBS', 'HT'):
        if key in found:
            css.append("@font-face { font-family: '%s'; src: url('file://%s'); }" % (key, found[key]))
        # 未找到该字体时不声明 @font-face，直接走字体栈兜底
    return '\n'.join(css), found


FALLBACK = {'FS': "'Noto Serif CJK SC', serif",
            'XBS': "'Noto Serif CJK SC', serif",
            'HT': "'Noto Sans CJK SC', sans-serif"}


CSS_TEXT = '''
@page {
  size: A4;
  margin: 37mm 26mm 35mm 28mm;
  @bottom-center { content: "— " counter(page) " —"; font-family: 'FS', serif; font-size: 14pt; color: #000; }
}
@page cover { margin: 0; @bottom-center { content: none; } }
@page toc { @bottom-center { content: none; } }

html { font-family: 'FS', 'Noto Serif CJK SC', serif; font-size: 16pt; color: #000; }
body { margin: 0; }

/* 封面 */
.cover { page: cover; height: 297mm; box-sizing: border-box; padding: 60mm 30mm 40mm; }
.cover .mark { width: 22mm; height: 22mm; border: 0.6mm solid #8b1a1a; border-radius: 50%;
  margin: 0 auto 24mm; text-align: center; line-height: 20mm; font-size: 24pt; color: #8b1a1a; }
.cover h1 { font-family: 'XBS', 'Noto Serif CJK SC', serif; font-weight: 700; font-size: 32pt; font-weight: normal; text-align: center;
  margin: 0 0 12mm; letter-spacing: 2pt; line-height: 1.4; }
.cover .sub { text-align: center; font-size: 16pt; color: #333; margin-bottom: 26mm; }
.cover .stats { text-align: center; font-size: 14pt; line-height: 2.1; color: #222; }
.cover .foot { position: absolute; bottom: 34mm; left: 0; right: 0; text-align: center;
  font-size: 12pt; color: #666; }

/* 目录 */
.toc { page: toc; }
.toc h2 { font-family: 'XBS', 'Noto Serif CJK SC', serif; font-weight: 700; font-size: 22pt; font-weight: normal; text-align: center;
  margin: 0 0 10mm; break-after: avoid; }
.toc .grp { font-family: 'HT', 'Noto Sans CJK SC', sans-serif; font-size: 16pt; margin: 6mm 0 2mm; break-after: avoid; }
.toc .it { font-size: 10.5pt; line-height: 1.65; text-indent: -7.6em;
  padding-left: 7.6em; orphans: 2; widows: 2; }
.toc .it .t { display: inline; }
.toc .it .off { font-size: 9pt; margin-left: 1.5em; }
.toc .off { color: #b91c1c; }

/* 篇 */
h2.case { font-family: 'XBS', 'Noto Serif CJK SC', serif; font-weight: 700; font-size: 22pt; font-weight: normal; text-align: center;
  line-height: 1.5; margin: 0 0 3mm; text-indent: 0;
  break-after: avoid; page-break-after: avoid; orphans: 3; widows: 3; }
.meta { font-size: 10.5pt; color: #555; text-align: center; text-indent: 0;
  margin: 0 0 5mm; break-after: avoid; page-break-after: avoid;
  border-bottom: 0.3mm solid #d9c9c9; padding-bottom: 2mm; }
h3.sec { font-family: 'HT', 'Noto Sans CJK SC', sans-serif; font-size: 16pt; font-weight: normal; margin: 4mm 0 1mm;
  text-indent: 2em; break-after: avoid; page-break-after: avoid; }
p.body { font-size: 16pt; line-height: 28pt; margin: 0; text-indent: 2em;
  text-align: justify; text-justify: inter-ideograph; orphans: 2; widows: 2;
  word-break: break-word; }
p.src { font-size: 10.5pt; color: #666; line-height: 16pt; margin: 2mm 0 0; text-indent: 0;
  word-break: break-all; break-before: avoid; page-break-before: avoid; }
img.tb { height: 1.5em; max-width: 45%; vertical-align: -0.35em; margin: 0 1.5pt; }
figure.shangbiao { margin: 2mm 0 2mm 2em; text-align: left; break-inside: avoid;
  page-break-inside: avoid; }
figure.shangbiao img { max-width: 60%; height: auto; }
figure.shangbiao figcaption { font-size: 10.5pt; color: #666; }
.placeholder { color: #999; }
.casewrap { break-before: page; page-break-before: always; }
.casewrap.first { break-before: auto; page-break-before: auto; }
'''


def _img_html(grp):
    """把一个占位符位置的图片组渲染成 figure。"""
    urls = [u for u in grp if isinstance(u, str) and u.startswith('data:')]
    if not urls:
        return '<span class="placeholder">〔商标图样原图未收录〕</span>'
    return ''.join('<img src="%s">' % u for u in urls)


def para_html(text, groups, start=0):
    """正文段落 → HTML；〔商标图样N〕原位替换为内嵌小图，保证段落不断行。"""
    out, last, k = [], 0, start
    for m in _PLACEHOLDER.finditer(text):
        grp = groups[k] if k < len(groups) else None
        k += 1
        urls = [u for u in (grp or []) if isinstance(u, str) and u.startswith('data:')]
        out.append(_esc(text[last:m.start()]))
        if urls:
            out.append(''.join('<img class="tb" src="%s">' % u for u in urls))
        else:
            out.append(_esc(m.group(0)))          # 无原图：保留原占位文字
        last = m.end()
    out.append(_esc(text[last:]))
    return '<p class="body">%s</p>' % ''.join(out).replace('\n', '<br>'), k


def _esc(s):
    return (s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;'))


def build_pdf(court, jcy, full, images, org_name, org_desc, path, updated):
    total = len(court) + len(jcy)
    parts = []
    # 封面
    stat = '共收录 %d 篇<br>' % total
    if court:
        stat += '最高人民法院指导性案例 %d 篇（1–%d 号）<br>' % (len(court), max(x['no'] for x in court))
    if jcy:
        stat += '最高人民检察院检例 %d 篇（1–%d 号）<br>' % (len(jcy), max(x['no'] for x in jcy))
    stat += '数据更新：%s' % updated
    parts.append('<section class="cover"><div class="mark">法</div>'
                 '<h1>%s</h1><div class="sub">最高人民法院 · 最高人民检察院</div>'
                 '<div class="stats">%s</div>'
                 '<div class="foot">每篇标注效力状态 · 附官方原文链接</div></section>'
                 % (_esc(org_desc), stat))
    # 目录
    toc = ['<section class="toc"><h2>目　录</h2>']
    for t, arr in (('最高人民法院指导性案例', court), ('最高人民检察院指导性案例（检例）', jcy)):
        if not arr:
            continue
        toc.append('<div class="grp">%s（%d 篇）</div>' % (t, len(arr)))
        for x in arr:
            toc.append('<div class="it"><span class="t">%s　%s</span>%s</div>'
                       % (_esc(x['label']), _esc(x['title']),
                          '<span class="off">不再参照</span>' if eff_label(x) == '不再参照' else ''))
    toc.append('</section>')
    parts.append(''.join(toc))

    first = True
    for arr in (court, jcy):
        if not arr:
            continue
        for x in arr:
            cls = ' first' if first else ''
            first = False
            h = ['<article class="casewrap%s">' % cls]
            h.append('<h2 class="case">%s　%s</h2>' % (_esc(x['label']), _esc(x['title'])))
            bits = [x.get('org', ''), x.get('batch', ''), x.get('date', ''), '效力：' + eff_label(x)]
            h.append('<div class="meta">%s</div>' % '　|　'.join(_esc(b) for b in bits if b))
            groups = case_image_groups(images, x['id'])
            gi = 0
            for key, text in sections_of(x['id'], full):
                h.append('<h3 class="sec">%s</h3>' % _esc(key))
                seg, gi = para_html(text, groups, gi)
                h.append(seg)
            if x.get('src'):
                h.append('<p class="src">官方原文：%s</p>' % _esc(x['src']))
            h.append('</article>')
            parts.append(''.join(h))
    doc = ('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
           '<title>%s</title></head><body>%s</body></html>' % (_esc(org_name), ''.join(parts)))

    from weasyprint import HTML, CSS
    faces, found = font_dir_css()
    print('    字体：', {k: os.path.basename(v) for k, v in found.items()} or '思源宋体/黑体替代')
    HTML(string=doc).write_pdf(path, stylesheets=[CSS(string=faces + CSS_TEXT)])
    return os.path.getsize(path)


# ---------------------------------------------------------------- DOCX

def build_docx(court, jcy, full, images, org_name, path, updated):
    from docx import Document
    from docx.shared import Pt, Cm, RGBColor
    from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
    from docx.enum.section import WD_SECTION
    from docx.oxml.ns import qn
    from docx.oxml import OxmlElement

    doc = Document()
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21), Cm(29.7)
    sec.top_margin, sec.bottom_margin = Cm(3.7), Cm(3.5)
    sec.left_margin, sec.right_margin = Cm(2.8), Cm(2.6)

    style = doc.styles['Normal']
    style.font.name = '仿宋'
    style.font.size = Pt(16)
    style.element.rPr.rFonts.set(qn('w:eastAsia'), '仿宋')
    pf = style.paragraph_format
    pf.line_spacing_rule = WD_LINE_SPACING.EXACTLY
    pf.line_spacing = Pt(28)
    pf.space_before = Pt(0)
    pf.space_after = Pt(0)

    def add_page_number(section):
        p = section.footer.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        r = p.add_run('— ')
        r.font.size = Pt(14)
        r.font.name = '宋体'
        fld = OxmlElement('w:fldSimple')
        fld.set(qn('w:instr'), 'PAGE')
        run_el = OxmlElement('w:r')
        rpr = OxmlElement('w:rPr')
        sz = OxmlElement('w:sz'); sz.set(qn('w:val'), '28')
        rpr.append(sz)
        run_el.append(rpr)
        t = OxmlElement('w:t'); t.text = '1'
        run_el.append(t)
        fld.append(run_el)
        p._p.append(fld)
        r2 = p.add_run(' —')
        r2.font.size = Pt(14)
        r2.font.name = '宋体'

    add_page_number(sec)

    def add_run(p, text, size=16, font='仿宋'):
        r = p.add_run(text)
        r.font.size = Pt(size)
        r.font.name = font
        r.element.rPr.rFonts.set(qn('w:eastAsia'), font)
        return r

    def para(text, *, size=16, font='仿宋', bold=False, align=None, indent=True,
             before=0, after=0, spacing=28, keep_next=False):
        p = doc.add_paragraph()
        p.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
        p.paragraph_format.line_spacing = Pt(spacing)
        p.paragraph_format.space_before = Pt(before)
        p.paragraph_format.space_after = Pt(after)
        if indent:
            p.paragraph_format.first_line_indent = Pt(size * 2)
        if align is not None:
            p.alignment = align
        if keep_next:
            p.paragraph_format.keep_with_next = True
        r = p.add_run(text)
        r.font.size = Pt(size)
        r.font.name = font
        r.element.rPr.rFonts.set(qn('w:eastAsia'), font)
        r.bold = bold
        return p

    # 封面
    para('', indent=False)
    para('指导性案例汇编', size=34, font='方正小标宋简体', align=WD_ALIGN_PARAGRAPH.CENTER,
         indent=False, spacing=48, before=60)
    para(org_name, size=16, align=WD_ALIGN_PARAGRAPH.CENTER, indent=False, spacing=36, before=12)
    para('共收录 %d 篇　数据更新：%s' % (len(court) + len(jcy), updated),
         size=14, align=WD_ALIGN_PARAGRAPH.CENTER, indent=False, spacing=32, before=24)
    doc.add_page_break()

    # 目录
    para('目　录', size=22, font='方正小标宋简体', align=WD_ALIGN_PARAGRAPH.CENTER,
         indent=False, spacing=34, after=12, keep_next=True)
    for t, arr in (('最高人民法院指导性案例', court), ('最高人民检察院指导性案例（检例）', jcy)):
        if not arr:
            continue
        para('%s（%d 篇）' % (t, len(arr)), size=16, font='黑体', indent=False,
             before=10, keep_next=True)
        for x in arr:
            p_toc = para('%s　%s' % (x['label'], x['title']), size=12, indent=False, spacing=22)
            p_toc.paragraph_format.left_indent = Cm(2.9)
            p_toc.paragraph_format.first_line_indent = Cm(-2.9)
    doc.add_page_break()

    # 正文
    first = True
    for arr, sec_title in ((court, '最高人民法院指导性案例'), (jcy, '最高人民检察院指导性案例（检例）')):
        if not arr:
            continue
        for x in arr:
            if not first:
                doc.add_page_break()
            first = False
            para('%s　%s' % (x['label'], x['title']), size=22, font='方正小标宋简体',
                 align=WD_ALIGN_PARAGRAPH.CENTER, indent=False, spacing=34, after=6, keep_next=True)
            bits = [x.get('org', ''), x.get('batch', ''), x.get('date', ''), '效力：' + eff_label(x)]
            para('　|　'.join(b for b in bits if b), size=10.5, align=WD_ALIGN_PARAGRAPH.CENTER,
                 indent=False, spacing=18, after=10, keep_next=True)
            groups = case_image_groups(images, x['id'])
            gi = 0
            for key, text in sections_of(x['id'], full):
                para(key, size=16, font='黑体', indent=True, before=6, keep_next=True)
                # 段内混排：文字 run + 图片 run，保证不断行
                p_ = doc.add_paragraph()
                p_.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
                p_.paragraph_format.line_spacing = Pt(28)
                p_.paragraph_format.first_line_indent = Pt(32)
                last = 0
                for m in _PLACEHOLDER.finditer(text):
                    grp = groups[gi] if gi < len(groups) else []
                    gi += 1
                    urls = [u for u in (grp or []) if isinstance(u, str) and u.startswith('data:')]
                    if not urls:
                        continue                      # 无原图：保留原占位文字
                    seg = text[last:m.start()]
                    if seg:
                        add_run(p_, seg)
                    for u in urls:
                        try:
                            raw = base64.b64decode(u.split(',', 1)[1])
                            p_.add_run().add_picture(io.BytesIO(raw), height=Cm(1.1))
                        except Exception:
                            add_run(p_, '〔商标图样原图解析失败〕')
                    last = m.end()
                tail = text[last:]
                if tail:
                    add_run(p_, tail)
            if x.get('src'):
                para('官方原文：%s' % x['src'], size=10.5, indent=False, spacing=16)
    doc.save(path)
    return os.path.getsize(path)


# ---------------------------------------------------------------- 主流程

def read_updated():
    p = os.path.join(DATA, 'version.js')
    if os.path.exists(p):
        s = open(p, encoding='utf-8').read()
        m = re.search(r'"date":"([\d-]+)"', s)
        if m:
            return m.group(1)
    return time.strftime('%Y-%m-%d')


TARGETS = {
    'all': ('全部指导性案例', '指导性案例汇编', None),
    '最高法': ('最高人民法院指导性案例全册', '最高人民法院指导性案例', '最高法'),
    '最高检': ('最高人民检察院指导性案例全册', '最高人民检察院指导性案例', '最高检'),
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--org', default='all', choices=list(TARGETS))
    ap.add_argument('--fmt', default='pdf,docx,md')
    ap.add_argument('--out', default=OUT)
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    meta, full, images = load_all()
    updated = read_updated()
    fmts = [f.strip() for f in args.fmt.split(',') if f.strip()]
    orgs = ['最高法', '最高检', 'all'] if args.org == 'all' else [args.org]

    print('数据：%d 篇　图片映射：%d 个案例　更新日期：%s' % (len(meta), len(images), updated))
    for org in orgs:
        name, desc, only = TARGETS[org]
        court, jcy = iter_cases(meta, only)
        n = len(court) + len(jcy)
        print('\n[%s] %d 篇' % (name, n))
        if 'md' in fmts:
            t = time.time()
            size = build_md(court, jcy, full, images, desc, os.path.join(args.out, name + '.md'))
            print('  md   %6.2f MB  %.1fs' % (size / 1048576, time.time() - t))
        if 'docx' in fmts:
            t = time.time()
            size = build_docx(court, jcy, full, images, desc, os.path.join(args.out, name + '.docx'), updated)
            print('  docx %6.2f MB  %.1fs' % (size / 1048576, time.time() - t))
        if 'pdf' in fmts:
            t = time.time()
            size = build_pdf(court, jcy, full, images, name, desc, os.path.join(args.out, name + '.pdf'), updated)
            print('  pdf  %6.2f MB  %.1fs' % (size / 1048576, time.time() - t))
    write_manifest(args.out, meta, updated)
    print('\n完成，输出目录：%s' % args.out)


def write_manifest(out, meta, updated):
    """exports/manifest.json：成品清单（篇数 + 字节数 + 指纹），供前端与校验用。"""
    import hashlib
    court, jcy = iter_cases(meta, None)
    files = {}
    for key, (name, _desc, _only) in TARGETS.items():
        files[key] = {}
        for fmt in ('pdf', 'docx', 'md'):
            fp = os.path.join(out, name + '.' + fmt)
            if not os.path.exists(fp):
                continue
            h = hashlib.sha1()
            with open(fp, 'rb') as f:
                for chunk in iter(lambda: f.read(1 << 20), b''):
                    h.update(chunk)
            files[key][fmt] = [name + '.' + fmt, os.path.getsize(fp), h.hexdigest()[:16]]
    man = {'build': updated.replace('-', '') + 'p', 'date': updated,
           'total': len(meta), 'court': len(court), 'jcy': len(jcy),
           'counts': {'all': len(court) + len(jcy), '最高法': len(court), '最高检': len(jcy)},
           'layout': {'标准': 'GB/T 9704-2012 版式：A4，上37/下35/左28/右26mm，正文三号仿宋等效(Song) 固定行距28pt，标题二号小标宋等效',
                      '商标图样': '〔商标图样N〕按原段落顺序原位内嵌，缺图保留占位文字'},
           'files': files}
    fp = os.path.join(out, 'manifest.json')
    json.dump(man, open(fp, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    print('  manifest.json 已更新')


if __name__ == '__main__':
    main()
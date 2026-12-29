# -*- coding: utf-8 -*-
"""
指导性案例库 · 共享数据模型
================================================
本模块是「段落结构」的唯一真相源。

为什么必须独立成文件：
    - data.js 的 paragraphs 由 cases-full.js 的 sections 派生；
    - CASE_IMAGE_MAP 的下标必须与 paragraphs 的下标严格对齐；
    - 只要两处派生规则出现任何偏差，商标图样就会挂到错误段落上。
    因此 update.py（清洗）、build_data_js.py（打包）、images.py（配图）
    三者共用本模块的定义，杜绝规则漂移。

段落切分规则（与历史版本完全一致，不可随意更改）：
    1. 按 ORDER 规定的小节顺序遍历 sections；
    2. 每个小节先输出标题行 【小节名】；
    3. 小节正文按空行/换行拆成若干段落；
    4. 段落内出现的“空引号”即官方原文中的商标图样位置，
       统一规范化为 〔商标图样N〕，N 为该段落内的序号（从 1 开始）。
"""
import re

# 各机关的小节展示顺序（缺省则按字典序）
ORDER = {
    '最高法': ['关键词', '裁判要点', '基本案情', '裁判结果', '裁判理由', '相关法条', '指导意义'],
    '最高检': ['关键词', '要旨', '基本案情', '检察机关履职过程', '检察履职情况',
             '诉讼过程', '裁判结果', '监督结果', '处理结果', '指导意义', '相关规定'],
}

# 规范化的商标图样占位符：〔商标图样N〕
PLACEHOLDER_RE = re.compile(r'〔商标图样(\d+)〕')

# 官方原文中被剥掉图片后残留的空引号（6 种组合）
EMPTY_QUOTE_RE = re.compile(r'“\s*”|‘\s*’|"\s*"')

# 图片占位标记：清洗阶段把正文中的 <img> 换成它，此处再编号为规范占位符
IMG_MARK = '\x01IMG\x02'

# 占位符（用于替换空引号）
_PLACEHOLDER_TMPL = '〔商标图样%d〕'

# 正文小节末尾残留的「--- 原文：URL」（官方原文统一只在页脚显示一次）
_ORIGIN_RE = re.compile(r'\s*---\s*原文：\s*https?://\S+\s*$')


def clean_sections(fields):
    """剔除小节正文末尾残留的「--- 原文：URL」。

    必须在计算段落下标之前统一执行：
    export_all（渲染）与 build_data_js（打包）若各自处理，
    段落数会不一致，导致 CASE_IMAGE_MAP 的图样挂错段落。
    """
    out = {}
    for k, v in (fields or {}).items():
        if isinstance(v, str):
            v = _ORIGIN_RE.sub('', v).rstrip()
        if v:
            out[k] = v
    return out


def paragraphs_of(org, fields):
    """把 sections 派生成前端使用的 paragraphs 列表。

    :param org: '最高法' / '最高检'
    :param fields: {小节名: 正文}
    :return: [段落文本, ...]
    """
    if not isinstance(fields, dict):
        return []
    out = []
    for k in ORDER.get(org, list(fields.keys())):
        v = fields.get(k)
        if not v:
            continue
        out.append('【' + k + '】')
        for line in re.split(r'\n+', str(v).strip()):
            if line.strip():
                out.append(line.strip())
    # 小节顺序表之外的补漏（防止新数据的小节被丢弃）
    for k, v in (fields or {}).items():
        if k in ORDER.get(org, []) or not v:
            continue
        out.append('【' + k + '】')
        for line in re.split(r'\n+', str(v).strip()):
            if line.strip():
                out.append(line.strip())
    return out


def normalize_quotes(text):
    """把一段文本里的空引号规范化为 〔商标图样N〕，N 为本段内序号（从 1 开始）。

    只处理“空引号”（引号内无任何字符），不会误伤 “青花椒” 这类正常引文。
    已经是 〔商标图样N〕 的位置原样保留，避免二次规范化导致序号错乱。
    """
    if not text:
        return text, 0
    n = 0

    def _repl(m):
        nonlocal n
        n += 1
        return _PLACEHOLDER_TMPL % n

    # 先把已有占位符临时护住，避免被计入新序号
    guard = {}
    for i, m in enumerate(PLACEHOLDER_RE.findall(text)):
        guard['\x00PH%d\x00' % i] = '〔商标图样%s〕' % m
    for k, v in guard.items():
        text = text.replace(v, k)

    text = EMPTY_QUOTE_RE.sub(_repl, text)
    # 清洗阶段保留的 <img> 标记，同样编号为占位符
    while IMG_MARK in text:
        text = text.replace(IMG_MARK, _PLACEHOLDER_TMPL % (n + 1), 1)
        n += 1

    for k, v in guard.items():
        text = text.replace(k, v)
    return text, n


def normalize_sections(org, fields):
    """对 sections 的每一行做占位符规范化，返回 (新 sections, 占位符总数)。

    行 = 段落（paragraphs 的最小单位），因此序号按行内计数，
    与前端的 caseParagraphText(a, pi, p) 逐段计数完全一致。
    """
    total = 0
    out = {}
    for k, v in (fields or {}).items():
        if not v:
            out[k] = v
            continue
        lines = []
        for line in str(v).split('\n'):
            t, n = normalize_quotes(line)
            total += n
            lines.append(t)
        out[k] = '\n'.join(lines)
    return out, total


def placeholder_index(paragraphs):
    """返回 {段索引: 该段占位符个数}，只包含有占位符的段。"""
    out = {}
    for i, p in enumerate(paragraphs or []):
        n = len(PLACEHOLDER_RE.findall(p or ''))
        if n:
            out[i] = n
    return out

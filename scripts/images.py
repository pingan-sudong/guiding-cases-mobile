# -*- coding: utf-8 -*-
"""
指导性案例库 · 商标图样自动恢复
================================================
背景：
    官网页面中，部分指导性案例的「商标/图形标识」是以 <img> 内嵌图片出现的，
    而不是文字。早期清洗只提取纯文本（p.get_text()），图片被整体丢弃，
    只在原文位置残留一对空引号 “ ”，导致：
        1) 排版出现悬空空引号、标题落末页、空白页等异常；
        2) 用户在 App / PDF / Word 中完全看不到商标图样。

本模块把「图片恢复」内建进每日自动同步链路：
    1) 抓取官网原页，按文档顺序提取每个含图段落及其 <img> 地址；
    2) 用纯文本相似度把官网段落与本地段落对齐；
    3) 按段落内占位符顺序分配图片，生成 window.CASE_IMAGE_MAP；
    4) 官网本身未提供图样的位置，降级为明确文案，不留空引号。

产出：
    <ROOT>/case-images.js       —— window.CASE_IMAGE_MAP（前端渲染图片的唯一依据）
    <ROOT>/case-images/*.png    —— 落地到本地的图样文件（data: URI 会解出为真实文件）

用法：
    python3 images.py            # 独立运行，产出 case-images.js
    from images import restore_images
    restore_images(cases, pages) # 由 update.py 在 build() 中调用
"""
import base64
import hashlib
import json
import os
import re
import ssl
import sys
import time
import urllib.request

from bs4 import BeautifulSoup

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)
sys.path.insert(0, BASE)

import model  # noqa: E402  段落切分唯一真相源

UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'}

CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE

IMGDIR = os.path.join(ROOT, 'case-images')

# 站点装饰图（不是正文商标图样），一律忽略
_DECOR_PREFIX = (
    '/style/system/images/',
    '/style/images/',
    '/images/logo',
    'data:image/svg',
)

# 官网正文容器的候选选择器（按优先级）
_CONTENT_SELECTORS = ('#fontzoom', '#content', '.content', 'article', '#article', '#zoom')


def fetch_html(url, timeout=30):
    req = urllib.request.Request(url, headers=UA)
    raw = urllib.request.urlopen(req, timeout=timeout, context=CTX).read()
    for enc in ('utf-8', 'gbk', 'gb18030'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode('utf-8', 'ignore')


def norm(s):
    return re.sub(r'\s+', '', s or '')


def _pick_container(soup):
    """选出正文容器，尽量减少把导航/装饰图片算进来。"""
    for sel in _CONTENT_SELECTORS:
        el = soup.select_one(sel)
        if el and len(el.get_text(strip=True)) > 200:
            return el
    return soup.body or soup


def page_paragraph_images(url):
    """返回 [(段落纯文本, [图片URL...]), ...]，按文档顺序。

    只取叶子级块元素（内部不再嵌套块元素），避免父容器把所有图片重复收集。
    """
    html = fetch_html(url)
    soup = BeautifulSoup(html, 'html.parser')
    cont = _pick_container(soup)
    out = []
    for el in cont.find_all(['p', 'div', 'li', 'td']):
        if el.find(['p', 'div', 'li', 'td']):
            continue
        srcs = []
        for im in el.find_all('img'):
            s = im.get('src') or im.get('data-src') or im.get('data-original') or ''
            s = s.strip()
            if not s:
                continue
            if s.startswith(_DECOR_PREFIX):
                continue
            srcs.append(s)
        if not srcs:
            continue
        out.append((norm(el.get_text('', strip=False)), srcs))
    return out


def assign(n_place, srcs):
    """把 srcs 分配到 n_place 个占位符槽位。

    - srcs 少于槽位：前 n 个槽位各得 1 张，剩余槽位复用最后一张
      （官网常见「同一张图重复引用」的情况）；
    - srcs 多于槽位：按比例均摊到各槽位。
    """
    if not srcs:
        return [[] for _ in range(n_place)]
    if len(srcs) <= n_place:
        per = [[srcs[i]] if i < len(srcs) else [] for i in range(n_place)]
        for i in range(len(srcs), n_place):
            per[i] = list(per[len(srcs) - 1])
        return per
    per = [[] for _ in range(n_place)]
    for i, s in enumerate(srcs):
        per[min(n_place - 1, i * n_place // len(srcs))].append(s)
    return per


def _score(key, txt):
    """段落相似度打分：公共前缀 + 字符集合重合度。"""
    score = 0
    for a, b in zip(key, txt):
        if a != b:
            break
        score += 1
    score += len(set(key) & set(txt)) / max(len(key), len(txt), 1) * 120
    return score


def match_page_para(key, page_paras, used):
    best, bs = None, -1
    for j, (txt, _srcs) in enumerate(page_paras):
        if j in used or not txt:
            continue
        s = _score(key, txt)
        if s > bs:
            bs, best = s, j
    return best, bs


def _download(url, timeout=25):
    """下载远程图片，返回 bytes；失败返回 None。"""
    try:
        req = urllib.request.Request(url, headers=UA)
        raw = urllib.request.urlopen(req, timeout=timeout, context=CTX).read()
        return raw or None
    except Exception:
        return None


def _ext_of(raw, ctype=''):
    ctype = (ctype or '').lower()
    if 'png' in ctype:
        return 'png'
    if 'gif' in ctype:
        return 'gif'
    if 'webp' in ctype:
        return 'webp'
    if raw[:2] == b'\x89P':
        return 'png'
    if raw[:3] == b'\xff\xd8\xff':
        return 'jpg'
    if raw[:6] in (b'GIF87a', b'GIF89a'):
        return 'gif'
    if raw[:4] == b'RIFF' and raw[8:12] == b'WEBP':
        return 'webp'
    return 'png'


def materialize(src, cid, pi, qi, inline=True):
    """把图样落地。

    inline=True（默认）：一律转成 data: URI 内嵌到 case-images.js，
        这样成品（App 阅读页、PDF、DOCX、MD）完全离线可用，
        也不依赖 chinacourt 图片服务器的稳定性。
    inline=False：data: URI 解出为本地文件，远程 URL 原样保留。
    """
    if not src:
        return None
    raw = None
    ext = None
    if src.startswith('data:image'):
        m = re.match(r'data:image/(png|jpe?g|gif|webp);base64,(.+)', src, re.S)
        if not m:
            return None
        ext, b64 = m.group(1), m.group(2)
        try:
            raw = base64.b64decode(b64)
        except Exception:
            return None
        if not raw:
            return None
        if inline:
            return 'data:image/%s;base64,%s' % ('jpeg' if ext == 'jpg' else ext,
                                                base64.b64encode(raw).decode())
        h = hashlib.sha1(raw).hexdigest()[:12]
        name = '%s-p%02d-q%02d-%s.%s' % (cid, pi, qi, h, 'jpg' if ext == 'jpeg' else ext)
        os.makedirs(IMGDIR, exist_ok=True)
        p = os.path.join(IMGDIR, name)
        if not os.path.exists(p):
            with open(p, 'wb') as f:
                f.write(raw)
        return 'case-images/' + name
    # 远程 URL
    if inline:
        raw = _download(src)
        if raw:
            ext = _ext_of(raw)
            return 'data:image/%s;base64,%s' % (ext, base64.b64encode(raw).decode())
        # 下载失败则退回原 URL，保证不丢图
        return src
    return src


def restore_images(cases, source_pages, out_js=None, verbose=True):
    """为含占位符的案例恢复图样。

    :param cases: [{id, org, sections}] 需含 org 与 sections
    :param source_pages: {case_id: 官网原文页 URL}
    :param out_js: 输出 case-images.js 的路径，默认 <ROOT>/case-images.js
    :return: (img_map, stats)
        img_map: {case_id: {段索引(str): [[URL...], ...]}}
        stats: {'placeholders':N,'images':M,'sourceMissing':K}
    """
    out_js = out_js or os.path.join(ROOT, 'case-images.js')
    cache = {}
    img_map = {}
    missing = {}
    tot_ph = tot_img = tot_miss = 0

    for c in cases:
        cid = c.get('id')
        if cid not in source_pages:
            continue
        org = c.get('organ_short') or ('最高法' if str(cid).startswith('court-') else '最高检')
        paras = model.paragraphs_of(org, c.get('sections') or {})
        need = model.placeholder_index(paras)
        if not need:
            continue
        url = source_pages[cid]
        if url not in cache:
            try:
                cache[url] = page_paragraph_images(url)
            except Exception as e:
                if verbose:
                    print('    [图样] 抓取失败 %s: %s' % (url, e))
                cache[url] = []
        page_paras = cache[url]
        if not page_paras:
            tot_miss += sum(need.values())
            missing[cid] = [(pi, n, '官网原页未提供图样') for pi, n in sorted(need.items())]
            continue

        used = set()
        out = {}
        miss = []
        for pi in sorted(need):
            n = need[pi]
            key = norm(paras[pi])
            j, score = match_page_para(key, page_paras, used)
            if j is None or score < 40:
                miss.append((pi, n, '官网无对应含图段落'))
                tot_miss += n
                continue
            used.add(j)
            srcs = page_paras[j][1]
            per = assign(n, srcs)
            newper = []
            for qi, urls in enumerate(per):
                mat = []
                for u in urls:
                    r = materialize(u, cid, pi, qi)
                    if r:
                        mat.append(r)
                        tot_img += 1
                newper.append(mat)
            out[str(pi)] = newper
        img_map[cid] = out
        tot_ph += sum(need.values())
        if verbose:
            cov = sum(len(v) for v in out.values())
            print('    [图样] %s: 占位 %d → 配图 %d（图片 %d）'
                  % (cid, sum(need.values()), cov, sum(len(x) for x in out.values())))
        if miss:
            missing[cid] = miss

    payload = (
        '/* 官方正文中以图片形式出现的商标、标识和图形；按占位符出现顺序对应。\n'
        '   未匹配到原图的位置保留空数组，阅读页会显示图形标识占位。 */\n'
        'window.CASE_IMAGE_MAP=' + json.dumps(img_map, ensure_ascii=False, separators=(',', ':')) + ';\n'
    )
    with open(out_js, 'w', encoding='utf-8') as f:
        f.write(payload)

    stats = {'placeholders': tot_ph, 'images': tot_img, 'sourceMissing': tot_miss,
             'cases': len(img_map), 'missing': missing}
    if verbose:
        print('    [图样] 写入 %s：%d 个案例 / %d 处占位 / %d 张图片 / %d 处官网缺失'
              % (os.path.relpath(out_js, ROOT), len(img_map), tot_ph, tot_img, tot_miss))
    return img_map, stats


def collect_source_pages(cases):
    """从案例元数据中收集官网原文页地址。

    优先用 case['source']（即官方原文 URL），仅当它是官网地址时采用。
    """
    pages = {}
    for c in cases:
        cid = c.get('id')
        src = (c.get('source') or '').strip()
        if not cid or not src:
            continue
        if src.startswith('http') and ('court.gov.cn' in src or 'spp.gov.cn' in src):
            pages[cid] = src
    return pages


def main():
    import glob
    sys.path.insert(0, BASE)
    cases = []
    p = os.path.join(ROOT, 'data', 'cases-meta.js')
    if not os.path.exists(p):
        print('未找到 data/cases-meta.js，请先运行 update.py')
        return
    print('独立运行：从 data/cases-*.js 重建图样映射')
    # 供独立调试使用：仅处理已有占位符的案例
    full_p = os.path.join(ROOT, 'data', 'cases-full.js')
    s = open(full_p, encoding='utf-8').read()
    s = re.sub(r'^window\.CASE_FULL\s*=\s*', '', s.strip()).rstrip(';')
    full = json.loads(s)
    meta = json.loads(re.sub(r'^window\.CASE_META\s*=\s*', '',
                             open(p, encoding='utf-8').read().strip()).rstrip(';'))
    for m in meta:
        cases.append({'id': m['id'], 'org': m['org'], 'source': m.get('src', ''),
                      'sections': full.get(m['id'], {})})
    pages = collect_source_pages(cases)
    print('  候选官网原文页 %d 个' % len(pages))
    restore_images(cases, pages)


if __name__ == '__main__':
    main()

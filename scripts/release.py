#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""网页版独立版本发布与一键回滚（适配 GitHub Pages）。

发布原则（与线上目录隔离）：
  1. 不直接修改线上根目录；所有改动先写入 releases/<tag>/ 完整独立快照。
  2. 快照自带 index.html / app.js / data.js / 分片 / 图样 / 成品，可独立预览。
  3. 快照完整上传、Pages 构建完成、浏览器与资源检查全部通过后，才做切换。
  4. 切换 = 一次 commit 把快照同步到根目录并更新 release.json 指针；
     GitHub Pages 按 commit 整站构建，构建完成后全站同时生效，无半替换中间态。
  5. 所有历史快照保留在 releases/，回滚只需把指定快照切回根目录，同样单 commit。

顾客始终访问固定地址：https://pingan-sudong.github.io/guiding-cases-mobile/

用法（需设置环境变量 GITHUB_TOKEN）：
  python3 scripts/release.py init    --pages /tmp/gcpub
  python3 scripts/release.py publish --pages /tmp/gcpub --from-master /tmp/gcmaster
  python3 scripts/release.py publish --pages /tmp/gcpub --tag v20261229-02 --no-push
  python3 scripts/release.py rollback --pages /tmp/gcpub --to v20261229-01
  python3 scripts/release.py check   --url https://pingan-sudong.github.io/guiding-cases-mobile/
  python3 scripts/release.py status  --pages /tmp/gcpub
"""
import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

REPO = 'pingan-sudong/guiding-cases-mobile'
BASE_URL = 'https://pingan-sudong.github.io/guiding-cases-mobile'
BRANCH = 'gh-pages'

# 根目录管理文件：切换线上版本时不得删除
MANAGE = {'.git', '.nojekyll', 'releases', 'release.json', 'deploy-history.json',
          'README.md', 'android-native', 'release.py', 'check_release.py'}

# 每个独立版本必须自包含的文件
REQUIRED = [
    'index.html', 'app.js', 'data.js', 'data-index.js', 'case-images.js',
    'app-version.json', 'data-version.json',
    'data/cases-meta.js', 'data/cases-full.js', 'data/version.js',
    'data/delta.js', 'data/search-index.js',
    'exports/manifest.json', 'vendor/jspdf.umd.min.js', 'vendor/font_fangsong.b64',
]

JS_FILES = ['app.js', 'data.js', 'data-index.js', 'case-images.js',
            'data/cases-meta.js', 'data/cases-full.js', 'data/version.js',
            'data/delta.js', 'data/search-index.js']

UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'}


# ---------------------------------------------------------------- 基础工具
def run(cmd, cwd=None, check=True):
    p = subprocess.run(cmd, cwd=str(cwd) if cwd else None,
                       capture_output=True, text=True)
    if check and p.returncode != 0:
        raise RuntimeError('命令失败: %s\n%s\n%s' % (' '.join(cmd), p.stdout[-2000:], p.stderr[-2000:]))
    return p


def log(msg):
    print('[%s] %s' % (time.strftime('%H:%M:%S'), msg), flush=True)


def die(msg):
    print('❌ ' + msg, file=sys.stderr)
    raise SystemExit(1)


def digest_short(path, algo='sha1'):
    """manifest.json 第三项按项目历史约定为 sha1 前 16 位（非 sha256）。"""
    h = hashlib.new(algo)
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()[:16]


def file_list(root, exclude=MANAGE):
    out = []
    for p in sorted(root.rglob('*')):
        if not p.is_file():
            continue
        rel = p.relative_to(root)
        if rel.parts[0] in exclude:
            continue
        out.append(rel.as_posix())
    return out


def copy_snapshot(src, dst, exclude=MANAGE | {'releases'}):
    """把 src 的业务文件完整复制到 dst（自包含快照），不含管理文件。"""
    if dst.exists():
        shutil.rmtree(dst)
    dst.mkdir(parents=True)
    for rel in file_list(src, exclude=exclude):
        d = dst / rel
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src / rel, d)
    return len(file_list(dst, exclude=set()))


def bump_stamp(snap: Path, tag: str):
    """刷新资源版本戳：index.html 的 ?v= 与 window.__STAMP__ 同步为本次版本号。

    带版本号的资源可被浏览器长期缓存；改版即改名，
    新版 HTML 不会错误加载旧缓存的 JS / 数据 / 图样。
    """
    idx = snap / 'index.html'
    html = idx.read_text(encoding='utf-8')
    new, n = re.subn(r'\?v=[0-9A-Za-z._-]+', '?v=' + tag, html)
    new, m = re.subn(r"window\.__STAMP__\s*=\s*'[^']*'",
                     "window.__STAMP__='%s'" % tag, new)
    if (n or m) and new != html:
        idx.write_text(new, encoding='utf-8')
    return n + m


def write_snap_release(snap: Path, tag: str, prev: str, info: dict):
    """版本目录自包含一份版本说明，预览环境也能显示版本号。"""
    obj = {
        'current': tag, 'previous': prev,
        'released_at': time.strftime('%Y-%m-%d %H:%M:%S'),
        'base_url': BASE_URL,
        'preview_url': BASE_URL + '/releases/' + tag + '/',
        'cases': info.get('cases'),
        'placeholders': info.get('placeholders'),
        'bare_quotes': info.get('bare_quotes'),
        'embedded_images': info.get('embedded_images'),
        'build': info.get('build'),
        'files': info.get('file_count'),
        'note': '版本目录快照（自包含）',
    }
    (snap / 'release.json').write_text(
        json.dumps(obj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return obj


def read_release(pages: Path):
    p = pages / 'release.json'
    if p.exists():
        return json.loads(p.read_text(encoding='utf-8'))
    return None


def write_release(pages: Path, current, previous, info, note=''):
    obj = {
        'current': current,
        'previous': previous,
        'released_at': time.strftime('%Y-%m-%d %H:%M:%S'),
        'base_url': BASE_URL,
        'preview_url': BASE_URL + '/releases/' + current + '/',
        'cases': info.get('cases'),
        'placeholders': info.get('placeholders'),
        'bare_quotes': info.get('bare_quotes'),
        'embedded_images': info.get('embedded_images'),
        'build': info.get('build'),
        'files': info.get('file_count'),
        'note': note,
    }
    (pages / 'release.json').write_text(
        json.dumps(obj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    hist_path = pages / 'deploy-history.json'
    hist = json.loads(hist_path.read_text(encoding='utf-8')) if hist_path.exists() else []
    hist.append(dict(obj, action='publish' if not note.startswith('rollback') else 'rollback'))
    hist_path.write_text(json.dumps(hist[-50:], ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return obj


def git_head(pages: Path):
    return run(['git', 'rev-parse', 'HEAD'], pages).stdout.strip()


def git_push(pages: Path, token, msg, paths=None):
    if paths:
        run(['git', 'add', '--'] + list(paths), pages)
    else:
        run(['git', 'add', '-A'], pages)
    st = run(['git', 'status', '--porcelain'], pages).stdout.strip()
    if not st:
        log('无文件变化，跳过提交')
        return None
    run(['git', '-c', 'user.name=guidecases', '-c', 'user.email=guidecases@local',
         'commit', '-q', '-m', msg], pages)
    sha = git_head(pages)
    if token:
        hdr = 'AUTHORIZATION: basic ' + base64.b64encode(('x-access-token:' + token).encode()).decode()
        run(['git', '-c', 'http.extraheader=' + hdr, 'push', '-q', 'origin', 'HEAD:' + BRANCH], pages)
    else:
        log('未提供 GITHUB_TOKEN：仅本地提交，未推送（--no-push）')
    log('提交 %s：%s' % (sha[:7], msg))
    return sha


def api_get(path, token):
    url = 'https://api.github.com' + path
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers=dict(UA, Authorization='Bearer ' + token))
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode('utf-8'))
        except Exception as e:
            if attempt == 3:
                return {}
            time.sleep(3 + attempt * 3)
    return {}


def wait_pages(token, commit, timeout=900):
    if not token or not commit:
        return True
    log('等待 GitHub Pages 构建 %s …' % commit[:7])
    t0 = time.time()
    while time.time() - t0 < timeout:
        d = api_get('/repos/%s/pages/builds/latest' % REPO, token)
        st, sh = d.get('status'), (d.get('commit') or '')
        if sh == commit and st == 'built':
            log('Pages 构建完成 ✅')
            return True
        if sh == commit and st in ('queued', 'building'):
            time.sleep(10)
            continue
        time.sleep(10)
    die('Pages 构建等待超时（commit %s）' % commit[:7])


def next_tag(pages: Path):
    day = time.strftime('%Y%m%d')
    n = 1
    rel = pages / 'releases'
    if rel.exists():
        existing = {p.name for p in rel.iterdir() if p.is_dir()}
        while '%s-v%s-%02d' % ('', day, n) in existing or ('v%s-%02d' % (day, n)) in existing:
            n += 1
    return 'v%s-%02d' % (day, n)


# ---------------------------------------------------------------- 本地完整性检查
def parse_cases_data(text):
    m = re.search(r'window\.CASES_DATA\s*=\s*(\[)', text)
    if not m:
        return None
    i = m.start(1)
    depth = 0
    for j in range(i, len(text)):
        if text[j] == '[':
            depth += 1
        elif text[j] == ']':
            depth -= 1
            if depth == 0:
                return json.loads(text[i:j + 1])
    return None


def check_local(snap: Path, strict_cache=True):
    errs, info = [], {}
    for f in REQUIRED:
        if not (snap / f).is_file():
            errs.append('缺少必需文件: ' + f)
    if errs:
        return {'ok': False, 'errors': errs, 'info': info}

    # JS 语法
    for f in JS_FILES:
        p = run(['node', '--check', str(snap / f)], check=False)
        if p.returncode != 0:
            errs.append('JS 语法错误: %s (%s)' % (f, p.stderr.strip()[:120]))

    # index.html 引用的本地资源全部存在
    html = (snap / 'index.html').read_text(encoding='utf-8')
    refs = set()       # 原始引用（含 ?v= 版本戳）
    paths = set()      # 去掉 query 的本地路径
    for m in re.finditer(r'(?:src|href)\s*=\s*["\']([^"\']+)["\']', html):
        u = m.group(1)
        if u.startswith(('data:', 'http://', 'https://', '#', 'javascript:', 'mailto:')):
            continue
        refs.add(u)
        paths.add(u.split('?')[0].lstrip('/'))
    for u in sorted(paths):
        if u and not (snap / u).exists():
            errs.append('HTML 引用资源缺失: ' + u)
    info['html_refs'] = len(paths)

    # 缓存与版本策略：仅对「新版本发布」强制；回滚到历史版本时按其自身时代标准校验
    if strict_cache:
        if 'Cache-Control' not in html:
            errs.append('index.html 缺少 Cache-Control meta（HTML 不应长期强缓存）')
        for u in sorted(refs):
            base = u.split('?')[0]
            if base.endswith('.js') and '?v=' not in u:
                errs.append('静态资源未带版本号（应加 ?v=<版本>）: ' + u)
        if 'window.__STAMP__' not in html:
            errs.append('index.html 缺少 window.__STAMP__（动态资源无法带版本号）')
        app_js = (snap / 'app.js').read_text(encoding='utf-8')
        if "STAMP" not in app_js:
            errs.append('app.js 未使用 STAMP 版本戳（动态加载资源会命中旧缓存）')

    # 数据内容与图样
    txt = (snap / 'data.js').read_text(encoding='utf-8')
    arr = parse_cases_data(txt)
    if arr is None:
        errs.append('data.js 无法解析 CASES_DATA')
    else:
        info['cases'] = len(arr)
        info['placeholders'] = sum(len(re.findall(r'〔商标图样\d+〕', p or ''))
                                   for x in arr for p in x.get('paragraphs', []))
        info['bare_quotes'] = sum(len(re.findall(r'“\s*”|‘\s*’', p or ''))
                                  for x in arr for p in x.get('paragraphs', []))
        if info['cases'] < 500:
            errs.append('案例数异常偏少: %d' % info['cases'])
        if info['bare_quotes']:
            errs.append('存在裸空引号 %d 处（清洗异常）' % info['bare_quotes'])

    ci = (snap / 'case-images.js').read_text(encoding='utf-8')
    m = re.search(r'window\.CASE_IMAGE_MAP\s*=\s*(\{[\s\S]*?\})\s*;', ci)
    if not m:
        errs.append('case-images.js 缺少 CASE_IMAGE_MAP')
    else:
        d = json.loads(m.group(1))
        info['embedded_images'] = sum(
            1 for r in d.values() for row in r.values() for g in row
            for u in (g if isinstance(g, list) else [g]) if str(u).startswith('data:image'))
        if info['embedded_images'] < 30:
            errs.append('内嵌商标图样过少: %d 张' % info['embedded_images'])

    # 成品清单与文件 sha256 校验
    man = json.loads((snap / 'exports/manifest.json').read_text(encoding='utf-8'))
    info['build'] = man.get('build')
    info['manifest_total'] = man.get('total')
    nfiles = 0
    for key, files in man['files'].items():
        for fmt, item in files.items():
            name, size, digest = item[0], item[1], item[2]
            p = snap / 'exports' / name
            if not p.is_file():
                errs.append('成品缺失: exports/' + name)
                continue
            actual_size = p.stat().st_size
            actual_digest = digest_short(p, 'sha1')
            if actual_size != size or actual_digest != digest:
                errs.append('成品指纹不符: %s (%s/%s vs %s/%s)' % (name, size, digest, actual_size, actual_digest))
            nfiles += 1
    info['products'] = nfiles
    info['file_count'] = len(file_list(snap, exclude=set()))
    return {'ok': not errs, 'errors': errs, 'info': info}


def http_get(url, head=False, timeout=45, retries=3):
    # 中文文件名必须做百分号编码，否则 urllib 直接抛 UnicodeEncodeError
    parts = url.split('/', 3)
    if len(parts) == 4:
        url = '/'.join(parts[:3] + [quote(parts[3], safe='/?=&%#:')])
    last = 0
    for attempt in range(retries):
        req = urllib.request.Request(url, headers=UA, method='HEAD' if head else 'GET')
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, (b'' if head else r.read())
        except urllib.error.HTTPError as e:
            last = e.code
            if e.code < 500:      # 4xx 是真实问题，立即返回；5xx 多为边缘抖动，重试
                return e.code, b''
            time.sleep(2 + attempt * 2)
        except Exception:
            last = 0
            time.sleep(2 + attempt * 2)
    return last, b''


# ---------------------------------------------------------------- 线上完整检查
def check_online(base, expect=None, browser=True, no_browser=False):
    base = base.rstrip('/') + '/'
    errs, ok = [], 0
    log('线上资源检查: %s' % base)

    # 1. 首页 + 解析实际引用的资源
    code, body = http_get(base)
    if code != 200:
        return {'ok': False, 'errors': ['首页 HTTP %s' % code]}
    html = body.decode('utf-8', 'ignore')
    refs = set()
    for m in re.finditer(r'(?:src|href)\s*=\s*["\']([^"\']+)["\']', html):
        u = m.group(1)
        if u.startswith(('data:', 'http://', 'https://', '#', 'javascript:', 'mailto:')):
            continue
        refs.add(u)
    for u in sorted(refs):
        c, b = http_get(base + u, head=u.endswith(('.pdf', '.docx', '.md', '.png')))
        if c != 200:
            errs.append('资源 %s → HTTP %s' % (u, c))
        else:
            ok += 1
        if u.startswith('data.js') and expect and expect.get('cases'):
            arr = parse_cases_data(b.decode('utf-8', 'ignore'))
            if not arr or len(arr) != expect['cases']:
                errs.append('data.js 案例数不符: %s vs %s' % (len(arr) if arr else 0, expect['cases']))

    # 2. 分片与成品清单
    for u in ['data/version.js', 'data/cases-meta.js', 'data/cases-full.js',
              'data/search-index.js', 'data/delta.js', 'exports/manifest.json']:
        c, b = http_get(base + u, head=False)
        if c != 200:
            errs.append('分片/清单 %s → HTTP %s' % (u, c))
        else:
            ok += 1
            if u == 'exports/manifest.json' and expect and expect.get('build'):
                d = json.loads(b.decode('utf-8'))
                if d.get('build') != expect['build']:
                    errs.append('manifest build 不符: %s vs %s' % (d.get('build'), expect['build']))
                for key, files in d['files'].items():
                    for fmt, item in files.items():
                        cc, _ = http_get(base + 'exports/' + item[0], head=True)
                        if cc != 200:
                            errs.append('成品 %s → HTTP %s' % (item[0], cc))
                        else:
                            ok += 1
    c, b = http_get(base + 'case-images.js')
    if c != 200:
        errs.append('case-images.js → HTTP %s' % c)
    else:
        ok += 1
        m = re.search(r'window\.CASE_IMAGE_MAP\s*=\s*(\{[\s\S]*?\})\s*;', b.decode('utf-8', 'ignore'))
        n = sum(1 for r in json.loads(m.group(1)).values() for row in r.values() for g in row
                for u in (g if isinstance(g, list) else [g]) if str(u).startswith('data:image')) if m else 0
        if expect and expect.get('embedded_images') and n != expect['embedded_images']:
            errs.append('内嵌图样数不符: %s vs %s' % (n, expect['embedded_images']))

    # 3. 404 页面
    c, _ = http_get(base + '__not_exists_check__.html')
    if c not in (404, 403):
        errs.append('404 检查异常: HTTP %s' % c)

    # 3.1 版本指针文件（版本提示与回滚依据）
    c, b = http_get(base + 'release.json')
    if c == 200:
        ok += 1
        try:
            d = json.loads(b.decode('utf-8'))
            if not d.get('current'):
                errs.append('release.json 缺少 current 字段')
            if expect and expect.get('cases') and d.get('cases') != expect['cases']:
                errs.append('release.json 案例数不符: %s vs %s' % (d.get('cases'), expect['cases']))
        except Exception as e:
            errs.append('release.json 解析失败: %s' % str(e)[:80])

    # 4. 真实浏览器（桌面 + 手机）
    if browser and not no_browser:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError:
            errs.append('playwright 不可用，跳过浏览器检查')
        else:
            with sync_playwright() as p:
                br = p.chromium.launch(executable_path='/usr/bin/chromium',
                                       headless=True, args=['--no-sandbox'])
                for vp, label in [({'width': 1440, 'height': 900}, '桌面'),
                                  ({'width': 390, 'height': 844}, '手机')]:
                    pg = br.new_page(viewport=vp)
                    berrs = []
                    pg.on('pageerror', lambda e: berrs.append('pageerror:' + str(e)[:120]))
                    pg.on('console', lambda m: berrs.append('console:' + m.text[:120]) if m.type == 'error' else None)
                    pg.on('requestfailed', lambda r: berrs.append('failed:' + r.url[:100]))
                    try:
                        pg.goto(base, wait_until='domcontentloaded', timeout=60000)
                        pg.wait_for_selector('#list > .qa', timeout=30000)
                        n = pg.locator('#list > .qa').count()
                        if n == 0:
                            berrs.append('案例列表为空')
                        # 搜索
                        pg.fill('#search', '商标')
                        pg.wait_for_timeout(800)
                        pg.fill('#search', '')
                        pg.wait_for_timeout(500)
                        # 分页
                        pg.evaluate("() => { const b=document.querySelector('#pager button:last-child'); if(b)b.click(); }")
                        pg.wait_for_timeout(600)
                        # 回到第一页并打开详情
                        pg.evaluate("() => { const b=document.querySelector('#pager button'); if(b)b.click(); }")
                        pg.wait_for_timeout(500)
                        pg.evaluate("() => { const e=document.querySelector('#list > .qa .qa-body'); if(e)e.click(); }")
                        pg.wait_for_timeout(1200)
                        dlen = len(pg.inner_text('body'))
                        if dlen < 1500:
                            berrs.append('详情页疑似白屏（body %d 字）' % dlen)
                        # 下载页与导出入口
                        pg.evaluate("() => { const b=document.querySelector('#tabbar [data-tab=\"downloads\"]'); if(b)b.click(); }")
                        pg.wait_for_timeout(500)
                        if not pg.locator('#pageDownloads').is_visible():
                            berrs.append('下载页无法打开')
                        elif not pg.locator('#dlGenerate').is_visible():
                            berrs.append('导出生成按钮不可见')
                        log('  %s端浏览器：列表 %d 条、详情 %d 字、报错 %d 处' % (label, n, dlen, len(berrs)))
                    except Exception as e:
                        berrs.append(label + '端异常: ' + str(e)[:160])
                    for e in berrs:
                        errs.append('[%s] %s' % (label, e))
                    pg.close()
                br.close()
    return {'ok': not errs, 'errors': errs, 'checked': ok}


# ---------------------------------------------------------------- 原子切换
def prune_releases(pages: Path, keep_n: int, protect=()):
    """清理历史版本目录（默认不清理）。

    旧版本目录必须保留：仍在访问旧页面的用户会继续请求旧 CSS/JS/图片/JSON，
    删除后就会出现白屏或资源 404。至少保留最近 2-3 个稳定版本。
    当前版本与上一稳定版本永不删除。
    """
    if keep_n <= 0:
        return []
    rel = pages / 'releases'
    if not rel.exists():
        return []
    tags = sorted(p.name for p in rel.iterdir() if p.is_dir())
    protected = set(protect)
    removable = [t for t in tags if t not in protected]
    while len(tags) > keep_n and removable:
        t = removable.pop(0)
        shutil.rmtree(rel / t)
        tags.remove(t)
        log('清理旧版本目录: releases/%s' % t)
    return tags


def switch_root(pages: Path, snap: Path, tag: str, previous: str, info: dict, note=''):
    """单 commit 内把快照同步到根目录并更新版本指针（Pages 整站原子发布）。"""
    keep = file_list(snap, exclude=set())
    keep_set = set(keep)
    # 删除根目录里不属于新版本的旧业务文件，避免新旧混用
    for rel in file_list(pages):
        if rel not in keep_set:
            (pages / rel).unlink()
    # 覆盖/新增
    for rel in keep:
        d = pages / rel
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(snap / rel, d)
    write_release(pages, tag, previous, info, note)
    return len(keep)


# ---------------------------------------------------------------- 子命令
def do_init(a):
    pages = Path(a.pages).resolve()
    if read_release(pages):
        die('release.json 已存在；如需新建版本请用 publish')
    tag = a.tag or next_tag(pages)
    snap = pages / 'releases' / tag
    n = copy_snapshot(pages, snap)
    bump_stamp(snap, tag)
    res = check_local(snap)
    if not res['ok']:
        die('基线快照检查失败:\n  ' + '\n  '.join(res['errors']))
    write_snap_release(snap, tag, '', res['info'])
    write_release(pages, tag, '', res['info'], note='init: 固化当前线上稳定版为回滚基线')
    log('基线 %s 固化完成：%d 个文件，%d 篇案例' % (tag, n, res['info']['cases']))
    sha = git_push(pages, a.token, 'release: 固化线上稳定版 %s 为回滚基线' % tag)
    wait_pages(a.token, sha)
    r = check_online(BASE_URL + '/releases/' + tag + '/', expect=res['info'], browser=True, no_browser=a.no_browser)
    if not r['ok']:
        die('基线预览检查失败:\n  ' + '\n  '.join(r['errors']))
    log('✅ 基线就绪，可一键回滚至 %s' % tag)


def do_publish(a):
    pages = Path(a.pages).resolve()
    cur = read_release(pages)
    tag = a.tag or next_tag(pages)
    snap = pages / 'releases' / tag
    if snap.exists():
        die('版本目录已存在: %s' % snap)
    # 1. 从当前稳定快照复制（不在根目录改动）
    base_tag = cur['current'] if cur and (pages / 'releases' / cur.get('current', '')).is_dir() else None
    src = pages / 'releases' / base_tag if base_tag else pages
    n = copy_snapshot(src, snap)
    log('独立构建 %s（基于 %s，%d 个文件）' % (tag, base_tag or '根目录', n))

    # 2. 应用来自 master 的新产物（只写入快照）
    if a.from_master:
        m = Path(a.from_master).resolve()
        for f in ['index.html', 'data.js', 'case-images.js', 'data-index.js',
                  'app-version.json', 'data-version.json']:
            if (m / f).is_file():
                shutil.copy2(m / f, snap / f)
                log('  应用 %s' % f)
        if a.with_app and (m / 'app.js').is_file():
            shutil.copy2(m / 'app.js', snap / 'app.js')
            log('  应用 app.js（--with-app）')
        else:
            log('  保留网页版自维护的 app.js（--with-app 可强制覆盖）')
        for d in ['data', 'exports']:
            if (m / d).is_dir():
                dst = snap / d
                dst.mkdir(exist_ok=True)
                for f in (m / d).iterdir():
                    if f.is_file():
                        shutil.copy2(f, dst / f.name)
                # 清理源目录已删除的成品
                if d == 'exports':
                    keep = {f.name for f in (m / d).iterdir() if f.is_file()}
                    for f in dst.iterdir():
                        if f.is_file() and f.name not in keep:
                            f.unlink()
                log('  同步目录 %s/' % d)
    if not a.no_stamp:
        bump_stamp(snap, tag)
    res = check_local(snap)
    if not res['ok']:
        die('新版本本地检查未通过（线上未受影响）:\n  ' + '\n  '.join(res['errors']))
    log('本地完整性检查通过：案例 %d、图样 %d、成品 %d、HTML 引用 %d' %
        (res['info']['cases'], res['info']['embedded_images'],
         res['info']['products'], res['info']['html_refs']))
    prev = cur['current'] if cur else ''
    write_snap_release(snap, tag, prev, res['info'])

    # 3. 仅提交新版本目录（根目录完全不变，顾客此时访问的仍是旧版）
    sha1 = git_push(pages, a.token, 'release: 上传独立版本 %s（尚未切换线上）' % tag,
                    paths=['releases/' + tag])
    wait_pages(a.token, sha1)
    prev = cur['current'] if cur else ''
    preview = BASE_URL + '/releases/' + tag + '/'
    r = check_online(preview, expect=res['info'], browser=True, no_browser=a.no_browser)
    if not r['ok']:
        die('预览环境检查失败，已中止切换（线上仍为 %s）:\n  %s' %
            (prev or '原版本', '\n  '.join(r['errors'])))
    log('✅ 预览检查通过: %s' % preview)

    # 4. 原子切换：单 commit 同步根目录 + 更新指针
    cnt = switch_root(pages, snap, tag, prev, res['info'])
    sha2 = git_push(pages, a.token, 'release: 原子切换线上到 %s（上一版 %s 保留）' % (tag, prev or '无'))
    if not sha2:
        log('根目录与快照一致，无需切换提交')
        return
    wait_pages(a.token, sha2)
    r = check_online(BASE_URL + '/', expect=res['info'], browser=True, no_browser=a.no_browser)
    if not r['ok']:
        die('⚠️ 线上抽查失败，请立即执行回滚:\n  python3 scripts/release.py rollback --pages %s --to %s\n  详情:\n  %s' %
            (pages, prev or tag, '\n  '.join(r['errors'])))
    log('✅ 发布完成，线上已切换至 %s（%d 个文件，上一版 %s 保留可回滚）' % (tag, cnt, prev or '无'))
    # 旧版本目录默认全部保留；仅在明确指定 --prune-keep 时才清理，
    # 且当前版本与上一稳定版本永不删除（避免旧缓存用户资源 404）
    kept = prune_releases(pages, a.prune_keep, protect={tag, prev})
    log('保留的历史版本: %s' % (', '.join(kept) if kept else '无'))


def do_rollback(a):
    pages = Path(a.pages).resolve()
    cur = read_release(pages)
    to = a.to or (cur.get('previous') if cur else '')
    if not to:
        die('未指定 --to 且 release.json 无 previous')
    snap = pages / 'releases' / to
    if not snap.is_dir():
        die('找不到版本快照: %s' % snap)
    res = check_local(snap, strict_cache=False)
    if not res['ok']:
        die('目标快照完整性检查失败:\n  ' + '\n  '.join(res['errors']))
    prev = cur['current'] if cur else ''
    switch_root(pages, snap, to, prev, res['info'], note='rollback: 从 %s 回滚至 %s' % (prev, to))
    sha = git_push(pages, a.token, 'release: 一键回滚线上 %s → %s' % (prev, to))
    wait_pages(a.token, sha)
    r = check_online(BASE_URL + '/', expect=res['info'], browser=True, no_browser=a.no_browser)
    if not r['ok']:
        die('回滚后抽查失败:\n  ' + '\n  '.join(r['errors']))
    log('✅ 已回滚至 %s，旧版 %s 仍保留在 releases/' % (to, prev))


def do_check(a):
    expect = None
    if a.dir:
        res = check_local(Path(a.dir).resolve())
        if not res['ok']:
            die('本地目录检查失败:\n  ' + '\n  '.join(res['errors']))
        expect = res['info']
        log('本地基线：案例 %d、图样 %d、build %s' % (expect['cases'], expect['embedded_images'], expect['build']))
    r = check_online(a.url, expect=expect, browser=True, no_browser=a.no_browser)
    if not r['ok']:
        die('线上检查未通过:\n  ' + '\n  '.join(r['errors']))
    log('✅ 线上检查全部通过（%d 个资源）' % r['checked'])


def do_status(a):
    pages = Path(a.pages).resolve()
    cur = read_release(pages)
    if not cur:
        print('尚未初始化版本管理，请先运行 init')
        return
    rel = pages / 'releases'
    tags = sorted(p.name for p in rel.iterdir() if p.is_dir()) if rel.exists() else []
    print('当前线上版本 :', cur.get('current'))
    print('上一稳定版本 :', cur.get('previous') or '（无）')
    print('发布时间     :', cur.get('released_at'))
    print('数据口径     : %s 篇 / 图样 %s 张 / build %s' %
          (cur.get('cases'), cur.get('embedded_images'), cur.get('build', '—')))
    print('保留版本     :', ', '.join(tags) if tags else '（无）')
    hist = pages / 'deploy-history.json'
    if hist.exists():
        print('最近操作     :')
        for x in json.loads(hist.read_text(encoding='utf-8'))[-5:]:
            print('  %s %s → %s' % (x['released_at'], x.get('action', 'publish'), x['current']))


def main():
    ap = argparse.ArgumentParser(description='网页版独立版本发布与一键回滚')
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name, fn in [('init', do_init), ('publish', do_publish), ('rollback', do_rollback),
                     ('check', do_check), ('status', do_status)]:
        sp = sub.add_parser(name)
        sp.set_defaults(fn=fn)
        if name != 'check':
            sp.add_argument('--pages', required=True, help='gh-pages 工作树目录')
        if name in ('init', 'publish'):
            sp.add_argument('--tag', default='', help='版本标签，如 v20261229-01（默认自动递增）')
        if name == 'publish':
            sp.add_argument('--from-master', default='', help='master 工作树目录（提供新产物）')
            sp.add_argument('--with-app', action='store_true',
                            help='同时用 master 的 app.js 覆盖网页版脚本（默认保留网页版自维护版本）')
            sp.add_argument('--no-stamp', action='store_true', help='不刷新资源版本戳（一般不用）')
            sp.add_argument('--prune-keep', type=int, default=0,
                            help='清理历史版本时保留的目录数，0 = 全部保留（默认）')
        if name == 'rollback':
            sp.add_argument('--to', default='', help='回滚目标版本（默认上一稳定版本）')
        if name == 'check':
            sp.add_argument('--url', default=BASE_URL + '/', help='待检查的线上地址')
            sp.add_argument('--dir', default='', help='对照的本地快照目录')
            sp.add_argument('--no-browser', action='store_true', help='跳过浏览器检查')
        if name in ('init', 'publish', 'rollback'):
            sp.add_argument('--no-push', action='store_true', help='仅本地提交，不推送')
            sp.add_argument('--no-browser', action='store_true', help='跳过浏览器检查')
            sp.add_argument('--token', default=os.environ.get('GITHUB_TOKEN', ''),
                            help='GitHub token（建议用环境变量 GITHUB_TOKEN）')
    a = ap.parse_args()
    a.fn(a)


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""装配指导性案例库 APP 内置 assets（基于上一版 APK 解包的壳，只换数据/成品/版本）。

用法：python3 build_app_assets.py <旧APK> <解包树目录> <新code> <新name> <changelog>
"""
import json, re, shutil, sys
from pathlib import Path

ROOT = Path('/home/user/Doubao/chats/38462409742210562')
PAGES = ROOT / '_pages'
EXPORTS = ROOT / '_master2/exports'

CODE, NAME, CHANGELOG = int(sys.argv[3]), sys.argv[4], sys.argv[5]
TREE = Path(sys.argv[2])
A = TREE / 'assets'
STAMP = '20261229app213'

# 1) 数据与配图
shutil.copy2(PAGES / 'data.js', A / 'data.js')
shutil.copy2(PAGES / 'case-images.js', A / 'case-images.js')

# 2) 整册成品
shutil.rmtree(A / 'exports', ignore_errors=True)
(A / 'exports').mkdir(parents=True)
for f in EXPORTS.iterdir():
    if f.is_file():
        shutil.copy2(f, A / 'exports' / f.name)

man = json.loads((EXPORTS / 'manifest.json').read_text(encoding='utf-8'))
counts = man['counts']
org_map = {'all': '全部', '最高法': '最高法', '最高检': '最高检'}
total = counts['all']

# 3) index.html：篇数文案 + 版本戳
html = (A / 'index.html').read_text(encoding='utf-8')
html = re.sub(r'<p>内置 \d+ 篇指导性案例', f'<p>内置 {total} 篇指导性案例', html)
html = re.sub(r'(\?v=)[0-9A-Za-z._-]+', r'\g<1>' + STAMP, html)
(A / 'index.html').write_text(html, encoding='utf-8')

# 4) app.js：版本号 + 下载清单常量
js = (A / 'app.js').read_text(encoding='utf-8')
js = re.sub(r"var APP_BUILD_NAME = '[^']*';", f"var APP_BUILD_NAME = '{NAME}';", js, count=1)
js = re.sub(r"var APP_BUILD_CODE = \d+;", f"var APP_BUILD_CODE = {CODE};", js, count=1)

rows_static, rows_default = {}, []
FMT_LABEL = {'pdf': '公文排版全册 PDF', 'docx': '公文排版全册 Word', 'md': '全册 Markdown'}
for key, org in org_map.items():
    rows_static[key] = []
    for fmt in ('pdf', 'docx', 'md'):
        f = man['files'][key].get(fmt)
        if not f:
            continue
        rows_static[key].append("{fmt:'%s',file:'%s',size:%d,count:%d}" % (fmt, f[0], f[1], counts[key]))
        rows_default.append("{name:'%s', file:'%s', size:%d, %sorg:'%s', fmt:'%s', src:'%s'}" % (
            f[0], f[0], f[1], 'main:true, ' if key == 'all' else '', org, fmt, FMT_LABEL[fmt]))
static_js = "var STATIC_FULL = {\n" + ",\n".join(
    "  '%s': [%s]" % (k, ",".join(v)) for k, v in rows_static.items()) + "\n};"
default_js = "var DEFAULT_EXPORTS = [\n  " + ",\n  ".join(rows_default) + "\n];"
js, n1 = re.subn(r'var STATIC_FULL = \{.*?\n\};', static_js, js, count=1, flags=re.S)
js, n2 = re.subn(r'var DEFAULT_EXPORTS = \[.*?\n\];', default_js, js, count=1, flags=re.S)
assert n1 == 1 and n2 == 1, f'下载常量未匹配 {n1}/{n2}'

# 5) 提示性文案里的旧篇数
court_n = counts['最高法']
js = js.replace('最高法-285篇-全文PDF', f'最高法-{court_n}篇-全文PDF')
js = js.replace('最高法_285篇_全文', f'最高法_{court_n}篇_全文')
js = js.replace('手机端逐篇重排 551 篇必然卡死', f'手机端逐篇重排 {total} 篇必然卡死')
(A / 'app.js').write_text(js, encoding='utf-8')

# 6) 内置 app-version.json（离线兜底）
av = json.loads((A / 'app-version.json').read_text(encoding='utf-8'))
av.update({'versionCode': CODE, 'versionName': NAME, 'date': '2026-12-29', 'changelog': CHANGELOG})
(A / 'app-version.json').write_text(json.dumps(av, ensure_ascii=False, indent=2), encoding='utf-8')

print(f'assets 装配完成：{total} 篇（最高法 {court_n} / 最高检 {counts["最高检"]}）')
print('  data.js', (A / 'data.js').stat().st_size)
print('  exports', len(list((A / 'exports').iterdir())), '个文件')
print('  版本', NAME, CODE, '| index.html 版本戳', STAMP)
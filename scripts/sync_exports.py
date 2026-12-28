# -*- coding: utf-8 -*-
"""把 exports/ 的成品指纹同步进 gh-pages 部署分支：
   exports/manifest.json → _pages/exports/  + _pages/app.js(STATIC_FULL/DEFAULT_EXPORTS) + _pages/data.js(META.exports)
用法：python3 scripts/sync_exports.py /path/to/_pages
"""
import json
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'exports')
PAGES = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(ROOT), '_pages')

ORG_LABEL = {'all': '全部', '最高法': '最高法', '最高检': '最高检'}
FMT_LABEL = {'pdf': '公文排版全册 PDF', 'docx': '公文排版全册 Word', 'md': '全册 Markdown'}


def main():
    man = json.load(open(os.path.join(SRC, 'manifest.json'), encoding='utf-8'))
    counts = man.get('counts') or {}
    ORG = {k: (ORG_LABEL[k], counts.get(k, 0)) for k in ('all', '最高法', '最高检')}
    # 1) 复制成品 + 清单
    dst = os.path.join(PAGES, 'exports')
    os.makedirs(dst, exist_ok=True)
    for key, files in man['files'].items():
        for fmt, item in files.items():
            shutil.copy2(os.path.join(SRC, item[0]), os.path.join(dst, item[0]))
    shutil.copy2(os.path.join(SRC, 'manifest.json'), os.path.join(dst, 'manifest.json'))

    # 2) app.js：STATIC_FULL + DEFAULT_EXPORTS
    rows_static, rows_default = {}, []
    for key, (org, count) in ORG.items():
        rows_static[key] = []
        for fmt in ('pdf', 'docx', 'md'):
            f = man['files'][key].get(fmt)
            if not f:
                continue
            rows_static[key].append("{fmt:'%s',file:'%s',size:%d,count:%d}" % (fmt, f[0], f[1], count))
            e = "{name:'%s', file:'%s', size:%d, %sorg:'%s', fmt:'%s', src:'%s'}" % (
                f[0], f[0], f[1], 'main:true, ' if key == 'all' else '', org, fmt, FMT_LABEL[fmt])
            rows_default.append(e)

    static_js = "var STATIC_FULL = {\n" + ",\n".join(
        "  '%s': [%s]" % (k, ",".join(v)) for k, v in rows_static.items()) + "\n};"
    default_js = "var DEFAULT_EXPORTS = [\n  " + ",\n  ".join(rows_default) + "\n];"

    js = open(os.path.join(PAGES, 'app.js'), encoding='utf-8').read()
    js = re.sub(r'var STATIC_FULL = \{.*?\n\};', static_js, js, count=1, flags=re.S)
    js = re.sub(r'var DEFAULT_EXPORTS = \[.*?\n\];', default_js, js, count=1, flags=re.S)
    open(os.path.join(PAGES, 'app.js'), 'w', encoding='utf-8').write(js)

    # 3) data.js：META.exports
    entries = []
    for key, (org, _c) in ORG.items():
        for fmt in ('pdf', 'docx', 'md'):
            f = man['files'][key].get(fmt)
            if not f:
                continue
            e = {'name': f[0], 'size': f[1], 'org': org, 'fmt': fmt, 'src': FMT_LABEL[fmt], 'sha1': f[2]}
            if key == 'all':
                e['main'] = True
            entries.append(e)
    ds = open(os.path.join(PAGES, 'data.js'), encoding='utf-8').read()
    ds, n = re.subn(r'"exports":\[.*?\],\s*"causes"',
                    '"exports":' + json.dumps(entries, ensure_ascii=False, separators=(',', ':')) + ',"causes"',
                    ds, count=1, flags=re.S)
    assert n == 1, 'data.js exports 段未匹配'
    open(os.path.join(PAGES, 'data.js'), 'w', encoding='utf-8').write(ds)
    print('同步完成：%d 个成品，%d 条清单' % (sum(len(v) for v in man['files'].values()), len(entries)))


if __name__ == '__main__':
    main()
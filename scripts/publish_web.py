#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 master 上的网页产物同步到 gh-pages 并推送（网页端唯一发版入口）。

用法：
    python3 scripts/publish_web.py --pages ../guiding-cases-mobile-gh-pages
    python3 scripts/publish_web.py --pages ../xxx --no-push      # 只同步不推

同步内容：data.js / app.js / case-images.js / exports/（成品 9 份 + manifest.json）
并刷新 index.html 里的 ?v= 版本戳，避免用户浏览器拿缓存。
"""
import argparse
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent
# 只同步数据与配图；app.js 手工维护在 gh-pages 上，加 --with-app 才覆盖
FILES = ['data.js', 'case-images.js']


def run(cmd, cwd):
    p = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True)
    if p.returncode != 0:
        print('命令失败：', ' '.join(cmd))
        print(p.stdout[-2000:], p.stderr[-2000:])
        raise SystemExit(1)
    return p.stdout


def copy_files(pages: Path, exports_dir=None, with_app=False):
    changed = []
    names = list(FILES) + (['app.js'] if with_app else [])
    for name in names:
        src, dst = SRC / name, pages / name
        if not src.exists():
            print(f'[跳过] 源里没有 {name}')
            continue
        if dst.exists() and dst.read_bytes() == src.read_bytes():
            continue
        shutil.copy2(src, dst)
        changed.append(name)
    # 成品目录整体镜像
    EXPORTS = Path(exports_dir) if exports_dir else None
    if EXPORTS and EXPORTS.exists():
        (pages / 'exports').mkdir(exist_ok=True)
        for f in EXPORTS.iterdir():
            if not f.is_file():
                continue
            dst = pages / 'exports' / f.name
            if dst.exists() and dst.read_bytes() == f.read_bytes():
                continue
            shutil.copy2(f, dst)
            changed.append(f'exports/{f.name}')
        # 源里已删掉的成品，网页上也清掉，避免旧文件残留
        keep = {f.name for f in EXPORTS.iterdir() if f.is_file()}
        for f in (pages / 'exports').iterdir():
            if f.is_file() and f.name not in keep:
                f.unlink()
                changed.append(f'-exports/{f.name}')
    return changed


def bump_stamp(pages: Path):
    idx = pages / 'index.html'
    html = idx.read_text(encoding='utf-8')
    stamp = time.strftime('%Y%m%d%H%M')
    new, n = re.subn(r'\?v=[0-9A-Za-z._-]+', f'?v={stamp}', html)
    if n == 0:
        return False
    if new != html:
        idx.write_text(new, encoding='utf-8')
        print(f'[版本戳] {n} 处 → ?v={stamp}')
        return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--pages', required=True, help='gh-pages 工作树目录')
    ap.add_argument('--exports', default='', help='成品目录（本地 build_products.py 的输出），不传则跳过成品同步')
    ap.add_argument('--with-app', action='store_true', help='同时用仓库根 app.js 覆盖线上网页脚本')
    ap.add_argument('--push-url', default='', help='带凭据的推送地址；不传则用 origin')
    ap.add_argument('--no-push', action='store_true')
    ap.add_argument('--message', default='')
    a = ap.parse_args()

    pages = Path(a.pages).resolve()
    if not (pages / 'index.html').exists():
        print(f'目录里没有 index.html，确认这是 gh-pages 工作树：{pages}')
        sys.exit(2)

    changed = copy_files(pages, a.exports, a.with_app)
    if bump_stamp(pages):
        changed.append('index.html')
    print('[同步]', '无变化' if not changed else f'{len(changed)} 个文件：' + ', '.join(changed[:8]) + (' …' if len(changed) > 8 else ''))

    status = run(['git', 'status', '--porcelain'], pages).strip()
    if not status:
        print('没有需要提交的改动，结束。')
        return
    msg = a.message or f'web: 同步数据与成品 {time.strftime("%Y-%m-%d %H:%M")}'
    run(['git', 'add', '-A'], pages)
    run(['git', '-c', 'user.email=agent@local', '-c', 'user.name=Doubao Agent', 'commit', '-m', msg], pages)
    print('[提交]', msg)
    if a.no_push:
        print('[跳过推送] --no-push')
        return
    url = a.push_url or 'origin'
    try:
        run(['git', 'push', url, 'HEAD:gh-pages'], pages)
    except SystemExit:
        print('推送失败：origin 没有可用凭据。请加 --push-url https://<token>@github.com/<owner>/<repo>.git 重跑。')
        raise
    print('[推送] gh-pages 已更新')


if __name__ == '__main__':
    main()

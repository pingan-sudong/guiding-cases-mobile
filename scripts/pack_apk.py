#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""APK 打包与签名（Android 11+ 兼容）

关键约束：targetSdkVersion >= 30 时，resources.arsc 必须以 STORED（未压缩）
方式打包，否则系统安装阶段直接报「安装包异常」/INSTALL_PARSE_FAILED_RESOURCES_ARSC_COMPRESSED。
AndroidManifest.xml 一并 STORED 更稳妥。

用法：
  python3 pack_apk.py --tree ../_appbuild3/tree \
      --out 成品/指导性案例库-v2.13-code63.apk \
      --keystore /workspace/指导性案例库/signing/my.keystore --alias guidecases \
      --storepass "$KEYSTORE_PASS"      # 口令从环境变量传，不要写进命令行历史

依赖：build-tools 里的 zipalign / apksigner，以及 JRE。
build-tools 下载：https://dl.google.com/android/repository/build-tools_r33.0.2-linux.zip
"""
import argparse
import os, hashlib, subprocess, sys, zipfile, shutil, tempfile

STORE_ALWAYS = {'resources.arsc', 'AndroidManifest.xml'}

def collect(root):
    out = []
    for dp, _, fns in os.walk(root):
        for f in fns:
            p = os.path.join(dp, f)
            out.append((os.path.relpath(p, root).replace(os.sep, '/'), p))
    def key(t):
        n = t[0]
        pri = 0 if n == 'AndroidManifest.xml' else 1 if n == 'resources.arsc' else 2
        return (pri, n)
    out.sort(key=key)
    return out

def do_zip(root, dst):
    with zipfile.ZipFile(dst, 'w') as z:
        for name, path in collect(root):
            ct = zipfile.ZIP_STORED if name in STORE_ALWAYS else zipfile.ZIP_DEFLATED
            zi = zipfile.ZipInfo(name)
            zi.compress_type = ct
            zi.external_attr = 0o644 << 16
            with open(path, 'rb') as f:
                z.writestr(zi, f.read(), compress_type=ct)
    # 自检
    z = zipfile.ZipFile(dst)
    ct = {i.filename: i.compress_type for i in z.infolist()}
    for n in STORE_ALWAYS:
        if n in ct and ct[n] != zipfile.ZIP_STORED:
            sys.exit(f'[FAIL] {n} 未以 STORED 打包，Android 11+ 会拒绝安装')

def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--tree', required=True, help='已解包的 APK 工作树（含 AndroidManifest.xml/classes.dex/res/assets）')
    ap.add_argument('--out', required=True)
    ap.add_argument('--keystore', required=True)
    ap.add_argument('--alias', default='guidecases')
    ap.add_argument('--storepass', default=os.environ.get('KEYSTORE_PASS', ''))
    ap.add_argument('--keypass', default='')
    ap.add_argument('--buildtools', default='/tmp/bt33/android-13')
    ap.add_argument('--min-sdk', default='21')
    a = ap.parse_args()

    za = os.path.join(a.buildtools, 'zipalign')
    sg = os.path.join(a.buildtools, 'apksigner')
    for t in (za, sg):
        if not os.path.exists(t):
            sys.exit(f'缺少 {t}，请先下载 build-tools 并解压到 {a.buildtools}')

    tmp = tempfile.mkdtemp()
    un, al = os.path.join(tmp, 'u.apk'), os.path.join(tmp, 'a.apk')
    print('[1/4] 打包（resources.arsc = STORED）')
    do_zip(a.tree, un)
    print('[2/4] 4 字节对齐')
    subprocess.run([za, '-p', '-f', '4', un, al], check=True)
    print('[3/4] 签名 v1+v2+v3')
    kp = a.keypass or a.storepass
    subprocess.run([sg, 'sign', '--ks', a.keystore, '--ks-key-alias', a.alias,
                    '--ks-pass', 'pass:' + a.storepass, '--key-pass', 'pass:' + kp,
                    '--min-sdk-version', a.min_sdk,
                    '--v1-signing-enabled', 'true', '--v2-signing-enabled', 'true',
                    '--v3-signing-enabled', 'true', '--out', a.out, al], check=True)
    print('[4/4] 校验')
    r = subprocess.run([sg, 'verify', '--verbose', a.out], capture_output=True, text=True)
    print(r.stdout.strip())
    if r.returncode != 0:
        sys.exit('[FAIL] 签名校验未通过')
    size = os.path.getsize(a.out)
    print(f'\n输出 {a.out}\n大小 {size:,} 字节\nSHA-256 {sha256(a.out)}')
    print('\n提醒：更新 app-version.json 的 size 与 sha256，并按需重发 Gitee/GitHub 发行版附件。')
    shutil.rmtree(tmp, ignore_errors=True)

if __name__ == '__main__':
    main()

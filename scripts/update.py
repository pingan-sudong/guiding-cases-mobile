# -*- coding: utf-8 -*-
"""
指导性案例库 · 一键数据更新脚本
================================================
用途：当最高法 / 最高检发布新的指导性案例后，运行本脚本即可重新抓取并重建 App 数据。

用法：
    python3 update.py

依赖：
    pip3 install beautifulsoup4

工作原理：
    1. 最高人民法院：从开源数据仓库 susuxuefa/law-data 拉取最新指导性案例（含全文 Markdown）
    2. 最高人民检察院：从官网 spp.gov.cn 指导性案例栏目逐批抓取正文
    3. 解析、合并为统一结构，生成 App 所需的三个数据文件到 ../data/

注意：
    - 脚本会把数据写到上一级目录的 data/ 文件夹
    - 需要联网；抓取最高检约 60+ 批次，耗时 1-3 分钟
    - 若某批结构变化导致个别案例缺失，脚本会打印缺失编号，便于人工核对
"""
import json, re, glob, os, sys, time, hashlib, urllib.request, subprocess
from bs4 import BeautifulSoup

BASE = os.path.dirname(os.path.abspath(__file__))          # scripts/
ROOT = os.path.dirname(BASE)                                # 项目根
DATA = os.path.join(ROOT, 'data')
CACHE = os.path.join(BASE, '_cache')
os.makedirs(DATA, exist_ok=True)
os.makedirs(CACHE, exist_ok=True)

UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'}


def fetch(url, timeout=30):
    req = urllib.request.Request(url, headers=UA)
    return urllib.request.urlopen(req, timeout=timeout).read().decode('utf-8', 'ignore')


# ==================== 第一部分：最高人民法院 ====================
LAW_REPO = os.path.join(CACHE, 'law-data')
LAW_URL = 'https://github.com/susuxuefa/law-data.git'


def update_court_source():
    """拉取/更新最高法数据仓库"""
    if os.path.isdir(os.path.join(LAW_REPO, '.git')):
        print('  · 更新最高法数据仓库…')
        subprocess.run(['git', '-C', LAW_REPO, 'pull', '--depth', '1'],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        print('  · 首次克隆最高法数据仓库…')
        subprocess.run(['git', 'clone', '--depth', '1', LAW_URL, LAW_REPO],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not os.path.isdir(os.path.join(LAW_REPO, 'guiding-cases')):
        print('  [警告] 最高法数据仓库获取失败，将沿用缓存数据')


def parse_court():
    supreme = []
    meta_path = os.path.join(LAW_REPO, 'data', 'guiding-cases.json')
    meta = {x['n']: x for x in json.load(open(meta_path, encoding='utf-8'))} if os.path.exists(meta_path) else {}
    for f in sorted(glob.glob(os.path.join(LAW_REPO, 'guiding-cases', '*.md'))):
        h = open(f, encoding='utf-8').read()
        parts = h.split('---', 2)
        if len(parts) < 3:
            continue
        fm, body = parts[1], parts[2].strip()
        fields = {}
        for line in fm.strip().split('\n'):
            m = re.match(r'^(\w+):\s*(.*)$', line)
            if m:
                fields[m.group(1)] = m.group(2).strip().strip('"')
        try:
            n = int(fields.get('number', 0))
        except ValueError:
            continue
        m = meta.get(n, {})
        title = fields.get('title', '')
        plain = re.sub(r'^指导(性)?案例\d+号[:：]\s*', '', title)
        secs = {}
        for p in re.split(r'\n##\s+', body):
            lines = p.strip().split('\n', 1)
            if len(lines) == 2 and lines[0].strip() and lines[0].strip() != '原文':
                # 去掉正文末尾内嵌的"--- 原文：URL"，官方原文统一只在页脚显示一次
                val = re.sub(r'\s*---\s*原文：\s*https?://\S+\s*$', '', lines[1].strip()).rstrip()
                if val:
                    secs[lines[0].strip()] = val
        fullmd = re.sub(r'\n---\n\s*原文：\s*https?://\S+', '', body).strip()
        supreme.append({
            'id': f'court-{n:03d}', 'organ': '最高人民法院', 'organ_short': '最高法',
            'case_no': n, 'case_no_label': f'指导案例{n}号',
            'title': plain, 'title_full': title,
            'cause': fields.get('cause', m.get('cause', '')),
            'keywords': fields.get('kw', m.get('kw', '')),
            'published': fields.get('published', m.get('pub', '')),
            'status': fields.get('status', '参照适用'),
            'source': fields.get('source', m.get('url', '')),
            'batch': '', 'sections': secs, 'content_md': fullmd
        })
    print(f'  最高法案例：{len(supreme)} 篇')
    return supreme


# ==================== 第二部分：最高人民检察院 ====================
CN_NUM = {'一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10}


def cn2num(s):
    if s in CN_NUM: return CN_NUM[s]
    if '十' in s:
        a, b = s.split('十', 1)
        return CN_NUM.get(a, 1) * 10 + (CN_NUM.get(b, 0) if b else 0)
    return 0


def batch_no_from_title(t):
    m = re.search(r'第([一二三四五六七八九十]+)批', t)
    return cn2num(m.group(1)) if m else 0


def paras_of(soup):
    fz = soup.select_one('#fontzoom')
    cont = None
    if fz:
        fzps = [x for x in [p.get_text(' ', strip=True) for p in fz.find_all('p')] if x]
        if len(fzps) >= 5:
            cont = fz
    if cont is None:
        bn = 0
        for tag in soup.find_all(['div', 'article', 'td']):
            n = tag.get_text().count('【关键词】')
            if n > bn and n >= 1: bn = n; cont = tag
        if cont is None:
            cont = fz if fz else None
    if cont is None: return []
    return [x for x in [p.get_text(' ', strip=True) for p in cont.find_all(['p'])] if x]


def fetch_spp_batches():
    """抓取最高检官网批次链接"""
    print('  · 抓取最高检批次目录…')
    urls = {}
    for page in ['index.shtml', 'index_2.shtml', 'index_3.shtml']:
        try:
            h = fetch('https://www.spp.gov.cn/spp/jczdal/' + page)
            for href, t in re.findall(r'href="(/spp/jczdal/[^"]+\.shtml)"[^>]*>\s*([^<]*批[^<]*案例[^<]*)', h):
                urls['https://www.spp.gov.cn' + href] = t.strip()
        except Exception as e:
            print('    目录页抓取失败:', page, e)
    # 补充特殊批次（在新闻栏目，栏目目录不含正文）
    urls['https://www.spp.gov.cn/spp/xwfbh/wsfbh/201909/t20190925_432920.shtml'] = '第十五批指导性案例'
    urls['https://www.spp.gov.cn/spp/xwfbh/dxal/202611/t20261121_741571.shtml'] = '第六十四批指导性案例'
    urls['https://www.sh.jcy.gov.cn/efjc/jcyw/jcdy/71940.jhtml'] = '第二十二批指导性案例'
    urls['https://www.spp.gov.cn/xwfbh/wsfbt/202012/t20201222_490159.shtml'] = '第二十四批指导性案例'
    return urls


LABELS = ['关键词', '要旨', '基本案情', '检察机关履职过程', '检察履职情况', '诉讼过程',
          '裁判结果', '监督结果', '处理结果', '指导意义', '警示与指导意义', '相关规定']
LABEL_MAP = {'关键词':'关键词', '要旨':'要旨', '基本案情':'基本案情',
             '检察机关履职过程':'检察机关履职过程', '检察履职情况':'检察履职情况',
             '诉讼过程':'诉讼过程', '裁判结果':'裁判结果', '监督结果':'监督结果',
             '处理结果':'处理结果', '指导意义':'指导意义',
             '警示与指导意义':'指导意义', '相关规定':'相关规定'}


def parse_spp_html(html, meta, seen, out):
    soup = BeautifulSoup(html, 'html.parser')
    ps = paras_of(soup)
    if not ps: return
    pub = ''
    for p in ps[:12]:
        m = re.search(r'(20\d{2})年(\d{1,2})月(\d{1,2})日', p)
        if m and '决定' not in p and '会议' not in p:
            pub = f'{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}'
    if not pub and meta.get('pub'): pub = meta['pub']
    bno = batch_no_from_title(meta.get('title', ''))
    url = meta.get('url', '')
    idxs = [i for i, p in enumerate(ps) if re.match(r'^[（(]检例第\s*\d+\s*号[）)]', p)]
    for k, i in enumerate(idxs):
        mo = re.search(r'(\d+)', ps[i])
        no = int(mo.group(1)) if mo else 0
        if no in seen: continue
        title = ''
        for j in range(i - 1, -1, -1):
            c = ps[j]
            if re.match(r'^[（(]?\d{4}年', c): continue
            if '通知' in c or '各省' in c or '经20' in c[:4] or c.startswith('各级'): continue
            if '决定' in c and '检委员会' in c: continue
            if re.search(r'现将.*作为第.*批', c): continue
            title = re.sub(r'\s{2,}', ' ', c).strip()
            break
        end = idxs[k + 1] if k + 1 < len(idxs) else len(ps)
        seg = ps[i + 1:end]
        secs, cur, buf = {}, None, []
        def flush():
            if cur and buf: secs[cur] = '\n'.join(buf).strip()
        for line in seg:
            matched = None
            for lb in LABELS:
                if re.match(r'^【' + lb + r'】', line): matched = lb; break
            if matched:
                flush(); cur = matched
                rest = re.sub(r'^【' + matched + r'】\s*', '', line).strip()
                buf = [rest] if rest else []
            elif cur:
                buf.append(line)
        flush()
        keywords = secs.get('关键词', '').replace('\u2002', ' ').replace('\xa0', ' ').strip()
        content = '# ' + title + f'\n\n（检例第{no}号）\n'
        done = set()
        for lb in LABELS:
            if lb in secs and secs[lb] and LABEL_MAP[lb] not in done:
                content += f'\n## {LABEL_MAP[lb]}\n\n{secs[lb]}\n'
                done.add(LABEL_MAP[lb])
        content += f'\n---\n\n原文：{url}\n'
        if not pub:
            mu = re.search(r'/(20\d{2})(\d{2})/', url)
            if mu: pub = f'{mu.group(1)}-{mu.group(2)}-01'
        out.append({
            'id': f'jcy-{no:03d}', 'organ': '最高人民检察院', 'organ_short': '最高检',
            'case_no': no, 'case_no_label': f'检例第{no}号',
            'title': title, 'title_full': f'检例第{no}号：{title}',
            'cause': '刑事' if ('刑' in ''.join(secs.values())[:200] or no < 94) else ('民事/行政' if '监督' in title else '检察'),
            'keywords': keywords, 'published': pub, 'status': '参照适用',
            'source': url, 'batch': f'第{bno}批' if bno else '',
            'sections': secs, 'content_md': content.strip()
        })
        seen.add(no)


def parse_procurator():
    print('  · 抓取并解析最高检案例正文（约 60+ 批，请稍候）…')
    urls = fetch_spp_batches()
    seen, out = set(), []
    for i, (u, t) in enumerate(urls.items()):
        try:
            html = fetch(u)
            parse_spp_html(html, {'title': t, 'url': u}, seen, out)
        except Exception as e:
            print(f'    [警告] 抓取失败 {t}: {e}')
        time.sleep(0.2)
    out.sort(key=lambda x: x['case_no'])
    missing = [i for i in range(1, max(seen) + 1) if i not in seen] if seen else []
    print(f'  最高检案例：{len(out)} 篇，编号 1–{max(seen) if seen else 0}')
    if missing: print(f'  [提示] 缺失检例号：{missing}')
    return out


# ==================== 第三部分：构建前端数据 ====================
def digest(c):
    sec = c.get('sections', {})
    for k in ['裁判要点', '要旨']:
        if sec.get(k):
            t = re.sub(r'\s+', ' ', sec[k]).strip()
            return t[:180] + ('…' if len(t) > 180 else '')
    return re.sub(r'\s+', ' ', sec.get('关键词', '')).strip()[:120]


BASELINE_PATH = os.path.join(BASE, '_baseline', 'baseline.json')


def case_hash(m, f, i):
    """单条案例的内容指纹：元数据 + 全文 + 检索索引"""
    s = json.dumps([m, f, i], ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.md5(s.encode()).hexdigest()


def write_version_and_delta(meta, full, sidx, writejs):
    """生成版本文件 version.js 与增量包 delta.js（相对出厂基准的变化）"""
    try:
        baseline = json.load(open(BASELINE_PATH, encoding='utf-8'))
    except Exception:
        baseline = {}
    mb = {m['id']: m for m in meta}
    added_ids, changed_ids = [], []
    for id_ in mb:
        h = case_hash(mb[id_], full.get(id_, {}), sidx.get(id_, ''))
        if id_ not in baseline:
            added_ids.append(id_)
        elif baseline[id_] != h:
            changed_ids.append(id_)
    removed_ids = [id_ for id_ in baseline if id_ not in mb]

    delta = {
        'build': '',
        'added': [{k: mb[id_].get(k) for k in ('id','org','no','label','title','kw','date','status','batch','cause','src','digest','fields')} for id_ in added_ids],
        'full': {id_: full.get(id_, {}) for id_ in added_ids + changed_ids},
        'index': {id_: sidx.get(id_, '') for id_ in added_ids + changed_ids},
        'removed': removed_ids,
    }
    court_n = len([x for x in meta if x['org'] == '最高法'])
    jcy_n = len([x for x in meta if x['org'] == '最高检'])
    version = {
        'build': '', 'total': len(meta), 'court': court_n, 'jcy': jcy_n,
        'added': len(added_ids), 'changed': len(changed_ids),
        'date': time.strftime('%Y-%m-%d'),
        'firstBuild': '2026-12-11',
    }
    # build 号用「数据内容指纹」，任何变化都会变；无变化则与上次一致
    payload = ''.join(case_hash(mb[id_], full.get(id_, {}), sidx.get(id_, '')) for id_ in sorted(mb))
    fp = hashlib.md5(payload.encode()).hexdigest()[:10]
    version['build'] = fp
    delta['build'] = fp
    writejs('version.js', 'CASE_VERSION', version)
    writejs('delta.js', 'CASE_DELTA', delta)
    print(f'  版本文件：build={fp}（新增 {len(added_ids)}，变更 {len(changed_ids)}，移除 {len(removed_ids)}）')


def build(allcases):
    print('  · 生成 App 数据文件…')
    meta, full, sidx = [], {}, {}
    for c in allcases:
        meta.append({
            'id': c['id'], 'org': c['organ_short'], 'no': c['case_no'],
            'label': c['case_no_label'], 'title': c['title'],
            'kw': re.sub(r'\s+', ' ', c.get('keywords', '')).strip(),
            'date': c['published'], 'status': c['status'], 'batch': c.get('batch', ''),
            'cause': c.get('cause', ''), 'src': c['source'], 'digest': digest(c),
            'fields': list(c.get('sections', {}).keys())
        })
        full[c['id']] = c['sections']
        txt = re.sub(r'\s+', '', ''.join(c.get('sections', {}).values()))
        txt += re.sub(r'\s+', '', c['title'] + c['case_no_label'] + c.get('keywords', '') + c.get('batch', ''))
        sidx[c['id']] = txt

    def writejs(path, varname, obj):
        with open(os.path.join(DATA, path), 'w', encoding='utf-8') as f:
            f.write('window.' + varname + '=')
            json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
            f.write(';')

    writejs('cases-meta.js', 'CASE_META', meta)
    writejs('cases-full.js', 'CASE_FULL', full)
    writejs('search-index.js', 'SEARCH_INDEX', sidx)
    # 增量更新所需的版本文件与增量包（须在 writejs 定义后调用）
    write_version_and_delta(meta, full, sidx, writejs)

    # 更新时间写入页面
    idx_path = os.path.join(ROOT, 'index.html')
    if os.path.exists(idx_path):
        h = open(idx_path, encoding='utf-8').read()
        today = time.strftime('%Y-%m-%d')
        h = re.sub(r"window.__UPDATE_DATE__\s*=\s*'[^']*'\s*;?",
                   f"window.__UPDATE_DATE__='{today}';", h)
        if 'window.__UPDATE_DATE__' not in h:
            h = h.replace('<script src="data/cases-meta.js"></script>',
                          f'<script>window.__UPDATE_DATE__=\'{today}\';</script>\n<script src="data/cases-meta.js"></script>')
        open(idx_path, 'w', encoding='utf-8').write(h)
    print(f'  完成：共 {len(allcases)} 篇（最高法 {len([c for c in allcases if c["organ_short"]=="最高法"])} + '
          f'最高检 {len([c for c in allcases if c["organ_short"]=="最高检"])}）')


def existing_count():
    """读取当前已落库的案例篇数，作为数据完整性护栏的基准"""
    try:
        p = os.path.join(DATA, 'cases-meta.js')
        if not os.path.exists(p):
            return 0
        s = open(p, encoding='utf-8').read()
        s = re.sub(r'^window\.CASE_META\s*=\s*', '', s.strip()).rstrip(';')
        return len(json.loads(s))
    except Exception:
        return 0


def current_build():
    """读取当前 version.js 的 build 标识"""
    try:
        p = os.path.join(DATA, 'version.js')
        if not os.path.exists(p):
            return ''
        s = open(p, encoding='utf-8').read()
        s = re.sub(r'^window\.CASE_VERSION\s*=\s*', '', s.strip()).rstrip(';')
        return json.loads(s).get('build', '')
    except Exception:
        return ''


# APP 内嵌的分发端点（与 app.js 的 UPDATE.base 保持一致）；用于校验数据是否真正送达 APP
APP_ENDPOINTS = [
    ('jsDelivr首选(GitHub稳定源)', 'https://cdn.jsdelivr.net/gh/pingan-sudong/guiding-cases-mobile@master/data/version.js'),
    ('在线版回退', 'https://a7d1a7ffc4bcad809.app.workbuddy.host/data/version.js?sharecode=QCMERYJJSL'),
    ('GitHub raw回退', 'https://raw.githubusercontent.com/pingan-sudong/guiding-cases-mobile/master/data/version.js'),
]


def check_app_sync(local_build):
    """校验 APP 分发端点是否已追平本地 build，避免把'数据入库'误报为'APP 已同步'"""
    print('  · 校验 APP 分发端点…')
    synced = False
    for name, url in APP_ENDPOINTS:
        try:
            txt = fetch(url, timeout=12)
            m = re.search(r'"build"\s*:\s*"([^"]+)"', txt)
            b = m.group(1) if m else '?'
            ok = bool(b == local_build)
            if ok:
                synced = True
            print(f'    {name}: build={b} {"✓已追平" if ok else "✗落后于本地"}')
        except Exception as e:
            print(f'    {name}: 不可达（{e}）')
    if not synced:
        print('  [APP同步未生效] 上述端点均未追平本地 build，APP 不会提示更新；'
              '需统一分发地址或重装 APP。')
    return synced


def auto_push():
    """数据有变化时自动提交并推送到 GitHub，使国内定时任务成为真正的自动闭环。
    依赖 GITHUB_TOKEN 环境变量（由 github-connector 的 get_token.sh 注入）；
    无令牌或推送失败只告警，不谎报成功。"""
    token = os.environ.get('GITHUB_TOKEN', '').strip()
    if not token:
        print('  [自动推送] 未检测到 GITHUB_TOKEN，跳过推送')
        return False
    try:
        r = subprocess.run(['git', '-C', ROOT, 'status', '--porcelain'],
                           capture_output=True, text=True)
        if not r.stdout.strip():
            print('  [自动推送] 工作区无待提交变更，跳过')
            return True
        subprocess.run(['git', '-C', ROOT, 'add', '-A'], check=True,
                       stdout=subprocess.DEVNULL)
        msg = f'chore: 自动更新指导性案例数据 {time.strftime("%Y-%m-%d")}'
        subprocess.run(['git', '-C', ROOT, 'commit', '-m', msg],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        url = f'https://oauth2:{token}@github.com/pingan-sudong/guiding-cases-mobile.git'
        p = subprocess.run(['git', '-C', ROOT, 'push', url, 'master'],
                           capture_output=True, text=True, timeout=180)
        if p.returncode == 0:
            print('  [自动推送] 已推送到 GitHub，jsDelivr/GitHub raw 回退源即将生效')
            return True
        last = p.stderr.strip().splitlines()[-1] if p.stderr.strip() else '未知错误'
        print(f'  [自动推送失败] GitHub 拒绝推送：{last}')
        print('  [自动推送失败] 请在 CodeBuddy 设置页「连接器」重新授权 GitHub（需仓库写权限）')
        return False
    except Exception as e:
        print(f'  [自动推送失败] {e}')
        return False


def main():
    print('=' * 50)
    print('指导性案例库 · 数据更新')
    print('=' * 50)
    prev_total = existing_count()
    prev_build = current_build()
    update_court_source()
    court = parse_court()
    jcy = parse_procurator()
    if not court and not jcy:
        print('[错误] 未获取到任何数据，更新中止')
        sys.exit(1)

    # 数据完整性护栏：抓取数明显少于现有数据时，判定为网络异常（如境外环境访问最高检受限），
    # 拒绝覆盖已有数据，避免把完整数据冲成残缺数据。
    new_total = len(court) + len(jcy)
    jcy_prev = 0
    try:
        jcy_prev = len([m for m in json.loads(
            re.sub(r'^window\.CASE_META\s*=\s*', '',
                   open(os.path.join(DATA, 'cases-meta.js'), encoding='utf-8').read().strip()).rstrip(';')
        ) if m.get('org') == '最高检'])
    except Exception:
        pass
    suspicious = False
    if prev_total and new_total < prev_total * 0.9:
        print(f'[护栏] 本次抓取 {new_total} 篇，少于现有 {prev_total} 篇的 90%，疑似网络受限，保留原数据')
        suspicious = True
    if jcy_prev >= 50 and len(jcy) < jcy_prev * 0.5:
        print(f'[护栏] 最高检仅抓到 {len(jcy)} 篇（原有 {jcy_prev} 篇），判定抓取不完整，保留原数据')
        suspicious = True
    if suspicious:
        print('[护栏] 本次不覆盖数据文件，更新中止（数据未受影响）。')
        print('RESULT_JSON=' + json.dumps({
            'updated': False, 'reason': 'guard_blocked', 'total': prev_total,
            'court': len(court), 'jcy': len(jcy), 'prev_total': prev_total
        }, ensure_ascii=False))
        print('=' * 50)
        return

    build(court + jcy)
    # 重建全量下载文件（封面/目录/页码）
    print('  · 重建全量下载文件（PDF/MD）…')
    try:
        import export_all
        export_all.build_md()
        export_all.build_pdf()
    except Exception as e:
        print(f'  [警告] 全量文件生成失败（不影响 App 数据）: {e}')
    new_build = current_build()
    new_total = existing_count()
    changed = (new_build != prev_build)
    check_app_sync(new_build)
    print('=' * 50)
    print(f'更新完成：{prev_total} → {new_total} 篇' + ('（数据有变化）' if changed else '（数据无变化）'))
    # 供定时任务解析的结构化结果
    print('RESULT_JSON=' + json.dumps({
        'updated': changed, 'total': new_total, 'prev_total': prev_total,
        'court': len(court), 'jcy': len(jcy), 'build': new_build
    }, ensure_ascii=False))
    if changed:
        auto_push()
    print('=' * 50)


if __name__ == '__main__':
    main()

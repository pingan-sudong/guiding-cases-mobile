/* 指导性案例库 · 手机版 */
(function(){
'use strict';
var META = window.CASE_META || [];
var FULL = null;               // 全文懒加载
var SEARCH_IDX = null;         // 全文检索索引（首次搜索时加载）
var PAGE_SIZE = 10;            // 每页案例数（适合手机）
var state = { org:'all', cause:'全部', kw:'', page:1, query:'' };
var favs = loadFavs();

var $ = function(id){ return document.getElementById(id); };

/* ---------- 工具 ---------- */
function esc(s){ return (s||'').replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }
function norm(s){ return (s||'').replace(/\s+/g,'').toLowerCase(); }
function toast(msg){ var t=$('toast'); t.textContent=msg; t.classList.add('show'); clearTimeout(t._t); t._t=setTimeout(function(){t.classList.remove('show');},1800); }
function loadFavs(){ try{return JSON.parse(localStorage.getItem('gc_favs')||'[]');}catch(e){return [];} }
function saveFavs(){ try{localStorage.setItem('gc_favs',JSON.stringify(favs));}catch(e){} }

/* ---------- 增量更新 ---------- */
// 在线版分享地址（数据分发首选，国内直连稳定）；q 为访问凭据参数
var ONLINE_BASE = 'https://a7d1a7ffc4bcad809.app.workbuddy.host/data/';
var ONLINE_Q = 'sharecode=QCMERYJJSL';
var UPDATE = {
  // 数据分发端点：优先 GitHub 仓库稳定源（jsDelivr CDN，随仓库自动更新、不受沙箱域名漂移影响），
  // 回退在线版（带 sharecode）与 GitHub raw；元素可为字符串或 {url, q}，可由 window.__UPDATE_BASE__ 覆盖
  base: window.__UPDATE_BASE__ || [
    'https://cdn.jsdelivr.net/gh/pingan-sudong/guiding-cases-mobile@master/data/',
    { url: ONLINE_BASE, q: ONLINE_Q },
    'https://raw.githubusercontent.com/pingan-sudong/guiding-cases-mobile/master/data/'
  ],
  lsBuild: 'gc_build', lsDate: 'gc_date', lsDelta: 'gc_delta',
  // 出厂基准取内嵌 version.js 的 build，避免全新用户误报"发现新数据"
  curBuild: (window.CASE_VERSION && window.CASE_VERSION.build) || '2026-12-11',
  pending: null
};

/* 残缺数据护栏：一次增量若会令篇数锐减，视为被污染（如境外抓取残缺），拒绝应用 */
function safeDelta(delta){
  if(!delta || typeof delta!=='object') return false;
  var cur = META.length;
  var rm = (delta.removed||[]).length;
  var add = (delta.added||[]).length;
  if(cur>0 && (rm > cur*0.2 || (cur + add - rm) < cur*0.9)) return false;
  return true;
}
function clearBadCache(){
  try{ localStorage.removeItem(UPDATE.lsDelta); localStorage.removeItem(UPDATE.lsBuild); localStorage.removeItem(UPDATE.lsDate); }catch(e){}
}

/* 把增量数据合并进三个全局数据容器 */
function applyDelta(delta){
  if(!safeDelta(delta)) return false;
  var added = delta.added||[], removed = delta.removed||[];
  var rm = {}; removed.forEach(function(id){ rm[id]=1; });
  // 1) 元数据：移除 + 追加/覆盖
  META = META.filter(function(x){ return !rm[x.id]; });
  var map = {}; META.forEach(function(x,i){ map[x.id]=i; });
  added.forEach(function(m){
    if(map[m.id]!==undefined) META[map[m.id]] = m;
    else { map[m.id]=META.length; META.push(m); }
  });
  window.CASE_META = META;
  // 2) 全文：懒加载可能尚未发生，缓存增量待 FULL 加载后再并入
  var full = delta.full||{};
  if(FULL){ Object.keys(full).forEach(function(id){ FULL[id]=full[id]; }); }
  else { var pf=loadCachedPartial(); pf.full=Object.assign(pf.full||{},full); saveCachedPartial(pf); }
  // 3) 检索索引同理
  var idx = delta.index||{};
  if(SEARCH_IDX){ Object.keys(idx).forEach(function(id){ SEARCH_IDX[id]=idx[id]; }); }
  else { var pi=loadCachedPartial(); pi.index=Object.assign(pi.index||{},idx); saveCachedPartial(pi); }
  return true;
}

/* FULL/SEARCH_IDX 懒加载后并入缓存的增量片段 */
function mergePendingPartials(){
  var p = loadCachedPartial();
  if(FULL && p.full){ Object.keys(p.full).forEach(function(id){ FULL[id]=p.full[id]; }); delete p.full; }
  if(SEARCH_IDX && p.index){ Object.keys(p.index).forEach(function(id){ SEARCH_IDX[id]=p.index[id]; }); delete p.index; }
  saveCachedPartial(p);
}
function loadCachedPartial(){ try{return JSON.parse(localStorage.getItem('gc_partial')||'{}');}catch(e){return {};} }
function saveCachedPartial(p){ try{localStorage.setItem('gc_partial',JSON.stringify(p));}catch(e){} }

/* 应用启动时先恢复上次已下载的增量 */
function restoreCachedDelta(){
  try{
    var saved = localStorage.getItem(UPDATE.lsDelta);
    var build = localStorage.getItem(UPDATE.lsBuild);
    var date = localStorage.getItem(UPDATE.lsDate);
    if(saved && build){
      var delta = JSON.parse(saved);
      if(applyDelta(delta)){
        UPDATE.curBuild = build;
        if(date){ window.__UPDATE_DATE__ = date; }
      }else{
        clearBadCache();  // 坏缓存：丢弃，回退到随包附带的完整数据
      }
    }
  }catch(e){ clearBadCache(); }
  // 恢复已入缓存的全文/索引片段（若懒加载已完成）
  mergePendingPartials();
}

/* APK 原生拉取回调入口：工厂函数，__apkFetchCb(id)(text) */
var _apkCbSeq = 0, _apkCbs = {};
window.__apkFetchCb = function(id){
  return function(txt){ var f=_apkCbs[id]; if(f){ delete _apkCbs[id]; f(txt); } };
};

/* 带端点回退的数据加载（APK 走原生桥，网页走 XHR）；带超时兜底，避免永久挂起 */
function fetchText(path, cb, timeout){
  var finished=false, timer=null;
  function finish(txt){
    if(finished) return;
    finished=true;
    if(timer){ clearTimeout(timer); timer=null; }
    cb(txt);
  }
  timer = setTimeout(function(){ finish(null); }, timeout || 9000);
  var i = 0;
  function next(){
    if(finished) return;
    if(i>=UPDATE.base.length){ finish(null); return; }
    var ep = UPDATE.base[i++];
    var url = (typeof ep==='string') ? (ep + path + '?t=' + Date.now())
      : (ep.url + path + '?' + (ep.q ? ep.q + '&' : '') + 't=' + Date.now());
    if(window.AndroidDownload && window.AndroidDownload.fetchUrl){
      try{
        var id = 'cb' + (++_apkCbSeq);
        _apkCbs[id] = function(txt){ if(txt) finish(txt); else next(); };
        window.AndroidDownload.fetchUrl(url, '__apkFetchCb("'+id+'")');
        return;
      }catch(e){}
    }
    var x = new XMLHttpRequest();
    x.open('GET', url, true);
    x.onreadystatechange = function(){
      if(finished) return;
      if(x.readyState===4){
        if(x.status>=200 && x.status<400 && x.responseText) finish(x.responseText);
        else next();
      }
    };
    x.onerror = function(){ if(!finished) next(); };
    try{ x.send(); }catch(e){ next(); }
  }
  next();
}

/* 检查远程版本；done(result) 回调供手动检查汇总反馈；manual=true 时不自行弹 toast */
function checkUpdate(silent, done, manual){
  fetchText('version.js', function(txt){
    var result={ok:false, has:false};
    if(!txt){
      if(!manual && !silent) toast('检查失败，请检查网络');
    }else{
      try{
        var v = JSON.parse(txt.replace(/^window\.CASE_VERSION\s*=\s*/,'').replace(/;\s*$/,''));
        if(v.build !== UPDATE.curBuild){
          UPDATE.pending = v;
          showUpdateBar(v);
          result.ok=true; result.has=true;
        }else{
          result.ok=true;
          if(!manual && !silent) toast('已是最新版本（'+META.length+' 篇）');
        }
      }catch(e){ if(!manual && !silent) toast('版本信息解析失败'); }
    }
    if(done) done(result);
  });
}
function showUpdateBar(v){
  var bar=$('updBar');
  $('updText').innerHTML = '发现新数据：<b>'+(v.total||'?')+' 篇</b>（当前 '+META.length+' 篇）'+
    (v.added? '，新增 '+v.added+' 篇':'')+(v.date?' · '+v.date:'');
  bar.classList.add('show');
}
function hideUpdateBar(){ $('updBar').classList.remove('show'); }
function doUpdate(){
  hideUpdateBar();
  toast('正在下载新数据…');
  fetchText('delta.js', function(txt){
    if(!txt){ toast('下载失败，请重试'); return; }
    try{
      var delta = JSON.parse(txt.replace(/^window\.CASE_DELTA\s*=\s*/,'').replace(/;\s*$/,''));
      if(!applyDelta(delta)){ toast('数据异常，已保留现有完整案例'); return; }
      // 持久化
      try{
        localStorage.setItem(UPDATE.lsDelta, JSON.stringify(delta));
        localStorage.setItem(UPDATE.lsBuild, delta.build);
        if(UPDATE.pending && UPDATE.pending.date) localStorage.setItem(UPDATE.lsDate, UPDATE.pending.date);
      }catch(e){}
      UPDATE.curBuild = delta.build;
      if(UPDATE.pending && UPDATE.pending.date) window.__UPDATE_DATE__ = UPDATE.pending.date;
      UPDATE.pending = null;
      mergePendingPartials();
      // 重渲染
      $('totalCount').textContent = META.length;
      $('updateDate').textContent = '更新于 '+(window.__UPDATE_DATE__||'');
      $('cntAll').textContent = ' '+META.length;
      $('cntCourt').textContent = ' '+META.filter(function(x){return x.org==='最高法';}).length;
      $('cntJcy').textContent = ' '+META.filter(function(x){return x.org==='最高检';}).length;
      renderFilters(); render();
      toast('已更新至 '+META.length+' 篇');
    }catch(e){ toast('数据解析失败：'+e.message); }
  });
}

/* ---------- 应用自更新 ---------- */
var APP_VER = { code: 4, name: '1.3' };  // 与 AndroidManifest / app-version.json 保持一致
function checkAppUpdate(silent, done, manual){
  fetchText('app-version.json', function(txt){
    var result={ok:false, has:false};
    if(!txt){
      if(!manual && !silent) toast('检查失败，请检查网络');
    }else{
      try{
        var v = JSON.parse(txt);
        if(v.versionCode && v.versionCode > APP_VER.code){
          var bar=$('appUpdBar');
          $('appUpdText').innerHTML = '应用有新版本 <b>v'+esc(v.versionName||v.versionCode)+'</b>'+
            (v.date?'（'+esc(v.date)+'）':'')+(v.changelog?'：'+esc(v.changelog):'');
          bar.classList.add('show');
          bar._info = v;
          // APK 内：更新按钮直接下载安装；网页版：跳转到 APK 下载
          $('appUpdDo').textContent = (window.AndroidDownload && window.AndroidDownload.updateApp) ? '更新' : '下载';
          result.ok=true; result.has=true;
        }else{
          result.ok=true;
          if(!manual && !silent) toast('应用已是最新版本 v'+APP_VER.name);
        }
      }catch(e){}
    }
    if(done) done(result);
  });
}
function doAppUpdate(){
  var bar=$('appUpdBar'), v=bar._info;
  if(!v) return;
  bar.classList.remove('show');
  if(window.AndroidDownload && window.AndroidDownload.updateApp){
    var url = v.url || v.fallbackUrl;
    toast('正在下载新版应用…');
    try{ window.AndroidDownload.updateApp(url); }
    catch(e){ toast('更新失败：'+e.message); }
  }else{
    // 网页版：新开页面下载 APK
    var url = v.url || v.fallbackUrl;
    if(url) window.open(url,'_blank');
    else toast('暂无下载地址');
  }
}

/* 手动「检查更新」：仅检查案例数据（APP 更新由启动时独立静默检查，不在此处混用） */
function runManualCheck(){
  var btn=$('updCheck');
  if(btn._checking) return;
  btn._checking=true;
  btn.disabled=true;
  btn.innerHTML='<span class="mini-spin"></span>检查中…';
  toast('正在拉取最新案例…');

  function finish(r){
    if(!btn._checking) return;
    btn._checking=false;
    btn.disabled=false;
    btn.textContent='检查更新';
    if(r && r.has) toast('发现新案例，已显示在页面上方');
    else if(r && r.ok) toast('案例已是最新版本（'+META.length+' 篇）');
    else toast('案例数据检查失败，请检查网络后重试');
  }
  // 只查案例数据，不查 APP 版本
  checkUpdate(false, finish, true);
  // 极端兜底：网络异常导致回调未触发时也要恢复按钮
  setTimeout(function(){ if(btn._checking) finish(null); }, 11000);
}

/* ---------- 初始化 ---------- */
function init(){
  // 兜底：若 cases-meta.js 因网络超时未加载（META 为空），从备用端点补齐后再初始化
  if(!META.length){
    $('list').innerHTML='<div class="loading-tip"><span class="spin"></span>正在加载案例数据…</div>';
    fetchText('cases-meta.js', function(txt){
      var arr=null;
      if(txt){ try{ arr=JSON.parse(txt.replace(/^window\.CASE_META\s*=\s*/,'').replace(/;\s*$/,'')); }catch(e){} }
      if(arr && arr.length){
        window.CASE_META=arr; META=arr; init(); return;
      }
      $('totalCount').textContent='—';
      $('list').innerHTML='<div class="empty"><div class="big">⚠</div><p>案例数据加载失败</p>'+
        '<p style="font-size:12px">请检查网络后重试</p>'+
        '<button id="retryLoad" style="margin-top:12px;padding:10px 24px;background:var(--red,#b8912f);color:#fff;border:0;border-radius:8px;font-size:14px">重新加载</button></div>';
      var rb=$('retryLoad'); if(rb) rb.onclick=function(){ location.reload(); };
    }, 12000);
    return;
  }
  restoreCachedDelta();
  $('totalCount').textContent = META.length;
  var d = (window.__UPDATE_DATE__||'2026-12-11');
  $('updateDate').textContent = '更新于 '+d;
  $('cntAll').textContent = ' '+META.length;
  $('cntCourt').textContent = ' '+META.filter(function(x){return x.org==='最高法';}).length;
  $('cntJcy').textContent = ' '+META.filter(function(x){return x.org==='最高检';}).length;
  renderFilters();
  render();
  bind();
}

/* 案由/类别筛选 chip（按当前机关动态） */
function causesFor(org){
  var base = state.org==='all' ? META : META.filter(function(x){return x.org===org;});
  var set = {};
  base.forEach(function(x){ var c=x.cause||'其他'; set[c]=(set[c]||0)+1; });
  var order = ['民事','刑事','行政','检察','民事/行政','国家赔偿','执行','其他'];
  var keys = Object.keys(set).sort(function(a,b){
    var ia=order.indexOf(a), ib=order.indexOf(b);
    if(ia<0)ia=99; if(ib<0)ib=99; return ia-ib || set[b]-set[a];
  });
  return keys.map(function(k){return {name:k,n:set[k]};});
}
function renderFilters(){
  var bar=$('filterbar');
  var list=[{name:'全部',n:null}].concat(causesFor(state.org));
  bar.innerHTML = list.map(function(c){
    var on = (c.name===state.cause)?' on':'';
    return '<button class="chip'+on+'" data-cause="'+esc(c.name)+'">'+esc(c.name)+(c.n?' <span style="opacity:.65">'+c.n+'</span>':'')+'</button>';
  }).join('');
  Array.prototype.forEach.call(bar.querySelectorAll('.chip'),function(b){
    b.onclick=function(){ state.cause=b.dataset.cause; state.page=1; renderFilters(); render(); };
  });
}

/* ---------- 检索 ---------- */
function filtered(){
  var q = norm(state.query);
  return META.filter(function(x){
    if(state.org!=='all' && x.org!==state.org) return false;
    if(state.cause!=='全部' && (x.cause||'其他')!==state.cause) return false;
    if(q){
      // 元数据命中
      var hay = norm(x.title+x.label+x.kw+x.digest+x.no+x.batch);
      if(hay.indexOf(q)>=0) return true;
      // 全文命中（索引已加载时）
      if(SEARCH_IDX && SEARCH_IDX[x.id] && SEARCH_IDX[x.id].indexOf(q)>=0) return true;
      return false;
    }
    return true;
  });
}

/* 全文检索索引懒加载 */
function ensureSearchIndex(cb){
  if(SEARCH_IDX){ cb(); return; }
  var s=document.createElement('script');
  s.src='data/search-index.js';
  s.onload=function(){ SEARCH_IDX=window.SEARCH_INDEX||{}; mergePendingPartials(); cb(); };
  s.onerror=function(){ cb(); };  // 失败则退化为元数据检索
  document.head.appendChild(s);
}

/* 高亮 */
function hl(text,q){
  if(!q) return esc(text);
  var tq = state.query.trim();
  if(!tq) return esc(text);
  var out='', src=text||'', lower=src.toLowerCase(), lq=tq.toLowerCase(), i=0, p;
  while((p=lower.indexOf(lq,i))>=0){ out+=esc(src.slice(i,p))+'<mark>'+esc(src.slice(p,p+tq.length))+'</mark>'; i=p+tq.length; }
  return out+esc(src.slice(i));
}

/* ---------- 列表 + 分页 ---------- */
function render(){
  var arr = filtered();
  var total = arr.length;
  var pages = Math.max(1, Math.ceil(total/PAGE_SIZE));
  if(state.page>pages) state.page=pages;
  var start=(state.page-1)*PAGE_SIZE;
  var pageItems = arr.slice(start, start+PAGE_SIZE);

  // info
  var ib=$('infoBar');
  ib.innerHTML = '<span>共检索到 <b class="kw-hl">'+total+'</b> 篇'+(state.query?'（含"'+esc(state.query)+'"）':'')+'</span>'+
                 '<span>第 '+state.page+' / '+pages+' 页</span>';

  var box=$('list');
  if(!pageItems.length){
    box.innerHTML='<div class="empty"><div class="big">🔎</div><p>没有找到匹配的指导性案例</p><p style="font-size:12px">试试更简短的关键词，或切换分类</p></div>';
  }else{
    box.innerHTML = pageItems.map(function(x){
      var jcy = x.org==='最高检';
      var off = x.status && x.status.indexOf('不再')>=0;
      var badge = '<span class="no-badge'+(jcy?' jcy':'')+'">'+
                  '<span class="org">'+(jcy?'检':'法')+'</span>'+esc(x.label)+'</span>';
      var effTag = off
        ? '<span class="eff off">⚠ 不再参照</span>'
        : '<span class="eff ok">✓ 有效</span>';
      var metas = [];
      metas.push(effTag);
      metas.push('<span>'+esc(x.org)+'</span>');
      if(x.batch) metas.push('<span>'+esc(x.batch)+'</span>');
      if(x.date) metas.push('<span>'+esc(x.date)+'</span>');
      if(x.kw) metas.push('<span class="kw-tag">'+esc(x.kw.split(/\s+/).slice(0,3).join(' · '))+'</span>');
      if(favs.indexOf(x.id)>=0) metas.push('<span style="color:#b8912f">★已收藏</span>');
      return '<div class="card" data-id="'+x.id+'">'+badge+
             '<h3>'+hl(x.title)+'</h3>'+
             '<div class="digest">'+(x.digest?hl(x.digest):'（暂无要点摘要）')+'</div>'+
             '<div class="meta">'+metas.join('')+'</div>'+
             '<span class="arrow">›</span></div>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.card'),function(c){
      c.onclick=function(){ openDetail(c.dataset.id); };
    });
  }
  renderPager(pages,total);
  window.scrollTo(0,0);
}

function renderPager(pages,total){
  var p=$('pager');
  if(total===0){ p.innerHTML=''; return; }
  var cur=state.page;
  var html='';
  html += '<button data-act="prev" '+(cur<=1?'disabled':'')+'>‹</button>';
  // 页码窗口
  var win=[];
  var s=Math.max(1,cur-2), e=Math.min(pages,cur+2);
  if(s>1){ win.push(1); if(s>2) win.push('…'); }
  for(var i=s;i<=e;i++) win.push(i);
  if(e<pages){ if(e<pages-1) win.push('…'); win.push(pages); }
  win.forEach(function(v){
    if(v==='…'){ html+='<button disabled style="border:0;background:transparent;min-width:20px">…</button>'; }
    else html+='<button data-page="'+v+'" class="'+(v===cur?'cur':'')+'">'+v+'</button>';
  });
  html += '<button data-act="next" '+(cur>=pages?'disabled':'')+'>›</button>';
  html += '<span class="jump">跳至<input id="jumpInput" type="number" min="1" max="'+pages+'" value="'+cur+'">页</span>';
  html += '<div class="page-info">每页 '+PAGE_SIZE+' 条 · 共 '+pages+' 页</div>';
  p.innerHTML=html;
  Array.prototype.forEach.call(p.querySelectorAll('button[data-page]'),function(b){
    b.onclick=function(){ goPage(parseInt(b.dataset.page,10)); };
  });
  var prev=p.querySelector('[data-act=prev]'), next=p.querySelector('[data-act=next]');
  prev.onclick=function(){ if(cur>1) goPage(cur-1); };
  next.onclick=function(){ if(cur<pages) goPage(cur+1); };
  var ji=$('jumpInput');
  function doJump(){ var v=parseInt(ji.value,10); if(v>=1&&v<=pages) goPage(v); else {ji.value=cur; toast('请输入 1–'+pages+' 之间的页码');} }
  ji.onchange=doJump;
  ji.onkeydown=function(ev){ if(ev.key==='Enter'){ doJump(); ev.preventDefault(); } };
}
function goPage(n){ state.page=n; render(); }

/* ---------- 详情 ---------- */
var curCase=null;
function openDetail(id){
  curCase = META.filter(function(x){return x.id===id;})[0];
  if(!curCase) return;
  var d=$('detail'); d.classList.add('show');
  document.body.style.overflow='hidden';
  $('dtTitle').textContent = curCase.label+' '+curCase.title;
  $('dtFav').textContent = favs.indexOf(id)>=0?'★':'☆';
  $('dtBody').innerHTML = '<div class="loading-tip"><span class="spin"></span>正在加载案例全文…</div>';
  ensureFull(function(){
    renderDetail();
  });
  $('detail').scrollTop=0;
}
function closeDetail(){
  $('detail').classList.remove('show');
  document.body.style.overflow='';
  curCase=null;
}

/* 全文懒加载：首次打开详情时加载 cases-full.js */
function ensureFull(cb){
  if(FULL){ cb(); return; }
  var s=document.createElement('script');
  s.src='data/cases-full.js';
  s.onload=function(){ FULL=window.CASE_FULL||{}; mergePendingPartials(); cb(); };
  s.onerror=function(){ $('dtBody').innerHTML='<div class="loading-tip">全文加载失败，请检查网络后重试</div>'; };
  document.head.appendChild(s);
}

function renderDetail(){
  if(!curCase||!FULL) return;
  var secs = FULL[curCase.id]||{};
  var jcy = curCase.org==='最高检';
  var off = curCase.status && curCase.status.indexOf('不再')>=0;
  var h='';
  h += '<span class="dt-badge'+(jcy?' jcy':'')+(off?' off':'')+'">'+esc(curCase.label)+(off?' · 不再参照':'')+'</span>';
  h += '<h1 class="dt-title">'+esc(curCase.title)+'</h1>';
  var effTag = off
    ? '<span class="eff off">⚠ 不再参照（该案例已被通知不再参照适用）</span>'
    : '<span class="eff ok">✓ 现行有效（可参照适用）</span>';
  var info=[curCase.org, curCase.batch, curCase.date, curCase.cause].filter(Boolean);
  h += '<div class="dt-info">'+info.map(function(x){return '<span>'+esc(x)+'</span>';}).join('')+'</div>';
  h += '<div class="dt-eff'+(off?' off':'')+'">'+effTag+'</div>';
  // 醒目的单篇下载按钮（打开即见）
  h += '<button class="dl-one" id="dlOne"><span class="ic">⇩</span> 下载本篇（PDF / Markdown）</button>';
  if(curCase.kw) h += '<div class="dt-kw"><b>关键词：</b>'+esc(curCase.kw)+'</div>';

  var order = jcy
    ? ['关键词','要旨','基本案情','检察机关履职过程','检察履职情况','诉讼过程','裁判结果','监督结果','处理结果','指导意义','警示与指导意义','相关规定']
    : ['关键词','裁判要点','基本案情','裁判结果','裁判理由','相关法条'];
  var skip = {关键词:1};
  order.forEach(function(k){
    if(secs[k] && !skip[k]){
      h += '<div class="dt-sec"><h4>'+esc(k==='要旨'?'要旨':k)+'</h4><div class="txt">'+esc(secs[k])+'</div></div>';
    }
  });
  // 兜底：显示未覆盖的字段
  Object.keys(secs).forEach(function(k){
    if(order.indexOf(k)<0 && secs[k]){
      h += '<div class="dt-sec"><h4>'+esc(k)+'</h4><div class="txt">'+esc(secs[k])+'</div></div>';
    }
  });
  if(curCase.src) h += '<div class="dt-source">官方原文：<a href="'+esc(curCase.src)+'" target="_blank" rel="noopener">'+esc(curCase.src)+'</a></div>';
  $('dtBody').innerHTML=h;
  // 绑定正文顶部的醒目下载按钮
  var one=$('dlOne');
  if(one) one.onclick=function(){ openSingleDownload(); };
}

/* 打开单篇下载面板 */
function openSingleDownload(){
  if(!FULL){ toast('全文仍在加载，请稍候'); return; }
  $('sheetMask')._batch=false;
  restoreDownloadSheet();
  $('dlName').textContent = curCase.label+' '+curCase.title;
  $('sheetMask').classList.add('show');
}

/* ---------- 收藏 ---------- */
function toggleFav(){
  if(!curCase) return;
  var i=favs.indexOf(curCase.id);
  if(i>=0){ favs.splice(i,1); toast('已取消收藏'); }
  else { favs.push(curCase.id); toast('已收藏'); }
  saveFavs();
  $('dtFav').textContent = i>=0?'☆':'★';
  render();
}

/* ---------- 下载 ---------- */
function buildMarkdown(){
  var c=curCase, secs=FULL[c.id]||{};
  var md='# '+c.label+'：'+c.title+'\n\n';
  md+='> '+c.org+'　'+c.batch+'　'+c.date+'　'+c.status+'\n\n';
  if(c.kw) md+='**关键词**：'+c.kw+'\n\n';
  var order=['关键词','裁判要点','要旨','基本案情','检察机关履职过程','检察履职情况','诉讼过程','裁判结果','监督结果','处理结果','裁判理由','指导意义','警示与指导意义','相关法条'];
  var seen={};
  order.forEach(function(k){ if(secs[k]&&!seen[k]){ md+='## '+k+'\n\n'+secs[k]+'\n\n'; seen[k]=1; } });
  Object.keys(secs).forEach(function(k){ if(!seen[k]&&secs[k]){ md+='## '+k+'\n\n'+secs[k]+'\n\n'; seen[k]=1; } });
  md+='---\n\n官方原文：'+c.src+'\n';
  return md;
}
function singleFileName(ext){
  return curCase.label+' '+curCase.title.replace(/[\\/:*?"<>|]/g,'').slice(0,30)+'.'+ext;
}
function downloadMD(){
  var md=buildMarkdown();
  var name=singleFileName('md');
  if(window.AndroidDownload && window.AndroidDownload.saveSingle){
    $('sheetMask').classList.remove('show');
    toast('正在保存 Markdown…');
    try{ window.AndroidDownload.saveSingle(name, md, 'md'); }catch(e){ toast('保存失败：'+e.message); }
    return;
  }
  var blob=new Blob([md],{type:'text/markdown;charset=utf-8'});
  var a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=name;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(function(){URL.revokeObjectURL(a.href);},1000);
  $('sheetMask').classList.remove('show'); toast('Markdown 已开始下载');
}
function buildPrintHtml(md,title){
  var body=md.replace(/^#\s+.+\n+/, '')
    .replace(/^##\s+(.+)$/gm,'<h2>$1</h2>')
    .replace(/^>\s+(.+)$/gm,'<p style="color:#666;font-size:12px">$1</p>')
    .replace(/\*\*(.+?)\*\*/g,'<b>$1</b>')
    .split(/\n{2,}/).map(function(p){ if(/^<h2>/.test(p))return p; return '<p>'+p.replace(/\n/g,'<br>')+'</p>'; }).join('\n');
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>'+esc(title)+'</title>'+
    '<style>body{font-family:"PingFang SC","Microsoft YaHei",serif;line-height:1.8;max-width:720px;margin:32px auto;padding:0 20px;color:#222}'+
    'h1{font-size:22px;border-bottom:2px solid #8b1a1a;padding-bottom:10px}h2{font-size:16px;color:#8b1a1a;margin-top:24px}'+
    'p{margin:8px 0;font-size:14px}@media print{body{margin:0}}</style></head><body>'+
    '<h1>'+esc(title)+'</h1>'+body+'</body></html>';
}
function downloadPDF(){
  var md=buildMarkdown();
  $('sheetMask').classList.remove('show');
  var title=(curCase.label+'：'+curCase.title).replace(/[&<>]/g,'');
  var printHtml=buildPrintHtml(md,title);
  if(window.AndroidDownload && window.AndroidDownload.printSingle){
    toast('正在生成 PDF…');
    try{ window.AndroidDownload.printSingle(title, printHtml); }catch(e){ toast('生成失败：'+e.message); }
    return;
  }
  var w=window.open('','_blank');
  if(!w){ toast('请允许弹出窗口以生成 PDF'); return; }
  w.document.write(printHtml);
  w.document.close();
  setTimeout(function(){ w.focus(); w.print(); },400);
  toast('在打印窗口中选择"另存为 PDF"');
}

/* ---------- 一键下载全部 ---------- */
function batchDownload(){
  $('dlName').textContent='全部 545 篇指导性案例（含封面、目录、页码）';
  // 复用下载面板，换成全量选项
  var sheet=$('sheetMask');
  sheet.classList.add('show');
  var md=$('dlMd'), pdf=$('dlPdf');
  md.querySelector('.tx b').textContent='Markdown 格式（全量 .md）';
  md.querySelector('.tx small').textContent='含封面与目录，全部案例合并为一个文件';
  pdf.querySelector('.tx b').textContent='PDF 格式（全量 .pdf）';
  pdf.querySelector('.tx small').textContent='含封面、目录与页码，A4 排版';
  sheet._batch=true;
}
function restoreDownloadSheet(){
  var md=$('dlMd'), pdf=$('dlPdf');
  md.querySelector('.tx b').textContent='Markdown 格式';
  md.querySelector('.tx small').textContent='.md 文件，适合笔记/存档';
  pdf.querySelector('.tx b').textContent='PDF 格式';
  pdf.querySelector('.tx small').textContent='调用系统打印，可另存为 PDF';
}

/* 下载全量文件（预生成的带封面页码文件） */
function downloadAll(type){
  $('sheetMask').classList.remove('show');
  $('sheetMask')._batch=false;
  // APK 内：调用原生保存接口
  if(window.AndroidDownload && window.AndroidDownload.downloadAll){
    toast('正在保存全量 '+(type==='md'?'Markdown':'PDF')+' 文件…');
    try{ window.AndroidDownload.downloadAll(type); }catch(e){ toast('保存失败：'+e.message); }
    return;
  }
  // 网页版：普通下载
  var url = type==='md' ? 'downloads/全部指导性案例.md' : 'downloads/全部指导性案例.pdf';
  toast('正在下载全量 '+(type==='md'?'Markdown':'PDF')+' 文件…');
  var a=document.createElement('a');
  a.href=url; a.download='全部指导性案例.'+type;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
}

/* ---------- 事件绑定 ---------- */
function bind(){
  $('updCheck').onclick=runManualCheck;
  $('updDo').onclick=doUpdate;
  $('updX').onclick=hideUpdateBar;
  $('appUpdDo').onclick=doAppUpdate;
  $('appUpdX').onclick=function(){ $('appUpdBar').classList.remove('show'); };
  $('batchDownload').onclick=batchDownload;
  $('searchBtn').onclick=doSearch;
  $('searchInput').onkeydown=function(ev){ if(ev.key==='Enter'){ doSearch(); } };
  $('searchInput').oninput=function(){ $('clearBtn').style.display=this.value?'block':'none'; };
  $('clearBtn').onclick=function(){ $('searchInput').value=''; $('clearBtn').style.display='none'; doSearch(); };
  Array.prototype.forEach.call($('tabs').querySelectorAll('button'),function(b){
    b.onclick=function(){
      Array.prototype.forEach.call($('tabs').querySelectorAll('button'),function(x){x.classList.remove('on');});
      b.classList.add('on'); state.org=b.dataset.org; state.cause='全部'; state.page=1;
      renderFilters(); render();
    };
  });
  $('dtBack').onclick=closeDetail;
  $('dtFav').onclick=toggleFav;
  $('dtDownload').onclick=function(){ openSingleDownload(); };
  $('dlMd').onclick=function(){ if($('sheetMask')._batch){ downloadAll('md'); } else { downloadMD(); } };
  $('dlPdf').onclick=function(){ if($('sheetMask')._batch){ downloadAll('pdf'); } else { downloadPDF(); } };
  function closeSheet(){ $('sheetMask').classList.remove('show'); $('sheetMask')._batch=false; }
  $('dlCancel').onclick=closeSheet;
  $('sheetMask').onclick=function(ev){ if(ev.target===this) closeSheet(); };
  // 安卓返回键
  window.addEventListener('popstate',function(){
    if($('detail').classList.contains('show')){ closeDetail(); history.pushState(null,'',location.href); }
  });
  history.pushState(null,'',location.href);
}
function doSearch(){
  state.query=$('searchInput').value.trim();
  state.page=1;
  if(state.query) history.pushState({s:1},'',location.href);
  if(state.query && !SEARCH_IDX){
    // 首次检索：先加载全文索引再渲染
    $('list').innerHTML='<div class="loading-tip"><span class="spin"></span>正在建立全文检索…</div>';
    ensureSearchIndex(render);
  }else{
    render();
  }
  $('searchInput').blur();
}

init();
// 启动后静默检查远程数据与应用版本（延迟以免影响首屏）
setTimeout(function(){ checkUpdate(true); checkAppUpdate(true); }, 1200);
})();

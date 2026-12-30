/* 两高指导案例库网页端前端（按法答网 UI 重构）
 * 案例通道动态：前端直连官网公开数据源，启动时拉取最新批次并合并本地缓存；
 * 老案例带缓存秒开，最新案例始终从官网拉取。默认按最新案例往前排列。
 */
(function(){
'use strict';
var $ = function(id){ return document.getElementById(id); };
/* 资源版本戳：与 index.html 的 window.__STAMP__ 一致。
   发布时由 scripts/release.py 统一刷新，确保新版 HTML 不会加载旧缓存的 JS/数据/图样。
   带版本号的资源可被浏览器长期缓存，改版即改名，不会出现新旧文件混用。 */
var STAMP = window.__STAMP__ || 'dev';
document.addEventListener('click',function(e){
  var target=e.target;
  var btn=target&&target.closest?target.closest('[data-tab]'):null;
  if(!btn||btn.disabled) return;
  e.preventDefault();
  if(typeof switchTab==='function') switchTab(btn.dataset.tab);
},true);

/* 安卓原生文件桥：保存文本/二进制、下载远程文件、打开、删除、列出下载目录。
 * 新壳回调统一为 window.__gcFileCallback(id, json)；旧 GCNative 同步/Promise 接口做兼容。 */
var GCFile = (function(){
  // 原生壳可能在页面脚本执行前注册 window.GCFile。本文件末尾还会把
  // window.GCFile 覆盖为 Promise 封装，因此必须先保留原生对象。
  var injectedJavaBridge = (function(){
    try {
      var b = window.GCFile;
      if (b && typeof b === 'object' && typeof b.saveText === 'function') return b;
    } catch (e) {}
    return null;
  })();
  var seq = 0, callbacks = {};
  var GC_BRIDGE_VERSION = '1.64';
  var GC_APP_BUILD_NAME = "1.64";
  var GC_APP_BUILD_CODE = 38;
  var MIME = {
    pdf:'application/pdf', docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    md:'text/markdown;charset=utf-8', csv:'text/csv;charset=utf-8',
    json:'application/json;charset=utf-8', txt:'text/plain;charset=utf-8', html:'text/html;charset=utf-8'
  };
  function extOf(name){ var m=/\.([a-z0-9]{1,8})$/i.exec(String(name||'')); return m?m[1].toLowerCase():''; }
  function mimeOf(name, fallback){ return MIME[extOf(name)] || fallback || 'application/octet-stream'; }
  function isTextMime(mime, name){
    var e=extOf(name);
    return /^(text\/|application\/(json|csv|markdown|x-web-sequence))/i.test(mime||'') ||
      ['md','csv','json','txt','html'].indexOf(e)>=0;
  }
  function normalize(v){
    if(v && typeof v==='object'){
      if(typeof v.ok==='boolean') return v;
      return Object.assign({ok:true},v);
    }
    return {ok:true, result:v};
  }
  function fail(id, msg){
    var cb=callbacks[id]; if(!cb) return;
    clearTimeout(cb.timer); delete callbacks[id];
    cb.reject(new Error(msg||'原生文件操作失败'));
  }
  window.__gcFileCallback=function(id, json){
    var cb=callbacks[id]; if(!cb) return;
    clearTimeout(cb.timer); delete callbacks[id];
    var res;
    try{
      if(json && typeof json==='object') res=normalize(json);
      else res=normalize(JSON.parse(json||'{}'));
    }catch(e){ res={ok:false,msg:'原生返回结果解析失败'}; }
    if(res.ok) cb.resolve(res); else cb.reject(new Error(res.msg||res.message||'原生文件操作失败'));
  };
  function rawBridges(){
    var list = [
      injectedJavaBridge,
      window.GCNative,
      window.GCAndroid,
      window.AndroidDownload
    ].filter(Boolean);
    var seen = [];
    return list.filter(function(b){
      if (seen.indexOf(b) >= 0) return false;
      seen.push(b);
      return true;
    });
  }
  function legacyCallback(b, method, name, timeoutMs, invokeNative){
    return new Promise(function(resolve, reject){
      var done = false;
      var cbName = '__gcLegacyCb_' + (++seq) + '_' + Date.now().toString(36);
      var timer = setTimeout(function(){
        if (done) return;
        done = true;
        try { delete window[cbName]; } catch (e) { window[cbName] = undefined; }
        reject(new Error(method + ' 超时'));
      }, timeoutMs || 120000);
      window[cbName] = function(ok, message){
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { delete window[cbName]; } catch (e) { window[cbName] = undefined; }
        if (ok === false || (typeof ok === 'string' && /^error:/i.test(ok))) {
          reject(new Error(String(message || ok || method + ' 失败').replace(/^error:/i, '')));
        } else {
          resolve({ ok:true, name:name, path:message || '', result:ok });
        }
      };
      try { invokeNative(cbName); }
      catch (e) {
        clearTimeout(timer);
        try { delete window[cbName]; } catch (err) { window[cbName] = undefined; }
        reject(e);
      }
    });
  }
  function adaptBridge(b){
    if (!b || b.__gcLegacyAdapter) return b;
    var a = Object.create(b);
    a.__gcOriginalBridge = b;
    a.__gcLegacyAdapter = true;

    // 2026-12 旧 APK 的 AndroidDownload.saveSingle(name, text, ext) 是同步方法，
    // 没有新壳的 saveText(name,text,mime,callbackId) 回调。
    if (typeof a.saveText !== 'function' && typeof b.saveSingle === 'function') {
      a.saveText = function(name, text, mime){
        var ext = extOf(name) || extOf(mime) || 'txt';
        return new Promise(function(resolve, reject){
          var ret;
          try { ret = b.saveSingle(String(name), String(text), ext); }
          catch (e) { reject(e); return; }
          if (ret === false) reject(new Error('原生文本保存失败'));
          else resolve({ ok:true, name:name, path:name, result:ret });
        });
      };
    }

    // 旧 APK 只有 savePdf(name, base64, callbackName)，且回调参数是
    // (ok, message)。DOCX 等非 PDF 二进制不能伪装成 PDF 写入。
    if (typeof a.saveBase64 !== 'function' && typeof b.savePdf === 'function') {
      a.saveBase64 = function(name, base64, mime){
        if (!/pdf/i.test(mime || name || '')) {
          return Promise.reject(new Error('当前旧版安卓壳仅支持直接保存 PDF；Word 请升级到含通用文件写入接口的新版本'));
        }
        return legacyCallback(b, 'savePdf', name, 120000, function(cbName){
          b.savePdf(String(name), String(base64), cbName);
        });
      };
    }
    return a;
  }
  function bridges(){
    return rawBridges().map(adaptBridge);
  }
  function native(method){
    // GCFile 是本文件的 Promise 封装；真实安卓桥可能叫 GCFile（旧壳）、
    // GCNative、GCAndroid 或 AndroidDownload。不同壳的方法可能分散在多个对象，
    // 因此按当前方法选择包含该方法的桥。
    var list = bridges();
    if (method) {
      for (var i = 0; i < list.length; i++) {
        if (typeof list[i][method] === 'function') return list[i];
      }
    }
    return list[0] || null;
  }
  function bridgeLog(message){
    try { if (typeof clog === 'function') clog('[原生桥] ' + message); } catch (e) {}
  }
  function argSummary(args){
    var name = '', chars = 0;
    for (var i = 0; i < (args || []).length; i++) {
      var v = args[i];
      if (typeof v === 'string') {
        if (!name && /\.(md|docx?|csv|pdf|txt|json)$/i.test(v)) name = v.split('/').pop();
        chars += v.length;
      } else if (v && typeof v === 'object') {
        try { chars += JSON.stringify(v).length; } catch (e) {}
      }
    }
    return (name ? name + '，' : '') + '约' + chars + '字符';
  }
  function hasMethod(names){
    if(typeof names==='string') names=[names];
    var list=bridges();
    for(var i=0;i<names.length;i++){
      for(var j=0;j<list.length;j++){
        if(typeof list[j][names[i]]==='function') return names[i];
      }
    }
    return null;
  }
  function waitForNative(method,timeout){
    return new Promise(function(resolve){
      var started=Date.now(), max=timeout==null?3000:timeout;
      (function check(){
        var b=native(method);
        if(b&&(!method||typeof b[method]==='function')) return resolve(b);
        if(Date.now()-started>=max) return resolve(null);
        setTimeout(check,50);
      })();
    });
  }
  var GC_CALLBACK_ARITIES = {
    saveText: 4,
    saveBase64: 4,
    saveUrl: 4,
    downloadApk: 4,
    openFile: 4,
    shareFile: 4,
    deleteFile: 3,
    listFiles: 1,
    requestStoragePermission: 1,
    writeCacheChunk: 4,
    saveCacheAs: 4,
    writeBinaryChunk: 6,
    generatePdf: 5,
    generateDocx: 5,
    generatePdfFromCache: 5,
    generateDocxFromCache: 5
  };
  function gcShouldAppendCallback(method, args, fn) {
    if (Object.prototype.hasOwnProperty.call(GC_CALLBACK_ARITIES, method)) {
      return args.length === GC_CALLBACK_ARITIES[method] - 1;
    }
    var arity = (fn && typeof fn.length === 'number') ? fn.length : 0;
    return arity >= args.length + 1;
  }
  async function invoke(method, args, timeout, forcedId){
    var b=await waitForNative(method, timeout===0?3000:Math.min(Math.max(timeout||30000,3000),600000));
    var summary=argSummary(args);
    return new Promise(function(resolve,reject){
      if(!b || typeof b[method]!=='function'){
        bridgeLog('缺少方法 '+method+'（'+summary+'），桥对象='+(native()?'已注入':'未注入'));
        reject(new Error('当前安卓版本不支持该文件操作：'+method));
        return;
      }
      var id=forcedId||('gcfile_'+(++seq)+'_'+Date.now().toString(36));
      bridgeLog('调用 '+method+'（'+summary+'，回调ID='+id+'）');
      var settled=false;
      function done(ok, valueOrError){
        if(settled) return;
        settled=true;
        clearTimeout(timer);
        delete callbacks[id];
        if(ok){
          bridgeLog('成功 '+method+'（'+summary+'）');
          resolve(valueOrError);
        }else{
          var err=valueOrError instanceof Error ? valueOrError : new Error(String(valueOrError));
          bridgeLog('失败 '+method+'：'+err.message);
          reject(err);
        }
      }
      var timer=timeout===0?null:setTimeout(function(){
        done(false,new Error('操作超时，请检查文件权限或存储空间'));
      }, timeout||30000);
      callbacks[id]={resolve:function(v){done(true,normalize(v));},reject:function(e){done(false,e);},timer:timer};
      var fn=b[method];
      var callbackReady=gcShouldAppendCallback(method,args,fn);
      var arity=callbackReady ? args.length+1 : ((fn&&fn.length)||args.length);
      try{
        if(arity>=(args.length+1)){
          fn.apply(b.__gcOriginalBridge || b, args.concat([id]));
        }else{
          var ret=fn.apply(b.__gcOriginalBridge || b,args);
          if(ret && typeof ret.then==='function'){
            ret.then(function(v){ done(true,v); },function(e){ done(false,e); });
          }else done(true,ret);
        }
      }catch(e){
        var nativeErr=e instanceof Error?e:new Error(String(e));
        try{
          var argTypes=args.map(function(x){return x===null?'null':typeof x;}).join(',');
          nativeErr.message += ' [nativeArity='+arity+', argTypes='+argTypes+']';
        }catch(typeErr){}
        done(false,nativeErr);
      }
    });
  }
  function readAs(blob, asDataUrl){
    return new Promise(function(resolve,reject){
      var fr=new FileReader();
      fr.onload=function(){ resolve(fr.result); };
      fr.onerror=function(){ reject(new Error('读取本地文件失败')); };
      if(asDataUrl) fr.readAsDataURL(blob); else fr.readAsText(blob);
    });
  }
  function saveTextViaJson(name, text, mime, retried){
    if(!(window.GuideExport && typeof window.GuideExport.exportJson==='function')){
      return Promise.reject(new Error('GuideExport 原生 JSON 通道未注入'));
    }
    var payload={action:'saveText',name:name,text:text,mime:mime};
    return new Promise(function(resolve,reject){
      var raw;
      try{ raw=window.GuideExport.exportJson(JSON.stringify(payload)); }
      catch(e){ reject(e); return; }
      var result;
      try{ result=typeof raw==='string'?JSON.parse(raw):raw; }
      catch(e){ reject(new Error('原生保存返回无法解析')); return; }
      if(result && result.ok){ resolve(result); return; }
      var code=result && result.code;
      if(code==='NEED_STORAGE_PERMISSION' && !retried){
        Promise.resolve(invoke('requestStoragePermission',[]))
          .then(function(){ return saveTextViaJson(name,text,mime,true); })
          .then(resolve,reject);
      }else{
        reject(new Error((result&&(result.msg||result.error||result.message))||'原生保存失败'));
      }
    });
  }
  function saveText(name, text, mime){
    if(!name || String(name).trim()==='') return Promise.reject(new Error('缺少导出文件名'));
    if(text==null) text='';
    var m=hasMethod(['saveText','saveFile']);
    if(m==='saveText'){
      if(window.GuideExport && typeof window.GuideExport.exportJson==='function'){
        return saveTextViaJson(name,String(text),mime||mimeOf(name),false);
      }
      return invoke('saveText',[name,String(text),mime||mimeOf(name)],60000);
    }
    if(m==='saveFile') return invoke('saveFile',[name,String(text),mime||mimeOf(name)],60000);
    return Promise.reject(new Error('当前安卓版本不支持保存文本文件'));
  }
  function saveBase64(name, base64, mime){
    var m=hasMethod(['saveBase64','saveFile','savePdf']);
    if(m==='saveBase64') return invoke('saveBase64',[name,String(base64),mime||mimeOf(name)],120000);
    if(m==='saveFile') return invoke('saveFile',[name,String(base64),mime||mimeOf(name)],120000);
    if(m==='savePdf' && /pdf/i.test(mime||name)) return invoke('savePdf',[name,String(base64)],120000);
    return Promise.reject(new Error('当前安卓版本不支持保存二进制文件'));
  }
  function saveBlob(blob, name){
    var mime=(blob&&blob.type)||mimeOf(name);
    if(!blob) return Promise.reject(new Error('文件内容为空'));
    if(isTextMime(mime,name)){
      return blob.text().then(function(text){ return saveText(name,text,mime); });
    }
    return readAs(blob,true).then(function(dataUrl){
      var b64=String(dataUrl).indexOf(',')>=0?String(dataUrl).split(',').slice(1).join(','):String(dataUrl);
      return saveBase64(name,b64,mime);
    });
  }
  function saveUrl(url,name,mime){
    var m=hasMethod(['saveUrl','downloadUrl','downloadFile','downloadAll']);
    if(!m) return Promise.reject(new Error('当前安卓版本不支持下载远程文件'));
    var id='gcurl_'+(++seq)+'_'+Date.now().toString(36);
    var p;
    if(m==='saveUrl') p=invoke('saveUrl',[url,name,mime||mimeOf(name)],0,id);
    else if(m==='downloadUrl') p=invoke('downloadUrl',[url,name,mime||mimeOf(name)],0,id);
    else if(m==='downloadFile') p=invoke('downloadFile',[url,name,mime||mimeOf(name)],0,id);
    else if(m==='downloadAll') p=invoke('downloadAll',[name,url],0,id);
    else return Promise.reject(new Error('下载接口不可用'));
    p.downloadId=id;
    return p;
  }
  function downloadApk(url,name,onProgress){
    var m=hasMethod('downloadApk');
    if(!m) return Promise.reject(new Error('当前安卓版本不支持应用内 APK 下载'));
    var id='gcapk_'+(++seq)+'_'+Date.now().toString(36);
    window.__gcApkProgress=function(cbId,payload){
      if(cbId!==id||!onProgress) return;
      try{ onProgress(typeof payload==='string'?JSON.parse(payload):payload); }catch(e){}
    };
    // id 由 invoke 统一追加；若把回调 ID 也放进 args，旧版参数判断会把它当成“无回调同步方法”，
    // 立即用 undefined 结束 Promise，导致真实下载还没开始就报“未返回安装包路径”。
    var p=invoke('downloadApk',[url,name||'update.apk','application/vnd.android.package-archive'],600000,id);
    var cleanup=function(){ try{ delete window.__gcApkProgress; }catch(e){ window.__gcApkProgress=undefined; } };
    p.then(cleanup,cleanup);
    return p;
  }
  function cancelDownload(id){
    if(!id) return Promise.resolve({ok:true,cancelled:true});
    var m=hasMethod(['cancelDownload','cancelUrl','cancelTask']);
    if(m==='cancelDownload') return invoke('cancelDownload',[id],10000);
    if(m==='cancelUrl') return invoke('cancelUrl',[id],10000);
    if(m==='cancelTask') return invoke('cancelTask',[id],10000);
    return Promise.reject(new Error('当前安卓版本不支持取消下载'));
  }
  function open(target,mime,name){
    var m=hasMethod(['openFile','openDownloadFile','openDownload','openPdf','openUrl']);
    if(!m) return Promise.reject(new Error('当前安卓版本不支持打开文件'));
    if(m==='openFile') return invoke('openFile',[target,mime||mimeOf(name),name||''],30000);
    if(m==='openPdf') return invoke('openPdf',[target,name||''],30000);
    if(m==='openUrl') return invoke('openUrl',[target,mime||mimeOf(name),name||''],30000);
    if(m==='openDownloadFile') return invoke('openDownloadFile',[target,name||''],30000);
    return invoke('openDownload',[name||target],30000);
  }
  function readText(target,name){
    var m=hasMethod(['readText','readFileText']);
    if(!m) return Promise.reject(new Error('当前版本不支持读取文本文件'));
    return invoke(m,[target,name||''],60000).then(function(r){ return r.text||''; });
  }
  function share(target,mime,name){
    var m=hasMethod(['shareFile','shareDownload']);
    if(!m) return Promise.reject(new Error('当前版本不支持系统分享'));
    return invoke(m,[target,mime||mimeOf(name),name||''],30000);
  }
  function generatePdf(title,name,casesJson,taskId){
    var m=hasMethod(['generatePdf','exportPdfNative','createPdf']);
    if(!m) return Promise.reject(new Error('当前安卓版本不支持原生 PDF 生成'));
    var args=[title,name,casesJson];
    var arity=native(m)&&typeof native(m)[m]==='function'?native(m)[m].length:0;
    if(m==='generatePdf'&&taskId&&arity>=5) args.push(taskId);
    return invoke(m,args,0,taskId);
  }
  function generateDocx(title,name,casesJson,taskId){
    var m=hasMethod(['generateDocx']);
    if(!m) return Promise.reject(new Error('当前安卓版本不支持 Word 生成'));
    var args=[title,name,casesJson];
    var arity=native(m)&&typeof native(m)[m]==='function'?native(m)[m].length:0;
    if(taskId&&arity>=5) args.push(taskId);
    return invoke(m,args,0,taskId);
  }
  function generateDocxFromCache(title,name,cacheId,taskId){
    if(!hasMethod('generateDocxFromCache')) return Promise.reject(new Error('当前安卓版本不支持分块 Word 生成'));
    return invoke('generateDocxFromCache',[title,name,cacheId,taskId],0,taskId);
  }
  function writeCacheChunk(cacheId,text,append){
    if(!hasMethod('writeCacheChunk')) return Promise.reject(new Error('当前安卓版本不支持分块写入'));
    return invoke('writeCacheChunk',[cacheId,String(text||''),!!append],120000);
  }
  function saveCacheAs(cacheId,name,mime){
    if(!hasMethod('saveCacheAs')) return Promise.reject(new Error('当前安卓版本不支持缓存文件转存'));
    return invoke('saveCacheAs',[cacheId,name,mime||mimeOf(name)],120000);
  }
  function generatePdfFromCache(title,name,cacheId,taskId){
    if(!hasMethod('generatePdfFromCache')) return Promise.reject(new Error('当前安卓版本不支持分块原生 PDF'));
    return invoke('generatePdfFromCache',[title,name,cacheId,taskId],0,taskId);
  }
  function writeTextInChunks(cacheId,text,onProgress,isCancelled){
    var chunkSize=120000, total=String(text||'').length, i=0, first=true;
    function step(){
      if(isCancelled&&isCancelled()) return Promise.reject(new Error('CANCELLED'));
      if(i>=total){ return Promise.resolve(); }
      var end=Math.min(i+chunkSize,total);
      var part=text.slice(i,end);
      i=end;
      if(onProgress) onProgress(i,total);
      return writeCacheChunk(cacheId,part,!first).then(function(){
        first=false;
        return new Promise(function(r){ setTimeout(r,0); }).then(step);
      });
    }
    return step();
  }
  function remove(target,name){
    var m=hasMethod(['deleteFile','deleteDownloadFile','removeDownloadFile']);
    if(!m) return Promise.reject(new Error('当前安卓版本不支持删除系统文件'));
    if(m==='deleteFile') return invoke('deleteFile',[target,name||''],30000);
    if(m==='deleteDownloadFile') return invoke('deleteDownloadFile',[target,name||''],30000);
    return invoke('removeDownloadFile',[name||target],30000);
  }
  function list(){
    var m=hasMethod(['listFiles','listDownloads','getDownloadFiles']);
    if(!m) return Promise.reject(new Error('当前安卓版本不支持列出下载文件'));
    return invoke(m,[],20000).then(function(r){
      var files=r.files||r.items||r.data||(Array.isArray(r)?r:[]);
      return Array.isArray(files)?files:[];
    });
  }
  function supported(){
    return !!(native() && (hasMethod(['saveText','saveBase64','saveUrl','saveFile','savePdf']) ||
      hasMethod(['deleteFile','deleteDownloadFile']) || hasMethod(['openFile','openDownload'])));
  }
  return {
    version:GC_BRIDGE_VERSION,
    arity:function(name){ var f=native(name); return f ? f.length : -1; },
    get supported(){ return supported(); },
    get isNative(){ return !!native(); },
    ready:waitForNative,
    hasMethod:hasMethod, mimeFor:mimeOf, isText:isTextMime,
    saveText:saveText, saveBase64:saveBase64, saveBlob:saveBlob, saveUrl:saveUrl, downloadApk:downloadApk, cancelDownload:cancelDownload,
    open:open, readText:readText, share:share, generatePdf:generatePdf,
    generateDocx:generateDocx, generateDocxFromCache:generateDocxFromCache,
    writeCacheChunk:writeCacheChunk, saveCacheAs:saveCacheAs,
    generatePdfFromCache:generatePdfFromCache, writeTextInChunks:writeTextInChunks,
    remove:remove, list:list, invoke:invoke
  };
})();
try { window.GCFile = GCFile; } catch (e) {}

var LS = {
  get:function(k,d){ try{ var v=localStorage.getItem(k); return v===null?d:JSON.parse(v); }catch(e){ return d; } },
  set:function(k,v){ try{ localStorage.setItem(k,JSON.stringify(v)); return true; }catch(e){ return false; } },
  remove:function(k){ try{ localStorage.removeItem(k); }catch(e){} }
};
try{
  if(!localStorage.getItem('gc_legacy_favs_migrated_v1')){
    var legacyFavs=JSON.parse(localStorage.getItem('gc_favs')||'[]');
    var currentFavs=JSON.parse(localStorage.getItem('gc_favorites_v1')||'[]');
    if(!Array.isArray(currentFavs)) currentFavs=[];
    if(Array.isArray(legacyFavs)&&legacyFavs.length){
      var migratedSeen={};
      currentFavs.forEach(function(x){
        var id=(x&&typeof x==='object')?x.id:x;
        if(id!==null&&id!==undefined) migratedSeen[String(id)]=1;
      });
      legacyFavs.forEach(function(id){
        var key=String(id);
        if(id!==null&&id!==undefined&&!migratedSeen[key]){
          currentFavs.push(id);
          migratedSeen[key]=1;
        }
      });
      localStorage.setItem('gc_favorites_v1',JSON.stringify(currentFavs));
    }
    localStorage.setItem('gc_legacy_favs_migrated_v1',JSON.stringify({version:1,at:new Date().toISOString()}));
  }
}catch(e){}
function isValidCaseCache(v){
  return Array.isArray(v)&&v.length>0&&v.some(function(a){
    return a&&typeof a==='object'&&(a.id||a.title)&&(a.title||a.label);
  });
}
var META = window.CASES_META || {};
var DEFAULT_SOURCES = [{"name":"最高法 · 第50批指导性案例","url":"https://www.court.gov.cn/zixun/xiangqing/521161.html","kind":"article","enabled":true},{"name":"最高检 · 第64批指导性案例","url":"https://www.spp.gov.cn/spp/xwfbh/dxal/202611/t20261121_741571.shtml","kind":"article","enabled":true},{"name":"最高法 · 要闻栏目（自动发现文章）","url":"https://www.court.gov.cn/zixun/","kind":"column","enabled":false},{"name":"最高检 · 典型案例栏目（自动发现文章）","url":"https://www.spp.gov.cn/spp/xwfbh/dxal/","kind":"column","enabled":false}];
var BUILTIN = window.CASES_DATA || window.CASES_INDEX || [];
/* 兜底：索引文件缺失或加载失败时（CDN 未同步、被拦截），退回同步加载全文，避免列表空白 */
if(!BUILTIN.length && location.protocol!=='file:'){
  try{ document.write('<script src="data.js?v='+STAMP+'"><\/script>'); }catch(e){}
  BUILTIN = window.CASES_DATA || [];
}
var APP_BUILD_NAME = String(
  window.GC_APP_BUILD_NAME ||
  (isAndroidNative() && window.GCFile && GCFile.version) ||
  META.appVersion ||
  ''
);
var APP_BUILD_CODE = parseInt(
  window.GC_APP_BUILD_CODE ||
  window.GC_APP_VERSION_CODE ||
  META.appVersionCode ||
  '0',
  10
) || 0;
function isAndroidNative(){
  if(!window.GCFile) return false;
  var value=GCFile.isNative;
  if(typeof value==='function'){
    try{ return !!value.call(GCFile); }catch(e){ return false; }
  }
  return !!value;
}
function appVersionLabel(){
  if (APP_BUILD_NAME) {
    return 'v' + APP_BUILD_NAME + (APP_BUILD_CODE ? ' (' + APP_BUILD_CODE + ')' : '');
  }
  return isAndroidNative() ? '安卓版' : '网页版';
}
function formatBytes(bytes){
  bytes = Number(bytes) || 0;
  if (bytes < 1024) return bytes + ' B';
  var units = ['KB','MB','GB'];
  var value = bytes / 1024, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return value.toFixed(value >= 100 ? 0 : 1) + ' ' + units[i];
}
/* GC:DEFAULT_BEGIN */
var DEFAULT_EXPORTS = [
  {name:'全部指导性案例.pdf', file:'全部指导性案例.pdf', size:5761933, main:true, org:'全部', fmt:'pdf', src:'公文排版全册 PDF'},
  {name:'全部指导性案例.docx', file:'全部指导性案例.docx', size:1544731, main:true, org:'全部', fmt:'docx', src:'公文排版全册 Word'},
  {name:'全部指导性案例.md', file:'全部指导性案例.md', size:4777819, main:true, org:'全部', fmt:'md', src:'全册 Markdown'},
  {name:'最高人民法院指导性案例全册.pdf', file:'最高人民法院指导性案例全册.pdf', size:3297891, org:'最高法', fmt:'pdf', src:'公文排版全册 PDF'},
  {name:'最高人民法院指导性案例全册.docx', file:'最高人民法院指导性案例全册.docx', size:804818, org:'最高法', fmt:'docx', src:'公文排版全册 Word'},
  {name:'最高人民法院指导性案例全册.md', file:'最高人民法院指导性案例全册.md', size:2407492, org:'最高法', fmt:'md', src:'全册 Markdown'},
  {name:'最高人民检察院指导性案例全册.pdf', file:'最高人民检察院指导性案例全册.pdf', size:3273818, org:'最高检', fmt:'pdf', src:'公文排版全册 PDF'},
  {name:'最高人民检察院指导性案例全册.docx', file:'最高人民检察院指导性案例全册.docx', size:778750, org:'最高检', fmt:'docx', src:'公文排版全册 Word'},
  {name:'最高人民检察院指导性案例全册.md', file:'最高人民检察院指导性案例全册.md', size:2370594, org:'最高检', fmt:'md', src:'全册 Markdown'}
];
/* GC:DEFAULT_END */

/* 离线公文排版成品：整册导出直接下载，手机上不再逐篇重排 */
/* GC:STATIC_BEGIN */
var STATIC_FULL = {
  'all': [{fmt:'pdf',file:'全部指导性案例.pdf',size:5761933,count:557},{fmt:'docx',file:'全部指导性案例.docx',size:1544731,count:557},{fmt:'md',file:'全部指导性案例.md',size:4777819,count:557}],
  '最高法': [{fmt:'pdf',file:'最高人民法院指导性案例全册.pdf',size:3297891,count:291},{fmt:'docx',file:'最高人民法院指导性案例全册.docx',size:804818,count:291},{fmt:'md',file:'最高人民法院指导性案例全册.md',size:2407492,count:291}],
  '最高检': [{fmt:'pdf',file:'最高人民检察院指导性案例全册.pdf',size:3273818,count:266},{fmt:'docx',file:'最高人民检察院指导性案例全册.docx',size:778750,count:266},{fmt:'md',file:'最高人民检察院指导性案例全册.md',size:2370594,count:266}]
};
/* GC:STATIC_END */
var CACHE_KEY='gc_cases_sync_v1', SYNC_TIME_KEY='gc_sync_time_v1', BUILD_KEY='gc_data_build_v1';
var LOG_KEY='gc_client_log_v1', EXPORT_SOURCE_KEY='gc_export_source_v1', DL_KEY='gc_dl_history_v1';
var NOTIF_KEY='gc_notifications_v1', APK_SEEN_PREFIX='gc_apk_seen_v1_';
/* 网页版本地缓存迁移：旧版会把 4.8MB 全文塞进 localStorage，
   每次启动 JSON.parse 数 MB，手机直接卡两三秒，还会挤占 5MB 配额。
   页面本身用带版本号的 data.js 走浏览器 HTTP 缓存，网页端不需要这份缓存；
   只有当用户手动“检查更新”拿到比页面更新的数据时才保留（build 不同时保留）。 */
var cachedCases=null;
(function(){
  var raw=null;
  try{ raw=localStorage.getItem(CACHE_KEY); }catch(e){ raw=null; }
  if(!raw) return;
  if(raw.length>1200000&&!isAndroidNative()){
    var cachedBuild=LS.get(BUILD_KEY,null);
    if(!cachedBuild||cachedBuild===META.build){
      LS.remove(CACHE_KEY); LS.remove(BUILD_KEY);
      return;
    }
  }
  var parsed=LS.get(CACHE_KEY,null);
  if(!isValidCaseCache(parsed)){
    LS.remove(CACHE_KEY);
    return;
  }
  cachedCases=parsed;
})();
/* 索引脚本偶发加载失败（CDN 503/限流）时自动重试，避免白屏且无提示 */
(function(){
  try{
    if(isAndroidNative()||location.protocol==='file:') return;
    if(window.CASES_INDEX||window.CASES_DATA) return;
    var tries=0;
    function showError(){
      var list=document.getElementById('list');
      if(!list) return;
      list.innerHTML='<div class="empty"><div class="ico">📡</div><p>数据加载失败</p>'+
        '<p>网络或 CDN 暂时不可用，请稍后重试</p>'+
        '<button class="lnk" id="gcRetryData" style="margin-top:10px;font-size:13px">重新加载</button></div>';
      var btn=document.getElementById('gcRetryData');
      if(btn) btn.onclick=function(){ tries=0; retry(); };
    }
    function retry(){
      if(window.CASES_INDEX||window.CASES_DATA) return;
      if(tries>=3){ showError(); return; }
      tries++;
      setTimeout(function(){
        var sc=document.createElement('script');
        sc.src='data-index.js?v='+STAMP+'&r='+Date.now();
        sc.onload=function(){
          if(window.CASES_INDEX&&window.CASES_INDEX.length){
            BUILTIN=window.CASES_INDEX;
            if(!S.articles||!S.articles.length||!hasBody(S.articles[0])) S.articles=BUILTIN.slice();
            try{ recalcCauses(); }catch(e){}
            try{ renderFilters(); }catch(e){}
            try{ renderList(); }catch(e){}
            try{ renderPager(); }catch(e){}
          }
        };
        sc.onerror=function(){ retry(); };
        document.head.appendChild(sc);
      }, 1200*tries);
    }
    retry();
  }catch(e){}
})();
var FAV_KEY='gc_favorites_v1', NOTE_KEY='gc_notes_v1', PROGRESS_KEY='gc_read_progress_v1';
var S = {
  articles: cachedCases || BUILTIN,
  state:{ version:META.version||'', data_build:LS.get(BUILD_KEY, null)||META.build||'—',
          last_sync:LS.get(SYNC_TIME_KEY, META.last_sync||''), auto_check:LS.get('gc_auto',true),
          last_export:META.last_export||null },
  sources:(META.sources&&META.sources.length?META.sources:DEFAULT_SOURCES), exports:(META.exports&&META.exports.length?META.exports:DEFAULT_EXPORTS),
  causes:META.causes||{}, log:META.log||[],
  tab:'all', org:'all', cause:'all', sort:'latest', page:1, pageSize:10,
  dlHistoryPage:1, nativeFilePage:1, dlFixedOpen:false, dlHistoryOpen:false, dlScope:'all',
  selected:new Set(), cur:null, rfs:LS.get('gc_rfs',16), theme:LS.get('gc_theme','light'), busy:false,
  fmt:GCFile.isNative?'docx':'pdf', exportIds:[], notified:false,
  favs:LS.get(FAV_KEY,[])||[], notes:LS.get(NOTE_KEY,[])||[], progress:LS.get(PROGRESS_KEY,{})||{},
  exportSource:LS.get(EXPORT_SOURCE_KEY,'dynamic')==='static'?'static':'dynamic',
  notifications:LS.get(NOTIF_KEY,[])||[]
};
document.documentElement.setAttribute('data-theme', S.theme);
/* 网页端不再把全文写进 localStorage：4.8MB JSON 会挤爆 5MB 配额，
   写入时卡住主线程 1~3 秒；全文由带版本号的 data.js 走浏览器 HTTP 缓存。
   安卓壳内仍是 file:// 随包数据，保留旧行为。 */
function cacheFullData(list){
  if(!isAndroidNative()) return false;
  return LS.set(CACHE_KEY,list);
}
function esc(s){ return (s||'').replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }
function escapeRegExp(s){ return String(s||'').replace(/[.*+?^${}()|[\]\\]/g,'\\$&'); }
function uid(prefix){ return prefix+'_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8); }
function nowStr(){ var d=new Date(),p=function(n){return n<10?'0'+n:''+n;};
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes()); }
function clog(msg){
  var line='['+nowStr()+'] '+msg;
  S.log.push(line);
  var client=LS.get(LOG_KEY,[]); client.push(line); LS.set(LOG_KEY,client.slice(-150));
  if($('logBox')) $('logBox').textContent=S.log.slice().reverse().join('\n')||'暂无日志';
}
function toast(tt,td,ic){
  $('toastTt').textContent=tt; $('toastTd').textContent=td||''; $('toastIc').textContent=ic||'✓';
  var t=$('toast'); t.classList.add('show'); clearTimeout(t._t); t._t=setTimeout(function(){t.classList.remove('show');},2500);
}
/* 环境检测：绝不谎报下载成功 */
function inWechat(){ return /MicroMessenger/i.test(navigator.userAgent||''); }
function inMobileWebview(){ return /MicroMessenger|QQ\/|WorkBuddy/i.test(navigator.userAgent||''); }
function canRealDownload(){ return !inMobileWebview(); }
function fmtSize(n){ return n>=1048576?(n/1048576).toFixed(1)+'MB':Math.round(n/1024)+'KB'; }
function dlBlob(text,name,type){
  var blob=new Blob([text],{type:type||'text/plain;charset=utf-8'});
  var url=URL.createObjectURL(blob), a=document.createElement('a');
  a.href=url; a.download=name; document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(function(){URL.revokeObjectURL(url);},5000);
}
function dlStatic(fn){
  var a=document.createElement('a');
  a.href=absStaticUrl(fn);
  a.download=fn; document.body.appendChild(a); a.click(); document.body.removeChild(a);
}

/* ---------- 首屏渲染（本地缓存秒开，动态拉取随后覆盖） ---------- */
function refresh(){
  $('count').textContent=S.articles.length;
  $('verBadge').textContent=appVersionLabel();
  var appDesc=$('appUpDesc');
  if(appDesc){
    appDesc.textContent=isAndroidNative()
      ? '应用内检查更新、下载进度与安装；案例数据版本：'+(S.state.data_build||'—')
      : '网页版可下载安卓 APK；安卓端支持应用内更新。案例数据版本：'+(S.state.data_build||'—');
  }
  $('autoToggleSet').classList.toggle('on',!!S.state.auto_check);
  $('autoDesc').textContent='自动检查、诊断日志与缓存管理';
  $('dataUpDesc').textContent='直连官网公开数据源 · 共 '+S.articles.length+' 篇 · 上次同步 '+(S.state.last_sync||'').slice(5);
  function safeRender(name,fn){
    try{ fn(); }
    catch(err){
      try{ clog('渲染模块失败：'+name+'：'+((err&&err.message)||String(err))); }catch(_){}
      console.error('[GC render]',name,err);
    }
  }
  safeRender('tip',renderTip);
  safeRender('filters',renderFilters);
  safeRender('list',renderList);
  safeRender('pager',renderPager);
  safeRender('downloads',renderDownloads);
  safeRender('sources',renderSources);
  safeRender('log',renderLog);
  safeRender('mine',renderMine);
  renderBell();
}
function notifTimeText(t){
  var s=String(t||'');
  return s.length>=16?s.slice(5,16):s;
}
function saveNotifications(){
  S.notifications=Array.isArray(S.notifications)?S.notifications.slice(0,50):[];
  LS.set(NOTIF_KEY,S.notifications);
  renderBell();
}
function addNotification(input){
  if(!input||!input.id) return null;
  var list=Array.isArray(S.notifications)?S.notifications:[];
  var old=null;
  for(var i=0;i<list.length;i++){ if(list[i]&&list[i].id===input.id){ old=list[i]; break; } }
  var item=Object.assign({
    id:input.id, type:'system', title:'', body:'', time:nowStr(),
    read:false, action:null, actionLabel:'查看'
  },input);
  if(old){
    item.read=old.read;
    item.time=old.time||item.time;
    list[i]=item;
  }else{
    list.unshift(item);
  }
  S.notifications=list.slice(0,50);
  saveNotifications();
  return item;
}
function markNotificationRead(id){
  var changed=false;
  (S.notifications||[]).forEach(function(n){
    if(n&&n.id===id&&!n.read){ n.read=true; changed=true; }
  });
  if(changed) saveNotifications();
}
function markAllNotificationsRead(){
  var changed=false;
  (S.notifications||[]).forEach(function(n){ if(n&&!n.read){ n.read=true; changed=true; } });
  if(changed) saveNotifications();
}
function renderBell(){
  var badge=$('updBadge');
  if(!badge) return;
  var unread=(S.notifications||[]).filter(function(n){return n&&!n.read;}).length;
  badge.textContent=unread>99?'99+':String(unread);
  badge.classList.toggle('hidden',unread===0);
}
function notificationIcon(type){
  if(type==='export') return '摘';
  if(type==='data') return '新';
  if(type==='update') return '↑';
  return '•';
}
function renderNotifications(){
  var box=$('notifList');
  if(!box) return;
  var list=S.notifications||[];
  if(!list.length){
    box.innerHTML='<div class="notif-empty"><b>暂时没有通知</b>自动摘录、数据更新和应用更新会收在这里；点击通知后不会再重复弹出。</div>';
    return;
  }
  box.innerHTML=list.map(function(n){
    var action=n.actionLabel||(n.action&&n.action.kind==='apk'?'去更新':'查看');
    return '<button type="button" class="notif-item'+(n.read?'':' unread')+'" data-notif-id="'+esc(n.id)+'">'+
      '<span class="notif-ic '+esc(n.type||'system')+'">'+notificationIcon(n.type)+'</span>'+
      '<span class="notif-body">'+
        '<span class="notif-title">'+(n.read?'':'<i class="notif-unread-dot"></i>')+'<span>'+esc(n.title||'通知')+'</span></span>'+
        (n.body?'<span class="notif-text">'+esc(n.body)+'</span>':'')+
        '<span class="notif-foot"><span class="notif-time">'+esc(notifTimeText(n.time))+'</span>'+
        '<span class="notif-go">'+esc(action)+' ›</span></span>'+
      '</span>'+
    '</button>';
  }).join('');
  Array.prototype.forEach.call(box.querySelectorAll('[data-notif-id]'),function(el){
    el.addEventListener('click',function(){ handleNotificationClick(el.getAttribute('data-notif-id')); });
  });
}
function openNotificationCenter(){
  renderNotifications();
  $('notifMask').classList.add('show');
}
function closeNotificationCenter(){ $('notifMask').classList.remove('show'); }
function openDownloadHistory(target){
  switchTab('downloads');
  if(target==='fixed'){
    S.dlFixedOpen=true;
  }else{
    S.dlHistoryOpen=true;
  }
  renderDownloads();
  setTimeout(function(){
    var id=target==='fixed'?'fixedCollapse':'historyCollapse';
    var el=$(id)||$('dlList');
    if(el&&el.scrollIntoView) el.scrollIntoView({behavior:'smooth',block:'start'});
  },90);
}
function handleNotificationClick(id){
  var n=null;
  (S.notifications||[]).forEach(function(x){ if(x&&x.id===id) n=x; });
  markNotificationRead(id);
  closeNotificationCenter();
  if(!n||!n.action) return;
  var action=n.action;
  if(action.tab==='downloads'||action.kind==='downloads'){
    openDownloadHistory(action.target);
    return;
  }
  if(action.tab==='update'||action.kind==='apk'||action.kind==='data'){
    switchTab('update');
    if(action.kind==='apk'){
      // 点过铃铛里的更新通知后，下次启动不再自动弹同一版本；下载中仍会显示进度。
      markApkSeen(n);
      if(apkUpdate&&apkUpdate.info&&(apkUpdate.downloading||apkUpdate.installing||apkUpdate.downloadResult||apkUpdate.info.versionCode)){
        showApkCenter();
      }else{
        checkAppUpdate(false,{force:true});
      }
    }
  }
}
function syncExportNotification(){
  /* 不再生成“新增案例自动摘录/自动导出”通知；导出仅由用户手动发起。 */
  return;
}
function addDataUpdateNotification(r,from){
  if(!r||!(r.added>0)) return;
  var build=S.state.data_build||nowStr();
  addNotification({
    id:'data-sync:'+build,type:'data',title:'官网数据已更新',
    body:'新增 '+r.added+' 篇 · 共 '+S.articles.length+' 篇'+(from?' · 来源 '+from:''),
    time:nowStr(),action:{tab:'update',kind:'data'},actionLabel:'查看数据'
  });
}
function renderTip(){
  syncExportNotification();
}
function renderFilters(){
  var strip=$('filterStrip');
  if(S.tab!=='all'&&S.tab!=='category'){ strip.classList.add('hidden'); return; }
  strip.classList.remove('hidden');
  var html='';
  if(S.tab==='all'){
    var all=S.articles.length, court=S.articles.filter(function(a){return a.org==='最高法';}).length,
        jcy=S.articles.filter(function(a){return a.org==='最高检';}).length;
    html=[{k:'all',n:'全部',c:all},{k:'最高法',n:'最高人民法院',c:court},{k:'最高检',n:'最高人民检察院',c:jcy}]
      .map(function(x){ return '<button class="chip'+(S.org===x.k?' active':'')+'" data-org="'+x.k+'">'+x.n+'<span class="n">'+x.c+'</span></button>'; }).join('');
  }else{
    var cs=Object.keys(S.causes).sort(function(a,b){ return S.causes[b]-S.causes[a]; });
    html='<button class="chip'+(S.cause==='all'?' active':'')+'" data-cause="all">全部分类<span class="n">'+S.articles.length+'</span></button>'+
      cs.map(function(c){ return '<button class="chip'+(S.cause===c?' active':'')+'" data-cause="'+esc(c)+'">'+esc(c)+'<span class="n">'+S.causes[c]+'</span></button>'; }).join('');
  }
  strip.innerHTML=html;
  Array.prototype.forEach.call(strip.querySelectorAll('[data-org]'),function(b){
    b.onclick=function(){ S.org=b.dataset.org; S.page=1; S.selected.clear(); renderFilters(); renderList(); renderPager(); renderSelbar(); };
  });
  Array.prototype.forEach.call(strip.querySelectorAll('[data-cause]'),function(b){
    b.onclick=function(){ S.cause=b.dataset.cause; S.page=1; S.selected.clear(); renderFilters(); renderList(); renderPager(); renderSelbar(); };
  });
}
function recalcCauses(){
  var c={};
  S.articles.forEach(function(a){ var k=a.cause||'其他'; c[k]=(c[k]||0)+1; });
  S.causes=c;
}
function sorted(){
  var arr=S.articles.filter(function(a){
    return (S.org==='all'||a.org===S.org) && (S.cause==='all'||(a.cause||'其他')===S.cause);
  });
  if(S.sort==='latest') arr.sort(function(a,b){ return (b.date||'').localeCompare(a.date||'') || (b.no||0)-(a.no||0); });
  else if(S.sort==='no_desc') arr.sort(function(a,b){ return (b.no||0)-(a.no||0); });
  else if(S.sort==='no_asc') arr.sort(function(a,b){ return (a.no||0)-(b.no||0); });
  else if(S.sort==='word') arr.sort(function(a,b){ return (b.word_count||0)-(a.word_count||0); });
  return arr;
}
function filtered(){
  var q=($('search').value||'').trim().toLowerCase();
  var arr=sorted();
  if(!q) return arr;
  return arr.filter(function(a){
    return ((a.title||'')+(a.label||'')+(a.source||'')+(a.summary||'')+(a.url||'')).toLowerCase().indexOf(q)>=0;
  });
}
function renderList(){
  var q=($('search').value||'').trim().toLowerCase();
  var arr=filtered(), total=arr.length, pages=Math.max(1,Math.ceil(total/S.pageSize));
  if(S.page>pages) S.page=pages;
  var start=(S.page-1)*S.pageSize, items=arr.slice(start,start+S.pageSize);
  $('count').textContent=total;
  var hasActiveFilter=!!q||S.org!=='all'||S.cause!=='all';
  $('list').innerHTML=items.length?items.map(function(a){
    var sel=S.selected.has(a.id);
    return '<div class="qa'+(sel?' sel':'')+'" data-id="'+esc(a.id)+'">'+
      '<div class="qa-body">'+
        '<div class="qa-meta"><span class="badge">'+esc(a.label)+'</span>'+
        '<span class="badge topic">'+esc(a.cause||a.source)+'</span>'+
        (a.date?'<span class="date">'+esc(a.date)+'</span>':'')+'</div>'+
        '<p class="qa-q">'+esc(a.title)+'</p>'+
        '<p class="qa-a">'+esc(a.summary)+'…</p>'+
        '<div class="qa-foot">'+(a.word_count||0)+' 字　·　点击查看正文</div>'+
      '</div>'+
      '<button class="pick" data-pick="'+esc(a.id)+'"><span class="circle"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M5 12l5 5L20 7"/></svg></span></button>'+
    '</div>';
  }).join(''):'<div class="empty"><div class="ico">📖</div><p>暂无匹配的指导性案例</p><p>'+(hasActiveFilter?'当前搜索词或分类筛选没有结果，可清除条件后重试。':'可到「更新」页直连官网检查新批次')+'</p>'+
    (hasActiveFilter?'<button class="lnk" id="clearEmptyFilter" style="margin-top:10px;font-size:13px">清除搜索和筛选条件</button>':'')+'</div>';
  var clearBtn=$('clearEmptyFilter');
  if(clearBtn) clearBtn.onclick=function(){
    var search=$('search');
    if(search) search.value='';
    S.org='all'; S.cause='all'; S.page=1; S.selected.clear();
    renderFilters(); renderList(); renderPager(); renderSelbar();
  };
  Array.prototype.forEach.call($('list').querySelectorAll('[data-pick]'),function(b){
    b.onclick=function(e){ e.stopPropagation(); togglePick(b.dataset.pick); };
  });
  Array.prototype.forEach.call($('list').querySelectorAll('.qa'),function(c){
    c.onclick=function(){ openReader(c.dataset.id); };
  });
}
function renderPager(){
  var pages=Math.max(1,Math.ceil(filtered().length/S.pageSize)), out='';
  out+='<button '+(S.page<=1?'disabled':'')+' data-pg="'+(S.page-1)+'">‹</button>';
  for(var p=1;p<=pages;p++){
    if(p===1||p===pages||Math.abs(p-S.page)<=1) out+='<button class="'+(p===S.page?'active':'')+'" data-pg="'+p+'">'+p+'</button>';
    else if(p===S.page-2||p===S.page+2) out+='<span class="gap">…</span>';
  }
  out+='<button '+(S.page>=pages?'disabled':'')+' data-pg="'+(S.page+1)+'">›</button>';
  $('pager').innerHTML=out;
  Array.prototype.forEach.call($('pager').querySelectorAll('[data-pg]'),function(b){
    b.onclick=function(){ S.page=+b.dataset.pg; renderList(); renderPager(); window.scrollTo({top:0,behavior:'smooth'}); };
  });
}
function compactPagerHtml(total,page,pageSize,extraClass){
  var pages=Math.max(1,Math.ceil(total/pageSize));
  if(pages<=1) return '';
  var tokens=[], last=0;
  for(var p=1;p<=pages;p++){
    if(p===1||p===pages||Math.abs(p-page)<=1){
      if(last&&p-last>1) tokens.push('<span class="gap">…</span>');
      tokens.push('<button type="button" class="'+(p===page?'active':'')+'" data-page="'+p+'">'+p+'</button>');
      last=p;
    }
  }
  return '<div class="pager dl-pager '+(extraClass||'')+'">'+
    '<button type="button" data-page="'+Math.max(1,page-1)+'"'+(page<=1?' disabled':'')+'>‹</button>'+
    tokens.join('')+
    '<button type="button" data-page="'+Math.min(pages,page+1)+'"'+(page>=pages?' disabled':'')+'>›</button>'+
  '</div>';
}
function bindPager(container,onPage){
  if(!container) return;
  Array.prototype.forEach.call(container.querySelectorAll('[data-page]'),function(b){
    b.onclick=function(){
      if(b.disabled) return;
      onPage(+b.dataset.page);
    };
  });
}
function togglePick(id){
  if(S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
  renderList(); renderSelbar();
}
function renderSelbar(){
  var n=S.selected.size;
  $('selCnt').textContent=n;
  $('selbar').classList.toggle('show',n>0&&(S.tab==='all'||S.tab==='category'));
}

/* ---------- 收藏、批注、阅读进度 ---------- */
function caseById(id){ return S.articles.filter(function(a){return a.id===id;})[0]||null; }
/* ---------- 全文数据按需补载：网页首屏只取索引，正文文件异步补齐 ---------- */
var FULL_READY = !!(window.CASES_DATA && window.CASES_DATA.length);
var FULL_ERROR = false;
var FULL_WAITERS = [];
function hasBody(a){ return !!(a && a.paragraphs && a.paragraphs.length); }
function fullDataFailed(){ return !FULL_READY && (FULL_ERROR || window.__GC_FULL_ERROR__); }
function needsFullData(){
  if(FULL_READY) return false;
  if(fullDataFailed()) return false;
  return !!window.__GC_NEED_FULL__ || !!(window.CASES_INDEX && window.CASES_INDEX.length);
}
function applyFullData(){
  if(!window.CASES_DATA || !window.CASES_DATA.length) return;
  FULL_READY = true;
  FULL_ERROR = false;
  window.__GC_FULL_ERROR__=false;
  window.__GC_FULL_READY__=true;
  var cur=S.articles;
  if(!cur||!cur.length||!hasBody(cur[0])||!cur.every(hasBody)){
    S.articles=window.CASES_DATA;
    try{ recalcCauses(); }catch(e){}
    try{ renderFilters(); }catch(e){}
    try{ renderList(); }catch(e){}
    try{ renderPager(); }catch(e){}
  }
  var waiters=FULL_WAITERS.splice(0);
  waiters.forEach(function(fn){ try{ fn(); }catch(e){} });
}
window.__gcOnFullData=applyFullData;
function loadFullDataScript(){
  var old=document.querySelector('script[data-full-data]');
  if(old && old.parentNode) old.parentNode.removeChild(old);
  window.__GC_FULL_ERROR__=false;
  FULL_ERROR=false;
  var s=document.createElement('script');
  s.src='data.js?v='+(typeof STAMP==='string'?STAMP:'v20261229-03')+'&r='+Date.now();
  s.async=true;
  s.dataset.fullData='1';
  s.onload=function(){
    window.__GC_FULL_READY__=true;
    if(window.__gcOnFullData) window.__gcOnFullData();
  };
  s.onerror=function(){
    FULL_ERROR=true;
    window.__GC_FULL_ERROR__=true;
  };
  (document.head||document.documentElement).appendChild(s);
}
function ensureFullData(force){
  if(FULL_READY) return Promise.resolve();
  if(force){
    ensureFullData.p=null;
    FULL_ERROR=false;
    window.__GC_FULL_ERROR__=false;
    loadFullDataScript();
  }
  if(ensureFullData.p) return ensureFullData.p;
  ensureFullData.p=new Promise(function(resolve,reject){
    var t0=Date.now();
    var iv=setInterval(function(){
      if(window.CASES_DATA&&window.CASES_DATA.length){
        clearInterval(iv); applyFullData(); resolve(); return;
      }
      if(fullDataFailed()){ clearInterval(iv); reject(new Error('全文数据加载失败')); return; }
      if(Date.now()-t0>45000){ clearInterval(iv); reject(new Error('全文数据加载超时')); }
    },120);
  });
  return ensureFullData.p;
}
function isFav(id){ return S.favs.some(function(x){return x.id===id;}); }
function noteCountFor(id){ return S.notes.filter(function(n){return n.caseId===id;}).length; }
function saveFavs(next){
  if(!LS.set(FAV_KEY,next)){ toast('收藏保存失败','本地存储空间不足，请先导出备份','!'); return false; }
  S.favs=next; return true;
}
function saveNotes(next){
  if(!LS.set(NOTE_KEY,next)){ toast('批注保存失败','本地存储空间不足，请先导出备份','!'); return false; }
  S.notes=next; return true;
}
function saveProgressMap(next){
  if(!LS.set(PROGRESS_KEY,next)){ toast('阅读进度保存失败','本地存储空间不足','!'); return false; }
  S.progress=next; return true;
}
function toggleCurrentFav(){
  if(!S.cur) return;
  var id=S.cur.id, next=S.favs.slice(), idx=next.findIndex(function(x){return x.id===id;});
  if(idx>=0) next.splice(idx,1);
  else next.unshift({id:id,ts:Date.now()});
  if(!saveFavs(next)) return;
  updateReaderActionState(); renderMine();
  toast(idx>=0?'已取消收藏':'已收藏',S.cur.label+' '+S.cur.title.slice(0,24),idx>=0?'':'★');
}
function updateReaderActionState(){
  if(!S.cur) return;
  var fav=$('rdFav');
  if(fav){
    var on=isFav(S.cur.id);
    fav.classList.toggle('on',on);
    fav.textContent=on?'★ 已收藏':'☆ 收藏';
  }
}
function quoteRanges(raw, notes){
  var ranges=[];
  notes.forEach(function(n){
    if(!n.quote||n.quote.indexOf('\n')>=0) return;
    var from=0, pos;
    while((pos=raw.indexOf(n.quote,from))>=0){
      ranges.push({start:pos,end:pos+n.quote.length,id:n.id});
      from=pos+Math.max(1,n.quote.length);
    }
  });
  ranges.sort(function(a,b){ return a.start-b.start || b.end-a.end; });
  var kept=[];
  ranges.forEach(function(r){
    if(!kept.length||r.start>=kept[kept.length-1].end) kept.push(r);
  });
  return kept;
}
var EMPTY_QUOTE_RE=/“\s*”|‘\s*’|"\s*"/g;
/* 规范化的商标图样占位符：〔商标图样N〕，N 为该段内图样序号（从 1 开始） */
var TRADE_MARK_RE=/〔商标图样(\d+)〕/g;
/* 统一的占位识别：优先新占位符，其次兼容旧裸引号 */
var IMAGE_PLACE_RE=new RegExp('〔商标图样(\\d+)〕|“\\s*”|‘\\s*’|"\\s*"','g');
function imagePlaceRanges(p){
  var re=new RegExp(IMAGE_PLACE_RE.source,'g'), m, out=[];
  while((m=re.exec(String(p||'')))){
    out.push({start:m.index,end:m.index+m[0].length,imageIndex:out.length,kind:'image'});
  }
  return out;
}
function emptyQuoteRanges(p){ return imagePlaceRanges(p); }
function caseImageUrls(a,pi,qi){
  var map=window.CASE_IMAGE_MAP&&window.CASE_IMAGE_MAP[a.id];
  var sourceIndex=pi;
  if(Array.isArray(a.exportSourceIndices)&&a.exportSourceIndices[pi]>=0){
    sourceIndex=a.exportSourceIndices[pi];
  }
  var row=map&&map[sourceIndex];
  var item=row&&row[qi];
  if(!item) return [];
  return Array.isArray(item)?item:[item];
}
function caseImageHtml(a,pi,qi){
  var urls=caseImageUrls(a,pi,qi).filter(Boolean);
  if(!urls.length){
    return '<span class="case-img-ph" title="官方原文此处为图片、商标或图形标识">〔图形标识〕</span>';
  }
  return urls.map(function(u){
    return '<a class="case-img-link" href="'+esc(u)+'" data-case-image="1" title="点击查看原图">'+
      '<img class="case-img" src="'+esc(u)+'" alt="官方原文中的商标或图形标识" loading="lazy" referrerpolicy="no-referrer">'+
      '</a>';
  }).join('');
}
function showCaseImage(src){
  var old=document.getElementById('caseImageLightbox');
  if(old) old.remove();
  var box=document.createElement('div');
  box.id='caseImageLightbox';
  box.className='img-lightbox';
  box.innerHTML='<button class="lb-close" type="button" aria-label="关闭">×</button><img src="'+esc(src)+'" alt="商标或图形标识原图">';
  document.body.appendChild(box);
  function close(){ box.remove(); document.removeEventListener('keydown',onKey); }
  function onKey(e){ if(e.key==='Escape') close(); }
  box.addEventListener('click',function(e){ if(e.target===box||e.target.className==='lb-close') close(); });
  document.addEventListener('keydown',onKey);
}
function quotedImageReplacement(m,inner){
  return m.charAt(0)+inner+m.charAt(m.length-1);
}
function caseParagraphHtml(a,pi,p){
  var last=0, qi=0, html='';
  String(p||'').replace(IMAGE_PLACE_RE,function(m,num,offset){
    html+=esc(p.slice(last,offset));
    html+=caseImageHtml(a,pi,qi++);
    last=offset+m.length;
    return m;
  });
  return html+esc(p.slice(last));
}
function caseParagraphText(a,pi,p,mode){
  var qi=0;
  return String(p||'').replace(IMAGE_PLACE_RE,function(m,num){
    var seq=qi++;
    var urls=caseImageUrls(a,pi,seq).filter(Boolean);
    if(mode==='markdown'&&urls.length){
      var images=urls.map(function(u,j){
        return '![商标图样'+(seq+1)+(urls.length>1?'-'+(j+1):'')+']('+u+')';
      }).join('');
      return images;
    }
    if(urls.length) return '【商标图样'+(seq+1)+'】';
    /* 官网源未提供图样时，统一降级为规范占位文本（不再留裸空引号） */
    return '【商标图样'+(seq+1)+'（官网原文未提供图样）】';
  });
}
function bindCaseImages(container){
  if(!container) return;
  Array.prototype.forEach.call(container.querySelectorAll('img.case-img'),function(img){
    img.addEventListener('error',function(){
      var ph=document.createElement('span');
      ph.className='case-img-ph case-img-error';
      ph.textContent='图形标识加载失败，可在原文查看';
      img.parentNode.replaceChild(ph,img);
    });
  });
}
function readerBodyStateHtml(a){
  if(FULL_READY && !hasBody(a)){
    var link=a.url?'<a class="rs-link" href="'+esc(a.url)+'" target="_blank" rel="noopener">在最高法/最高检官网查看原文</a>':'';
    return '<div class="reader-state"><div class="rs-title">这篇案例的正文暂不可用</div>'+
      '<p class="rs-sub">索引和正文数据可能来自不同版本，或该篇原文未被完整收录。</p>'+link+'</div>';
  }
  if(fullDataFailed()){
    return '<div class="reader-state error"><div class="rs-title">正文加载失败</div>'+
      '<p class="rs-sub">全文数据脚本可能被网络或浏览器拦截。可重试加载；若仍失败，请稍后再打开或检查网络。</p>'+
      '<button class="rs-btn" id="rdRetryBody" type="button">重新加载正文</button></div>';
  }
  return '<div class="reader-state"><div class="rs-spinner" aria-hidden="true"></div>'+
    '<div class="rs-title">正在加载正文…</div>'+
    '<p class="rs-sub">首次打开需要下载全文数据，网络较慢时请稍候。</p></div>';
}
function bindReaderBodyRetry(){
  var btn=$('rdRetryBody');
  if(!btn) return;
  btn.onclick=function(){
    if(!S.cur) return;
    var id=S.cur.id;
    renderReaderBody();
    ensureFullData(true).then(function(){
      if(S.cur&&S.cur.id===id) openReader(id);
    }).catch(function(){
      if(S.cur&&S.cur.id===id) renderReaderBody();
    });
  };
}
function renderReaderBody(){
  if(!S.cur) return;
  $('rdBody').classList.remove('markdown-body');
  var a=S.cur, byPi={};
  if(!hasBody(a)){
    $('rdBody').innerHTML=readerBodyStateHtml(a);
    bindReaderBodyRetry();
    return;
  }
  S.notes.forEach(function(n){
    if(n.caseId!==a.id||!n.quote||n.quote.indexOf('\n')>=0) return;
    var pi=(typeof n.pi==='number'&&a.paragraphs[n.pi]&&a.paragraphs[n.pi].indexOf(n.quote)>=0)?n.pi:-1;
    if(pi<0){
      pi=(a.paragraphs||[]).findIndex(function(p){return p.indexOf(n.quote)>=0;});
    }
    if(pi>=0){ (byPi[pi]=byPi[pi]||[]).push(n); }
  });
  $('rdBody').innerHTML=(a.paragraphs||[]).map(function(p,i){
    var heading=/^【[^】]+】$/.test(p);
    var noteRanges=quoteRanges(p,byPi[i]||[]);
    var imageRanges=emptyQuoteRanges(p).filter(function(im){
      return !noteRanges.some(function(nr){ return im.start<nr.end&&im.end>nr.start; });
    });
    var ranges=noteRanges.concat(imageRanges).sort(function(x,y){
      return x.start-y.start || y.end-x.end;
    });
    var cursor=0, html='';
    ranges.forEach(function(r){
      html+=esc(p.slice(cursor,r.start));
      if(r.kind==='image'){
        html+=caseImageHtml(a,i,r.imageIndex);
      }else{
        html+='<mark class="rd-hl" data-note-id="'+esc(r.id)+'" title="点击编辑批注">'+esc(p.slice(r.start,r.end))+'</mark>';
      }
      cursor=r.end;
    });
    html+=esc(p.slice(cursor));
    return '<p class="rd-p'+(heading?' sec':'')+'" data-pi="'+i+'">'+html+'</p>';
  }).join('');
  bindCaseImages($('rdBody'));
}
function currentSelectionQuote(){
  var sel=window.getSelection();
  if(!sel||sel.isCollapsed||!sel.toString().trim()) return '';
  return sel.toString().replace(/\r\n/g,'\n').trim();
}
function currentSelectionParagraph(){
  var sel=window.getSelection();
  if(!sel||!sel.anchorNode) return null;
  var node=sel.anchorNode;
  var el=node.nodeType===1?node:node.parentElement;
  var p=el&&el.closest?el.closest('.rd-p'):null;
  return p?parseInt(p.dataset.pi,10):null;
}
function openNoteEditor(noteId,preset){
  var editing=noteId?S.notes.filter(function(n){return n.id===noteId;})[0]:null;
  var quote=editing?editing.quote:(preset&&preset.quote||'');
  var pi=editing?editing.pi:(preset?preset.pi:null);
  openModal('<h3>'+(editing?'编辑批注':'写摘录批注')+'</h3>'+
    (quote?'<div class="note-quote">'+esc(quote)+'</div>':'<p class="sub">未选择正文时，可直接记录案件要点。</p>')+
    '<textarea id="noteText" class="note-input" placeholder="记录裁判要旨、争议焦点、办案思路或待核对问题…">'+esc(editing?editing.note:'')+'</textarea>'+
    '<div class="dl-note">'+(quote?'摘录已绑定当前案例；点击正文中的黄色文字可再次编辑。':'批注会保存在本机，可在“我的”页统一查看和导出。')+'</div>'+
    '<div class="m-actions wrap" style="margin-top:12px">'+
      (editing?'<button class="ghost danger-ghost" id="noteDeleteBtn" style="margin-right:auto">删除</button>':'')+
      '<button class="ghost" id="noteCancelBtn">取消</button>'+
      '<button class="go" id="noteSaveBtn">保存</button>'+
    '</div>');
  var input=$('noteText');
  setTimeout(function(){ input.focus(); },80);
  $('noteCancelBtn').onclick=closeModal;
  if(editing){
    $('noteDeleteBtn').onclick=function(){ confirmDeleteNote(editing.id); };
  }
  $('noteSaveBtn').onclick=function(){
    var text=input.value.trim();
    if(!text&&!quote){ toast('请填写批注或选择摘录文字','','!'); return; }
    var now=nowStr();
    if(editing){
      editing.note=text; editing.updatedAt=now;
      if(!saveNotes(S.notes.slice())) return;
    }else{
      var rec={
        id:uid('note'), caseId:S.cur.id, label:S.cur.label, title:S.cur.title,
        quote:quote, note:text, pi:pi, createdAt:now, updatedAt:now
      };
      var next=[rec].concat(S.notes);
      if(!saveNotes(next)) return;
    }
    closeModal(); renderReaderBody(); renderMine();
    toast('批注已保存','可在“我的”页查看、导出','✓');
  };
}
function confirmDeleteNote(id){
  var n=S.notes.filter(function(x){return x.id===id;})[0];
  if(!n){ closeModal(); return; }
  openModal('<h3>删除这条批注？</h3><p class="sub">摘录和批注将从本机删除，此操作不可恢复。</p>'+
    '<div class="m-actions"><button class="ghost" id="noteDelCancel">取消</button>'+
    '<button class="go" id="noteDelOk" style="background:#b42318">删除</button></div>');
  $('noteDelCancel').onclick=function(){
    if(S.cur) openNoteEditor(id); else closeModal();
  };
  $('noteDelOk').onclick=function(){
    var next=S.notes.filter(function(x){return x.id!==id;});
    if(!saveNotes(next)) return;
    closeModal();
    if(S.cur) renderReaderBody();
    renderMine();
    toast('批注已删除','','✓');
  };
}
function saveReaderProgress(){
  if(!S.cur) return;
  var r=$('reader'), max=r.scrollHeight-r.clientHeight;
  var pct=max>0?Math.max(0,Math.min(100,Math.round(r.scrollTop/max*100))):100;
  var old=S.progress[S.cur.id]||{};
  var next=Object.assign({},S.progress);
  next[S.cur.id]={scrollTop:r.scrollTop,percent:pct,updatedAt:nowStr()};
  if(!saveProgressMap(next)) return;
  var el=$('rdProgress');
  if(el) el.textContent=pct>0?('已读 '+pct+'%'):'未读';
}
var _progressTimer=null;
function scheduleReaderProgress(){
  clearTimeout(_progressTimer);
  _progressTimer=setTimeout(saveReaderProgress,250);
}
function restoreReaderProgress(){
  var r=$('reader'), p=S.progress[S.cur.id];
  r.scrollTop=0;
  $('rdProgress').textContent=p?('已读 '+(p.percent||0)+'%'):'未读';
  if(p&&p.scrollTop>0){
    requestAnimationFrame(function(){ r.scrollTop=p.scrollTop; });
    setTimeout(function(){ r.scrollTop=p.scrollTop; },80);
  }
}
/* ---------- 阅读视图 ---------- */
function openReader(id){
  var a=caseById(id);
  if(!a){ toast('加载失败','未找到该篇案例','!'); return; }
  S.cur=a;
  filePreview={name:'',text:'',blob:null,markdown:false};
  setFilePreviewActions(false);
  $('rdProgress').textContent='未读';
  $('rdTitle').textContent=a.label+'　'+a.title;
  $('rdMeta').style.display='';
  $('rdMeta').innerHTML='<span class="badge">'+esc(a.label)+'</span><span class="badge topic">'+esc(a.cause||a.source)+'</span>'+
    (a.date?'<span>'+esc(a.date)+'</span>':'')+'<span>'+(a.word_count||0)+' 字</span>'+
    (noteCountFor(a.id)?'<span>批注 '+noteCountFor(a.id)+'</span>':'');
  renderReaderBody();
  updateReaderActionState();
  applyTheme();
  $('reader').classList.add('show');
  document.body.classList.add('reader-open');
  restoreReaderProgress();

  if(!hasBody(a)&&!FULL_READY){
    /* 即使旧缓存把“索引-only”数据误标为完整，也在这里强制补载；
       阅读页先显示加载/失败状态，不再留下无提示空白。 */
    var shouldForce=fullDataFailed()||!window.__GC_NEED_FULL__||!ensureFullData.p;
    ensureFullData(shouldForce).then(function(){
      var fresh=caseById(id);
      if(fresh){
        S.cur=fresh;
        $('rdTitle').textContent=fresh.label+'　'+fresh.title;
        renderReaderBody();
        updateReaderActionState();
      }else{
        renderReaderBody();
      }
    }).catch(function(){
      if(S.cur&&S.cur.id===id) renderReaderBody();
    });
  }
}
function applyTheme(){
  var r=$('reader');
  document.documentElement.setAttribute('data-theme',S.theme||'light');
  var themeMeta=document.querySelector('meta[name="theme-color"]');
  if(themeMeta) themeMeta.setAttribute('content', S.theme==='night' ? '#101720' : (S.theme==='eye' ? '#F5F6E9' : '#8B1A1A'));
  r.classList.remove('night','eye');
  if(S.theme==='night') r.classList.add('night');
  if(S.theme==='eye') r.classList.add('eye');
  r.style.setProperty('--rfs',S.rfs+'px');
  Array.prototype.forEach.call($('reader').querySelectorAll('[data-rs]'),function(b){
    b.classList.toggle('on', b.dataset.rs===S.theme);
  });
}
function closeReader(){
  if(S.cur) saveReaderProgress();
  $('reader').classList.remove('show');
  document.body.classList.remove('reader-open');
  S.cur=null;
  renderMine();
}

/* ---------- 我的：收藏、批注、备份 ---------- */
function mineCard(a,extra){
  if(!a) return '';
  var p=S.progress[a.id];
  var meta=[a.label,a.cause||a.source,a.date].filter(Boolean).join(' · ');
  if(p&&p.percent) meta+=' · 已读 '+p.percent+'%';
  return '<div class="mine-card" data-open-case="'+esc(a.id)+'">'+
    '<div class="mc-title">'+esc(a.title)+'</div>'+
    '<div class="mc-meta">'+esc(meta)+'</div>'+extra+'</div>';
}
function renderMine(){
  var favBox=$('favList'), noteBox=$('noteList');
  if(!favBox||!noteBox) return;
  var validFavs=S.favs.map(function(x){return Object.assign({},x,{a:caseById(x.id)});}).filter(function(x){return x.a;});
  var progressCount=Object.keys(S.progress).filter(function(id){return caseById(id);}).length;
  $('favCount').textContent=validFavs.length;
  $('noteCount').textContent=S.notes.length;
  $('progressCount').textContent=progressCount;
  favBox.innerHTML=validFavs.length?validFavs.slice().sort(function(a,b){return (b.ts||0)-(a.ts||0);}).map(function(x){
    return mineCard(x.a,
      '<div class="mc-actions">'+
        '<button class="mini-btn" data-open-case="'+esc(x.a.id)+'">阅读</button>'+
        '<button class="mini-btn danger" data-remove-fav="'+esc(x.a.id)+'">取消收藏</button>'+
      '</div>');
  }).join(''):'<div class="empty" style="padding:34px 10px"><div class="ico">☆</div><p>还没有收藏案例</p><p>打开案例后点“收藏”，可在这里快速找回。</p></div>';
  noteBox.innerHTML=S.notes.length?S.notes.slice().sort(function(a,b){
    return String(b.updatedAt||b.createdAt||'').localeCompare(String(a.updatedAt||a.createdAt||''));
  }).map(function(n){
    var a=caseById(n.caseId);
    var quote=n.quote?'<div class="mc-quote">'+esc(n.quote)+'</div>':'';
    var note=n.note?'<div class="mc-note">'+esc(n.note)+'</div>':'';
    var meta=esc((n.label||'')+' · '+(n.updatedAt||n.createdAt||''));
    return '<div class="mine-card" data-open-case="'+esc(n.caseId)+'">'+
      '<div class="mc-title">'+esc(n.title||'未命名案例')+'</div>'+
      quote+note+
      '<div class="mc-meta">'+meta+'</div>'+
      '<div class="mc-actions">'+
        '<button class="mini-btn" data-edit-note="'+esc(n.id)+'">编辑</button>'+
        (a?'<button class="mini-btn" data-open-case="'+esc(n.caseId)+'">打开案例</button>':'')+
        '<button class="mini-btn danger" data-delete-note="'+esc(n.id)+'">删除</button>'+
      '</div></div>';
  }).join(''):'<div class="empty" style="padding:34px 10px"><div class="ico">✎</div><p>还没有批注或摘录</p><p>阅读时选中正文，点“摘录/批注”即可保存。</p></div>';
}
function removeFavorite(id){
  var next=S.favs.filter(function(x){return x.id!==id;});
  if(!saveFavs(next)) return;
  renderMine();
  toast('已取消收藏','','✓');
}
function buildNotesMarkdown(){
  var lines=['# 指导性案例批注与摘录','', '导出时间：'+new Date().toLocaleString('zh-CN'),''];
  S.notes.forEach(function(n,i){
    lines.push('## '+(i+1)+'. '+(n.label||'')+'　'+(n.title||''));
    lines.push('');
    lines.push('- 案例编号：'+(n.label||''));
    lines.push('- 保存时间：'+(n.updatedAt||n.createdAt||''));
    if(n.quote){ lines.push(''); lines.push('> '+n.quote.replace(/\n/g,'\n> ')); }
    if(n.note){ lines.push(''); lines.push('**批注：** '+n.note.replace(/\n/g,'\n\n')); }
    lines.push(''); lines.push('---'); lines.push('');
  });
  return lines.join('\n');
}
function downloadNotesMarkdown(){
  if(!S.notes.length){ toast('暂无批注可导出','先在阅读页保存摘录或批注','!'); return; }
  var name='指导性案例批注_'+nowStr().replace(/[- :]/g,'')+'.md';
  var blob=new Blob([buildNotesMarkdown()],{type:'text/markdown;charset=utf-8'});
  rememberBlob(name,blob);
  dlRecord(name,blob.size,'批注导出',null,name,{fmt:'md',scope:'notes'});
  shareOrDownload(blob,name);
}
function downloadFavoritesMarkdown(){
  var list=S.favs.map(function(x){return caseById(x.id);}).filter(Boolean);
  if(!list.length){ toast('还没有收藏案例','先在阅读页收藏后再导出 Markdown','!'); return; }
  var name='指导性案例收藏_'+nowStr().replace(/[- :]/g,'')+'_'+list.length+'篇.md';
  var md=buildMD(list,'收藏案例 '+list.length+' 篇');
  var blob=new Blob([md],{type:'text/markdown;charset=utf-8'});
  rememberBlob(name,blob);
  dlRecord(name,blob.size,'收藏导出',null,name,{fmt:'md',scope:'favorites'});
  shareOrDownload(blob,name);
}
function clearAllFavorites(){
  if(!S.favs.length){ toast('当前没有收藏记录','','✓'); return; }
  openModal('<h3>清空全部收藏？</h3>'+
    '<p class="sub">将删除本机收藏列表中的 '+S.favs.length+' 条记录。已经导出的 Markdown、Word、PDF 文件不会被删除；如需删除文件，请到“下载”页操作。</p>'+
    '<div class="m-actions"><button class="ghost" id="favClearCancel">取消</button>'+
    '<button class="go" id="favClearOk" style="background:#b42318">清空收藏</button></div>');
  $('favClearCancel').onclick=closeModal;
  $('favClearOk').onclick=function(){
    if(!saveFavs([])) return;
    closeModal();
    renderMine(); renderList(); renderSelbar();
    toast('收藏已清空','已导出的文件仍保留在下载记录中','✓');
  };
}
var BACKUP_KEYS=[
  FAV_KEY,NOTE_KEY,PROGRESS_KEY,DL_KEY,EXPORT_SOURCE_KEY,
  'gc_rfs','gc_theme','gc_auto',SYNC_TIME_KEY,BUILD_KEY
];
var pendingBackup=null;
function buildBackupPayload(){
  var data={};
  BACKUP_KEYS.forEach(function(k){ data[k]=LS.get(k,null); });
  return {
    app:'guiding-cases-mobile', format:'gc-local-backup', version:1,
    exportedAt:new Date().toISOString(), data:data
  };
}
function downloadBackup(){
  var name='指导性案例库备份_'+nowStr().replace(/[- :]/g,'')+'.json';
  var blob=new Blob([JSON.stringify(buildBackupPayload(),null,2)],{type:'application/json;charset=utf-8'});
  rememberBlob(name,blob);
  dlRecord(name,blob.size,'本地备份',null,name,{fmt:'json'});
  shareOrDownload(blob,name);
}
function readBackupFile(file){
  var reader=new FileReader();
  reader.onload=function(){
    var parsed;
    try{ parsed=JSON.parse(String(reader.result)); }
    catch(e){ toast('备份文件无法识别','请选择本应用导出的 JSON 备份','!'); return; }
    var data=parsed&&parsed.data&&typeof parsed.data==='object'?parsed.data:parsed;
    if(!data||typeof data!=='object'||!BACKUP_KEYS.some(function(k){return Object.prototype.hasOwnProperty.call(data,k);})){
      toast('备份内容不完整','未找到可恢复的收藏、批注或设置数据','!'); return;
    }
    pendingBackup=data;
    var favs=Array.isArray(data[FAV_KEY])?data[FAV_KEY].length:0;
    var notes=Array.isArray(data[NOTE_KEY])?data[NOTE_KEY].length:0;
    var progress=data[PROGRESS_KEY]&&typeof data[PROGRESS_KEY]==='object'?Object.keys(data[PROGRESS_KEY]).length:0;
    var hist=Array.isArray(data[DL_KEY])?data[DL_KEY].length:0;
    openModal('<h3>恢复本地备份</h3><p class="sub">备份包含收藏 '+favs+' 条、批注 '+notes+' 条、进度 '+progress+' 条、导出记录 '+hist+' 条。</p>'+
      '<div class="del-choice sel" data-backup-mode="merge"><input type="radio" name="backupMode" value="merge" checked>'+
      '<span><div class="dt">合并恢复（推荐）</div><div class="dd">收藏、批注、进度和导出记录按编号去重合并；阅读设置以备份为准。</div></span></div>'+
      '<div class="del-choice" data-backup-mode="replace"><input type="radio" name="backupMode" value="replace">'+
      '<span><div class="dt">覆盖当前数据</div><div class="dd">先清空当前收藏、批注、进度、导出记录和设置，再完整写入备份。案例正文缓存不会被删除。</div></span></div>'+
      '<div class="m-actions" style="margin-top:14px"><button class="ghost" id="backupCancel">取消</button>'+
      '<button class="go" id="backupApply">开始恢复</button></div>');
    var mode='merge';
    Array.prototype.forEach.call($('modalBody').querySelectorAll('[data-backup-mode]'),function(card){
      card.onclick=function(){
        mode=card.dataset.backupMode;
        Array.prototype.forEach.call($('modalBody').querySelectorAll('[data-backup-mode]'),function(c){
          c.classList.toggle('sel',c===card);
          c.querySelector('input').checked=c===card;
        });
      };
    });
    $('backupCancel').onclick=function(){ pendingBackup=null; closeModal(); };
    $('backupApply').onclick=function(){ applyBackup(mode); };
  };
  reader.onerror=function(){ toast('文件读取失败','请重试或更换文件','!'); };
  reader.readAsText(file);
}
function mergeById(current,incoming,idKey){
  var map={};
  (current||[]).forEach(function(x){ if(x&&x[idKey]) map[x[idKey]]=x; });
  (incoming||[]).forEach(function(x){ if(x&&x[idKey]) map[x[idKey]]=Object.assign({},map[x[idKey]],x); });
  return Object.keys(map).map(function(k){return map[k];});
}
function applyBackup(mode){
  if(!pendingBackup) return;
  var data=pendingBackup;
  try{
    if(mode==='replace'){
      BACKUP_KEYS.forEach(function(k){ localStorage.removeItem(k); });
    }
    var favs=Array.isArray(data[FAV_KEY])?data[FAV_KEY]:[];
    var notes=Array.isArray(data[NOTE_KEY])?data[NOTE_KEY]:[];
    var progress=(data[PROGRESS_KEY]&&typeof data[PROGRESS_KEY]==='object')?data[PROGRESS_KEY]:{};
    var history=Array.isArray(data[DL_KEY])?data[DL_KEY]:[];
    if(mode==='merge'){
      favs=mergeById(S.favs,favs,'id');
      notes=mergeById(S.notes,notes,'id');
      history=mergeById(dlHist(),history,'name');
      progress=Object.assign({},S.progress,progress);
    }
    LS.set(FAV_KEY,favs); LS.set(NOTE_KEY,notes); LS.set(PROGRESS_KEY,progress); LS.set(DL_KEY,history);
    ['gc_rfs','gc_theme','gc_auto',SYNC_TIME_KEY,BUILD_KEY,EXPORT_SOURCE_KEY].forEach(function(k){
      if(Object.prototype.hasOwnProperty.call(data,k)) LS.set(k,data[k]);
    });
    pendingBackup=null; closeModal();
    toast('备份恢复完成','正在刷新本地数据…','✓');
    setTimeout(function(){ location.reload(); },900);
  }catch(e){
    toast('恢复失败',e&&e.message?e.message:'请确认备份文件未损坏','!');
  }
}

/* ---------- 下载通道 ---------- */
var liveBlobs={}, liveUrls={};
function dlHist(){ return LS.get(DL_KEY,[])||[]; }
function dlHas(name){ return dlHist().some(function(x){return x.name===name;}); }
function dlRecord(name,size,src,regen,alias,extra){
  var h=dlHist().filter(function(x){ return x.name!==name; });
  var rec=Object.assign({
    name:name,size:size||0,src:src||'',ts:nowStr().slice(5,16).replace('T',' '),
    where:'手机「下载」文件夹（文件管理 → Download），可用 WPS / 文档查看器打开；也可在下载记录点“打开/分享”',
    regen:regen||null,alias:alias||''
  },extra||{});
  h.unshift(rec);
  LS.set(DL_KEY,h.slice(0,100));
  renderDownloads();
}
function dlAlias(name){ var x=dlHist().filter(function(y){return y.name===name;})[0]; return (x&&x.alias)||''; }
function absUrl(url){
  try{ return new URL(url, location.href).href; }catch(e){ return url; }
}
function absStaticUrl(fn){
  /* 国内优先走 Gitee raw，APP 与网页一致；失败由 saveRemoteToNative 回落 GitHub */
  var gitee=giteeExportUrl(fn);
  if(isAndroidNative()||location.protocol==='file:'){
    return gitee||exportSnapshotUrls(fn)[2];
  }
  return gitee||absUrl(exportsUrl(fn));
}
function patchDlRecord(name,patch){
  var h=dlHist(), found=false;
  h.forEach(function(x){
    if(x.name===name || x.alias===name){ Object.assign(x,patch||{}); found=true; }
  });
  if(found){ LS.set(DL_KEY,h); }
  return found;
}
function upsertDlRecord(name,size,src,regen,alias,extra){
  if(!dlHas(name)) dlRecord(name,size,src,regen,alias,extra);
  else patchDlRecord(name,Object.assign({size:size||0,src:src||''},extra||{}));
}
function dlRename(name,alias){
  var h=dlHist();
  h.forEach(function(x){ if(x.name===name) x.alias=alias; });
  LS.set(DL_KEY,h);
  renderDownloads();
}
function removeDownloadRecord(name,deleteOriginal,nativeResult){
  LS.set(DL_KEY,dlHist().filter(function(y){return y.name!==name;}));
  if(liveUrls[name]){
    URL.revokeObjectURL(liveUrls[name]);
    delete liveUrls[name];
    delete liveBlobs[name];
  }
  closeModal();
  renderDownloads();
  var missingOriginal=deleteOriginal&&nativeResult&&nativeResult.deleted===false;
  toast(
    missingOriginal?'导出记录已删除，未找到原文件':(deleteOriginal?'记录和原文件已删除':'导出记录已删除'),
    missingOriginal?(nativeResult.msg||'下载目录中没有可删除的同名文件；如曾手动移动或重命名，请在系统文件管理中处理。')
      :(deleteOriginal?'':'手机下载目录中的原文件仍保留；可再次选择“同时删除原文件”。'),
    '✓'
  );
}
function nativeDeleteDownloadFile(x){
  var fileField=x.file;
  if(fileField && !/^(content:|file:|\/)/i.test(fileField)) fileField='';
  var target=x.uri||x.path||x.nativePath||fileField||x.name;
  if(!target) return Promise.reject(new Error('未找到原文件路径'));
  if(GCFile.supported && GCFile.remove){
    return GCFile.remove(target,x.alias||x.name);
  }
  if(window.GCNative&&typeof window.GCNative.deleteDownloadFile==='function'){
    return Promise.resolve(window.GCNative.deleteDownloadFile(x.file||x.name,x.alias||x.name));
  }
  return Promise.reject(new Error('当前安卓版本不支持直接删除系统下载文件'));
}
function deleteDownloadRecord(name,preset){
  var x=dlHist().filter(function(y){return y.name===name;})[0]||Object.assign({name:name},preset||{});
  var label=x.alias||name;
  var nativeSupported=!!(GCFile.supported || (window.GCNative&&typeof window.GCNative.deleteDownloadFile==='function'));
  var hasOriginal=!!(x.uri||x.path||x.nativePath||x.file||x.name);
  var mode=(nativeSupported&&hasOriginal)?'file':'record';
  openModal('<h3>删除「'+esc(label)+'」？</h3>'+
    '<p class="sub">请选择只删除本页记录，还是同时处理手机中的原文件。</p>'+
    '<div class="del-choice'+(mode==='record'?' sel':'')+'" data-del-choice="record">'+
      '<input type="radio" name="delMode" value="record"'+(mode==='record'?' checked':'')+'>'+
      '<span><div class="dt">仅删除导出记录</div>'+
      '<div class="dd">保留手机下载目录中的原文件；当前页面保留的临时内容会被释放。</div></span>'+
    '</div>'+
    '<div class="del-choice'+(nativeSupported?'':' disabled')+'" data-del-choice="file"'+(nativeSupported?'':' aria-disabled="true"')+'>'+
      '<input type="radio" name="delMode" value="file"'+(nativeSupported?'':' disabled')+(mode==='file'?' checked':'')+'>'+
      '<span><div class="dt">同时删除原文件'+(nativeSupported?'':'<em class="tag">当前版本不支持</em>')+'</div>'+
      '<div class="dd">'+(nativeSupported
        ?'删除手机下载目录中的文件；若系统要求确认删除或授权，将按系统提示完成。删除失败时会保留导出记录。'
        :'普通网页不能直接删除系统下载目录中的文件。请在文件管理器或系统下载管理中删除；安装新版安卓壳后可由系统授权删除。')+
      '</div></span>'+
    '</div>'+
    '<div class="m-actions"><button class="ghost" id="delCancel">取消</button>'+
      '<button class="go" id="delOk">'+(mode==='file'?'删除记录和原文件':'删除记录')+'</button></div>');
  $('delCancel').onclick=closeModal;
  Array.prototype.forEach.call($('modalBody').querySelectorAll('[data-del-choice]'),function(card){
    card.onclick=function(e){
      if(card.classList.contains('disabled')){
        e.preventDefault();
        toast('当前版本不能删除下载目录文件','请在文件管理器或系统下载管理中操作；新版安卓壳支持系统删除确认。','!');
        return;
      }
      mode=card.dataset.delChoice;
      Array.prototype.forEach.call($('modalBody').querySelectorAll('[data-del-choice]'),function(c){
        c.classList.toggle('sel',c===card);
        var radio=c.querySelector('input');
        if(radio&&!radio.disabled) radio.checked=c===card;
      });
      $('delOk').textContent=mode==='file'?'删除记录和原文件':'删除记录';
    };
  });
  $('delOk').onclick=function(){
    if(mode!=='file'){ removeDownloadRecord(name,false); return; }
    var btn=$('delOk');
    btn.disabled=true;
    btn.textContent='正在删除…';
    nativeDeleteDownloadFile(x).then(function(res){
      if(res&&res.ok===false) throw new Error(res.msg||'删除失败');
      removeDownloadRecord(name,true,res);
      renderNativeFiles();
    }).catch(function(err){
      btn.disabled=false;
      btn.textContent='删除记录和原文件';
      var cancelBtn=$('delCancel');
      if(cancelBtn){
        cancelBtn.textContent='仅删除记录';
        cancelBtn.onclick=function(){ removeDownloadRecord(name,false); };
      }
      toast('原文件删除失败','可选择“仅删除记录”；磁盘文件可在文件管理器中删除。'+(err&&err.message?'（'+err.message+'）':''),'!');
    });
  };
}
function exportsUrl(fn){
  /* 相对路径：本地服务与 GitHub Pages 子路径（/guiding-cases-mobile/）下均有效 */
  return 'exports/'+encodeURIComponent(fn);
}
/* 国内下载通道：Gitee 仓库 raw（免登录、实测 4MB/s），失败自动回落 GitHub */
var GITEE_REPO='https://gitee.com/sudong22/guiding-cases';
var GITEE_RAW=GITEE_REPO+'/raw/master/';
var GITHUB_EXPORTS='https://pingan-sudong.github.io/guiding-cases-mobile/exports/';
function giteeExportUrl(fn){
  return fn?GITEE_RAW+encodeURIComponent(fn):'';
}
function exportSnapshotUrls(fn){
  var encoded=encodeURIComponent(fn);
  return [
    exportsUrl(fn),
    giteeExportUrl(fn),
    GITHUB_EXPORTS+encoded,
    'https://cdn.jsdelivr.net/gh/pingan-sudong/guiding-cases-mobile@gh-pages/exports/'+encoded,
    'https://raw.githubusercontent.com/pingan-sudong/guiding-cases-mobile/gh-pages/exports/'+encoded
  ];
}
async function fetchExportSnapshot(fn){
  var errors=[];
  for(var i=0;i<exportSnapshotUrls(fn).length;i++){
    var url=exportSnapshotUrls(fn)[i];
    try{
      var text=await httpGet(url,20000);
      if(text&&text.length) return {text:text,url:url};
      errors.push(url+'：空内容');
    }catch(err){
      errors.push(url+'：'+((err&&err.message)||String(err)));
    }
  }
  throw new Error(errors.join(' | '));
}
function rememberBlob(name,blob){
  if(liveUrls[name]) URL.revokeObjectURL(liveUrls[name]);
  liveBlobs[name]=blob;
  liveUrls[name]=URL.createObjectURL(blob);
}
function persistSavedBlob(name,blob,res){
  var actualName=(res&&res.name)||name;
  var extra={
    name:actualName, actualName:actualName, originalName:name,
    uri:res&&res.uri?res.uri:'', path:res&&(res.path||res.file)?(res.path||res.file):'',
    nativePath:res&&res.path?res.path:'', mime:(blob&&blob.type)||GCFile.mimeFor(actualName),
    size:(res&&res.size)||(blob&&blob.size)||0, status:'saved'
  };
  var existing=dlHist().filter(function(x){return x.name===name||x.alias===name;})[0];
  if(existing) patchDlRecord(existing.name,extra);
  else dlRecord(name,extra.size,'本机导出',null,name,extra);
}
function downloadBlob(blob,name){
  if(GCFile.supported){
    return GCFile.saveBlob(blob,name).then(function(res){
      persistSavedBlob(name,blob,res);
      renderDownloads();
      toast('已保存到下载目录',name+' · 可在下载记录或“本机下载目录”打开','✓');
      return res;
    }).catch(function(err){
      fallbackBrowserDownload(blob,name);
      toast('已改用浏览器下载',(err&&err.message?err.message+'；':'')+'若未弹出，请检查下载权限','!');
      throw err;
    });
  }
  fallbackBrowserDownload(blob,name);
  return Promise.resolve();
}
function fallbackBrowserDownload(blob,name){
  var url=URL.createObjectURL(blob), a=document.createElement('a');
  a.href=url; a.download=name; document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(function(){ URL.revokeObjectURL(url); },15000);
}
function fileExt(name){
  var m=/\.([a-z0-9]{1,8})$/i.exec(String(name||''));
  return m?m[1].toLowerCase():'';
}
function stripExt(name){
  return String(name||'').replace(/\.[a-z0-9]{1,8}$/i,'');
}
function sanitizeFileName(name,fallback){
  var v=String(name||'').trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g,'_')
    .replace(/\s+/g,' ')
    .replace(/^\.+$/,'_');
  return v||fallback||'指导性案例';
}
function ensureFileExt(name,ext){
  ext=String(ext||'').replace(/^\./,'').toLowerCase();
  if(ext&&!/\.[a-z0-9]{1,8}$/i.test(name)) return name+'.'+ext;
  return name;
}
function canShareFiles(blob){
  try{
    if(!navigator.canShare||!navigator.share) return false;
    var file=new File([blob],'case-export',{type:blob.type||'application/octet-stream'});
    return navigator.canShare({files:[file]});
  }catch(e){ return false; }
}
async function shareBlob(blob,name){
  if(!canShareFiles(blob)) return false;
  var file=new File([blob],name,{type:blob.type||'application/octet-stream'});
  await navigator.share({files:[file],title:name});
  return true;
}
function openBlobUrl(url,name){
  var w=window.open(url,'_blank');
  if(!w){
    var a=document.createElement('a');
    a.href=url; a.target='_blank'; a.rel='noopener';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
  }
  toast('已打开预览','如未自动打开，请在弹出的页面选择“分享/另存为”','✓');
}
function presentText(name,text,blob){
  closeModal();
  var isMd=/\.(md|markdown)$/i.test(String(name||''));
  var content=String(text||'').replace(/\n{3,}/g,'\n\n');
  filePreview={name:name||'文本',text:content,blob:blob||null,markdown:isMd};
  $('rdTitle').textContent=name;
  $('rdMeta').style.display='none';
  $('rdProgress').textContent=isMd?'Markdown 预览 · 可 A4 打印/另存 PDF':'文本预览';
  var body=$('rdBody');
  body.classList.toggle('markdown-body',isMd);
  if(isMd) body.innerHTML=markdownToHtml(content);
  else body.textContent=content;
  setFilePreviewActions(true);
  applyTheme();
  $('reader').classList.add('show');
  try{ $('reader').scrollTop=0; }catch(e){}
}
function isTextExportName(name){
  return /\.(csv|md|markdown|txt|json)$/i.test(String(name||''));
}
function exportKindLabel(name,fmt,mime){
  var n=String(name||'').toLowerCase(), f=String(fmt||'').toLowerCase(), m=String(mime||'').toLowerCase();
  if(f==='docx'||/\.docx$/.test(n)||m.indexOf('wordprocessingml')>=0) return 'WORD';
  if(f==='doc'||/\.doc$/.test(n)||m.indexOf('msword')>=0) return 'DOC';
  if(f==='pdf'||/\.pdf$/.test(n)||m.indexOf('pdf')>=0) return 'PDF';
  if(f==='csv'||/\.csv$/.test(n)||m.indexOf('csv')>=0) return 'CSV';
  if(f==='md'||/\.md$|\.markdown$/.test(n)||m.indexOf('markdown')>=0) return 'MD';
  if(/\.json$/.test(n)||m.indexOf('json')>=0) return 'JSON';
  if(/\.txt$/.test(n)||m.indexOf('text/')>=0) return 'TXT';
  return 'FILE';
}
function openNativeRecord(x){
  var name=x.alias||x.name||'';
  var target=x.uri||x.path||x.nativePath||x.name;
  if(!target) return Promise.reject(new Error('没有文件位置'));
  if(isTextExportName(name)&&GCFile.readText){
    return GCFile.readText(target,name).then(function(text){
      presentText(name,text);
    }).catch(function(err){
      return GCFile.open(target,x.mime||GCFile.mimeFor(name),name).catch(function(openErr){
        throw openErr||err;
      });
    });
  }
  return GCFile.open(target,x.mime||GCFile.mimeFor(name),name);
}
function showNativeFileActions(name,res,meta){
  meta=meta||{};
  var isText=isTextExportName(name);
  var ext=String(name).split('.').pop().toLowerCase();
  var kindLabel=isText?'TXT':(ext==='docx'||ext==='doc')?'WORD':ext==='csv'?'CSV':'PDF';
  openModal(
    '<div class="m-ic">'+kindLabel+'</div>'+
    '<h3>文件已生成并保存</h3>'+
    '<p class="sub">'+esc(name)+'</p>'+
    '<div class="dl-note">'+(res&&res.path?esc(res.path):'已保存到手机“下载/指导性案例库”。')+'</div>'+
    '<div class="m-actions" style="margin-top:12px">'+
      '<button class="ghost" id="nfShare">分享</button>'+
      '<button class="go" id="nfOpen">'+(isText?'打开文本':(ext==='docx'||ext==='doc')?'打开 Word':'打开 PDF')+'</button>'+
    '</div>'
  );
  $('nfOpen').onclick=function(){
    var btn=$('nfOpen'); btn.disabled=true; btn.textContent='正在打开…';
    openNativeRecord(Object.assign({name:name,alias:name,mime:res&&res.mime},res||{})).catch(function(err){
      btn.disabled=false; btn.textContent=isText?'打开文本':(ext==='docx'||ext==='doc')?'打开 Word':'打开 PDF';
      toast('无法直接打开','可点“分享”选择 WPS、文件管理或 PDF 阅读器；原文件已在下载目录。'+(err&&err.message?'（'+err.message+'）':''),'!');
    });
  };
  $('nfShare').onclick=function(){
    GCFile.share(res&&res.uri||res&&res.path||name,res&&res.mime,name).catch(function(){
      toast('分享失败','请在下载目录中手动选择文件分享','!');
    });
  };
}
function showBlobActions(name,blob,opts){
  opts=opts||{};
  var ext=fileExt(name), isPdf=ext==='pdf', isMd=ext==='md', isDocx=ext==='docx'||ext==='doc', isText=isMd||ext==='csv';
  var shareOk=canShareFiles(blob);
  var primary=opts.preview?'打开 PDF / 文档':(shareOk?'打开 / 分享':'打开文件');
  var nativeResult=opts.nativeResult||null;
  var saving=!!(opts.autoSave&&!nativeResult);
  openModal(
    '<div class="m-ic">'+(isPdf?'PDF':isMd?'MD':isDocx?'W':'FILE')+'</div>'+
    '<h3>'+(saving?'正在保存文件':'文件已生成')+'</h3>'+
    '<p class="sub">生成完成。浏览器通常会自动下载；若未下载，可点“保存/改名保存”，也可分享或用 Word、WPS 打开。</p>'+
    '<input id="faName" class="dl-name-input" value="'+esc(name)+'" aria-label="文件名">'+
    '<div id="faStatus" class="dl-note">'+(saving?'正在写入下载目录，请稍候…':(nativeResult&&nativeResult.uri?'已保存，可直接打开；如打不开可点分享选择 WPS/PDF 阅读器。':'当前浏览器未返回本地文件地址，可先保存或分享。'))+'</div>'+
    '<div class="m-actions" style="margin-top:12px">'+
      '<button class="ghost" id="faSave"'+(saving?' disabled':'')+'>保存 / 改名保存</button>'+
      '<button class="go" id="faOpen"'+(saving?' disabled':'')+'>'+esc(primary)+'</button>'+
    '</div>'
  );
  if(opts.savePromise){
    opts.savePromise.then(function(res){
      nativeResult=res||nativeResult;
      var status=$('faStatus'), openBtn=$('faOpen'), saveBtn=$('faSave');
      if(status) status.textContent=nativeResult&&nativeResult.uri?'已保存到下载目录：'+esc(nativeResult.name||name)+'。可直接打开，或分享给 WPS、PDF 阅读器。':'已尝试保存；若系统拦截，请点“保存/改名保存”或使用分享。';
      if(openBtn){ openBtn.disabled=false; openBtn.textContent=primary; }
      if(saveBtn) saveBtn.disabled=false;
    }).catch(function(){
      var status=$('faStatus'), openBtn=$('faOpen'), saveBtn=$('faSave');
      if(status) status.textContent='自动保存未成功，可点“保存/改名保存”重试；也可改用系统下载或分享。';
      if(openBtn) openBtn.disabled=false;
      if(saveBtn) saveBtn.disabled=false;
    });
  }
  function chosenName(){
    var v=sanitizeFileName($('faName').value,name);
    return ensureFileExt(v,ext);
  }
  $('faName').focus();
  $('faName').setSelectionRange($('faName').value.length,$('faName').value.length);
  $('faSave').onclick=function(){
    var nn=chosenName();
    var btn=$('faSave'); if(btn){ btn.disabled=true; btn.textContent='正在保存…'; }
    downloadBlob(blob,nn).then(function(res){
      nativeResult=res||nativeResult;
      if(nn!==name) dlRename(name,nn);
      if($('faStatus')) $('faStatus').textContent='已保存到下载目录：'+nn;
      if(btn){ btn.disabled=false; btn.textContent='保存 / 改名保存'; }
      toast('已保存',nn,'✓');
    }).catch(function(){
      if(btn){ btn.disabled=false; btn.textContent='重试保存'; }
      toast('保存失败','可尝试分享到文件管理或 WPS','!');
    });
  };
  $('faOpen').onclick=function(){
    var nn=chosenName();
    if(nativeResult&&nativeResult.uri&&GCFile.supported){
      GCFile.open(nativeResult.uri,nativeResult.mime||GCFile.mimeFor(nn),nativeResult.name||nn).catch(function(err){
        toast('未找到可打开的应用','可点“分享”选择 WPS、PDF 阅读器或文件管理；原文件已保存在下载目录。',err&&err.message?'!':'!');
        if(shareOk){
          shareBlob(blob,nn).catch(function(){});
        }else if(isText){
          blob.text().then(function(text){
            closeModal();
            $('rdTitle').textContent=nn; $('rdMeta').style.display='none';
            $('rdBody').textContent=text.replace(/\n{3,}/g,'\n\n');
            applyTheme(); $('reader').classList.add('show');
          }).catch(function(){});
        }
      });
      return;
    }
    if(shareOk){
      shareBlob(blob,nn).catch(function(e){
        if(e&&e.name==='AbortError') return;
        var url=liveUrls[name]||URL.createObjectURL(blob);
        openBlobUrl(url,nn);
      });
    }else if(isText){
      blob.text().then(function(text){
        presentText(nn,text);
      }).catch(function(){ openBlobUrl(liveUrls[name],nn); });
    }else{
      openBlobUrl(liveUrls[name]||URL.createObjectURL(blob),nn);
    }
  };
}
async function shareOrDownload(blob,name){
  /* 不自动下载旧文件名：先让用户确认/修改名称，再保存或分享，避免改名后产生重复旧文件。 */
  showBlobActions(name,blob);
}
function isCanceledError(err){
  var msg=String((err&&(err.message||err.code))||err||'');
  return /cancel|abort|已取消|取消下载|USER_CANCEL/i.test(msg);
}
function showDownloadProgress(name,size,onCancel){
  var cancelled=false, closed=false;
  function close(){ if(!closed){ closed=true; closeModal(); } }
  openModal('<h3>正在下载</h3><p class="sub">'+esc(name)+'</p>'+
    '<div class="env-tip">大文件由原生下载线程保存；下载期间可取消，完成后会写入下载记录。</div>'+
    (size?'<div class="dl-note">预计大小：'+fmtSize(size)+'</div>':'')+
    '<div class="m-actions"><button class="ghost" id="dlCancelBtn">取消下载</button></div>');
  $('dlCancelBtn').onclick=function(){
    if(cancelled) return;
    cancelled=true;
    var btn=$('dlCancelBtn'); if(btn){ btn.disabled=true; btn.textContent='正在取消…'; }
    Promise.resolve(onCancel&&onCancel()).catch(function(){}).finally(function(){
      close();
      toast('已取消下载',name,'!');
    });
  };
  return {close:close,isCancelled:function(){return cancelled;}};
}
function saveRemoteToNative(url,name,mime,size,meta){
  meta=meta||{};
  var abs=absUrl(url);
  if(GCFile.supported){
    var ui=(size==null||size>=2*1024*1024)&&!meta.silent?showDownloadProgress(name,size,function(){
      if(promise&&promise.downloadId&&GCFile.cancelDownload) GCFile.cancelDownload(promise.downloadId);
    }):null;
    var promise=GCFile.saveUrl(abs,name,mime).then(function(res){
      if(ui) ui.close();
      var patch={
        uri:res.uri||'', path:res.path||res.file||'', nativePath:res.path||'',
        size:res.size||size||0, mime:res.mime||mime, status:'saved', url:abs
      };
      if(dlHas(name)) patchDlRecord(name,patch);
      else dlRecord(name,size||res.size||0,meta.src||'官网文件',meta.regen,name,Object.assign({
        file:meta.file||'',url:abs,org:meta.org||'',fmt:meta.fmt||GCFile.mimeFor(name).split('/')[1]
      },patch));
      renderDownloads();
      toast('下载完成',name+' · 可在下载记录中打开或删除','✓');
      return res;
    }).catch(function(err){
      if(ui) ui.close();
      if(isCanceledError(err)||(ui&&ui.isCancelled())){
        patchDlRecord(name,{status:'cancelled',error:'用户取消下载'});
        throw err;
      }
      /* Gitee 通道异常时自动回落 GitHub Pages 同源文件 */
      if(!meta.retried && abs.indexOf('gitee.com')>=0){
        return saveRemoteToNative(GITHUB_EXPORTS+encodeURIComponent(meta.file||name),name,mime,size,
          Object.assign({},meta,{retried:true,src:(meta.src||'')+'（已切备用源）'}));
      }
      patchDlRecord(name,{status:'failed',error:err.message||String(err)});
      fallbackBrowserDownloadUrl(abs,name);
      toast('原生下载失败，已尝试浏览器下载',err.message||'请检查网络或存储权限','!');
      throw err;
    });
    return promise;
  }
  fallbackBrowserDownloadUrl(abs,name);
  return Promise.resolve();
}
function fallbackBrowserDownloadUrl(url,name){
  var a=document.createElement('a');
  a.href=url; a.download=name; a.rel='noopener';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
}
function findNativeFileByName(name){
  if(!GCFile.supported||!GCFile.list) return Promise.resolve(null);
  return GCFile.list().then(function(files){
    return (files||[]).filter(function(f){
      return f && (f.name===name || f.displayName===name);
    })[0]||null;
  }).catch(function(){ return null; });
}
function downloadStatic(fn,size,opts){
  opts=opts||{};
  var alias=opts.alias||dlAlias(fn)||fn;
  var url=exportsUrl(fn), abs=absStaticUrl(fn);
  var mime=GCFile.mimeFor(alias||fn);
  dlRecord(alias,size||0,opts.src||'离线快照',opts.regen,alias,{
    file:fn,url:abs,mime:mime,org:opts.org||'',fmt:opts.fmt||(/\.pdf$/i.test(fn)?'pdf':'md'),status:'downloading'
  });
  var startRemoteDownload=function(){
    saveRemoteToNative(abs,alias,mime,size,{
      src:opts.src,regen:opts.regen,file:fn,org:opts.org,fmt:opts.fmt
    }).catch(function(){});
  };
  if(GCFile.supported){
    var localRecord=dlHist().filter(function(x){return x.name===alias;})[0];
    var cachedTarget=localRecord&&(localRecord.uri||localRecord.path);
    if(!opts.force && cachedTarget){
      GCFile.open(cachedTarget,mime,alias).then(function(){
        patchDlRecord(alias,{status:'saved'});
        toast('已打开本地文件','检测到下载缓存，无需重复下载','✓');
      }).catch(startRemoteDownload);
      return;
    }
    if(!opts.force){
      findNativeFileByName(alias).then(function(nativeFile){
        if(nativeFile&&(nativeFile.uri||nativeFile.path)){
          var target=nativeFile.uri||nativeFile.path;
          patchDlRecord(alias,{
            uri:nativeFile.uri||'',path:nativeFile.path||'',nativePath:nativeFile.path||'',
            size:nativeFile.size||size||0,mime:nativeFile.mime||mime,status:'saved'
          });
          GCFile.open(target,nativeFile.mime||mime,alias).then(function(){
            toast('已打开本地文件','检测到下载目录中的缓存文件','✓');
          }).catch(startRemoteDownload);
        }else{
          startRemoteDownload();
        }
      });
      return;
    }
    startRemoteDownload();
    return;
  }
  /* 手机端：一律先取成 Blob 再走“保存/分享”面板（WebView 里 a[download] 常被忽略，点了没反应）；
     桌面端：PDF 与大文件仍直接交给浏览器下载器，省一次内存拷贝。 */
  /* 浏览器里下载成品：直接交给浏览器下载器，不要整包 fetch 成 Blob 再转存。
     1.5MB 的 Word、4.7MB 的 MD 在手机上 fetch+Blob 要几秒到十几秒，且吃内存；
     只有微信内置浏览器（忽略 a[download]）才需要 Blob 走分享面板。 */
  var isMobileUA=/Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent||'');
  var bigFile=(size&&size>5*1024*1024)||/\.pdf$/i.test(fn);
  if(opts.direct||!window.fetch||!inWechat()){
    fallbackBrowserDownloadUrl(abs,alias);
    patchDlRecord(alias,{status:'browser'});
    toast('已开始下载',alias+' · 保存到手机「下载」文件夹；如未弹出，请用系统浏览器打开','✓');
    return;
  }
  toast('正在准备文件…','首次打开文件可能需要数秒','');
  fetch(abs,{cache:'force-cache'}).then(function(r){
    if(!r.ok) throw new Error('HTTP '+r.status);
    return r.blob();
  }).then(function(blob){
    rememberBlob(alias,blob);
    return shareOrDownload(blob,alias);
  }).catch(function(){
    fallbackBrowserDownloadUrl(abs,alias);
    toast('已开始下载',alias+'；如未弹出，请检查网络后重试','!');
  });
}
function downloadAndOpenRemote(url,name,mime,size,meta){
  return saveRemoteToNative(url,name,mime,size,meta).then(function(res){
    var target=(res&&(res.uri||res.path))||'';
    if(!target) throw new Error('下载完成但未取得文件位置');
    return GCFile.open(target,mime,name);
  });
}

/* 浏览器端：应用内 PDF 直接预览（无需切到文件管理器） */
function openPdfInApp(url,name){
  var v=$('pdfView');
  if(!v) return false;
  $('pvFrame').src=url+'#toolbar=1&view=FitH';
  $('pvName').textContent=name||'PDF 预览';
  v.classList.add('show');
  return true;
}
function closePdfInApp(){
  var v=$('pdfView');
  if(!v) return;
  v.classList.remove('show');
  var f=$('pvFrame'); if(f) f.src='about:blank';
}
function openStaticFile(fn){
  var url=exportsUrl(fn), abs=absStaticUrl(fn);
  var x=dlHist().filter(function(y){return y.file===fn||y.name===fn||y.alias===fn;})[0];
  var name=(x&&(x.alias||x.name))||fn;
  var mime=(x&&x.mime)||GCFile.mimeFor(name);
  var existingTarget=x&&(x.uri||x.path);
  if(GCFile.supported){
    var p;
    if(existingTarget){
      p=GCFile.open(existingTarget,mime,name).catch(function(){
        return downloadAndOpenRemote(abs,name,mime,x&&x.size,{
          src:x&&x.src,regen:x&&x.regen,file:fn,org:x&&x.org,fmt:x&&x.fmt
        });
      });
    }else{
      p=downloadAndOpenRemote(abs,name,mime,x&&x.size,{
        src:x&&x.src,regen:x&&x.regen,file:fn,org:x&&x.org,fmt:x&&x.fmt
      });
    }
    p.catch(function(err){
      if(/\.pdf$/i.test(fn)){
        var w=window.open(abs,'_blank');
        if(w) toast('已打开预览','可在浏览器菜单选择“分享”或“保存到文件”','✓');
        else toast('无法打开文件',err.message||'请点下载后在系统文件管理中打开','!');
      }else{
        httpGet(abs).then(function(t){
          $('rdTitle').textContent=name;
          $('rdMeta').style.display='none';
          $('rdBody').textContent=String(t).replace(/\n{3,}/g,'\n\n');
          applyTheme();
          $('reader').classList.add('show');
        }).catch(function(){ toast('打开失败','文件不存在、网络不可用或没有对应阅读器','!'); });
      }
    });
    return;
  }
  if(/\.pdf$/i.test(fn)){
    if(openPdfInApp(abs,name)){
      toast('已在应用内打开',name+' · 可点「用系统应用打开」分享给 WPS / PDF 阅读器','','✓');
      return;
    }
    window.open(abs,'_blank');
    return;
  }
  httpGet(abs).then(function(t){
    $('rdTitle').textContent=name;
    $('rdMeta').style.display='none';
    $('rdBody').textContent=t.replace(/\n{3,}/g,'\n\n');
    applyTheme();
    $('reader').classList.add('show');
  }).catch(function(){ toast('打开失败','文件不存在或网络不可用','!'); });
}
function reDownloadHistory(name){
  var x=dlHist().filter(function(y){return y.name===name;})[0];
  if(!x){ toast('记录不存在','请重新生成或下载','!'); return; }
  if(x.url && /^https?:/i.test(x.url)){
    downloadAndOpenRemote(x.url,x.alias||x.name,x.mime||GCFile.mimeFor(x.name),x.size,{
      src:x.src,regen:x.regen,file:x.file,org:x.org,fmt:x.fmt
    }).catch(function(){});
    return;
  }
  if(x.file){
    downloadStatic(x.file,x.size,{
      alias:x.alias||x.name,regen:x.regen,src:x.src,fmt:x.fmt,org:x.org,force:true
    });
    return;
  }
  if(x.regen){ reexportRecord(x.regen); return; }
  toast('请重新生成文件','该记录没有可直接下载的原始地址','!');
}
function openHistoryFile(x){
  if(liveUrls[x.name]){
    showBlobActions(x.alias||x.name,liveBlobs[x.name],{preview:/\.pdf$/i.test(x.name)});
    return;
  }
  var target=x.uri||x.path||x.nativePath||x.file||x.name;
  if(target&&GCFile.supported){
    openNativeRecord(x).catch(function(){
      if(x.url) reDownloadHistory(x.name);
      else if(x.file) openStaticFile(x.file);
      else toast('原文件已不存在','可尝试重新生成或下载','!');
    });
    return;
  }
  if(x.url&&GCFile.supported){
    downloadAndOpenRemote(x.url,x.alias||x.name,x.mime||GCFile.mimeFor(x.name),x.size,{
      src:x.src,regen:x.regen,file:x.file,org:x.org,fmt:x.fmt
    }).catch(function(){});
    return;
  }
  if(x.regen){
    reexportRecord(x.regen);
    return;
  }
  if(x.file||/\.pdf$/i.test(x.name)||/\.md$/i.test(x.name)||/\.csv$/i.test(x.name)){
    openStaticFile(x.file||x.name);
  }else{
    toast('本机文件已不在当前会话','请点“重新下载”或重新生成','!');
  }
}
function orgExportIds(org){
  var arr=S.articles.slice();
  if(org&&org!=='all') arr=arr.filter(function(a){return a.org===org;});
  return arr.sort(function(a,b){
    return (a.no||0)-(b.no||0) || String(a.id||'').localeCompare(String(b.id||''));
  }).map(function(a){return a.id;});
}
function orgDisplayName(org){
  if(org==='最高法') return '最高人民法院';
  if(org==='最高检') return '最高人民检察院';
  return '最高人民法院 + 最高人民检察院';
}
function renderDynamicExport(){
  var orgs=[
    {key:'all',short:'全部案例',desc:'最高法 + 最高检'},
    {key:'最高法',short:'最高人民法院',desc:'按当前同步数据实时生成'},
    {key:'最高检',short:'最高人民检察院',desc:'按当前同步数据实时生成'}
  ];
  return '<div class="card-sec"><div class="sec-h">动态全量导出 · 手动导出当前已同步案例</div>'+
    '<div style="padding:0 16px 8px" class="dl-note">不使用固定篇数文件，也不会在新增案例同步后自动导出。每次导出均读取本机已同步的最新案例；若官网有新批次，请先在“更新”页同步，再手动生成。网页 PDF 由前端直接生成并使用系统中文字体；长篇会分批下载，Word 生成为本地标准 DOCX。</div>'+
    orgs.map(function(o){
      var n=orgExportIds(o.key).length;
      var icon=o.key==='最高检'?'检':o.key==='最高法'?'法':'全';
      return '<div class="dl-item org-item export-card">'+
        '<div class="dl-ic">'+icon+'</div>'+
        '<div class="dl-info"><div class="n">'+esc(o.short)+' · '+n+' 篇</div>'+
        '<div class="p">'+esc(o.desc)+'</div></div>'+
        '<div class="dl-actions">'+
          '<button class="dl-open primary" data-dyn-export="'+esc(o.key)+'" data-fmt="'+(GCFile.isNative?'docx':'pdf')+'">导出 PDF / Word / MD</button>'+
        '</div></div>';
    }).join('')+'</div>';
}
function renderNativeFiles(){
  var box=$('nativeFileList');
  if(!box) return;
  if(!GCFile.supported){ box.innerHTML=''; return; }
  box.innerHTML='<div class="dl-note">正在读取本应用下载目录…</div>';
  GCFile.list().then(function(files){
    if(!$('nativeFileList')) return;
    if(!files.length){
      S.nativeFilePage=1;
      box.innerHTML='<div class="dl-note">下载目录中暂未发现本应用保存的文件。通过本页下载或导出的 Markdown、Word、PDF、JSON 等文件会显示在这里。</div>';
      return;
    }
    var pageSize=10;
    var pages=Math.max(1,Math.ceil(files.length/pageSize));
    if(S.nativeFilePage<1) S.nativeFilePage=1;
    if(S.nativeFilePage>pages) S.nativeFilePage=pages;
    var start=(S.nativeFilePage-1)*pageSize;
    var pageFiles=files.slice(start,start+pageSize);
    box.innerHTML=pageFiles.map(function(f){
      var name=f.name||f.displayName||'未命名文件';
      var mime=f.mime||GCFile.mimeFor(name);
      var isPdf=/pdf/i.test(mime+name), isMd=/markdown/i.test(mime+name)||/\.md$/i.test(name), isCsv=/csv/i.test(mime+name)||/\.csv$/i.test(name);
      var target=f.uri||f.path||'';
      var meta=[f.size?fmtSize(f.size):'', f.date||f.modified||''].filter(Boolean).join(' · ');
      return '<div class="dl-item org-item"><div class="dl-ic'+(isMd?' md':isCsv?' csv':'')+'">'+exportKindLabel(name,mime)+'</div>'+
        '<div class="dl-info"><div class="n">'+esc(name)+'</div>'+
        (f.path?'<span class="orig">'+esc(f.path)+'</span>':'')+
        (meta?'<div class="p">'+esc(meta)+'</div>':'')+'</div>'+
        '<div class="dl-actions">'+
        '<button class="dl-open ghost" data-native-open="'+esc(target)+'" data-native-name="'+esc(name)+'" data-native-mime="'+esc(mime)+'">打开</button>'+
        '<button class="dl-open danger" data-native-del="'+esc(name)+'" data-native-uri="'+esc(target)+'">删除</button>'+
        '</div></div>';
    }).join('')+compactPagerHtml(files.length,S.nativeFilePage,pageSize,'dl-native-pager');
    bindPager(box,function(page){
      S.nativeFilePage=page;
      renderNativeFiles();
      box.scrollIntoView({behavior:'smooth',block:'start'});
    });
    Array.prototype.forEach.call(box.querySelectorAll('[data-native-open]'),function(b){
      b.onclick=function(){
        var target=b.dataset.nativeOpen;
        if(!target){ toast('无法打开','未取得文件地址，请重新下载','!'); return; }
        GCFile.open(target,b.dataset.nativeMime,b.dataset.nativeName).catch(function(err){
          toast('打开失败',err.message||'未找到可打开该文件的应用','!');
        });
      };
    });
    Array.prototype.forEach.call(box.querySelectorAll('[data-native-del]'),function(b){
      b.onclick=function(){
        deleteDownloadRecord(b.dataset.nativeDel,{uri:b.dataset.nativeUri,name:b.dataset.nativeDel});
      };
    });
  }).catch(function(err){
    if($('nativeFileList')) box.innerHTML='<div class="dl-note">暂时无法枚举下载目录：'+esc(err.message||'系统权限受限')+'。已保存的文件仍可在系统“文件管理 → Download”中打开或删除。</div>';
  });
}
function exportFormatKey(e){
  var f=String((e&&e.fmt)||'').toLowerCase();
  var n=String((e&&(e.name||e.alias))||'').toLowerCase();
  if(f==='docx'||f==='doc'||/\.docx?$/.test(n)||(e&&e.mime&&/wordprocessingml|msword/.test(e.mime))) return 'docx';
  if(f==='pdf'||/\.pdf$/.test(n)||(e&&e.mime&&/pdf/.test(e.mime))) return 'pdf';
  if(f==='md'||f==='markdown'||/\.md$|\.markdown$/.test(n)) return 'md';
  if(f==='csv'||/\.csv$/.test(n)) return 'csv';
  return f||'file';
}
function formatLabel(fmt){
  return {pdf:'PDF',docx:'Word',md:'MD',csv:'CSV',file:'文件'}[fmt]||String(fmt||'文件').toUpperCase();
}
function orgKeyForFull(list){
  if(!list||!list.length) return null;
  var total=S.articles.length;
  if(list.length===total) return 'all';
  var org0=list[0].org;
  var sameOrg=list.every(function(a){return a.org===org0;});
  if(!sameOrg) return null;
  var cnt=S.articles.filter(function(a){return a.org===org0;}).length;
  if(list.length!==cnt) return null;
  return org0==='最高法'?'最高法':(org0==='最高检'?'最高检':null);
}
function groupStaticExports(items){
  var map={}, groups=[];
  (items||[]).forEach(function(e){
    var base=stripExt(e.name||e.alias||'未命名文件');
    var key=base.toLowerCase();
    if(!map[key]){
      map[key]={base:base,key:key,files:{},items:[],org:''};
      groups.push(map[key]);
    }
    var g=map[key], fmt=exportFormatKey(e);
    g.items.push(e);
    if(!g.files[fmt]) g.files[fmt]=e;
  });
  groups.forEach(function(g){
    var first=g.items[0]||{};
    var n=g.base;
    if(/最高人民法院/.test(n)) g.org='最高法';
    else if(/最高人民检察院/.test(n)) g.org='最高检';
    else if(/全部指导性案例/.test(n)) g.org='all';
    g.title=staticGroupTitle(n);
    g.source=first.src||'';
  });
  return groups;
}
function staticGroupTitle(base){
  var titles={
    '全部指导性案例':'全部指导性案例（最高法 + 最高检）',
    '最高人民法院指导性案例全册':'最高人民法院指导性案例全册',
    '最高人民检察院指导性案例全册':'最高人民检察院指导性案例全册'
  };
  if(titles[base]) return titles[base];
  var m=base.match(/^自动导出_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/);
  if(m){
    return '官网同步摘录 · '+m[1]+'-'+m[2]+'-'+m[3]+' '+m[4]+':'+m[5]+':'+m[6];
  }
  return base.replace(/_/g,' ');
}
function staticGroupCard(g,opts){
  opts=opts||{};
  var order=['pdf','docx','md'];
  var firstFmt=order.filter(function(f){return g.files[f];})[0]||exportFormatKey(g.items[0]);
  var iconText=g.items.length>1?'集':formatLabel(firstFmt);
  var sizeParts=order.filter(function(f){return g.files[f]&&g.files[f].size;}).map(function(f){
    return formatLabel(f)+' '+fmtSize(g.files[f].size);
  });
  var meta=sizeParts.join(' · ');
  if(g.source) meta+=(meta?' · ':'')+esc(g.source);
  var title=opts.title||g.title;
  var hint=opts.hint||'';
  if(!hint) hint='含正文与来源信息；点右侧“导出”可选择 PDF、Word 或 Markdown，点标题可预览 PDF。';
  var openName=g.files[firstFmt]?g.files[firstFmt].name:'';
  var titleHtml=openName
    ? '<button type="button" class="dl-info book-open" data-static-open="'+esc(openName)+'" aria-label="预览'+esc(title)+'">'+
        '<span class="n">'+esc(title)+'</span>'+
        (meta?'<span class="p">'+meta+'</span>':'')+
        (hint?'<span class="p">'+esc(hint)+'</span>':'')+
      '</button>'
    : '<div class="dl-info"><div class="n">'+esc(title)+'</div>'+
        (meta?'<div class="p">'+meta+'</div>':'')+
        (hint?'<div class="p">'+esc(hint)+'</div>':'')+'</div>';
  var defaultFmt=GCFile.isNative?'docx':'pdf';
  var buttons=order.filter(function(f){return g.files[f];}).map(function(f){
    var item=g.files[f]||{};
    return '<button type="button" class="dl-open'+(f===defaultFmt?' primary':'')+'"'+
      ' data-static-dl="'+esc(item.name||'')+'" data-static-size="'+(item.size||0)+'"'+
      ' data-static-org="'+esc(g.org||'')+'" data-static-fmt="'+f+'">'+formatLabel(f)+'</button>';
  }).join('');
  return '<div class="dl-item org-item full-book-item static-group-item">'+
    '<div class="dl-ic '+firstFmt+'">'+iconText+'</div>'+titleHtml+
    '<div class="dl-actions">'+buttons+'</div></div>';
}
function normalizeCaseTitle(s){
  return String(s||'').replace(/\s+/g,'');
}
function parseStaticCaseHeading(line){
  var m=String(line||'').match(/^##\s+(?:\d+[.、]\s*)?(.+?)\s*$/);
  if(!m) return null;
  var raw=m[1].trim();
  var colonMatch=raw.match(/^(.*?号)\s*[:：]\s*(.+)$/);
  if(colonMatch) return {label:colonMatch[1].trim(),title:colonMatch[2].trim()};
  var parts=raw.split(/\u3000+/).map(function(x){return x.trim();}).filter(Boolean);
  if(parts.length>=2) return {label:parts[0],title:parts.slice(1).join('\u3000').trim()};
  var labelOnly=raw.match(/^(.*?号)(?:\s*[:：].*)?$/);
  return labelOnly?{label:labelOnly[1].trim(),title:''}:{label:'',title:raw};
}
function findCasesForStaticMD(mdText){
  var ids=[], seen={}, matchedLabels={}, headingCount=0;
  var lines=String(mdText||'').split(/\r?\n/);
  lines.forEach(function(line){
    var heading=parseStaticCaseHeading(line);
    if(!heading||!heading.label) return;
    headingCount++;
    var label=heading.label;
    var title=heading.title;
    var a=S.articles.filter(function(x){
      return x.label===label && (!title||normalizeCaseTitle(x.title)===normalizeCaseTitle(title));
    })[0];
    if(!a) a=S.articles.filter(function(x){return x.label===label;})[0];
    if(a&&!seen[a.id]){
      seen[a.id]=true;
      matchedLabels[label]=true;
      ids.push(a.id);
    }
  });
  return {ids:ids,matched:Object.keys(matchedLabels).length,headings:headingCount};
}
/* 按 组织+格式+篇数 找整册成品；org 为空时全组搜索 */
function staticSnapshotFor(org,fmt,count){
  if(!count) return null;
  var all=window.STATIC_FULL||{};
  var groups=org?[org]:Object.keys(all);
  for(var g=0;g<groups.length;g++){
    var arr=all[groups[g]]||[];
    for(var i=0;i<arr.length;i++){
      if(arr[i].fmt===fmt&&Number(arr[i].count)===Number(count)) return {snap:arr[i],org:groups[g]};
    }
  }
  return null;
}
async function generateStaticWord(base,org,fmt){
  fmt=fmt||S.fmt||(GCFile.isNative?'docx':'pdf');
  if(fmt==='csv') fmt='md';
  var mdName=base+'.md';
  var fmtName=formatLabel(fmt);
  var title=staticGroupTitle(base)+' '+fmtName+'版';
  var fallbackUsed=false;
  function start(ids,sourceLabel){
    if(!ids||!ids.length){
      toast('未能匹配该批次的案例','可在案例列表勾选后，用上方“生成并下载”导出','!');
      return;
    }
    /* 篇数与该格式的整册成品完全一致时，直接下成品，不再让浏览器重排 */
    var snapHit=staticSnapshotFor(org||'',fmt,ids.length);
    if(snapHit){
      var stAlias=ensureFileExt(sanitizeFileName(base,base),fmt);
      toast('已直接用整册成品',''+ids.length+' 篇已内置公文排版成品，无需本机重排','✓');
      downloadStatic(snapHit.snap.file,snapHit.snap.size,{
        alias:stAlias,src:'离线全量成品（公文排版）',org:snapHit.org,fmt:fmt,force:true
      });
      return;
    }
    var regen={
      kind:'ids',ids:ids,fmt:fmt,title:title,nameBase:base,filePrefix:base,
      dynamic:false,org:org||'',version:'annotated',src:sourceLabel||('固定快照'+fmtName+'生成')
    };
    doExport(ids,fmt,{
      title:title,dynamic:false,org:org||'',filePrefix:base,nameBase:base,
      versionSuffix:true,src:sourceLabel||('固定快照'+fmtName+'生成'),regen:regen
    });
  }
  toast('正在读取固定版本','匹配原文后打开导出设置','…');
  var ids=[], matched=null;
  try{
    var fetched=await fetchExportSnapshot(mdName);
    matched=findCasesForStaticMD(fetched.text);
    ids=matched.ids;
    if(matched.headings>0&&matched.matched<matched.headings){
      toast('部分案例未匹配','快照标题 '+matched.headings+' 条，已匹配 '+matched.matched+' 条；可改用上方动态全量导出','!');
    }
  }catch(err){
    console.warn('read static snapshot failed',err);
    clog('固定快照读取失败，准备使用本机当前数据兜底：'+((err&&err.message)||String(err)));
    fallbackUsed=true;
    if(org==='最高法'||org==='最高检'||org==='all'){
      ids=orgExportIds(org==='all'?'all':org);
    }
  }
  if(!ids.length){
    toast('批次目录读取失败','请检查网络后重试；也可在上方选择范围和格式生成','!');
    return;
  }
  if(fallbackUsed){
    toast('已改用本机案例数据','固定快照目录暂不可访问，本次按当前已同步的 '+ids.length+' 篇生成','!');
  }
  start(ids,fallbackUsed?'固定快照读取失败，改用本机当前数据生成':'固定版本 Markdown 匹配生成');
}
function historyGroupKey(x){
  return stripExt(x.alias||x.name||'未命名导出').toLowerCase();
}
function groupHistoryRecords(hist){
  var map={}, groups=[];
  (hist||[]).forEach(function(x,i){
    var key=historyGroupKey(x);
    if(!map[key]){
      var title=stripExt(x.alias||x.name||'未命名导出');
      map[key]={key:key,title:title,records:[],size:0,ts:x.ts||'',formats:[]};
      groups.push(map[key]);
    }
    var g=map[key], fmt=exportFormatKey(x);
    g.records.push({x:x,i:i});
    g.size+=Number(x.size)||0;
    if(x.ts&&(!g.ts||x.ts<g.ts)) g.ts=x.ts;
    if(g.formats.indexOf(fmt)<0) g.formats.push(fmt);
  });
  return groups;
}
function historyGroupCard(g){
  var first=g.records[0]||{x:{}};
  var firstFmt=exportFormatKey(first.x);
  var icon=g.records.length>1?'集':formatLabel(firstFmt);
  var formatText=g.formats.map(formatLabel).join(' / ');
  var head='<div class="hg-head"><div class="dl-ic '+firstFmt+'">'+icon+'</div>'+
    '<div class="hg-main"><div class="hg-title">'+esc(g.title)+'</div>'+
    '<div class="hg-meta">'+esc(formatText)+(g.size?' · '+fmtSize(g.size):'')+(g.ts?' · '+esc(g.ts):'')+'</div></div></div>';
  var rows=g.records.map(function(r){
    var x=r.x,i=r.i;
    var fmt=exportFormatKey(x), label=formatLabel(fmt);
    var live=!!liveUrls[x.name];
    var sameBase=stripExt(x.alias||x.name||'')===g.title;
    var displayName=sameBase?label+' 文件':(x.alias||x.name);
    var meta=(x.size?fmtSize(x.size)+' · ':'')+(x.ts?esc(x.ts):'')+(x.src?' · '+esc(x.src):'');
    var orig=x.alias?'<div class="hf-orig">原名：'+esc(x.name)+'</div>':'';
    var buttons=
      '<button type="button" class="dl-open ghost" data-rn="'+esc(x.name)+'">'+(live?'改名另存':'改名')+'</button>'+
      (x.regen?'<button type="button" class="dl-open" data-regen="'+i+'">重生成</button>':'')+
      ((x.file||x.url)?'<button type="button" class="dl-open ghost" data-resave-hist="'+esc(x.name)+'">重新下载</button>':'')+
      '<button type="button" class="dl-open" data-open-hist="'+esc(x.name)+'">打开</button>'+
      (live?'<button type="button" class="dl-open ghost" data-live="'+esc(x.name)+'">分享</button>':'')+
      '<button type="button" class="dl-open danger" data-del-hist="'+esc(x.name)+'">删除</button>';
    return '<div class="hist-format-row">'+
      '<div class="hf-top"><span class="hf-badge '+fmt+'">'+label+'</span>'+
        '<div class="hf-main"><div class="hf-name">'+esc(displayName)+'</div>'+
        (meta?'<div class="hf-meta">'+meta+'</div>':'')+orig+'</div></div>'+
      '<div class="hf-actions">'+buttons+'</div></div>';
  }).join('');
  var hasDocx=g.formats.indexOf('docx')>=0;
  var regenIndex=-1;
  if(!hasDocx){
    for(var i=0;i<g.records.length;i++){
      if(g.records[i].x.regen){ regenIndex=g.records[i].i; break; }
    }
  }
  var addWord=(regenIndex>=0)?
    '<button type="button" class="dl-open ghost hg-word" data-add-docx="'+regenIndex+'">补生成 Word</button>':'';
  return '<div class="dl-item org-item history-group">'+head+
    '<div class="hist-rows">'+rows+'</div>'+
    (addWord?'<div class="hg-add">'+addWord+'</div>':'')+
    '</div>';
}
function renderDownloads(){
  var main=S.exports.filter(function(e){return e.main;});
  var rest=S.exports.filter(function(e){return !e.main;});
  var pathHint='<div class="dl-path">'+
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 3v12m0 0l-4-4m4 4l4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>'+
    '<div><b>保存位置：</b>手机「下载 / Download」目录；也可点“分享”交给 WPS、PDF 阅读器或文件管理。</div>'+
    '</div>';
  var total=S.articles.length;
  var countCourt=orgExportIds('最高法').length;
  var countJcy=orgExportIds('最高检').length;
  var selectedCount=S.selected.size;
  if(['all','最高法','最高检','selected'].indexOf(S.dlScope)<0) S.dlScope='all';
  if(S.dlScope==='selected'&&!selectedCount) S.dlScope='all';
  if(['pdf','docx','md'].indexOf(S.fmt)<0) S.fmt='pdf';
  function scopeButton(key,label,count,disabled){
    return '<button type="button" class="seg-btn'+(S.dlScope===key?' active':'')+(disabled?' is-disabled':'')+'" data-scope="'+key+'"'+(disabled?' aria-disabled="true"':'')+'>'+
      '<span>'+label+'</span><b>'+count+'</b></button>';
  }
  var builder='<div class="card-sec export-builder">'+
    '<div class="eb-title">导出范围</div>'+
    '<div class="seg scope" id="dlScopeSeg">'+
      scopeButton('all','全部',total,false)+
      scopeButton('最高法','最高法',countCourt,false)+
      scopeButton('最高检','最高检',countJcy,false)+
      scopeButton('selected','已选',selectedCount,!selectedCount)+
    '</div>'+
    '<div class="eb-title">文件格式</div>'+
    '<div class="seg format" id="dlFmtSeg">'+
      '<button type="button" class="seg-btn'+(S.fmt==='pdf'?' active':'')+'" data-fmt="pdf"><span>PDF</span><b>A4 排版</b></button>'+
      '<button type="button" class="seg-btn'+(S.fmt==='docx'?' active':'')+'" data-fmt="docx"><span>WORD</span><b>公文版式</b></button>'+
      '<button type="button" class="seg-btn'+(S.fmt==='md'?' active':'')+'" data-fmt="md"><span>MD</span><b>Markdown</b></button>'+
    '</div>'+
    '<button type="button" class="eb-primary" id="dlGenerate">生成并下载</button>'+
    '<div class="eb-foot">'+
      '<p class="eb-note">长文自动分批，PDF 失败可转 Word。</p>'+
    '</div>'+
  '</div>';
  var mainGroups=groupStaticExports(main);
  var restGroups=groupStaticExports(rest);
  var fixedInner='';
  if(mainGroups.length){
    fixedInner+='<div class="dl-note">同一册的 PDF、Word、Markdown 已合并为一张卡片；固定版本不随官网更新，需要最新案例请使用上方导出范围。</div>'+
      mainGroups.map(function(g){
        var hint=g.files.pdf?'含封面、目录和页码；点标题可预览 PDF。':'';
        if(!hint&&g.files.md) hint='同名 Markdown 可直接下载；Word 可按当前已同步数据生成。';
        return staticGroupCard(g,{hint:hint});
      }).join('');
  }
  if(restGroups.length){
    fixedInner+='<div class="dl-subtitle">官网同步摘录</div>'+restGroups.map(function(g){
      return staticGroupCard(g,{hint:'官网正文自动清洗形成的固定快照；Word 可按该批次重新生成。'});
    }).join('');
  }
  var fixedCount=main.length+rest.length;
  var fixedDetails=fixedInner?
    '<details class="dl-collapse" id="fixedCollapse"'+(S.dlFixedOpen?' open':'')+'>'+
      '<summary>固定版本与自动摘录<span class="count-pill">'+fixedCount+' 个文件</span><span class="chev">⌄</span></summary>'+
      '<div class="dl-collapse-body">'+fixedInner+'</div>'+
    '</details>':'';
  var hist=dlHist();
  var histGroups=groupHistoryRecords(hist);
  var histPageSize=5;
  var histPages=Math.max(1,Math.ceil(histGroups.length/histPageSize));
  if(S.dlHistoryPage<1) S.dlHistoryPage=1;
  if(S.dlHistoryPage>histPages) S.dlHistoryPage=histPages;
  var histStart=(S.dlHistoryPage-1)*histPageSize;
  var histPageGroups=histGroups.slice(histStart,histStart+histPageSize);
  var historyBody='';
  if(hist.length){
    historyBody+='<div class="dl-history-head"><div class="dl-subtitle">导出批次 · '+histGroups.length+' 组 / '+hist.length+' 个文件</div>'+
      '<button type="button" class="up-btn ghost" id="histClear">清空</button></div>';
    historyBody+=histPageGroups.map(historyGroupCard).join('')+
      compactPagerHtml(histGroups.length,S.dlHistoryPage,histPageSize,'dl-hist-pager');
  }else{
    historyBody+='<div class="dl-note">这里只记录当前浏览器中的导出操作，不会自动列出手机“下载”文件夹里的全部文件。导出或下载后，可在这里改名、重新生成或再次下载。</div>';
  }
  if(GCFile.supported){
    historyBody+='<div class="dl-history-head"><div class="dl-subtitle">本机下载目录</div>'+
      '<button type="button" class="up-btn ghost" id="nativeRefresh">刷新</button></div>'+
      '<div id="nativeFileList"></div>';
  }
  var historyDetails='<details class="dl-collapse" id="historyCollapse"'+(S.dlHistoryOpen?' open':'')+'>'+
    '<summary>下载历史与本机文件<span class="count-pill">'+hist.length+' 条记录</span><span class="chev">⌄</span></summary>'+
    '<div class="dl-collapse-body">'+historyBody+'</div>'+
  '</details>';
  var html=pathHint+builder+fixedDetails+historyDetails;
  $('dlList').innerHTML=html;
  renderNativeFiles();
  Array.prototype.forEach.call(['fixedCollapse','historyCollapse'],function(id){
    var el=$(id);
    if(el) el.addEventListener('toggle',function(){
      if(id==='fixedCollapse') S.dlFixedOpen=el.open;
      else S.dlHistoryOpen=el.open;
    });
  });
  bindPager(document.querySelector('#historyCollapse .dl-hist-pager'),function(page){
    S.dlHistoryPage=page;
    S.dlHistoryOpen=true;
    renderDownloads();
    var panel=$('historyCollapse');
    if(panel) panel.scrollIntoView({behavior:'smooth',block:'start'});
  });
  var c=$('histClear');
  if(c) c.onclick=function(){
    Object.keys(liveUrls).forEach(function(name){
      URL.revokeObjectURL(liveUrls[name]);
      delete liveUrls[name];
      delete liveBlobs[name];
    });
    LS.set(DL_KEY,[]);
    S.dlHistoryPage=1;
    renderDownloads();
    toast('下载记录已清空','手机下载目录中的原文件仍需手动删除','✓');
  };
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-del-hist]'),function(b){
    b.onclick=function(){ deleteDownloadRecord(b.dataset.delHist); };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-resave-hist]'),function(b){
    b.onclick=function(){ reDownloadHistory(b.dataset.resaveHist); };
  });
  var nativeRefresh=$('nativeRefresh');
  if(nativeRefresh) nativeRefresh.onclick=renderNativeFiles;
  var scopeSeg=$('dlScopeSeg'), fmtSeg=$('dlFmtSeg'), genBtn=$('dlGenerate');
  function updateDlBuilder(){
    var labels={
      all:'生成全部 '+total+' 篇',
      '最高法':'生成最高法 '+countCourt+' 篇',
      '最高检':'生成最高检 '+countJcy+' 篇',
      selected:'导出已选 '+selectedCount+' 篇'
    };
    if(genBtn) genBtn.textContent=labels[S.dlScope]||labels.all;
    if(scopeSeg){
      Array.prototype.forEach.call(scopeSeg.querySelectorAll('[data-scope]'),function(b){
        var active=b.dataset.scope===S.dlScope;
        b.classList.toggle('active',active);
        b.setAttribute('aria-pressed',active?'true':'false');
      });
    }
    if(fmtSeg){
      Array.prototype.forEach.call(fmtSeg.querySelectorAll('[data-fmt]'),function(b){
        var active=b.dataset.fmt===S.fmt;
        b.classList.toggle('active',active);
        b.setAttribute('aria-pressed',active?'true':'false');
      });
    }
  }
  updateDlBuilder();
  if(scopeSeg){
    scopeSeg.onclick=function(e){
      var b=e.target.closest('[data-scope]');
      if(!b) return;
      var scope=b.dataset.scope;
      if(scope==='selected'&&!selectedCount){
        toast('还没有勾选案例','可在案例列表勾选，或直接导出全部','!');
        return;
      }
      S.dlScope=scope;
      updateDlBuilder();
    };
  }
  if(fmtSeg){
    fmtSeg.onclick=function(e){
      var b=e.target.closest('[data-fmt]');
      if(!b) return;
      S.fmt=b.dataset.fmt;
      updateDlBuilder();
    };
  }
  if(genBtn){
    genBtn.onclick=function(){
      if(S.dlScope==='selected'){
        if(!selectedCount){
          toast('还没有勾选案例','可在案例列表勾选，或直接导出全部','!');
          return;
        }
        doExport(null,S.fmt,{
          title:'导出已选案例 '+selectedCount+' 篇',
          filePrefix:'指导性案例已选',
          dynamic:true
        });
      }else{
        exportOrg(S.dlScope==='最高法'||S.dlScope==='最高检'?S.dlScope:'all',S.fmt);
      }
    };
  }
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-dl]'),function(b){
    b.onclick=function(){
      var name=b.dataset.dl;
      if(b.dataset.openCached==='1'&&!GCFile.supported&&dlHas(name)){
        openStaticFile(name);
        return;
      }
      dlStatic(name,+b.dataset.size||0);
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-static-open]'),function(b){
    b.onclick=function(){ openStaticFile(b.dataset.staticOpen); };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-static-dl]'),function(b){
    b.onclick=function(){
      var fn=b.dataset.staticDl;
      if(!fn){ toast('该成品缺少文件名','请重新同步后再试','!'); return; }
      closeReader();
      downloadStatic(fn,+b.dataset.staticSize||0,{
        src:'离线全量成品（公文排版）',org:b.dataset.staticOrg||'',fmt:b.dataset.staticFmt||'',force:true
      });
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-static-gen-docx],[data-static-export]'),function(b){
    b.onclick=function(){
      closeReader();
      generateStaticWord(
        b.dataset.staticGenDocx||b.dataset.staticExport,
        b.dataset.staticOrg||'',
        b.dataset.staticFmt||''
      );
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-dyn-export]'),function(b){
    b.onclick=function(){
      closeReader();
      exportOrg(b.dataset.dynExport||'all',b.dataset.fmt||S.fmt);
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-add-docx]'),function(b){
    b.onclick=function(){
      var x=dlHist()[+b.dataset.addDocx];
      if(!x||!x.regen){ toast('该记录不能直接补生成 Word','可重新选择范围后导出','!'); return; }
      closeReader();
      reexportRecord(Object.assign({},x.regen,{fmt:'docx'}));
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-open-hist]'),function(b){
    b.onclick=function(){
      var x=dlHist().filter(function(y){return y.name===b.dataset.openHist;})[0];
      if(x) openHistoryFile(x);
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-live]'),function(b){
    b.onclick=function(){
      var name=b.dataset.live, blob=liveBlobs[name];
      if(blob) showBlobActions(dlAlias(name)||name,blob,{preview:/\.pdf$/i.test(name)});
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-regen]'),function(b){
    b.onclick=function(){
      var x=dlHist()[+b.dataset.regen];
      if(x&&x.regen){
        closeReader();
        reexportRecord(x.regen);
      }
    };
  });
  Array.prototype.forEach.call($('dlList').querySelectorAll('[data-rn]'),function(b){
    b.onclick=function(){
      var name=b.dataset.rn;
      var x=dlHist().filter(function(y){return y.name===name;})[0]||{};
      var cur=dlAlias(name)||name;
      var liveBlob=liveBlobs[name];
      var ext=fileExt(name)||fileExt(cur);
      var title=liveBlob?'改名并保存':'修改下载名称';
      var desc=liveBlob
        ? '当前页面仍保留文件内容。保存为新名称时无需重新生成或联网下载，会直接生成一份新文件名副本。'
        : '当前页面已释放原文件内容，网页不能直接改写系统下载目录中的旧文件。可先修改记录名称；若要保存新文件名，需要重新生成或下载。';
      openModal('<h3>'+esc(title)+'</h3><p class="sub">'+esc(desc)+'</p>'+
        '<input id="rnInput" class="dl-name-input" value="'+esc(cur)+'" placeholder="例如：最高法-285篇-全文PDF">'+
        '<div class="dl-note">'+(liveBlob?'若系统已保存旧文件，浏览器通常不能覆盖它；新名称文件会另存一份，旧文件可在文件管理中删除。':'若手机支持文件管理，也可以直接在“下载/Download”目录长按旧文件重命名。')+'</div>'+
        '<div class="m-actions"><button class="ghost" id="rnCancel">取消</button><button class="go" id="rnOk">'+(liveBlob?'改名并保存':'保存名称')+'</button></div>');
      var inp=$('rnInput');
      inp.focus(); inp.setSelectionRange(inp.value.length,inp.value.length);
      $('rnCancel').onclick=closeModal;
      $('rnOk').onclick=function(){
        var v=sanitizeFileName(inp.value,cur);
        v=ensureFileExt(v,ext);
        if(liveBlob){
          downloadBlob(liveBlob,v);
          dlRename(name,v);
          closeModal();
          toast('已按新名称保存','未重新生成或下载；新文件为「'+v+'」','✓');
        }else{
          dlRename(name,v);
          closeModal();
          toast('名称已更新','下次重新生成或下载时将使用「'+v+'」','✓');
        }
      };
    };
  });
}

/* ---------- 内置官网直连源（只读展示） ---------- */
function renderSources(){
  $('srcCount').textContent=S.sources.length+' 个内置官网';
  $('srcList').innerHTML=S.sources.map(function(s){
    return '<div class="src-row"><div class="nm">'+esc(s.name)+'<small>'+esc(s.url)+'</small></div>'+
      '<span class="badge" style="flex:none">'+(s.enabled?'直连':'栏目')+'</span></div>';
  }).join('');
}
function renderLog(){
  $('logBox').textContent=S.log.slice().reverse().join('\n')||'暂无日志';
}

/* ---------- Markdown 阅读、A4 打印 ---------- */
function safeMdUrl(url){
  try{ return decodeURIComponent(String(url).replace(/&amp;/g,'&')); }
  catch(e){ return String(url).replace(/&amp;/g,'&'); }
}
function mdInline(text){
  var s=esc(String(text||''));
  s=s.replace(/`([^`]+)`/g,'<code>$1</code>');
  s=s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,function(m,alt,url){
    var u=safeMdUrl(url);
    if(!/^(https?:|data:image\/|\/|#)/i.test(u)) return m;
    return '<img alt="'+alt+'" src="'+url+'">';
  });
  s=s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g,function(m,label,url){
    var u=safeMdUrl(url);
    if(!/^(https?:|mailto:|\/|#)/i.test(u)) return m;
    return '<a href="'+url+'" target="_blank" rel="noopener noreferrer">'+label+'</a>';
  });
  s=s.replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
  s=s.replace(/(^|[^*])\*([^*\n]+)\*/g,'$1<em>$2</em>');
  s=s.replace(/~~([^~]+)~~/g,'<del>$1</del>');
  return s;
}
function mdSplitRow(line){
  return line.replace(/^\||\|$/g,'').split('|').map(function(c){return c.trim();});
}
function mdIsSeparator(line){
  return /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(line);
}
function markdownToHtml(src){
  var lines=String(src||'').replace(/\r\n?/g,'\n').split('\n'), out=[], i=0, inCode=false, code=[];
  function flushCode(){
    if(!code.length) return;
    out.push('<pre><code>'+esc(code.join('\n'))+'</code></pre>');
    code=[];
  }
  while(i<lines.length){
    var line=lines[i];
    if(/^```/.test(line.trim())){
      if(inCode){ flushCode(); inCode=false; } else { inCode=true; }
      i++; continue;
    }
    if(inCode){ code.push(line); i++; continue; }
    if(!line.trim()){ i++; continue; }
    var h=/^(#{1,6})\s+(.+)$/.exec(line);
    if(h){ out.push('<h'+h[1].length+'>'+mdInline(h[2])+'</h'+h[1].length+'>'); i++; continue; }
    if(/^\s*---+\s*$/.test(line)){ out.push('<hr>'); i++; continue; }
    if(/^\s*>\s?/.test(line)){
      var quote=[];
      while(i<lines.length && /^\s*>\s?/.test(lines[i])){
        quote.push(lines[i].replace(/^\s*>\s?/,'')); i++;
      }
      out.push('<blockquote>'+quote.map(function(x){return '<p>'+mdInline(x)+'</p>';}).join('')+'</blockquote>');
      continue;
    }
    if(/^\s*[-*+]\s+/.test(line)||/^\s*\d+\.\s+/.test(line)){
      var ordered=/^\s*\d+\.\s+/.test(line), items=[], re=ordered?/^\s*\d+\.\s+/: /^\s*[-*+]\s+/;
      while(i<lines.length && re.test(lines[i])){
        items.push('<li>'+mdInline(lines[i].replace(re,''))+'</li>'); i++;
      }
      out.push((ordered?'<ol>':'<ul>')+items.join('')+(ordered?'</ol>':'</ul>'));
      continue;
    }
    if(i+1<lines.length && mdIsSeparator(lines[i+1]) && line.indexOf('|')>=0){
      var head=mdSplitRow(line), rows=[], j=i+2;
      while(j<lines.length && lines[j].trim() && lines[j].indexOf('|')>=0){
        rows.push('<tr>'+mdSplitRow(lines[j]).map(function(c){return '<td>'+mdInline(c)+'</td>';}).join('')+'</tr>');
        j++;
      }
      out.push('<table><thead><tr>'+head.map(function(c){return '<th>'+mdInline(c)+'</th>';}).join('')+'</tr></thead><tbody>'+rows.join('')+'</tbody></table>');
      i=j; continue;
    }
    var para=[];
    while(i<lines.length && lines[i].trim() && !/^(#{1,6})\s+/.test(lines[i]) && !/^\s*>\s?/.test(lines[i])
      && !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+\.\s+/.test(lines[i]) && !/^\s*---+\s*$/.test(lines[i])
      && !/^```/.test(lines[i]) && !(i+1<lines.length && mdIsSeparator(lines[i+1]))){
      para.push(lines[i].trim()); i++;
    }
    out.push('<p>'+mdInline(para.join('<br>'))+'</p>');
  }
  flushCode();
  return '<div class="markdown-body">'+out.join('\n')+'</div>';
}
function markdownPrintCss(){
  return '@page{size:A4;margin:37mm 26mm 35mm 28mm;'+
    '@bottom-center{content:"— " counter(page) " —";font-family:"SimSun",serif;font-size:9pt;color:#555;}}'+
    'body{margin:0;color:#000;font-family:"FangSong_GB2312","仿宋_GB2312","FangSong","仿宋","SimSun",serif;font-size:16pt;line-height:1.55;text-align:justify}'+
    'h1,h2,h3,h4{font-family:"SimHei","黑体","Noto Sans CJK SC",sans-serif;color:#000;line-height:1.45;break-after:avoid;page-break-after:avoid}'+
    'h1{font-size:22pt;font-weight:normal;text-align:center;margin:0 0 16pt}'+
    'h2{font-size:16pt;margin:14pt 0 8pt;break-before:page;page-break-before:always}'+
    'h2:first-of-type{break-before:auto;page-break-before:auto}'+
    'h3{font-size:15pt;margin:11pt 0 6pt}h4{font-size:14pt;margin:9pt 0 5pt}'+
    'p{margin:0 0 5pt;text-indent:2em;orphans:2;widows:2}'+
    'blockquote{margin:7pt 0;padding:4pt 10pt;border-left:3pt solid #8B1A1A;background:#F7F0F0;text-indent:0;break-inside:avoid;page-break-inside:avoid}'+
    'blockquote p{text-indent:0;margin:2pt 0}'+
    'ul,ol{margin:5pt 0 7pt;padding-left:2.2em}li{margin:2pt 0;orphans:2;widows:2}'+
    'table{border-collapse:collapse;width:100%;font-size:10.5pt;line-height:1.45;margin:7pt 0}th,td{border:.6pt solid #333;padding:4pt 5pt;vertical-align:top;text-align:left}'+
    'thead{display:table-header-group}tr{break-inside:avoid;page-break-inside:avoid}'+
    'pre,code{font-family:Consolas,Menlo,monospace}pre{white-space:pre-wrap;word-break:break-word;background:#f5f5f5;padding:8pt;break-inside:avoid;page-break-inside:avoid}'+
    'img{max-width:100%;break-inside:avoid}hr{border:0;border-top:.6pt solid #999;margin:10pt 0}'+
    '.plain-print{white-space:pre-wrap;word-break:break-word;text-indent:2em}';
}
function printHtmlDocument(title,htmlBody){
  var html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>'+esc(title)+'</title><style>'+markdownPrintCss()+'</style></head><body>'+htmlBody+'</body></html>';
  var url=URL.createObjectURL(new Blob([html],{type:'text/html;charset=utf-8'}));
  var iframe=document.createElement('iframe');
  iframe.setAttribute('aria-hidden','true');
  /* 不能用 opacity:0：打印时 iframe 会整体透明，表现为打印预览空白。离屏即可。 */
  iframe.style.cssText='position:fixed;left:-10000px;top:0;width:794px;height:1123px;border:0;background:#fff;visibility:visible;pointer-events:none';
  document.body.appendChild(iframe);
  var cleaned=false;
  function cleanup(){
    if(cleaned) return; cleaned=true;
    setTimeout(function(){
      try{ if(iframe.parentNode) iframe.parentNode.removeChild(iframe); }catch(e){}
      URL.revokeObjectURL(url);
    },120000);
  }
  iframe.onload=function(){
    setTimeout(function(){
      try{
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      }catch(e){
        var w=window.open(url,'_blank');
        if(w) setTimeout(function(){try{w.focus();w.print();}catch(_){}},500);
      }
      setTimeout(cleanup,60000);
    },350);
  };
  iframe.src=url;
  setTimeout(cleanup,180000);
}
function printPreviewText(){
  var name=filePreview.name||'文件';
  if(filePreview.markdown){
    printHtmlDocument(name,markdownToHtml(filePreview.text));
  }else{
    printHtmlDocument(name,'<pre class="plain-print">'+esc(filePreview.text)+'</pre>');
  }
}
var filePreview={name:'',text:'',blob:null,markdown:false};
function setFilePreviewActions(isFile){
  ['rdFav','rdNote','rdExport'].forEach(function(id){
    var el=$(id); if(el) el.classList.toggle('hidden',isFile);
  });
  ['rdPrint','rdSave'].forEach(function(id){
    var el=$(id); if(el) el.classList.toggle('hidden',!isFile);
  });
}

/* ---------- 导出（前端公文版式生成） ---------- */
function exportNoteParagraphs(a){
  var byIndex={};
  var sourceIndices=[];
  S.notes.filter(function(n){return n.caseId===a.id;}).forEach(function(n){
    var pi=typeof n.pi==='number'&&a.paragraphs[n.pi]&&a.paragraphs[n.pi].indexOf(n.quote||'')>=0?n.pi:-1;
    if(pi<0&&n.quote){
      pi=(a.paragraphs||[]).findIndex(function(p){return p.indexOf(n.quote)>=0;});
    }
    if(pi<0) pi=(a.paragraphs||[]).length;
    (byIndex[pi]=byIndex[pi]||[]).push(n);
  });
  Object.keys(byIndex).forEach(function(k){
    byIndex[k].sort(function(x,y){return String(x.createdAt||'').localeCompare(String(y.createdAt||''));});
  });
  var out=[];
  (a.paragraphs||[]).forEach(function(p,i){
    out.push(p);
    sourceIndices.push(i);
    (byIndex[i]||[]).forEach(function(n){
      var quote=String(n.quote||'').replace(/\s+/g,' ').trim();
      var note=String(n.note||'').replace(/\s+/g,' ').trim();
      var text='【批注】';
      if(quote) text+='摘录：“'+quote+'”';
      if(note) text+=(quote?'；批注：':'批注：')+note;
      if(text!=='【批注】'){
        out.push(text);
        sourceIndices.push(-1);
      }
    });
  });
  var endNotes=byIndex[(a.paragraphs||[]).length]||[];
  endNotes.forEach(function(n){
    var note=String(n.note||'').replace(/\s+/g,' ').trim();
    if(note){
      out.push('【批注】'+note);
      sourceIndices.push(-1);
    }
  });
  out.sourceIndices=sourceIndices;
  return out;
}
function smartPlainText(value){
  return String(value==null?'':value)
    .replace(/<[^>]*>/g,'')
    .replace(/&nbsp;/g,' ')
    .replace(/&amp;/g,'&')
    .replace(/&lt;/g,'<')
    .replace(/&gt;/g,'>')
    .replace(/&quot;/g,'"')
    .replace(/&#39;/g,"'")
    .replace(/\s+/g,'')
    .trim();
}
function smartCaseTitle(a){
  return String(a.title||a.name||a.caseTitle||'').trim();
}
function smartCaseLabel(a){
  return String(a.label||a.category||a.type||'').trim();
}
function smartCaseUrl(a){
  return String(a.url||a.src||a.sourceUrl||a.link||'').trim();
}
function smartIsDuplicateTitle(text,a){
  var t=smartPlainText(text);
  if(!t) return false;
  var title=smartPlainText(smartCaseTitle(a));
  var label=smartPlainText(smartCaseLabel(a));
  if(title && t===title) return true;
  if(label && t===label) return true;
  if(label&&title&&t===label+title) return true;
  /* 旧数据有时把“指导案例21号：案名”合成一个首段；仅在整段很短、明显是标题时清理。 */
  if(title && t.length<=title.length+14 && (t.indexOf(title)>=0||title.indexOf(t)>=0)){
    return true;
  }
  return false;
}
function smartTitleLikeMatch(plain,title,label){
  var t=String(plain||'');
  var normalizedTitle=smartPlainText(title);
  var normalizedLabel=smartPlainText(label);
  if(!t) return false;
  if(normalizedTitle && t===normalizedTitle) return true;
  if(normalizedLabel && t===normalizedLabel) return true;
  if(normalizedLabel&&normalizedTitle&&t===normalizedLabel+normalizedTitle) return true;
  /* 旧数据有时把“指导案例21号：案名”合成一个首段；仅在整段很短、明显是标题时清理。 */
  return normalizedTitle && t.length<=normalizedTitle.length+14 &&
    (t.indexOf(normalizedTitle)>=0||normalizedTitle.indexOf(t)>=0);
}
function smartIsTrailingNextTitle(raw,nextTitle,nextLabel,index,total){
  if(!nextTitle) return false;
  var plain=smartPlainText(raw);
  if(!plain||plain.length>40||/[。；;！？]/.test(plain)) return false;
  var title=smartPlainText(nextTitle);
  var label=smartPlainText(nextLabel);
  var exact=!!title && (plain===title ||
    (label&&plain===label) ||
    (label&&title&&plain===label+title));
  /* 批注可能插在文末；完全匹配的下一案例标题即使不是最后一行也清理。 */
  if(!exact && index<Math.max(0,total-3)) return false;
  return smartTitleLikeMatch(plain,nextTitle,nextLabel);
}
function smartIsSourceLine(text,url){
  var raw=String(text||'').trim();
  if(!raw) return false;
  var labelOnly=/^(官方原文|原文链接|来源链接|来源地址|链接)\s*[:：]?\s*$/;
  var labeledUrl=/^(官方原文|原文链接|来源链接|来源地址|链接)\s*[:：]\s*https?:\/\//i;
  var bareUrl=/^https?:\/\/\S+$/i;
  var containsKnown=url && raw.indexOf(url)>=0 && raw.length<=url.length+24;
  return labelOnly.test(raw)||labeledUrl.test(raw)||bareUrl.test(raw)||containsKnown;
}
function smartIsMetaLine(text){
  return /^(发布机关|发布法院|审理法院|法院|来源|发布日期|发布时间|裁判日期|案号|案件编号|案由|效力状态|状态|批次|发布批次)\s*[:：]/
    .test(String(text||'').trim());
}
var META_FIELD_DEFS=[
  {label:'发布机关',keys:['org','court','authority'],aliases:['发布法院','审理法院','法院']},
  {label:'案号',keys:['caseNo','case_no','number'],aliases:['案件编号']},
  {label:'发布日期',keys:['date','publishDate','publishedAt'],aliases:['发布时间']},
  {label:'案由',keys:['cause','causeName'],aliases:[]},
  {label:'效力状态',keys:['status','effectStatus'],aliases:['状态']},
  {label:'批次',keys:['batch','batchName'],aliases:['发布批次']},
  {label:'来源',keys:['source','sourceName'],aliases:[]}
];
function caseFirstMetaValue(a,keys){
  for(var i=0;i<keys.length;i++){
    var value=a==null?null:a[keys[i]];
    if(value!=null&&String(value).trim()) return String(value).trim();
  }
  return '';
}
function parseMetaLine(line){
  var m=String(line==null?'':line).match(/^\s*([^:：]+?)\s*[:：]\s*([\s\S]*?)\s*$/);
  if(!m) return null;
  return {label:m[1].replace(/\s+/g,''),value:m[2].trim()};
}
function metaFieldDefForLabel(label){
  var normalized=String(label||'').replace(/\s+/g,'');
  for(var i=0;i<META_FIELD_DEFS.length;i++){
    var def=META_FIELD_DEFS[i];
    if(def.label===normalized||def.aliases.indexOf(normalized)>=0) return def;
  }
  return null;
}
function caseMetaFields(a){
  a=a||{};
  if(Array.isArray(a.smartMetaFields)&&a.smartMetaFields.length===META_FIELD_DEFS.length){
    return a.smartMetaFields.map(function(f,i){
      return {label:META_FIELD_DEFS[i].label,value:String((f&&f.value)||'').trim()};
    });
  }
  var smartLines=Array.isArray(a.smartMeta)?a.smartMeta:[];
  return META_FIELD_DEFS.map(function(def){
    var value=caseFirstMetaValue(a,def.keys);
    for(var i=0;i<smartLines.length;i++){
      var parsed=parseMetaLine(smartLines[i]);
      if(!parsed) continue;
      var matched=metaFieldDefForLabel(parsed.label);
      if(matched===def&&parsed.value) value=parsed.value;
    }
    if(def.label==='来源'&&!value) value=caseSourceHost(a);
    return {label:def.label,value:value};
  });
}
function caseMetaRows(a){
  var fields=caseMetaFields(a);
  return [fields.slice(0,4),fields.slice(4,7)];
}
function caseMetaDisplayValue(value){
  var v=String(value==null?'':value).trim();
  return v||'—';
}
function caseMetaLabel(label){
  var text=String(label||'');
  if(text.length===2) text=text.charAt(0)+'　　'+text.charAt(1);
  return text+'：';
}
function caseMetaExtraLines(a){
  a=a||{};
  if(Array.isArray(a.smartMetaExtra)) return a.smartMetaExtra.map(String);
  var known={};
  META_FIELD_DEFS.forEach(function(def){
    known[def.label]=true;
    def.aliases.forEach(function(alias){known[alias]=true;});
  });
  return (Array.isArray(a.smartMeta)?a.smartMeta:[]).filter(function(line){
    var parsed=parseMetaLine(line);
    return parsed&&!known[parsed.label];
  });
}
function caseMetaLines(a){
  var lines=caseMetaFields(a)
    .filter(function(f){return f.value;})
    .map(function(f){return f.label+'：'+f.value;});
  return lines.concat(caseMetaExtraLines(a));
}
function caseExportUrl(a){
  if(a && a.smartUrl && String(a.smartUrl).trim()) return a.smartUrl;
  return smartCaseUrl(a);
}
function caseSourceHost(a){
  var url=caseExportUrl(a)||caseFirstMetaValue(a,['url','src','sourceUrl','link']);
  if(!url) return '';
  try{
    return new URL(url).hostname.replace(/^www\./,'');
  }catch(e){
    return String(url).split('/')[0]||'';
  }
}
function smartLayoutCase(original,opts){
  opts=opts||{};
  var a=Object.assign({},original);
  var title=smartCaseTitle(a);
  var label=smartCaseLabel(a);
  var sourceUrl=caseExportUrl(a);
  var rawParagraphs=Array.isArray(a.paragraphs)?a.paragraphs:[];
  var paragraphs=rawParagraphs.slice();
  var sourceMap=Array.isArray(rawParagraphs.sourceIndices)
    ? rawParagraphs.sourceIndices.slice()
    : paragraphs.map(function(_,i){return i;});
  var kept=[];
  var keptIndices=[];
  var embeddedUrl='';
  var metaValues={};
  META_FIELD_DEFS.forEach(function(def){
    metaValues[def.label]=caseFirstMetaValue(a,def.keys);
  });
  var extraMeta=[];
  var extraMetaKeys={};

  paragraphs.forEach(function(raw,idx){
    var plain=smartPlainText(raw);
    if(!plain) return;
    if(smartIsDuplicateTitle(raw,a)) return;
    if(smartIsTrailingNextTitle(raw,opts.nextTitle,opts.nextLabel,idx,rawParagraphs.length)) return;
    if(smartIsSourceLine(raw,sourceUrl)){
      var m=String(raw).match(/https?:\/\/[^\s<>"'）)]+/i);
      if(m) embeddedUrl=m[0].replace(/[。，、；]+$/,'');
      return;
    }
    if(smartIsMetaLine(raw)){
      /* 元信息统一放到标题下方；“相关法条”属于正文小节，不在此清理。 */
      var line=String(raw).trim().replace(/\s+/g,' ');
      var parsed=parseMetaLine(line);
      var def=parsed?metaFieldDefForLabel(parsed.label):null;
      if(def){
        if(!metaValues[def.label]&&parsed.value) metaValues[def.label]=parsed.value;
      }else{
        var key=line.replace(/\s+/g,'');
        if(!extraMetaKeys[key]){
          extraMetaKeys[key]=true;
          extraMeta.push(line);
        }
      }
      return;
    }
    kept.push(raw);
    keptIndices.push(sourceMap[idx]);
  });

  a.paragraphs=kept;
  a.exportSourceIndices=keptIndices;
  a.smartMetaFields=META_FIELD_DEFS.map(function(def){
    return {label:def.label,value:metaValues[def.label]||''};
  });
  a.smartMetaExtra=extraMeta;
  a.smartMeta=a.smartMetaFields
    .filter(function(f){return f.value;})
    .map(function(f){return f.label+'：'+f.value;})
    .concat(extraMeta);
  a.smartUrl=sourceUrl||embeddedUrl;
  a.layoutVersion=3;
  return a;
}
function prepareExportList(list,opts){
  opts=opts||{};
  var globalNextById={};
  if(typeof S==='object' && S && Array.isArray(S.articles)){
    S.articles.forEach(function(article,index){
      if(article && article.id && S.articles[index+1]){
        globalNextById[article.id]=S.articles[index+1];
      }
    });
  }
  return (list||[]).map(function(original,index){
    var a=Object.assign({},original);
    a.paragraphs=(a.paragraphs||[]).slice();
    if(opts.includeNotes) a.paragraphs=exportNoteParagraphs(a);

    var nextOriginal=(list||[])[index+1] || globalNextById[a.id] || null;
    var exportOpts=Object.assign({},opts,{
      nextTitle:nextOriginal?smartCaseTitle(nextOriginal):'',
      nextLabel:nextOriginal?smartCaseLabel(nextOriginal):''
    });
    return smartLayoutCase(a,exportOpts);
  });
}
function markdownTableCell(value){
  return String(value==null?'':value)
    .replace(/\|/g,'\\|')
    .replace(/\r?\n/g,'<br>');
}
function buildMarkdownMeta(a){
  var rows=caseMetaRows(a);
  function cell(field){
    return '**'+caseMetaLabel(field.label)+'** '+
      markdownTableCell(caseMetaDisplayValue(field.value));
  }
  var second=rows[1].map(cell);
  while(second.length<4) second.push('');
  var lines=[
    '| '+rows[0].map(cell).join(' | ')+' |',
    '|'+'---|'.repeat(4),
    '| '+second.join(' | ')+' |'
  ];
  var extras=caseMetaExtraLines(a);
  if(extras.length){
    lines.push('');
    extras.forEach(function(line){ lines.push('- '+markdownTableCell(line)); });
  }
  return lines.join('\n');
}
function buildMD(list,title,opts){
  opts=opts||{};
  var clean=opts.version==='clean';
  var s='# '+title+'\n\n';
  if(!clean){
    s+='> 来源：最高人民法院 / 最高人民检察院官网 · 指导性案例库 · 共 '+list.length+' 篇\n\n';
  }
  s+='---\n\n';
  list.forEach(function(a,i){
    s+='## '+(i+1)+'. '+a.label+'　'+a.title+'\n\n';
    s+=buildMarkdownMeta(a)+'\n\n';
    var mdUrl=caseExportUrl(a);
    if(mdUrl) s+='**官方原文：** ['+mdUrl+']('+mdUrl+')\n\n';
    (a.paragraphs||[]).forEach(function(raw,pi){
      var p=caseParagraphText(a,pi,raw,'markdown');
      if(/^【[^】]+】$/.test(raw)) s+='\n**'+p+'**\n\n';
      else s+=p+'\n\n';
    });
    s+='---\n\n';
  });
  return s;
}
function buildHtmlMeta(a){
  var cells=[];
  caseMetaRows(a).forEach(function(row){
    row.forEach(function(field){
      cells.push('<div class="meta-cell"><span class="meta-label">'+
        esc(caseMetaLabel(field.label))+'</span>'+
        esc(caseMetaDisplayValue(field.value))+'</div>');
    });
  });
  var html='<div class="meta-grid">'+cells.join('')+'</div>';
  caseMetaExtraLines(a).forEach(function(line){
    html+='<p class="meta-extra">'+esc(line)+'</p>';
  });
  return html;
}
function buildWordHtml(list,title,opts){
  opts=opts||{};
  var css='@page{size:A4;margin:37mm 26mm 35mm 28mm}'+
    'body{font-family:"FangSong_GB2312","仿宋_GB2312","FangSong","仿宋","SimSun","宋体",serif;font-size:16pt;line-height:1.5;color:#000}'+
    'h1{font-family:"方正小标宋简体","FZXiaoBiaoSong-B05S","SimSun","宋体",serif;font-size:22pt;font-weight:normal;text-align:center;line-height:1.4;margin:0 0 18pt;page-break-after:avoid}'+
    'h2{font-family:"SimHei","黑体","Noto Sans CJK SC",sans-serif;font-size:16pt;font-weight:normal;line-height:1.5;text-align:left;margin:0 0 8pt;page-break-before:always;break-before:page;page-break-after:avoid;break-after:avoid}'+
    'h2.first{page-break-before:avoid;break-before:auto}'+
    '.meta-grid{font-family:"FangSong_GB2312","仿宋_GB2312","FangSong","仿宋",serif;font-size:9pt;line-height:1.45;color:#000;text-indent:0;margin:0 0 8pt;page-break-after:avoid;break-after:avoid}'+
    '.meta-cell{display:inline-block;width:23%;vertical-align:top;padding-right:1.2mm;margin-bottom:2pt;box-sizing:border-box;text-indent:-5em;padding-left:5em;white-space:normal;word-break:break-word}'+
    '.meta-label{font-family:"SimHei","黑体","Noto Sans CJK SC",sans-serif;font-weight:700;white-space:pre}'+
    '.meta-extra{font-family:"FangSong_GB2312","仿宋_GB2312","FangSong","仿宋",serif;font-size:9pt;line-height:1.45;color:#000;text-indent:0;margin:0 0 3pt}'+
    '.src{font-family:"FangSong_GB2312","仿宋_GB2312","FangSong","仿宋",serif;font-size:12pt;line-height:1.5;color:#000;text-indent:0;margin:0 0 10pt;page-break-after:avoid;break-after:avoid}'+
    '.source-url{font-size:8pt;line-height:1.35;color:#595959;border-top:0.5pt solid #d9d9d9;padding-top:3pt;margin:10pt 0 0;word-break:break-all;overflow-wrap:anywhere}'+
    '.source-url a{color:#595959;text-decoration:underline}'+
    'p{margin:0 0 8pt;text-indent:2em;text-align:justify;orphans:2;widows:2}'+
    'p.label{page-break-after:avoid;break-after:avoid}'+
    'p b{font-family:"SimHei","黑体",sans-serif;font-weight:normal}'+
    '.src a{color:#2B579A;text-decoration:underline;word-break:break-all}'+
    '.case-img-link{display:inline-block;margin:0 2pt;border:1pt solid #ccc;padding:1pt;vertical-align:middle}'+
    '.case-img{height:22pt;width:auto;max-width:150pt;vertical-align:middle}'+
    '.case-img-ph{display:inline-block;margin:0 2pt;padding:0 3pt;border:1pt dashed #b42318;color:#8b1a1a;font-size:10.5pt}'+
    '@media print{'+
    'html,body{background:#fff!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}'+
    'h1,h2,.meta-grid,.meta-cell,.meta-extra,.src,p.label{break-inside:avoid-page;page-break-inside:avoid}'+
    'h2{break-before:page;page-break-before:always}'+
    'h2.first{break-before:auto;page-break-before:auto}'+
    '}';
  var body='<h1>'+esc(title)+'</h1>';
  if(opts.version!=='clean'){
    body+='<p class="src">来源：最高人民法院 / 最高人民检察院官网 · 共 '+list.length+' 篇 · 导出时间 '+esc(nowStr())+'</p>';
  }
  list.forEach(function(a,i){
    body+='<h2 class="'+(i===0?'first':'')+'">'+esc((i+1)+'. '+a.label+'　'+a.title)+'</h2>';
    body+=buildHtmlMeta(a);
    (a.paragraphs||[]).forEach(function(raw,pi){
      var p=String(raw||'').trim();
      if(!p) return;
      var m=p.match(/^(【[^】]+】)([\s\S]*)$/);
      if(m){
        var labelOnly=!m[2].trim();
        body+='<p'+(labelOnly?' class="label"':'')+'><b>'+esc(m[1])+'</b>'+(labelOnly?'':caseParagraphHtml(a,pi,m[2].trim()))+'</p>';
      }else{
        body+='<p>'+caseParagraphHtml(a,pi,p)+'</p>';
      }
    });
    var htmlUrl=caseExportUrl(a);
    if(htmlUrl) body+='<p class="src source-url">官方原文：<a href="'+esc(htmlUrl)+'">'+esc(htmlUrl)+'</a></p>';
  });
  return '<!DOCTYPE html><html xmlns:o="urn:schemas-microsoft-com:office:office" '+
    'xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">'+
    '<head><meta charset="utf-8"><title>'+esc(title)+'</title>'+
    '<!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom></w:WordDocument></xml><![endif]-->'+
    '<style>'+css+'</style></head><body>'+body+'</body></html>';
}
function docxXmlEscape(value){
  return String(value==null?'':value)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&apos;');
}
function docxRunXml(text,bold){
  var parts=String(text==null?'':text).split('\n');
  var inner='';
  parts.forEach(function(part,index){
    if(index>0) inner+='<w:br/>';
    inner+='<w:t xml:space="preserve">'+docxXmlEscape(part)+'</w:t>';
  });
  var rPr=bold?'<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="黑体" w:cs="Times New Roman"/><w:b/><w:bCs/></w:rPr>':'';
  return '<w:r>'+rPr+inner+'</w:r>';
}
var DOCX_META_TAB_POSITIONS=[1020,2211,3232,4422,5443,6632,7654];
function docxMetaRunXml(text,bold){
  var font=bold?'黑体':'仿宋_GB2312';
  var rPr='<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" '+
    'w:eastAsia="'+font+'" w:cs="Times New Roman"/>'+
    (bold?'<w:b/><w:bCs/>':'')+
    '<w:color w:val="000000"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>';
  var parts=String(text==null?'':text).split('\n');
  var inner='';
  parts.forEach(function(part,index){
    if(index>0) inner+='<w:br/>';
    inner+='<w:t xml:space="preserve">'+docxXmlEscape(part)+'</w:t>';
  });
  return '<w:r>'+rPr+inner+'</w:r>';
}
function docxMetaTabXml(){
  return '<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" '+
    'w:eastAsia="仿宋_GB2312" w:cs="Times New Roman"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:tab/></w:r>';
}
function docxMetaParagraphXml(fields,lastRow){
  var tabs=DOCX_META_TAB_POSITIONS.map(function(pos){
    return '<w:tab w:val="left" w:pos="'+pos+'"/>';
  }).join('');
  var spacing=lastRow
    ? '<w:spacing w:before="20" w:after="120" w:line="360" w:lineRule="exact"/>'
    : '<w:spacing w:before="20" w:after="40" w:line="360" w:lineRule="exact"/>';
  var pPr='<w:pPr><w:keepNext/><w:widowControl w:val="1"/><w:tabs>'+tabs+'</w:tabs>'+
    spacing+'<w:ind w:left="0" w:firstLine="0"/><w:jc w:val="left"/></w:pPr>';
  var runs='';
  fields.forEach(function(field,index){
    runs+=docxMetaRunXml(caseMetaLabel(field.label),true);
    runs+=docxMetaTabXml();
    runs+=docxMetaRunXml(caseMetaDisplayValue(field.value),false);
    if(index<fields.length-1) runs+=docxMetaTabXml();
  });
  return '<w:p>'+pPr+runs+'</w:p>';
}
function docxParagraphXml(text,style,opts){
  if(opts===true) opts={body:true};
  opts=opts||{};
  var pPr='<w:pPr>';
  if(style) pPr+='<w:pStyle w:val="'+style+'"/>';
  if(opts.keepNext) pPr+='<w:keepNext/>';
  if(opts.keepLines) pPr+='<w:keepLines/>';
  if(opts.pageBefore) pPr+='<w:pageBreakBefore/>';
  pPr+='<w:widowControl w:val="1"/>';
  if(opts.spacing) pPr+=opts.spacing;
  if(opts.indent){
    pPr+='<w:ind'+(opts.indent.firstLineChars?' w:firstLineChars="'+opts.indent.firstLineChars+'"':'')+
      (opts.indent.firstLine?' w:firstLine="'+opts.indent.firstLine+'"':'')+
      (opts.indent.leftChars?' w:leftChars="'+opts.indent.leftChars+'"':'')+
      (opts.indent.left?' w:left="'+opts.indent.left+'"':'')+
      (opts.indent.rightChars?' w:rightChars="'+opts.indent.rightChars+'"':'')+
      (opts.indent.right?' w:right="'+opts.indent.right+'"':'')+'/>';
  }
  if(opts.jc) pPr+='<w:jc w:val="'+opts.jc+'"/>';
  pPr+='</w:pPr>';
  var boldPrefix='', boldWhole=false, body=opts.body;
  var raw=String(text==null?'':text);
  var labelOnly=/^【[^】]+】$/.test(raw);
  if(body){
    var m=raw.match(/^(【[^】]+】)([\s\S]*)$/);
    if(m){
      boldPrefix=docxRunXml(m[1],true);
      text=m[2];
      if(labelOnly) boldWhole=true;
    }
  }
  return '<w:p>'+pPr+boldPrefix+docxRunXml(text,boldWhole)+'</w:p>';
}
function docxUrlParagraphXml(url,relId,labelText){
  var pPr='<w:pPr><w:keepLines/>'+
    '<w:pBdr><w:top w:val="single" w:sz="4" w:space="4" w:color="D9D9D9"/></w:pBdr>'+
    '<w:spacing w:before="120" w:after="0" w:line="240" w:lineRule="auto"/>'+
    '<w:wordWrap w:val="1"/></w:pPr>';
  var rPr='<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="仿宋_GB2312" w:cs="Times New Roman"/>'+
    '<w:color w:val="595959"/><w:sz w:val="16"/><w:szCs w:val="16"/>';
  var label='<w:r><w:rPr>'+rPr+'</w:rPr><w:t xml:space="preserve">'+docxXmlEscape(labelText||'官方原文：')+'</w:t></w:r>';
  var link='<w:r><w:rPr>'+rPr+'<w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr>'+
    '<w:t xml:space="preserve">'+docxXmlEscape(url)+'</w:t></w:r>';
  link=link.replace('<w:color w:val="0563C1"/>','<w:color w:val="595959"/>');
  return '<w:p>'+pPr+label+'<w:hyperlink r:id="'+docxXmlEscape(relId)+'" w:history="1">'+link+'</w:hyperlink></w:p>';
}
function docxPageRunXml(text){
  return '<w:r><w:rPr>'+
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/>'+
    '<w:sz w:val="28"/><w:szCs w:val="28"/>'+
    '</w:rPr><w:t xml:space="preserve">'+docxXmlEscape(text)+'</w:t></w:r>';
}
function docxFooterXml(type){
  var even=type==='even';
  var jc=even?'left':'right';
  var indent=even
    ? '<w:ind w:leftChars="100" w:left="320"/>'
    : '<w:ind w:rightChars="100" w:right="320"/>';
  var field='<w:fldSimple w:instr=" PAGE ">'+
    '<w:r><w:rPr>'+
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/>'+
    '<w:sz w:val="28"/><w:szCs w:val="28"/>'+
    '</w:rPr><w:t>1</w:t></w:r></w:fldSimple>';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
    '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
    '<w:p><w:pPr><w:jc w:val="'+jc+'"/>'+indent+
    '<w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/></w:pPr>'+
    docxPageRunXml('— ')+field+docxPageRunXml(' —')+'</w:p></w:ftr>';
}
function docxFieldCharXml(type){
  var dirty=type==='begin'?' w:dirty="true"':'';
  return '<w:r><w:fldChar w:fldCharType="'+type+'"'+dirty+'/></w:r>';
}
function docxInstrTextXml(instruction){
  return '<w:r><w:instrText xml:space="preserve">'+docxXmlEscape(instruction)+'</w:instrText></w:r>';
}
function docxCaseHeaderXml(title,number){
  var titleRun='<w:r><w:rPr>'+
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="黑体" w:cs="Times New Roman"/>'+
    '<w:b/><w:bCs/><w:color w:val="000000"/><w:sz w:val="36"/><w:szCs w:val="36"/>'+
    '</w:rPr><w:t xml:space="preserve">'+docxXmlEscape(title||'')+'</w:t></w:r>';
  var titleParagraph='<w:p><w:pPr>'+
    (number?'<w:spacing w:before="0" w:after="40" w:line="400" w:lineRule="auto"/>':
      '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="BFBFBF"/></w:pBdr>'+
      '<w:spacing w:before="0" w:after="80" w:line="400" w:lineRule="auto"/>')+
    '<w:jc w:val="left"/><w:wordWrap w:val="1"/>'+
    '</w:pPr>'+titleRun+'</w:p>';
  var numberParagraph='';
  if(number){
    numberParagraph='<w:p><w:pPr>'+
      '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="BFBFBF"/></w:pBdr>'+
      '<w:spacing w:before="0" w:after="80" w:line="280" w:lineRule="auto"/>'+
      '<w:jc w:val="right"/><w:wordWrap w:val="1"/>'+
      '</w:pPr>'+
      '<w:r><w:rPr>'+
      '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="仿宋_GB2312" w:cs="Times New Roman"/>'+
      '<w:color w:val="000000"/><w:sz w:val="21"/><w:szCs w:val="21"/>'+
      '</w:rPr><w:t xml:space="preserve">'+docxXmlEscape(number)+'</w:t></w:r>'+
      '</w:p>';
  }
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
    '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
    titleParagraph+numberParagraph+'</w:hdr>';
}
function docxEmptyHeaderXml(){
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
    '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
    '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:p></w:hdr>';
}
function docxCaseFooterXml(url){
  var footerRPr='<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="仿宋_GB2312" w:cs="Times New Roman"/>'+
    '<w:color w:val="595959"/><w:sz w:val="16"/><w:szCs w:val="16"/>';
  var sourceParagraph='';
  if(url){
    var instruction=' IF  PAGE  =  SECTIONPAGES  "官方原文：'+url+'" "" ';
    sourceParagraph='<w:p><w:pPr>'+
      '<w:spacing w:before="0" w:after="40" w:line="240" w:lineRule="auto"/>'+
      '<w:jc w:val="left"/><w:wordWrap w:val="1"/>'+
      '</w:pPr>'+
      docxFieldCharXml('begin')+docxInstrTextXml(' IF ')+
      docxFieldCharXml('begin')+docxInstrTextXml(' PAGE ')+docxFieldCharXml('end')+
      docxInstrTextXml(' = ')+
      docxFieldCharXml('begin')+docxInstrTextXml(' SECTIONPAGES ')+docxFieldCharXml('end')+
      docxInstrTextXml(' "官方原文：'+url+'" "" ')+
      docxFieldCharXml('separate')+
      '<w:r><w:rPr>'+footerRPr+'</w:rPr><w:t xml:space="preserve">'+docxXmlEscape('官方原文：'+url)+'</w:t></w:r>'+
      docxFieldCharXml('end')+
      '</w:p>';
  }
  var pageField='<w:fldSimple w:instr=" PAGE " w:dirty="true">'+
    '<w:r><w:rPr>'+footerRPr+'</w:rPr><w:t>1</w:t></w:r></w:fldSimple>';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
    '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
    sourceParagraph+
    '<w:p><w:pPr><w:jc w:val="right"/>'+
    '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>'+
    docxPageRunXml('— ')+pageField+docxPageRunXml(' —')+'</w:p></w:ftr>';
}
function docxSectionPropertiesXml(headerRid,footerRid){
  return '<w:sectPr>'+
    '<w:headerReference w:type="first" r:id="'+headerRid+'"/>'+
    '<w:headerReference w:type="default" r:id="rIdEmptyHeader"/>'+
    '<w:footerReference w:type="default" r:id="'+footerRid+'"/>'+
    '<w:titlePg/>'+
    '<w:pgSz w:w="11906" w:h="16838"/>'+
    '<w:pgMar w:top="2098" w:right="1474" w:bottom="1984" w:left="1587" w:header="851" w:footer="1250" w:gutter="0"/>'+
    '<w:pgNumType w:start="1"/>'+
    '</w:sectPr>';
}
function buildDocxDocumentXml(list,title,opts){
  opts=opts||{};
  var xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '+
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>';
  var parts=[
    {name:'word/header0.xml',content:docxEmptyHeaderXml()}
  ];
  var sectionIds=[];

  list.forEach(function(a,i){
    var headerRid='rIdH'+(i+1);
    var footerRid='rIdF'+(i+1);
    sectionIds.push({headerRid:headerRid,footerRid:footerRid});
    var caseNoField=(caseMetaFields(a).filter(function(field){return field.label==='案号';})[0]||{}).value||'';
    if(/^[\s—\-－—]+$/.test(caseNoField)) caseNoField='';
    var headerNumber=[a.label||'',caseNoField].filter(Boolean).join('　');
    parts.push({
      name:'word/header'+(i+1)+'.xml',
      content:docxCaseHeaderXml((a.title||'').trim(),headerNumber)
    });
    parts.push({
      name:'word/footer'+(i+1)+'.xml',
      content:docxCaseFooterXml(caseExportUrl(a))
    });

    var caseXml=[];
    /* 案号/案例编号已移至首页页眉右下方，正文元信息不再重复。 */
    var metaRows=caseMetaRows(a).map(function(row){
      return row.filter(function(field){return field.label!=='案号';});
    });
    metaRows.forEach(function(row,rowIndex){
      caseXml.push(docxMetaParagraphXml(row,rowIndex===metaRows.length-1));
    });
    caseMetaExtraLines(a).forEach(function(line){
      caseXml.push(docxParagraphXml(line,'Meta',{
        keepNext:true,
        jc:'left',
        spacing:'<w:spacing w:before="0" w:after="40" w:line="360" w:lineRule="exact"/>'
      }));
    });
    (a.paragraphs||[]).forEach(function(raw,pi){
      var p=caseParagraphText(a,pi,String(raw||'').trim(),'text');
      if(!p) return;
      var labelOnly=/^【[^】]+】$/.test(String(raw||'').trim());
      caseXml.push(docxParagraphXml(p,null,{
        body:true,
        keepNext:labelOnly,
        spacing:'<w:spacing w:before="0" w:after="160" w:line="560" w:lineRule="exact"/>',
        indent:{firstLineChars:200,firstLine:640}
      }));
    });

    var sectPr=docxSectionPropertiesXml(headerRid,footerRid);
    if(i<list.length-1){
      var lastIndex=caseXml.length-1;
      var lastParagraph=caseXml[lastIndex]||'';
      if(lastParagraph.indexOf('</w:pPr>')>=0){
        caseXml[lastIndex]=lastParagraph.replace('</w:pPr>',sectPr+'</w:pPr>');
      }else{
        caseXml.push('<w:p><w:pPr>'+sectPr+'</w:pPr></w:p>');
      }
    }
    xml+=caseXml.join('');
  });

  var finalSection=sectionIds[sectionIds.length-1]||{headerRid:'rIdH1',footerRid:'rIdF1'};
  xml+=docxSectionPropertiesXml(finalSection.headerRid,finalSection.footerRid);
  xml+='</w:body></w:document>';
  return {xml:xml,rels:[],parts:parts};
}
function buildDocxStylesXml(){
  var bodyFont='仿宋_GB2312';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
    '<w:docDefaults><w:pPrDefault><w:pPr>'+
    '<w:widowControl w:val="1"/>'+
    '<w:spacing w:before="0" w:after="0" w:line="560" w:lineRule="exact"/>'+
    '</w:pPr></w:pPrDefault><w:rPrDefault><w:rPr>'+
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="'+bodyFont+'" w:cs="Times New Roman"/>'+
    '<w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:rPrDefault></w:docDefaults>'+
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>'+
    '<w:pPr><w:widowControl w:val="1"/><w:spacing w:before="0" w:after="0" w:line="560" w:lineRule="exact"/></w:pPr>'+
    '<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="'+bodyFont+'" w:cs="Times New Roman"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>'+
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/>'+
    '<w:pPr><w:keepNext/><w:jc w:val="center"/><w:spacing w:before="0" w:after="360" w:line="600" w:lineRule="exact"/></w:pPr>'+
    '<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="方正小标宋简体" w:cs="Times New Roman"/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>'+
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'+
    '<w:pPr><w:keepNext/><w:keepLines/><w:widowControl w:val="1"/><w:outlineLvl w:val="0"/><w:jc w:val="left"/>'+
    '<w:spacing w:before="240" w:after="120" w:line="560" w:lineRule="exact"/></w:pPr>'+
    '<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="黑体" w:cs="Times New Roman"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>'+
    '<w:style w:type="paragraph" w:styleId="Meta"><w:name w:val="Meta"/><w:basedOn w:val="Normal"/>'+
    '<w:pPr><w:keepNext/><w:jc w:val="left"/><w:spacing w:before="0" w:after="120" w:line="480" w:lineRule="exact"/></w:pPr>'+
    '<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="'+bodyFont+'" w:cs="Times New Roman"/><w:color w:val="000000"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>'+
    '</w:styles>';
}
function docxUtf8Bytes(text){
  var value=String(text==null?'':text);
  if(typeof TextEncoder!=='undefined') return new TextEncoder().encode(value);
  var utf8=unescape(encodeURIComponent(value));
  var bytes=new Uint8Array(utf8.length);
  for(var i=0;i<utf8.length;i++) bytes[i]=utf8.charCodeAt(i)&0xff;
  return bytes;
}
var docxCrcTable=(function(){
  var table=new Uint32Array(256);
  for(var n=0;n<256;n++){
    var c=n;
    for(var k=0;k<8;k++) c=(c&1)?(0xEDB88320^(c>>>1)):(c>>>1);
    table[n]=c>>>0;
  }
  return table;
})();
function docxCrc32(bytes){
  var crc=0xFFFFFFFF;
  for(var i=0;i<bytes.length;i++) crc=docxCrcTable[(crc^bytes[i])&0xFF]^(crc>>>8);
  return (crc^0xFFFFFFFF)>>>0;
}
function buildZipBlob(entries){
  var localParts=[], centralParts=[], offset=0;
  var now=new Date();
  var dosTime=((now.getHours()<<11)|(now.getMinutes()<<5)|Math.floor(now.getSeconds()/2))&0xFFFF;
  var dosDate=(((now.getFullYear()-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate())&0xFFFF;
  entries.forEach(function(entry){
    var nameBytes=docxUtf8Bytes(entry.name);
    var data=docxUtf8Bytes(entry.content);
    var crc=docxCrc32(data);
    var local=new ArrayBuffer(30), lv=new DataView(local);
    lv.setUint32(0,0x04034b50,true);
    lv.setUint16(4,20,true);
    lv.setUint16(6,0x0800,true);
    lv.setUint16(8,0,true);
    lv.setUint16(10,dosTime,true);
    lv.setUint16(12,dosDate,true);
    lv.setUint32(14,crc,true);
    lv.setUint32(18,data.length,true);
    lv.setUint32(22,data.length,true);
    lv.setUint16(26,nameBytes.length,true);
    lv.setUint16(28,0,true);
    localParts.push(local,nameBytes,data);
    var central=new ArrayBuffer(46), cv=new DataView(central);
    cv.setUint32(0,0x02014b50,true);
    cv.setUint16(4,20,true);
    cv.setUint16(6,20,true);
    cv.setUint16(8,0x0800,true);
    cv.setUint16(10,0,true);
    cv.setUint16(12,dosTime,true);
    cv.setUint16(14,dosDate,true);
    cv.setUint32(16,crc,true);
    cv.setUint32(20,data.length,true);
    cv.setUint32(24,data.length,true);
    cv.setUint16(28,nameBytes.length,true);
    cv.setUint32(42,offset,true);
    centralParts.push(central,nameBytes);
    offset+=local.byteLength+nameBytes.length+data.length;
  });
  var centralSize=centralParts.reduce(function(sum,p){return sum+p.byteLength;},0);
  var eocd=new ArrayBuffer(22), ev=new DataView(eocd);
  ev.setUint32(0,0x06054b50,true);
  ev.setUint16(8,entries.length,true);
  ev.setUint16(10,entries.length,true);
  ev.setUint32(12,centralSize,true);
  ev.setUint32(16,offset,true);
  return new Blob(localParts.concat(centralParts,[eocd]),{
    type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  });
}
function buildDocxBlob(list,title,opts){
  var docxParts=buildDocxDocumentXml(list,title,opts);
  var externalRels=(docxParts.rels||[]).map(function(r){
    return '<Relationship Id="'+docxXmlEscape(r.id)+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="'+docxXmlEscape(r.target)+'" TargetMode="External"/>';
  }).join('');
  var headerContentType='application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml';
  var footerContentType='application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml';
  var dynamicOverrides=(docxParts.parts||[]).map(function(part){
    var type=part.name.indexOf('/header')>=0?headerContentType:footerContentType;
    return '<Override PartName="/'+docxXmlEscape(part.name)+'" ContentType="'+type+'"/>';
  }).join('');
  var dynamicRels=(docxParts.parts||[]).map(function(part){
    var match=part.name.match(/^word\/(header|footer)(\d+)\.xml$/);
    if(!match||Number(match[2])===0) return '';
    var prefix=match[1]==='header'?'H':'F';
    var type=match[1]==='header'
      ? 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header'
      : 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer';
    return '<Relationship Id="rId'+prefix+match[2]+'" Type="'+type+'" Target="'+docxXmlEscape(match[1]+match[2]+'.xml')+'"/>';
  }).join('');
  return buildZipBlob([
    {name:'[Content_Types].xml',content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
      '<Default Extension="xml" ContentType="application/xml"/>'+
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'+
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'+
      '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'+
      dynamicOverrides+
      '</Types>'},
    {name:'_rels/.rels',content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'+
      '</Relationships>'},
    {name:'word/_rels/document.xml.rels',content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'+
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header0.xml"/>'+
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>'+
      dynamicRels+
      externalRels+
      '</Relationships>'},
    {name:'word/styles.xml',content:buildDocxStylesXml()},
    {name:'word/settings.xml',content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
      '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
      '<w:updateFields w:val="true"/>'+
      '</w:settings>'}
  ].concat(docxParts.parts||[], [{name:'word/document.xml',content:docxParts.xml}]));
}
function showPdfPrintBlocked(fileName,htmlUrl,meta){
  openModal('<h3>请在打印窗口中另存 PDF</h3>'+
    '<p class="sub">当前浏览器没有自动打开打印窗口。请点“打开排版预览”，在系统打印目标中选择“另存为 PDF”。需要页码时可勾选“页眉和页脚”；若手机浏览器没有“另存为 PDF”，请改用 DOCX 或 MD。</p>'+
    '<div class="m-actions"><button class="ghost" id="pdfBlockedCancel">取消</button>'+
    '<button class="go" id="pdfBlockedOpen">打开排版预览</button></div>');
  $('pdfBlockedCancel').onclick=closeModal;
  $('pdfBlockedOpen').onclick=function(){
    closeModal();
    var win=window.open(htmlUrl,'_blank');
    if(win) setTimeout(function(){ try{win.focus();win.print();}catch(e){} },500);
  };
}
function printExportPdf(list,fileName,title,meta){
  var html=buildWordHtml(list,title);
  var url=URL.createObjectURL(new Blob([html],{type:'text/html;charset=utf-8'}));
  dlRecord(fileName,0,'网页PDF打印',meta&&meta.regen||null,'',{
    org:meta&&meta.org||'',fmt:'pdf',scope:meta&&meta.scope||'',
    count:meta&&meta.count||list.length,status:'print_pending'
  });
  clog('PDF 排版页已生成（'+list.length+' 篇），准备调用系统打印；如未弹出，请在打印目标中选择“另存为 PDF”');
  var iframe=document.createElement('iframe');
  iframe.setAttribute('aria-hidden','true');
  /* 不能用 opacity:0：打印时 iframe 会整体透明，表现为打印预览空白。离屏即可。 */
  iframe.style.cssText='position:fixed;left:-10000px;top:0;width:794px;height:1123px;border:0;background:#fff;visibility:visible;pointer-events:none';
  document.body.appendChild(iframe);
  var printed=false, removed=false;
  function cleanup(){
    if(removed) return;
    removed=true;
    setTimeout(function(){
      try{ if(iframe.parentNode) iframe.parentNode.removeChild(iframe); }catch(e){}
      URL.revokeObjectURL(url);
    },1000);
  }
  function printFrame(){
    if(printed||removed) return;
    var win=null, doc=null;
    try{
      win=iframe.contentWindow;
      doc=iframe.contentDocument;
    }catch(e){
      cleanup();
      showPdfPrintBlocked(fileName,url,meta);
      return;
    }
    if(!win||!doc||doc.readyState!=='complete'){
      setTimeout(printFrame,200);
      return;
    }
    printed=true;
    try{
      win.focus();
      win.print();
      setTimeout(cleanup,180000);
    }catch(e){
      cleanup();
      showPdfPrintBlocked(fileName,url,meta);
    }
  }
  iframe.onload=function(){ setTimeout(printFrame,350); };
  setTimeout(printFrame,2500);
  setTimeout(cleanup,240000);
}
function extractParagraphField(a,labels){
  var ps=a.paragraphs||[];
  for(var i=0;i<ps.length;i++){
    var raw=String(ps[i]||'');
    var m=raw.match(/^【(.+?)】(.*)$/);
    if(!m) continue;
    var name=m[1].replace(/\s/g,'');
    if(labels.indexOf(name)<0) continue;
    if(m[2]&&m[2].trim()) return caseParagraphText(a,i,m[2].trim(),'text');
    var out=[];
    for(var j=i+1;j<ps.length;j++){
      var next=String(ps[j]||'');
      if(/^【[^】]+】/.test(next)) break;
      if(next.trim()) out.push(caseParagraphText(a,j,next.trim(),'text'));
    }
    return out.join('\n');
  }
  return '';
}
/* PDF 组件按需加载：只加载 jsPDF；中文使用浏览器/安卓系统字体渲染成高清页面，
   不再下载数 MB 的自定义字库。 */
var _pdfPromise=null;
function loadPdfLib(onStage){
  if(_pdfPromise) return _pdfPromise;
  var promise=new Promise(function(res,rej){
    function stage(t){ if(onStage) onStage(t); }
    function fetchTO(url,ms){
      var ctl=('AbortController' in window)?new AbortController():null;
      var timer=setTimeout(function(){ if(ctl) ctl.abort(); },ms||30000);
      return fetch(url,{cache:'force-cache',signal:ctl?ctl.signal:undefined}).then(function(r){
        clearTimeout(timer);
        if(!r.ok) throw new Error('HTTP '+r.status);
        return r.text();
      }).catch(function(e){
        clearTimeout(timer);
        throw new Error((e.name==='AbortError'?'加载超时（网络较慢）':'加载失败')+': '+url);
      });
    }
    function runCode(code,cb){
      var url=URL.createObjectURL(new Blob([code],{type:'application/javascript'}));
      var s=document.createElement('script'); s.src=url;
      s.onload=function(){ URL.revokeObjectURL(url); cb(); };
      s.onerror=function(){ URL.revokeObjectURL(url); rej(new Error('PDF 组件执行失败')); };
      document.head.appendChild(s);
    }
    if(window.jspdf&&window.jspdf.jsPDF){ res(); return; }
    stage('加载 PDF 组件…');
    fetchTO('vendor/jspdf.umd.min.js?v='+STAMP,30000).then(function(code){ runCode(code,res); }).catch(rej);
  });
  _pdfPromise=promise;
  promise.catch(function(){ if(_pdfPromise===promise) _pdfPromise=null; });
  return promise;
}
var activePdfExport=null;
function yieldToUi(){ return new Promise(function(resolve){ setTimeout(resolve,0); }); }
async function exportPDF(list,title,ok,fail,token){
  try{
    await loadPdfLib(function(t){
      var b=document.getElementById('exGo');
      if(b&&b.disabled) b.textContent=t;
    });
    var Ctor=(window.jspdf&&window.jspdf.jsPDF)||window.jsPDF;
    var doc=new Ctor({orientation:'portrait',unit:'pt',format:'a4'});
    var PW=595.28,PH=841.89,ML=28*72/25.4,MR=26*72/25.4,MT=37*72/25.4,MB=35*72/25.4;
    var CW=PW-ML-MR,BOTTOM=PH-MB;
    var lh=28; /* 14pt（三号）正文固定行距 28pt，符合公文排版要求 */
    var PARA_GAP=8; /* 段后间距，与 Word 端保持一致 */
    var DPI=144, SCALE=DPI/72;
    var canvas=document.createElement('canvas');
    canvas.width=Math.round(PW*SCALE); canvas.height=Math.round(PH*SCALE);
    var ctx=canvas.getContext('2d');
    var SONG='"SimSun","Songti SC","Noto Serif CJK SC","Source Han Serif SC",serif';
    var HEI='"SimHei","Microsoft YaHei","Noto Sans CJK SC",sans-serif';
    var y=MT, used=0, pageIndex=1;
    var caseTitleText='', caseNumberText='', caseSourceUrl='', caseFirstPage=true, caseFooterDrawn=false;
    function fontOf(size,bold){ return (bold?'700 ':'400 ')+size+'px '+(bold?HEI:SONG); }
    function paintPageNo(){
      ctx.font=fontOf(10.5,false); ctx.fillStyle='#333333'; ctx.textAlign='center'; ctx.textBaseline='alphabetic';
      ctx.fillText('— '+pageIndex+' —',PW/2,PH-45.35);
    }
    function truncateCanvasText(text,size,bold,maxWidth){
      var value=String(text||'');
      if(ctx.measureText(value).width<=maxWidth) return value;
      var ellipsis='…';
      while(value.length>1 && ctx.measureText(value+ellipsis).width>maxWidth){
        value=value.slice(0,-1);
      }
      return value+ellipsis;
    }
    function drawCaseHeader(){
      if(!caseFirstPage||!caseTitleText) return;
      ctx.save();
      ctx.textBaseline='alphabetic'; ctx.textAlign='left';
      ctx.font=fontOf(16,true); ctx.fillStyle='#000000';
      var headerLines=wrapBody(caseTitleText,16,false,true);
      if(headerLines.length>2){
        var second=headerLines[1];
        while(second.toks.length>1&&ctx.measureText(second.toks.concat(['…']).join('')).width>CW){
          second.toks.pop();
        }
        second.toks.push('…');
        headerLines=headerLines.slice(0,2);
      }
      var firstBaseline=MT-29;
      var lineHeight=21;
      headerLines.forEach(function(line,index){
        ctx.fillText(line.toks.join(''),ML,firstBaseline+index*lineHeight);
      });
      var titleBottom=firstBaseline+(headerLines.length-1)*lineHeight;
      var ruleY=titleBottom+8;
      if(caseNumberText){
        var numberBaseline=titleBottom+15;
        ctx.font=fontOf(10.5,false);
        ctx.fillStyle='#000000';
        ctx.textAlign='right';
        ctx.fillText(truncateCanvasText(caseNumberText,10.5,false,CW),PW-MR,numberBaseline);
        ruleY=numberBaseline+6;
      }
      ctx.strokeStyle='#BFBFBF'; ctx.lineWidth=0.8;
      ctx.beginPath(); ctx.moveTo(ML,ruleY); ctx.lineTo(PW-MR,ruleY); ctx.stroke();
      y=ruleY+12;
      ctx.restore();
    }
    function drawCaseFooter(){
      if(caseFooterDrawn||!caseSourceUrl) return;
      /* 当前页无正文时不再绘制网址，避免网址单独占一页 */
      if(!pageHasContent) return;
      caseFooterDrawn=true;
      var lines=wrapBody('官方原文：'+caseSourceUrl,8,false,false);
      var footerLineH=10, blockH=lines.length*footerLineH;
      var lineY=PH-56-blockH;
      ctx.save();
      ctx.strokeStyle='#E5E5E5'; ctx.lineWidth=0.6;
      ctx.beginPath(); ctx.moveTo(ML,lineY); ctx.lineTo(PW-MR,lineY); ctx.stroke();
      ctx.font=fontOf(8,false); ctx.fillStyle='#595959'; ctx.textAlign='left'; ctx.textBaseline='alphabetic';
      lines.forEach(function(line,index){
        ctx.fillText(line.toks.join(''),ML,lineY+8+index*footerLineH);
      });
      ctx.restore();
    }
    function flushPage(){
      paintPageNo();
      var image=canvas.toDataURL('image/jpeg',0.92);
      if(pageIndex>1) doc.addPage();
      doc.addImage(image,'JPEG',0,0,PW,PH);
    }
    function startPage(){
      ctx.setTransform(SCALE,0,0,SCALE,0,0);
      ctx.fillStyle='#ffffff'; ctx.fillRect(0,0,PW,PH);
      ctx.textBaseline='alphabetic'; ctx.textAlign='left';
      y=MT;
      caseFirstPage=false;
      pageHasContent=false;
    }
    var pageHasContent=false;   /* 当前页是否已有内容（避免生成空白页） */
    function nextPage(){
      if(!pageHasContent){ y=MT; return; }  /* 当前页无内容：不产生空白页，直接重置 */
      flushPage(); pageIndex++; startPage();
    }
    startPage();
    /* 中文公文排版：英文/数字整词不拆断 + 行首行尾禁则 + 两端对齐（词间匀隙） */
    var NO_LEAD="），。、；：！？％‰》」』”’…,.:;!?%)>";
    var NO_TRAIL="（《「『“‘([{";
    function tokenize(text){
      /* URL 中的 /、.、-、?、=、& 等都作为可断点，避免长链接整体溢出。
         〔商标图样N〕整体作为一个不可断的 token，避免被拆行导致图文错位。 */
    var toks=[],m,re=/(〔商标图样\d+〕)|([A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)|(https?:|[\/?=&%._\-:])|[\s\S]/g;
      text=String(text||'').replace(/\r/g,'').replace(/\n+/g,' ');
      while((m=re.exec(text))) toks.push(m[0]);
      return toks;
    }
    function measure(toks,size,bold){
      ctx.font=fontOf(size,bold);
      var w=0;
      toks.forEach(function(t){ w+=ctx.measureText(t).width; });
      return w;
    }
    function wrapBody(text,size,indent,bold){
      var toks=tokenize((indent?'　　':'')+text);
      var lines=[],cur=[],w=0;
      function flush(){ if(cur.length){ lines.push({toks:cur,w:measure(cur,size,bold)}); cur=[]; } }
      for(var i=0;i<toks.length;i++){
        var t=toks[i];
        ctx.font=fontOf(size,bold);
        var tw=ctx.measureText(t).width;
        if(cur.length===0||w+tw<=CW){ cur.push(t); w+=tw; continue; }
        if(NO_LEAD.indexOf(t)>=0){ cur.push(t); w+=tw; continue; } /* 行首禁则：标点挤入本行 */
        var carry=[];
        while(cur.length&&NO_TRAIL.indexOf(cur[cur.length-1])>=0){ carry.unshift(cur.pop()); }
        flush();
        cur=carry.concat([t]); w=measure(cur,size,bold);
      }
      flush();
      return lines;
    }
    function yWouldOverflow(extra){
      return y+(extra||lh)>BOTTOM+0.15;
    }
    function ensureParagraphStart(lines){
      /* 孤行控制：段落若只剩 1 行放不下则整段移到下一页（页尾不留单行）。 */
      var remaining=Math.floor((BOTTOM-y)/lh);
      if(lines.length>=2&&y>MT+0.5&&remaining<2&&pageHasContent) nextPage();
    }
    function ensureHeadingWithBody(heading,nextText,size){
      /* 标题与其后至少 2 行正文必须同页；放不下则整块移到下一页，避免"标题独占页尾"。 */
      var headingLines=wrapBody(heading,size,false,true).length;
      var keep=nextText?Math.min(2,Math.max(1,wrapBody(nextText,size,true,false).length)):1;
      var need=(headingLines+keep)*lh;
      if(BOTTOM-y<need&&pageHasContent&&y>MT+0.5) nextPage();
    }
    function drawTokLine(line,size,mode,bold,linkUrl,lineHeight){ /* mode: justify | left | center */
      var step=lineHeight||lh;
      if(yWouldOverflow(step)) nextPage();
      ctx.font=fontOf(size,bold); ctx.fillStyle='#000000'; ctx.textAlign='left';
      var toks=line.toks,w=line.w,gap=0,x=ML,top=y-size*0.82;
      if(mode==='justify'&&toks.length>1) gap=(CW-w)/(toks.length-1); /* 两端对齐：仅词间加隙，不断英文词 */
      if(mode==='center') x=ML+(CW-w)/2;
      toks.forEach(function(t){
        ctx.fillText(t,x,y);
        x+=ctx.measureText(t).width+gap;
      });
      if(linkUrl){
        try{ doc.link(x-w,top,w,size*1.25,{url:linkUrl}); }catch(e){}
      }
      y+=step; used++;
      pageHasContent=true;
    }
    function putLine(text,size,mode,bold,linkUrl,lineHeight){
      wrapBody(text,size,false,bold).forEach(function(l){
        drawTokLine(l,size,mode,bold,linkUrl,lineHeight);
      });
    }
    var META_LH=15, META_COL_W=CW/4;
    function metaTextWidth(text,size,bold){
      ctx.font=fontOf(size,bold);
      return ctx.measureText(String(text||'')).width;
    }
    function wrapMetaValue(text,width){
      var tokens=tokenize(text), lines=[], current=[], widthUsed=0;
      tokens.forEach(function(token){
        var tokenWidth=metaTextWidth(token,9,false);
        if(!current.length||widthUsed+tokenWidth<=width){
          current.push(token); widthUsed+=tokenWidth;
        }else{
          lines.push(current.join(''));
          current=[token]; widthUsed=tokenWidth;
        }
      });
      if(current.length) lines.push(current.join(''));
      return lines.length?lines:[''];
    }
    function layoutMetaRow(fields){
      var cells=fields.map(function(field){
        var label=caseMetaLabel(field.label);
        var labelWidth=metaTextWidth(label,9,true);
        var valueWidth=Math.max(20,META_COL_W-labelWidth-2);
        var valueLines=wrapMetaValue(caseMetaDisplayValue(field.value),valueWidth);
        return {
          label:label,
          labelWidth:labelWidth,
          valueLines:valueLines,
          height:Math.max(1,valueLines.length)*META_LH
        };
      });
      return {cells:cells,height:Math.max.apply(null,cells.map(function(c){return c.height;}))};
    }
    function drawMetaRow(fields){
      var layout=layoutMetaRow(fields);
      if(y+layout.height>BOTTOM+0.15) nextPage();
      ctx.textBaseline='alphabetic';
      layout.cells.forEach(function(cell,index){
        var x=ML+index*META_COL_W;
        ctx.textAlign='left';
        ctx.font=fontOf(9,true);
        ctx.fillStyle='#000000';
        ctx.fillText(cell.label,x,y);
        ctx.font=fontOf(9,false);
        cell.valueLines.forEach(function(line,lineIndex){
          ctx.fillText(line,x+cell.labelWidth+2,y+lineIndex*META_LH);
        });
      });
      y+=layout.height+3;
      used+=layout.height/META_LH;
    }
    function putMetaExtra(text){
      wrapBody(text,9,false,false).forEach(function(line){
        drawTokLine(line,9,'left',false,null,META_LH);
      });
      y+=2;
    }
    function putBody(text,size){
      var ls=wrapBody(text,size,true,false);
      ensureParagraphStart(ls);
      ls.forEach(function(l,i){ drawTokLine(l,size,i<ls.length-1?'justify':'left',false); });
      /* 段后间距与 Word/安卓 PDF 保持一致，避免段落仅靠首行缩进区分。 */
      y+=PARA_GAP;
    }
    for(var idx=0; idx<list.length; idx++){
      if(token&&token.cancelled) throw new Error('EXPORT_CANCELLED');
      var a=list[idx];
      if(idx>0){
        drawCaseFooter();
        nextPage();
      }
      var titleText=a.title||'';
      var pdfUrl=caseExportUrl(a);
      var pdfCaseNo=(caseMetaFields(a).filter(function(field){return field.label==='案号';})[0]||{}).value||'';
      if(/^[\s—\-－—]+$/.test(pdfCaseNo)) pdfCaseNo='';
      var numberText=[a.label||'',pdfCaseNo].filter(Boolean).join('　');
      caseFirstPage=true;
      caseFooterDrawn=false;
      caseTitleText=titleText;
      caseNumberText=numberText;
      caseSourceUrl=pdfUrl;
      drawCaseHeader();

      var metaRows=caseMetaRows(a).map(function(row){
        return row.filter(function(field){return field.label!=='案号';});
      });
      metaRows.forEach(drawMetaRow);
      y+=3;
      caseMetaExtraLines(a).forEach(putMetaExtra);
      var paragraphs=a.paragraphs||[];
      paragraphs.forEach(function(raw,pi){
        var p=caseParagraphText(a,pi,raw,'text');
        if(/^【[^】]+】$/.test(raw)){
          var nextBody='';
          for(var nj=pi+1;nj<paragraphs.length;nj++){
            if(paragraphs[nj]&&paragraphs[nj].trim()&&!/^【[^】]+】$/.test(paragraphs[nj])){
              nextBody=caseParagraphText(a,nj,paragraphs[nj],'text'); break;
            }
          }
          ensureHeadingWithBody(p,nextBody,14);
          putLine(p,14,'left',true);
        }else putBody(p,14);
      });
      if(idx%1===0) await yieldToUi();
    }
    if(token&&token.cancelled) throw new Error('EXPORT_CANCELLED');
    drawCaseFooter();
    flushPage();
    ok(doc);
  }catch(e){
    if(e&&e.message==='EXPORT_CANCELLED'){ fail('EXPORT_CANCELLED'); return; }
    fail(e.message||'PDF 生成失败');
  }
}
function openModal(html){
  $('modal').className='modal'+(String(html).indexOf('name="exVersion"')>=0?' export-modal':'');
  $('modalBody').innerHTML=html;
  $('mask').classList.add('show');
}
function closeModal(){ $('mask').classList.remove('show'); $('modal').className='modal'; }
function exportOrg(org,fmt,opts){
  opts=opts||{};
  var ids=orgExportIds(org);
  if(!ids.length){ toast('当前没有可导出的案例','请先检查官网数据同步','!'); return; }
  var display=org==='all'?'全部案例':orgDisplayName(org)+'指导性案例';
  if(fmt==='csv') fmt='md';
  var prefix=opts.filePrefix||(org==='最高法'?'最高人民法院指导性案例':org==='最高检'?'最高人民检察院指导性案例':'全部指导性案例');
  if(!opts.nameBase){
    if(fmt==='docx') prefix=prefix+'_Word版';
    if(fmt==='pdf') prefix=prefix+'_PDF版';
    if(fmt==='md') prefix=prefix+'_Markdown版';
  }
  /* 整册（篇数与全库一致）直接给离线成品：手机端逐篇重排 551 篇必然卡死 */
  var st=(STATIC_FULL[org]||[]).filter(function(x){return x.fmt===fmt&&x.count===ids.length;})[0];
  if(st&&!opts.forceDynamic){
    var alias=ensureFileExt(sanitizeFileName(stripExt(opts.nameBase||'')||prefix,prefix),fmt);
    toast('开始下载全量成品',ids.length+' 篇 · 公文排版 · 无需本机重排','✓');
    downloadStatic(st.file,st.size,{alias:alias,src:'离线全量成品（公文排版）',org:org,fmt:fmt,force:true});
    return;
  }
  /* 需要逐篇重排的导出必须有正文；网页索引模式下先补载全文 */
  if(!FULL_READY&&needsFullData()&&(!S.articles.length||!hasBody(S.articles[0]))){
    toast('正在准备导出','首次逐篇导出需要获取全文，请稍候','…');
    ensureFullData().then(function(){ exportOrg(org,fmt,opts); }).catch(function(err){
      toast('导出准备失败',(err&&err.message)||'请检查网络后重试','!');
    });
    return;
  }
  var title=opts.title||('导出'+display+' '+ids.length+' 篇');
  var regen=Object.assign({
    kind:'org',org:org,fmt:fmt,title:title,
    nameBase:opts.nameBase||'',filePrefix:prefix,dynamic:true,
    version:opts.version||'annotated',includeNotes:!!opts.includeNotes
  },opts.regen||{});
  doExport(ids,fmt,{
    title:title,
    dynamic:true,
    org:org,
    filePrefix:prefix,
    nameBase:opts.nameBase||'',
    versionSuffix:opts.versionSuffix===true,
    version:opts.version,
    includeNotes:opts.includeNotes,
    regen:regen
  });
}
async function exportPdfBatches(ids,opts){
  opts=opts||{};
  if(!FULL_READY&&needsFullData()){
    toast('正在准备导出','首次逐篇导出需要获取全文，请稍候','…');
    await ensureFullData().catch(function(err){ toast('导出准备失败',(err&&err.message)||'请检查网络后重试','!'); });
  }
  var rawList=ids.map(function(id){ return S.articles.filter(function(x){return x.id===id;})[0]; }).filter(Boolean);
  var allList=prepareExportList(rawList,opts);
  if(!allList.length){ toast('没有可导出的案例','','!'); return; }
  var size=Math.min(50,Math.max(1,parseInt(opts.batchSize,10)||50));
  var total=Math.ceil(allList.length/size), token={cancelled:false};
  var nativePdf=GCFile.supported&&(GCFile.hasMethod('generatePdf')||GCFile.hasMethod('generatePdfFromCache'));
  activePdfExport=token;
  var saved=0, failed=0, stamp=nowStr().replace(/[- :]/g,'');
  var base=sanitizeFileName((opts.filePrefix||'指导性案例库')+'_'+stamp+'_'+allList.length+'篇');
  openModal('<h3>分批生成 PDF</h3><p class="sub">每批最多 '+size+' 篇，共 '+total+' 个 PDF；分批生成并保存，可避免一次性排版大量案例导致内存不足或页面卡死。</p>'+
    '<div class="env-tip" id="batchProgress">准备中…</div>'+
    '<div class="m-actions"><button class="ghost" id="batchCancel">取消后续批次</button></div>');
  $('batchCancel').onclick=function(){
    token.cancelled=true;
    var b=$('batchCancel'); if(b){ b.disabled=true; b.textContent='正在结束当前批次…'; }
  };
  try{
    for(var bi=0; bi<total; bi++){
      if(token.cancelled) break;
      var start=bi*size, end=Math.min(start+size,allList.length);
      var chunk=allList.slice(start,end);
      $('batchProgress').textContent='正在生成第 '+(bi+1)+'/'+total+' 批：第 '+(start+1)+'—'+end+' 篇';
      var title=base+'_第'+(bi+1)+'批_'+(start+1)+'-'+end+'篇';
      var fileName=ensureFileExt(title,'pdf');
      var doc, blob, nativeResult=null;
      if(token.cancelled) break;
      try{
        if(nativePdf){
          nativeResult=await generateNativeOffice('pdf',title,fileName,chunk,null,token);
          blob={size:nativeResult.size||0};
        }else{
          doc=await new Promise(function(resolve,reject){
            exportPDF(chunk,title,resolve,reject,token);
          });
          if(token.cancelled) break;
          blob=doc.output('blob');
        }
      }catch(pdfErr){
        if(token.cancelled||(pdfErr&&pdfErr.message==='EXPORT_CANCELLED')) throw pdfErr;
        /* PDF 失败时不再静默生成 Word；保留明确错误，由用户选择是否改用 Word。 */
        clog('第'+(bi+1)+'批 PDF 生成失败：'+((pdfErr&&pdfErr.message)||String(pdfErr)));
        throw pdfErr;
      }
      if(token.cancelled) break;
      var regen=Object.assign({},opts.regen||{},{
        ids:chunk.map(function(a){return a.id;}),fmt:'pdf',title:title,
        version:opts.version||'annotated',includeNotes:!!opts.includeNotes
      });
      dlRecord(fileName,blob.size||0,nativePdf?'安卓原生分批PDF导出':'分批PDF导出',regen,fileName,{
        uri:nativeResult&&nativeResult.uri,
        path:nativeResult&&(nativeResult.path||nativeResult.file),
        nativePath:nativeResult&&nativeResult.path,
        mime:nativeResult&&nativeResult.mime,
        org:opts.org||'',fmt:'pdf',dynamic:opts.dynamic!==false,count:chunk.length,
        scope:'batch',batch:bi+1,status:nativePdf?'saved':'saving'
      });
      if(nativePdf){
        saved++;
      }else{
        try{
          await downloadBlob(blob,fileName);
          saved++;
        }catch(saveErr){
          failed++;
          clog('分批 PDF 保存失败：'+fileName+' '+((saveErr&&saveErr.message)||saveErr));
          if(failed>=2) throw saveErr;
        }
      }
      renderDownloads();
    }
    closeModal();
    if(!opts.dynamic){ S.selected.clear(); renderSelbar(); renderList(); }
    if(token.cancelled){
      toast('已取消后续批次','已保存 '+saved+' 个 PDF；当前批次若已生成会保留','!');
    }else{
      toast('分批 PDF 已完成',saved+' 个文件可在下载记录中打开','✓');
    }
  }catch(err){
    closeModal();
    if(token.cancelled||(err&&err.message==='EXPORT_CANCELLED')){
      toast('已取消 PDF 生成','已保存 '+saved+' 个批次','!');
    }else{
      toast('分批导出中断',(err&&err.message)||String(err),'!');
    }
  }finally{
    activePdfExport=null;
  }
}
async function exportPdfDirect(list,fileName,title,meta){
  var token={cancelled:false};
  activePdfExport=token;
  try{
    var doc=await new Promise(function(resolve,reject){
      exportPDF(list,title,resolve,reject,token);
    });
    if(token.cancelled) throw new Error('EXPORT_CANCELLED');
    var blob=doc.output('blob');
    activePdfExport=null;
    closeModal();
    finishGeneratedExport(blob,fileName,blob.size,meta);
    clog('jsPDF 直出完成：'+fileName+'，'+blob.size+' 字节');
    return blob;
  }catch(err){
    activePdfExport=null;
    if(err&&err.message==='EXPORT_CANCELLED') throw err;
    /* 不把 Word 伪装成 PDF 下载；是否改用 Word 由用户明确选择。 */
    clog('PDF 生成失败：'+((err&&err.message)||String(err))+'；堆栈：'+((err&&err.stack)||'无'));
    throw err;
  }
}
function reexportRecord(regen){
  if(!regen) return;
  if(regen.kind==='org'){
    exportOrg(regen.org,regen.fmt,{
      title:regen.title,
      nameBase:regen.nameBase,
      filePrefix:regen.filePrefix,
      dynamic:regen.dynamic!==false,
      version:regen.version,
      includeNotes:regen.includeNotes,
      versionSuffix:regen.nameBase?true:false,
      regen:regen
    });
    return;
  }
  doExport(regen.ids||[],regen.fmt,{
    title:regen.title,
    nameBase:regen.nameBase,
    filePrefix:regen.filePrefix,
    dynamic:regen.dynamic!==false,
    org:regen.org,
    src:regen.src,
    version:regen.version,
    includeNotes:regen.includeNotes,
    versionSuffix:!!regen.nameBase,
    regen:regen
  });
}
function finishGeneratedExport(blob,name,size,meta){
  rememberBlob(name,blob);
  var sourceLabel=meta.src||(meta.dynamic===false?'本机生成文件':'本机动态导出');
  dlRecord(name,size||blob.size||0,sourceLabel,meta.regen,meta.alias,{
    org:meta.org||'',fmt:meta.fmt||'',scope:meta.scope||'',src:sourceLabel
  });
  clog('前端导出 '+name+'（'+(meta.count||0)+' 篇）');
  if(!meta.dynamic){
    S.selected.clear(); renderSelbar(); renderList();
  }
  S.dlHistoryPage=1;
  var savePromise=downloadBlob(blob,name).catch(function(){ return null; });
  if(!GCFile.supported) savePromise.then(renderDownloads);
  showBlobActions(name,blob,{preview:/\.pdf$/i.test(name),autoSave:true,savePromise:savePromise});
}
function finishNativeExport(requestedName,res,meta){
  meta=meta||{};
  var actual=(res&&res.name)||requestedName;
  var size=(res&&res.size)||0;
  dlRecord(actual,size,'安卓原生导出',meta.regen,'',{
    uri:res&&res.uri?res.uri:'',
    path:res&&(res.path||res.file)?(res.path||res.file):'',
    nativePath:res&&res.path?res.path:'',
    mime:res&&res.mime?res.mime:GCFile.mimeFor(actual),
    org:meta.org||'',fmt:meta.fmt||'',scope:meta.scope||'',
    count:meta.count||0,status:'saved'
  });
  clog('安卓原生导出 '+actual+'（'+(meta.count||0)+' 篇）');
  if(!meta.dynamic){
    S.selected.clear(); renderSelbar(); renderList();
  }
  closeModal();
  renderDownloads();
  showNativeFileActions(actual,res,meta);
}
async function generateNativeOffice(kind,title,name,list,onProgress,token){
  var json=JSON.stringify(list||[]);
  var taskId='gc_'+kind+'_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8);
  if(token) token.taskId=taskId;
  var supportsCache=GCFile.hasMethod('writeCacheChunk')&&GCFile.hasMethod('saveCacheAs')&&
    (kind==='pdf'?GCFile.hasMethod('generatePdfFromCache'):GCFile.hasMethod('generateDocxFromCache'));
  var useCache=json.length>120000&&supportsCache;
  var cacheId='';
  if(useCache){
    cacheId=kind+'_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8);
    await GCFile.writeTextInChunks(cacheId,json,onProgress,function(){
      return token&&token.cancelled;
    });
    if(token&&token.cancelled) throw new Error('CANCELLED');
    return kind==='pdf'
      ? GCFile.generatePdfFromCache(title,name,cacheId,taskId)
      : GCFile.generateDocxFromCache(title,name,cacheId,taskId);
  }

  function generateOfficeViaJson(retried){
    if(!(window.GuideExport && typeof window.GuideExport.exportJson==='function')) return null;
    var payload={
      action:kind==='pdf'?'generatePdf':'generateDocx',
      title:title,
      name:name,
      casesJson:json,
      cacheId:'',
      taskId:taskId
    };
    var raw;
    try{
      raw=window.GuideExport.exportJson(JSON.stringify(payload));
    }catch(e){
      return Promise.reject(e);
    }
    return new Promise(function(resolve,reject){
      var result;
      try{ result=typeof raw==='string'?JSON.parse(raw):raw; }
      catch(e){ reject(new Error('原生文档返回无法解析')); return; }
      if(result && result.ok){ resolve(result); return; }
      var error=new Error((result&&(result.msg||result.error||result.message))||'原生文档生成失败');
      error.code=result&&result.code;
      error.nativeResult=result;
      if(error.code==='NEED_STORAGE_PERMISSION'&&!retried){
        Promise.resolve(GCFile.invoke('requestStoragePermission',[]))
          .then(function(){ return generateOfficeViaJson(true); })
          .then(resolve,reject);
      }else{
        reject(error);
      }
    });
  }

  var jsonPromise=generateOfficeViaJson(false);
  if(jsonPromise) return jsonPromise;

  return kind==='pdf'
    ? GCFile.generatePdf(title,name,json,taskId)
    : GCFile.generateDocx(title,name,json,taskId);
}
function generateNativePdf(title,name,list,onProgress,token){
  return generateNativeOffice('pdf',title,name,list,onProgress,token);
}
async function exportNativePdfDirect(list,fileName,title,meta,onProgress){
  var token={cancelled:false};
  activePdfExport=token;
  try{
    var res=await generateNativeOffice('pdf',title,fileName,list,onProgress,token);
    activePdfExport=null;
    closeModal();
    finishNativeExport(fileName,res,meta);
    return res;
  }catch(err){
    activePdfExport=null;
    throw err;
  }
}
async function exportTextNativeOrBlob(content,name,meta,mime,blobType){
  var resetButton=function(){
    var btn=$('exGo');
    if(btn){ btn.disabled=false; btn.textContent='开始生成 '+String(meta.fmt||'').toUpperCase(); }
  };
  try{
    var res=null;
    var canChunk=GCFile.hasMethod('writeCacheChunk')&&GCFile.hasMethod('saveCacheAs');
    if(GCFile.supported&&GCFile.saveText){
      if(String(content||'').length>120000&&canChunk){
        var cacheId='txt_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8);
        await GCFile.writeTextInChunks(cacheId,content,function(done,total){
          var btn=$('exGo');
          if(btn) btn.textContent='正在写入 '+Math.round(done/total*100)+'%';
        });
        res=await GCFile.saveCacheAs(cacheId,name,mime);
      }else{
        res=await GCFile.saveText(name,content,mime);
      }
    }
    if(res){
      finishNativeExport(name,res,meta);
      return;
    }
    if(!GCFile.supported||!GCFile.saveText){
      var webBlob=new Blob([content],{type:blobType});
      finishGeneratedExport(webBlob,name,webBlob.size,meta);
      return;
    }
    throw new Error('原生保存未返回文件信息');
  }catch(err){
    resetButton();
    clog('文本导出未走通原生保存：'+((err&&err.message)||String(err)));
    try{
      var blob=new Blob([content],{type:blobType});
      finishGeneratedExport(blob,name,blob.size,meta);
      toast('已改用网页下载',(err&&err.message)?err.message:'原生保存失败','!');
    }catch(blobErr){
      clog('网页降级导出也失败：'+((blobErr&&blobErr.message)||String(blobErr)));
      toast('文件保存失败',(blobErr&&blobErr.message)||String(blobErr),'!');
    }
  }
}
function doExport(ids,fmt,opts){
  opts=opts||{};
  if(!FULL_READY&&needsFullData()&&(!S.articles.length||!hasBody(S.articles[0]))){
    toast('正在准备导出','首次逐篇导出需要获取全文，请稍候','…');
    ensureFullData().then(function(){ doExport(ids,fmt,opts); }).catch(function(err){
      toast('导出准备失败',(err&&err.message)||'请检查网络后重试','!');
    });
    return;
  }
  opts=opts||{};
  if(fmt==='csv') fmt='md';
  fmt=fmt||S.fmt||(GCFile.isNative?'docx':'pdf');
  S.exportIds=ids||Array.from(S.selected); S.fmt=fmt; S.exportOpts=opts;
  if(!S.exportIds.length){ toast('请先勾选案例','或在阅读页点「导出本条」','!'); return; }
  var byId={};
  S.articles.forEach(function(a){ byId[a.id]=a; });
  if(S.exportIds.length>150&&!opts._bigHinted){
    var bigSnap=staticSnapshotFor(opts.org||'',fmt,S.exportIds.length);
    if(bigSnap){
      opts._bigHinted=true;
    }else{
      opts._bigHinted=true;
      setTimeout(function(){
        toast('篇数较多，本机现场排版',''+S.exportIds.length+' 篇约需数分钟，可先去下方「固定版本」直下整册','…');
      },0);
    }
  }
  var missing=S.exportIds.filter(function(id){ return !byId[id]; });
  if(missing.length){
    clog('导出中止：缺少 '+missing.length+' 个案例 ID：'+missing.slice(0,10).join('、'));
    toast('有 '+missing.length+' 篇不在当前数据中','请先同步数据、重新勾选后再导出；不会静默少导。','!');
    return;
  }
  var rawList=S.exportIds.map(function(id){ return byId[id]; });
  var version=opts.version||S.exportOpts.version||'annotated';
  var includeNotes=!!(opts.includeNotes||S.exportOpts.includeNotes);
  var genOptions={version:version,includeNotes:includeNotes};
  var list=prepareExportList(rawList,genOptions);
  var n=list.length, all=n===S.articles.length;
  var pdfBatchSizes=[10,20,30,50];
  var savedBatchSize=parseInt(LS.get('gc_pdf_batch_size',50),10);
  var pdfBatchSize=pdfBatchSizes.indexOf(savedBatchSize)>=0?savedBatchSize:50;
  var batchConfirmed=false;
  function pdfBatchCount(size){
    return Math.max(1,Math.ceil(n/Math.min(50,Math.max(1,parseInt(size,10)||50))));
  }
  function currentPdfBatchSize(){
    var sel=$('exBatchSize');
    return Math.min(50,Math.max(1,parseInt(sel?sel.value:pdfBatchSize,10)||pdfBatchSize));
  }
  function resetPdfBatchConfirm(){
    batchConfirmed=false;
    var box=$('exBatchConfirm');
    if(box){ box.classList.add('hidden'); box.innerHTML=''; }
    var go=$('exGo');
    if(go&&!go.disabled) go.textContent='开始生成 '+String(S.fmt||'PDF').toUpperCase();
  }
  var noteCount=S.notes.filter(function(note){return S.exportIds.indexOf(note.caseId)>=0;}).length;
  var title=opts.title||(all?'导出全部 '+n+' 篇案例':'导出已选 '+n+' 篇案例');
  var nativeDocxReady=GCFile.hasMethod('generateDocx')||GCFile.hasMethod('generateDocxFromCache');
  var nativePdfReady=GCFile.hasMethod('generatePdf')||GCFile.hasMethod('generatePdfFromCache');
  var pdfEngineLabel=GCFile.isNative&&nativePdfReady?'安卓原生 PDF':'JS 直出 PDF';
  var env=GCFile.isNative
    ? ((nativeDocxReady||nativePdfReady)
      ? '<div class="env-tip ok">✓ 安卓导出：PDF 优先使用系统原生排版并直接保存；Word 优先使用原生 DOCX，失败后再用本地 DOCX/兼容文档兜底。PDF 失败不会自动改成 Word。</div>'
      : '<div class="env-tip warn">当前安卓壳未提供原生 PDF/Word 生成，将使用网页本地生成；若文件无法保存，请改用 MD 或分享保存。</div>')
    : '<div class="env-tip ok">✓ PDF 由前端直接生成 A4 文件，使用系统中文字体，不下载字库；生成后自动下载，并可在文件操作窗打开、保存或分享。</div>';
  var largeWarn=(n>50)?'<div class="env-tip warn">本次为长篇导出：PDF 会按每批最多 50 篇生成多个文件，并在开始前确认批数；Word/Markdown 仍为单个文件，长篇排版可能耗时较长。若遇卡顿，可减少导出范围或改用 Markdown。</div>':'';
  var stamp=nowStr().replace(/[- :]/g,'');
  var defaultBase=(opts.filePrefix||'指导性案例库')+'_'+stamp+'_'+n+'篇';
  var nameBase=sanitizeFileName(opts.nameBase||defaultBase,defaultBase);
  var initialName=ensureFileExt(nameBase,S.fmt);
  var picks=list.slice(0,12).map(function(a,i){
    return '<div class="pick-row"><span class="pr-n">'+(i+1)+'</span><span>'+esc(a.label+' '+a.title)+'</span></div>';
  }).join('');
  var exportOptions='<div class="export-opts">'+
    '<p class="opt-label">正文版本</p>'+
    '<div class="radio-grid">'+
      '<label class="radio-card'+(version==='annotated'?' sel':'')+'"><input type="radio" name="exVersion" value="annotated"'+(version==='annotated'?' checked':'')+'>'+
        '<span><span class="rt">来源标注版</span><span class="rd">保留发布日期、来源和原文链接</span></span></label>'+
      '<label class="radio-card'+(version==='clean'?' sel':'')+'"><input type="radio" name="exVersion" value="clean"'+(version==='clean'?' checked':'')+'>'+
        '<span><span class="rt">纯净阅读版</span><span class="rd">不包含批注；保留发布机关、日期、编号、来源和原文链接</span></span></label>'+
    '</div>'+
    '<label class="check-row'+(noteCount?'':' disabled')+'">'+
      '<input type="checkbox" id="exNotes"'+(includeNotes?' checked':'')+(noteCount?'':' disabled')+'>'+
      '<span>同时包含摘录与批注'+
        '<small>'+(noteCount?'按原文位置附在对应段落后；本次共 '+noteCount+' 条批注。':'当前导出范围没有批注，可先在阅读页选中文字添加批注。')+'</small>'+
      '</span></label>'+
    '<div id="pdfBatchBox" class="batch-plan'+(S.fmt==='pdf'?'':' hidden')+'">'+
      '<p class="opt-label">PDF 每批篇数（最高 50 篇）</p>'+
      '<select id="exBatchSize" class="batch-size-select" aria-label="PDF 每批篇数">'+
        pdfBatchSizes.map(function(size){
          return '<option value="'+size+'"'+(size===pdfBatchSize?' selected':'')+'>每批 '+size+' 篇</option>';
        }).join('')+
      '</select>'+
      '<div id="exBatchPlan" class="env-tip"></div>'+
      '<div id="exBatchConfirm" class="batch-confirm hidden"></div>'+
    '</div>'+
  '</div>';
  openModal('<h3>'+esc(title)+'</h3><p class="sub">'+(opts.dynamic?'按当前已同步数据实时生成；新增案例同步后会进入下一次导出。':'按公文版式自适应排版，可导出 PDF、Word 或 Markdown。')+'</p>'+
    env+largeWarn+exportOptions+
    '<div class="fmt-opts three"><div class="fmt-opt pdf'+(S.fmt==='pdf'?' sel':'')+'" data-fmt="pdf"><div class="fi">PDF</div><div class="ft">'+pdfEngineLabel+'</div></div>'+
    '<div class="fmt-opt docx'+(S.fmt==='docx'?' sel':'')+'" data-fmt="docx"><div class="fi">DOCX</div><div class="ft">Word文档</div></div>'+
    '<div class="fmt-opt md'+(S.fmt==='md'?' sel':'')+'" data-fmt="md"><div class="fi">MD</div><div class="ft">Markdown</div></div></div>'+
    '<label class="dl-name-label" for="exName">保存文件名</label>'+
    '<input id="exName" class="dl-name-input" value="'+esc(initialName)+'" placeholder="例如：最高法_285篇_全文">'+
    '<div class="pick-list">'+picks+(n>12?'<div class="pick-row">… 其余 '+(n-12)+' 篇</div>':'')+'</div>'+
    '<div class="m-actions"><button class="ghost" id="exCancel">取消</button><button class="go" id="exGo">开始生成 '+S.fmt.toUpperCase()+'</button></div>');
  var nameInput=$('exName');
  if(nameInput){ nameInput.focus(); nameInput.setSelectionRange(nameInput.value.length,nameInput.value.length); }
  function updatePdfBatchPlan(){
    var box=$('pdfBatchBox'), plan=$('exBatchPlan');
    if(!box||!plan) return;
    var isPdf=S.fmt==='pdf';
    box.classList.toggle('hidden',!isPdf);
    if(!isPdf) return;
    var size=currentPdfBatchSize(), batches=pdfBatchCount(size);
    plan.className='env-tip '+(batches>1?'warn':'ok');
    plan.innerHTML=batches>1
      ? '共 <b>'+n+'</b> 篇，按每批最多 <b>'+size+'</b> 篇，将生成 <b>'+batches+'</b> 个 PDF 文件；开始前会再次确认批数。'
      : '共 <b>'+n+'</b> 篇，将生成 <b>1</b> 个 PDF 文件。';
    var confirmBox=$('exBatchConfirm');
    if(confirmBox&&batchConfirmed) confirmBox.classList.add('hidden');
  }
  var batchSelect=$('exBatchSize');
  if(batchSelect){
    batchSelect.onchange=function(){
      pdfBatchSize=currentPdfBatchSize();
      LS.set('gc_pdf_batch_size',pdfBatchSize);
      resetPdfBatchConfirm();
      updatePdfBatchPlan();
    };
  }
  updatePdfBatchPlan();
  Array.prototype.forEach.call($('modalBody').querySelectorAll('[name="exVersion"]'),function(radio){
    radio.addEventListener('change',function(){
      version=radio.value;
      S.exportOpts.version=version;
      Array.prototype.forEach.call($('modalBody').querySelectorAll('.radio-card'),function(card){
        var input=card.querySelector('input[type="radio"]');
        card.classList.toggle('sel',!!input&&input.checked);
      });
      resetPdfBatchConfirm();
      updatePdfBatchPlan();
    });
  });
  var notesInput=$('exNotes');
  if(notesInput){
    notesInput.addEventListener('change',function(){
      includeNotes=notesInput.checked;
      S.exportOpts.includeNotes=includeNotes;
      resetPdfBatchConfirm();
    });
  }
  Array.prototype.forEach.call($('modalBody').querySelectorAll('[data-fmt]'),function(b){
    b.onclick=function(){
      var nextFmt=b.dataset.fmt;
      if(nameInput&&nameInput.value.trim()) S.exportOpts.nameBase=stripExt(nameInput.value);
      S.fmt=nextFmt;
      if(nextFmt==='pdf') loadPdfLib(function(){}).catch(function(){});
      Array.prototype.forEach.call($('modalBody').querySelectorAll('.fmt-opt'),function(x){
        x.classList.toggle('sel',x.dataset.fmt===nextFmt);
      });
      if(nameInput){
        var base=stripExt(nameInput.value)||nameBase;
        nameInput.value=ensureFileExt(base,nextFmt);
      }
      var goBtn=$('exGo');
      if(goBtn&&!goBtn.disabled) goBtn.textContent='开始生成 '+nextFmt.toUpperCase();
      resetPdfBatchConfirm();
      updatePdfBatchPlan();
    };
  });
  if(S.fmt==='pdf') loadPdfLib(function(){}).catch(function(){});
  $('exCancel').onclick=function(){
    if(activePdfExport){
      activePdfExport.cancelled=true;
      if(activePdfExport.taskId&&GCFile.cancelDownload){
        GCFile.cancelDownload(activePdfExport.taskId).catch(function(){});
      }
    }
    closeModal();
  };
  $('exGo').onclick=function(){
    var exBtn=$('exGo');
    if(exBtn.disabled) return;
    // 整册全量标准导出：直接下载已校验的静态成品（公文排版），绕开手机端逐篇重排 5MB 导致的卡顿/空文档

    var curVersionEl=$('modalBody')&&$('modalBody').querySelector('input[name="exVersion"]:checked');
    var curVersionVal=curVersionEl?curVersionEl.value:version;
    var curNotes=$('exNotes')?$('exNotes').checked:includeNotes;
    var fullOrg=(opts.org&&STATIC_FULL[opts.org])?opts.org:orgKeyForFull(list);
    var staticList=fullOrg?STATIC_FULL[fullOrg]:null;
    var staticHit=(staticList&&curVersionVal==='annotated'&&!curNotes)
      ? staticList.filter(function(x){return x.fmt===S.fmt&&x.count===n;})[0] : null;
    // 整册（篇数与全库一致）无论标注版/原文版，直接下载离线成品：手机上逐篇重排必然卡死
    if(staticHit){
      closeModal();
      var rawOut=($('exName')&&$('exName').value)||nameBase;
      var outName=ensureFileExt(sanitizeFileName(stripExt(rawOut)||nameBase,nameBase),S.fmt);
      toast('正在下载全量成品',n+' 篇 · 公文排版 · 无需本机重排','✓');
      downloadStatic(staticHit.file,staticHit.size,{
        alias:outName,src:'离线全量成品（公文排版）',org:opts.org,fmt:S.fmt,force:true,regen:opts.regen
      });
      return;
    }
    var pendingBatchSize=currentPdfBatchSize();
    var pendingBatchCount=pdfBatchCount(pendingBatchSize);
    if(S.fmt==='pdf'&&pendingBatchCount>1&&!batchConfirmed){
      batchConfirmed=true;
      exBtn.textContent='确认生成 '+pendingBatchCount+' 个 PDF';
      var confirmBox=$('exBatchConfirm');
      if(confirmBox){
        confirmBox.classList.remove('hidden');
        confirmBox.innerHTML='<b>请确认批数：</b>本次共 <b>'+n+'</b> 篇，按每批最多 <b>'+pendingBatchSize+'</b> 篇，将下载 <b>'+pendingBatchCount+'</b> 个 PDF 文件。再次点击下方按钮才会开始；如需调整，可修改每批篇数。';
      }
      return;
    }
    exBtn.disabled=true;
    exBtn.textContent='正在生成…';
    var versionRadio=$('modalBody').querySelector('input[name="exVersion"]:checked');
    if(versionRadio) version=versionRadio.value;
    if($('exNotes')) includeNotes=$('exNotes').checked;
    S.exportOpts.version=version;
    S.exportOpts.includeNotes=includeNotes;
    genOptions={version:version,includeNotes:includeNotes};
    list=prepareExportList(rawList,genOptions);
    var rawName=$('exName')? $('exName').value:nameBase;
    var nameStem=stripExt(rawName);
    var appendVersionSuffix=opts.versionSuffix===true||nameStem===defaultBase;
    if(appendVersionSuffix){
      if(version==='clean'&&!/(_纯净版)(_含批注)?$/.test(nameStem)) nameStem+='_纯净版';
      if(includeNotes&&!/_含批注$/.test(nameStem)) nameStem+='_含批注';
    }
    var t=ensureFileExt(sanitizeFileName(nameStem,nameBase),S.fmt);
    var regen=opts.regen||{ids:S.exportIds,fmt:S.fmt,title:title};
    regen.version=version;
    regen.includeNotes=includeNotes;
    var restoreExButton=function(){
      var b=$('exGo');
      if(b){ b.disabled=false; b.textContent='开始生成 '+String(S.fmt||'').toUpperCase(); }
    };
    if(S.fmt==='pdf'){
      var activeBatchSize=currentPdfBatchSize();
      var activeBatchCount=pdfBatchCount(activeBatchSize);
      var pdfMeta=Object.assign({count:n,org:opts.org,fmt:'pdf',dynamic:opts.dynamic,src:opts.src,regen:regen},genOptions);
      if(activeBatchCount>1){
        closeModal();
        exportPdfBatches(S.exportIds,{
          title:title,filePrefix:opts.filePrefix,regen:regen,
          org:opts.org,dynamic:opts.dynamic,batchSize:activeBatchSize,
          version:version,includeNotes:includeNotes
        }).catch(function(err){
          clog('分批 PDF 导出失败：'+((err&&err.message)||String(err)));
          toast('PDF 分批生成失败','可减少篇数，或改用 Word 导出','!');
        });
        return;
      }
      if(nativePdfReady){
        exBtn.textContent='正在用系统排版生成 PDF…';
        exportNativePdfDirect(list,t,title.replace(/^导出/,''),pdfMeta,function(done,total){
          exBtn.textContent='正在写入案例 '+Math.round(done/total*100)+'%';
        }).then(function(){
          toast('PDF 已生成',t+'；已保存到下载目录','✓');
        }).catch(function(e){
          restoreExButton();
          if(e&&/CANCELLED|取消/i.test(e.message||'')){
            toast('已取消 PDF 生成','','!');
            return;
          }
          clog('安卓原生 PDF 生成失败：'+((e&&e.message)||String(e))+'；堆栈：'+((e&&e.stack)||'无'));
          toast('PDF 生成失败','可改用 WORD 导出，或稍后重试','!');
        });
      }else{
        exBtn.textContent='正在生成 PDF…';
        exportPdfDirect(list,t,title.replace(/^导出/,''),pdfMeta).then(function(){
          toast('PDF 已生成',t+'；可在下载记录或文件操作窗打开','✓');
        }).catch(function(e){
          restoreExButton();
          if(e&&e.message==='EXPORT_CANCELLED'){
            toast('已取消 PDF 生成','','!');
            return;
          }
          clog('jsPDF 直出失败：'+((e&&e.message)||String(e))+'；堆栈：'+((e&&e.stack)||'无'));
          toast('PDF 生成失败','可改用 WORD 导出，或稍后重试','!');
        });
      }
    }else if(S.fmt==='md'){
      try{
        var md=buildMD(list,title.replace(/^导出/,''),genOptions);
        var mdMeta=Object.assign({count:n,org:opts.org,fmt:'md',dynamic:opts.dynamic,src:opts.src,regen:regen},genOptions);
        exportTextNativeOrBlob(md,t,mdMeta,'text/markdown;charset=utf-8','text/markdown;charset=utf-8');
        toast('MD 正在保存',n+' 篇；完成后可直接打开或分享','✓');
      }catch(e){ restoreExButton(); toast('MD 生成失败',e.message||String(e),'!'); }
    }else if(S.fmt==='docx'&&!nativeDocxReady){
      try{
        var docxBlob=buildDocxBlob(list,title.replace(/^导出/,''),genOptions);
        var docxMeta=Object.assign({count:n,org:opts.org,fmt:'docx',dynamic:opts.dynamic,src:opts.src,regen:regen},genOptions);
        finishGeneratedExport(docxBlob,t,docxBlob.size,docxMeta);
        toast('Word 正在保存',n+' 篇；生成的是标准 DOCX 文件','✓');
      }catch(e){
        restoreExButton();
        clog('本地 DOCX 生成失败，尝试 Word 兼容 HTML：'+((e&&e.message)||String(e)));
        try{
          var wordHtml=buildWordHtml(list,title.replace(/^导出/,''),genOptions);
          var compatName=stripExt(t)+'.doc';
          var wordMeta=Object.assign({count:n,org:opts.org,fmt:'docx',dynamic:opts.dynamic,src:opts.src,regen:regen,compat:true},genOptions);
          exportTextNativeOrBlob(wordHtml,compatName,wordMeta,
            'application/msword;charset=utf-8','application/msword;charset=utf-8');
          toast('已生成 Word 兼容文档','若 WPS 提示格式，请选择“是/继续打开”','✓');
        }catch(fallbackErr){
          toast('Word 生成失败','可改用 Markdown 导出','!');
        }
      }
    }else if(S.fmt==='docx'){
      var nativeToken={cancelled:false};
      activePdfExport=nativeToken;
      $('exGo').textContent='正在用系统排版生成 Word…';
      generateNativeOffice('docx',title.replace(/^导出/,''),t,list,function(done,total){
        $('exGo').textContent='正在写入案例 '+Math.round(done/total*100)+'%';
      },nativeToken).then(function(res){
        activePdfExport=null;
        var meta=Object.assign({count:n,org:opts.org,fmt:'docx',dynamic:opts.dynamic,src:opts.src,regen:regen},genOptions);
        finishNativeExport(t,res,meta);
        toast('Word 已生成',n+' 篇；已保存到下载目录','✓');
      }).catch(function(err){
        activePdfExport=null;
        $('exGo').disabled=false;
        $('exGo').textContent='重试生成 Word';
        var message=(err&&err.message)||String(err);
        clog('Word 原生生成失败：'+message);
        if(err&&/CANCELLED|取消/i.test(message)){
          closeModal();
          toast('已取消 Word 生成','','!');
          return;
        }
        try{
          clog('改用网页本地 DOCX 生成兜底');
          var fallbackBlob=buildDocxBlob(list,title.replace(/^导出/,''),genOptions);
          var fallbackMeta=Object.assign({count:n,org:opts.org,fmt:'docx',dynamic:opts.dynamic,src:opts.src,regen:regen,compat:true},genOptions);
          finishGeneratedExport(fallbackBlob,t,fallbackBlob.size,fallbackMeta);
          toast('已生成 Word 文件','若系统未自动下载，可在文件面板保存或分享','✓');
        }catch(docxErr){
          clog('本地 DOCX 兜底失败，改用 Word 兼容 HTML：'+((docxErr&&docxErr.message)||String(docxErr)));
          try{
            var wordHtml=buildWordHtml(list,title.replace(/^导出/,''),genOptions);
            var compatName=stripExt(t)+'.doc';
            var compatMeta=Object.assign({count:n,org:opts.org,fmt:'docx',dynamic:opts.dynamic,src:opts.src,regen:regen,compat:true},genOptions);
            exportTextNativeOrBlob(wordHtml,compatName,compatMeta,
              'application/msword;charset=utf-8','application/msword;charset=utf-8');
            toast('已生成 Word 兼容文档','如 WPS 提示格式，选择“是/继续打开”即可','✓');
          }catch(htmlErr){
            toast('Word 生成失败','可改用 Markdown 导出','!');
          }
        }
      });
    }else{
      try{
        var fallbackMd=buildMD(list,title.replace(/^导出/,''),genOptions);
        var fallbackMeta=Object.assign({count:n,org:opts.org,fmt:'md',dynamic:opts.dynamic,src:opts.src,regen:regen},genOptions);
        exportTextNativeOrBlob(fallbackMd,t.replace(/\.[^.]+$/,'.md'),fallbackMeta,
          'text/markdown;charset=utf-8','text/markdown;charset=utf-8');
      }catch(e){
        restoreExButton();
        toast('导出失败','请改用 Markdown 或稍后重试','!');
      }
    }
  };
}
function exportCurrent(){
  if(!S.cur) return;
  doExport([S.cur.id],S.fmt||'pdf',{
    title:'指导性案例',
    filePrefix:'指导性案例',
    dynamic:true,
    source:'reader'
  });
}

/* ---------- 动态案例通道：启动直连官网数据源，合并本地缓存 ---------- */
var DATA_URLS=[
  'data.js',
  'https://cdn.jsdelivr.net/gh/pingan-sudong/guiding-cases-mobile@master/data.js',
  'https://raw.githubusercontent.com/pingan-sudong/guiding-cases-mobile/master/data.js',
  'https://aka.doubaocdn.com/s/Vl5AhvJ6T5'
];
/* 轻量版本文件（约 200B）：先比 build，一致则复用本地缓存，避免每次全量下载 data.js */
var VERSION_URLS=[
  'data-version.json',
  'https://cdn.jsdelivr.net/gh/pingan-sudong/guiding-cases-mobile@master/data-version.json',
  'https://raw.githubusercontent.com/pingan-sudong/guiding-cases-mobile/master/data-version.json',
  'https://aka.doubaocdn.com/s/QW9468V42v'
];
function nativeHttp(){
  var C=window.Capacitor;
  function pick(o){ return o&&typeof o.get==='function'?o:null; }
  if(C&&C.Plugins){ return pick(C.Plugins.CapacitorHttp)||pick(C.Plugins.Http); }
  return pick(window.CapacitorHttp);
}
function httpGet(url,timeoutMs){
  var H=nativeHttp();
  if(H) return Promise.resolve(H.get({url:url,headers:{},timeout:timeoutMs||15000})).then(function(r){
    return typeof r.data==='string'?r.data:JSON.stringify(r.data||{});
  });
  var ctl=('AbortController' in window)?new AbortController():null;
  var timer=timeoutMs&&ctl?setTimeout(function(){ ctl.abort(); },timeoutMs):null;
  return fetch(url,{cache:'no-store',signal:ctl?ctl.signal:undefined}).then(function(r){
    if(timer) clearTimeout(timer);
    if(!r.ok) throw new Error('HTTP '+r.status); return r.text();
  }).catch(function(err){
    if(timer) clearTimeout(timer);
    if(err&&err.name==='AbortError') throw new Error('请求超时');
    throw err;
  });
}
function parseCases(t){
  var m=t.match(/window\.CASES_DATA\s*=\s*(\[[\s\S]*?\])\s*;/);
  if(!m) throw new Error('数据格式不符');
  var arr=JSON.parse(m[1]);
  if(!Array.isArray(arr)||!arr.length) throw new Error('空数据');
  var meta=null;
  var mm=t.match(/window\.CASES_META\s*=\s*(\{[\s\S]*?\})\s*;/);
  if(mm){ try{ meta=JSON.parse(mm[1]); }catch(e){} }
  return {arr:arr,meta:meta||{}};
}
function mergeCases(oldArr,newArr){
  var map={};
  oldArr.forEach(function(a){ map[a.id]=a; });
  var added=0, updated=0;
  newArr.forEach(function(a){
    if(!map[a.id]) added++;
    else if((a.date||'')!==(map[a.id].date||'')||(a.word_count||0)!==(map[a.id].word_count||0)) updated++;
    map[a.id]=a;
  });
  return {arr:Object.keys(map).map(function(k){return map[k];}),added:added,updated:updated};
}
function applySync(parsed,from){
  var arr=parsed.arr, m=parsed.meta||{};
  if(!Array.isArray(arr)||!arr.length) throw new Error('同步数据为空');
  if(BUILTIN.length>=500&&arr.length<100){
    throw new Error('同步数据数量异常偏少（'+arr.length+' 篇），已保留当前数据');
  }
  if(m.exports&&m.exports.length) S.exports=m.exports;
  if(m.sources&&m.sources.length) S.sources=m.sources;
  if(m.log&&m.log.length) S.log=m.log.slice(-120);
  if(m.version) S.state.version=m.version;
  if(m.build){ S.state.data_build=m.build; LS.set(BUILD_KEY,m.build); }
  var r=mergeCases(S.articles,arr);
  var changed=r.added>0||r.updated>0;
  if(changed){
    S.articles=r.arr; recalcCauses();
    cacheFullData(S.articles);
    S.state.last_sync=nowStr(); LS.set(SYNC_TIME_KEY,S.state.last_sync);
    clog('直连官网同步：新增 '+r.added+' 篇、更新 '+r.updated+' 篇，累计 '+S.articles.length+' 篇（'+from+'）');
    renderFilters(); renderList(); renderPager(); renderDownloads();
    addDataUpdateNotification(r,from);
  }else{
    S.state.last_sync=nowStr(); LS.set(SYNC_TIME_KEY,S.state.last_sync);
    clog('直连官网比对完成：已是最新 '+S.articles.length+' 篇（'+from+'）');
  }
  $('dataUpDesc').textContent='直连官网公开数据源 · 共 '+S.articles.length+' 篇 · 上次同步 '+S.state.last_sync.slice(5);
  return r;
}
function checkDataUpdate(silent,onDone){
  if(S.busy){ if(onDone) onDone(false); return; }
  S.busy=true;
  if(!silent){ $('uContent').disabled=true; $('uContent').textContent='检查中…'; }
  var i=0, vi=0, errs=[];
  function finish(ok,r){
    S.busy=false;
    if((!S.articles||!S.articles.length)&&BUILTIN.length){
      S.articles=BUILTIN.slice();
      recalcCauses();
      cacheFullData(S.articles);
      clog('网络同步未取得数据，已回退到内置 '+S.articles.length+' 篇');
    }
    refresh();
    if(!silent){ $('uContent').disabled=false; $('uContent').textContent='检查更新'; }
    if(onDone) onDone(ok,r);
  }
  /* 全量拉取：仅在本地无缓存、或版本比对发现新 build 时执行 */
  function fullPull(){
    i=0;
    function next(){
      if(i>=DATA_URLS.length){
        if(!silent) toast('检查未完成','官网直连受限：'+(errs[0]||'网络不可达'),'!');
        finish(false);
        return;
      }
      var u=DATA_URLS[i++];
      var full=u+(u.indexOf('?')>=0?'&':'?')+'_t='+Date.now();
      httpGet(full).then(function(t){
        var parsed=parseCases(t);
        var r=applySync(parsed,u);
        if(!silent) toast(r.added>0?'发现新批次':'已是最新',
          r.added>0?'新增 '+r.added+' 篇，已同步':'当前 '+S.articles.length+' 篇与官网数据源一致',r.added>0?'✨':'✓');
        finish(true,r);
      }).catch(function(e){ errs.push(e.message||String(e)); next(); });
    }
    next();
  }
  /* 轻量比对：版本一致直接复用本地缓存，不下载全量 */
  function tryVersion(){
    if(vi>=VERSION_URLS.length){ fullPull(); return; }
    var u=VERSION_URLS[vi++];
    httpGet(u+(u.indexOf('?')>=0?'&':'?')+'_t='+Date.now()).then(function(t){
      var v;
      try{ v=JSON.parse(t); }catch(e){ throw new Error('版本文件不符'); }
      if(v&&v.build&&v.build===S.state.data_build&&S.articles.length>=500){
        S.state.last_sync=nowStr(); LS.set(SYNC_TIME_KEY,S.state.last_sync);
        clog('官网比对：数据版本 '+v.build+' 与本地一致，复用本地缓存 '+S.articles.length+' 篇，省去全量下载');
        $('dataUpDesc').textContent='直连官网公开数据源 · 共 '+S.articles.length+' 篇 · 上次同步 '+S.state.last_sync.slice(5);
        if(!silent) toast('已是最新','数据版本 '+v.build+' 与官网一致（复用本地缓存，未重新下载）','✓');
        finish(true,{added:0,updated:0,reused:true});
        return;
      }
      clog('版本比对：官网 '+v.build+' ≠ 本地 '+(S.state.data_build||'无缓存')+'，开始全量拉取');
      fullPull();
    }).catch(function(e){ errs.push(e.message||String(e)); tryVersion(); });
  }
  tryVersion();
}
function showBootLoading(msg){
  $('count').textContent='…';
  $('list').innerHTML='<div class="empty"><div class="ico">⏳</div><p>'+esc(msg)+'</p><p>正在从最高人民法院 / 最高人民检察院官网拉取全部指导性案例</p></div>';
  $('pager').innerHTML='';
}
var APP_VERSION_URLS=[
  // 必须优先联网获取远端清单；内置 app-version.json 只能作为完全离线时的兜底。
  'https://pingan-sudong.github.io/guiding-cases-mobile/app-version.json',
  'https://cdn.jsdelivr.net/gh/pingan-sudong/guiding-cases-mobile@master/app-version.json',
  'https://raw.githubusercontent.com/pingan-sudong/guiding-cases-mobile/master/app-version.json',
  'app-version.json'
];
var apkUpdate={info:null,downloadResult:null,checking:false,downloading:false,installing:false,state:'idle',lastPill:null};
function apkPill(){ return $('apkPill'); }
function apkNotifId(info){
  return 'apk-'+String((info&&(info.versionCode||info.versionName))||'unknown');
}
function apkSeenKey(code){ return APK_SEEN_PREFIX+String(code||''); }
function markApkSeen(info){
  var data=info||apkUpdate.info||{};
  var code=data.versionCode||data.versionName;
  if(code) LS.set(apkSeenKey(code),'1');
}
function syncApkNotification(title,meta){
  var info=apkUpdate.info;
  if(!info || (!info.versionCode && !info.versionName)) return;
  addNotification({
    id:apkNotifId(info),type:'update',title:title||('发现新版本 '+(info.versionName||'')),
    body:meta||'',time:info.date||nowStr(),
    versionCode:info.versionCode||'',versionName:info.versionName||'',
    action:{tab:'update',kind:'apk'},actionLabel:'查看更新'
  });
}
function setApkPill(title,meta,action,options){
  options=options||{};
  var box=apkPill(); if(!box) return;
  apkUpdate.state=options.state||'available';
  apkUpdate.lastPill={title:title,meta:meta,action:action,options:options};
  box.classList.add('show');
  $('apkMask').classList.add('show');
  box.classList.toggle('has-progress',!!options.progress);
  $('apkTitle').textContent=title||'';
  $('apkMeta').textContent=meta||'';
  var btn=$('apkAction');
  btn.textContent=action||'';
  btn.style.display=action?'':'none';
  btn.disabled=!!options.disabled;
  var progress=$('apkProgress');
  progress.classList.toggle('on',!!options.progress);
  var bar=$('apkBar');
  bar.style.width=(Math.max(0,Math.min(100,Number(options.percent)||0)))+'%';
  bar.classList.toggle('indeterminate',!!options.indeterminate);
  $('apkClose').style.display=options.closable===false?'none':'';
  syncApkNotification(title,meta);
}
function hideApkPill(){
  var box=apkPill(); if(box) box.classList.remove('show');
  var mask=$('apkMask'); if(mask) mask.classList.remove('show');
}
function dismissApkCenter(){
  if(apkUpdate.downloading||apkUpdate.installing) return;
  var info=apkUpdate.info;
  if(info){
    markApkSeen();
    markNotificationRead(apkNotifId(info));
  }
  hideApkPill();
}
function showApkCenter(){
  if(apkUpdate.lastPill){
    var p=apkUpdate.lastPill;
    setApkPill(p.title,p.meta,p.action,p.options);
    return;
  }
  var info=apkUpdate.info;
  if(!info){ checkAppUpdate(false,{force:true}); return; }
  var meta='v'+(info.versionName||info.versionCode||'');
  if(info.date) meta+=' · '+info.date;
  if(info.changelog) meta+=' · '+String(info.changelog).slice(0,54);
  setApkPill('发现新版本 '+(info.versionName||''),meta,'立即更新',{state:'available',closable:true});
}
function apkTargetOf(res){
  if(!res || typeof res!=='object') return '';
  return String(res.uri||res.path||res.file||res.localUri||'').trim();
}
function apkSizeOf(res){
  var n=parseInt(res && (res.size||res.fileSize||res.length||res.contentLength),10);
  return isFinite(n)&&n>0?n:0;
}
function hasInstallableApk(){
  var target=apkTargetOf(apkUpdate.downloadResult);
  if(!target) return false;
  var size=apkSizeOf(apkUpdate.downloadResult);
  // 正常 APK 至少有数 MB；0 表示原生未返回大小，不能据此误判，但也不能是明显错误页。
  return size===0 || size>=1024*1024;
}
function markApkDownloadFailed(message){
  apkUpdate.downloading=false;
  apkUpdate.downloadResult=null;
  setApkPill('下载失败',message||'安装包不完整，请重新下载','重新下载',{progress:false,closable:true});
}
function compareVersionName(a,b){
  var pa=String(a||'0').replace(/^v/i,'').split(/[._-]/).map(function(x){return parseInt(x,10)||0;});
  var pb=String(b||'0').replace(/^v/i,'').split(/[._-]/).map(function(x){return parseInt(x,10)||0;});
  var len=Math.max(pa.length,pb.length);
  for(var i=0;i<len;i++){
    var da=pa[i]||0, db=pb[i]||0;
    if(da!==db) return da>db?1:-1;
  }
  return 0;
}
function isNewerAppVersion(info){
  if(!info) return false;
  var remoteCode=parseInt(info.versionCode,10)||0;
  var localCode=parseInt(APP_BUILD_CODE,10)||0;
  // 有明确构建号时只认构建号；禁止因为本地构建号缺失就把同版本/旧版本当更新。
  if(localCode>0 && remoteCode>0) return remoteCode>localCode;
  if(APP_BUILD_NAME && info.versionName){
    var nameCmp=compareVersionName(info.versionName,APP_BUILD_NAME);
    if(nameCmp!==0) return nameCmp>0;
  }
  // 仅旧壳且确实没有版本号、同时服务端显式允许兼容提示时，才走旧通道。
  if(remoteCode>0 && localCode===0 && isAndroidNative() && info.allowUnknownBuild===true){
    return true;
  }
  return false;
}
function compareRemoteAppVersion(a,b){
  var ac=parseInt(a&&a.versionCode,10)||0;
  var bc=parseInt(b&&b.versionCode,10)||0;
  if(ac!==bc) return ac-bc;
  return compareVersionName(a&&a.versionName,b&&b.versionName);
}
function fetchAppVersionInfo(){
  var stamp=Date.now();
  var requests=APP_VERSION_URLS.map(function(url){
    return httpGet(url+(url.indexOf('?')>=0?'&':'?')+'_t='+stamp,10000)
      .then(function(text){
        var info=JSON.parse(text);
        if(!info || (!info.versionCode && !info.versionName)) return null;
        return info;
      })
      .catch(function(){ return null; });
  });
  return Promise.all(requests).then(function(list){
    var valid=list.filter(Boolean);
    if(!valid.length) throw new Error('更新清单不可用，请检查网络或稍后重试');
    valid.sort(function(a,b){ return compareRemoteAppVersion(b,a); });
    return valid[0];
  });
}
function apkFileName(info){
  var name=info.apkName || ('指导性案例库_v'+(info.versionName||'latest')+'_code'+(info.versionCode||'0')+'.apk');
  return /\.apk$/i.test(name)?name:name+'.apk';
}
function startApkDownload(){
  if(apkUpdate.downloading) return;
  var info=apkUpdate.info;
  if(!info){ toast('暂无可下载的安装包','请稍后重试或联系发布者','!'); return; }
  var url=info.url||info.apkUrl||info.fallbackUrl||info.githubUrl;
  if(!url || !/^https?:\/\//i.test(url)){
    apkUpdate.downloading=false;
    apkUpdate.downloadResult=null;
    setApkPill('更新失败','更新清单中的安装包地址无效','重新下载',{progress:false});
    return;
  }
  apkUpdate.downloading=true;
  apkUpdate.downloadResult=null;
  apkUpdate.downloadedAt=0;
  apkUpdate.installing=false;
  markApkSeen();
  markNotificationRead(apkNotifId(info));
  var fileName=apkFileName(info);
  setApkPill('正在下载新版本','准备中…','下载中',{state:'downloading',progress:true,percent:0,disabled:true,closable:false});
  function onProgress(ev){
    var pct=ev && ev.percent;
    if(pct===null || pct===undefined || pct<0){
      setApkPill('正在下载新版本',formatBytes(ev&&ev.copied)+' · 已下载','下载中',
        {progress:true,indeterminate:true,disabled:true,closable:false});
    }else{
      var text=Math.round(pct)+'%';
      if(ev.total) text+=' · '+formatBytes(ev.copied)+' / '+formatBytes(ev.total);
      setApkPill('正在下载新版本',text,'下载中',{progress:true,percent:pct,disabled:true,closable:false});
    }
  }
  function downloaded(res){
    res=res||{};
    var target=apkTargetOf(res);
    var size=apkSizeOf(res);
    if(!target){
      markApkDownloadFailed('下载回调未返回安装包路径，请重新下载');
      return;
    }
    if(size && size<1024*1024){
      markApkDownloadFailed('安装包只有 '+formatBytes(size)+'，可能是错误页面或下载不完整');
      return;
    }
    apkUpdate.downloading=false;
    apkUpdate.downloadResult=res;
    apkUpdate.downloadedAt=Date.now();
    setApkPill('下载完成','点击“安装”，按系统提示完成覆盖升级','安装',
      {progress:true,percent:100,closable:true});
  }
  function failed(err){
    markApkDownloadFailed((err&&err.message)||'网络或存储空间异常');
  }
  try{
    if(GCFile && typeof GCFile.downloadApk==='function'){
      GCFile.downloadApk(url,fileName,onProgress).then(downloaded,failed);
    }else if(GCFile && typeof GCFile.saveUrl==='function'){
      setApkPill('正在下载新版本','当前版本未返回下载百分比，请等待完成','下载中',
        {progress:true,indeterminate:true,disabled:true,closable:false});
      GCFile.saveUrl(url,fileName,'application/vnd.android.package-archive').then(downloaded,failed);
    }else{
      window.open(url,'_blank');
      apkUpdate.downloading=false;
      setApkPill('已打开下载页面','下载完成后请在系统下载管理中安装','前往下载',{progress:false});
    }
  }catch(e){ failed(e); }
}
function installDownloadedApk(){
  if(apkUpdate.installing) return;
  var res=apkUpdate.downloadResult||{};
  var target=apkTargetOf(res);
  if(!target || !hasInstallableApk()){
    apkUpdate.downloadResult=null;
    apkUpdate.downloadedAt=0;
    setApkPill('安装包未找到','安装文件可能已被清理，点击“重新下载”获取完整安装包','重新下载',
      {progress:false,closable:true});
    return;
  }
  apkUpdate.installing=true;
  setApkPill('正在调起安装器','请在系统弹窗中确认安装，覆盖旧版不会清除数据','安装中',
    {progress:true,percent:100,disabled:true,closable:false});
  var mime='application/vnd.android.package-archive';
  var name=apkFileName(apkUpdate.info||{});
  Promise.resolve()
    .then(function(){
      if(GCFile && typeof GCFile.open==='function') return GCFile.open(target,mime,name);
      if(window.AndroidDownload && typeof window.AndroidDownload.installApk==='function'){
        return window.AndroidDownload.installApk(target);
      }
      window.open(target,'_blank');
      return null;
    })
    .then(function(){
      apkUpdate.installing=false;
      setApkPill('请完成系统安装','若安装器未弹出，可再次点击“安装”；覆盖安装不会清除收藏和记录','安装',
        {progress:false,closable:true});
    })
    .catch(function(err){
      apkUpdate.installing=false;
      var msg=(err&&err.message)||'请检查“允许安装未知应用”权限';
      var missing=/不存在|未找到|FileNotFound|No such file|文件已被|找不到文件/i.test(msg);
      if(missing){
        apkUpdate.downloadResult=null;
        apkUpdate.downloadedAt=0;
        setApkPill('安装包已失效','文件可能被系统清理，点击“重新下载”','重新下载',
          {progress:false,closable:true});
      }else{
        setApkPill('无法调起安装器',msg,'重试安装',{progress:false,closable:true});
      }
    });
}
function checkAppUpdate(silent,options){
  options=options||{};
  if(apkUpdate.checking) return Promise.resolve();
  apkUpdate.checking=true;
  var btn=$('uVer');
  if(btn){ btn.disabled=true; btn.textContent='检查中'; }
  return fetchAppVersionInfo().then(function(info){
    apkUpdate.info=info;
    var latestName=info.versionName||info.versionCode||'新版本';
    if(isNewerAppVersion(info)){
      var meta='v'+latestName;
      if(info.date) meta+=' · '+info.date;
      if(info.changelog) meta+=' · '+String(info.changelog).slice(0,42);
      var code=String(info.versionCode||info.versionName||'');
      var seen=code&&LS.get(apkSeenKey(code))==='1';
      var activeDownload=apkUpdate.downloading||apkUpdate.installing||hasInstallableApk();
      var shouldOpen=!silent||options.force||!seen||activeDownload;
      addNotification({
        id:apkNotifId(info),type:'update',title:'发现新版本 '+latestName,
        body:meta,time:info.date||nowStr(),
        versionCode:info.versionCode||'',versionName:info.versionName||latestName,
        action:{tab:'update',kind:'apk'},actionLabel:'查看更新'
      });
      if(shouldOpen){
        setApkPill('发现新版本 '+latestName,meta,'立即更新',{state:'available',progress:false,closable:true});
      }else{
        hideApkPill();
      }
      clog('发现应用新版本：'+latestName+' ('+(info.versionCode||'?')+')');
    }else{
      // 已确认没有新版本时，不保留“发现新版本”的旧提示；
      // 若已下载完整 APK 且尚未安装，则保留安装入口。
      if(!apkUpdate.downloading && !apkUpdate.installing && !hasInstallableApk()){
        hideApkPill();
      }
      if(!silent||options.force){
        toast('当前已是最新版本',appVersionLabel()+' · 案例数据 '+S.articles.length+' 篇','✓');
      }
    }
  }).catch(function(err){
    if(!silent) toast('版本检查失败',(err&&err.message)||'请稍后重试','!');
  }).then(function(){
    apkUpdate.checking=false;
    if(btn){ btn.disabled=false; btn.textContent='检查版本'; }
  });
}
function checkAppVersion(){ return checkAppUpdate(false,{force:true}); }

/* ---------- 导航与事件 ---------- */
function switchTab(tab){
  S.tab=tab;
  Array.prototype.forEach.call($('tabbar').querySelectorAll('[data-tab]'),function(b){
    b.classList.toggle('active',b.dataset.tab===tab);
  });
  var isList=(tab==='all'||tab==='category');
  $('content').classList.toggle('hidden',!isList);
  $('toolrow').classList.toggle('hidden',!isList);
  $('pageDownloads').classList.toggle('hidden',tab!=='downloads');
  $('pageUpdate').classList.toggle('hidden',tab!=='update');
  $('pageMine').classList.toggle('hidden',tab!=='mine');
  $('pageSettings').classList.remove('show');
  if(tab==='mine') renderMine();
  if(tab==='all') S.cause='all';
  if(tab==='category') S.org='all';
  closeReader();
  if(S.selected.size){ S.selected.clear(); renderList(); }
  renderFilters(); renderSelbar();
  window.scrollTo(0,0);
}
function openSettings(){ $('pageSettings').classList.add('show'); renderLog(); }
function closeSettings(){ $('pageSettings').classList.remove('show'); }
function buildLogText(){
  var bridgeText='未检测到';
  try {
    if (window.GCFile) {
      bridgeText=GCFile.isNative ? ('已连接；Word='+!!GCFile.hasMethod('generateDocx')
        +'，MD保存='+!!GCFile.hasMethod('saveText')
        +'，打开='+!!GCFile.hasMethod('openFile')) : '网页降级模式（未注入安卓桥）';
    }
  } catch (e) { bridgeText='检测异常：'+e.message; }
  var appBuild=isAndroidNative()
    ? ((window.GC_APP_BUILD_NAME||APP_BUILD_NAME||appVersionLabel())+' / code '+(window.GC_APP_BUILD_CODE||APP_BUILD_CODE||'?'))
    : ('网页版 · 数据 '+(META.build||META.last_sync||'—'));
  return '# 两高指导案例库 · 网页端诊断日志\n\n生成时间：'+new Date().toLocaleString('zh-CN')+'\n'+
    '应用版本：'+appBuild+'\n'+
    '更新方式：前端直连官网 / 公开数据源（无后端中转）\n'+
    '内置官网源：'+S.sources.length+' 个，已清洗案例：'+S.articles.length+' 篇\n'+
    '安卓导出桥：'+bridgeText+'\n'+
    '自动检查：'+(S.state.auto_check?'开启':'关闭')+'，上次同步：'+(S.state.last_sync||'—')+'\n\n## 运行日志\n\n```\n'+S.log.join('\n')+'\n```\n';
}
function copyText(t,ok){
  function fb(){
    var ta=document.createElement('textarea'); ta.value=t;
    ta.style.cssText='position:fixed;opacity:0'; document.body.appendChild(ta);
    ta.select(); var done=false; try{ done=document.execCommand('copy'); }catch(e){}
    document.body.removeChild(ta);
    if(done) ok(); else toast('复制失败','请手动截屏记录日志','!');
  }
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(t).then(ok,fb);
  }else fb();
}
function downloadLog(){
  var text=buildLogText();
  openModal('<div class="m-ic">L</div><h3>诊断日志</h3>'+
    '<p class="sub">'+S.log.length+' 条记录 · 可下载文件或复制后粘贴发送</p>'+
    '<div class="m-actions" style="flex-wrap:wrap">'+
    '<button class="ghost" id="logCopy">复制到剪贴板</button>'+
    '<button class="go" id="logSave">下载 .md 文件</button></div>');
  $('logCopy').onclick=function(){
    copyText(text,function(){ toast('日志已复制','可直接粘贴到微信 / 邮件发送','✓'); closeModal(); });
  };
  $('logSave').onclick=function(){
    dlBlob(text,'指导性案例库-诊断日志.md','text/markdown;charset=utf-8');
    dlRecord('指导性案例库-诊断日志.md',text.length,'诊断日志');
    toast('日志已开始下载','保存到手机「下载」文件夹','✓');
  };
}
function bind(){
  Array.prototype.forEach.call($('tabbar').querySelectorAll('[data-tab]'),function(b){
    b.onclick=function(){ switchTab(b.dataset.tab); };
  });
  $('btnSetting').onclick=openSettings;
  $('goSettingRow').onclick=openSettings;
  $('logBack').onclick=closeSettings;
  $('btnDlLog').onclick=downloadLog;
  $('btnClearCache').onclick=function(){
    LS.remove(CACHE_KEY); LS.remove(SYNC_TIME_KEY); LS.remove(BUILD_KEY); LS.set(LOG_KEY,[]);
    toast('缓存已清除','将重新载入内置官网数据','✓');
    setTimeout(function(){ location.reload(); },600);
  };
  $('autoToggleSet').onclick=function(){
    S.state.auto_check=!S.state.auto_check;
    LS.set('gc_auto',S.state.auto_check);
    $('autoToggleSet').classList.toggle('on',S.state.auto_check);
    toast(S.state.auto_check?'已开启自动检查':'已关闭自动检查','','✓');
  };
  $('btnCheckNow').onclick=function(){ closeSettings(); switchTab('update'); checkDataUpdate(false); };
  $('fsMinus').onclick=function(){ S.rfs=Math.max(14,S.rfs-2); LS.set('gc_rfs',S.rfs); $('fsVal').textContent=S.rfs; toast('正文字号 '+S.rfs+'px','在阅读页生效','✓'); };
  $('fsPlus').onclick=function(){ S.rfs=Math.min(24,S.rfs+2); LS.set('gc_rfs',S.rfs); $('fsVal').textContent=S.rfs; toast('正文字号 '+S.rfs+'px','在阅读页生效','✓'); };
  Array.prototype.forEach.call(document.querySelectorAll('.th-btn'),function(b){
    b.onclick=function(){
      S.theme=b.dataset.th; LS.set('gc_theme',S.theme);
      Array.prototype.forEach.call(document.querySelectorAll('.th-btn'),function(x){ x.classList.toggle('on',x===b); });
      applyTheme();
      toast('阅读模式：'+({light:'日间',eye:'护眼',night:'夜间'}[S.theme]),'已切换，打开案例阅读时生效','✓');
    };
  });
  $('btnUpdate').onclick=openNotificationCenter;
  $('notifX').onclick=closeNotificationCenter;
  $('notifAllRead').onclick=function(){ markAllNotificationsRead(); renderNotifications(); toast('已全部标记为已读','铃铛角标已清除','✓'); };
  $('notifMask').addEventListener('click',function(e){ if(e.target===$('notifMask')) closeNotificationCenter(); });
  $('apkMask').addEventListener('click',dismissApkCenter);
  $('uContent').onclick=function(){ checkDataUpdate(false); };
  $('uVer').onclick=checkAppVersion;
  $('apkAction').onclick=function(){
    if(apkUpdate.downloading || apkUpdate.installing) return;
    if(hasInstallableApk()) installDownloadedApk();
    else {
      apkUpdate.downloadResult=null;
      startApkDownload();
    }
  };
  $('apkClose').onclick=dismissApkCenter;
  $('search').oninput=function(){ $('searchClr').classList.toggle('show',!!this.value); S.page=1; renderList(); renderPager(); };
  $('searchClr').onclick=function(){ $('search').value=''; this.classList.remove('show'); S.page=1; renderList(); renderPager(); };
  $('selPageBtn').onclick=function(){
    var arr=filtered(), start=(S.page-1)*S.pageSize, items=arr.slice(start,start+S.pageSize);
    var allSel=items.every(function(a){return S.selected.has(a.id);});
    items.forEach(function(a){ if(allSel) S.selected.delete(a.id); else S.selected.add(a.id); });
    renderList(); renderSelbar();
  };
  $('sortBtn').onclick=function(){
    var order=['latest','no_desc','no_asc','word'], names={latest:'最新优先',no_desc:'编号降序',no_asc:'编号升序',word:'字数最多'};
    S.sort=order[(order.indexOf(S.sort)+1)%order.length];
    this.textContent=names[S.sort]+' ⌄'; S.page=1; renderList(); renderPager();
  };
  Array.prototype.forEach.call($('reader').querySelectorAll('[data-rs]'),function(b){
    b.onclick=function(){
      var act=b.dataset.rs;
      if(act==='minus') S.rfs=Math.max(14,S.rfs-2);
      else if(act==='plus') S.rfs=Math.min(24,S.rfs+2);
      else S.theme=act;
      applyTheme();
    };
  });
  $('reader').querySelector('[data-act="back"]').onclick=closeReader;
  $('rdExport').onclick=exportCurrent;
  $('rdPrint').onclick=function(){
    if(!filePreview.text){ toast('文件内容未就绪','请重新打开或导出','!'); return; }
    printPreviewText();
  };
  $('rdSave').onclick=async function(){
    if(!filePreview.text){ toast('文件内容未就绪','请重新打开或导出','!'); return; }
    var name=filePreview.name||'导出文本.md';
    var mime=filePreview.markdown?'text/markdown;charset=utf-8':'text/plain;charset=utf-8';
    try{
      if(GCFile.supported&&GCFile.saveText){
        var res=await GCFile.saveText(name,filePreview.text,mime);
        if(res&&res.uri) toast('已保存',name+'；可在下载记录中打开','✓');
        else toast('已开始保存',name,'✓');
      }else{
        var blob=filePreview.blob||new Blob([filePreview.text],{type:mime});
        filePreview.blob=blob;
        await downloadBlob(blob,name);
        toast('已开始下载',name+'；请在浏览器下载管理中打开','✓');
      }
    }catch(e){
      var fallback=new Blob([filePreview.text],{type:mime});
      downloadBlob(fallback,name).catch(function(){});
      toast('保存失败，已尝试浏览器下载',(e&&e.message)||String(e),'!');
    }
  };
  $('rdFav').onclick=toggleCurrentFav;
  $('rdNote').onclick=function(){
    openNoteEditor(null,{quote:currentSelectionQuote(),pi:currentSelectionParagraph()});
  };
  $('rdBody').addEventListener('click',function(e){
    var imgLink=e.target.closest('.case-img-link');
    if(imgLink){
      e.preventDefault();
      showCaseImage(imgLink.href||imgLink.getAttribute('href'));
      return;
    }
    var mark=e.target.closest('.rd-hl');
    if(mark) openNoteEditor(mark.dataset.noteId);
  });
  $('reader').addEventListener('scroll',scheduleReaderProgress,{passive:true});
  $('selClear').onclick=function(){ S.selected.clear(); renderList(); renderSelbar(); };
  $('selPdf').onclick=function(){ doExport(null,'pdf'); };
  $('selDocx').onclick=function(){ doExport(null,'docx'); };
  $('selMd').onclick=function(){ doExport(null,'md'); };
  $('exportNotesBtn').onclick=downloadNotesMarkdown;
  var exportFavMdBtn=$('exportFavMdBtn');
  if(exportFavMdBtn) exportFavMdBtn.onclick=downloadFavoritesMarkdown;
  var clearFavBtn=$('clearFavBtn');
  if(clearFavBtn) clearFavBtn.onclick=clearAllFavorites;
  $('backupExportBtn').onclick=downloadBackup;
  $('backupImportBtn').onclick=function(){ $('backupFile').click(); };
  $('backupFile').onchange=function(){
    var file=this.files&&this.files[0];
    if(file) readBackupFile(file);
    this.value='';
  };
  $('favList').addEventListener('click',function(e){
    var remove=e.target.closest('[data-remove-fav]');
    if(remove){ e.stopPropagation(); removeFavorite(remove.dataset.removeFav); return; }
    var open=e.target.closest('[data-open-case]');
    if(open){ e.stopPropagation(); openReader(open.dataset.openCase); }
  });
  $('noteList').addEventListener('click',function(e){
    var edit=e.target.closest('[data-edit-note]');
    if(edit){ e.stopPropagation(); openNoteEditor(edit.dataset.editNote); return; }
    var del=e.target.closest('[data-delete-note]');
    if(del){ e.stopPropagation(); confirmDeleteNote(del.dataset.deleteNote); return; }
    var open=e.target.closest('[data-open-case]');
    if(open){ e.stopPropagation(); openReader(open.dataset.openCase); }
  });
  $('modalX').onclick=closeModal;
  var pvB=$('pvBack'); if(pvB) pvB.onclick=closePdfInApp;
  var pvO=$('pvOpen'); if(pvO) pvO.onclick=function(){
    var f=$('pvFrame'); if(!f||!f.src) return;
    var u=f.src.split('#')[0];
    var w=window.open(u,'_blank');
    if(!w) toast('无法唤起系统应用','请允许弹出窗口，或先「下载到手机」再从文件管理打开','!');
  };
  var pvD=$('pvDl'); if(pvD) pvD.onclick=function(){
    var f=$('pvFrame'); if(!f||!f.src) return;
    var u=f.src.split('#')[0], n=decodeURIComponent(u.split('/').pop());
    dlStatic(n);
  };
  $('mask').onclick=function(e){ if(e.target===this) closeModal(); };
  $('toastX').onclick=function(){ $('toast').classList.remove('show'); };
  window.addEventListener('popstate',function(){
    if($('reader').classList.contains('show')){ closeReader(); history.pushState(null,'',location.href); }
  });
  history.pushState(null,'',location.href);
}
window.addEventListener('error',function(e){
  try{ clog('页面异常：'+(e.message||'unknown')+' @ '+(e.filename||'')+':'+(e.lineno||'')); }catch(_){}
});
window.addEventListener('unhandledrejection',function(e){
  var reason=e&&e.reason;
  try{ clog('未处理的异步异常：'+((reason&&reason.message)||String(reason||'unknown'))); }catch(_){}
});
/* 正常启动流程：① 加载系统组件 → ② 有缓存立即显示、无缓存从官网拉取 → ③ 最新到最旧显示 → ④ 下载时按需加载 PDF 组件 */
recalcCauses();
bind();
try {
  clog('安卓导出桥：'+(GCFile.isNative?'已注入（Word/MD/打开接口待调用）':'未注入，将使用网页下载降级'));
} catch (e) {}
if(S.articles.length>=500){
  /* 已有随包数据：立即渲染。
     网页版启动时不再比对/下载 data.js（4.98MB）：页面数据随版本号更新，
     浏览器按版本号缓存 data-index.js / data.js；要最新官网数据请到「更新」页手动检查。
     安卓壳保留原来的后台轻量比对。 */
  refresh();
  clog('① 组件加载完成：'+(cachedCases?'本地缓存 ':'内置数据 ')+S.articles.length+' 篇立即显示（版本 '+S.state.data_build+'）');
  clog('③ 已按最新到最旧排序显示');
  if(isAndroidNative()){
    setTimeout(function(){
      checkDataUpdate(true,function(ok,r){
        if(ok&&r&&r.added>0){
          addDataUpdateNotification(r,'自动同步');
        }
      });
    },600);
  }else{
    clog('网页版：跳过启动时的全量数据比对，省去约 5MB 下载');
  }
}else{
  clog('① 系统组件加载完成，本地无缓存，开始从官网拉取指导性案例');
  showBootLoading('正在加载系统组件…');
  setTimeout(function(){
    showBootLoading('正在从官网拉取全部指导性案例…');
    checkDataUpdate(true,function(ok){
      if(ok){
        clog('② 官网拉取完成：'+S.articles.length+' 篇；③ 已按最新到最旧排序显示');
        toast('已从官网拉取 '+S.articles.length+' 篇','按最新到最旧排列 · 已存入本地缓存','✓');
      }else{
        clog('官网暂不可达：显示内置案例 '+S.articles.length+' 篇');
        toast('已加载内置数据 '+S.articles.length+' 篇','官网暂不可达，稍后自动重试','!');
      }
    });
  },180);
}
setTimeout(function(){ checkAppUpdate(true); },2200);
/* 自动检查调度：每天 08:00 / 14:00 各检查一次（官网不是天天发案例，无需频繁轮询）。
   2026-12-30 改为仅在安卓壳内运行：网页版的 data.js 有 4.98MB，
   比对版本号不一致时全量下载会把首屏拖慢，网页端改由「更新」页手动检查。 */
var CHECK_SLOTS=[8*60,14*60], _lastSlot='';
function scheduleDailyChecks(){
  if(!isAndroidNative()) return;
  setInterval(function(){
    if(!S.state.auto_check||S.busy) return;
    var now=new Date(), m=now.getHours()*60+now.getMinutes();
    var slot=now.toDateString()+'#'+m;
    if(CHECK_SLOTS.indexOf(m)>=0&&_lastSlot!==slot){
      _lastSlot=slot;
      clog('定时检查（'+(m===8*60?'08:00':'14:00')+'）：轻量比对官网版本');
      checkDataUpdate(true,function(ok,r){
        if(ok&&r&&r.added>0){
          addDataUpdateNotification(r,'定时同步');
        }
      });
    }
  },60000);
}
scheduleDailyChecks();

/* ---------- 网页版版本自检与更新提示（不影响安卓原生壳） ----------
 * 作用：站点切换到新版本后，仍在旧页面的用户能在 60 秒内看到非打断式提示，
 *      提示用户自行刷新；不强制刷新，避免正在阅读的内容丢失。
 * 安卓原生壳走 App 自己的更新流程，此处不介入。 */
(function(){
  try{
    if(typeof isAndroidNative==='function' && isAndroidNative()) return;
  }catch(e){}
  var bar=$('updBar'), tx=$('updTx'), btn=$('updRefresh'), x=$('updX');
  var state={current:'',dismissed:''}, hideTimer=null;
  var DISMISS_KEY='gc_web_update_dismissed_v1';
  function dismissedVersion(){
    if(state.dismissed) return state.dismissed;
    try{ return localStorage.getItem(DISMISS_KEY) || ''; }catch(e){ return ''; }
  }
  /* 兜底用行内 display 控制显隐：即使样式表没加载、或被旧 HTML 缓存覆盖，
     条子也不会常驻在页面底部。 */
  function hideBar(ver){
    if(hideTimer){ clearTimeout(hideTimer); hideTimer=null; }
    if(bar){
      bar.classList.remove('show');
      bar.style.display='none';
    }
    if(ver){ state.dismissed=ver; try{ localStorage.setItem(DISMISS_KEY, ver); }catch(e){} }
  }
  function loadedVersionIsOld(j){
    var loaded=(window.__STAMP__||'').trim();
    return !!loaded && !!j.current && loaded!==j.current;
  }
  function showBar(j){
    if(!bar) return;
    if(tx) tx.textContent='网站已更新（版本 '+(j.current||'新')+'），点击刷新查看最新版本';
    bar.style.display='flex';
    bar.classList.add('show');
    /* 只是提示，不打断阅读：12 秒后自动收起，需要时仍可在「更新」页刷新 */
    if(hideTimer) clearTimeout(hideTimer);
    hideTimer=setTimeout(function(){ hideTimer=null; if(bar){ bar.classList.remove('show'); bar.style.display='none'; } },12000);
  }
  function renderVer(j){
    var tag=$('verTag'), code=$('verTagCode'), cases=$('verCases'), dver=$('verData');
    try{
      if(tag) tag.textContent=j.current||'—';
      if(code) code.textContent=j.current||'—';
      if(cases) cases.textContent=(j.cases!=null?j.cases:'—')+' 篇';
      if(dver) dver.textContent=j.build||'—';
    }catch(e){}
  }
  function poll(){
    try{
      fetch('release.json?_='+Date.now(),{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
        if(!j||!j.current) return;
        var versionChanged=!!state.current && j.current!==state.current;
        var oldLoadedPage=loadedVersionIsOld(j);
        state.current=j.current;
        renderVer(j);
        /* 同一版本被用户点 × 关闭后，刷新或定时轮询都不再打扰；
           只有发布了新版本，或当前页面确实是旧缓存时才再次提示。 */
        if(dismissedVersion()===j.current) return;
        if(versionChanged || oldLoadedPage) showBar(j);
      }).catch(function(){});
    }catch(e){}
  }
  try{
    /* 先强制收一次：防止旧文档/样式缺失时提示条常驻 */
    if(bar){ bar.style.display='none'; bar.classList.remove('show'); }
    if(btn) btn.onclick=function(){
      /* 普通 reload 在部分 iPhone 浏览器/缓存策略下可能仍取旧 HTML；
         带时间戳跳转，确保文档本身绕开缓存，资源仍由版本号控制。 */
      try{
        var u=new URL(location.href);
        u.searchParams.set('_gc_refresh', String(Date.now()));
        location.replace(u.toString());
      }catch(e){ location.reload(); }
    };
    if(x) x.onclick=function(e){ if(e&&e.preventDefault) e.preventDefault(); hideBar(state.current); };
    document.addEventListener('visibilitychange',function(){ if(document.visibilityState==='visible') poll(); });
    setInterval(poll,60000);
    setTimeout(poll,1200);
  }catch(e){}
})();
})();

/**
 * app.js - 主应用逻辑
 * 浏览器端批量照片水印工具
 * 单列布局：照片列表(含选择按钮)→统计→配置→操作→日志
 */

// ===== 高德 Web 服务 Key（硬编码，避免用户手动输入）=====
// 用于逆地理编码（坐标→地址）和静态地图加载
const AMAP_WEB_KEY = '1b67b1cda76952d5d05398af1dc1ba3e'

// 应用版本（与调试导出 schema 对应）
// 版本号格式：vYYYYMMDD（不含连字符）
const APP_VERSION = 'v20261216-2346'
// 资源占用限制（MB），超过阈值时自动延迟处理释放内存
const MEM_LIMIT_MB = 350
// 内存压力检测间隔（ms）
const MEM_CHECK_INTERVAL = 500

// ===== 全局状态 =====
const state = {
  files: [],
  exifData: new Map(),
  processed: new Map(),
  currentLocation: null,
  processing: false,
  mapCache: new Map(),
  startTime: null,
  // 统一水印数据（从一张照片加载，所有照片共用）
  sharedMapImg: null,
  sharedWgsLng: null,
  sharedWgsLat: null,
  sharedGcjLng: null,
  sharedGcjLat: null,
  sharedAddress: null,
  // 照片选择模式
  selectMode: false,
  selectedIdx: -1,
  // 交互地图（Leaflet + 高德瓦片，与安卓端实时 MapView 一致）
  map: null,            // L.Map 实例
  mapMarker: null,      // 定位源标记
  mapReady: false,
  mapSyncTimer: null,   // 地图拖动/缩放后的防抖定时器（地址+水印图同步）
}

// ===== 强制刷新书签/桌面图标（浏览器无直接 API，靠改 URL 缓存键实现）=====
// 原理：浏览器按「图标文件 URL（含查询串）」缓存 favicon。给每个图标链接追加 ?v=APP_VERSION，
// URL 改变即视为新资源并重新下载 —— 当前已打开标签页立即生效，下次访问书签也会拉取新版图标。
// 暴露到 window.refreshFavicon()，可在控制台手动调用以立即强制刷新当前页图标。
function refreshFavicon() {
  try {
    var ver = APP_VERSION
    var sel = 'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]'
    document.querySelectorAll(sel).forEach(function (link) {
      var href = link.getAttribute('href')
      if (!href) return
      var base = href.split('?')[0]
      link.setAttribute('href', base + '?v=' + encodeURIComponent(ver))
    })
    var manifest = document.querySelector('link[rel="manifest"]')
    if (manifest) {
      var m = (manifest.getAttribute('href') || '').split('?')[0]
      manifest.setAttribute('href', m + '?v=' + encodeURIComponent(ver))
    }
    log('[图标] 已按版本 ' + ver + ' 刷新书签/桌面图标缓存键', 'ok')
  } catch (e) {
    if (typeof WMLog === 'function') WMLog('err', '[图标刷新] ' + e.message, 'favicon')
  }
}
window.refreshFavicon = refreshFavicon;

// ===== 禁止页面缩放（仿应用体验）=====
// 屏蔽 pinch 双指缩放与双击缩放，让控件不被放大错位；预览弹窗内允许缩放以查看细节
(function () {
  function inPreview(t) { return t && t.closest && t.closest('#previewModal') }
  // iOS Safari 双指缩放事件
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (!inPreview(e.target)) e.preventDefault()
    }, { passive: false })
  })
  // 多指触摸（双指捏合），允许在预览弹窗内缩放
  document.addEventListener('touchmove', function (e) {
    if (e.touches && e.touches.length > 1 && !inPreview(e.target)) e.preventDefault()
  }, { passive: false })
  // 桌面端触控板/ Ctrl+滚轮 缩放
  document.addEventListener('wheel', function (e) {
    if (e.ctrlKey && !inPreview(e.target)) e.preventDefault()
  }, { passive: false })
  // 双击缩放（300ms 内两次轻触判定为双击）
  var lastTouchEnd = 0
  document.addEventListener('touchend', function (e) {
    var now = Date.now()
    if (now - lastTouchEnd < 300 && !inPreview(e.target)) e.preventDefault()
    lastTouchEnd = now
  }, { passive: false })
  document.addEventListener('dblclick', function (e) {
    if (!inPreview(e.target)) e.preventDefault()
  })
})()

/**
 * 是否具备「系统分享保存到照片」能力（移动端 Safari/Chrome）。
 * 桌面 Chrome 的 navigator.canShare 可能对任意 File 返回 true，但不能保存到相册，
 * 故用 UA 兜底：仅移动端走系统分享；PC 端走 showDirectoryPicker() 目录选择保存。
 */
function canShareToPhotos() {
  if (!(navigator.share && navigator.canShare)) return false
  var ua = navigator.userAgent || ''
  var isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
  if (!isMobile) return false
  try { return navigator.canShare({ files: [new File(['x'], 't.txt')] }) } catch (e) { return false }
}

// ===== 初始化 =====
// 由于 app.js 在 </body> 前加载，DOM 已就绪，直接执行初始化
// 不依赖 DOMContentLoaded（某些浏览器环境下可能已触发，导致 handler 不执行）
function initApp() {
  log(APP_VERSION, 'ok')
  captureEnvironment()
  initTheme()
  refreshFavicon()
  setupDragDrop()
  setupFileInputs()
  loadSavedConfig()
  initInteractiveMap()

  // ===== 全局事件捕获（记录所有事件和响应，带时间戳）=====
  // 全局错误捕获
  window.addEventListener('error', function (ev) {
    var errMsg = (ev.message || 'unknown') + (ev.filename ? ' @ ' + ev.filename + ':' + ev.lineno + ':' + ev.colno : '')
    log('[全局异常] ' + errMsg, 'err')
    if (typeof WMLog === 'function') WMLog('err', '[全局异常] ' + errMsg, 'global')
    if (typeof WMEvent === 'function') WMEvent('uncaught-error', { t: Date.now(), message: ev.message, file: ev.filename, line: ev.lineno, col: ev.colno, stack: ev.error ? ev.error.stack : null })
  })
  // 未处理的 Promise 拒绝
  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev.reason
    var errMsg = r && r.message ? r.message : String(r)
    log('[未处理的Promise拒绝] ' + errMsg, 'err')
    if (typeof WMLog === 'function') WMLog('err', '[未处理的Promise拒绝] ' + errMsg, 'global')
    if (typeof WMEvent === 'function') WMEvent('unhandled-rejection', { t: Date.now(), message: errMsg, stack: r && r.stack ? r.stack : null })
  })

  // ===== 用户交互事件捕获（记录所有关键交互，带时间戳）=====
  // 按钮点击
  document.addEventListener('click', function (e) {
    var target = e.target
    var label = ''
    if (target) {
      if (target.tagName === 'BUTTON') {
        label = target.textContent ? target.textContent.trim().substring(0, 30) : '(button)'
      } else if (target.tagName === 'INPUT' && target.type === 'file') {
        label = 'fileInput'
      } else if (target.id) {
        label = '#' + target.id
      } else if (target.className && typeof target.className === 'string') {
        label = target.className.substring(0, 30)
      }
    }
    if (label && typeof WMEvent === 'function') {
      WMEvent('user:click', { t: Date.now(), label: label, x: e.clientX, y: e.clientY })
    }
  }, true)
  // 输入变化
  document.addEventListener('change', function (e) {
    var target = e.target
    if (target && target.tagName === 'INPUT' && target.id) {
      if (typeof WMEvent === 'function') {
        WMEvent('user:change', { t: Date.now(), id: target.id, type: target.type, checked: target.checked, valueLength: (target.value || '').length })
      }
    }
  }, true)
  // 网络请求捕获（fetch wrapper）
  if (window.fetch) {
    var _origFetch = window.fetch
    window.fetch = function () {
      var url = arguments[0] || ''
      var opts = arguments[1] || {}
      var reqId = Date.now() + '_' + Math.random().toString(36).substring(2, 6)
      if (typeof WMEvent === 'function') WMEvent('fetch:request', { t: Date.now(), reqId: reqId, url: String(url).substring(0, 200), method: opts.method || 'GET' })
      return _origFetch.apply(this, arguments).then(function (res) {
        if (typeof WMEvent === 'function') WMEvent('fetch:response', { t: Date.now(), reqId: reqId, url: String(url).substring(0, 200), status: res.status, ok: res.ok })
        return res
      }).catch(function (err) {
        if (typeof WMEvent === 'function') WMEvent('fetch:error', { t: Date.now(), reqId: reqId, url: String(url).substring(0, 200), error: err.message })
        throw err
      })
    }
  }
  // 页面可见性变化（安卓后台切换时暂停/恢复处理）
  document.addEventListener('visibilitychange', function () {
    var visible = document.visibilityState === 'visible'
    log('[页面可见性] ' + (visible ? '恢复前台' : '切入后台'), 'info')
    if (typeof WMEvent === 'function') WMEvent('visibility:change', { t: Date.now(), visible: visible, state: document.visibilityState })
    // 页面隐藏时主动释放部分内存（安卓后台资源回收友好）
    if (!visible && state.processing) {
      log('[页面可见性] 处理中切入后台，继续处理但可能被系统限制', 'warn')
    }
  })
  // 页面卸载前释放资源
  window.addEventListener('beforeunload', function () {
    cleanupAllResources()
  })
  // 内存警告（部分安卓浏览器支持）
  if (document.addEventListener) {
    document.addEventListener('memorywarning', function () {
      log('[内存警告] 系统发出内存警告，尝试释放资源', 'warn')
      if (typeof WMEvent === 'function') WMEvent('system:memory-warning', { t: Date.now() })
      cleanupAllResources()
    })
  }
  // 定期内存监控（处理过程中）
  setInterval(function () {
    if (state.processing && typeof performance !== 'undefined' && performance.memory) {
      var usedMB = performance.memory.usedJSHeapSize / 1048576
      if (usedMB > MEM_LIMIT_MB) {
        log('[内存监控] JS堆 ' + Math.round(usedMB) + 'MB 超过阈值 ' + MEM_LIMIT_MB + 'MB，触发GC等待', 'warn')
        if (typeof WMEvent === 'function') WMEvent('memory:over-limit', { t: Date.now(), usedMB: Math.round(usedMB), limitMB: MEM_LIMIT_MB })
      }
    }
  }, MEM_CHECK_INTERVAL)
}

// app.js 在 </body> 前加载，DOM 已就绪，直接初始化
initApp()

// ===== 实时性能阶段显示（WMPerf 每完成一个阶段回调）=====
// 在进度区实时显示「当前刚完成的阶段 + 耗时」，方便现场观察哪一步在卡/发热
window.onWMPerfStage = function (key, name, ms, rec) {
  try {
    var el = document.getElementById('perfLive')
    if (!el) return
    // 去掉前缀 [fs..] / [jpegjs] 仅用于展示清晰
    var label = name.replace(/^\[[^\]]*\]\s*/, '')
    var heap = (rec && rec.heapMB != null) ? ('  堆:' + rec.heapMB + 'MB') : ''
    el.textContent = label + ' 完成 ' + ms + 'ms' + heap
  } catch (e) {}
}

// ===== 主题：明暗 / 跟随系统 =====
function getStoredTheme() {
  try { return localStorage.getItem('wm-theme') || 'system' } catch (e) { return 'system' }
}
function applyTheme() {
  var theme = getStoredTheme()
  var sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches
  var isDark = theme === 'dark' || (theme === 'system' && sysDark)
  document.documentElement.classList.toggle('dark', isDark)
  document.documentElement.setAttribute('data-theme', theme)
  updateThemeIcon(theme, isDark)
  // 动态同步 theme-color：iOS Safari 上拉下拉（橡皮筋）区域会显示 theme-color，
  // 若固定为绿色会导致与页面背景不一致。统一设为当前页面底色，明暗模式各自不同。
  try {
    var meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', isDark ? '#0b1120' : '#f1f5f9')
  } catch (e) {}
}
// 主题循环：system → light → dark → system
function cycleTheme() {
  var cur = getStoredTheme()
  var next = cur === 'system' ? 'light' : cur === 'light' ? 'dark' : 'system'
  try { localStorage.setItem('wm-theme', next) } catch (e) {}
  applyTheme()
}
function updateThemeIcon(theme, isDark) {
  var icon = document.getElementById('themeIcon')
  var label = document.getElementById('themeLabel')
  if (icon) icon.textContent = theme === 'system' ? '🌐' : isDark ? '🌙' : '☀️'
  if (label) label.textContent = theme === 'system' ? '跟随系统' : (isDark ? '夜间' : '日间')
}
function initTheme() {
  applyTheme()
  var mq = window.matchMedia('(prefers-color-scheme: dark)')
  var handler = function() { if (getStoredTheme() === 'system') applyTheme() }
  if (mq.addEventListener) mq.addEventListener('change', handler)
  else if (mq.addListener) mq.addListener(handler)
}

// ===== 轻量 Toast 提示 =====
function showToast(msg) {
  try {
    var t = document.createElement('div')
    t.textContent = msg
    t.style.cssText = 'position:fixed;left:50%;bottom:88px;transform:translateX(-50%);z-index:9999;' +
      'background:rgba(15,23,42,.92);color:#fff;padding:10px 16px;border-radius:12px;font-size:14px;' +
      'max-width:82vw;text-align:center;line-height:1.5;box-shadow:0 6px 20px rgba(0,0,0,.35);' +
      'transition:opacity .3s ease;pointer-events:none;'
    document.body.appendChild(t)
    setTimeout(function () { t.style.opacity = '0' }, 2400)
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t) }, 2800)
  } catch (e) {}
}

// 重置为应用首页：清空当前会话的照片与状态，回到初始空页面（保留已保存配置）
function resetToHome() {
  try {
    // 释放缩略图 URL，避免内存累积
    var grid = document.getElementById('photoGrid')
    if (grid) {
      grid.querySelectorAll('.photo-item').forEach(function (oldItem) {
        if (oldItem._thumbUrl) { try { URL.revokeObjectURL(oldItem._thumbUrl) } catch (e) {} }
      })
    }
    state.files = []
    state.exifData.clear()
    state.processed.clear()
    state.sharedWgsLng = state.sharedWgsLat = null
    state.sharedGcjLng = state.sharedGcjLat = null
    state.sharedAddress = null
    state.selectMode = false
    state.selectedIdx = -1
    state.sharedMapImg = null
    var locInfo = document.getElementById('locationInfo')
    if (locInfo) locInfo.textContent = ''
    updateUI()
    window.scrollTo({ top: 0, behavior: 'auto' })
  } catch (e) {
    console.error('[resetToHome] 失败:', e)
  }
}

// ===== 全屏 / 取消全屏 =====
// 使用浏览器原生 Fullscreen API：
// - 桌面浏览器（Chrome / Edge / Firefox）进入全屏会隐藏地址栏与导航栏；退出后自动恢复
// - iOS Safari 自 iOS 13 起支持，但地址栏隐藏程度依版本而定；PWA 独立模式下本无地址栏
function toggleFullscreen() {
  try {
    var doc = document
    var fsEl = doc.fullscreenElement || doc.webkitFullscreenElement ||
               doc.mozFullScreenElement || doc.msFullscreenElement
    if (fsEl) {
      // 处于全屏 → 退出（地址栏 / 导航栏自动恢复）
      if (doc.exitFullscreen) doc.exitFullscreen()
      else if (doc.webkitExitFullscreen) doc.webkitExitFullscreen()
      else if (doc.mozCancelFullScreen) doc.mozCancelFullScreen()
      else if (doc.msExitFullscreen) doc.msExitFullscreen()
      log('[全屏] 已退出，恢复地址栏 / 导航栏', 'info')
    } else {
      // 非全屏 → 进入
      var el = doc.documentElement
      if (el.requestFullscreen) el.requestFullscreen()
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen()
      else if (el.mozRequestFullScreen) el.mozRequestFullScreen()
      else if (el.msRequestFullscreen) el.msRequestFullscreen()
      log('[全屏] 已进入，隐藏地址栏 / 导航栏', 'info')
    }
  } catch (e) {
    console.error('[全屏] 失败:', e)
    showToast('当前浏览器不支持全屏，或需在点击时触发')
  }
}

// 根据全屏状态同步按钮图标（非全屏＝展开图标，全屏中＝收起图标）
function updateFullscreenIcon() {
  var doc = document
  var fsEl = doc.fullscreenElement || doc.webkitFullscreenElement ||
             doc.mozFullScreenElement || doc.msFullscreenElement
  var icon = document.getElementById('fullscreenIcon')
  if (!icon) return
  if (fsEl) {
    // 全屏中 → 收起（四角向内）
    icon.innerHTML = '<path d="M6 4H4V6M10 4H12V6M12 10V12H10M4 10H6V12"/>'
  } else {
    // 非全屏 → 展开（四角向外）
    icon.innerHTML = '<path d="M3 6V3H6M10 3H13V6M13 10V13H10M6 13H3V10"/>'
  }
}

// 监听全屏状态变化，自动同步图标（含 iOS Safari 的 webkit 前缀事件）
;['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'].forEach(function (ev) {
  document.addEventListener(ev, updateFullscreenIcon)
})
updateFullscreenIcon()

// ===== 拖拽支持 =====
function setupDragDrop() {
  var body = document.body
  body.addEventListener('dragover', function(e) { e.preventDefault() })
  body.addEventListener('drop', function(e) {
    e.preventDefault()
    handleDroppedFiles(e.dataTransfer)
  })
}

function handleDroppedFiles(dataTransfer) {
  var files = []
  var promises = []

  if (dataTransfer.items) {
    for (var i = 0; i < dataTransfer.items.length; i++) {
      var item = dataTransfer.items[i]
      if (item.kind === 'file') {
        var entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null
        if (entry && entry.isDirectory) {
          promises.push(readDirectoryRecursive(entry).then(function(f) { files.push.apply(files, f) }))
        } else {
          var f = item.getAsFile()
          if (f && isImageFile(f)) files.push(f)
        }
      }
    }
  } else {
    for (var j = 0; j < dataTransfer.files.length; j++) {
      if (isImageFile(dataTransfer.files[j])) files.push(dataTransfer.files[j])
    }
  }

  if (promises.length > 0) {
    Promise.all(promises).then(function() { addFiles(files) })
  } else {
    addFiles(files)
  }
}

function readDirectoryRecursive(dirEntry) {
  return new Promise(function(resolve) {
    var reader = dirEntry.createReader()
    var allFiles = []

    function readBatch() {
      reader.readEntries(function(entries) {
        if (entries.length === 0) { resolve(allFiles); return }
        var subPromises = []
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].isFile) {
            subPromises.push(new Promise(function(r) { entries[i].file(function(f) { r(f) }) }).then(function(file) {
              if (isImageFile(file)) allFiles.push(file)
            }))
          } else if (entries[i].isDirectory) {
            subPromises.push(readDirectoryRecursive(entries[i]).then(function(f) { allFiles.push.apply(allFiles, f) }))
          }
        }
        Promise.all(subPromises).then(readBatch)
      })
    }
    readBatch()
  })
}

function isImageFile(file) {
  if (!file) return false
  if (file.type === 'image/jpeg' || file.type === 'image/png') return true
  var name = (file.name || '').toLowerCase()
  return name.endsWith('.jpg') || name.endsWith('.jpeg') || name.endsWith('.png')
}

// ===== 文件输入 =====
// 使用单个 input accept="image/*"：iOS/Android 会同时提供“拍照”与“相册”选项，并返回原图（含 GPS EXIF）
function setupFileInputs() {
  var fileInput = document.getElementById('fileInput')
  if (fileInput) {
    fileInput.addEventListener('change', function(e) {
      var files = Array.from(e.target.files).filter(isImageFile)
      if (files.length > 0) addFiles(files)
      e.target.value = ''
    })
  }
}

// ===== 添加文件 =====
async function addFiles(newFiles) {
  var existingNames = new Set(state.files.map(function(f) { return f.name + '_' + f.size }))
  var unique = newFiles.filter(function(f) { return !existingNames.has(f.name + '_' + f.size) })

  if (unique.length === 0) {
    showToast('没有新的照片可添加')
    return
  }

  log('[添加文件] 收到 ' + newFiles.length + ' 张，新增 ' + unique.length + ' 张', 'ok')
  state.files.push.apply(state.files, unique)

  for (var i = 0; i < unique.length; i++) {
    var f = unique[i]
    log('  读取EXIF: ' + f.name + ' (' + Math.round(f.size / 1024) + 'KB)')
    try {
      var exifResult = await ExifUtils.readExif(f)
      // 同时读取图片原始宽高
      try {
        var bmp = await createImageBitmap(f)
        exifResult.imgWidth = bmp.width
        exifResult.imgHeight = bmp.height
        // 立即释放 ImageBitmap，避免内存堆积
        if (bmp.close) bmp.close()
        bmp = null
      } catch (e2) {
        exifResult.imgWidth = 0
        exifResult.imgHeight = 0
      }
      state.exifData.set(f.name + '_' + f.size, exifResult)
      var gpsInfo = exifResult && exifResult.gps
        ? 'GPS OK WGS84(' + exifResult.gps.lat.toFixed(6) + ',' + exifResult.gps.lng.toFixed(6) + ')'
        : '无GPS'
      log('    EXIF: ' + gpsInfo + (exifResult && exifResult.date ? ' | 日期:' + exifResult.date : ''), exifResult && exifResult.gps ? 'ok' : 'warn')
    } catch (e) {
      log('    EXIF读取失败: ' + e.message, 'err')
      state.exifData.set(f.name + '_' + f.size, null)
    }
  }

  // 自动选取定位源（与安卓端一致）：照片集中「第一张有 GPS 的照片」→ 都没有则取「设备当前位置」。
  // 无论之前是否已有坐标，新增照片后都重新自动选取，确保定位源始终对应当前照片集。
  autoPickLocationSource()

  updateUI()
  showToast('已添加 ' + unique.length + ' 张照片')
}

/**
 * 自动选取定位源（对齐安卓端语义）：
 *   ① 遍历当前照片集，取「第一张有 EXIF GPS 的照片」的坐标作为水印定位源；
 *   ② 一张都没有 → 尝试浏览器定位（设备当前位置）；
 *   ③ 都失败 → 保持无坐标，日志给出引导。
 * 取到坐标后统一走 applyLocationSource 填充坐标框/地址/地图/水印图。
 */
async function autoPickLocationSource() {
  var picked = null
  for (var i = 0; i < state.files.length; i++) {
    var f = state.files[i]
    var exif = state.exifData.get(f.name + '_' + f.size)
    if (exif && exif.gps && exif.gps.lat && exif.gps.lng) { picked = { file: f, gps: exif.gps }; break }
  }
  if (picked) {
    log('[定位源] 自动选取首张带 GPS 照片: ' + picked.file.name +
      ' → WGS84(' + picked.gps.lat.toFixed(6) + ',' + picked.gps.lng.toFixed(6) + ')', 'ok')
    await applyLocationSource(picked.gps.lng, picked.gps.lat, '照片GPS', true)
    return
  }

  log('[定位源] 照片集中无 GPS，尝试设备当前位置', 'warn')
  try {
    var pos = await new Promise(function(resolve, reject) {
      if (!navigator.geolocation) { reject(new Error('浏览器不支持定位')); return }
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: true, timeout: 10000, maximumAge: 60000
      })
    })
    log('[定位源] 设备当前位置 WGS84(' + pos.coords.latitude.toFixed(6) + ',' + pos.coords.longitude.toFixed(6) + ')', 'ok')
    await applyLocationSource(pos.coords.longitude, pos.coords.latitude, '设备当前位置', true)
  } catch (e) {
    log('[定位源] 设备定位也失败（' + e.message + '）：请手动定位或点「⌖ 定位到当前位置」', 'warn')
  }
}

// ===== WGS84逆地理编码（先转GCJ02再请求高德）=====
function reverseGeocodeWgs84(wgsLat, wgsLng) {
  var gcj = CoordTransform.wgs84ToGcj02(wgsLng, wgsLat)
  var amapKey = AMAP_WEB_KEY
  if (!amapKey) return
  reverseGeocode(gcj.lng, gcj.lat, amapKey).then(function(addr) {
    state.sharedAddress = addr
    var addrInput = document.getElementById('addressText')
    if (addrInput) addrInput.value = addr || ''
    log('[逆地理编码] ' + addr, 'ok')
    updateUI()
  }).catch(function(e) {
    log('[逆地理编码] 失败: ' + e.message, 'warn')
  })
}

// ===== 分辨率标识计算 =====
// 长边 / 1000 取整：0→未知 1→1K 2→2K 4→4K 8→8K 以上→1M
function getResBadge(exif) {
  if (!exif) return null
  var w = exif.imgWidth || 0
  var h = exif.imgHeight || 0
  if (!w && !h) return null
  var longEdge = Math.max(w, h)
  var level = Math.floor(longEdge / 1000)
  if (level <= 0) return null
  var labels = {
    1: { text: '1K', color: '#64748b' },
    2: { text: '2K', color: '#3b82f6' },
    3: { text: '3K', color: '#8b5cf6' },
    4: { text: '4K', color: '#10b981' },
    5: { text: '5K', color: '#10b981' },
    6: { text: '6K', color: '#f59e0b' },
    7: { text: '7K', color: '#f59e0b' },
    8: { text: '8K', color: '#ef4444' },
  }
  if (level >= 9) return { text: '1M', color: '#dc2626' }
  return labels[level] || { text: level + 'K', color: '#64748b' }
}

// ===== dataURL → Blob（释放 base64 字符串内存）=====
function dataUrlToBlob(dataUrl) {
  var parts = dataUrl.split(',')
  var mime = parts[0].match(/:(.*?);/)[1]
  var byteString = atob(parts[1])
  var ab = new ArrayBuffer(byteString.length)
  var ia = new Uint8Array(ab)
  for (var i = 0; i < byteString.length; i++) {
    ia[i] = byteString.charCodeAt(i)
  }
  return new Blob([ab], { type: mime })
}

// ===== Blob → dataURL（临时，用于 piexif EXIF 注入）=====
function blobToDataUrl(blob) {
  return new Promise(function(resolve) {
    var reader = new FileReader()
    reader.onloadend = function() { resolve(reader.result) }
    reader.onerror = function() { resolve(null) }
    reader.readAsDataURL(blob)
  })
}

// ===== 缩放输入图片（仅在原图处理失败时降级使用）=====
function scaleInput(input, maxDim) {
  var w = input.naturalWidth || input.width || 0
  var h = input.naturalHeight || input.height || 0
  if (!w || !h || (w <= maxDim && h <= maxDim)) return input

  var scale = maxDim / Math.max(w, h)
  var sW = Math.round(w * scale)
  var sH = Math.round(h * scale)

  var canvas = document.createElement('canvas')
  canvas.width = sW
  canvas.height = sH
  var ctx = canvas.getContext('2d')
  ctx.drawImage(input, 0, 0, sW, sH)

  // 释放 ImageBitmap
  if (typeof input.close === 'function') input.close()

  return canvas
}

// ===== 更新 UI =====
function updateUI() {
  var grid = document.getElementById('photoGrid')
  var downloadBtn = document.getElementById('downloadBtn')

  var gpsCount = 0, noGpsCount = 0, doneCount = 0
  state.files.forEach(function(f) {
    var key = f.name + '_' + f.size
    var exif = state.exifData.get(key)
    if (exif && exif.gps) gpsCount++
    else noGpsCount++
    if (state.processed.has(key)) doneCount++
  })

  document.getElementById('statTotal').textContent = state.files.length
  document.getElementById('statGps').textContent = gpsCount
  document.getElementById('statNoGps').textContent = noGpsCount
  document.getElementById('statDone').textContent = doneCount

  // 先脱离加号格，避免下面的清空操作把它销毁；finally 中始终重新追加到末尾
  var addCell = document.getElementById('addCell')
  if (addCell && addCell.parentNode) addCell.parentNode.removeChild(addCell)

  try {
    if (state.files.length === 0) {
      grid.innerHTML = ''
      downloadBtn.disabled = true
      return
    }

    // 释放上一次渲染的缩略图 URL，避免内存泄漏
    var oldItems = grid.querySelectorAll('.photo-item')
    oldItems.forEach(function (oldItem) {
      if (oldItem._thumbUrl) {
        try { URL.revokeObjectURL(oldItem._thumbUrl) } catch (e) {}
      }
    })
    grid.innerHTML = ''
    state.files.forEach(function(file, idx) {
      var key = file.name + '_' + file.size
      var exif = state.exifData.get(key)
      var isProcessed = state.processed.has(key)

      var item = document.createElement('div')
      item.className = 'photo-item'
      item.dataset.idx = idx
      if (state.selectMode) item.className += ' select-mode'
      if (idx === state.selectedIdx) item.className += ' selected'

      // 缩略图 URL：处理完后释放，避免内存泄漏
      var thumbUrl = URL.createObjectURL(file)
      // 将 thumbUrl 存储在 item 上，方便清理时释放
      item._thumbUrl = thumbUrl

      // 左上角艺术角标：GPS 状态 + 分辨率
      var cornerHtml = ''
      if (isProcessed) {
        cornerHtml += '<span class="chip chip-done">✓ 已处理</span>'
      } else if (exif && exif.gps) {
        cornerHtml += '<span class="chip chip-gps">◉ GPS</span>'
      } else {
        cornerHtml += '<span class="chip chip-nogps">⚠ 无GPS</span>'
      }
      var resBadge = getResBadge(exif)
      if (resBadge) {
        cornerHtml += '<span class="chip chip-res">' + resBadge.text + '</span>'
        cornerHtml += '<span class="res-art">' + resBadge.text + '</span>'
      }
      var cornerDiv = '<div class="corner">' + cornerHtml + '</div>'

      // 选中照片的旋转渐变圆角矩形环（父级圆角遮罩 + 内部旋转渐变）
      var selFrame = (idx === state.selectedIdx)
        ? '<div class="sel-ring"><div class="sel-ring-spin"></div></div>'
        : ''

      item.innerHTML = '<img src="' + thumbUrl + '" loading="lazy" alt="' + file.name + '">'
        + cornerDiv + selFrame

      // 删除按钮（右上角）—— 用文件对象做唯一标识，避免索引在删除后错位
      var deleteBtn = document.createElement('button')
      deleteBtn.className = 'btn-delete'
      deleteBtn.textContent = '×'
      deleteBtn.title = '删除此照片'
      deleteBtn.addEventListener('pointerdown', function(e) {
        e.preventDefault()
        e.stopPropagation()
        var currentIdx = state.files.indexOf(file)
        if (currentIdx >= 0) removePhoto(currentIdx)
      })
      deleteBtn.addEventListener('click', function(e) {
        e.preventDefault()
        e.stopPropagation()
        var currentIdx = state.files.indexOf(file)
        if (currentIdx >= 0) removePhoto(currentIdx)
      })
      item.appendChild(deleteBtn)
      if (state.selectMode) {
        item.addEventListener('click', function() { selectPhotoForInfo(idx) })
      } else {
        item.addEventListener('click', function() { showPreview(file, exif, isProcessed) })
      }
      grid.appendChild(item)
    })
  } finally {
    // 无论渲染是否异常，加号格始终回到网格末尾
    if (addCell) grid.appendChild(addCell)
  }
}

// ===== 仅同步选中态（不重建网格 / 不重载缩略图，避免闪烁）=====
// 仅切换每张照片的 .selected 类与 .sel-ring 旋转环元素，复用已渲染的 <img> 与 blob URL。
// 用于「在照片列表中切换选中」场景，替代整网格重建（updateUI），从根本上消除缩略图重载闪烁。
function syncSelection() {
  var grid = document.getElementById('photoGrid')
  if (!grid) return
  var items = grid.querySelectorAll('.photo-item')
  items.forEach(function (item) {
    var idx = parseInt(item.dataset.idx, 10)
    if (isNaN(idx)) return
    var selected = (idx === state.selectedIdx)
    if (selected) {
      item.classList.add('selected')
      if (!item.querySelector('.sel-ring')) {
        var ring = document.createElement('div')
        ring.className = 'sel-ring'
        var spin = document.createElement('div')
        spin.className = 'sel-ring-spin'
        ring.appendChild(spin)
        item.appendChild(ring)
      }
    } else {
      item.classList.remove('selected')
      var existing = item.querySelector('.sel-ring')
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing)
    }
  })
}

// ===== 退出选择模式（不重建网格，保持照片静止）=====
// 仅移除每个 item 的 .select-mode 类、改回预览点击处理、并移除除「当前选中项」外的旋转环。
// 复用已渲染的 <img> 与 blob URL，不做整网格重建，避免退出选择模式时照片闪烁/位移。
function exitSelectMode() {
  var grid = document.getElementById('photoGrid')
  if (!grid) return
  var items = grid.querySelectorAll('.photo-item')
  items.forEach(function (item) {
    var idx = parseInt(item.dataset.idx, 10)
    if (isNaN(idx)) return
    item.classList.remove('select-mode')
    item.onclick = function () {
      var key = state.files[idx].name + '_' + state.files[idx].size
      showPreview(state.files[idx], state.exifData.get(key), state.processed.has(key))
    }
    // 仅保留当前选中项的旋转环，其余移除
    var ring = item.querySelector('.sel-ring')
    if (ring && idx !== state.selectedIdx && ring.parentNode) ring.parentNode.removeChild(ring)
  })
}

// ===== 删除照片 =====
function removePhoto(idx) {
  if (idx < 0 || idx >= state.files.length) return
  var key = state.files[idx].name + '_' + state.files[idx].size
  state.exifData.delete(key)
  var processedObj = state.processed.get(key)
  if (processedObj && processedObj.blobUrl) URL.revokeObjectURL(processedObj.blobUrl)
  state.processed.delete(key)
  state.files.splice(idx, 1)
  if (state.selectedIdx === idx) state.selectedIdx = -1
  if (state.selectedIdx > idx) state.selectedIdx--
  log('[删除照片] 已删除第 ' + (idx + 1) + ' 张', 'ok')
  updateUI()
}

// ===== 预览 =====
function showPreview(file, exif, isProcessed) {
  var key = file.name + '_' + file.size
  var modal = document.getElementById('previewModal')
  var img = document.getElementById('previewImg')

  if (isProcessed) {
    var processedObj = state.processed.get(key)
    img.src = processedObj ? processedObj.blobUrl : URL.createObjectURL(file)
  } else {
    img.src = URL.createObjectURL(file)
  }

  modal.classList.add('active')
}

function closePreview() {
  document.getElementById('previewModal').classList.remove('active')
}

document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    closePreview()
    if (state.selectMode) {
      state.selectMode = false
      updateUI()
    }
  }
})

// ===== 加载照片信息（统一水印） =====
async function loadPhotoInfo() {
  if (state.files.length === 0) {
    showToast('请先添加照片')
    return
  }

  // 切换选择模式
  state.selectMode = !state.selectMode
  if (state.selectMode) {
    state.selectedIdx = -1
    showToast('请在照片列表中点选一张照片')
  }
  updateUI()
}

async function selectPhotoForInfo(idx) {
  var file = state.files[idx]
  var key = file.name + '_' + file.size
  var exifResult = state.exifData.get(key)

  // 标记选中（仅切换选中态，不重建网格，避免缩略图闪烁）
  state.selectedIdx = idx
  syncSelection()

  log('[加载照片信息] 选择: ' + file.name, 'ok')

  var gps = exifResult && exifResult.gps ? exifResult.gps : null
  if (gps && gps.lat && gps.lng) {
    // 手动选了带 GPS 的照片：以它作为定位源，统一走 applyLocationSource
    await applyLocationSource(gps.lng, gps.lat, '照片「' + file.name + '」', false)
  } else {
    // 手动选的照片无 GPS：沿用自动选取流程（首张有 GPS → 设备当前位置）
    log('[加载照片信息] 该照片无 GPS，改用自动定位源', 'warn')
    await autoPickLocationSource()
  }

  // 自动填充拍摄日期（仅从被选照片取，不覆盖手动填写值）
  if (!document.getElementById('dateText').value.trim() && exifResult && exifResult.date) {
    document.getElementById('dateText').value = formatExifDate(exifResult.date)
  }

  // 退出选择模式（不重建网格，照片保持静止）
  state.selectMode = false
  exitSelectMode()
  syncSelection()

  showToast('照片信息已加载，请确认水印配置')
}

/**
 * 应用定位源并加载当前视野的水印地图图（统一入口）。
 * @param {boolean} moveMap 是否把交互地图移动到该坐标（自动选取为 true，地图拖动回调为 false）
 */
async function applyLocationSource(wgsLng, wgsLat, label, moveMap) {
  state.sharedWgsLng = wgsLng
  state.sharedWgsLat = wgsLat
  var gcj = CoordTransform.wgs84ToGcj02(wgsLng, wgsLat)
  state.sharedGcjLng = gcj.lng
  state.sharedGcjLat = gcj.lat
  state.sharedAddress = null
  document.getElementById('coordsText').value = gcj.lng.toFixed(6) + 'E, ' + gcj.lat.toFixed(6) + 'N'
  log('[定位源] ' + label + ' → GCJ02(' + gcj.lng.toFixed(6) + ',' + gcj.lat.toFixed(6) + ')', 'ok')

  if (AMAP_WEB_KEY) {
    try {
      var addr = await reverseGeocode(gcj.lng, gcj.lat, AMAP_WEB_KEY)
      state.sharedAddress = addr
      document.getElementById('addressText').value = addr || ''
      log('[定位源] 地址: ' + addr, 'ok')
    } catch (e) { log('[定位源] 逆地理编码失败: ' + e.message, 'warn') }
  }

  if (moveMap) syncMapToSource(true)
  updateUI()
}


// ================================================================
// 交互地图（Leaflet + 高德瓦片）—— 与安卓端实时 MapView 行为一致
//   · 瓦片用高德 GCJ02 瓦片（webrd0{1-4}.is.autonavi.com），无需 JS API Key；
//   · Leaflet 以 GCJ02 经纬度定位（瓦片本身已含偏移），故 setView 直接用 sharedGcj；
//   · 拖动/缩放后取「地图视野中心」反算 WGS84 → 更新定位源/地址/坐标框，并重新
//     截取当前视野的水印地图图（高德静态图 API，CORS 干净可导出）。
// ================================================================

/** 初始化交互地图（页面加载时调用一次） */
function initInteractiveMap() {
  if (state.mapReady) return
  var box = document.getElementById('mapContainer')
  if (!box || typeof L === 'undefined') {
    log('[地图] Leaflet 未就绪，交互地图不可用', 'warn')
    return
  }
  try {
    var initialZoom = state._savedMapZoom && state._savedMapZoom >= 3 && state._savedMapZoom <= 18
      ? state._savedMapZoom : 15
    var map = L.map(box, {
      center: [28.0037, 120.6985],   // 默认温州（定位源就绪后会被覆盖）
      zoom: initialZoom,
      zoomControl: false,   // 隐藏 +/- 按钮，保留拖拽与双指/滚轮缩放
      attributionControl: false,
      preferCanvas: false
    })
    // 高德矢量瓦片（GCJ02，CORS 干净）
    L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}', {
      subdomains: ['1', '2', '3', '4'],
      maxZoom: 18, minZoom: 3,
      tileSize: 256
    }).addTo(map)

    // 定位源标记（十字光标旁的小圆点，与安卓端中央红色光标呼应）
    state.mapMarker = L.marker([28.0037, 120.6985], {
      icon: L.divIcon({
        className: 'wm-src-marker',
        html: '<div style="width:12px;height:12px;background:#10b981;border:2px solid #fff;border-radius:50%;box-shadow:0 1px 4px rgba(0,0,0,.4)"></div>',
        iconSize: [12, 12], iconAnchor: [6, 6]
      })
    }).addTo(map)

    // 中心十字光标（DOM 覆盖层）
    var cross = document.createElement('div')
    cross.className = 'wm-crosshair'
    box.appendChild(cross)

    // 拖动/缩放结束 → 防抖同步定位源（地址 + 水印图）
    var onViewChanged = function() {
      if (state._mapProgrammatic) { state._mapProgrammatic = false; return }
      clearTimeout(state.mapSyncTimer)
      state.mapSyncTimer = setTimeout(syncMapViewToSource, 700)
    }
    map.on('moveend', onViewChanged)
    map.on('zoomend', onViewChanged)

    state.map = map
    state.mapReady = true
    log('[地图] 交互地图已初始化（高德瓦片，可拖动缩放）', 'ok')

    // 若已有定位源，立即移动到该点
    if (state.sharedGcjLng && state.sharedGcjLat) syncMapToSource(false)
  } catch (e) {
    log('[地图] 初始化失败: ' + e.message, 'err')
  }
}

/** 把交互地图移动到当前定位源（GCJ02），并重新生成水印地图图 */
function syncMapToSource(fitZoom) {
  if (!state.mapReady || !state.map) return
  if (!state.sharedGcjLng || !state.sharedGcjLat) return
  var target = [state.sharedGcjLat, state.sharedGcjLng]
  state._mapProgrammatic = true
  if (fitZoom) {
    state.map.setView(target, state.map.getZoom(), { animate: false })
  } else {
    state.map.setView(target, state.map.getZoom(), { animate: false })
  }
  if (state.mapMarker) state.mapMarker.setLatLng(target)
  // 程序化 setView 会触发 moveend/zoomend，上面的防抖由 _mapProgrammatic 吞掉；
  // 这里主动刷新一次水印地图图
  refreshWatermarkMapImage()
}

/** 交互地图视野变化后：以中心点为定位源，反算 WGS84，同步坐标框/地址/水印图 */
async function syncMapViewToSource() {
  if (!state.mapReady || !state.map) return
  var c = state.map.getCenter()
  var gcjLng = c.lng, gcjLat = c.lat
  var wgs = CoordTransform.gcj02ToWgs84(gcjLng, gcjLat)
  state.sharedGcjLng = gcjLng
  state.sharedGcjLat = gcjLat
  state.sharedWgsLng = wgs.lng
  state.sharedWgsLat = wgs.lat
  document.getElementById('coordsText').value = gcjLng.toFixed(6) + 'E, ' + gcjLat.toFixed(6) + 'N'
  log('[地图] 视野中心变更 → GCJ02(' + gcjLng.toFixed(6) + ',' + gcjLat.toFixed(6) + ')', 'info')

  // 地址防抖同步（与安卓端 scheduleAddressSync 一致）
  if (AMAP_WEB_KEY) {
    try {
      var addr = await reverseGeocode(gcjLng, gcjLat, AMAP_WEB_KEY)
      state.sharedAddress = addr
      document.getElementById('addressText').value = addr || ''
      log('[地图] 逆地理: ' + addr, 'ok')
    } catch (e) { log('[地图] 逆地理失败: ' + e.message, 'warn') }
  }
  refreshWatermarkMapImage()
}

/** 用当前交互地图的「中心 + 缩放」向高德静态图 API 取一张 CORS 干净的图，作为水印嵌入图 */
async function refreshWatermarkMapImage() {
  if (!document.getElementById('showMap') || !document.getElementById('showMap').checked) return
  if (!AMAP_WEB_KEY || !state.sharedGcjLng || !state.sharedGcjLat) return
  var zoom = state.mapReady && state.map ? state.map.getZoom() : (state._savedMapZoom || 15)
  var cacheKey = state.sharedGcjLng.toFixed(4) + ',' + state.sharedGcjLat.toFixed(4) + '@' + zoom
  if (state.mapCache.has(cacheKey)) {
    state.sharedMapImg = state.mapCache.get(cacheKey)
    log('[地图] 水印取图: 使用缓存 (zoom=' + zoom + ')', 'ok')
    return
  }
  try {
    var img = await Watermark.loadMapImage(state.sharedGcjLng, state.sharedGcjLat, AMAP_WEB_KEY, 350, zoom)
    if (img) {
      state.sharedMapImg = img
      state.mapCache.set(cacheKey, img)
      log('[地图] 水印取图成功: 当前视野 GCJ02(' + state.sharedGcjLng.toFixed(6) + ',' + state.sharedGcjLat.toFixed(6) + ') zoom=' + zoom, 'ok')
    } else {
      log('[地图] 水印取图失败', 'warn')
    }
  } catch (e) { log('[地图] 水印取图失败: ' + e.message, 'warn') }
}

/** 「回到定位源」：把地图移回当前定位源坐标 */
function resetMapToSource() {
  if (!state.mapReady || !state.map) { showToast('地图尚未就绪'); return }
  if (!state.sharedGcjLng || !state.sharedGcjLat) { showToast('尚无定位源'); return }
  syncMapToSource(true)
  showToast('已回到定位源')
}

/** 手动定位到当前位置：取设备位置 → 设为定位源（统一入口） */
async function getCurrentLocation() {
  var info = document.getElementById('locationInfo')
  if (info) info.textContent = '⏳ 获取中...'

  try {
    var pos = await new Promise(function(resolve, reject) {
      if (!navigator.geolocation) { reject(new Error('浏览器不支持定位')); return }
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: true, timeout: 15000, maximumAge: 0
      })
    })

    var wgsLng = pos.coords.longitude
    var wgsLat = pos.coords.latitude
    state.currentLocation = { wgsLng: wgsLng, wgsLat: wgsLat }

    await applyLocationSource(wgsLng, wgsLat, '设备当前位置', true)
    if (info) info.innerHTML = '✅ 已用设备当前位置: ' + (state.sharedAddress || '') +
      '<br>GCJ02: ' + state.sharedGcjLng.toFixed(6) + ', ' + state.sharedGcjLat.toFixed(6)
    showToast('定位成功')
    log('[定位] 成功 → GCJ02(' + state.sharedGcjLng.toFixed(6) + ',' + state.sharedGcjLat.toFixed(6) + ')', 'ok')
  } catch (e) {
    if (info) info.innerHTML = '❌ 定位失败: ' + e.message
    showToast('定位失败，请检查浏览器定位权限')
    log('[定位] 失败: ' + e.message, 'err')
  }
}

// ===== 逆地理编码（JSONP 绕过 CORS）=====
function reverseGeocode(lng, lat, amapKey) {
  return new Promise(function(resolve, reject) {
    if (!amapKey) { reject(new Error('无高德Key')); return }

    var callbackName = '_amap_regeo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)
    var reqId = Date.now() + '_' + Math.random().toString(36).substring(2, 6)

    var script = document.createElement('script')
    script.src = 'https://restapi.amap.com/v3/geocode/regeo?key=' + amapKey + '&location=' + lng + ',' + lat + '&extensions=base&callback=' + callbackName
    log('[高德] 逆地理编码请求: ' + script.src, 'info')
    if (typeof WMEvent === 'function') WMEvent('amap:regeo-request', { t: Date.now(), reqId: reqId, url: script.src.substring(0, 200) })

    var timer = setTimeout(function() {
      delete window[callbackName]
      if (script.parentNode) script.parentNode.removeChild(script)
      log('[高德] 逆地理编码超时', 'err')
      reject(new Error('逆地理编码超时'))
    }, 10000)

    window[callbackName] = function(data) {
      clearTimeout(timer)
      delete window[callbackName]
      if (script.parentNode) script.parentNode.removeChild(script)
      if (data && data.status === '1' && data.regeocode) {
        log('[高德] 逆地理编码成功 (status=1)', 'ok')
        if (typeof WMEvent === 'function') WMEvent('amap:regeo-response', { t: Date.now(), reqId: reqId, status: '1', address: data.regeocode.formatted_address || '' })
        resolve(data.regeocode.formatted_address || '')
      } else {
        log('[高德] 逆地理编码失败: ' + ((data && data.info) || '未知错误'), 'err')
        if (typeof WMEvent === 'function') WMEvent('amap:regeo-response', { t: Date.now(), reqId: reqId, status: data ? data.status : 'null', info: data ? data.info : 'no data' })
        reject(new Error((data && data.info) || '逆地理编码失败'))
      }
    }

    script.onerror = function() {
      clearTimeout(timer)
      delete window[callbackName]
      if (script.parentNode) script.parentNode.removeChild(script)
      log('[高德] 逆地理编码网络错误', 'err')
      reject(new Error('逆地理编码网络错误'))
    }

    document.head.appendChild(script)
  })
}

// ===== 批量处理（使用统一水印） =====
async function startBatchProcess() {
  if (state.files.length === 0) return
  if (state.processing) return

  state.processing = true
  state.processed.clear()
  state.startTime = Date.now()

  var progressArea = document.getElementById('progressArea')
  var progressFill = document.getElementById('progressFill')
  var progressPercent = document.getElementById('progressPercent')
  var progressText = document.getElementById('progressText')
  var processBtn = document.getElementById('processBtn')
  var logCard = document.getElementById('logCard')
  var logArea = document.getElementById('logArea')

  progressArea.style.display = ''
  logCard.style.display = ''
  // 处理时自动展开日志
  var logBody = document.getElementById('logBody')
  if (logBody) logBody.style.display = ''
  var logToggleTxt = document.querySelector('#logCard .log-toggle-text')
  if (logToggleTxt) logToggleTxt.textContent = '收起 ▲'
  logArea.innerHTML = ''
  processBtn.disabled = true

  var config = getConfig()
  validateBeforeProcess(config)   // 预检：地图/Key/坐标
  var total = state.files.length
  var done = 0
  window.__warnedDownscale = false

  // 使用统一水印数据
  var useSharedGps = (state.sharedGcjLng != null && state.sharedGcjLat != null)
  var address = config.address || state.sharedAddress || ''
  var mapImg = state.sharedMapImg

  log('🚀 开始批量处理，共 ' + total + ' 张照片', 'ok')
  if (typeof WMEvent === 'function') WMEvent('process:start', { total: total, useSharedGps: useSharedGps, hasMap: !!(config.showMap && mapImg) })
  log('  统一水印模式: ' + (useSharedGps ? 'GCJ02(' + state.sharedGcjLng.toFixed(6) + ',' + state.sharedGcjLat.toFixed(6) + ')' : '无GPS'), useSharedGps ? 'ok' : 'warn')
  log('  配置: 项目=' + (config.showProject ? config.projectName || '(空)' : '关') +
      ' | 地址=' + (config.showAddress ? address || '(空)' : '关') +
      ' | 坐标=' + (config.showCoords ? '开' : '关') +
      ' | 备注=' + (config.showRemark ? config.remark || '(空)' : '关') +
      ' | 日期=' + (config.showDate ? '开' : '关') +
      ' | 地图=' + (config.showMap ? (mapImg ? '已加载' : '未加载') : '关'), 'ok')

  for (var idx = 0; idx < state.files.length; idx++) {
    var file = state.files[idx]
    var key = file.name + '_' + file.size
    var fileStart = Date.now()
    // 启动该照片的高精度性能计时（各阶段见 watermark-chunked.js / EXIF 注入）
    if (typeof WMPerf !== 'undefined') WMPerf.start(key)
    try {
      log('[' + (idx + 1) + '/' + total + '] ' + file.name + ' (' + Math.round(file.size / 1024) + 'KB)')

      var exifResult = state.exifData.get(key)
      var orientation = exifResult && exifResult.orientation ? exifResult.orientation : 1

      // 照片级调试记录：开局即写入原图与坐标信息
      var _gpsWgs = (exifResult && exifResult.gps) ? { lat: +exifResult.gps.lat.toFixed(6), lng: +exifResult.gps.lng.toFixed(6) } : null
      var _gpsGcj = (exifResult && exifResult.gps) ? (function () { try { var g = CoordTransform.wgs84ToGcj02(exifResult.gps.lng, exifResult.gps.lat); return { lat: +g.lat.toFixed(6), lng: +g.lng.toFixed(6) } } catch (e) { return null } })() : null
      if (typeof WMPhoto === 'function') {
        WMPhoto(key, {
          fileName: file.name, originalSizeKB: Math.round(file.size / 1024), type: file.type,
          hasGps: !!_gpsWgs, gpsWgs84: _gpsWgs, gpsGcj02: _gpsGcj,
          exifDate: exifResult ? exifResult.date : null, orientation: orientation, startTime: fileStart
        })
      }
      if (typeof WMEvent === 'function') WMEvent('photo:start', { fileName: file.name, key: key, idx: idx })

      // 日期：手动输入优先，否则从EXIF获取
      var autoDate = exifResult && exifResult.date
        ? formatExifDate(exifResult.date)
        : formatDate(new Date(file.lastModified))
      if (idx === 0 && !document.getElementById('dateText').value.trim()) {
        document.getElementById('dateText').value = autoDate
      }
      var dateStr = config.dateText || autoDate

      // 坐标字符串
      var coordStr = config.coordsText || ''

      var wmConfig = {
        projectName: config.showProject ? config.projectName : '',
        address: config.showAddress ? address : '',
        remark: config.showRemark ? config.remark : '',
        dateStr: config.showDate ? dateStr : '',
        coordStr: config.showCoords ? coordStr : '',
        showProject: config.showProject,
        showAddress: config.showAddress,
        showCoords: config.showCoords,
        showRemark: config.showRemark,
        showDate: config.showDate,
        showMap: config.showMap,
        mapImg: mapImg,
        orientation: orientation
      }

      // ===== 分块方案优先（低内存），传统Canvas方案降级 =====
      // 分块方案：只画800px信息栏Canvas + jpeg-js像素操作，无需整张图进Canvas
      // 传统方案：整张图+信息栏进Canvas，大图容易超Canvas内存限制

      var watermarkedBlob = null
      var usedChunked = false

      // 方案1: 分块方案（优先，低内存）
      if (typeof WatermarkChunked !== 'undefined' && typeof jpeg !== 'undefined') {
        try {
          var arrayBuffer = await file.arrayBuffer()
          if (typeof WMPerf !== 'undefined') WMPerf.stage(key, 'read-arrayBuffer', { bytes: arrayBuffer.byteLength })
          watermarkedBlob = await WatermarkChunked.addWatermarkChunked(arrayBuffer, wmConfig, null, key)
          arrayBuffer = null  // 释放原始字节
          if (watermarkedBlob) {
            usedChunked = true
            log('  ├─ 分块方案成功（分辨率保持原图，零降采样）', 'ok')
            if (typeof WMPhoto === 'function') WMPhoto(key, { usedChunked: true, fallback: false })
            checkDownscaleWarn(key)
          }
        } catch (chunkErr) {
          log('  ⚠️ 分块方案失败: ' + chunkErr.message + '，尝试Canvas方案', 'warn')
          if (typeof WMEvent === 'function') WMEvent('photo:chunked-failed', { key: key, error: chunkErr.message })
          watermarkedBlob = null
        }
      }

      // 方案2: 分块方案强制缩放降级（仍走原生 Canvas toBlob，避免文件暴涨/画质有损）
      // 仅在方案1返回 null/抛错时触发（极少数超大/异常图片）
      if (!watermarkedBlob) {
        try {
          var fbBuf = await file.arrayBuffer()
          if (typeof WMPerf !== 'undefined') WMPerf.stage(key, 'read-arrayBuffer-fb', { bytes: fbBuf.byteLength })
          var fallbackScales = [0.5, 0.4, 0.25, 0.12]
          var fbOk = false
          for (var fi = 0; fi < fallbackScales.length; fi++) {
            log('  ⚠️ 原尺寸处理失败，尝试缩放至 ' + Math.round(fallbackScales[fi] * 100) + '% 重试...', 'warn')
            if (typeof WMPhotoStep === 'function') WMPhotoStep(key, 'fallback-forceScale', { scale: fallbackScales[fi] })
            try {
              var fbBlob = await WatermarkChunked.addWatermarkChunked(fbBuf, wmConfig, fallbackScales[fi], key)
              if (fbBlob && fbBlob.size >= 100) {
                watermarkedBlob = fbBlob
                fbOk = true
                log('  ✅ 缩放 ' + Math.round(fallbackScales[fi] * 100) + '% 成功，输出 ' + Math.round(fbBlob.size / 1024) + 'KB', 'ok')
                checkDownscaleWarn(key)
                break
              }
            } catch (fbErr) {
              log('  ⚠️ 缩放 ' + Math.round(fallbackScales[fi] * 100) + '% 失败: ' + fbErr.message, 'warn')
            }
          }
          fbBuf = null
          if (!fbOk) {
            throw new Error('分块方案和缩放降级均失败（内存不足）')
          }
          if (typeof WMPhoto === 'function') WMPhoto(key, { usedChunked: true, fallback: true })
        } catch (fbReadErr) {
          throw new Error('降级重试失败: ' + fbReadErr.message)
        }
      }

      // ===== EXIF 注入 =====
      // piexif 只接受 dataURL，需要临时将 Blob 转为 dataURL
      // 处理完立即释放 dataURL 引用，避免占用 JS 堆
      var exifObj = exifResult && exifResult.exifObj ? exifResult.exifObj : null
      var needExif = (useSharedGps || (exifObj && orientation !== 1))

      // 大图保护：单张输出超过阈值时跳过 EXIF 重编码
      // 避免 Blob→dataURL（base64）生成数十 MB 字符串导致卡顿/内存溢出
      // 此时 GPS 坐标已显示在水印栏中，不影响查看
      if (needExif && watermarkedBlob.size > 16 * 1024 * 1024) {
        log('  ├─ 大图(>16MB)跳过EXIF重编码，避免卡顿/内存溢出（GPS已显示在水印栏）', 'warn')
        if (typeof WMPhoto === 'function') WMPhoto(key, { exifSkippedLarge: true, exifInjected: false })
        needExif = false
      } else if (needExif) {
        if (typeof WMPhoto === 'function') WMPhoto(key, { exifInjected: true, exifSource: useSharedGps ? 'sharedGps' : 'orientation' })
      }

      var resultBlob = watermarkedBlob

      if (needExif) {
        // Blob → dataURL（临时，仅用于 piexif）
        // ⚠️ 此步是 base64 编码超大 Blob，CPU 密集，是大图卡顿/发热主因之一
        var tempDataUrl = await blobToDataUrl(watermarkedBlob)
        watermarkedBlob = null  // 释放 Blob 引用
        if (typeof WMPerf !== 'undefined') WMPerf.stage(key, 'exif-blobToDataUrl', { inBytes: tempDataUrl ? tempDataUrl.length : 0 })

        var finalDataUrl = tempDataUrl

        if (useSharedGps) {
          exifObj = ExifUtils.injectGps(exifObj, state.sharedWgsLng, state.sharedWgsLat)
          finalDataUrl = ExifUtils.insertExif(tempDataUrl, exifObj)
        } else if (exifObj && orientation !== 1) {
          var orientTag = (piexif.ImageIFD && piexif.ImageIFD.Orientation) || 274
          if (!exifObj['0th']) exifObj['0th'] = {}
          exifObj['0th'][orientTag] = 1
          finalDataUrl = ExifUtils.insertExif(tempDataUrl, exifObj)
        }
        tempDataUrl = null  // 释放原始 dataURL
        if (typeof WMPerf !== 'undefined') WMPerf.stage(key, 'exif-insert', { outBytes: finalDataUrl ? finalDataUrl.length : 0 })

        // 校验最终 dataURL 有效性（防止 insertExif 损坏数据）
        if (!finalDataUrl || finalDataUrl.length < 100 || finalDataUrl === 'data:,') {
          log('  ⚠️ EXIF插入后数据异常，使用原始水印数据', 'warn')
        } else {
          // dataURL → Blob 存储（base64 解码，同样 CPU 密集）
          resultBlob = dataUrlToBlob(finalDataUrl)
          if (typeof WMPerf !== 'undefined') WMPerf.stage(key, 'exif-dataUrlToBlob', { inBytes: finalDataUrl.length })
        }
        finalDataUrl = null  // 释放 dataURL 引用
      }

      // ===== 校验 resultBlob 有效性，防止存入 0KB 或 null =====
      if (!validateBlob(resultBlob, '水印结果')) {
        throw new Error('水印结果为无效Blob（大小=' + (resultBlob ? resultBlob.size : 'null') + 'B）')
      }

      var resultBlobUrl = URL.createObjectURL(resultBlob)
      state.processed.set(key, { blob: resultBlob, blobUrl: resultBlobUrl, name: file.name })

      var dur = Date.now() - fileStart
      log('  ✅ 完成 (' + dur + 'ms) 大小=' + Math.round(resultBlob.size / 1024) + 'KB', 'ok')
      if (typeof WMPhoto === 'function') WMPhoto(key, { outputSizeKB: Math.round(resultBlob.size / 1024), outputRatio: +(resultBlob.size / file.size * 100).toFixed(0), durationMs: dur, error: null, processed: true })
      if (typeof WMEvent === 'function') WMEvent('photo:success', { fileName: file.name, key: key, outputSizeKB: Math.round(resultBlob.size / 1024), durationMs: dur })

    } catch (e) {
      log('  ❌ 失败: ' + e.message, 'err')
      console.error('[处理失败] ' + file.name, e)
      if (typeof WMPhoto === 'function') WMPhoto(key, { error: e.message, durationMs: Date.now() - fileStart, processed: false })
      if (typeof WMEvent === 'function') WMEvent('photo:fail', { fileName: file.name, key: key, error: e.message })
    }

    // ===== 性能汇总：结束高精度计时，写入照片记录并实时打印各阶段耗时 =====
    var perf = (typeof WMPerf !== 'undefined') ? WMPerf.end(key) : null
    if (perf) {
      if (typeof WMPhoto === 'function') WMPhoto(key, { perf: perf, perfTotalMs: perf.totalMs, heapPeakMB: perf.heapPeakMB })
      // 实时打印：一眼看出是哪一段（解码/编码/EXIF base64）拖慢、发热
      var stageStr = perf.stages.map(function (s) { return s.name + '=' + s.ms + 'ms' }).join('  ')
      log('  ⏱ 总 ' + perf.totalMs + 'ms | ' + stageStr, 'info')
    }

    // 释放 canvas 内存，防止批量处理时内存累积
    var wmCanvas = document.getElementById('watermarkCanvas')
    if (wmCanvas) {
      var wmCtx = wmCanvas.getContext('2d')
      wmCtx.clearRect(0, 0, wmCanvas.width, wmCanvas.height)
      wmCanvas.width = 1
      wmCanvas.height = 1
    }

    // 主动触发 GC（安卓 WebView 内存回收效率较低，需主动让出主线程）
    // 内存超过阈值时增加等待时间，避免连续处理导致 OOM
    var gcWaitMs = 80
    if (typeof performance !== 'undefined' && performance.memory) {
      var usedMB = performance.memory.usedJSHeapSize / 1048576
      if (usedMB > MEM_LIMIT_MB) gcWaitMs = 500
      if (usedMB > MEM_LIMIT_MB * 1.5) gcWaitMs = 1500
      if (usedMB > MEM_LIMIT_MB * 2) {
        log('[内存监控] JS堆 ' + Math.round(usedMB) + 'MB 严重超限，强制GC等待', 'warn')
        gcWaitMs = 3000
      }
    }

    // 短暂让出主线程，允许GC回收内存
    if (idx < state.files.length - 1) {
      await new Promise(function(r) { setTimeout(r, gcWaitMs) })
    }

    done++
    var pct = Math.round(done / total * 100)
    progressFill.style.width = pct + '%'
    if (progressPercent) progressPercent.textContent = pct + '%'
    progressText.textContent = done + ' / ' + total + ' 已处理'
  }

  var totalCost = Date.now() - state.startTime
  log('---')
  log('全部完成！' + state.processed.size + '/' + total + ' 张成功，耗时 ' + (totalCost / 1000).toFixed(1) + 's', 'ok')
  if (typeof WMEvent === 'function') WMEvent('process:end', { success: state.processed.size, total: total, totalCostMs: totalCost })
  progressText.textContent = '完成！' + state.processed.size + '/' + total + ' 张'
  if (progressPercent) progressPercent.textContent = '100%'
  var pl = document.getElementById('perfLive')
  if (pl) pl.textContent = '处理完成，共 ' + totalCost / 1000 + 's'

  state.processing = false
  processBtn.disabled = false
  document.getElementById('downloadBtn').disabled = state.processed.size === 0
  document.getElementById('albumBtn').disabled = state.processed.size === 0

  updateUI()
  showToast('处理完成！' + state.processed.size + ' 张照片已加水印')
}

// ===== 批量处理前预检 =====
function validateBeforeProcess(config) {
  var warnings = []

  // 检查地图：若开启地图但地图未加载成功，警告但允许继续
  if (config.showMap) {
    if (!state.sharedMapImg) {
      warnings.push('⚠️ 已开启地图，但地图图片未加载成功，水印将显示"地图不可用"占位符。')
    }
  }

  // 检查高德Key：若需要逆地理编码但没有Key
  if (config.showAddress && !config.amapKey) {
    warnings.push('⚠️ 已开启地址显示，但未填写高德Key，地址将为空。')
  }

  // 检查坐标：统一模式但没有坐标
  if (config.showCoords && !config.coordsText) {
    warnings.push('⚠️ 已开启坐标显示，但未填写坐标，坐标将显示为空。')
  }

  if (warnings.length > 0) {
    log('---')
    warnings.forEach(function(w) { log(w, 'warn') })
  }
  return warnings
}

// ===== 生成压缩包 =====
async function downloadAll() {
  if (state.processed.size === 0) { showToast('请先添加照片并添加水印'); return }

  // 先校验所有已处理照片的 Blob 有效性
  var invalidKeys = []
  state.processed.forEach(function(obj, key) {
    if (!validateBlob(obj && obj.blob, '下载-' + key)) invalidKeys.push(key)
  })
  if (invalidKeys.length > 0) {
    showToast('存在 ' + invalidKeys.length + ' 张无效照片，请重新添加水印')
    log('[下载] 发现 ' + invalidKeys.length + ' 张无效照片，已阻止打包', 'err')
    return
  }

  var downloadBtn = document.getElementById('downloadBtn')
  downloadBtn.disabled = true
  downloadBtn.textContent = '⏳ 打包中...'

  try {
    var zip = new JSZip()
    var folder = zip.folder('watermarked')

    state.processed.forEach(function(obj, key) {
      if (!validateBlob(obj && obj.blob, '下载-' + key)) return
      var fileName = outputFileName(obj.name)
      folder.file(fileName, obj.blob, { binary: true })
    })

    log('[下载] 开始打包 ' + state.processed.size + ' 张照片...', 'ok')
    var blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' })

    // 文件名：拍摄日期_项目名称_备注，空则跳过，全空则用当前日期时间
    var parts = []
    var shootingDate = document.getElementById('dateText').value.trim().replace(/-/g, '')
    var projName = document.getElementById('projectName').value.trim()
    var remarkVal = document.getElementById('remarkText').value.trim()
    if (shootingDate) parts.push(shootingDate)
    if (projName) parts.push(projName)
    if (remarkVal) parts.push(remarkVal)
    var zipName = parts.length > 0 ? parts.join('_') : formatDateCompact(new Date())
    saveAs(blob, zipName + '.zip')

    log('[下载] 打包完成，开始下载', 'ok')
    showToast('下载成功！')
  } catch (e) {
    log('[下载] 失败: ' + e.message, 'err')
    showToast('下载失败: ' + e.message)
  }

  downloadBtn.disabled = false
  downloadBtn.textContent = '生成压缩包'
}

// ===== 资源释放与内存管理 =====
// 主动释放所有可回收资源（Bitmap/Canvas/Blob URL/MapCache）
function cleanupAllResources() {
  try {
    // 释放处理结果的 Blob URL
    state.processed.forEach(function (obj) {
      if (obj && obj.blobUrl) {
        try { URL.revokeObjectURL(obj.blobUrl) } catch (e) {}
      }
    })
    // 释放地图缓存中的 Image 对象引用
    state.mapCache.clear()
    // 重置 watermarkCanvas
    var wmCanvas = document.getElementById('watermarkCanvas')
    if (wmCanvas) {
      var wmCtx = wmCanvas.getContext('2d')
      wmCtx.clearRect(0, 0, wmCanvas.width, wmCanvas.height)
      wmCanvas.width = 1
      wmCanvas.height = 1
    }
    if (typeof WMEvent === 'function') WMEvent('cleanup:resources', { t: Date.now() })
  } catch (e) {
    console.error('[cleanup] 释放资源失败:', e)
  }
}

// 等待 GC 回收内存（处理大图后的主动让出）
// 返回 Promise，resolve 时表示已等待完成
function waitForGC(reason) {
  return new Promise(function (resolve) {
    var waitMs = 100
    // 如果内存压力大，等待更久
    if (typeof performance !== 'undefined' && performance.memory) {
      var usedMB = performance.memory.usedJSHeapSize / 1048576
      if (usedMB > MEM_LIMIT_MB) waitMs = 500
      if (usedMB > MEM_LIMIT_MB * 1.5) waitMs = 1500
    }
    if (reason) log('[GC] ' + reason + '，等待 ' + waitMs + 'ms', 'info')
    setTimeout(resolve, waitMs)
  })
}

// ===== 清空 =====
function clearAll() {
  if (state.files.length > 0 && !confirm('确定清空所有照片？')) return

  log('[清空] 清除 ' + state.files.length + ' 张照片及所有缓存', 'ok')

  // 释放所有 Blob URL
  state.processed.forEach(function(obj) {
    if (obj && obj.blobUrl) { try { URL.revokeObjectURL(obj.blobUrl) } catch (e) {} }
  })
  // 释放缩略图 URL
  var grid = document.getElementById('photoGrid')
  if (grid) {
    var oldItems = grid.querySelectorAll('.photo-item')
    oldItems.forEach(function (oldItem) {
      if (oldItem._thumbUrl) { try { URL.revokeObjectURL(oldItem._thumbUrl) } catch (e) {} }
    })
  }
  // 释放地图缓存
  state.mapCache.clear()
  state.sharedMapImg = null

  state.files = []
  state.exifData.clear()
  state.processed.clear()
  state.sharedWgsLng = state.sharedWgsLat = null
  state.sharedGcjLng = state.sharedGcjLat = null
  state.sharedAddress = null
  state.selectMode = false
  state.selectedIdx = -1

  // 清除水印地图图（交互地图保留，下次添加照片后自动取定位源）
  state.sharedMapImg = null
  var locInfo = document.getElementById('locationInfo')
  if (locInfo) locInfo.textContent = ''

  document.getElementById('progressArea').style.display = 'none'

  updateUI()
}

// ===== 保存到相册 =====
async function saveToAlbum() {
  if (state.processed.size === 0) return

  var albumBtn = document.getElementById('albumBtn')
  var btnLabel = '保存到相册'
  albumBtn.disabled = true
  albumBtn.textContent = '保存中...'

  try {
    // 先校验所有 Blob 有效性
    var invalidKeys = []
    state.processed.forEach(function(obj, key) {
      if (!validateBlob(obj && obj.blob, '相册-' + key)) invalidKeys.push(key)
    })
    if (invalidKeys.length > 0) {
      showToast('存在 ' + invalidKeys.length + ' 张无效照片，请重新添加水印')
      log('[相册] 发现 ' + invalidKeys.length + ' 张无效照片，已阻止保存', 'err')
      albumBtn.disabled = false
      albumBtn.textContent = btnLabel
      return
    }

    // 手机端：优先 Web Share API（此前正常，保留原样）
    if (canShareToPhotos()) {
      var files = []
      state.processed.forEach(function(obj, key) {
        if (!obj || !obj.blob) return
        files.push(new File([obj.blob], outputFileName(obj.name), { type: 'image/jpeg' }))
      })
      var shareData = { files: files }
      if (navigator.canShare(shareData)) {
        await navigator.share(shareData)
        log('[相册] 已通过系统分享保存。注意：网页版无法自动建"水印相机"相册，请在手机照片App中手动新建并移入', 'ok')
        showToast('已保存到照片')
        albumBtn.disabled = false
        albumBtn.textContent = btnLabel
        return
      }
    }

    // PC 端：弹出目录选择对话框，把每张照片直接写入所选目录（不是 ZIP）
    if (typeof window.showDirectoryPicker === 'function') {
      var dirHandle
      try {
        dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' })
      } catch (e) {
        if (e && e.name === 'AbortError') {
          log('[相册] 用户取消目录选择', 'warn')
        } else {
          log('[相册] 目录选择失败: ' + e.message, 'err')
          showToast('目录选择失败: ' + e.message)
        }
        albumBtn.disabled = false
        albumBtn.textContent = btnLabel
        return
      }
      var saved = 0
      for (var entry of state.processed.entries()) {
        var key = entry[0], obj = entry[1]
        if (!obj || !obj.blob) continue
        var fileName = outputFileName(obj.name)
        try {
          var fileHandle = await dirHandle.getFileHandle(fileName, { create: true })
          var writable = await fileHandle.createWritable()
          await writable.write(obj.blob)
          await writable.close()
          saved++
        } catch (we) {
          log('[相册] 写入 ' + fileName + ' 失败: ' + we.message, 'err')
        }
      }
      log('[相册] 已保存 ' + saved + ' 张到所选目录「' + dirHandle.name + '」', 'ok')
      showToast('已保存 ' + saved + ' 张到「' + dirHandle.name + '」')
      albumBtn.disabled = false
      albumBtn.textContent = btnLabel
      return
    }

    // 兜底：不支持目录选择的浏览器 → 逐张下载（间隔防止拦截）
    log('[相册] 浏览器不支持目录选择，改为逐张下载到默认下载目录', 'warn')
    var entries = []
    state.processed.forEach(function(obj, key) {
      if (!obj || !obj.blob) return
      entries.push({ blobUrl: obj.blobUrl || URL.createObjectURL(obj.blob), fileName: outputFileName(obj.name) })
    })
    for (var i = 0; i < entries.length; i++) {
      var a = document.createElement('a')
      a.href = entries[i].blobUrl
      a.download = entries[i].fileName
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      if (i < entries.length - 1) await new Promise(function(r) { setTimeout(r, 400) })
    }
    log('[相册] 已下载 ' + entries.length + ' 张到下载目录', 'ok')
    showToast('已下载 ' + entries.length + ' 张到下载目录')
  } catch (e) {
    if (e.name !== 'AbortError') {
      log('[相册] 保存失败: ' + e.message, 'err')
      showToast('保存失败: ' + e.message)
    }
  }

  albumBtn.disabled = false
  albumBtn.textContent = btnLabel
}

// ===== 导出调试信息（结构化全记录）=====
// 生成 schemaVersion + environment + summary + photos(含步骤时间线) + events + logs(含t/level/source)
function buildDebugInfo() {
  if (window.WMDebug) window.WMDebug.appVersion = APP_VERSION
  var config = getConfig()
  var now = new Date()
  if (typeof captureEnvironment === 'function') captureEnvironment()  // 导出时刷新环境快照
  var d = window.WMDebug || {}
  var env = d.env || {}

  // photos: 合并 WMDebug.photos（处理埋点）与 state（原始/处理结果）
  var photos = state.files.map(function (f) {
    var key = f.name + '_' + f.size
    var rec = (d.photos && d.photos[key]) ? JSON.parse(JSON.stringify(d.photos[key])) : { key: key }
    var exif = state.exifData.get(key)
    rec.fileName = rec.fileName || f.name
    rec.originalSizeKB = rec.originalSizeKB != null ? rec.originalSizeKB : Math.round(f.size / 1024)
    rec.type = rec.type || f.type
    rec.hasGps = rec.hasGps != null ? rec.hasGps : !!(exif && exif.gps)
    if (rec.gpsWgs84 == null && exif && exif.gps) rec.gpsWgs84 = { lat: +exif.gps.lat.toFixed(6), lng: +exif.gps.lng.toFixed(6) }
    if (rec.exifDate == null && exif) rec.exifDate = exif.date
    rec.processed = state.processed.has(key)
    if (rec.path == null) rec.path = rec.processed ? 'unknown' : 'not-processed'
    if (rec.steps == null) rec.steps = []
    return rec
  })

  var totalOrig = 0, totalOut = 0, failed = 0, gps = 0
  photos.forEach(function (p) {
    if (p.originalSizeKB) totalOrig += p.originalSizeKB
    if (p.outputSizeKB) totalOut += p.outputSizeKB
    if (p.error) failed++
    if (p.hasGps) gps++
  })

  // 性能聚合：跨所有照片汇总各阶段耗时与数据量，定位卡顿/发热主因
  var stageAgg = {}
  var heapPeakAll = null
  var perfPhotoCount = 0
  photos.forEach(function (p) {
    if (!p.perf || !p.perf.stages) return
    perfPhotoCount++
    if (p.perf.heapPeakMB != null) {
      if (heapPeakAll == null || p.perf.heapPeakMB > heapPeakAll) heapPeakAll = p.perf.heapPeakMB
    }
    p.perf.stages.forEach(function (s) {
      var a = stageAgg[s.name] || (stageAgg[s.name] = { name: s.name, totalMs: 0, count: 0, bytesIn: 0, bytesOut: 0 })
      a.totalMs += s.ms
      a.count += 1
      if (s.bytesIn) a.bytesIn += s.bytesIn
      if (s.bytes || s.outBytes) a.bytesOut += (s.bytes || s.outBytes)
    })
  })
  var stageList = Object.keys(stageAgg).map(function (k) {
    var a = stageAgg[k]
    a.avgMs = +(a.totalMs / a.count).toFixed(1)
    return a
  }).sort(function (a, b) { return b.totalMs - a.totalMs })
  var dominant = stageList.length ? stageList[0] : null
  // 已知的高 CPU 发热/卡顿阶段（编码与 base64 转换）
  var HOT = ['decode', 'composite', 'toBlob', 'exif-blobToDataUrl', 'exif-insert', 'exif-dataUrlToBlob', '[jpegjs]encode', '[jpegjs]pixelMerge']
  var hotStages = HOT.filter(function (n) { return stageAgg[n] })
  // 数据量换算（MB）
  stageList.forEach(function (a) {
    if (a.bytesIn) a.bytesInMB = +(a.bytesIn / 1048576).toFixed(1)
    if (a.bytesOut) a.bytesOutMB = +(a.bytesOut / 1048576).toFixed(1)
  })
  var perfSummary = {
    photosWithPerf: perfPhotoCount,
    totalPhotos: photos.length,
    dominantStage: dominant ? { name: dominant.name, totalMs: Math.round(dominant.totalMs), avgMs: dominant.avgMs, count: dominant.count } : null,
    heapPeakMB: heapPeakAll,
    hotStages: hotStages,
    stages: stageList
  }

  return {
    schemaVersion: d.schemaVersion || 3,
    appVersion: d.appVersion || APP_VERSION,
    exportTime: now.toISOString(),
    url: location.href,
    environment: env,
    limits: d.limits || null,
    config: config,
    summary: {
      totalFiles: state.files.length,
      processed: state.processed.size,
      failed: failed,
      gpsFiles: gps,
      noGpsFiles: state.files.length - gps,
      totalOriginalKB: totalOrig,
      totalOutputKB: totalOut,
      avgOutputRatioPct: totalOrig ? Math.round(totalOut / totalOrig * 100) : null
    },
    perfSummary: perfSummary,
    location: {
      hasLocation: !!state.currentLocation,
      locationGcj02: state.currentLocation ? { lng: +state.currentLocation.lng.toFixed(6), lat: +state.currentLocation.lat.toFixed(6) } : null
    },
    photos: photos,
    events: d.events || [],
    logs: (d.entries || []).map(function (e) {
      return { t: new Date(e.t).toISOString(), ts: e.t, level: e.level, source: e.source, msg: e.msg }
    })
  }
}

function exportDebugInfo() {
  var debugInfo = buildDebugInfo()
  var jsonStr = JSON.stringify(debugInfo, null, 2)
  var blob = new Blob([jsonStr], { type: 'application/json' })
  var url = URL.createObjectURL(blob)
  var a = document.createElement('a')
  a.href = url
  a.download = 'watermark-debug-' + formatDateCompact(new Date()) + '.json'
  document.body.appendChild(a)
  a.click()
  setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url) }, 100)
  showToast('调试信息已导出 (' + debugInfo.photos.length + ' 张照片, ' + debugInfo.logs.length + ' 条日志)')
  log('[导出] 调试信息已导出: ' + debugInfo.photos.length + ' 张照片, ' + debugInfo.logs.length + ' 条日志', 'ok')
}

function copyDebugInfo() {
  try {
    var debugInfo = buildDebugInfo()
    var jsonStr = JSON.stringify(debugInfo, null, 2)
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(jsonStr).then(function () {
        showToast('调试信息已复制到剪贴板')
        log('[导出] 调试信息已复制到剪贴板 (' + debugInfo.logs.length + ' 条日志)', 'ok')
      }, function (err) {
        showToast('复制失败，请改用「导出」下载文件')
        log('[导出] 复制到剪贴板失败: ' + (err && err.message), 'warn')
      })
    } else {
      showToast('当前环境不支持复制，请改用「导出」')
    }
  } catch (e) {
    showToast('复制失败: ' + e.message)
    log('[导出] 复制失败: ' + e.message, 'err')
  }
}

// ===== 配置 =====
function getConfig() {
  return {
    projectName: document.getElementById('projectName').value.trim(),
    address: document.getElementById('addressText').value.trim(),
    remark: document.getElementById('remarkText').value.trim(),
    amapKey: AMAP_WEB_KEY,
    showProject: document.getElementById('showProject').checked,
    showAddress: document.getElementById('showAddress').checked,
    showCoords: document.getElementById('showCoords').checked,
    showRemark: document.getElementById('showRemark').checked,
    showDate: document.getElementById('showDate').checked,
    showMap: document.getElementById('showMap').checked,
    mapZoom: state.mapReady && state.map ? state.map.getZoom() : 15,
    coordsText: document.getElementById('coordsText').value.trim(),
    dateText: document.getElementById('dateText').value.trim(),
  }
}

function saveConfig() {
  var config = getConfig()
  localStorage.setItem('watermarkConfig', JSON.stringify(config))
}

function loadSavedConfig() {
  try {
    var saved = JSON.parse(localStorage.getItem('watermarkConfig'))
    if (!saved) return
    if (saved.projectName) document.getElementById('projectName').value = saved.projectName
    // 地址和坐标不恢复，避免前一次数据污染本次
    if (saved.remark) document.getElementById('remarkText').value = saved.remark
    if (saved.showProject !== undefined) document.getElementById('showProject').checked = saved.showProject
    if (saved.showAddress !== undefined) document.getElementById('showAddress').checked = saved.showAddress
    if (saved.showCoords !== undefined) document.getElementById('showCoords').checked = saved.showCoords
    if (saved.showRemark !== undefined) document.getElementById('showRemark').checked = saved.showRemark
    if (saved.showDate !== undefined) document.getElementById('showDate').checked = saved.showDate
    if (saved.showMap !== undefined) document.getElementById('showMap').checked = saved.showMap
    if (saved.mapZoom !== undefined) state._savedMapZoom = saved.mapZoom
    // coordsText 不恢复
    // dateText 不恢复
  } catch (e) {}
}

// 检测某张照片是否被设备编码限制强制降分辨率，仅首次提示一次
function checkDownscaleWarn(key) {
  if (typeof WMDebug === 'undefined' || !WMDebug.photos || !WMDebug.photos[key]) return
  var ph = WMDebug.photos[key]
  if (ph.scale && ph.scale < 0.999 && !window.__warnedDownscale) {
    window.__warnedDownscale = true
    showToast('⚠️ 原分辨率超出当前设备编码上限，已尽量保持最高可用分辨率（' + Math.round(ph.scale * 100) + '%）。文字清晰度可能略降，建议电脑端处理以保留原分辨率')
  }
}

// ===== Blob 有效性校验 =====
function validateBlob(blob, label) {
  if (!blob || !(blob instanceof Blob)) {
    log('  ❌ ' + (label || 'Blob') + ': 不是有效Blob', 'err')
    return false
  }
  if (blob.size === 0) {
    log('  ❌ ' + (label || 'Blob') + ': 大小为0', 'err')
    return false
  }
  if (blob.size < 100) {
    log('  ❌ ' + (label || 'Blob') + ': 大小异常(' + blob.size + 'B)', 'err')
    return false
  }
  return true
}

// ===== 工具函数 =====

// 输出文件名：剥离原始扩展名后统一加 .jpg（输出恒为 JPEG 重编码）
// 例：photo.jpeg → photo.jpg，IMG_1234.jpg → IMG_1234.jpg
function outputFileName(origName) {
  var name = origName || 'photo'
  var dot = name.lastIndexOf('.')
  var base = (dot > 0 && dot > name.lastIndexOf('/') && dot > name.lastIndexOf('\\')) ? name.slice(0, dot) : name
  return base + '.jpg'
}

function formatExifDate(exifDate) {
  if (!exifDate) return ''
  // EXIF格式 "2024:01:15 10:30:00" → "2024-01-15"（仅日期）
  return exifDate.replace(/^(\d{4}):(\d{2}):(\d{2}).*/, '$1-$2-$3')
}

function formatDate(date) {
  var y = date.getFullYear()
  var m = String(date.getMonth() + 1).padStart(2, '0')
  var d = String(date.getDate()).padStart(2, '0')
  return y + '-' + m + '-' + d
}

function formatDateCompact(date) {
  var y = date.getFullYear()
  var m = String(date.getMonth() + 1).padStart(2, '0')
  var d = String(date.getDate()).padStart(2, '0')
  var h = String(date.getHours()).padStart(2, '0')
  var min = String(date.getMinutes()).padStart(2, '0')
  return y + m + d + '_' + h + min
}

function log(msg, level) {
  // 同步写入结构化调试记录（带来源 'ui'），供导出 JSON 使用
  if (typeof WMLog === 'function') WMLog(level || 'info', msg, 'ui')
  var logArea = document.getElementById('logArea')
  if (!logArea) return
  var cls = level === 'ok' ? 'log-ok' : level === 'warn' ? 'log-warn' : level === 'err' ? 'log-err' : ''
  var now = new Date()
  var ts = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0') + '.' + String(now.getMilliseconds()).padStart(3, '0')
  var line = document.createElement('div')
  line.className = cls
  line.textContent = '[' + ts + '] ' + msg
  logArea.appendChild(line)
  logArea.scrollTop = logArea.scrollHeight
}

// 探测运行环境能力（写入调试记录，排障时一目了然）
function captureEnvironment() {
  var env = {}
  function safe(name, fn) { try { env[name] = fn() } catch (e) { env[name] = 'ERR:' + e.message } }

  safe('userAgent', function () { return navigator.userAgent })
  safe('platform', function () { return navigator.platform })
  safe('language', function () { return navigator.language })
  safe('languages', function () { return (navigator.languages || []).join(',') })
  safe('vendor', function () { return navigator.vendor })
  safe('deviceMemoryGB', function () { return navigator.deviceMemory })
  safe('hardwareConcurrency', function () { return navigator.hardwareConcurrency })
  safe('maxTouchPoints', function () { return navigator.maxTouchPoints })
  safe('onLine', function () { return navigator.onLine })
  safe('cookieEnabled', function () { return navigator.cookieEnabled })

  safe('screen', function () {
    return { w: screen.width, h: screen.height, availW: screen.availWidth, availH: screen.availHeight, colorDepth: screen.colorDepth, dpr: window.devicePixelRatio }
  })
  safe('window', function () { return { w: window.innerWidth, h: window.innerHeight } })
  safe('theme', function () { return document.documentElement.classList.contains('dark') ? 'dark' : 'light' })
  safe('timezone', function () { return Intl.DateTimeFormat().resolvedOptions().timeZone })
  safe('now', function () { return new Date().toISOString() })

  safe('features', function () {
    return {
      createImageBitmap: typeof createImageBitmap,
      OffscreenCanvas: typeof OffscreenCanvas,
      canvasToBlob: typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.toBlob,
      canvasToDataURL: typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.toDataURL,
      Worker: typeof Worker,
      fetch: typeof fetch,
      Blob: typeof Blob,
      createImageBitmapResize: (typeof createImageBitmap === 'function'),
      // 安卓稳定性相关特性检测
      performanceMemory: !!(typeof performance !== 'undefined' && performance.memory),
      visibilityState: typeof document.visibilityState,
      memoryWarningEvent: 'memorywarning' in document || 'onmemorywarning' in document
    }
  })

  // Canvas 上限探测：逐级尝试创建超大 Canvas（理论值）
  safe('canvasProbe', function () {
    var out = { theoreticalMaxSide: 16383 }
    var c = document.createElement('canvas')
    var sides = [16383, 12000, 8192, 4096]
    for (var i = 0; i < sides.length; i++) {
      try { c.width = sides[i]; c.height = 1; if (c.width === sides[i]) { out.maxSideOk = sides[i]; break } } catch (e) {}
    }
    return out
  })

  safe('perfMemory', function () {
    if (typeof performance !== 'undefined' && performance.memory) {
      return {
        usedJSHeapMB: Math.round(performance.memory.usedJSHeapSize / 1048576),
        totalJSHeapMB: Math.round(performance.memory.totalJSHeapSize / 1048576),
        jsHeapLimitMB: Math.round(performance.memory.jsHeapSizeLimit / 1048576)
      }
    }
    return null
  })

  // 高德 Key 仅保留后 4 位，便于确认是否配置而不泄露
  safe('amapKeyMasked', function () {
    var k = AMAP_WEB_KEY || ''
    return k.length > 4 ? '***' + k.slice(-4) : (k ? '***' : '(空)')
  })
  safe('storageLocal', function () { return typeof localStorage !== 'undefined' })

  if (window.WMDebug) {
    window.WMDebug.env = env
    window.WMDebug.appVersion = APP_VERSION
    window.WMDebug.url = location.href
  }
  return env
}

function showToast(msg) {  var toast = document.getElementById('toast')
  if (!toast) {
    toast = document.createElement('div')
    toast.id = 'toast'
    toast.style.cssText = 'position:fixed;top:20px;left:50%;transform:translateX(-50%);padding:10px 24px;background:#1f2937;color:#fff;border-radius:8px;font-size:14px;z-index:9999;opacity:0;transition:opacity 0.3s;pointer-events:none;'
    document.body.appendChild(toast)
  }
  toast.textContent = msg
  toast.style.opacity = '1'
  clearTimeout(toast._timer)
  toast._timer = setTimeout(function() { toast.style.opacity = '0' }, 2500)
}

// 自动保存配置
document.querySelectorAll('#projectName,#addressText,#remarkText,#coordsText,#dateText').forEach(function(el) {
  el.addEventListener('input', saveConfig)
})
// showMap 开关：切换时刷新水印取图（地图显示/隐藏由水印渲染时读取 checkbox 决定）
document.getElementById('showMap').addEventListener('change', function() {
  saveConfig()
  if (this.checked) refreshWatermarkMapImage()
})
document.querySelectorAll('input[type="checkbox"]').forEach(function(el) {
  el.addEventListener('change', saveConfig)
})

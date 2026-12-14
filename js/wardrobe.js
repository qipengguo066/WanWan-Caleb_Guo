// wardrobe.js - 内裤衣橱（wardrobe）
// 入口：window.showWardrobePage()      对外接口：window.WardrobeCtx
// 依赖：db.js, main.js (openPage/closePage/toast)；AI 回复/识别需要 window.callAI
// 数据（db.config）：
//   wardrobe_{ownerUid}                 = { items, picks, cycle, prefs }   条目里只存缩略图，别把大图塞进这一行
//   wardrobePhoto_{ownerUid}_{photoId}  = { key, value: dataURL }          大图，点开才读
// items[i] = { id, name, color, material, fit, kind:'daily'|'sleep'|'period', status:'ready'|'laundry'|'drying',
//              statusAt, photos:[{id,thumb}], wears:[{id,date,photos:[{id,thumb}],createdAt}], notes:[...], createdAt }
// picks['YYYY-MM-DD'] = { pick:{itemId,note,charId,at,opened,worn}|null, peek:{note,charId,at,opened,reply}|null }
// cycle = { periods:[{start,end|null}], periodLen, cycleLen, syncedAt }
(function() {
  'use strict'
  const WD_BUILD = 'wd-b4'              // 版本标记：用来确认网页跑的是不是最新文件（见“周期 · 设置”页底部）
  const WD_KEY = 'wardrobe_'
  const WD_PHOTO_KEY = 'wardrobePhoto_'
  const WD_DAY_START_HOUR = 5          // 凌晨 5 点前算前一天（和恋爱记一致）
  const WD_FULL_MAX = 960              // 存档大图最长边（点开才读）
  const WD_THUMB_MAX = 160             // 缩略图最长边（会跟着转发卡片一起存进消息，要小）
  const WD_CHAT_MAX = 480              // 发进聊天的照片最长边：图片会按 token 计费，宁小勿大
  const WD_CHAT_Q = 0.6
  const wdLocks = {}

  const KINDS = { daily: '日常', sleep: '安睡裤', period: '生理期专用' }
  const STATUS = { ready: '可穿', laundry: '待洗', drying: '晾干中' }
  const MATERIALS = ['纯棉', '莫代尔', '蕾丝', '真丝', '冰丝', '无痕', '其他']
  const FITS = ['三角', '平角', '高腰', '低腰', '丁字', '安全裤', '其他']
  const COLOR_CHIPS = ['白', '黑', '灰', '裸色', '粉', '红', '蓝', '紫', '绿', '黄']
  const PALETTE = [
    ['白', [245, 245, 245]], ['黑', [34, 34, 34]], ['灰', [138, 138, 138]], ['裸色', [232, 213, 192]],
    ['粉', [244, 182, 194]], ['红', [192, 57, 43]], ['酒红', [123, 30, 58]], ['橙', [240, 138, 60]],
    ['黄', [242, 208, 74]], ['绿', [106, 168, 79]], ['薄荷绿', [168, 220, 200]], ['蓝', [74, 127, 193]],
    ['浅蓝', [169, 201, 234]], ['藏青', [31, 45, 77]], ['紫', [142, 107, 191]], ['淡紫', [205, 183, 230]],
    ['棕', [122, 82, 48]], ['卡其', [184, 162, 122]]
  ]

  // ===== 通用小工具 =====
  function pad2(n) { return n < 10 ? '0' + n : String(n) }
  function esc(str) {
    if (str === null || str === undefined) return ''
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  }
  function mkId(prefix) { return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) }
  function toast(msg) { if (window.toast) window.toast(msg) }
  function isDay(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) }
  function dayOf(ts) {
    const d = new Date(ts)
    if (d.getHours() < WD_DAY_START_HOUR) d.setDate(d.getDate() - 1)
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
  }
  function dayUTC(day) { const p = String(day).split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]) }
  function shiftDay(day, n) {
    const d = new Date(dayUTC(day) + n * 86400000)
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
  }
  function diffDays(a, b) { return Math.round((dayUTC(b) - dayUTC(a)) / 86400000) }
  function longDay(day) {
    const p = String(day).split('-').map(Number)
    const wk = ['日', '一', '二', '三', '四', '五', '六'][new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()]
    return p[1] + '月' + p[2] + '日 周' + wk
  }
  function resolvePh(text, names) {
    return String(text || '')
      .replace(/\{\{\s*(?:user|用户)\s*\}\}/gi, names.userName || '她')
      .replace(/\{\{\s*(?:char|角色)\s*\}\}/gi, names.charName || '我')
  }

  // ===== 图片：压缩、缩略图、主色 =====
  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file)
      const img = new Image()
      img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')) }
      img.src = url
    })
  }
  function loadImageFromSrc(src) {
    return new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('图片读取失败'))
      img.src = src
    })
  }
  function resizeToDataURL(img, maxSize, quality) {
    const scale = Math.min(1, maxSize / Math.max(img.width, img.height))
    const w = Math.max(1, Math.round(img.width * scale))
    const h = Math.max(1, Math.round(img.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    canvas.getContext('2d').drawImage(img, 0, 0, w, h)
    return canvas.toDataURL('image/jpeg', quality)
  }
  // 取图片中间区域的平均色，换成最接近的中文色名（只是预填，用户可改）
  function guessColorName(img) {
    try {
      const size = 24
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const ctx = canvas.getContext('2d')
      const sx = img.width * 0.3, sy = img.height * 0.3
      ctx.drawImage(img, sx, sy, img.width * 0.4, img.height * 0.4, 0, 0, size, size)
      const data = ctx.getImageData(0, 0, size, size).data
      let r = 0, g = 0, b = 0, n = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue
        r += data[i]; g += data[i + 1]; b += data[i + 2]; n++
      }
      if (!n) return ''
      r /= n; g /= n; b /= n
      let best = '', bestD = Infinity
      PALETTE.forEach(([name, c]) => {
        const d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2
        if (d < bestD) { bestD = d; best = name }
      })
      return best
    } catch (_) { return '' }
  }
  async function processFile(file) {
    const img = await loadImageFromFile(file)
    return { full: resizeToDataURL(img, WD_FULL_MAX, 0.75), thumb: resizeToDataURL(img, WD_THUMB_MAX, 0.7), chat: resizeToDataURL(img, WD_CHAT_MAX, WD_CHAT_Q), color: guessColorName(img) }
  }

  // ===== 数据读写 =====
  function wdKey(uid) { return WD_KEY + uid }
  function defaultData() {
    return {
      items: [],
      picks: {},
      cycle: { periods: [], periodLen: 5, cycleLen: 28, syncedAt: 0, lh: [] },
      prefs: { enabled: true, shareCycle: true, planDayPick: true, roleInitiate: true, roleId: null, heavyDays: 4, shareFertile: false }
    }
  }
  function normPhotos(list) {
    return (Array.isArray(list) ? list : []).filter(p => p && p.id).map(p => ({ id: String(p.id), thumb: String(p.thumb || '') }))
  }
  function normNotes(list) {
    return (Array.isArray(list) ? list : []).map(n => ({
      id: n?.id || mkId('note'),
      comment: String(n?.comment || '').trim(),
      fromType: n?.fromType === 'role' ? 'role' : 'self',
      fromName: String(n?.fromName || '').trim(),
      fromId: n?.fromId ?? null,
      replyToId: n?.replyToId || null,
      createdAt: Number(n?.createdAt) || Date.now()
    })).filter(n => n.comment).sort((a, b) => a.createdAt - b.createdAt)
  }
  function normalize(v) {
    const d = defaultData()
    v = v || {}
    const cyc = v.cycle || {}
    d.cycle.periodLen = Math.min(10, Math.max(2, Number(cyc.periodLen) || 5))
    d.cycle.cycleLen = Math.min(45, Math.max(20, Number(cyc.cycleLen) || 28))
    d.cycle.syncedAt = Number(cyc.syncedAt) || 0
    d.cycle.lh = (Array.isArray(cyc.lh) ? cyc.lh : []).filter(isDay).sort().filter((x, i, a) => a.indexOf(x) === i)
    d.cycle.periods = (Array.isArray(cyc.periods) ? cyc.periods : [])
      .filter(p => p && isDay(p.start))
      .map(p => ({ start: p.start, end: isDay(p.end) && p.end >= p.start ? p.end : null }))
      .sort((a, b) => a.start.localeCompare(b.start))
    const pf = v.prefs || {}
    const bool = (x, def) => (x === undefined ? def : x !== false)
    d.prefs = {
      enabled: bool(pf.enabled, true), shareCycle: bool(pf.shareCycle, true),
      planDayPick: bool(pf.planDayPick, true), roleInitiate: bool(pf.roleInitiate, true),
      shareFertile: pf.shareFertile === true,
      roleId: pf.roleId ?? null, heavyDays: Math.min(7, Math.max(0, pf.heavyDays === undefined ? 4 : Number(pf.heavyDays) || 0))
    }
    d.items = (Array.isArray(v.items) ? v.items : []).filter(i => i && i.id).map(i => ({
      id: String(i.id),
      name: String(i.name || '').trim() || '未命名',
      color: String(i.color || '').trim(),
      material: String(i.material || '').trim(),
      fit: String(i.fit || '').trim(),
      kind: KINDS[i.kind] ? i.kind : 'daily',
      status: STATUS[i.status] ? i.status : 'ready',
      statusAt: Number(i.statusAt) || 0,
      photos: normPhotos(i.photos),
      wears: (Array.isArray(i.wears) ? i.wears : []).filter(w => w && isDay(w.date)).map(w => ({
        id: w.id || mkId('wear'), date: w.date, photos: normPhotos(w.photos), desc: String(w.desc || '').trim().slice(0, 200), createdAt: Number(w.createdAt) || Date.now()
      })).sort((a, b) => b.date.localeCompare(a.date)),
      notes: normNotes(i.notes),
      createdAt: Number(i.createdAt) || Date.now()
    }))
    const picks = {}
    Object.keys(v.picks || {}).forEach(day => {
      if (!isDay(day)) return
      const e = v.picks[day] || {}
      const pk = e.pick && e.pick.itemId ? { itemId: String(e.pick.itemId), note: String(e.pick.note || ''), charId: e.pick.charId ?? null, at: Number(e.pick.at) || Date.now(), opened: !!e.pick.opened, worn: !!e.pick.worn, wornItemId: e.pick.wornItemId ? String(e.pick.wornItemId) : '' } : null
      const pe = e.peek ? { note: String(e.peek.note || ''), charId: e.peek.charId ?? null, at: Number(e.peek.at) || Date.now(), opened: !!e.peek.opened, reply: String(e.peek.reply || '') } : null
      if (pk || pe) picks[day] = { pick: pk, peek: pe }
    })
    d.picks = picks
    return d
  }
  async function wdLoad(uid) {
    const row = await db.config.get(wdKey(uid))
    return normalize(row?.value)
  }
  // 读-改-写串行，避免“AI 回复回来”和“用户点按钮”互相覆盖
  function wdUpdate(uid, mutator) {
    const k = wdKey(uid)
    const run = (wdLocks[k] || Promise.resolve()).then(async () => {
      const data = await wdLoad(uid)
      await mutator(data)
      const next = normalize(data)
      await db.config.put({ key: k, value: next })
      return next
    })
    wdLocks[k] = run.catch(() => {})
    return run
  }
  async function wdSavePhoto(uid, dataURL) {
    const id = mkId('ph')
    await db.config.put({ key: WD_PHOTO_KEY + uid + '_' + id, value: dataURL })
    return id
  }
  async function wdGetPhoto(uid, id) {
    const row = await db.config.get(WD_PHOTO_KEY + uid + '_' + id)
    return row?.value || ''
  }
  async function wdDeletePhotos(uid, ids) {
    for (const id of ids) { try { await db.config.delete(WD_PHOTO_KEY + uid + '_' + id) } catch (_) {} }
  }
  async function wdOwnerUid() {
    const uid = window._wechatUid || null
    if (uid) return uid
    const users = await db.characters.where('type').equals('user').toArray()
    return users[0]?.id || null
  }

  // ===== 周期推算 =====
  // 典型周期长度：有 2 次以上记录就按最近几次的平均（苹果也是至少记两次才开始预测），不合理的间隔会被忽略
  function estCycleLen(c) {
    const s = c.periods.map(p => p.start)
    if (s.length >= 2) {
      const gaps = []
      for (let i = Math.max(1, s.length - 6); i < s.length; i++) {
        const g = diffDays(s[i - 1], s[i])
        if (g >= 15 && g <= 60) gaps.push(g)
      }
      if (gaps.length) {
        const avg = Math.round(gaps.reduce((x, y) => x + y, 0) / gaps.length)
        if (avg >= 21 && avg <= 40) return avg
      }
    }
    return c.cycleLen
  }
  function md(day) { const p = String(day).split('-'); return Number(p[1]) + '/' + Number(p[2]) }
  // 预测的受孕窗口（对照苹果“经期追踪”的说明）：
  //  · 窗口共 6 天；日历法：下次经期开始日往前减 13 天（黄体期）当排卵日，窗口 = 排卵日及前 5 天
  //  · 有排卵试纸阳性时，窗口第 5 天对齐第一次阳性那天
  //  · 至少记过两次经期才开始预测
  // 苹果自己有心率等数据加持，这里没有，所以只是近似，不能当避孕依据。
  function fertileWindows(data, day) {
    const c = data.cycle
    if (c.periods.length < 2) return []
    const past = c.periods.filter(p => p.start <= day)
    const last = past[past.length - 1] || c.periods[0]
    const len = estCycleLen(c)
    const lhs = (c.lh || []).filter(d => d >= last.start && d < shiftDay(last.start, len + 7)).sort()
    const out = []
    for (let k = 0; k < 4; k++) {
      const ns = shiftDay(last.start, len * (k + 1))
      if (k === 0 && lhs.length) {
        const pos = lhs[0]
        out.push({ start: shiftDay(pos, -4), end: shiftDay(pos, 1), ovulation: shiftDay(pos, 1), nextStart: ns, viaLH: true })
      } else {
        const ovu = shiftDay(ns, -13)
        out.push({ start: shiftDay(ovu, -5), end: ovu, ovulation: ovu, nextStart: ns, viaLH: false })
      }
    }
    return out
  }
  function cycleStatus(data, day) {
    const c = data.cycle
    const out = { inPeriod: false, dayNo: 0, heavy: false, nextStart: '', daysToNext: null, text: '还没有周期记录' }
    let cur = null
    for (const p of c.periods) {
      const end = p.end || shiftDay(p.start, c.periodLen - 1)
      if (day >= p.start && day <= end) { cur = p; break }
    }
    const past = c.periods.filter(p => p.start <= day)
    const last = past[past.length - 1]
    if (last) {
      out.nextStart = shiftDay(last.start, estCycleLen(c))
      out.daysToNext = diffDays(day, out.nextStart)
    }
    out.fertile = null
    out.fertileText = ''
    if (c.periods.length < 2) {
      out.fertileText = '受孕窗口：再记一次经期后开始预测（苹果的经期追踪也是至少记两次才预测）'
    } else {
      const fw = fertileWindows(data, day).find(w => w.end >= day)
      if (fw) {
        const inW = day >= fw.start
        out.fertile = Object.assign({}, fw, { inWindow: inW, daysToStart: diffDays(day, fw.start) })
        out.fertileText = inW
          ? '今天在预测的受孕窗口内（' + md(fw.start) + '–' + md(fw.end) + '，共 6 天，' + (fw.viaLH ? '按排卵试纸阳性对齐，' : '') + '排卵日约 ' + md(fw.ovulation) + '）'
          : '预测的受孕窗口：' + md(fw.start) + '–' + md(fw.end) + '（还有 ' + diffDays(day, fw.start) + ' 天开始）'
      }
    }
    if (cur) {
      out.inPeriod = true
      out.dayNo = diffDays(cur.start, day) + 1
      out.heavy = data.prefs.heavyDays > 0 && out.dayNo <= data.prefs.heavyDays
      out.text = '经期第' + out.dayNo + '天' + (out.heavy ? '（量大期，前' + data.prefs.heavyDays + '天）' : '')
    } else if (last) {
      const n = out.daysToNext
      out.text = n > 0 ? ('不在经期，预计约 ' + n + ' 天后来' + (n <= 3 ? '（快到了）' : ''))
        : ('不在经期，按周期推算本该到了（已晚 ' + (-n) + ' 天，只是推算，不代表一定推迟）')
    }
    return out
  }
  // 从一段文本里抽日期（快捷指令导出、手打都行），连续的日子并成一次经期
  function parseDates(text) {
    const set = {}
    const re = /(\d{4})\s*[-\/.年]\s*(\d{1,2})\s*[-\/.月]\s*(\d{1,2})/g
    let m
    while ((m = re.exec(String(text || '')))) {
      const mo = Number(m[2]), da = Number(m[3])
      if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) set[m[1] + '-' + pad2(mo) + '-' + pad2(da)] = true
    }
    return Object.keys(set).sort()
  }
  function groupPeriods(days) {
    const out = []
    days.forEach(d => {
      const last = out[out.length - 1]
      if (last && diffDays(last.end, d) <= 2) last.end = d
      else out.push({ start: d, end: d })
    })
    return out
  }
  function importPeriods(data, text) {
    const days = parseDates(text)
    if (!days.length) return 0
    const groups = groupPeriods(days)
    let added = 0
    groups.forEach(g => {
      const hit = data.cycle.periods.find(p => Math.abs(diffDays(p.start, g.start)) <= 3)
      if (hit) {
        hit.start = g.start < hit.start ? g.start : hit.start
        if (g.end && (!hit.end || g.end > hit.end) && diffDays(g.start, g.end) >= 1) hit.end = g.end
      } else {
        data.cycle.periods.push({ start: g.start, end: diffDays(g.start, g.end) >= 1 ? g.end : null })
        added++
      }
    })
    data.cycle.periods.sort((a, b) => a.start.localeCompare(b.start))
    data.cycle.syncedAt = Date.now()
    return added || groups.length
  }

  // ===== 今天能穿哪些 =====
  function eligible(data, day) {
    const st = cycleStatus(data, day)
    const wornToday = new Set(data.items.filter(i => i.wears.some(w => w.date === day)).map(i => i.id))
    const pk = data.picks[day]?.pick
    const ready = data.items.filter(i => i.status === 'ready' && !wornToday.has(i.id) && !(pk && pk.itemId === i.id))
    let list, rule, empty = false
    if (st.inPeriod && st.heavy) {
      list = ready.filter(i => i.kind === 'sleep')
      rule = '今天是量大期，只能穿安睡裤'
      if (!list.length) empty = true
    } else if (st.inPeriod) {
      const per = ready.filter(i => i.kind === 'period')
      list = per.length ? per : ready.filter(i => i.kind === 'daily')
      rule = '经期中，优先生理期专用款，没有就穿日常款，不穿安睡裤'
    } else {
      list = ready.filter(i => i.kind === 'daily')
      rule = '平时只穿日常款'
      if (!list.length) { list = ready.filter(i => i.kind !== 'sleep'); rule += '（日常款没有可穿的了，放宽到生理期专用款）' }
    }
    return { list, rule, empty, status: st }
  }
  function itemLine(i) {
    return '#' + i.id + ' ' + i.name + '｜' + [i.color, i.material, i.fit, KINDS[i.kind]].filter(Boolean).join('/')
  }

  // ===== 样式（只加 wd- 开头的，不动别的页面）=====
  function injectStyle() {
    if (document.getElementById('wd-style')) return
    const st = document.createElement('style')
    st.id = 'wd-style'
    st.textContent = `
.wd-head-btn{background:none;border:0;font-size:18px;color:var(--c-text,inherit);padding:6px 10px}
.wd-tabs{display:flex;gap:8px;padding:8px 12px 4px}
.wd-tab{flex:1;text-align:center;padding:8px 0;border-radius:10px;font-size:14px;color:var(--c-sub,#666);background:rgba(127,127,127,.12);border:0}
.wd-tab.on{background:var(--c-accent,#07c160);color:#fff}
.wd-body{padding-bottom:24px}
.wd-box{margin:8px 12px;padding:12px;border-radius:14px;background:rgba(127,127,127,.09);font-size:13px;line-height:1.7;color:var(--c-sub,#666)}
.wd-box b{color:var(--c-text,inherit)}
.wd-row{display:flex;align-items:center;gap:8px;padding:2px 12px}
.wd-chips{display:flex;gap:6px;overflow-x:auto;padding:6px 12px;-webkit-overflow-scrolling:touch}
.wd-chip{flex:none;padding:5px 12px;border-radius:999px;font-size:13px;background:rgba(127,127,127,.12);color:var(--c-sub,#666);border:1px solid transparent}
.wd-chip.on{border-color:var(--c-accent,#07c160);color:var(--c-accent,#07c160);background:rgba(7,193,96,.08)}
.wd-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;padding:8px 12px 80px}
.wd-card{position:relative;border-radius:14px;overflow:hidden;background:rgba(127,127,127,.09)}
.wd-card.sel{outline:2px solid var(--c-accent,#07c160)}
.wd-card-img{aspect-ratio:1/1;background:rgba(127,127,127,.12);display:flex;align-items:center;justify-content:center;color:var(--c-hint,#999);font-size:30px}
.wd-card-img img{width:100%;height:100%;object-fit:cover;display:block}
.wd-card-body{padding:8px 10px;font-size:12px;color:var(--c-sub,#666);line-height:1.5}
.wd-card-name{font-size:14px;color:var(--c-text,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wd-badge{position:absolute;top:8px;left:8px;padding:2px 8px;border-radius:999px;font-size:11px;color:#fff;background:rgba(0,0,0,.45)}
.wd-badge.laundry{background:#e6a23c}.wd-badge.drying{background:#4a90e2}
.wd-tick{position:absolute;top:8px;right:8px;width:22px;height:22px;border-radius:50%;border:2px solid #fff;background:rgba(0,0,0,.25);color:#fff;font-size:12px;display:flex;align-items:center;justify-content:center}
.wd-card.sel .wd-tick{background:var(--c-accent,#07c160)}
.wd-bar{position:sticky;bottom:0;display:flex;gap:6px;padding:10px 12px;background:var(--c-bg,#fff);border-top:1px solid var(--c-border,rgba(127,127,127,.25));flex-wrap:wrap}
.wd-btn{padding:8px 14px;border-radius:10px;font-size:13px;border:0;background:rgba(127,127,127,.15);color:var(--c-text,inherit)}
.wd-btn.pri{background:var(--c-accent,#07c160);color:#fff}
.wd-btn.danger{color:var(--c-red,#e5484d)}
.wd-btn[disabled]{opacity:.5}
.wd-empty{padding:48px 24px;text-align:center;color:var(--c-hint,#999);font-size:14px;line-height:1.8}
.wd-sec{margin:14px 12px 6px;display:flex;align-items:center;justify-content:space-between;font-size:15px;font-weight:600}
.wd-hero{margin:8px 12px;border-radius:16px;overflow:hidden;background:rgba(127,127,127,.12);aspect-ratio:1/1;max-height:60vh;display:flex;align-items:center;justify-content:center;color:var(--c-hint,#999);font-size:42px}
.wd-hero img{width:100%;height:100%;object-fit:contain}
.wd-seg{display:flex;gap:6px;margin:8px 12px}
.wd-seg button{flex:1;padding:8px 0;border-radius:10px;border:0;font-size:13px;background:rgba(127,127,127,.12);color:var(--c-sub,#666)}
.wd-seg button.on{background:var(--c-accent,#07c160);color:#fff}
.wd-day{margin:12px 12px 4px;font-size:13px;color:var(--c-sub,#666)}
.wd-wear{margin:4px 12px;padding:10px;border-radius:12px;background:rgba(127,127,127,.08)}
.wd-wear-head{display:flex;align-items:center;gap:8px;font-size:14px;margin-bottom:6px}
.wd-wear-head img{width:32px;height:32px;border-radius:8px;object-fit:cover}
.wd-thumbs{display:flex;gap:6px;flex-wrap:wrap}
.wd-thumbs img{width:76px;height:76px;border-radius:10px;object-fit:cover;background:rgba(127,127,127,.15)}
.wd-note{margin:6px 12px;padding:10px 12px;border-radius:12px;background:rgba(127,127,127,.08);font-size:14px;line-height:1.6}
.wd-note.role{background:rgba(7,193,96,.09)}
.wd-note.reply{margin-left:32px}
.wd-note-top{font-size:12px;color:var(--c-hint,#999);margin-bottom:2px}
.wd-note-act{display:flex;gap:14px;margin-top:6px;font-size:12px}
.wd-note-act button{background:none;border:0;padding:0;color:var(--c-accent,#07c160);font-size:12px}
.wd-note-act button.del{color:var(--c-red,#e5484d)}
.wd-field{display:block;width:100%;box-sizing:border-box;margin:6px 0}
.wd-form-row{margin:10px 0 2px;font-size:12px;color:var(--c-hint,#999)}
.wd-modal-title{font-size:16px;font-weight:600;margin-bottom:8px}
.wd-modal-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
.wd-preview{display:flex;gap:8px;align-items:center;margin:8px 0}
.wd-preview .box{width:84px;height:84px;border-radius:12px;background:rgba(127,127,127,.15);display:flex;align-items:center;justify-content:center;color:var(--c-hint,#999);overflow:hidden;font-size:22px}
.wd-preview .box img{width:100%;height:100%;object-fit:cover}
.wd-viewer{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.92);display:flex;flex-direction:column;align-items:center;justify-content:center}
.wd-viewer img{max-width:100%;max-height:82%;object-fit:contain}
.wd-viewer .bar{margin-top:14px;display:flex;gap:12px}
.wd-viewer .bar button{padding:8px 18px;border-radius:10px;border:0;background:rgba(255,255,255,.18);color:#fff;font-size:14px}
.wd-viewer .bar button.danger{color:#ff8a8a}
.wd-toggle{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;margin:6px 12px;border-radius:12px;background:rgba(127,127,127,.08);font-size:14px}
.wd-toggle small{display:block;color:var(--c-hint,#999);font-size:12px;margin-top:2px;line-height:1.5}
.wd-num{display:flex;align-items:center;gap:8px;margin:6px 12px;font-size:14px}
.wd-num input{width:64px;padding:6px;border-radius:8px;border:1px solid var(--c-border,rgba(127,127,127,.3));background:transparent;color:inherit;text-align:center}
.wd-pick-name{font-size:18px;font-weight:600;margin:10px 0 4px}
.wd-pick-meta{font-size:13px;color:var(--c-sub,#666);line-height:1.7}
.wd-pick-say{margin-top:10px;padding:10px 12px;border-radius:12px;background:rgba(7,193,96,.09);font-size:14px;line-height:1.6}

.wd-cal{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin:8px 12px;text-align:center}
.wd-cal-h{font-size:11px;color:var(--c-hint,#999)}
.wd-cal-d{aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;font-size:12px;border-radius:50%;position:relative;color:var(--c-text,inherit)}
.wd-cal-d.fert:not(.log){background:#cde8f8;color:#1d4663}
.wd-cal-d.pred{border:1.5px dashed #e5484d;color:#e5484d}
.wd-cal-d.log{background:#e5484d;color:#fff}
.wd-cal-d.ovu::after{content:'';position:absolute;bottom:3px;width:5px;height:5px;border-radius:50%;background:#8e6bbf}
.wd-cal-d.today{outline:2px solid var(--c-accent,#07c160);outline-offset:1px;font-weight:700}
.wd-legend{display:flex;gap:12px;flex-wrap:wrap;margin:0 12px;font-size:11px;color:var(--c-hint,#999)}
.wd-legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:4px;vertical-align:-1px}
.wd-mock{margin:8px 12px}
.wd-mock .msg-card{pointer-events:none}
`
    document.head.appendChild(st)
  }

  // ===== 弹窗 / 确认 / 大图 =====
  function openModal(innerHTML) {
    const overlay = document.createElement('div')
    overlay.className = 'sheet-overlay ld-overlay'
    const modal = document.createElement('div')
    modal.className = 'center-modal wd-modal'
    modal.style.maxHeight = '86vh'
    modal.style.overflowY = 'auto'
    modal.innerHTML = innerHTML
    const app = document.getElementById('app') || document.body
    app.appendChild(overlay)
    app.appendChild(modal)
    requestAnimationFrame(() => { overlay.classList.add('show'); modal.classList.add('show') })
    const close = () => {
      overlay.classList.remove('show')
      modal.classList.remove('show')
      setTimeout(() => { overlay.remove(); modal.remove() }, 220)
    }
    overlay.addEventListener('click', close)
    return { modal, close }
  }
  function confirmBox(text, okLabel) {
    return new Promise(resolve => {
      const m = openModal('<div class="wd-modal-title">' + esc(text) + '</div><div class="wd-modal-actions"><button class="wd-btn" data-x="0" type="button">取消</button><button class="wd-btn pri" data-x="1" type="button">' + esc(okLabel || '确定') + '</button></div>')
      let done = false
      m.modal.addEventListener('click', ev => {
        const b = ev.target.closest('[data-x]')
        if (!b || done) return
        done = true
        m.close()
        resolve(b.dataset.x === '1')
      })
    })
  }
  function textBox(title, placeholder, initial, allowEmpty) {
    return new Promise(resolve => {
      const m = openModal('<div class="wd-modal-title">' + esc(title) + '</div><textarea class="input-field wd-field" rows="4" maxlength="300" placeholder="' + esc(placeholder || '') + '">' + esc(initial || '') + '</textarea><div class="wd-modal-actions"><button class="wd-btn" data-x="0" type="button">取消</button><button class="wd-btn pri" data-x="1" type="button">确定</button></div>')
      const ta = m.modal.querySelector('textarea')
      setTimeout(() => ta.focus(), 260)
      let done = false
      m.modal.addEventListener('click', ev => {
        const b = ev.target.closest('[data-x]')
        if (!b || done) return
        done = true
        const v = ta.value.trim()
        m.close()
        resolve(b.dataset.x === '1' && (v || allowEmpty) ? v : null)
      })
    })
  }
  function openViewer(src, onDelete) {
    const v = document.createElement('div')
    v.className = 'wd-viewer'
    v.innerHTML = '<img alt=""><div class="bar"><button type="button" data-v="close">关闭</button>' + (onDelete ? '<button type="button" class="danger" data-v="del">删除这张</button>' : '') + '</div>'
    v.querySelector('img').src = src
    v.addEventListener('click', async ev => {
      const b = ev.target.closest('[data-v]')
      if (b && b.dataset.v === 'del') {
        if (await confirmBox('删除这张照片？', '删除')) { v.remove(); onDelete() }
        return
      }
      if (!b && ev.target.tagName === 'IMG') return
      v.remove()
    })
    ;(document.getElementById('app') || document.body).appendChild(v)
    return v
  }

  // ===== 朋友（选“和谁一起”）=====
  async function loadFriends(uid) {
    const cfg = await db.config.get('friends_' + uid)
    const ids = Array.isArray(cfg?.value) ? cfg.value : []
    const out = []
    for (const id of ids) {
      const ch = await db.characters.get(parseInt(id, 10))
      if (!ch || ch.type === 'user') continue
      const pr = (await db.config.get('wechatProfile_' + uid + '_' + ch.id))?.value || {}
      out.push({ id: ch.id, name: (pr.remark || '').trim() || ch.nick || ch.name || '未知' })
    }
    return out
  }
  function pickRole(friends, roleId) {
    return friends.find(f => String(f.id) === String(roleId)) || friends[0] || null
  }

  // ===== 主页面 =====
  window.showWardrobePage = async function() {
    if (document.getElementById('wardrobe-page')) return
    injectStyle()
    const uid = await wdOwnerUid()
    if (!uid) { toast('没有找到当前账号'); return }
    const page = document.createElement('div')
    page.id = 'wardrobe-page'
    page.className = 'full-page miss-page wd-page'
    page.innerHTML = '<div class="page-header miss-header">' +
      '<button class="header-back" id="wd-back" type="button"><i class="fa fa-angle-left"></i></button>' +
      '<span class="header-title">内裤衣橱</span>' +
      '<button class="wd-head-btn" id="wd-add" type="button" aria-label="新增"><i class="fa-solid fa-plus"></i></button>' +
      '</div>' +
      '<div class="wd-tabs">' +
      '<button class="wd-tab on" type="button" data-tab="stock">库存</button>' +
      '<button class="wd-tab" type="button" data-tab="records">已穿记录</button>' +
      '<button class="wd-tab" type="button" data-tab="cycle">周期 · 设置</button>' +
      '</div>' +
      '<div class="miss-body wd-body" id="wd-body"></div>'
    page._wd = { uid, tab: 'stock', filter: 'all', select: false, selected: new Set(), data: null, friends: [], role: null, pending: {} }
    page.querySelector('#wd-back').addEventListener('click', () => window.closePage('wardrobe-page'))
    page.querySelector('#wd-add').addEventListener('click', () => openItemForm(page, null))
    page.querySelectorAll('.wd-tab').forEach(b => b.addEventListener('click', () => {
      page._wd.tab = b.dataset.tab
      page._wd.select = false
      page._wd.selected.clear()
      page.querySelectorAll('.wd-tab').forEach(x => x.classList.toggle('on', x === b))
      page.querySelector('#wd-add').style.visibility = page._wd.tab === 'stock' ? '' : 'hidden'
      renderTab(page)
    }))
    page.querySelector('#wd-body').addEventListener('click', ev => onBodyClick(page, ev))
    page.querySelector('#wd-body').addEventListener('change', ev => onBodyChange(page, ev))
    window.openPage(page)
    await refresh(page)
  }

  async function refresh(page) {
    const st = page._wd
    st.data = await wdLoad(st.uid)
    st.friends = await loadFriends(st.uid)
    st.role = pickRole(st.friends, st.data.prefs.roleId)
    renderTab(page)
  }
  function renderTab(page) {
    const st = page._wd
    if (!st.data) return
    if (st.tab === 'stock') renderStock(page)
    else if (st.tab === 'records') renderRecords(page)
    else renderCycle(page)
  }

  // ----- 库存 -----
  function itemCardHTML(it, st) {
    const thumb = it.photos[0]?.thumb
    const meta = [it.color, it.material, it.fit].filter(Boolean).join(' · ')
    const sel = st.select && st.selected.has(it.id)
    return '<div class="wd-card' + (sel ? ' sel' : '') + '" data-act="card" data-id="' + esc(it.id) + '">' +
      '<div class="wd-card-img">' + (thumb ? '<img src="' + esc(thumb) + '" alt="">' : '<i class="fa-regular fa-image"></i>') + '</div>' +
      '<span class="wd-badge ' + it.status + '">' + STATUS[it.status] + '</span>' +
      (st.select ? '<span class="wd-tick">' + (sel ? '<i class="fa-solid fa-check"></i>' : '') + '</span>' : '') +
      '<div class="wd-card-body"><div class="wd-card-name">' + esc(it.name) + '</div><div>' + esc(meta || KINDS[it.kind]) + '</div></div></div>'
  }
  function renderStock(page) {
    const st = page._wd, data = st.data, today = dayOf(Date.now())
    const cnt = { ready: 0, laundry: 0, drying: 0 }
    data.items.forEach(i => { cnt[i.status]++ })
    const cyc = cycleStatus(data, today)
    const pk = data.picks[today]?.pick
    const pkItem = pk && data.items.find(i => i.id === pk.itemId)
    let html = '<div class="wd-box"><b>' + esc(longDay(today)) + '</b>　' + esc(cyc.text) + '<br>' +
      (pkItem ? '今天 TA 挑了：<a data-act="open" data-id="' + esc(pkItem.id) + '" style="color:var(--c-accent,#07c160)">' + esc(pkItem.name) + '</a>' + (pk.worn ? '（已穿）' : '') : '今天还没有挑') + '</div>'
    html += '<div class="wd-row"><button class="wd-btn" type="button" data-act="role">' + (st.role ? '和 ' + esc(st.role.name) + ' 一起 ▾' : '还没有好友') + '</button>' +
      '<span style="flex:1"></span><button class="wd-btn" type="button" data-act="select">' + (st.select ? '完成' : '多选') + '</button></div>'
    const f = st.filter
    html += '<div class="wd-chips">' + [['all', '全部', data.items.length], ['ready', '可穿', cnt.ready], ['laundry', '待洗', cnt.laundry], ['drying', '晾干中', cnt.drying]]
      .map(c => '<button class="wd-chip' + (f === c[0] ? ' on' : '') + '" type="button" data-act="filter" data-v="' + c[0] + '">' + c[1] + ' ' + c[2] + '</button>').join('') + '</div>'
    const list = data.items.filter(i => f === 'all' || i.status === f).sort((a, b) => b.createdAt - a.createdAt)
    if (!data.items.length) html += '<div class="wd-empty">还没有内裤<br>点右上角 + 拍照添加，颜色会自动帮你猜</div>'
    else if (!list.length) html += '<div class="wd-empty">这一类里暂时没有</div>'
    else html += '<div class="wd-grid">' + list.map(i => itemCardHTML(i, st)).join('') + '</div>'
    if (st.select) {
      const n = st.selected.size
      html += '<div class="wd-bar"><button class="wd-btn" type="button" data-act="bulk" data-v="drying"' + (n ? '' : ' disabled') + '>标记晾干中</button>' +
        '<button class="wd-btn pri" type="button" data-act="bulk" data-v="ready"' + (n ? '' : ' disabled') + '>收回入库</button>' +
        '<button class="wd-btn" type="button" data-act="bulk" data-v="laundry"' + (n ? '' : ' disabled') + '>标记待洗</button>' +
        '<button class="wd-btn danger" type="button" data-act="bulk" data-v="delete"' + (n ? '' : ' disabled') + '>删除</button></div>'
    }
    const body = page.querySelector('#wd-body')
    const keep = body.scrollTop
    body.innerHTML = html
    body.scrollTop = keep
  }

  // ----- 已穿记录 -----
  function renderRecords(page) {
    const st = page._wd, data = st.data
    const byDay = {}
    data.items.forEach(it => it.wears.forEach(w => { (byDay[w.date] = byDay[w.date] || []).push({ it, w }) }))
    const days = Object.keys(byDay).sort().reverse()
    let html = ''
    if (!days.length) html = '<div class="wd-empty">还没有已穿记录<br>在某条内裤的详情里点“上传已穿照片”，或点“今天穿这条”</div>'
    days.forEach(day => {
      const pk = data.picks[day]?.pick
      html += '<div class="wd-day">' + esc(longDay(day)) + ' · ' + byDay[day].length + ' 条' + (pk ? ' · TA 挑过' : '') + '</div>'
      byDay[day].forEach(({ it, w }) => {
        html += '<div class="wd-wear"><div class="wd-wear-head" data-act="open" data-id="' + esc(it.id) + '">' +
          (it.photos[0]?.thumb ? '<img src="' + esc(it.photos[0].thumb) + '" alt="">' : '') +
          '<span>' + esc(it.name) + '</span><span style="color:var(--c-hint,#999);font-size:12px">' + esc([it.color, it.fit].filter(Boolean).join(' · ')) + '</span></div>' +
          (w.desc ? '<div style="font-size:13px;line-height:1.6;margin-bottom:6px">' + esc(w.desc) + '</div>' : '') +
          (w.photos.length ? '<div class="wd-thumbs">' + w.photos.map(p => '<img src="' + esc(p.thumb) + '" alt="" data-act="wearphoto" data-id="' + esc(it.id) + '" data-wear="' + esc(w.id) + '" data-photo="' + esc(p.id) + '">').join('') + '</div>'
            : '<div style="font-size:12px;color:var(--c-hint,#999)">只记了日期，没有照片</div>') + '</div>'
      })
    })
    page.querySelector('#wd-body').innerHTML = html
  }

  // ----- 周期 · 设置 -----
  function calendarHTML(data, today) {
    const c = data.cycle
    const wins = fertileWindows(data, today)
    const inWin = d => wins.some(w => d >= w.start && d <= w.end)
    const isOvu = d => wins.some(w => w.ovulation === d)
    const len = estCycleLen(c)
    const last = c.periods.filter(p => p.start <= today).pop()
    const predicted = []
    if (last) for (let k = 1; k <= 3; k++) { const s = shiftDay(last.start, len * k); predicted.push([s, shiftDay(s, c.periodLen - 1)]) }
    const rangeEnd = p => p.end || shiftDay(p.start, c.periodLen - 1)
    const logged = d => d <= today && c.periods.some(p => d >= p.start && d <= rangeEnd(p))
    const predP = d => !logged(d) && (predicted.some(r => d >= r[0] && d <= r[1]) || c.periods.some(p => d > today && d >= p.start && d <= rangeEnd(p)))
    const first = shiftDay(today, -7)
    const dow = new Date(dayUTC(first)).getUTCDay()
    const startDay = shiftDay(first, -dow)
    let h = '<div class="wd-cal">' + ['日', '一', '二', '三', '四', '五', '六'].map(x => '<div class="wd-cal-h">' + x + '</div>').join('')
    for (let i = 0; i < 42; i++) {
      const d = shiftDay(startDay, i)
      const parts = d.split('-').map(Number)
      const cls = ['wd-cal-d']
      if (logged(d)) cls.push('log'); else if (predP(d)) cls.push('pred')
      if (inWin(d)) cls.push('fert')
      if (isOvu(d)) cls.push('ovu')
      if (d === today) cls.push('today')
      h += '<div class="' + cls.join(' ') + '">' + (parts[2] === 1 ? parts[1] + '/' + parts[2] : parts[2]) + '</div>'
    }
    h += '</div><div class="wd-legend"><span><i style="background:#e5484d"></i>已记的经期</span><span><i style="border:1.5px dashed #e5484d"></i>预测经期</span><span><i style="background:#cde8f8"></i>预测受孕窗口</span><span><i style="background:#8e6bbf"></i>预测排卵日</span></div>'
    return h
  }
  function renderCycle(page) {
    const st = page._wd, data = st.data, today = dayOf(Date.now())
    const c = data.cycle, p = data.prefs
    const cyc = cycleStatus(data, today)
    const rec = c.periods.slice().reverse().slice(0, 6)
    const tg = (key, title, sub) => '<label class="wd-toggle"><span>' + title + '<small>' + sub + '</small></span><input type="checkbox" data-pref="' + key + '"' + (p[key] ? ' checked' : '') + '></label>'
    let html = '<div class="wd-box"><b>今天</b>　' + esc(cyc.text) +
      (cyc.nextStart ? '<br>下次经期预计：' + esc(longDay(cyc.nextStart)) : '') +
      '<br>' + esc(cyc.fertileText) +
      (c.syncedAt ? '<br>上次从健康导入：' + esc(new Date(c.syncedAt).toLocaleString()) : '') + '</div>'
    html += calendarHTML(data, today)
    html += '<div class="wd-box" style="margin-top:8px">受孕窗口是按日历法的估算：参照苹果“经期追踪”公开的规则，下次经期开始日往前减 13 天当排卵日，窗口是排卵日及前 5 天共 6 天，至少记过两次经期才会预测。苹果还会用心率、手腕温度来修正，这里没有，所以只是近似，<b>不能用来避孕，也不能判断是否怀孕</b>。</div>'
    html += '<div class="wd-row" style="flex-wrap:wrap;gap:8px;margin-top:8px"><button class="wd-btn pri" type="button" data-act="period-start">今天来了</button>' +
      '<button class="wd-btn" type="button" data-act="period-end">今天结束了</button>' +
      '<span style="flex:1"></span><input type="date" class="input-field" id="wd-period-date" max="' + today + '" style="width:150px"><button class="wd-btn" type="button" data-act="period-add">补记</button></div>'
    html += '<div class="wd-row" style="flex-wrap:wrap;gap:6px;margin-top:8px"><button class="wd-btn" type="button" data-act="lh-add">记一次排卵试纸阳性（今天）</button>' +
      (c.lh || []).slice(-3).map(d => '<span class="wd-chip">' + esc(md(d)) + ' 阳性 <a data-act="lh-del" data-d="' + esc(d) + '" style="margin-left:4px">×</a></span>').join('') + '</div>'
    html += '<div class="wd-sec"><span>最近的经期</span></div>'
    html += rec.length ? rec.map(r => '<div class="wd-toggle"><span>' + esc(r.start.slice(5)) + ' → ' + esc(r.end ? r.end.slice(5) : '（按 ' + c.periodLen + ' 天推算）') + '</span><button class="wd-btn danger" type="button" data-act="period-del" data-start="' + esc(r.start) + '">删除</button></div>').join('')
      : '<div class="wd-box">还没有记录。可以手动点上面的按钮，也可以从苹果健康导入（见下面）。</div>'
    html += '<div class="wd-sec"><span>从苹果健康导入</span></div>' +
      '<div class="wd-box">网页读不到苹果健康的数据（苹果只允许原生 App 和“快捷指令”读取）。做法：在“快捷指令”里新建一个指令，用“查找健康样本”选经期相关的类型、按开始日期倒序取最近几条，再用“文本”把日期拼起来并“拷贝到剪贴板”；跑完回到这里粘贴。' +
      '格式很宽松，只要文本里有 2026-12-01 或 2026/12/1 这样的日期就行。不同 iOS 版本里类型名称可能略有不同。</div>' +
      '<div style="margin:6px 12px"><textarea class="input-field wd-field" id="wd-import-text" rows="3" placeholder="把快捷指令拷贝出来的日期粘贴在这里"></textarea>' +
      '<div class="wd-modal-actions"><button class="wd-btn pri" type="button" data-act="import">解析并导入</button></div></div>'
    html += '<div class="wd-sec"><span>周期参数</span></div>' +
      '<div class="wd-num">经期一般持续 <input type="number" min="2" max="10" data-num="periodLen" value="' + c.periodLen + '"> 天</div>' +
      '<div class="wd-num">周期一般 <input type="number" min="20" max="45" data-num="cycleLen" value="' + c.cycleLen + '"> 天（记满 2 次以上会自动按实际推算）</div>' +
      '<div class="wd-num">量大期（只穿安睡裤）是前 <input type="number" min="0" max="7" data-num="heavyDays" value="' + p.heavyDays + '"> 天，填 0 表示没有</div>'
    html += '<div class="wd-sec"><span>角色相关</span></div>' +
      tg('enabled', '让角色参与挑选', '关掉后，角色看不到内裤衣橱，也不会弹卡片') +
      tg('shareCycle', '让角色知道我的周期', '聊天里角色会知道今天是经期第几天') +
      tg('shareFertile', '也让角色知道预测的受孕窗口', '默认关闭；需要先打开上一项') +
      tg('planDayPick', '有课或日程的日子，TA 的第一条主动消息带今日挑选', '点开卡片才能看到挑了哪条') +
      tg('roleInitiate', '没课的日子，TA 也可以自己决定要不要弹', '比如期末周想看看你今天的状态；每天最多一次')
    html += '<div class="wd-sec"><span>预览</span></div>' +
      '<div class="wd-box">角色发来的卡片要等到“主动消息”才会出现。想先看看长什么样，点下面预览：会显示聊天里的卡片样子，并打开今日页面（预览不会保存任何东西）。聊天里点加号 → 内裤衣橱，也可以随时打开今日页面。</div>' +
      '<div class="wd-row"><button class="wd-btn pri" type="button" data-act="preview">预览卡片和今日页面</button></div>' +
      '<div class="wd-box" style="margin-top:14px;font-size:12px">版本：wardrobe ' + WD_BUILD + ' ｜ 转发桥 ' + (window.WD_BRIDGE_BUILD || '未加载（wechat.js 可能没更新）') + '</div>'
    page.querySelector('#wd-body').innerHTML = html
  }

  // ===== 事件：主体点击 / 修改 =====
  async function onBodyClick(page, ev) {
    const st = page._wd
    const t = ev.target.closest('[data-act]')
    if (!t) return
    const act = t.dataset.act
    const id = t.dataset.id
    if (act === 'card') {
      if (st.select) { st.selected.has(id) ? st.selected.delete(id) : st.selected.add(id); renderStock(page) } else openDetail(page, id)
    } else if (act === 'open') {
      openDetail(page, id)
    } else if (act === 'select') {
      st.select = !st.select
      st.selected.clear()
      renderStock(page)
    } else if (act === 'filter') {
      st.filter = t.dataset.v
      renderStock(page)
    } else if (act === 'role') {
      if (!st.friends.length) { toast('还没有好友可以选'); return }
      const m = openModal('<div class="wd-modal-title">和谁一起用内裤衣橱</div>' + st.friends.map(f => '<button class="wd-btn wd-field" type="button" data-role="' + esc(f.id) + '">' + esc(f.name) + '</button>').join(''))
      m.modal.addEventListener('click', async e => {
        const b = e.target.closest('[data-role]')
        if (!b) return
        await wdUpdate(st.uid, d => { d.prefs.roleId = b.dataset.role })
        m.close()
        refresh(page)
      })
    } else if (act === 'bulk') {
      const v = t.dataset.v
      const ids = Array.from(st.selected)
      if (!ids.length) return
      if (v === 'delete') {
        if (!(await confirmBox('删除选中的 ' + ids.length + ' 条内裤？照片和记录也会一起删除。', '删除'))) return
        await deleteItems(st.uid, ids)
      } else {
        await wdUpdate(st.uid, d => { d.items.forEach(i => { if (ids.includes(i.id)) { i.status = v; i.statusAt = Date.now() } }) })
        toast(v === 'ready' ? '已收回入库，可以重新穿了' : v === 'drying' ? '已标记为晾干中，晾干前不会被挑' : '已标记为待洗')
      }
      st.select = false
      st.selected.clear()
      await refresh(page)
    } else if (act === 'wearphoto') {
      const src = await wdGetPhoto(st.uid, t.dataset.photo)
      if (src) openViewer(src)
    } else if (act === 'period-start') {
      const today = dayOf(Date.now())
      await wdUpdate(st.uid, d => {
        if (!d.cycle.periods.some(p => Math.abs(diffDays(p.start, today)) <= 2)) d.cycle.periods.push({ start: today, end: null })
      })
      toast('记下了，今天是经期第 1 天')
      refresh(page)
    } else if (act === 'period-end') {
      const today = dayOf(Date.now())
      await wdUpdate(st.uid, d => {
        const cur = d.cycle.periods.filter(p => p.start <= today).pop()
        if (cur && (!cur.end || cur.end >= today)) cur.end = today
      })
      toast('记下了，经期结束')
      refresh(page)
    } else if (act === 'period-add') {
      const v = page.querySelector('#wd-period-date').value
      if (!isDay(v)) { toast('先选一个日期'); return }
      await wdUpdate(st.uid, d => { if (!d.cycle.periods.some(p => p.start === v)) d.cycle.periods.push({ start: v, end: null }) })
      refresh(page)
    } else if (act === 'period-del') {
      await wdUpdate(st.uid, d => { d.cycle.periods = d.cycle.periods.filter(p => p.start !== t.dataset.start) })
      refresh(page)
    } else if (act === 'lh-add') {
      const today = dayOf(Date.now())
      await wdUpdate(st.uid, d => { if (!d.cycle.lh.includes(today)) d.cycle.lh.push(today) })
      toast('记下了，受孕窗口会按它对齐')
      refresh(page)
    } else if (act === 'lh-del') {
      await wdUpdate(st.uid, d => { d.cycle.lh = d.cycle.lh.filter(x => x !== t.dataset.d) })
      refresh(page)
    } else if (act === 'preview') {
      openToday({ uid: st.uid, preview: true, roleName: st.role ? st.role.name : 'TA' })
    } else if (act === 'import') {
      const text = page.querySelector('#wd-import-text').value
      let n = 0
      await wdUpdate(st.uid, d => { n = importPeriods(d, text) })
      toast(n ? '导入了 ' + n + ' 段经期' : '没有在文本里找到日期')
      if (n) refresh(page)
    }
  }
  async function onBodyChange(page, ev) {
    const st = page._wd
    const t = ev.target
    if (t.dataset.pref) {
      await wdUpdate(st.uid, d => { d.prefs[t.dataset.pref] = t.checked })
    } else if (t.dataset.num) {
      const v = Number(t.value)
      await wdUpdate(st.uid, d => {
        if (t.dataset.num === 'heavyDays') d.prefs.heavyDays = v
        else d.cycle[t.dataset.num] = v
      })
      refresh(page)
    }
  }
  async function deleteItems(uid, ids) {
    const photoIds = []
    await wdUpdate(uid, d => {
      d.items.filter(i => ids.includes(i.id)).forEach(i => {
        i.photos.forEach(p => photoIds.push(p.id))
        i.wears.forEach(w => w.photos.forEach(p => photoIds.push(p.id)))
      })
      d.items = d.items.filter(i => !ids.includes(i.id))
    })
    await wdDeletePhotos(uid, photoIds)
  }

  // ===== 新增 / 编辑内裤 =====
  function chipsHTML(group, list, current) {
    return '<div class="wd-chips" style="padding:4px 0">' + list.map(v => '<button type="button" class="wd-chip' + (current === v ? ' on' : '') + '" data-chip="' + group + '" data-v="' + esc(v) + '">' + esc(v) + '</button>').join('') + '</div>'
  }
  async function aiRecognize(dataURL) {
    if (!window.callAI) throw new Error('请先在设置里配置 API')
    const raw = await window.callAI([{ role: 'user', content: [
      { type: 'text', text: '这是一张内裤的照片。请判断它的颜色、材质、版型和类型。只输出 JSON，格式：{"color":"中文颜色","material":"纯棉/莫代尔/蕾丝/真丝/冰丝/无痕/其他","fit":"三角/平角/高腰/低腰/丁字/安全裤/其他","kind":"daily/sleep/period"}。kind：普通的是 daily，安睡裤（裤型、加长加宽后档）是 sleep，生理期专用（防漏）是 period。看不出来的字段写空字符串。' },
      { type: 'image_url', image_url: { url: dataURL } }
    ] }], { system: '你是衣物整理助手，只输出 JSON，不要解释。' })
    const m = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').match(/\{[\s\S]*\}/)
    if (!m) throw new Error('没有识别出结果')
    return JSON.parse(m[0])
  }
  function openItemForm(page, item) {
    const st = page._wd
    const isEdit = !!item
    const form = { full: '', thumb: '', kind: item?.kind || 'daily' }
    const m = openModal('<div class="wd-modal-title">' + (isEdit ? '编辑内裤' : '新增内裤') + '</div>' +
      '<div class="wd-preview"><div class="box" id="wd-f-box">' + (item?.photos[0]?.thumb ? '<img src="' + esc(item.photos[0].thumb) + '" alt="">' : '<i class="fa-solid fa-camera"></i>') + '</div>' +
      '<div style="display:flex;flex-direction:column;gap:6px"><button class="wd-btn" type="button" data-f="cam">拍照</button><button class="wd-btn" type="button" data-f="lib">相册</button><button class="wd-btn" type="button" data-f="ai">AI 识别</button></div></div>' +
      '<input type="file" accept="image/*" capture="environment" id="wd-f-cam" hidden><input type="file" accept="image/*" id="wd-f-lib" hidden>' +
      '<input class="input-field wd-field" id="wd-f-name" maxlength="20" placeholder="名字（可不填）" value="' + esc(item?.name || '') + '">' +
      '<div class="wd-form-row">颜色</div><input class="input-field wd-field" id="wd-f-color" maxlength="10" placeholder="拍照后会自动猜一个，可以改" value="' + esc(item?.color || '') + '">' + chipsHTML('color', COLOR_CHIPS, '') +
      '<div class="wd-form-row">材质</div><input class="input-field wd-field" id="wd-f-material" maxlength="10" value="' + esc(item?.material || '') + '">' + chipsHTML('material', MATERIALS, '') +
      '<div class="wd-form-row">版型</div><input class="input-field wd-field" id="wd-f-fit" maxlength="10" value="' + esc(item?.fit || '') + '">' + chipsHTML('fit', FITS, '') +
      '<div class="wd-form-row">类型（决定哪些日子能被挑到）</div><div class="wd-chips" style="padding:4px 0" id="wd-f-kinds">' + Object.keys(KINDS).map(k => '<button type="button" class="wd-chip' + (form.kind === k ? ' on' : '') + '" data-kind="' + k + '">' + KINDS[k] + '</button>').join('') + '</div>' +
      '<div class="wd-modal-actions"><button class="wd-btn" type="button" data-f="cancel">取消</button><button class="wd-btn pri" type="button" data-f="save">保存</button></div>')
    const q = s => m.modal.querySelector(s)
    async function onFile(file) {
      if (!file) return
      try {
        const r = await processFile(file)
        form.full = r.full
        form.thumb = r.thumb
        q('#wd-f-box').innerHTML = '<img src="' + r.thumb + '" alt="">'
        if (!q('#wd-f-color').value && r.color) q('#wd-f-color').value = r.color
      } catch (e) { toast(e.message || '图片读取失败') }
    }
    q('#wd-f-cam').addEventListener('change', e => onFile(e.target.files[0]))
    q('#wd-f-lib').addEventListener('change', e => onFile(e.target.files[0]))
    m.modal.addEventListener('click', async ev => {
      const chip = ev.target.closest('[data-chip]')
      if (chip) { q('#wd-f-' + chip.dataset.chip).value = chip.dataset.v; return }
      const kind = ev.target.closest('[data-kind]')
      if (kind) {
        form.kind = kind.dataset.kind
        m.modal.querySelectorAll('[data-kind]').forEach(b => b.classList.toggle('on', b === kind))
        return
      }
      const b = ev.target.closest('[data-f]')
      if (!b) return
      const a = b.dataset.f
      if (a === 'cam') q('#wd-f-cam').click()
      else if (a === 'lib') q('#wd-f-lib').click()
      else if (a === 'cancel') m.close()
      else if (a === 'ai') {
        const src = form.full || (item?.photos[0] ? await wdGetPhoto(st.uid, item.photos[0].id) : '')
        if (!src) { toast('先拍一张或选一张照片'); return }
        b.disabled = true
        b.textContent = '识别中…'
        try {
          const r = await aiRecognize(src)
          if (r.color) q('#wd-f-color').value = String(r.color).slice(0, 10)
          if (r.material) q('#wd-f-material').value = String(r.material).slice(0, 10)
          if (r.fit) q('#wd-f-fit').value = String(r.fit).slice(0, 10)
          if (KINDS[r.kind]) {
            form.kind = r.kind
            m.modal.querySelectorAll('[data-kind]').forEach(x => x.classList.toggle('on', x.dataset.kind === r.kind))
          }
          toast('已填好，不对的可以改')
        } catch (e) { toast(e.message || '识别失败，可以手动填') }
        b.disabled = false
        b.textContent = 'AI 识别'
      } else if (a === 'save') {
        b.disabled = true
        try {
          let photos = null
          if (form.full) photos = [{ id: await wdSavePhoto(st.uid, form.full), thumb: form.thumb }]
          const fields = {
            name: q('#wd-f-name').value.trim(), color: q('#wd-f-color').value.trim(),
            material: q('#wd-f-material').value.trim(), fit: q('#wd-f-fit').value.trim(), kind: form.kind
          }
          let oldIds = []
          await wdUpdate(st.uid, d => {
            if (isEdit) {
              const it = d.items.find(i => i.id === item.id)
              if (!it) return
              Object.assign(it, fields, { name: fields.name || it.name })
              if (photos) { oldIds = it.photos.map(p => p.id); it.photos = photos }
            } else {
              d.items.push({
                id: mkId('it'), name: fields.name || ('内裤 ' + (d.items.length + 1)), color: fields.color, material: fields.material,
                fit: fields.fit, kind: fields.kind, status: 'ready', statusAt: Date.now(), photos: photos || [], wears: [], notes: [], createdAt: Date.now()
              })
            }
          })
          if (oldIds.length) await wdDeletePhotos(st.uid, oldIds)
          m.close()
          await refresh(page)
          const dt = document.getElementById('wardrobe-detail')
          if (dt && dt._render) dt._render()
          toast(isEdit ? '已保存' : '已加入内裤衣橱')
        } catch (e) { toast('保存失败：' + (e.message || e)); b.disabled = false }
      }
    })
  }

  // ===== 上传已穿照片 =====
  function openWearForm(page, item, detail) {
    const st = page._wd
    const today = dayOf(Date.now())
    const files = []
    const m = openModal('<div class="wd-modal-title">上传已穿照片 · ' + esc(item.name) + '</div>' +
      '<div class="wd-form-row">日期</div><input type="date" class="input-field wd-field" id="wd-w-date" max="' + today + '" value="' + today + '">' +
      '<div class="wd-form-row">照片（可以选多张，最多 6 张；也可以不传，只记这天穿过）</div>' +
      '<div class="wd-thumbs" id="wd-w-prev" style="margin:6px 0"></div>' +
      '<input type="file" accept="image/*" multiple id="wd-w-file" hidden><input type="file" accept="image/*" capture="environment" id="wd-w-cam" hidden>' +
      '<div style="display:flex;gap:8px"><button class="wd-btn" type="button" data-w="lib">选照片</button><button class="wd-btn" type="button" data-w="cam">拍一张</button></div>' +
      '<div class="wd-form-row">文字描述（可不写）：给不能看图的模型看，转发/发送时会一起带上</div><textarea class="input-field wd-field" id="wd-w-desc" rows="2" maxlength="120" placeholder="比如：浅粉色棉质三角，有点起球"></textarea>' +
      '<label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:14px"><input type="checkbox" id="wd-w-laundry" checked> 同时标记为待洗（已穿）</label>' +
      '<div class="wd-modal-actions"><button class="wd-btn" type="button" data-w="cancel">取消</button><button class="wd-btn pri" type="button" data-w="save">保存</button></div>')
    const q = s => m.modal.querySelector(s)
    const addFiles = list => {
      Array.from(list || []).forEach(f => { if (files.length < 6) files.push(f) })
      q('#wd-w-prev').innerHTML = files.map(f => '<img alt="" src="' + URL.createObjectURL(f) + '">').join('')
    }
    q('#wd-w-file').addEventListener('change', e => addFiles(e.target.files))
    q('#wd-w-cam').addEventListener('change', e => addFiles(e.target.files))
    m.modal.addEventListener('click', async ev => {
      const b = ev.target.closest('[data-w]')
      if (!b) return
      const a = b.dataset.w
      if (a === 'lib') q('#wd-w-file').click()
      else if (a === 'cam') q('#wd-w-cam').click()
      else if (a === 'cancel') m.close()
      else if (a === 'save') {
        const date = q('#wd-w-date').value
        if (!isDay(date)) { toast('先选日期'); return }
        b.disabled = true
        try {
          const photos = []
          for (const f of files) {
            const r = await processFile(f)
            photos.push({ id: await wdSavePhoto(st.uid, r.full), thumb: r.thumb })
          }
          const laundry = q('#wd-w-laundry').checked
          const desc = q('#wd-w-desc').value.trim()
          await wdUpdate(st.uid, d => {
            const it = d.items.find(i => i.id === item.id)
            if (!it) return
            const hit = it.wears.find(w => w.date === date)
            if (hit) { hit.photos = hit.photos.concat(photos); if (desc) hit.desc = [hit.desc, desc].filter(Boolean).join('；').slice(0, 200) }
            else it.wears.push({ id: mkId('wear'), date, photos, desc, createdAt: Date.now() })
            if (laundry && date === today && it.status === 'ready') { it.status = 'laundry'; it.statusAt = Date.now() }
          })
          m.close()
          await refresh(page)
          if (detail && detail._render) detail._render()
          toast('已记录')
        } catch (e) { toast('保存失败：' + (e.message || e)); b.disabled = false }
      }
    })
  }

  // ===== 详情页（状态、已穿记录、备注）=====
  async function markWorn(uid, itemId, day) {
    await wdUpdate(uid, d => {
      const it = d.items.find(i => i.id === itemId)
      if (!it) return
      if (!it.wears.some(w => w.date === day)) it.wears.push({ id: mkId('wear'), date: day, photos: [], createdAt: Date.now() })
      if (it.status === 'ready') { it.status = 'laundry'; it.statusAt = Date.now() }
      const e = d.picks[day]
      if (e && e.pick && e.pick.itemId === itemId) e.pick.worn = true
    })
  }
  async function openDetail(page, itemId) {
    if (document.getElementById('wardrobe-detail')) return
    const st = page._wd
    const detail = document.createElement('div')
    detail.id = 'wardrobe-detail'
    detail.className = 'full-page miss-page wd-page'
    detail.innerHTML = '<div class="page-header miss-header">' +
      '<button class="header-back" id="wd-d-back" type="button"><i class="fa fa-angle-left"></i></button>' +
      '<span class="header-title" id="wd-d-title">内裤</span>' +
      '<button class="wd-head-btn" id="wd-d-more" type="button" aria-label="更多"><i class="fa-solid fa-ellipsis"></i></button></div>' +
      '<div class="miss-body wd-body" id="wd-d-body"></div>'
    detail._itemId = itemId
    detail._pending = new Set()
    detail._render = () => renderDetail(page, detail)
    detail.querySelector('#wd-d-back').addEventListener('click', () => { window.closePage('wardrobe-detail'); refresh(page) })
    detail.querySelector('#wd-d-more').addEventListener('click', () => {
      const it = st.data.items.find(i => i.id === itemId)
      if (!it) return
      const m = openModal('<div class="wd-modal-title">' + esc(it.name) + '</div><button class="wd-btn wd-field" type="button" data-m="edit">编辑信息 / 换照片</button><button class="wd-btn danger wd-field" type="button" data-m="del">删除这条</button>')
      m.modal.addEventListener('click', async ev => {
        const b = ev.target.closest('[data-m]')
        if (!b) return
        m.close()
        if (b.dataset.m === 'edit') openItemForm(page, it)
        else if (await confirmBox('删除「' + it.name + '」？照片、已穿记录和备注都会一起删除。', '删除')) {
          await deleteItems(st.uid, [it.id])
          window.closePage('wardrobe-detail')
          refresh(page)
        }
      })
    })
    detail.querySelector('#wd-d-body').addEventListener('click', ev => onDetailClick(page, detail, ev))
    window.openPage(detail)
    await renderDetail(page, detail)
  }
  async function renderDetail(page, detail) {
    const st = page._wd
    const data = await wdLoad(st.uid)
    st.data = data
    const it = data.items.find(i => i.id === detail._itemId)
    if (!it) { window.closePage('wardrobe-detail'); return }
    const owner = await db.characters.get(st.uid)
    const userName = String(owner?.nick || owner?.name || '').trim() || '我'
    const roleName = st.role?.name || 'TA'
    detail._names = { userName, roleName }
    detail.querySelector('#wd-d-title').textContent = it.name
    const meta = [it.color, it.material, it.fit, KINDS[it.kind]].filter(Boolean).join(' · ')
    const notesById = new Map(it.notes.map(n => [String(n.id), n]))
    const nameOf = n => (n.fromType === 'role' ? roleName : userName)
    let html = '<div class="wd-hero" id="wd-hero">' + (it.photos[0]?.thumb ? '<img src="' + esc(it.photos[0].thumb) + '" alt="">' : '<i class="fa-regular fa-image"></i>') + '</div>' +
      '<div class="wd-box" style="margin-top:0">' + esc(meta) + '<br>穿过 ' + it.wears.length + ' 次' + (it.wears[0] ? '，最近一次 ' + esc(it.wears[0].date) : '') + '</div>' +
      '<div class="wd-seg">' + Object.keys(STATUS).map(k => '<button type="button" data-act="status" data-v="' + k + '" class="' + (it.status === k ? 'on' : '') + '">' + STATUS[k] + '</button>').join('') + '</div>' +
      '<div class="wd-row" style="gap:8px;flex-wrap:wrap"><button class="wd-btn pri" type="button" data-act="wear-today">今天穿这条</button><button class="wd-btn" type="button" data-act="wear-add">上传已穿照片</button><button class="wd-btn" type="button" data-act="share">转发到聊天</button></div>' +
      '<div class="wd-sec"><span>已穿记录 · ' + it.wears.length + '</span></div>'
    if (!it.wears.length) html += '<div class="wd-box">还没有记录</div>'
    it.wears.forEach(w => {
      html += '<div class="wd-wear"><div class="wd-wear-head"><span>' + esc(longDay(w.date)) + '</span><span style="flex:1"></span><button class="wd-btn" type="button" data-act="wear-desc" data-wear="' + esc(w.id) + '" style="padding:3px 10px;font-size:12px">' + (w.desc ? '改描述' : '加描述') + '</button><button class="wd-btn danger" type="button" data-act="wear-del" data-wear="' + esc(w.id) + '" style="padding:3px 10px;font-size:12px">删除</button></div>' +
        (w.desc ? '<div style="font-size:13px;line-height:1.6;margin-bottom:6px">' + esc(w.desc) + '</div>' : '') +
        (w.photos.length ? '<div class="wd-thumbs">' + w.photos.map(p => '<img src="' + esc(p.thumb) + '" alt="" data-act="wearphoto" data-wear="' + esc(w.id) + '" data-photo="' + esc(p.id) + '">').join('') + '</div>' : '<div style="font-size:12px;color:var(--c-hint,#999)">只记了日期，没有照片</div>') + '</div>'
    })
    html += '<div class="wd-sec"><span>备注 · ' + it.notes.length + '</span></div>' +
      '<div class="wd-row" style="gap:8px"><button class="wd-btn" type="button" data-act="note-add">写备注</button><button class="wd-btn" type="button" data-act="note-ai" data-note=""' + (detail._pending.has('item') ? ' disabled' : '') + '>' + (detail._pending.has('item') ? roleName + ' 正在写…' : '让 ' + esc(roleName) + ' 评论') + '</button></div>'
    if (!it.notes.length) html += '<div class="wd-box">你和 ' + esc(roleName) + ' 都可以在这里留备注、互相回复。</div>'
    it.notes.forEach(n => {
      const parent = n.replyToId ? notesById.get(String(n.replyToId)) : null
      const busy = detail._pending.has(String(n.id))
      html += '<div class="wd-note ' + n.fromType + (parent ? ' reply' : '') + '"><div class="wd-note-top">' + esc(nameOf(n)) + (parent ? ' 回复 ' + esc(nameOf(parent)) : '') + ' · ' + esc(new Date(n.createdAt).toLocaleString()) + '</div>' + esc(n.comment) +
        '<div class="wd-note-act"><button type="button" data-act="note-reply" data-note="' + esc(n.id) + '">回复</button>' +
        '<button type="button" data-act="note-ai" data-note="' + esc(n.id) + '"' + (busy ? ' disabled' : '') + '>' + (busy ? roleName + ' 正在写…' : '让 ' + esc(roleName) + ' 回复') + '</button>' +
        '<button type="button" class="del" data-act="note-del" data-note="' + esc(n.id) + '">删除</button></div></div>'
    })
    const body = detail.querySelector('#wd-d-body')
    const keep = body.scrollTop
    body.innerHTML = html
    body.scrollTop = keep
    if (it.photos[0]) {
      wdGetPhoto(st.uid, it.photos[0].id).then(src => {
        const img = body.querySelector('#wd-hero img')
        if (src && img) img.src = src
      })
    }
  }
  async function onDetailClick(page, detail, ev) {
    const st = page._wd
    const t = ev.target.closest('[data-act]')
    if (!t) return
    const act = t.dataset.act
    const itemId = detail._itemId
    const rerender = () => renderDetail(page, detail)
    if (act === 'status') {
      await wdUpdate(st.uid, d => { const it = d.items.find(i => i.id === itemId); if (it) { it.status = t.dataset.v; it.statusAt = Date.now() } })
      rerender()
    } else if (act === 'wear-today') {
      const it = st.data.items.find(i => i.id === itemId)
      if (it && it.status === 'drying' && !(await confirmBox('这条还标着“晾干中”，确定今天就穿它？', '确定穿'))) return
      await markWorn(st.uid, itemId, dayOf(Date.now()))
      toast('记下了，今天穿这条')
      rerender()
    } else if (act === 'share') {
      const it = st.data.items.find(i => i.id === itemId)
      if (!it) return
      if (!window.wdSendToChat) { toast('需要先更新 wechat.js 才能转发'); return }
      if (!st.friends.length) { toast('还没有好友可以转发'); return }
      const m = openModal('<div class="wd-modal-title">把「' + esc(it.name) + '」转发给谁</div>' + st.friends.map(f => '<button class="wd-btn wd-field" type="button" data-to="' + esc(f.id) + '">' + esc(f.name) + '</button>').join(''))
      m.modal.addEventListener('click', async e => {
        const b = e.target.closest('[data-to]')
        if (!b) return
        const f = st.friends.find(x => String(x.id) === b.dataset.to)
        m.close()
        try { await window.wdSendToChat(f.id, shareContent(it)); toast('已转发给 ' + f.name) } catch (err) { toast('转发失败（' + WD_BUILD + '）：' + (err.message || err)) }
      })
    } else if (act === 'wear-add') {
      const it = st.data.items.find(i => i.id === itemId)
      if (it) openWearForm(page, it, detail)
    } else if (act === 'wear-desc') {
      const cur = (st.data.items.find(i => i.id === itemId)?.wears.find(x => x.id === t.dataset.wear)?.desc) || ''
      const v = await textBox('这天的文字描述', '给不能看图的模型看，比如：浅粉色棉质三角，有点起球', cur, true)
      if (v === null) return
      await wdUpdate(st.uid, d => {
        const w = d.items.find(i => i.id === itemId)?.wears.find(x => x.id === t.dataset.wear)
        if (w) w.desc = v.slice(0, 200)
      })
      rerender()
    } else if (act === 'wear-del') {
      if (!(await confirmBox('删除这天的记录和照片？', '删除'))) return
      const ids = []
      await wdUpdate(st.uid, d => {
        const it = d.items.find(i => i.id === itemId)
        if (!it) return
        const w = it.wears.find(x => x.id === t.dataset.wear)
        if (w) w.photos.forEach(p => ids.push(p.id))
        it.wears = it.wears.filter(x => x.id !== t.dataset.wear)
      })
      await wdDeletePhotos(st.uid, ids)
      rerender()
    } else if (act === 'wearphoto') {
      const src = await wdGetPhoto(st.uid, t.dataset.photo)
      if (!src) return
      openViewer(src, async () => {
        await wdUpdate(st.uid, d => {
          const it = d.items.find(i => i.id === itemId)
          const w = it && it.wears.find(x => x.id === t.dataset.wear)
          if (w) w.photos = w.photos.filter(p => p.id !== t.dataset.photo)
        })
        await wdDeletePhotos(st.uid, [t.dataset.photo])
        rerender()
      })
    } else if (act === 'note-add' || act === 'note-reply') {
      const replyTo = act === 'note-reply' ? t.dataset.note : null
      const text = await textBox(replyTo ? '回复备注' : '写备注', '想对这条说点什么…', '')
      if (!text) return
      const userName = detail._names.userName
      await wdUpdate(st.uid, d => {
        const it = d.items.find(i => i.id === itemId)
        if (!it) return
        it.notes.push({ id: mkId('note'), comment: text, fromType: 'self', fromName: userName, fromId: st.uid, replyToId: replyTo, createdAt: Date.now() })
      })
      rerender()
    } else if (act === 'note-del') {
      if (!(await confirmBox('删除这条备注？它下面的回复也会一起删除。', '删除'))) return
      await wdUpdate(st.uid, d => {
        const it = d.items.find(i => i.id === itemId)
        if (!it) return
        const gone = new Set([String(t.dataset.note)])
        let grew = true
        while (grew) {
          grew = false
          it.notes.forEach(n => { if (n.replyToId && gone.has(String(n.replyToId)) && !gone.has(String(n.id))) { gone.add(String(n.id)); grew = true } })
        }
        it.notes = it.notes.filter(n => !gone.has(String(n.id)))
      })
      rerender()
    } else if (act === 'note-ai') {
      aiNote(page, detail, t.dataset.note || '')
    }
  }

  // ===== 让 TA 回复备注 =====
  async function aiNote(page, detail, targetNoteId) {
    const st = page._wd
    if (!window.callAI) { toast('请先在设置里配置 API'); return }
    if (!st.role) { toast('还没有好友可以回复'); return }
    const key = targetNoteId ? String(targetNoteId) : 'item'
    if (detail._pending.has(key)) return
    detail._pending.add(key)
    renderDetail(page, detail)
    try {
      const uid = st.uid
      const charId = st.role.id
      const data = await wdLoad(uid)
      const it = data.items.find(i => i.id === detail._itemId)
      if (!it) return
      const target = targetNoteId ? it.notes.find(n => String(n.id) === String(targetNoteId)) : null
      if (targetNoteId && !target) return
      const char = await db.characters.get(charId)
      if (!char) throw new Error('角色不存在')
      const owner = await db.characters.get(uid)
      const userName = String(owner?.nick || owner?.name || '').trim() || '她'
      const charName = String(char.nick || char.name || '').trim() || '我'
      const friendName = st.role.name
      const names = { userName, charName }
      const persona = resolvePh(char.description, names).trim()
      const nameOf = n => (n.fromType === 'role' ? friendName : userName)
      const today = dayOf(Date.now())
      const system = '现在你就是「' + friendName + '」这个人' + (char.role ? '，' + String(char.role).trim() : '') + '。这是你的设定：\n' + (persona || '暂无额外设定。') + '\n\n' +
        '你和「' + userName + '」共用一个私密的“内裤衣橱”小程序，里面记着' + userName + '每条内裤的信息、穿过的日子和照片，每条下面可以留备注，你们双方都可以评论、互相回复。现在你要在其中一条下面留一条备注。要求：\n' +
        '· 用「我」的口吻，像平时和' + userName + '说话那样，自然、简短，一两句话，最多 80 字。\n' +
        '· 这是你们之间私密亲昵的小空间，语气按你们平时的关系来，但保持克制得体，不要露骨，不要色情描写。\n' +
        '· 你看不到照片，只知道下面的文字信息和穿过的日期；没提到的细节不要编。\n' +
        '· 只输出这条备注的正文，不要名字前缀、引号、标题、日期，也不要任何解释。\n' +
        '· 不要重复已有备注的说法，不要套话，不要总结升华。'
      const parts = ['【这条内裤】\n名字：' + it.name + '\n' + [it.color && '颜色：' + it.color, it.material && '材质：' + it.material, it.fit && '版型：' + it.fit, '类型：' + KINDS[it.kind], '当前状态：' + STATUS[it.status]].filter(Boolean).join('\n') +
        '\n穿过 ' + it.wears.length + ' 次' + (it.wears.length ? '，最近几次：' + it.wears.slice(0, 5).map(w => w.date + (w.desc ? '（' + w.desc + '）' : '')).join('、') : '')]
      if (data.prefs.shareCycle) parts.push('【' + userName + '今天的周期情况】' + cycleStatus(data, today).text)
      if (it.notes.length) {
        parts.push('【这条下已有的备注】（按时间先后）\n' + it.notes.map(n => {
          const parent = n.replyToId ? it.notes.find(x => String(x.id) === String(n.replyToId)) : null
          return '- ' + nameOf(n) + (parent ? ' 回复 ' + nameOf(parent) : '') + '：' + resolvePh(n.comment, names)
        }).join('\n'))
      }
      parts.push(target
        ? (target.fromType === 'role' ? '【任务】接着你自己之前的这条备注，再补一句：「' + resolvePh(target.comment, names) + '」' : '【任务】回复' + userName + '的这条备注：「' + resolvePh(target.comment, names) + '」')
        : '【任务】对这条内裤本身留一条备注。')
      try {
        const chat = await db.chats.where('[ownerUid+charId]').equals([uid, charId]).first()
        if (chat) {
          const rows = (await db.messages.where('chatId').equals(chat.id).reverse().limit(8).toArray()).reverse()
          const lines = rows.filter(r => typeof r.content === 'string' && !r.content.startsWith('__') && r.content.trim())
            .map(r => (r.role === 'user' ? userName : charName) + '：' + r.content.trim().slice(0, 60))
          if (lines.length) parts.push('以下只是供你参考的背景，别照搬：\n【最近的线上聊天】\n' + lines.join('\n'))
        }
      } catch (_) {}
      const opts = { system }
      if (window.getAITemperaturePreset) {
        const temp = await window.getAITemperaturePreset('icityDiary')
        if (temp !== undefined && temp !== null) opts.temperature = temp
      }
      const raw = await window.callAI([{ role: 'user', content: parts.join('\n\n') }], opts)
      let text = String(raw == null ? '' : raw).replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
      if (text.startsWith('```')) text = text.replace(/^```(?:\w+)?\s*/, '').replace(/\s*```$/, '').trim()
      text = text.replace(new RegExp('^(?:' + [friendName, charName].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\s*[:：]\\s*'), '')
        .replace(/^["“「『]+|["”」』]+$/g, '').trim().slice(0, 300)
      if (!text) throw new Error('AI 没有返回内容，请重试')
      await wdUpdate(uid, d => {
        const it2 = d.items.find(i => i.id === detail._itemId)
        if (!it2) return
        if (target && !it2.notes.some(n => String(n.id) === String(target.id))) return
        it2.notes.push({ id: mkId('note'), comment: text, fromType: 'role', fromName: friendName, fromId: charId, replyToId: target ? target.id : null, createdAt: Date.now() })
      })
    } catch (e) {
      toast('回复失败：' + (e?.message || e))
    } finally {
      detail._pending.delete(key)
      if (document.body.contains(detail)) renderDetail(page, detail)
    }
  }

  // ===== 转发：把一条内裤的信息发进聊天（带缩略图，点开看详情）=====
  function shareContent(it) {
    const meta = [it.color, it.material, it.fit].filter(Boolean).join(' · ')
    return '__PANTY__' + JSON.stringify({ k: 'share', i: it.id, nm: it.name, mt: meta, th: (it.photos[0] && it.photos[0].thumb) || '' })
  }
  async function openItemModal(opts) {
    injectStyle()
    const uid = opts.uid || await wdOwnerUid()
    const data = uid ? await wdLoad(uid) : null
    const it = data && data.items.find(i => i.id === opts.itemId)
    const snap = opts.snapshot || {}
    const src = it && it.photos[0] ? ((await wdGetPhoto(uid, it.photos[0].id)) || it.photos[0].thumb) : (snap.th || '')
    const m = openModal('<div class="wd-modal-title">内裤衣橱</div>' +
      '<div class="wd-hero" style="margin:6px 0;max-height:46vh">' + (src ? '<img src="' + esc(src) + '" alt="">' : '<i class="fa-regular fa-image"></i>') + '</div>' +
      '<div class="wd-pick-name">' + esc(it ? it.name : (snap.nm || '内裤')) + '</div>' +
      '<div class="wd-pick-meta">' + esc(it ? [it.color, it.material, it.fit, KINDS[it.kind]].filter(Boolean).join(' · ') : (snap.mt || '')) +
      (it ? '<br>状态：' + STATUS[it.status] + '，穿过 ' + it.wears.length + ' 次' : '<br>这条已经不在库里了（只剩分享时的信息）') + '</div>' +
      '<div class="wd-modal-actions"><button class="wd-btn" type="button" data-p="close">关闭</button>' + (it ? '<button class="wd-btn pri" type="button" data-p="lib">去内裤衣橱</button>' : '') + '</div>')
    m.modal.addEventListener('click', ev => {
      const b = ev.target.closest('[data-p]')
      if (!b) return
      m.close()
      if (b.dataset.p === 'lib') window.showWardrobePage()
    })
  }

  // ===== 今日页面：加号菜单 / 点角色发来的卡片都到这里（当天的内容，和“库存”分开）=====
  function mockCardHTML(kind) {
    const peek = kind === 'peek'
    return '<div class="msg-card panty-card" style="width:224px;max-width:100%;border-radius:14px;overflow:hidden;background:var(--c-card,#fff);border:1px solid rgba(127,127,127,.22);text-align:left">' +
      '<div style="padding:8px 12px;font-size:12px;color:#8a8a8a;display:flex;gap:6px;align-items:center"><i class="fa-solid fa-shirt"></i><span>内裤衣橱</span><span style="margin-left:auto">小程序</span></div>' +
      '<div style="padding:10px 12px 12px;border-top:1px solid rgba(127,127,127,.15)"><div style="font-size:15px;font-weight:600;margin-bottom:4px">' + (peek ? '想看看你今天的状态' : '今日挑选') + '</div>' +
      '<div style="font-size:12px;color:#8a8a8a;line-height:1.5">' + (peek ? '今天忙吗？' : '点开才能看到～') + '</div>' +
      '<div style="margin-top:8px;font-size:12px;color:var(--c-accent,#07c160)">点开 ›</div></div></div>'
  }
  async function openToday(opts) {
    opts = opts || {}
    if (document.getElementById('wardrobe-today')) return
    injectStyle()
    const uid = opts.uid || await wdOwnerUid()
    if (!uid) { toast('没有找到当前账号'); return }
    const day = opts.day || dayOf(Date.now())
    const preview = !!opts.preview
    const roleName = opts.roleName || 'TA'
    let data = await wdLoad(uid)
    const page = document.createElement('div')
    page.id = 'wardrobe-today'
    page.className = 'full-page miss-page wd-page'
    page.innerHTML = '<div class="page-header miss-header"><button class="header-back" id="wd-t-back" type="button"><i class="fa fa-angle-left"></i></button><span class="header-title">今日内裤</span><span style="width:34px"></span></div>' +
      '<div class="miss-body wd-body" id="wd-t-body"></div>' +
      '<input type="file" accept="image/*" multiple id="wd-t-lib" hidden><input type="file" accept="image/*" capture="environment" id="wd-t-cam" hidden>'
    const S = { chosen: null, files: [], send: !!opts.sendToChat, desc: '', busy: false }
    const pk0 = data.picks[day]?.pick
    if (pk0 && data.items.some(i => i.id === pk0.itemId)) S.chosen = pk0.wornItemId && data.items.some(i => i.id === pk0.wornItemId) ? pk0.wornItemId : pk0.itemId
    else {
      const w = data.items.find(i => i.wears.some(x => x.date === day))
      if (w) S.chosen = w.id
      else if (preview) { const r = data.items.find(i => i.status === 'ready') || data.items[0]; if (r) S.chosen = r.id }
    }
    if (!preview && pk0 && !pk0.opened) {
      await wdUpdate(uid, d => { const x = d.picks[day]?.pick; if (x) x.opened = true })
      if (opts.onOpened) { try { opts.onOpened() } catch (_) {} }
    }
    const q = s => page.querySelector(s)
    function render() {
      const it = S.chosen && data.items.find(i => i.id === S.chosen)
      const pk = data.picks[day]?.pick
      const todayWear = it && it.wears.find(w => w.date === day)
      let h = ''
      if (preview) h += '<div class="wd-box">预览：角色发来的卡片在聊天里是下面这样，点开就是这个页面。这里的操作都不会保存。</div><div class="wd-mock">' + mockCardHTML('pick') + '</div><div class="wd-mock">' + mockCardHTML('peek') + '</div>'
      h += '<div class="wd-sec"><span>' + esc(longDay(day)) + '</span></div>'
      if (it) {
        const swapped = pk && pk.itemId !== it.id ? data.items.find(i => i.id === pk.itemId) : null
        h += '<div class="wd-box"><b>' + esc(roleName) + '</b> 今天选择了这条：<b>【' + esc(it.name) + '】</b>' + (swapped ? '<br>（你换成了这条，原本 TA 挑的是「' + esc(swapped.name) + '」）' : '') + '</div>' +
          '<div class="wd-hero" style="max-height:44vh">' + (it.photos[0]?.thumb ? '<img id="wd-t-hero" src="' + esc(it.photos[0].thumb) + '" alt="">' : '<i class="fa-regular fa-image"></i>') + '</div>' +
          '<div class="wd-pick-meta" style="margin:0 12px">' + esc([it.color, it.material, it.fit, KINDS[it.kind]].filter(Boolean).join(' · ')) + '　状态：' + STATUS[it.status] + '</div>' +
          (pk && pk.itemId === it.id && pk.note ? '<div class="wd-pick-say" style="margin:8px 12px">' + esc(pk.note) + '</div>' : '')
        h += '<div class="wd-row" style="gap:8px;margin-top:8px"><button class="wd-btn" type="button" data-t="swap">换一条</button>' + (!pk && opts.askRolePick ? '<button class="wd-btn" type="button" data-t="ask">让 ' + esc(roleName) + ' 帮我挑</button>' : '') + '</div>'
      } else {
        h += '<div class="wd-box">' + esc(roleName) + ' 今天还没有挑。</div><div class="wd-row" style="gap:8px">' +
          (opts.askRolePick ? '<button class="wd-btn pri" type="button" data-t="ask">让 ' + esc(roleName) + ' 帮我挑</button>' : '') + '<button class="wd-btn" type="button" data-t="swap">我自己选</button></div>'
      }
      h += '<div class="wd-sec"><span>来上传今天的内裤照片吧～</span></div><div class="wd-box">' +
        (todayWear && todayWear.photos.length ? '<div style="margin-bottom:6px">今天已经存了 ' + todayWear.photos.length + ' 张：</div><div class="wd-thumbs" style="margin-bottom:8px">' + todayWear.photos.map(p => '<img src="' + esc(p.thumb) + '" alt="">').join('') + '</div>' : '') +
        (S.files.length ? '<div class="wd-thumbs" style="margin-bottom:8px">' + S.files.map((f, i) => '<span style="position:relative"><img alt="" src="' + URL.createObjectURL(f) + '"><a data-t="rm" data-i="' + i + '" style="position:absolute;top:2px;right:6px;color:#fff;background:rgba(0,0,0,.55);border-radius:50%;width:18px;height:18px;text-align:center;line-height:18px;font-size:12px">×</a></span>').join('') + '</div>' : '') +
        '<div class="wd-row" style="padding:0;gap:8px"><button class="wd-btn" type="button" data-t="lib">上传图库（可多选）</button><button class="wd-btn" type="button" data-t="cam">拍照</button></div>' +
        '<div style="margin-top:6px;font-size:12px;color:var(--c-hint,#999)">最多 6 张；不传照片也可以，只记这天穿了它。</div>' +
        '<textarea class="input-field wd-field" id="wd-t-desc" rows="2" maxlength="120" placeholder="用一两句话描述今天的照片（给不能看图的模型看，会随照片一起发给 TA，也存进记录）">' + esc(S.desc) + '</textarea></div>'
      if (opts.sendToChat) h += '<label class="wd-toggle"><span>同时发到聊天给 ' + esc(roleName) + ' 看<small>默认会发（照片已压缩得很小）；不想发就取消勾选，只存档</small></span><input type="checkbox" id="wd-t-send"' + (S.send ? ' checked' : '') + '></label>'
      h += '<div class="wd-row" style="margin:14px 0 24px"><button class="wd-btn pri" type="button" data-t="confirm" style="flex:1;padding:12px"' + ((!it || preview || S.busy) ? ' disabled' : '') + '>' + (todayWear ? '追加照片，保持待洗' : '确定穿这条，存入已穿记录（默认待洗）') + '</button></div>'
      q('#wd-t-body').innerHTML = h
      if (it && it.photos[0]) wdGetPhoto(uid, it.photos[0].id).then(src => { const img = q('#wd-t-hero'); if (src && img) img.src = src })
    }
    const addFiles = list => { Array.from(list || []).forEach(f => { if (S.files.length < 6) S.files.push(f) }); render() }
    q('#wd-t-lib').addEventListener('change', e => { addFiles(e.target.files); e.target.value = '' })
    q('#wd-t-cam').addEventListener('change', e => { addFiles(e.target.files); e.target.value = '' })
    q('#wd-t-back').addEventListener('click', () => window.closePage('wardrobe-today'))
    q('#wd-t-body').addEventListener('change', e => { if (e.target.id === 'wd-t-send') S.send = e.target.checked })
    q('#wd-t-body').addEventListener('input', e => { if (e.target.id === 'wd-t-desc') S.desc = e.target.value })
    q('#wd-t-body').addEventListener('click', async ev => {
      const b = ev.target.closest('[data-t]')
      if (!b) return
      const a = b.dataset.t
      if (a === 'lib') q('#wd-t-lib').click()
      else if (a === 'cam') q('#wd-t-cam').click()
      else if (a === 'rm') { S.files.splice(Number(b.dataset.i), 1); render() }
      else if (a === 'ask') {
        if (preview || !opts.askRolePick) return
        const ok = await opts.askRolePick()
        if (ok) window.closePage('wardrobe-today')
      } else if (a === 'swap') {
        data = await wdLoad(uid)
        const wornToday = new Set(data.items.filter(i => i.wears.some(w => w.date === day)).map(i => i.id))
        const el = eligible(data, day)
        const ids = new Set(el.list.map(i => i.id))
        const list = data.items.filter(i => i.status === 'ready' && !wornToday.has(i.id)).sort((x, y) => (ids.has(y.id) ? 1 : 0) - (ids.has(x.id) ? 1 : 0))
        if (!list.length) { toast('库里现在没有“可穿”的，先去收回晾干的'); return }
        const m = openModal('<div class="wd-modal-title">选一条（' + esc(el.rule) + '）</div>' + list.map(i => '<button class="wd-btn wd-field" type="button" data-sw="' + esc(i.id) + '" style="text-align:left">' + esc(i.name) + '　<small style="color:var(--c-hint,#999)">' + esc([i.color, i.material, i.fit, KINDS[i.kind]].filter(Boolean).join(' · ')) + (ids.has(i.id) ? '' : '　（不在今天的推荐里）') + '</small></button>').join(''))
        m.modal.addEventListener('click', e => {
          const x = e.target.closest('[data-sw]')
          if (!x) return
          S.chosen = x.dataset.sw
          m.close()
          render()
        })
      } else if (a === 'confirm') {
        if (preview || S.busy) return
        data = await wdLoad(uid)
        const it = data.items.find(i => i.id === S.chosen)
        if (!it) { toast('先选一条'); return }
        if (it.status === 'drying' && !it.wears.some(w => w.date === day) && !(await confirmBox('这条还标着“晾干中”，确定穿它？', '确定穿'))) return
        S.busy = true
        render()
        try {
          const photos = []
          const fulls = []
          const descText = S.desc.trim()
          for (const f of S.files) {
            const r = await processFile(f)
            photos.push({ id: await wdSavePhoto(uid, r.full), thumb: r.thumb })
            fulls.push(r.chat)
          }
          await wdUpdate(uid, d => {
            const x = d.items.find(i => i.id === it.id)
            if (!x) return
            const hit = x.wears.find(w => w.date === day)
            if (hit) { hit.photos = hit.photos.concat(photos); if (descText) hit.desc = [hit.desc, descText].filter(Boolean).join('；').slice(0, 200) }
            else x.wears.push({ id: mkId('wear'), date: day, photos, desc: descText, createdAt: Date.now() })
            x.status = 'laundry'
            x.statusAt = Date.now()
            const e = d.picks[day] = d.picks[day] || { pick: null, peek: null }
            if (e.pick) { e.pick.worn = true; e.pick.wornItemId = it.id }
          })
          if (S.send && opts.sendToChat) {
            const meta = [it.color, it.material, it.fit].filter(Boolean).join('/')
            const text = '今天穿这条：【' + it.name + '】' + (meta ? '（' + meta + '）' : '') + (!fulls.length && descText ? '。' + descText : '')
            try { await opts.sendToChat({ text, photos: fulls, desc: descText }) } catch (e2) { toast('存档成功，但发到聊天失败：' + (e2.message || e2)) }
          }
          toast('已存入已穿记录，状态：待洗')
          window.closePage('wardrobe-today')
        } catch (e3) {
          S.busy = false
          render()
          toast('保存失败：' + (e3.message || e3))
        }
      }
    })
    window.openPage(page)
    render()
  }

  // ===== 聊天里的“小程序卡片”：点开才看到 =====
  async function userNameOf(uid) {
    const owner = await db.characters.get(uid)
    return String(owner?.nick || owner?.name || '').trim() || '她'
  }
  async function openPickModal(opts) {
    injectStyle()
    const uid = opts.uid || await wdOwnerUid()
    if (!uid) return
    const data = await wdLoad(uid)
    const e = data.picks[opts.day]?.pick
    if (!e) { toast('这条挑选记录找不到了'); return }
    const it = data.items.find(i => i.id === e.itemId)
    if (!it) { toast('这条内裤已经从库里删掉了'); return }
    if (!e.opened) {
      await wdUpdate(uid, d => { const x = d.picks[opts.day]?.pick; if (x) x.opened = true })
      if (opts.onOpened) { try { opts.onOpened() } catch (_) {} }
    }
    const src = it.photos[0] ? ((await wdGetPhoto(uid, it.photos[0].id)) || it.photos[0].thumb) : ''
    const roleName = opts.roleName || 'TA'
    const meta = [it.color, it.material, it.fit, KINDS[it.kind]].filter(Boolean).join(' · ')
    const m = openModal('<div class="wd-modal-title">' + esc(longDay(opts.day)) + ' · ' + esc(roleName) + ' 给你挑的</div>' +
      '<div class="wd-hero" style="margin:6px 0;max-height:46vh">' + (src ? '<img src="' + esc(src) + '" alt="">' : '<i class="fa-regular fa-image"></i>') + '</div>' +
      '<div class="wd-pick-name">' + esc(it.name) + '</div><div class="wd-pick-meta">' + esc(meta) +
      (it.status !== 'ready' ? '<br><span style="color:var(--c-red,#e5484d)">现在标着“' + STATUS[it.status] + '”，穿之前先确认干了</span>' : '') + '</div>' +
      (e.note ? '<div class="wd-pick-say">' + esc(e.note) + '</div>' : '') +
      '<div class="wd-modal-actions"><button class="wd-btn" type="button" data-p="close">关闭</button><button class="wd-btn" type="button" data-p="lib">去内裤衣橱</button>' +
      (e.worn ? '<button class="wd-btn" type="button" disabled>已记为穿了</button>' : '<button class="wd-btn pri" type="button" data-p="wear">今天穿这条</button>') + '</div>')
    m.modal.addEventListener('click', async ev => {
      const b = ev.target.closest('[data-p]')
      if (!b) return
      if (b.dataset.p === 'close') m.close()
      else if (b.dataset.p === 'lib') { m.close(); window.showWardrobePage() }
      else if (b.dataset.p === 'wear') {
        await markWorn(uid, it.id, opts.day)
        toast('记下了，今天穿这条')
        m.close()
        if (opts.onWorn) { try { opts.onWorn(it) } catch (_) {} }
      }
    })
  }
  const PEEK_TAGS = ['一切正常', '量有点多', '有点不舒服', '很累', '不太想给看']
  async function openPeekModal(opts) {
    injectStyle()
    const uid = opts.uid || await wdOwnerUid()
    if (uid) {
      await wdUpdate(uid, d => { const x = d.picks[opts.day]?.peek; if (x) x.opened = true })
      if (opts.onOpened) { try { opts.onOpened() } catch (_) {} }
    }
    const roleName = opts.roleName || 'TA'
    const picked = new Set()
    let photo = ''
    const m = openModal('<div class="wd-modal-title">' + esc(roleName) + ' 想看看你今天的状态</div>' +
      (opts.note ? '<div class="wd-pick-say">' + esc(opts.note) + '</div>' : '') +
      '<div class="wd-form-row">选几个词（可多选），不想回应就直接关掉</div>' +
      '<div class="wd-chips" style="padding:4px 0;flex-wrap:wrap">' + PEEK_TAGS.map(t => '<button type="button" class="wd-chip" data-tag="' + esc(t) + '">' + esc(t) + '</button>').join('') + '</div>' +
      '<textarea class="input-field wd-field" id="wd-pk-text" rows="2" maxlength="120" placeholder="想补充的话（可不写）"></textarea>' +
      '<div class="wd-preview"><div class="box" id="wd-pk-box"><i class="fa-solid fa-image"></i></div><div><button class="wd-btn" type="button" data-p="photo">附一张照片（可选）</button></div></div>' +
      '<input type="file" accept="image/*" id="wd-pk-file" hidden>' +
      '<div class="wd-modal-actions"><button class="wd-btn" type="button" data-p="close">先不了</button><button class="wd-btn pri" type="button" data-p="send">发给 TA</button></div>')
    const q = s => m.modal.querySelector(s)
    q('#wd-pk-file').addEventListener('change', async e => {
      const f = e.target.files[0]
      if (!f) return
      try {
        const img = await loadImageFromFile(f)
        photo = resizeToDataURL(img, WD_CHAT_MAX, WD_CHAT_Q)
        q('#wd-pk-box').innerHTML = '<img src="' + photo + '" alt="">'
      } catch (_) { toast('图片读取失败') }
    })
    m.modal.addEventListener('click', async ev => {
      const tag = ev.target.closest('[data-tag]')
      if (tag) {
        const v = tag.dataset.tag
        picked.has(v) ? picked.delete(v) : picked.add(v)
        tag.classList.toggle('on', picked.has(v))
        return
      }
      const b = ev.target.closest('[data-p]')
      if (!b) return
      if (b.dataset.p === 'close') m.close()
      else if (b.dataset.p === 'photo') q('#wd-pk-file').click()
      else if (b.dataset.p === 'send') {
        const extra = q('#wd-pk-text').value.trim()
        if (!picked.size && !extra && !photo) { toast('选个词或写点什么，也可以直接关掉'); return }
        const text = (picked.size ? Array.from(picked).join('、') : '') + (extra ? (picked.size ? '。' : '') + extra : '')
        if (uid) await wdUpdate(uid, d => { const x = d.picks[opts.day]?.peek; if (x) x.reply = text || '（发了一张照片）' })
        m.close()
        if (opts.onSend) { try { await opts.onSend({ text, photo }) } catch (e2) { toast('发送失败：' + (e2?.message || e2)) } }
      }
    })
  }

  // ===== 对外接口（聊天提示词 / 卡片 / 回复解析）=====
  function cardContent(kind, day, note, charId) {
    return '__PANTY__' + JSON.stringify({ k: kind, d: day, n: String(note || ''), c: charId ?? null })
  }
  // 给聊天系统提示词用。proactive=true 表示这是角色“主动发消息”的那一轮
  async function promptFor(opts) {
    opts = opts || {}
    const uid = await wdOwnerUid()
    if (!uid) return null
    const data = await wdLoad(uid)
    const p = data.prefs
    if (!p.enabled) return null
    const userName = await userNameOf(uid)
    const day = dayOf(Date.now())
    const e = data.picks[day] || {}
    const lines = []
    if (p.shareCycle && p.shareFertile && cycleStatus(data, day).fertileText && data.cycle.periods.length >= 2) lines.push(cycleStatus(data, day).fertileText + '。（只是日历法估算，不是避孕依据；她愿意让你知道是出于信任，怎么回应由你按和她的关系自己拿捏，不要追问、不要施压。）')
    if (p.shareCycle && data.cycle.periods.length) lines.push('今天的周期情况：' + cycleStatus(data, day).text + '（这是' + userName + '主动同意让你知道的，关心时自然带到，不要每句都提）。')
    const pkItem = e.pick && data.items.find(i => i.id === e.pick.itemId)
    if (pkItem) {
      const swapped = e.pick.wornItemId && e.pick.wornItemId !== e.pick.itemId ? data.items.find(i => i.id === e.pick.wornItemId) : null
      lines.push('今天你已经替' + userName + '挑过一条内裤（卡片已发，她' + (e.pick.worn ? (swapped ? '最后换成了另一条「' + swapped.name + '」穿上了' : '已确认穿上了') : '还没确认穿') + '），不要再重复挑。')
    }
    let req = null
    let formatText = ''
    if ((opts.proactive || opts.force) && data.items.length) {
      const plan = window.ScheduleCtx && window.ScheduleCtx.hasPlanToday ? await window.ScheduleCtx.hasPlanToday() : { count: 0 }
      const el = eligible(data, day)
      const planDay = p.planDayPick && plan.count > 0
      const canPick = !e.pick && (!!opts.force || planDay || p.roleInitiate)
      const required = !e.pick && (!!opts.force || planDay) && el.list.length > 0
      const wornToday = data.items.some(i => i.wears.some(w => w.date === day))
      const canPeek = p.roleInitiate && !e.peek && !!(e.pick || wornToday)
      if (canPick && !el.list.length && planDay) lines.push('今天有课或日程，但内裤衣橱里没有合适能穿的（' + el.rule + '）。可以自然地提一句让' + userName + '去收衣服或看看库存，不要编造。')
      if ((canPick && el.list.length) || canPeek) {
        req = { uid, day, items: el.list, required, canPick: canPick && el.list.length > 0, canPeek, charId: opts.charId ?? null }
        if (req.canPick) {
          formatText += '\n- "panty_pick"（' + (required ? '今天必须写这个字段' : '可选，没有想法就不要写这个字段') + '）：' + userName + '有一个只有你们俩知道的私密“内裤衣橱”小程序。' +
            (opts.force ? '她刚在小程序里请你替她挑，' : (planDay ? '她今天有课或日程安排，' : '')) + '你替她挑今天穿的那条，它会作为一张“点开才能看到”的小卡片先发给她——所以你的聊天文字里不要说出挑了哪一条的颜色款式，留给她点开看。格式：{"index":候选序号整数,"note":"一句话说挑它的理由，25字内，亲昵但不露骨"}。今天的规则：' + el.rule + '。候选（只能从这里选）：\n' +
            el.list.slice(0, 20).map((i, n) => '  ' + (n + 1) + '. ' + i.name + '｜' + [i.color, i.material, i.fit, KINDS[i.kind]].filter(Boolean).join('/')).join('\n')
        }
        if (canPeek) {
          formatText += '\n- "panty_peek"（可选，每天最多一次，没有特别想看就不要写）：如果你很在意' + userName + '今天一天的状态（比如没课、在忙，或你觉得她今天不太对劲），可以发一张“想看看你今天的状态”的小卡片，由她决定回不回应。格式：{"note":"一句关心的话，25字内"}。不要强求，不要描写任何露骨内容。'
        }
      }
    }
    if (!lines.length && !req) return null
    return {
      contextText: '【内裤衣橱与周期（私密）】\n' + lines.map(l => '- ' + l).join('\n'),
      formatText,
      req
    }
  }
  async function applyReply(req, fields) {
    const out = []
    if (!req) return out
    fields = fields || {}
    if (req.canPick && req.items.length) {
      const pick = fields.panty_pick || fields.pantyPick
      let item = null
      let note = ''
      if (pick && typeof pick === 'object') {
        const idx = Number(pick.index) - 1
        if (idx >= 0 && idx < req.items.length) item = req.items[idx]
        note = String(pick.note || '').trim().slice(0, 60)
      }
      if (!item && req.required) item = req.items[Math.floor(Math.random() * req.items.length)]
      if (item) {
        let saved = false
        await wdUpdate(req.uid, d => {
          const e = d.picks[req.day] = d.picks[req.day] || { pick: null, peek: null }
          if (!e.pick) { e.pick = { itemId: item.id, note, charId: req.charId, at: Date.now(), opened: false, worn: false }; saved = true }
        })
        if (saved) out.push({ kind: 'pick', content: cardContent('pick', req.day, note, req.charId), info: '今日挑选：' + item.name + '（' + [item.color, item.fit].filter(Boolean).join('/') + '）' })
      }
    }
    const peek = fields.panty_peek || fields.pantyPeek
    if (req.canPeek && peek && typeof peek === 'object') {
      const note = String(peek.note || '').trim().slice(0, 60)
      let saved = false
      await wdUpdate(req.uid, d => {
        const e = d.picks[req.day] = d.picks[req.day] || { pick: null, peek: null }
        if (!e.peek) { e.peek = { note, charId: req.charId, at: Date.now(), opened: false, reply: '' }; saved = true }
      })
      if (saved) out.push({ kind: 'peek', content: cardContent('peek', req.day, note, req.charId), info: '想看看她今天的状态' })
    }
    return out
  }
  // 给 AI 看的卡片文字（卡片本身只有“点开才看到”，AI 要知道发过什么）
  async function cardText(payload) {
    const uid = await wdOwnerUid()
    if (!uid || !payload) return ''
    const data = await wdLoad(uid)
    const e = data.picks[payload.d]
    if (payload.k === 'peek') {
      const pe = e?.peek
      return '[你发出的“想看看你今天的状态”小卡片' + (pe?.opened ? '，她已点开' : '，她还没点开') + (pe?.reply ? '，她回应：' + pe.reply : '') + ']'
    }
    const pk = e?.pick
    const it = pk && data.items.find(i => i.id === pk.itemId)
    return '[你替她挑的今日内裤卡片：' + (it ? it.name + '（' + [it.color, it.fit].filter(Boolean).join('/') + '）' : '已删除') + (pk?.opened ? '，她已点开' : '，她还没点开') + (pk?.worn ? '，已确认穿上' : '') + ']'
  }

  window.WardrobeCtx = {
    open: () => window.showWardrobePage(),
    build: WD_BUILD,
    promptFor,
    applyReply,
    cardText,
    openPickModal,
    openPeekModal,
    openToday,
    openItemModal,
    shareContent,
    dayOf,
    // 方便调试 / 以后扩展
    _internals: { cycleStatus, eligible, parseDates, groupPeriods, importPeriods, normalize, estCycleLen, fertileWindows }
  }
})()

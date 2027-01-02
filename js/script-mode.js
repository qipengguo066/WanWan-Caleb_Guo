// script-mode.js - 想见你「剧本」：独立时间线，不读聊天/记忆/现实时间
(function () {
  'use strict'
  var HISTORY = 20
  var cache = {}, busy = {}
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] }) }
  function nameOf(c) { return (c && (c.nick || c.name)) || '' }

  window.openScriptMode = async function (ownerUid, chat) {
    var char = await window.getCharacter(chat.charId)
    var user = await db.characters.get(ownerUid)
    if (!char || !user) return window.toast('角色或账号不存在')
    var key = 'script_' + ownerUid + '_' + chat.id
    if (!cache[key]) cache[key] = ((await db.config.get(key)) || {}).value || []
    var list = cache[key]
    var cur = null, view = 'list', editing = -1
    var el = document.createElement('div')
    el.className = 'scp'
    document.body.appendChild(el)

    function save() { return db.config.put({ key: key, value: list }) }
    function who(s, r) {
      return r === 'a' ? (s.charCustom && s.charName || nameOf(char)) : (s.userCustom && s.userName || nameOf(user))
    }
    function frame(title, right, body, bar) {
      el.innerHTML = '<div class="scp-top"><button data-a="back">返回</button><b>' + esc(title) + '</b>' + (right || '<button></button>') + '</div><div class="scp-body">' + body + '</div>' + (bar || '')
    }
    function showList() {
      view = 'list'; cur = null
      frame('剧本', '<button data-a="new">新建</button>', list.map(function (s) {
        return '<button class="scp-row" data-a="open" data-id="' + s.id + '">' + esc(s.title) + '<small>' + s.msgs.length + ' 段</small></button>'
      }).join('') || '<small>还没有剧本。点右上角「新建」，开一条新的时间线。</small>')
    }
    function person(k, label, card) {
      var on = cur[k + 'Custom']
      return '<label>' + label + '</label><select data-k="' + k + 'Custom"><option value="">用现有的：' + esc(nameOf(card)) + '</option><option value="1"' + (on ? ' selected' : '') + '>这个剧本自己写</option></select>' +
        '<div ' + (on ? '' : 'hidden') + '><label>在剧本里的名字（不填就沿用）</label><input type="text" data-k="' + k + 'Name" value="' + esc(cur[k + 'Name']) + '">' +
        '<label>简要人设（身份、年龄、性格、说话方式）</label><textarea rows="6" data-k="' + k + 'Text">' + esc(cur[k + 'Text'] || card.description) + '</textarea></div>'
    }
    function showForm() {
      view = 'form'
      frame('剧本设定', '', '<label>标题</label><input type="text" data-k="title" value="' + esc(cur.title) + '">' +
        person('char', '角色人物卡', char) + person('user', '你的人设', user) +
        '<label>上文：世界观和这条时间线发生过的事</label><textarea rows="12" data-k="pre">' + esc(cur.pre) + '</textarea>' +
        '<label><input type="checkbox" data-k="lore"' + (cur.lore ? ' checked' : '') + '> 带上世界书（架空世界可以关掉）</label>' +
        '<button class="scp-main" data-a="save">保存</button>' +
        (list.indexOf(cur) >= 0 ? '<button class="scp-main" data-a="drop">删除整个剧本</button>' : ''))
    }
    function textHTML(t) {
      return t.split('\n').filter(function (l) { return l.trim() }).map(function (l) {
        return /^\s*(-{3,}|\*{3,})\s*$/.test(l) ? '<hr>' : '<p>' + esc(l) + '</p>'
      }).join('')
    }
    function showStage(toEnd) {
      view = 'stage'
      var old = el.querySelector('.scp-body'), top = old ? old.scrollTop : 0
      var input = el.querySelector('.scp-bar textarea'), draft = input ? input.value : ''
      var body = cur.msgs.map(function (m, i) {
        var tools = i === editing ? '<button data-a="ok">保存</button><button data-a="del">删除</button>' : '<button data-a="edit">编辑</button>'
        if (m.r === 'a' && i !== editing) tools = '<button data-a="good">' + (m.good ? '✓ 已满意' : '满意') + '</button>' + tools
        if (i === cur.msgs.length - 1 && m.r === 'a' && editing < 0) {
          if (m.alts && m.alts.length > 1) tools = '<button data-a="prev">‹</button>' + (m.i + 1) + '/' + m.alts.length + '<button data-a="next">›</button>' + tools
          tools = '<button data-a="redo">重写</button>' + tools
        }
        return '<div class="scp-p ' + (m.r === 'u' ? 'me' : '') + '" data-i="' + i + '"><div class="scp-head"><span>' + esc(who(cur, m.r)) + '</span>' + (busy[cur.id] ? '' : tools) + '</div>' +
          (i === editing ? '<textarea rows="10" class="scp-edit">' + esc(m.t) + '</textarea>' : '<div class="scp-text">' + textHTML(m.t) + '</div>') + '</div>'
      }).join('') || '<small>写下你的第一段，或点「续写」让对方先开场。单独一行 --- 表示换场景。</small>'
      if (busy[cur.id]) body += '<small>' + esc(who(cur, 'a')) + ' 正在写…</small>'
      frame(cur.title, '<button data-a="set">设定</button>', body, '<div class="scp-bar"><button data-a="go">续写</button><textarea rows="2" placeholder="写你这一轮的反应"></textarea><button data-a="send">发送</button></div>')
      el.querySelector('.scp-bar textarea').value = draft
      var b = el.querySelector('.scp-body')
      b.scrollTop = toEnd ? b.scrollHeight : top
    }

    function system(s, lore) {
      var c = who(s, 'a'), u = who(s, 'u')
      var good = s.msgs.filter(function (m) { return m.good }).slice(-3).map(function (m, n) { return '【样本' + (n + 1) + '】\n' + m.t.slice(0, 800) })
      var proseRule = '\n- 文风向上文靠：叙述人称、句子长短、对白比例、描写习惯都照上文来。\n- 像真人写的：对白口语自然，详略随情境走，不必每轮凑齐动作、心理、对白，结尾不拔高、不写金句。' +
        (window.ProseGuard ? '\n' + window.ProseGuard.styleRule({ prefix: '- ', unit: '一条回复', max: 1 }) : '') +
        (good.length ? '\n\n## 文风样本（对方认可的写法）\n只学语气、节奏和写法，不照搬里面的情节、动作和句子。样本与上文文风不一致时，以样本为准。\n' + good.join('\n\n') : '')
      return '这是一场对戏。你只扮演【' + c + '】，对方扮演【' + u + '】。故事发生在一条独立的时间线上，只以下面的设定、上文和本剧本的经过为准。\n\n## ' + c + '\n' +
        (s.charCustom ? s.charText : char.description || '') + '\n\n## ' + u + '\n' + (s.userCustom ? s.userText : user.description || '') +
        (lore ? '\n\n## 世界书\n' + lore : '') + '\n\n## 上文\n' + (s.pre || '（无）') +
        '\n\n## 规则\n- 只写' + c + '这一轮的动作、神态、心理和对白，可以带上配角的反应。\n- 不替' + u + '说话、行动或做决定，停在等对方接戏的地方。\n- 对白用中文弯引号“”。直接写正文，不要标题、状态栏或解释。' + proseRule
    }
    async function generate(redo) {
      var s = cur
      if (busy[s.id]) return
      busy[s.id] = true
      showStage(true)
      try {
        var past = redo ? s.msgs.slice(0, -1) : s.msgs
        var timeline = [{ role: 'user', content: '（开始对戏。）' }]
        past.slice(-HISTORY).forEach(function (m) {
          timeline.push({ role: m.r === 'a' ? 'assistant' : 'user', content: m.t })
        })
        if (timeline[timeline.length - 1].role === 'assistant') timeline.push({ role: 'user', content: '（请接着往下演，不要重复刚才的内容。）' })
        var lore = s.lore && window.getLorebookContext ? await window.getLorebookContext(char.id, timeline.slice(-6), { scene: 'offline' }) : ''
        var text = String(await window.callAI(timeline, { system: system(s, lore), temperature: await window.getAITemperaturePreset('offlineMode') }) || '').trim()
        if (!text) throw new Error('返回了空内容')
        // 套话检测在本地做；命中才改写，最多多调用 1 次
        if (window.ProseGuard) {
          var used = false
          try {
            text = (await window.ProseGuard.polishText(text, { allow: 1, maxUnits: 6, callAI: function (a, b) {
              if (used) return Promise.resolve('')
              used = true
              return window.callAI(a, b)
            } })).text
          } catch (e) { console.warn('[script] 润色失败', e) }
        }
        if (redo) {
          var m = s.msgs[s.msgs.length - 1]
          m.alts = (m.alts || [m.t]).concat(text); m.i = m.alts.length - 1; m.t = text; m.good = false
        } else s.msgs.push({ r: 'a', t: text })
        await save()
      } catch (e) {
        window.toast('生成失败：' + (e && e.message || e))
      }
      busy[s.id] = false
      if (el.isConnected && cur === s && view === 'stage') showStage(true)
    }

    el.addEventListener('input', function (e) {
      var k = e.target.dataset.k
      if (!k || view !== 'form') return
      cur[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value
      if (e.target.tagName === 'SELECT') {
        e.target.nextElementSibling.hidden = !cur[k]
        var t = k === 'charCustom' ? 'charText' : 'userText'
        cur[t] = cur[t] || el.querySelector('[data-k="' + t + '"]').value
      }
    })
    el.addEventListener('click', async function (e) {
      var btn = e.target.closest('[data-a]')
      if (!btn) return
      var a = btn.dataset.a
      var box = btn.closest('[data-i]'), i = box ? Number(box.dataset.i) : -1
      if (a === 'back') {
        if (view === 'list') return el.remove()
        editing = -1
        if (view === 'form' && list.indexOf(cur) >= 0) { await save(); return showStage(true) }
        return showList()
      }
      if (a === 'new') { cur = { id: Date.now(), title: '', pre: '', lore: true, msgs: [] }; return showForm() }
      if (a === 'open') { cur = list.find(function (s) { return String(s.id) === btn.dataset.id }); editing = -1; return showStage(true) }
      if (a === 'set') return showForm()
      if (a === 'save') {
        cur.title = cur.title || '未命名剧本'
        if (list.indexOf(cur) < 0) list.unshift(cur)
        await save(); return showStage(true)
      }
      if (a === 'drop') {
        if (btn.dataset.sure) { list.splice(list.indexOf(cur), 1); await save(); return showList() }
        btn.dataset.sure = 1; btn.textContent = '再点一次确认删除'; return
      }
      if (a === 'send' || a === 'go') {
        if (busy[cur.id]) return
        var input = el.querySelector('.scp-bar textarea'), t = input.value.trim()
        if (a === 'send') {
          if (!t) return
          cur.msgs.push({ r: 'u', t: t }); input.value = ''; await save()
        }
        return generate(false)
      }
      if (a === 'redo') return generate(true)
      var m = cur.msgs[i]
      if (a === 'edit') { editing = i; return showStage() }
      if (a === 'good') m.good = !m.good
      if (a === 'ok') {
        var v = box.querySelector('textarea').value
        if (m.r === 'a' && v !== m.t) m.good = true
        m.t = v
        if (m.alts) m.alts[m.i] = m.t
      }
      if (a === 'del') {
        if (!btn.dataset.sure) { btn.dataset.sure = 1; btn.textContent = '确认删除'; return }
        cur.msgs.splice(i, 1)
      }
      if (a === 'prev' || a === 'next') {
        m.i = (m.i + (a === 'next' ? 1 : m.alts.length - 1)) % m.alts.length
        m.t = m.alts[m.i]; m.good = false
      }
      editing = -1
      await save()
      showStage()
    })
    showList()
  }
})()

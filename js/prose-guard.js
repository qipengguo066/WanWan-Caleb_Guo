/* prose-guard.js —— 文风守卫（共用）
 * 作用：1) styleRule()：生成写进提示词的文风规则；
 *       2) polishText()：检测“不是…而是…”“怎么…怎么…”等套话句式，只把命中的行发给 AI 改写，其余原样不动。
 * 用法：window.ProseGuard.styleRule({ prefix: '- ', unit: '一条回复', max: 1 })
 *       const r = await window.ProseGuard.polishText(text, { allow: 1, maxUnits: 6, protect: [/<status>[\s\S]*?<\/status>/i] })
 *       r = { text, fixed, failed: [原因…], units }
 * 所有调用方都在运行时才读取 window.ProseGuard，所以这个文件放在 index.html 的任何位置都行。
 */
(function () {
  if (window.ProseGuard) return

  const CONTRAST_RES = [
    /(?:并不是|并非|不是|不只是|不仅仅是|不单单是|不光是)[^。！？!?\n]{1,40}?(?:而是|[，,；;：:—…\n]+\s*(?:这?是(?!否)|更是|只是|就是|才是|不过是|只不过是|仅仅是|倒是|反而是))/g,
    /(?:并不是|并非|不是)[^。！？!?\n]{1,30}[。！？!?]+\s*(?:而是|只是|就是|才是|这是|是(?![的否]))/g,
    /与其说[^。！？!?\n]{1,40}?[，,；;]\s*(?:倒)?不如说/g,
    /(?:没有|不再是)[^。！？!?\n，,；;]{1,25}[，,；;]\s*(?:(?:没有|不再是)[^。！？!?\n，,；;]{1,25}[，,；;]\s*)?(?:只有|只剩|有的只是)/g
  ]

  // “嘴上说…身体却很诚实”“口是心非”“口嫌体正直”这一类套路（范围放宽：含相同意思的写法都算）。
  // 一律处理，没有保留名额。只检查叙述，台词里的不动。
  const CLICHE_RES = [
    /(?:嘴|口|话|声音)[^。！？!?\n]{0,24}[，,；;—]\s*[可但却而倒偏]?\s*(?:身体|身子|腰|腿|手|耳朵|耳尖|耳根|脸|心跳|呼吸|眼睛)[^。！？!?\n，,；;]{0,16}(?:诚实|老实|坦诚|坦白|出卖|背叛|暴露)/g,
    /(?:身体|身子|身躯|反应|耳朵|耳尖|耳根|心跳|呼吸|腰|腿|手|脸|眼睛)[^。！？!?\n，,；;]{0,8}(?:诚实|坦率|坦白)/g,
    /(?:身体|身子)[^。！？!?\n，,；;]{0,4}(?:倒是|却|还是|倒|偏|反而|可)[^。！？!?\n，,；;]{0,6}老实/g,
    /诚实的(?:身体|反应|身子)|身体比嘴|口是心非|口嫌体正直|欲拒还迎|嘴硬心软|心口不一/g,
    /说着不(?:要|行|想)[^。！？!?\n]{0,12}[，,]\s*(?:身体|身子|却|可|偏|腰|腿|手)/g
  ]
  const WHY_RE = /怎么[^。！？!?\n]{1,18}?[，,；;、。]\s*(?:又|也|还|就)?怎么/g

  // ---------- 开关（按场景分开存，默认开） ----------
  function flagKey(scope) { return 'wanwan_prose_guard_off_' + (scope || 'all') }
  function isEnabled(scope) {
    try { return localStorage.getItem(flagKey(scope)) !== '1' } catch (_) { return true }
  }
  function setEnabled(scope, on) {
    try { on ? localStorage.removeItem(flagKey(scope)) : localStorage.setItem(flagKey(scope), '1') } catch (_) {}
  }

  // ---------- 提示词规则 ----------
  function styleRule(o) {
    o = o || {}
    const p = o.prefix === undefined ? '- ' : o.prefix
    if (o.short) {
      return p + '说话直接，不要先否定一个没人提过的说法再纠正（少用“不是……而是……”“不是……，是……”这类对比句），也不要用“怎么……怎么……”排比。\n' + p + '不要用“嘴上说不要，身体却很诚实”“口是心非”这类套路，言行不一就写具体的动作细节；说“不”就是“不”，不要用身体反应把拒绝写成同意。'
    }
    const unit = o.unit || '整篇'
    const max = o.max === undefined ? 2 : o.max
    const lines = [
      p + `想说什么就直接说。不要先否定一个没人提过的说法，再补一句纠正。像“不是A，而是B”“不是A，是B”“不是A，就是B”“与其说A，不如说B”“没有A，只有B”这类对比转折句，${unit}最多出现 ${max} 处，且只能出现在真正需要对比的地方。`,
      p + '如果确实需要“否定再转折”，就写得有分量：被否定的必须是读者真会误会的东西，转折之后要展开动作、感官和感受，不要写成短短两截就结束的句子。',
      p + '不要写“怎么……怎么……”排比，也不要连续两句以上用同一种句式开头或收尾；句子长短、句式要有变化，像真人写的。',
      p + '情绪用动作、细节、对白呈现，不替读者总结感悟，不在段末升华。',
      p + '不要用“嘴上说不要，身体却很诚实”“身体比嘴老实”“口是心非”“口嫌体正直”“欲拒还迎”这类套路化表达。想写言行不一，就写具体的动作和细节（手停在半空、话到嘴边又咽回去、耳尖发红却别开脸），让读者自己看出矛盾。',
      p + '说“不”就是“不”：角色明确拒绝、说不要或叫停时，后文就按拒绝来写，不要用身体反应、沉默或“其实心里愿意”把拒绝解读成同意。'
    ]
    return lines.join('\n')
  }

  // ---------- 检测 ----------
  function maskQuotes(s) {
    return String(s || '').replace(/“[^”]*”|「[^」]*」|『[^』]*』/g, m => '　'.repeat(m.length))
  }

  // 把台词和 protect 里的区域（如 <status> 状态栏）都遮住，只检查叙述；长度不变，下标和原文一一对应
  function mask(text, protect) {
    let s = maskQuotes(text)
    if (protect && protect.length) {
      const arr = s.split('')
      protect.forEach(re => {
        if (!re) return
        let r
        try { r = new RegExp(re.source, (re.flags || '').replace(/[gy]/g, '') + 'g') } catch (_) { return }
        let m
        while ((m = r.exec(text))) {
          if (!m[0].length) { r.lastIndex++; continue }
          for (let i = m.index; i < m.index + m[0].length && i < arr.length; i++) arr[i] = '　'
        }
      })
      s = arr.join('')
    }
    return s
  }

  // 返回 [{ kind: 'contrast' | 'why', index, end }]，按位置排序、重叠的合并
  function findHits(masked) {
    const raw = []
    CONTRAST_RES.forEach(re => {
      re.lastIndex = 0
      let m
      while ((m = re.exec(masked))) {
        if (!m[0].length) { re.lastIndex++; continue }
        if (masked[m.index - 1] === '是') continue // “是不是”
        raw.push({ kind: 'contrast', index: m.index, end: m.index + m[0].length })
      }
    })
    WHY_RE.lastIndex = 0
    let w
    while ((w = WHY_RE.exec(masked))) raw.push({ kind: 'why', index: w.index, end: w.index + w[0].length })
    CLICHE_RES.forEach(re => {
      re.lastIndex = 0
      let c
      while ((c = re.exec(masked))) {
        if (!c[0].length) { re.lastIndex++; continue }
        raw.push({ kind: 'cliche', index: c.index, end: c.index + c[0].length })
      }
    })
    raw.sort((a, b) => a.index - b.index)
    const out = []
    raw.forEach(h => {
      const last = out[out.length - 1]
      if (last && h.index < last.end) {
        if (h.kind === 'why' || h.kind === 'cliche') last.kind = h.kind
        last.end = Math.max(last.end, h.end)
      } else out.push({ ...h })
    })
    return out
  }

  function norm(o) {
    o = o || {}
    return {
      allow: o.allow === undefined ? 1 : o.allow,   // 对比转折句保留几处（怎么…怎么… 一律处理）
      maxUnits: o.maxUnits || 12,
      protect: o.protect || [],
      callAI: o.callAI
    }
  }

  // 找出需要改写的“行”（命中句所在的整行；跨段的命中会把相邻两行合成一块）
  function planUnits(text, o) {
    const masked = mask(text, o.protect)
    const hits = findHits(masked)
    let seen = 0
    const bad = []
    hits.forEach(h => {
      if (h.kind === 'why' || h.kind === 'cliche') bad.push(h)
      else { seen++; if (seen > o.allow) bad.push(h) }
    })
    const spans = []
    bad.forEach(h => {
      const s = text.lastIndexOf('\n', h.index - 1) + 1
      let e = text.indexOf('\n', h.end)
      if (e < 0) e = text.length
      const last = spans[spans.length - 1]
      if (last && s <= last.e) last.e = Math.max(last.e, e)
      else spans.push({ s, e })
    })
    return spans
  }

  function count(text, o) { return planUnits(String(text || ''), norm(o)).length }

  // ---------- 改写 ----------
  function quotesOf(t) { return (String(t || '').match(/“[^”]*”/g) || []).join('|') }

  function check(old, neu, o) {
    if (!neu) return '没返回'
    const ratio = neu.length / Math.max(1, old.length)
    if (old.length <= 40 ? (neu.length < 2 || ratio > 3.5) : (ratio < 0.5 || ratio > 1.6)) return '长度不合格'
    if (quotesOf(neu) !== quotesOf(old)) return '改了对白'
    if (/<\/?status>/i.test(neu) && !/<\/?status>/i.test(old)) return '多出了状态栏'
    if (findHits(mask(neu, o.protect)).length >= findHits(mask(old, o.protect)).length) return '句式没减少'
    return ''
  }

  function parseNumbered(raw) {
    const out = {}
    const text = String(raw || '').replace(/```[a-zA-Z]*\n?/g, '')
    const re = /===\s*(\d+)\s*===\s*\n?([\s\S]*?)(?=\n\s*===\s*\d+\s*===|$)/g
    let m
    while ((m = re.exec(text))) {
      const t = m[2].trim().replace(/^【待改】\s*/, '').replace(/^【上文[^】]*】[^\n]*\n?/, '').trim()
      if (t) out[Number(m[1])] = t
    }
    return out
  }

  const SYS = '你是小说文字编辑。下面是若干个小说片段（每个可能有一行或几行），其中含有生硬的“对比转折”句（如“不是……而是……”“不是……，是……”“不是……，就是……”“与其说……不如说……”“没有……只有……”）或“怎么……怎么……”排比句，或“嘴上说不……身体却很诚实”这类口是心非的套路。请改写这些片段：\n①把有问题的句子改成直接陈述——只写真实的那一面，删掉被否定的那一半，必要时用一个具体的动作或细节代替（例：“不是亲，就是贴着”可改成“他的唇贴在她颈窝里，没有动，鼻尖轻轻吸了口气”；很短的“不是疼，是空。”可结合上文改成“胸口空落落的。”）；遇到“嘴上说…身体却很诚实”这类套路，删掉这个套路本身，改写成具体的动作、神态或生理反应（如手停在半空、话说到一半咽回去、耳尖发红却别开脸），让读者自己看出矛盾，不要再用“诚实”“老实”“出卖”这类词；如果句子里有人明确说了“不”，就按“不”来写，不要把拒绝写成默许；\n②不要用别的对比句或排比句来顶替；\n③除有问题的句子外，其余文字、人名、事实、对白（引号“ ”里的内容，包括其中的【语气】标签）一字不改，保持原有的换行结构；\n④保持原文的语气和人称。\n每个片段前面可能带有【上文】，只是帮你理解语境，不要输出；只输出【待改】那一块改写后的结果（不要带标签）。\n输出格式严格为：\n===编号===\n改写后的片段\n（每个片段一个编号，不要任何额外说明）'

  async function ask(callAI, batch, text, strict) {
    const body = batch.map((u, k) => {
      const ctx = text.slice(Math.max(0, u.s - 150), u.s).trim()
      return `===${k + 1}===\n` + (ctx ? `【上文（只供参考，不要输出）】${ctx.replace(/\n/g, ' ')}\n` : '') + `【待改】${u.old}`
    }).join('\n\n')
    try {
      const raw = await callAI([{ role: 'user', content: body }], {
        system: SYS + (strict ? '\n⑤这些片段上一次没改成功。这次必须把有问题的句子彻底重写成直接陈述，可以结合上文把意思写具体，不要原样返回。' : ''),
        temperature: strict ? 0.8 : 0.6
      })
      return parseNumbered(raw)
    } catch (e) {
      console.warn('[ProseGuard] 改写调用失败', e)
      return {}
    }
  }

  async function polishText(text, opts) {
    text = String(text || '')
    const o = norm(opts)
    const callAI = o.callAI || window.callAI
    const spans = planUnits(text, o).slice(0, o.maxUnits)
    if (!spans.length || typeof callAI !== 'function') return { text, fixed: 0, failed: [], units: spans.length }
    const units = spans.map(sp => ({ s: sp.s, e: sp.e, old: text.slice(sp.s, sp.e), neu: null, why: '' }))
    let pending = units
    for (let round = 0; round < 2 && pending.length; round++) {
      const size = round === 0 ? 6 : 3
      const next = []
      for (let b = 0; b < pending.length; b += size) {
        const batch = pending.slice(b, b + size)
        const got = await ask(callAI, batch, text, round === 1)
        batch.forEach((u, k) => {
          const why = check(u.old, got[k + 1], o)
          if (!why) { u.neu = got[k + 1]; u.why = '' } else { u.why = why; next.push(u) }
        })
      }
      pending = next
    }
    let out = text
    let fixed = 0
    for (let i = units.length - 1; i >= 0; i--) {
      const u = units[i]
      if (u.neu != null) { out = out.slice(0, u.s) + u.neu + out.slice(u.e); fixed++ }
    }
    return { text: out, fixed, failed: pending.map(u => u.why), units: units.length }
  }

  // ---------- 剥离“思考链泄漏” ----------
  // 有些模型（或中转站的某些模型）会把推理过程直接写进回复，如 <thinking>…</thinking>，
  // 里面还可能自己写好几版草稿（包括草稿状态栏）。这里把它们清掉，只留最终正文。
  //   opts.anchor：正文固定的开头标记（如 /<status>/i）。传了的话，开头标记之前的多余文字也会丢掉。
  const THINK_TAGS = 'thinking|think|thought|thoughts|reasoning|reflection|analysis|scratchpad|inner_thoughts|思考|思考过程|推理|草稿'
  function stripThinking(text, opts) {
    // 0. 先把全角括号、带空格的写法（＜think＞、< think >）统一成 <think>
    let t = String(text || '').replace(new RegExp('[＜<]\\s*(\\/?)\\s*(' + THINK_TAGS + ')\\s*[＞>]', 'gi'), '<$1$2>')
    // 1. 成对的思考标签：整块删除
    t = t.replace(new RegExp('<(' + THINK_TAGS + ')(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>', 'gi'), '')
    // 2. 只有结束标签、没有开始标签（开头的思考没写标签）：丢掉结束标签之前的所有内容
    const close = new RegExp('<\\/(' + THINK_TAGS + ')\\s*>', 'i').exec(t)
    if (close) t = t.slice(close.index + close[0].length)
    // 3. 只有开始标签、没有结束标签（思考没写完就被截断）：从开始标签起丢到末尾，宁可空也不让草稿漏出去
    const open = new RegExp('<(' + THINK_TAGS + ')(?:\\s[^>]*)?>', 'i').exec(t)
    if (open) t = t.slice(0, open.index)
    // 4. 正文有固定开头时，开头标记之前的客套话/残留一律丢掉
    const anchor = opts && opts.anchor
    if (anchor) {
      let re
      try { re = new RegExp(anchor.source, (anchor.flags || '').replace(/[gy]/g, '')) } catch (_) { re = null }
      const m = re && re.exec(t)
      if (m && m.index > 0 && t.slice(0, m.index).trim()) t = t.slice(m.index)
    }
    return t.trim()
  }

  window.ProseGuard = { styleRule, polishText, count, findHits, maskQuotes, stripThinking, isEnabled, setEnabled }
})()

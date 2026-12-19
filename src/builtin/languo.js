// 蓝果短剧 · 直连版（供内置进客户端使用，不需要中转和卡密）
// 结构：站点 SSG 页面 + /api/videos 接口，播放地址带签名但可直接拉取

export const meta = {
  id: 'languo.direct',
  name: '蓝果短剧',
  version: '1.0.1',
  protocol: 1,
  kind: 'source',
  mature: true,
  description:
    '蓝果短剧（languodrama.com）直连：首页分区、分类分页、搜索、详情与 HLS 播放。国内可直连，播放地址由 CDN 直发。',
  linkDomains: ['languodrama.com', 'www.languodrama.com', 'pic.adjykj.com', 'tjyyjk.cn', 'adjykj.com', 'jshdwz.cn'],
  defaultHeaders: {
    'User-Agent':
      'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    Referer: 'https://languodrama.com/',
  },
  timeouts: { read: 20, playback: 25 },
}

const SITE = 'https://languodrama.com'
const CATS = [
  { id: 'drama', label: '男同短剧', path: '/duanju/' },
  { id: 'gv', label: '男同GV', path: '/gv/' },
  { id: 'drama:ai-drama', label: 'AI短剧', path: '/duanju/tags/ai-drama/' },
  { id: 'drama:urban', label: '都市', path: '/duanju/tags/urban/' },
  { id: 'drama:xiaoyuan', label: '校园', path: '/duanju/tags/xiaoyuan/' },
  { id: 'drama:qihuan', label: '奇幻', path: '/duanju/tags/qihuan/' },
  { id: 'drama:zhichang', label: '职场', path: '/duanju/tags/zhichang/' },
  { id: 'drama:sm', label: 'SM', path: '/duanju/tags/sm/' },
  { id: 'drama:gufeng', label: '古风', path: '/duanju/tags/gufeng/' },
  { id: 'drama:xianxia', label: '仙侠', path: '/duanju/tags/xianxia/' },
  { id: 'drama:rural', label: '乡村', path: '/duanju/tags/rural/' },
  { id: 'drama:youth', label: '青春', path: '/duanju/tags/youth/' },
  { id: 'drama:mystery', label: '悬疑', path: '/duanju/tags/mystery/' },
  { id: 'drama:dananzhu', label: '大男主', path: '/duanju/tags/dananzhu/' },
]

const norm = (s) => (typeof s === 'string' ? s : '')
const trim = (s) => norm(s).replace(/\s+/g, ' ').trim()
const pageNo = (c) => {
  const n = Number(c)
  return Number.isInteger(n) && n > 0 ? n : 1
}

function pathOf(categoryId) {
  const hit = CATS.find((c) => c.id === String(categoryId || ''))
  return hit ? hit.path : '/duanju/'
}

// 分页判断：最后一页的"下一页"是不可点击的 span(aria-disabled=true)
function hasNextPage(doc, page) {
  const pager = doc.first('nav.ll-pager')
  if (!pager) return false
  const nextBtn = pager.first('[aria-label="下一页"]')
  if (nextBtn) {
    if (nextBtn.attr('aria-disabled') === 'true') return false
    if (norm(nextBtn.attr('href'))) return true
  }
  const want = new RegExp('/' + (page + 1) + '/$')
  for (const a of pager.select('a')) {
    if (want.test(norm(a.attr('href')))) return true
  }
  return false
}

export default function (hg) {
  async function getText(path, ctx, ttl) {
    const res = await hg.http.fetch({
      url: path.startsWith('http') ? path : SITE + path,
      headers: { ...(meta.defaultHeaders || {}) },
      signal: ctx && ctx.signal,
      retry: 2,
      ...(ttl ? { cache: { ttlSec: ttl, staleIfErrorSec: 3600 } } : {}),
    })
    if (res.status === 404) throw new hg.PluginError('NOT_FOUND', '页面不存在')
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', '站点返回 ' + res.status)
    return norm(res.data)
  }

  async function getJson(path, ctx, ttl) {
    const res = await hg.http.fetch({
      url: path.startsWith('http') ? path : SITE + path,
      headers: { ...(meta.defaultHeaders || {}), Accept: 'application/json' },
      responseType: 'json',
      signal: ctx && ctx.signal,
      retry: 2,
      ...(ttl ? { cache: { ttlSec: ttl, staleIfErrorSec: 3600 } } : {}),
    })
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', '接口返回 ' + res.status)
    const body = res.data
    if (!body || typeof body !== 'object') throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回格式异常')
    return body.data !== undefined ? body.data : body
  }

  function cardsOf(doc, limit) {
    const out = []
    const seen = new Set()
    for (const card of doc.select('article.ll-card')) {
      if (limit && out.length >= limit) break
      const body = card.first('a.ll-card__body') || card.first('a')
      if (!body) continue
      const href = norm(body.attr('href'))
      const m = href.match(/\/videos?\/(\d+)/) || href.match(/\/video\/(\d+)/)
      if (!m || seen.has(m[1])) continue
      const img = card.first('img')
      let title = trim((card.first('h3') && card.first('h3').text()) || '')
      if (!title && img) title = trim(img.attr('alt'))
      if (!title) continue
      seen.add(m[1])

      const item = { id: m[1], title: title.slice(0, 120), type: 'short', entryEpisodeId: '1' }
      const cover = img ? norm(img.attr('data-src') || img.attr('src')) : ''
      if (/^https?:/.test(cover)) item.cover = cover

      const scoreEl = card.first('.ll-card__score')
      if (scoreEl) {
        const s = parseFloat(scoreEl.text())
        if (Number.isFinite(s) && s > 0) item.score = s
      }
      const epEl = card.first('.ll-card__ep')
      if (epEl) {
        const n = parseInt(epEl.text(), 10)
        if (Number.isFinite(n) && n > 0) {
          item.episodeCount = n
          item.totalEpisodes = n
        }
      }
      const badgeEl = card.first('.ll-badge')
      if (badgeEl) {
        const b = trim(badgeEl.text())
        if (b && b.length <= 6) item.badge = b
      }
      out.push(item)
    }
    return out
  }

  async function loadPage(path, ctx, ttl) {
    const html = await getText(path, ctx, ttl)
    const doc = hg.html.parse(html)
    if (!doc.select('a').length) throw new hg.PluginError('UPSTREAM_CHANGED', '页面结构异常')
    return doc
  }

  // 分页路径：/duanju/  →  /duanju/2/   /duanju/3/ ...
  function pagePath(base, p) {
    if (p <= 1) return base
    return base.replace(/\/$/, '') + '/' + p + '/'
  }

  return {
    home: {
      async getSections(params, ctx) {
        const doc = await loadPage('/duanju/', ctx, 300)
        const items = cardsOf(doc, 24)
        if (!items.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页没有解析出内容')
        return {
          items: [{ id: 'latest', title: '最新上架', layout: 'grid', items, more: true }],
          next: null,
        }
      },
    },

    catalog: {
      async getCategories() {
        return CATS.map((c) => ({ id: c.id, label: c.label }))
      },
      async list(params, ctx) {
        const p = pageNo(params && params.cursor)
        const base = pathOf(params && params.categoryId)
        const doc = await loadPage(pagePath(base, p), ctx, 120)
        const items = cardsOf(doc, 60)
        const out = { items }
        // 有内容且分页控件显示还有下一页 → 给 next
        if (items.length > 0 && hasNextPage(doc, p)) out.next = String(p + 1)
        return out
      },
    },

    search: {
      async search(params, ctx) {
        const q = trim(params && params.query)
        if (!q) return { items: [], next: null }
        const p = pageNo(params && params.cursor)
        const path = '/search/video/' + encodeURIComponent(q) + '/' + (p > 1 ? p + '/' : '')
        const doc = await loadPage(path, ctx, 60)
        const items = cardsOf(doc, 60)
        const out = { items }
        if (items.length > 0 && hasNextPage(doc, p)) out.next = String(p + 1)
        return out
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = trim(params && params.id)
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法')
        const data = await getJson('/api/videos/' + encodeURIComponent(id), ctx, 60)
        if (!data || !data.title) throw new hg.PluginError('UPSTREAM_CHANGED', '详情数据异常')

        const rows =
          Array.isArray(data.episodes) && data.episodes.length
            ? data.episodes
            : Array.from({ length: Number(data.episode_count || 1) }, (_, i) => ({ ep_num: i + 1 }))

        const episodes = rows.map((e, i) => {
          const n = Number(e.ep_num != null ? e.ep_num : i + 1)
          const ep = { id: String(n), index: n, episodeNumber: n, label: '第' + n + '集' }
          if (e.title) ep.title = String(e.title)
          if (Number(e.duration) > 0) ep.durationSec = Number(e.duration)
          return ep
        })

        const detail = {
          id,
          title: String(data.title),
          type: episodes.length > 1 ? 'series' : 'video',
          episodeCount: episodes.length,
          totalEpisodes: episodes.length,
          playlists: [{ id: 'main', label: '正片', kind: 'main', episodes }],
        }
        const cover = norm(data.cover)
        if (/^https?:/.test(cover)) detail.cover = cover
        if (data.description) detail.description = String(data.description).slice(0, 3000)
        if (Number(data.duration) > 0) detail.durationSec = Number(data.duration)
        return detail
      },

      async resolvePlayback(params, ctx) {
        const id = trim(params && params.mediaId)
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法')
        const epRaw = trim(params && params.episodeId)
        const ep = parseInt(epRaw, 10) || 1

        // 播放地址带签名，不吃缓存
        const data = await getJson('/api/videos/' + encodeURIComponent(id) + '/play?ep=' + ep, ctx, 0)
        const url = norm(data.video_url_hevc || data.video_url || data.url)
        if (!url) throw new hg.PluginError('CONTENT_LOCKED', '这一集还没有播放地址，可能尚未更新')

        return {
          streams: [
            {
              url,
              kind: 'media',
              format: /\.m3u8/i.test(url) ? 'hls' : 'progressive',
              label: '高清',
              headers: { Referer: SITE + '/', 'User-Agent': meta.defaultHeaders['User-Agent'] },
            },
          ],
        }
      },

      matchUrl(params) {
        const m = norm(params && params.url).match(/^https?:\/\/(?:www\.)?languodrama\.com\/video\/(\d+)/i)
        if (!m) return null
        return { mediaId: m[1] }
      },
    },
  }
}

/**
 * Keyless web search provider for the DeepSeek Harness web seam (`ctx.web`).
 *
 * Registers the search provider id `keyless-scrape`. It answers a query by
 * requesting public search-result pages over plain HTTP and parsing the
 * returned markup into the seam's normalized `WebSearchResult`, so no API key,
 * account sign-in, or per-search charge is involved. Every configured index is
 * asked at once and their sources are interleaved by rank: no engine serves a
 * usable second page, so breadth comes from reading several indexes rather than
 * from paging one.
 *
 * The seam owns provider selection, result bounding, and error routing; this
 * package owns only the request and the parsing. It registers no fetch
 * provider, so `web_fetch` is unaffected.
 *
 * The module imports no package. A profile-installed bundle resolves its
 * imports from its own real directory, which cannot see the installation's
 * `node_modules` when the bundle is installed from a git host or a linked
 * directory, so a static import of the seam would make the plugin fail to
 * load. Two consequences shape the code below:
 *
 * - It exports no `Config` schema, so Cordis passes the row's raw `config`
 *   through and {@link apply} validates it and fills defaults itself.
 * - Its failures are plain `Error`s carrying the seam's machine-routable
 *   `code`, which is what `dsh-tool-web` and hooks route on.
 *
 * @module dsh-web-search-keyless
 */

/**
 * Failure carrying the web seam's machine-routable `code` and chained `cause`.
 * Consumers must tolerate provider-specific codes.
 */
class WebError extends Error {
  /**
   * @param {string} message - the failure description.
   * @param {string} code - the machine-routable code.
   * @param {{ cause?: unknown }} [options] - the underlying failure.
   */
  constructor(message, code, options) {
    super(message, options)
    this.name = 'WebError'
    this.code = code
  }
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-keyless'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Stable id this provider registers under in the search registry. */
const PROVIDER_ID = 'keyless-scrape'

/**
 * Default engines. `bing` and `bing-cn` serve the same index from two hosts, so
 * they count as one source of results; `duckduckgo` is a second index.
 *
 * The CN host leads because it answers from both mainland and overseas
 * networks, while the international host is unreachable from mainland China:
 * asking it first would cost a full request timeout on every search there.
 * The international host remains the fallback for a network that can reach it
 * but not the CN one.
 */
const DEFAULT_ENGINES = ['bing-cn', 'bing', 'duckduckgo']

/** Default per-engine request timeout (ms). */
const DEFAULT_TIMEOUT_MS = 15000

/**
 * Default `User-Agent`. An explicit product agent, never a browser disguise:
 * these endpoints answer unauthenticated clients, and pretending to be a
 * browser would make a block look like an outage.
 */
const DEFAULT_USER_AGENT = 'dsh-web-search-keyless/1.0 (+https://github.com/yahui-lee/dsh-web-search-keyless)'

/** Cap on one source's display excerpt, in characters. */
const MAX_SNIPPET_CHARS = 400

/** Cap on one source's title, in characters. */
const MAX_TITLE_CHARS = 200

/** Upper bound on response bytes read from one engine, to bound parsing work. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

/**
 * Default value of each accepted option. This plugin exports no `Config`
 * schema, so Cordis passes the row's raw `config` through and {@link apply}
 * fills an absent field from here.
 */
const DEFAULTS = {
  engines: DEFAULT_ENGINES,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  userAgent: DEFAULT_USER_AGENT,
  maxPages: 1
}

/**
 * Upper bound on `maxPages`. Neither engine exposes a usable second page, so a
 * higher value would multiply requests without adding sources.
 */
const MAX_PAGES_LIMIT = 3

/**
 * Read one option from the row's raw config, falling back to its default.
 *
 * @param {object} config - the plugin's raw config, possibly empty.
 * @param {string} field - the field name.
 * @returns {unknown} the configured value.
 */
function readField(config, field) {
  const value = config?.[field]
  return value === undefined ? DEFAULTS[field] : value
}

/** Named HTML entities the result markup actually carries. */
const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

/**
 * Decode the HTML entities search-result markup carries, including numeric and
 * hexadecimal references. A malformed reference is left as written.
 *
 * @param {string} text - raw markup text.
 * @returns {string} the decoded text.
 */
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body) => {
    const lower = body.toLowerCase()
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) && code > 0 ? safeFromCodePoint(code, match) : match
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 ? safeFromCodePoint(code, match) : match
    }
    return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match
  })
}

/**
 * Build a character from a code point, keeping the original text for a value a
 * string cannot represent.
 *
 * @param {number} code - the referenced code point.
 * @param {string} fallback - the original reference.
 * @returns {string} the character, or the fallback.
 */
function safeFromCodePoint(code, fallback) {
  try {
    return String.fromCodePoint(code)
  } catch {
    return fallback
  }
}

/**
 * Unwrap a CDATA section, which result feeds use to carry raw text.
 *
 * @param {string} value - raw element content.
 * @returns {string} the content without its CDATA wrapper.
 */
function unwrapCdata(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
}

/**
 * Reduce markup to plain text: drop tags, decode entities, collapse whitespace.
 * Tags are dropped again after decoding, because these feeds double-encode
 * markup in their text fields (`&lt;b&gt;` for a bold run).
 *
 * @param {string} markup - raw markup.
 * @returns {string} the readable text.
 */
function toText(markup) {
  return decodeEntities(unwrapCdata(markup).replace(/<[^>]*>/g, ' '))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Bound a field's length without splitting a surrogate pair.
 *
 * @param {string} text - the field.
 * @param {number} max - maximum characters kept.
 * @returns {string} the bounded field.
 */
function bounded(text, max) {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

/**
 * Build one seam source, omitting every empty optional field.
 *
 * @param {{ url: string, title?: string, snippet?: string, publishedAt?: string }} fields - parsed fields.
 * @returns {object} the seam source.
 */
function makeSource(fields) {
  const title = fields.title !== undefined && fields.title.length > 0 ? bounded(fields.title, MAX_TITLE_CHARS) : undefined
  const snippet = fields.snippet !== undefined && fields.snippet.length > 0 ? bounded(fields.snippet, MAX_SNIPPET_CHARS) : undefined
  return {
    url: fields.url,
    ...title === undefined ? {} : { title },
    ...snippet === undefined ? {} : { snippet },
    ...fields.publishedAt === undefined ? {} : { publishedAt: fields.publishedAt }
  }
}

/**
 * Resolve a result link to the page it points at. DuckDuckGo wraps targets in
 * its own `/l/?uddg=` redirect; every other link is used as written. Only
 * absolute and protocol-relative http(s) links are accepted, so a relative
 * path in a result page can never be read as a page of this package's own
 * origin.
 *
 * @param {string} href - the raw link.
 * @returns {string} an absolute http(s) URL, or an empty string when unusable.
 */
function resolveResultUrl(href) {
  if (!/^(?:https?:)?\/\//i.test(href)) return ''
  let url
  try {
    url = new URL(href.startsWith('//') ? `https:${href}` : href)
  } catch {
    return ''
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  const wrapped = url.searchParams.get('uddg')
  if (url.hostname.endsWith('duckduckgo.com') && url.pathname === '/l/' && wrapped !== null) {
    try {
      const target = new URL(wrapped)
      return target.protocol === 'http:' || target.protocol === 'https:' ? target.toString() : ''
    } catch {
      return ''
    }
  }
  return url.toString()
}

/**
 * Convert an RFC 2822 publication date to ISO-8601, or undefined when it is
 * absent or unparseable.
 *
 * @param {string} value - the raw date.
 * @returns {string | undefined} the ISO date.
 */
function isoDate(value) {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined
}

/**
 * Parse one Bing RSS document into seam sources.
 *
 * @param {string} body - the response body.
 * @returns {object[]} the parsed sources, in document order.
 */
function parseBingRss(body) {
  const sources = []
  for (const item of body.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = item[1]
    const link = /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block)?.[1]
    const url = link === undefined ? '' : resolveResultUrl(decodeEntities(unwrapCdata(link)).trim())
    if (url.length === 0) continue
    const title = toText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? '')
    const snippet = toText(/<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? '')
    const date = /<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1]?.trim()
    const publishedAt = date !== undefined && date.length > 0 ? isoDate(date) : undefined
    sources.push(makeSource({ url, title, snippet, publishedAt }))
  }
  return sources
}

/**
 * Parse one DuckDuckGo HTML result page into seam sources. Titles and snippets
 * are read independently and paired by position, which is how the page lists
 * them; a result whose title is unusable is skipped together with its snippet.
 *
 * @param {string} body - the response body.
 * @returns {object[]} the parsed sources, in document order.
 */
function parseDuckDuckGoHtml(body) {
  const titles = [...body.matchAll(/<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)]
  const snippets = [...body.matchAll(/<a\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((match) => toText(match[1]))
  const sources = []
  titles.forEach((match, index) => {
    const url = resolveResultUrl(decodeEntities(match[1]))
    if (url.length === 0) return
    sources.push(makeSource({ url, title: toText(match[2]), snippet: snippets[index] ?? '' }))
  })
  return sources
}

/**
 * Drop repeated URLs, keeping the first occurrence so provider order survives.
 *
 * `collect` deduplicates while interleaving, so this is exported for the test
 * suite rather than used on the search path.
 *
 * @param {object[]} sources - the parsed sources.
 * @returns {object[]} the deduplicated sources.
 */
function dedupeByUrl(sources) {
  const seen = new Set()
  return sources.filter((source) => {
    if (seen.has(source.url)) return false
    seen.add(source.url)
    return true
  })
}

/**
 * How one engine is queried and parsed. `page` returns the URL of one page of
 * results: neither engine serves a usable second page, so both return page 1
 * for every offset. The parameter is kept because it is how a future engine
 * that does paginate would be wired in.
 */
const ENGINE_TABLE = {
  bing: {
    page: (query, _offset) => `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`,
    accept: 'application/rss+xml,application/xml;q=0.9,text/xml;q=0.8',
    parse: parseBingRss
  },
  'bing-cn': {
    page: (query, _offset) => `https://cn.bing.com/search?format=rss&q=${encodeURIComponent(query)}`,
    accept: 'application/rss+xml,application/xml;q=0.9,text/xml;q=0.8',
    parse: parseBingRss
  },
  duckduckgo: {
    page: (query, offset) => `https://html.duckduckgo.com/html/?s=${offset}&q=${encodeURIComponent(query)}`,
    accept: 'text/html,application/xhtml+xml',
    parse: parseDuckDuckGoHtml
  }
}

/** Every engine id this package knows how to query. */
const ENGINE_IDS = Object.keys(ENGINE_TABLE)

/** One engine's failure, which the next engine may still recover from. */
class EngineFailure extends Error {}

/**
 * The message of a thrown value.
 *
 * @param {unknown} error - the thrown value.
 * @returns {string} its message.
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a response body as text, stopping at {@link MAX_RESPONSE_BYTES}.
 *
 * @param {Response} response - the engine response.
 * @returns {Promise<string>} the decoded body.
 */
async function readCapped(response) {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = MAX_RESPONSE_BYTES - total
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, Math.max(remaining, 0)))
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(bytes)
}

/**
 * Request one engine for one page and parse its answer.
 *
 * An engine that answers `200` with an empty body is retried once: Bing does
 * this intermittently, and the retry recovers it. A genuinely empty result set
 * still carries its document skeleton, so this cannot double a request that
 * legitimately found nothing.
 *
 * @param {string} engine - the engine id.
 * @param {string} query - the search query.
 * @param {number} offset - the engine's result offset for this page.
 * @param {{ timeoutMs: number, userAgent: string }} options - transport limits.
 * @param {AbortSignal} [signal] - the caller's cancellation signal.
 * @returns {Promise<object[]>} the parsed sources.
 */
async function runEngine(engine, query, offset, options, signal) {
  for (let attempt = 0; ; attempt += 1) {
    const body = await requestEngine(engine, query, offset, options, signal)
    if (body.length > 0 || attempt > 0) return ENGINE_TABLE[engine].parse(body)
  }
}

/**
 * Send one request to an engine and return its body.
 *
 * @param {string} engine - the engine id.
 * @param {string} query - the search query.
 * @param {number} offset - the engine's result offset for this page.
 * @param {{ timeoutMs: number, userAgent: string }} options - transport limits.
 * @param {AbortSignal} [signal] - the caller's cancellation signal.
 * @returns {Promise<string>} the response body, possibly empty.
 */
async function requestEngine(engine, query, offset, options, signal) {
  const spec = ENGINE_TABLE[engine]
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response
  try {
    response = await fetch(spec.page(query, offset), {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'user-agent': options.userAgent,
        accept: spec.accept,
        'accept-language': 'en-US,en;q=0.9'
      },
      signal: combined
    })
  } catch (error) {
    if (signal?.aborted === true) throw new WebError('keyless web search aborted', 'WEB_ABORTED', { cause: error })
    throw new EngineFailure(`${engine} request failed: ${errorText(error)}`)
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new EngineFailure(`${engine} answered HTTP ${response.status}`)
  }
  try {
    return await readCapped(response)
  } catch (error) {
    if (signal?.aborted === true) throw new WebError('keyless web search aborted', 'WEB_ABORTED', { cause: error })
    throw new EngineFailure(`${engine} response could not be read: ${errorText(error)}`)
  }
}

/**
 * Which index each engine reads. Two engines that read the same index return
 * the same page, so they share a group: the merged result takes one page from
 * each group, and a group's second engine is only asked when the first gave
 * nothing. This keeps `bing` and `bing-cn` from doubling one index's weight.
 */
const ENGINE_GROUP = {
  bing: 'bing',
  'bing-cn': 'bing',
  duckduckgo: 'duckduckgo'
}

/**
 * Ask one engine for its pages, stopping at the first failure.
 *
 * @param {string} engine - the engine id.
 * @param {string} query - the search query.
 * @param {number} maxPages - pages requested.
 * @param {{ timeoutMs: number, userAgent: string }} options - transport limits.
 * @param {AbortSignal} [signal] - the caller's cancellation signal.
 * @param {string[]} failures - collector for failure descriptions.
 * @returns {Promise<object[]>} the engine's sources.
 */
async function pagesOf(engine, query, maxPages, options, signal, failures) {
  const pages = []
  for (let page = 0; page < maxPages; page += 1) {
    try {
      pages.push(await runEngine(engine, query, page * 10, options, signal))
    } catch (error) {
      if (error instanceof WebError) throw error
      failures.push(errorText(error))
      break
    }
  }
  return pages.flat()
}

/**
 * Ask every index concurrently and interleave the sources by rank, so the
 * merged list leads with each index's best hit rather than with one index's
 * whole page. Engines reading one index are asked in order and stop at the
 * first that yields a source, so a group's fallback host costs nothing while
 * the primary answers. An engine that fails contributes nothing; the caller
 * decides whether the remaining sources are enough.
 *
 * @param {string[]} engines - the configured engine ids.
 * @param {string} query - the search query.
 * @param {number} maxPages - pages requested per engine.
 * @param {{ timeoutMs: number, userAgent: string }} options - transport limits.
 * @param {AbortSignal} [signal] - the caller's cancellation signal.
 * @returns {Promise<{ sources: object[], failures: string[] }>} the interleaved sources and each failure.
 */
async function collect(engines, query, maxPages, options, signal) {
  const failures = []
  const byGroup = new Map()
  for (const engine of engines) {
    const group = ENGINE_GROUP[engine]
    const list = byGroup.get(group)
    if (list === undefined) byGroup.set(group, [engine])
    else list.push(engine)
  }

  const lists = await Promise.all([...byGroup.values()].map(async (group) => {
    for (const engine of group) {
      const sources = await pagesOf(engine, query, maxPages, options, signal, failures)
      if (sources.length > 0) return sources
    }
    return []
  }))

  const merged = []
  const seen = new Set()
  const ranks = Math.max(0, ...lists.map((sources) => sources.length))
  for (let rank = 0; rank < ranks; rank += 1) {
    for (const sources of lists) {
      const source = sources[rank]
      if (source === undefined || seen.has(source.url)) continue
      seen.add(source.url)
      merged.push(source)
    }
  }
  return { sources: merged, failures }
}

/** The keyless search provider. */
class KeylessSearchProvider {
  /**
   * @param {() => { engines: string[], timeoutMs: number, userAgent: string }} resolveOptions - options for the NEXT search, read at each search's entry.
   */
  constructor(resolveOptions) {
    this.resolveOptions = resolveOptions
    this.id = PROVIDER_ID
    this.title = 'Keyless web search (Bing / DuckDuckGo)'
    this.description = {
      en: 'Free and needs no key or sign-in. Reads public search result pages from every configured index at once, so results are broader than one engine but less complete than a paid search API, and the sources may change without notice.',
      zh: '免费，无需 Key 或登录。同时读取所有已配置索引的公开搜索结果页，结果比单一引擎更广，但不如付费搜索 API 完整，来源结构变化时需要更新插件。'
    }
  }

  /** Usable whenever at least one known engine is configured; no network call. */
  available() {
    return this.resolveOptions().engines.some((engine) => Object.hasOwn(ENGINE_TABLE, engine))
  }

  /**
   * Run one search across every configured index concurrently.
   *
   * The indexes are asked in parallel and their sources interleaved by rank,
   * because they overlap very little: one page of each yields roughly three
   * times the distinct sources of a single engine. An engine that fails or
   * parses to nothing contributes nothing; the search fails only when no
   * engine produced a source.
   *
   * @param {{ query: string, maxResults?: number }} request - the seam request.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @returns {Promise<{ sources: object[], truncated: boolean }>} the normalized result.
   */
  async search(request, signal) {
    const options = this.resolveOptions()
    const engines = options.engines.filter((engine) => Object.hasOwn(ENGINE_TABLE, engine))
    if (engines.length === 0) {
      throw new WebError('keyless web search has no known engine configured', 'WEB_PROVIDER_UNAVAILABLE')
    }
    if (signal?.aborted === true) throw new WebError('keyless web search aborted', 'WEB_ABORTED')
    const { sources, failures } = await collect(engines, request.query, options.maxPages, options, signal)
    if (sources.length > 0) return this.bound(sources, request.maxResults)
    const detail = failures.length > 0 ? failures.join('; ') : 'no engine returned a parseable result'
    throw new WebError(
      `keyless web search found no results for ${JSON.stringify(request.query)}. ${detail}. The engine markup may have changed, or this host cannot reach these search endpoints; the DeepSeek search providers remain available as a fallback.`,
      'WEB_PROVIDER_ERROR'
    )
  }

  /**
   * Apply the request's source bound, flagging a cut the provider made itself.
   *
   * @param {object[]} sources - the deduplicated sources.
   * @param {number | undefined} maxResults - the request's upper bound.
   * @returns {{ sources: object[], truncated: boolean }} the bounded result.
   */
  bound(sources, maxResults) {
    if (maxResults === undefined || sources.length <= maxResults) return { sources, truncated: false }
    return { sources: sources.slice(0, maxResults), truncated: true }
  }
}

/** Validate the configured values and register the provider. */
export function apply(ctx, config) {
  const configured = readField(config, 'engines')
  const timeoutMs = readField(config, 'timeoutMs')
  const userAgent = readField(config, 'userAgent')
  const maxPages = readField(config, 'maxPages')
  if (!Array.isArray(configured) || configured.some((engine) => typeof engine !== 'string')) {
    throw new Error('web-search-keyless: engines must be an array of strings')
  }
  const engines = configured.filter((engine) => Object.hasOwn(ENGINE_TABLE, engine))
  const unknown = configured.filter((engine) => !Object.hasOwn(ENGINE_TABLE, engine))
  // Naming the typo first: "unknown engine yahoo" is actionable, while "must
  // name at least one of ..." hides it behind the empty result of the filter.
  if (unknown.length > 0) {
    throw new Error(`web-search-keyless: unknown engine(s) ${unknown.join(', ')}; expected ${ENGINE_IDS.join(', ')}`)
  }
  if (engines.length === 0) {
    throw new Error(`web-search-keyless: engines must name at least one of ${ENGINE_IDS.join(', ')}`)
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('web-search-keyless: timeoutMs must be a positive finite number')
  }
  if (typeof userAgent !== 'string' || userAgent.length === 0) {
    throw new Error('web-search-keyless: userAgent must be a non-empty string')
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_LIMIT) {
    throw new Error(`web-search-keyless: maxPages must be an integer from 1 to ${MAX_PAGES_LIMIT}`)
  }
  const provider = new KeylessSearchProvider(() => ({ engines, timeoutMs, userAgent, maxPages }))
  ctx.web.registerSearchProvider({
    id: provider.id,
    title: provider.title,
    description: provider.description,
    available: () => provider.available(),
    search: (request, signal) => provider.search(request, signal)
  })
}

/** Internals the test suite exercises directly. */
export const internals = {
  PROVIDER_ID,
  ENGINE_IDS,
  DEFAULT_ENGINES,
  DEFAULT_TIMEOUT_MS,
  MAX_PAGES_LIMIT,
  MAX_TITLE_CHARS,
  MAX_SNIPPET_CHARS,
  decodeEntities,
  toText,
  makeSource,
  resolveResultUrl,
  parseBingRss,
  parseDuckDuckGoHtml,
  dedupeByUrl
}

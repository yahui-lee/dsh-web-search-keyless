/**
 * Test suite for the keyless search provider.
 *
 * Every network call is stubbed, so `npm test` runs offline. The live
 * smoke test is a separate script (`test/live.mjs`) because it needs network.
 *
 * The command is plain `node --test` with no version-gated flag, so it runs on
 * every Node.js the package claims to support.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, internals } from '../index.js'

const {
  PROVIDER_ID,
  ENGINE_IDS,
  DEFAULT_ENGINES,
  DEFAULT_TIMEOUT_MS,
  MAX_PAGES_LIMIT,
  MAX_TITLE_CHARS,
  decodeEntities,
  toText,
  makeSource,
  resolveResultUrl,
  parseBingRss,
  parseDuckDuckGoHtml,
  dedupeByUrl
} = internals

const BING_RSS = `<?xml version="1.0"?><rss><channel>
<item><title>DeepSeek &amp; Harness</title><link>https://example.com/a?x=1&amp;y=2</link><description>&lt;b&gt;Bold&lt;/b&gt; snippet text</description><pubDate>Mon, 16 Oct 2026 10:00:00 GMT</pubDate></item>
<item><title><![CDATA[Second result]]></title><link>https://example.org/b</link><description>plain</description></item>
<item><title>no link</title><description>skip me</description></item>
<item><title>relative link</title><link>/relative/path</link><description>skip me too</description></item>
</channel></rss>`

const DDG_HTML = `<html><body>
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fpage&amp;rut=1">DDG &quot;quoted&quot; title</a>
<a class="result__snippet" href="#">A <b>snippet</b> here</a>
<a class="result__a" href="https://direct.example/x">Direct link</a>
<a class="result__snippet" href="#">Second snippet</a>
<a class="result__a" href="javascript:void(0)">Rejected scheme</a>
<a class="result__a" href="/local/path">Rejected relative</a>
</body></html>`

/** Capture the provider a plugin registers into a fake seam. */
function register(config) {
  let provider
  apply({ web: { registerSearchProvider: (value) => { provider = value } } }, config)
  return provider
}

/** Replace global fetch for one block, restoring it afterwards. */
async function withFetch(handler, body) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  try {
    return await body()
  } finally {
    globalThis.fetch = original
  }
}

/** Answer with a fixed body for one host and fail for every other. */
function hostResponder(host, payload) {
  return async (url) => {
    if (!String(url).includes(host)) throw new Error(`unexpected host ${url}`)
    return new Response(payload, { status: 200 })
  }
}

test('plugin metadata', () => {
  assert.equal(PROVIDER_ID, 'keyless-scrape')
  assert.deepEqual(ENGINE_IDS, ['bing', 'bing-cn', 'duckduckgo'])
  // The CN host leads: it answers from both networks, while the international
  // host is unreachable from mainland China and would cost a full timeout.
  assert.deepEqual(DEFAULT_ENGINES, ['bing-cn', 'bing', 'duckduckgo'])
  assert.equal(DEFAULT_TIMEOUT_MS, 15000)
  assert.equal(MAX_PAGES_LIMIT, 3)
})

test('decodes named, decimal, and hexadecimal entities', () => {
  assert.equal(decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#65; &#x42;'), 'a & b <c> "d" A B')
  assert.equal(decodeEntities('&unknown; &#; &#x;'), '&unknown; &#; &#x;')
  assert.equal(decodeEntities('&#x110000;'), '&#x110000;')
})

test('reduces markup to text, including double-encoded tags', () => {
  assert.equal(toText('  a\n\n b  <i>c</i> '), 'a b c')
  assert.equal(toText('&lt;b&gt;Bold&lt;/b&gt; rest'), 'Bold rest')
  assert.equal(toText('<![CDATA[raw <tag> text]]>'), 'raw text')
})

test('omits empty optional fields and bounds long ones', () => {
  assert.deepEqual(makeSource({ url: 'u', title: '', snippet: '' }), { url: 'u' })
  const long = makeSource({ url: 'u', title: 'x'.repeat(500) })
  assert.equal(Array.from(long.title).length, MAX_TITLE_CHARS)
  assert.ok(long.title.endsWith('…'))
})

test('accepts only absolute and protocol-relative http(s) result links', () => {
  assert.equal(resolveResultUrl('https://a.example/x'), 'https://a.example/x')
  assert.equal(resolveResultUrl('//host.example/x'), 'https://host.example/x')
  assert.equal(resolveResultUrl('javascript:void(0)'), '')
  assert.equal(resolveResultUrl('/relative/path'), '')
  assert.equal(resolveResultUrl('relative/path'), '')
  assert.equal(resolveResultUrl('file:///etc/passwd'), '')
})

test('unwraps the DuckDuckGo redirect target', () => {
  const wrapped = '//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fpage&rut=1'
  assert.equal(resolveResultUrl(wrapped), 'https://example.net/page')
  assert.equal(resolveResultUrl('//duckduckgo.com/l/?uddg=javascript%3Aalert(1)'), '')
})

test('parses Bing RSS into normalized sources', () => {
  const sources = parseBingRss(BING_RSS)
  assert.equal(sources.length, 2)
  assert.deepEqual(sources[0], {
    url: 'https://example.com/a?x=1&y=2',
    title: 'DeepSeek & Harness',
    snippet: 'Bold snippet text',
    publishedAt: '2026-10-16T10:00:00.000Z'
  })
  assert.deepEqual(sources[1], {
    url: 'https://example.org/b',
    title: 'Second result',
    snippet: 'plain'
  })
})

test('parses DuckDuckGo HTML and pairs snippets by position', () => {
  const sources = parseDuckDuckGoHtml(DDG_HTML)
  assert.equal(sources.length, 2)
  assert.deepEqual(sources[0], {
    url: 'https://example.net/page',
    title: 'DDG "quoted" title',
    snippet: 'A snippet here'
  })
  assert.deepEqual(sources[1], {
    url: 'https://direct.example/x',
    title: 'Direct link',
    snippet: 'Second snippet'
  })
})

test('deduplicates by URL and keeps provider order', () => {
  const unique = dedupeByUrl([
    { url: 'a' }, { url: 'b' }, { url: 'a' }, { url: 'c' }
  ])
  assert.deepEqual(unique.map((source) => source.url), ['a', 'b', 'c'])
})

test('registers a usable provider for an empty config', () => {
  const provider = register({})
  assert.equal(provider.id, PROVIDER_ID)
  assert.equal(provider.available(), true)
  assert.equal(typeof provider.title, 'string')
  assert.equal(typeof provider.description.en, 'string')
})

test('rejects invalid configuration at activation', () => {
  assert.throws(() => register({ engines: 'bing' }), /array of strings/)
  assert.throws(() => register({ engines: [] }), /at least one of/)
  assert.throws(() => register({ engines: ['yahoo'] }), /unknown engine/)
  assert.throws(() => register({ timeoutMs: 0 }), /positive finite/)
  assert.throws(() => register({ timeoutMs: Number.NaN }), /positive finite/)
  assert.throws(() => register({ userAgent: '' }), /non-empty string/)
  assert.throws(() => register({ maxPages: 0 }), /integer from 1 to 3/)
  assert.throws(() => register({ maxPages: 4 }), /integer from 1 to 3/)
  assert.throws(() => register({ maxPages: 1.5 }), /integer from 1 to 3/)
})

test('an unknown engine beside a known one is refused', () => {
  assert.throws(() => register({ engines: ['bing', 'yahoo'] }), /unknown engine\(s\) yahoo/)
})

test('searches Bing and returns normalized sources', async () => {
  const provider = register({ engines: ['bing'] })
  const result = await withFetch(
    hostResponder('bing.com', BING_RSS),
    () => provider.search({ query: 'deepseek harness', maxResults: 5 })
  )
  assert.equal(result.truncated, false)
  assert.equal(result.sources.length, 2)
  assert.equal(result.sources[0].url, 'https://example.com/a?x=1&y=2')
})

test('merges engines concurrently and interleaves them by rank', async () => {
  const provider = register({ engines: ['bing', 'duckduckgo'] })
  const result = await withFetch(
    async (url) => new Response(String(url).includes('bing.com') ? BING_RSS : DDG_HTML, { status: 200 }),
    () => provider.search({ query: 'deepseek harness' })
  )
  assert.deepEqual(result.sources.map((source) => source.url), [
    'https://example.com/a?x=1&y=2',
    'https://example.net/page',
    'https://example.org/b',
    'https://direct.example/x'
  ])
})

test('two engines on one index count as one, so the second index still leads', async () => {
  const provider = register({ engines: ['bing', 'bing-cn', 'duckduckgo'] })
  const result = await withFetch(
    async (url) => new Response(String(url).includes('duckduckgo.com') ? DDG_HTML : BING_RSS, { status: 200 }),
    () => provider.search({ query: 'x' })
  )
  // Without grouping, bing and bing-cn would fill ranks 1-2 and push
  // DuckDuckGo's best hit to rank 3.
  assert.deepEqual(result.sources.map((source) => source.url), [
    'https://example.com/a?x=1&y=2',
    'https://example.net/page',
    'https://example.org/b',
    'https://direct.example/x'
  ])
})

test('a same-index engine is asked only when its partner returned nothing', async () => {
  const provider = register({ engines: ['bing', 'bing-cn'] })
  const seen = []
  const result = await withFetch(
    async (url) => {
      const host = String(url).includes('cn.bing.com') ? 'cn' : 'www'
      seen.push(host)
      // The international host answers an empty feed; the CN host has results.
      return new Response(host === 'www' ? '<rss><channel></channel></rss>' : BING_RSS, { status: 200 })
    },
    () => provider.search({ query: 'x' })
  )
  assert.equal(result.sources.length, 2)
  assert.equal(result.sources[0].url, 'https://example.com/a?x=1&y=2')
  assert.deepEqual(seen, ['www', 'cn'])
})

test('a same-index engine is not asked at all when its partner answered', async () => {
  const provider = register({ engines: ['bing', 'bing-cn'] })
  const seen = []
  const result = await withFetch(
    async (url) => {
      seen.push(String(url).includes('cn.bing.com') ? 'cn' : 'www')
      return new Response(BING_RSS, { status: 200 })
    },
    () => provider.search({ query: 'x' })
  )
  assert.equal(result.sources.length, 2)
  assert.deepEqual(seen, ['www'])
})

test('the default order asks the CN host first and skips the international one', async () => {
  const provider = register({})
  const seen = []
  const result = await withFetch(
    async (url) => {
      const host = String(url).includes('duckduckgo.com') ? 'ddg' : String(url).includes('cn.bing.com') ? 'cn' : 'www'
      seen.push(host)
      // DuckDuckGo is unreachable here, as it is from mainland China.
      if (host === 'ddg') throw new Error('unreachable')
      return new Response(BING_RSS, { status: 200 })
    },
    () => provider.search({ query: 'x' })
  )
  assert.equal(result.sources.length, 2)
  assert.deepEqual(seen, ['cn', 'ddg'])
})

test('an empty response body is retried once', async () => {
  const provider = register({ engines: ['bing'] })
  let calls = 0
  const result = await withFetch(
    async () => {
      calls += 1
      // Bing intermittently answers 200 with no body at all.
      return new Response(calls === 1 ? '' : BING_RSS, { status: 200 })
    },
    () => provider.search({ query: 'x' })
  )
  assert.equal(calls, 2)
  assert.equal(result.sources.length, 2)
})

test('a body that stays empty is parsed once, not retried', async () => {
  const provider = register({ engines: ['bing'] })
  let calls = 0
  await withFetch(
    async () => {
      calls += 1
      return new Response('', { status: 200 })
    },
    async () => {
      await assert.rejects(() => provider.search({ query: 'x' }), /no engine returned a parseable result/)
    }
  )
  assert.equal(calls, 2)
})

test('one failing engine does not fail the search', async () => {
  const provider = register({ engines: ['bing', 'duckduckgo'] })
  const result = await withFetch(
    async (url) => {
      if (String(url).includes('bing.com')) throw new Error('bing unreachable')
      if (!String(url).includes('duckduckgo.com')) throw new Error(`unexpected host ${url}`)
      return new Response(DDG_HTML, { status: 200 })
    },
    () => provider.search({ query: 'deepseek harness' })
  )
  assert.deepEqual(result.sources.map((source) => source.url), [
    'https://example.net/page',
    'https://direct.example/x'
  ])
})

test('a duplicate URL across engines is kept once, at its first rank', async () => {
  const shared = `<rss><channel><item><title>Shared</title><link>https://shared.example/</link><description>d</description></item></channel></rss>`
  const provider = register({ engines: ['bing', 'duckduckgo'] })
  const result = await withFetch(
    async (url) => new Response(String(url).includes('bing.com') ? shared : DDG_HTML, { status: 200 }),
    () => provider.search({ query: 'x' })
  )
  const urls = result.sources.map((source) => source.url)
  assert.equal(urls.filter((url) => url === 'https://shared.example/').length, 1)
  assert.equal(urls[0], 'https://shared.example/')
})

test('marks a provider-side cut as truncated', async () => {
  const provider = register({ engines: ['bing'] })
  const result = await withFetch(
    hostResponder('bing.com', BING_RSS),
    () => provider.search({ query: 'x', maxResults: 1 })
  )
  assert.equal(result.sources.length, 1)
  assert.equal(result.truncated, true)
})

test('reports every engine failure as WEB_PROVIDER_ERROR', async () => {
  const provider = register({})
  await withFetch(
    async () => new Response('nope', { status: 503 }),
    async () => {
      await assert.rejects(
        () => provider.search({ query: 'x' }),
        (error) => {
          assert.equal(error.code, 'WEB_PROVIDER_ERROR')
          assert.match(error.message, /bing answered HTTP 503/)
          assert.match(error.message, /duckduckgo answered HTTP 503/)
          return true
        }
      )
    }
  )
})

test('reports an empty result set as a failure, not as zero sources', async () => {
  const provider = register({ engines: ['bing'] })
  await withFetch(
    hostResponder('bing.com', '<rss><channel></channel></rss>'),
    async () => {
      await assert.rejects(
        () => provider.search({ query: 'x' }),
        (error) => {
          assert.equal(error.code, 'WEB_PROVIDER_ERROR')
          assert.match(error.message, /no engine returned a parseable result/)
          return true
        }
      )
    }
  )
})

test('honors a caller that has already cancelled', async () => {
  const provider = register({})
  await assert.rejects(
    () => provider.search({ query: 'x' }, AbortSignal.abort()),
    (error) => {
      assert.equal(error.code, 'WEB_ABORTED')
      return true
    }
  )
})

test('passes the caller signal down to fetch', async () => {
  const provider = register({ engines: ['bing'] })
  const controller = new AbortController()
  await withFetch(
    async (url, init) => {
      assert.equal(init.signal.aborted, false)
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    },
    async () => {
      await assert.rejects(
        () => provider.search({ query: 'x' }, controller.signal),
        (error) => {
          assert.equal(error.code, 'WEB_ABORTED')
          return true
        }
      )
    }
  )
})

test('maxPages repeats the request per engine', async () => {
  const provider = register({ engines: ['bing'], maxPages: 2 })
  const seen = []
  const result = await withFetch(
    async (url) => {
      seen.push(String(url))
      return new Response(BING_RSS, { status: 200 })
    },
    () => provider.search({ query: 'x' })
  )
  assert.equal(seen.length, 2)
  // The same page twice still yields each URL once.
  assert.equal(result.sources.length, 2)
})

test('stops reading a body at the byte cap', async () => {
  const provider = register({ engines: ['bing'] })
  const filler = 'x'.repeat(3 * 1024 * 1024)
  const huge = [
    '<item><title>first</title><link>https://one.example/</link><description>kept</description></item>',
    `<item><title>second</title><link>https://two.example/</link><description>${filler}</description></item>`
  ].join('')
  const result = await withFetch(
    hostResponder('bing.com', huge),
    () => provider.search({ query: 'x' })
  )
  // The read stops at the cap, so the document's tail is never parsed; the
  // complete item ahead of it still yields a source.
  assert.deepEqual(result.sources.map((source) => source.url), ['https://one.example/'])
  assert.equal(result.sources[0].snippet, 'kept')
})

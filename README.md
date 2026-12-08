# dsh-web-search-keyless

A keyless **web search provider** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

The shipped DSH composition registers only two search backends, and both need a
DeepSeek credential: `deepseek-official` (Messages search) and
`deepseek-search-api` (`/v1/tools/search`, billed per search). This bundle adds
a third, `keyless-scrape`, which reads public Bing and DuckDuckGo result pages
over plain HTTP and parses them into the seam's normalized result shape. No API
key, no sign-in, no per-search charge.

It registers **no fetch provider**, so `web_fetch` is unaffected.

English | [中文](README.zh.md)

## Install

Requires DeepSeek Harness `>=0.2.0 <0.3.0` and Node.js 22 or newer.

`<profile>` is the profile you actually run: `desktop` for the Desktop client,
`web` for the browser interface. A plugin is installed into one profile only, so
installing into the wrong one leaves the plugin absent from the interface you
use. Installing into both means running the command twice.

```sh
dsh plugin --profile <profile> add github:yahui-lee/dsh-web-search-keyless
```

Pin a commit when you want an install that a later push cannot change:

```sh
dsh plugin --profile <profile> add github:yahui-lee/dsh-web-search-keyless#<sha>
```

Or install a local checkout:

```sh
dsh plugin --profile <profile> add ./dsh-web-search-keyless
```

There is no build step and no dependency to allowlist: the package ships plain
ESM JavaScript, imports nothing at runtime, and declares no `prepare` script.

## Enable

1. Open **Plugins > Built-in plugin settings > Web search and fetch**.
2. Choose **Keyless web search (Bing / DuckDuckGo)** under **Search**.

Or pin it in the profile's `cordis.patch.yml`:

```yaml
- id: web
  config:
    searchProvider: keyless-scrape
```

## Configuration

The plugin exports no `Config` schema, so these fields are set in the plugin
row's `config` and do not appear in the settings form. An absent field takes
its default.

| Field | Default | Meaning |
|---|---|---|
| `engines` | `['bing-cn', 'bing', 'duckduckgo']` | Engines asked for every search |
| `timeoutMs` | `15000` | Per-engine request timeout |
| `userAgent` | a product agent string | `User-Agent` sent to the engines |
| `maxPages` | `1` | Pages requested per engine, from 1 to 3 |

```yaml
- insert:
    - id: web-search-keyless
      name: 'dsh-web-search-keyless'
      config:
        engines: ['bing-cn', 'duckduckgo']
        timeoutMs: 8000
```

## How it works

`dsh-tool-web` never talks to a provider. It calls `ctx.web.search()`, and
`ctx.web` picks a registered provider at call time: a pinned `searchProvider`
wins, then the provider preferred for the request's model route, then the only
usable provider. This bundle registers one more candidate in that registry:

```text
web_search({ queries: [...] })
  └─ dsh-tool-web          validates arguments, fans out, merges, formats
      └─ ctx.web.search()  selects a provider, enforces maxResults
          └─ keyless-scrape  GET a public result page, parse it
```

A search asks every configured index at the same time and interleaves their
sources by rank, so the list leads with each index's best hit rather than with
one index's whole page. `bing` and `bing-cn` read the same index and count as
one, so a second index keeps its weight; the international host is asked only
when the CN host returns nothing, so a healthy primary costs no extra request.
The CN host leads by default because it answers from both mainland and overseas
networks, while the international host is unreachable from mainland China and
would otherwise cost a full request timeout on every search there. An engine
that answers `200` with an empty body is retried once, which recovers Bing's
intermittent empty answers. Results are deduplicated by URL and bounded by the
request's `maxResults`, with `truncated` set when the cut came from the
provider rather than the seam. An engine that fails or parses to nothing
contributes nothing, and the search fails only when no engine produced a
source.

## Limits

- **It reads public result pages, not a search API.** Results are less complete
  than a paid backend, snippets are short, and there is no provider-generated
  answer. Bing and DuckDuckGo can change their markup, at which point a search
  fails until this package is updated.
- **No engine serves a second page.** Bing's RSS and HTML endpoints ignore
  `first`, `start`, and `offset`; DuckDuckGo's `s` offset returns mostly the
  same links as page 1. Breadth comes from querying several indexes at once,
  not from paging one, so `maxPages` above 1 costs requests without adding
  sources on the engines shipped here.
- **Your query leaves the machine.** Each search sends the query text to every
  configured engine. Nothing else is sent, and no result page is fetched.
- **No JavaScript, no sign-in.** Only the first result page of each engine is
  read.
- **DuckDuckGo is unreachable from mainland China**, and the domestic engines
  are not usable without a key: Baidu returns an empty body, Sogou a
  verification page, and 360, Quark, and Toutiao either block automated
  requests or keep their result links inside JavaScript. A search on a
  mainland network therefore runs on Bing alone, through the `bing-cn` host.
- **The provider offers no `ready()`**, so it counts as ready for every model
  route; a search that cannot reach any engine fails with `WEB_PROVIDER_ERROR`
  naming each engine's failure.

## Development

```sh
npm test          # 28 offline tests, no network
npm run test:live # real searches against the engines
```

`npm test` stubs `fetch` and covers both parsers, entity decoding, URL
validation, the per-index merge, the engine fallback, the result bound,
cancellation, and the byte cap. `npm run test:live` runs real searches and is
the way to notice that an engine changed its markup; pass your own queries as
arguments to test them.

## Issues

When a search starts failing with `WEB_PROVIDER_ERROR`, an engine has most
likely changed its markup. Open an issue at
<https://github.com/yahui-lee/dsh-web-search-keyless/issues> with the query you
used and the failure text, which names each engine's outcome.

## License

MIT

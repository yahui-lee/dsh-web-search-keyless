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
| `engines` | `['bing', 'bing-cn', 'duckduckgo']` | Engines tried in order until one returns a source |
| `timeoutMs` | `15000` | Per-engine request timeout |
| `userAgent` | a product agent string | `User-Agent` sent to the engines |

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

A search tries each configured engine in order and returns the first one that
yields at least one source. Results are deduplicated by URL and bounded by the
request's `maxResults`, with `truncated` set when the cut came from the
provider rather than the seam.

## Limits

- **It reads public result pages, not a search API.** Results are less complete
  than a paid backend, snippets are short, and there is no provider-generated
  answer. Bing and DuckDuckGo can change their markup, at which point a search
  fails until this package is updated.
- **Your query leaves the machine.** Each search sends the query text to the
  configured engines. Nothing else is sent, and no result page is fetched.
- **No JavaScript, no sign-in, no pagination.** Only the first result page of
  each engine is read.
- **The provider offers no `ready()`**, so it counts as ready for every model
  route; a search that cannot reach any engine fails with `WEB_PROVIDER_ERROR`
  naming each engine's failure.

## Development

```sh
npm test          # 20 offline tests, no network
npm run test:live # real searches against the engines
```

`npm test` stubs `fetch` and covers both parsers, entity decoding, URL
validation, the engine fallback order, the result bound, cancellation, and the
byte cap. `npm run test:live` runs real searches and is the way to notice that
an engine changed its markup; pass your own queries as arguments to test them.

## Issues

When a search starts failing with `WEB_PROVIDER_ERROR`, an engine has most
likely changed its markup. Open an issue at
<https://github.com/yahui-lee/dsh-web-search-keyless/issues> with the query you
used and the failure text, which names each engine's outcome.

## License

MIT

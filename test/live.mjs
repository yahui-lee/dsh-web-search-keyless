/**
 * Live smoke test: runs real searches through the provider.
 *
 * Not part of `npm test`, which is offline. Run it with `npm run test:live`
 * when you want to know whether the engines still answer and parse.
 */

import { apply, internals } from '../index.js'

const { PROVIDER_ID } = internals

const queries = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : ['deepseek harness plugin', 'node.js http proxy']

let provider
apply({ web: { registerSearchProvider: (value) => { provider = value } } }, {})

let failed = 0
for (const query of queries) {
  console.log(`\n=== ${JSON.stringify(query)} via ${PROVIDER_ID} ===`)
  try {
    const result = await provider.search({ query, maxResults: 5 })
    console.log(`sources: ${result.sources.length}, truncated: ${result.truncated}`)
    for (const source of result.sources) {
      console.log('---')
      console.log(`url     ${source.url}`)
      console.log(`title   ${source.title ?? '(none)'}`)
      console.log(`snippet ${(source.snippet ?? '').slice(0, 120)}`)
      console.log(`date    ${source.publishedAt ?? '(none)'}`)
    }
    if (result.sources.length === 0) failed += 1
  } catch (error) {
    failed += 1
    console.log(`FAILED code=${error.code}`)
    console.log(error.message)
    if (error.cause !== undefined) console.log(`cause: ${String(error.cause)}`)
  }
}

process.exitCode = failed === 0 ? 0 : 1

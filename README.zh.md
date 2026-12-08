# dsh-web-search-keyless

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供一个**免密钥的网页搜索后端**。

DSH 官方组合里注册的搜索后端只有两个，都需要 DeepSeek 凭据：`deepseek-official`（Messages 搜索）和 `deepseek-search-api`（`/v1/tools/search`，按次计费）。本插件注册第三个后端 `keyless-scrape`：用普通 HTTP 请求读取 Bing 和 DuckDuckGo 的公开结果页，并解析成 web 能力层的标准结果结构。不需要 API Key，不需要登录，也不产生按次费用。

它**不注册抓取后端**，所以 `web_fetch` 不受影响。

[English](README.md) | 中文

## 安装

需要 DeepSeek Harness `>=0.2.0 <0.3.0`，以及 Node.js 22 或更高版本。

`<profile>` 要填你实际使用的 profile：Desktop 客户端是 `desktop`，浏览器界面是 `web`。插件只装进一个 profile，装错了在你用的界面里就看不到它；两边都要用，就把命令执行两次。

```sh
dsh plugin --profile <profile> add github:yahui-lee/dsh-web-search-keyless
```

如果希望安装结果不受后续推送影响，可以钉住某个提交：

```sh
dsh plugin --profile <profile> add github:yahui-lee/dsh-web-search-keyless#<sha>
```

或者安装本地目录：

```sh
dsh plugin --profile <profile> add ./dsh-web-search-keyless
```

没有构建步骤，也没有需要放行的依赖：包内是纯 ESM JavaScript，运行时不 import 任何包，也没有 `prepare` 脚本。

## 启用

1. 打开 **插件 > 内置插件设置 > 网页搜索与抓取**。
2. 在 **搜索** 中选择 **Keyless web search (Bing / DuckDuckGo)**。

也可以在 profile 的 `cordis.patch.yml` 里直接钉住：

```yaml
- id: web
  config:
    searchProvider: keyless-scrape
```

## 配置

插件不导出 `Config` schema，所以下面这些字段要写在插件行的 `config` 里，不会出现在设置表单中。缺省时取默认值。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `engines` | `['bing-cn', 'bing', 'duckduckgo']` | 每次搜索都会请求的引擎 |
| `timeoutMs` | `15000` | 单个引擎的请求超时 |
| `userAgent` | 产品标识字符串 | 发给引擎的 `User-Agent` |
| `maxPages` | `1` | 每个引擎请求的页数，取值 1 到 3 |

```yaml
- insert:
    - id: web-search-keyless
      name: 'dsh-web-search-keyless'
      config:
        engines: ['bing-cn', 'duckduckgo']
        timeoutMs: 8000
```

## 工作方式

`dsh-tool-web` 从不直接接触后端。它调用 `ctx.web.search()`，由 `ctx.web` 在调用时选择提供者：已钉住的 `searchProvider` 优先，其次是该请求模型路由偏好的提供者，最后是唯一可用的提供者。本插件就是往这个注册表里多加一个候选：

```text
web_search({ queries: [...] })
  └─ dsh-tool-web          校验参数、并发扇出、合并、格式化
      └─ ctx.web.search()  选择提供者、强制 maxResults
          └─ keyless-scrape  GET 公开结果页并解析
```

一次搜索会同时请求所有配置的索引，并按排名交错合并它们的结果，这样列表开头是每个索引各自最好的结果，而不是某一个索引的整页。`bing` 和 `bing-cn` 读的是同一个索引，算作一个，所以第二个索引的权重不会被稀释；只有国内站没返回结果时才会去请求国际站，因此主站正常时不会多发一次请求。默认把国内站放在首位，是因为它在国内外网络都能访问，而国际站在中国大陆连不上，放在首位会让每次搜索都白等一个完整的请求超时。引擎返回 `200` 但正文为空时会重试一次，这能救回 Bing 间歇性的空响应。结果按 URL 去重，并按请求的 `maxResults` 截断；如果截断发生在本插件内部，`truncated` 会被置为 true。某个引擎失败或解析不出结果时只是不贡献来源，只有所有引擎都没有结果时搜索才失败。

## 局限

- **它读取的是公开结果页，不是搜索 API。** 结果不如付费后端完整，摘要较短，也没有提供者生成的答案。Bing 和 DuckDuckGo 改了页面结构后，搜索会失败，需要更新本插件。
- **没有引擎提供真正的第二页。** Bing 的 RSS 和 HTML 端点都忽略 `first`、`start`、`offset`；DuckDuckGo 的 `s` 偏移返回的链接大多与第一页重复。广度来自同时查询多个索引，而不是对单个引擎翻页，因此在目前这些引擎上把 `maxPages` 调到 1 以上只会增加请求，不会增加来源。
- **查询词会离开本机。** 每次搜索都会把查询词发给所有配置的引擎。除此之外不发送任何内容，也不会抓取结果页。
- **不支持 JavaScript、不支持登录。** 每个引擎只读取第一页结果。
- **DuckDuckGo 在中国大陆连不上，而国内引擎在免密钥下都不可用**：百度返回空正文，搜狗返回验证页，360、夸克、头条要么拦截自动化请求，要么把结果链接放在 JavaScript 里。因此在国内网络下，搜索实际只靠 Bing 的国内站完成。
- **本提供者没有 `ready()`**，所以对所有模型路由都算就绪；当所有引擎都连不上时，搜索以 `WEB_PROVIDER_ERROR` 失败，并列出每个引擎的失败原因。

## 开发

```sh
npm test          # 28 个离线测试，不联网
npm run test:live # 对真实引擎发起搜索
```

`npm test` 会替换 `fetch`，覆盖两个解析器、实体解码、URL 校验、按索引合并、引擎回退、结果上限、取消信号和字节上限。`npm run test:live` 发起真实搜索，用来发现某个引擎改了页面结构；可以把自己的查询词作为参数传进去。

## 问题反馈

如果搜索开始以 `WEB_PROVIDER_ERROR` 失败，多半是某个引擎改了页面结构。请到 <https://github.com/yahui-lee/dsh-web-search-keyless/issues> 提交 issue，并附上你用的查询词和失败信息——失败信息里列出了每个引擎的实际情况。

## 许可证

MIT

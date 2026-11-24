export const DESCRIPTION = `Search the web for current information.

Backends (tried in order, first non-empty wins): DeepSeek Search (best CJK coverage,
returns publish dates) → Tavily → DuckDuckGo scraping. 8s timeout per backend.

Query operators — supported by the primary backend. Use them, they are free:
  site:github.com        restrict to a site   (multiple: site:a OR site:b)
  -site:example.com      exclude a site
  "exact phrase"         exact phrase match
  -keyword               exclude pages containing the keyword
  lang:zh,en             restrict language
  after:2026-10-01       published after this date
  before:2026-06-01      published before this date

Use \`after:\` whenever the question is time-sensitive (latest / this year / release /
what changed). Results carry a publish date when known — cite it when freshness matters.

If search times out or returns nothing twice, use prior knowledge instead of retrying.`;

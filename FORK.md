# agy-cli-relay

这是 [magpie-community/plugins](https://github.com/magpie-community/plugins) 中
`packages/agy-cli` 插件（`@magpie-community/opencode-agy-cli-auth`，0.1.214 基线）
的本地 fork：让 agy 以 Gemini API Key 模式连接 Gemini API 中转站。

- Sign in 增加「中转 API Key（BaseURL + Key）」，每个中转是 magpie 里的一个账号，
  可像订阅账号一样切换、轮换和故障转移
- 每个中转账号的 agy 以 `GEMINI_API_KEY` 和 `GOOGLE_GEMINI_BASE_URL` 启动，
  不读也不写 Google 登录
- `relay-proxy.mjs` 是 agy 与中转之间的本地代理：先查中转的模型列表，
  列表里有 `gemini-3.1-flash-lite-preview` 就原样放行（模型和等级都不动）；
  没有但有 `gemini-3.1-flash-lite` 就只把模型名改写为 `gemini-3.1-flash-lite`（保留原思考等级）；
  两者都没有才把 agy 内部的 lite 调用改写为 `gemini-3.8-flash` / `low`
- 上游 PR：<https://github.com/magpie-community/plugins/pull/1829>
  （分支 `hankgcn:feat/agy-cli-relay`，基于上游 main `bdd36c3`，版本 0.1.186；
  本仓库是其功能等价的独立副本，基于 0.1.214）

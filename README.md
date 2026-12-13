# browser-cli
a browser for terminal without any gui



## This is a *wishcoding* project…
as-is, no support, just a toy project, PRs may be ignored



## Depends
`w3m deno`, optional: `termux-api`



## Notes
Before the first launch, ensure `DENO_TS_FILE` in webview points to your render-proxy.ts path (defaults to `$HOME/render-proxy.ts`), then run `DEBUG=1 NO_W3M=1 ./webview https://example.com` (ignore any automatic redirects if you are using `termux-api`). Observe Deno as it downloads `happy-dom`, and press Enter once the download is complete.
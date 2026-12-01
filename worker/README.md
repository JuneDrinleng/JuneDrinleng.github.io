# 博客内容与会话鉴权 API（Cloudflare Worker）

本目录提供让知识库正文「真正只对鉴权所有者可见」且支持 **14 天免重登（同站 `HttpOnly` Cookie）** 的 Worker 实现。
公开 GitHub Pages（`wiki.junedrinleng.com`）不打包任何文章 Markdown；前端通过 GitHub OAuth 一次性验身后，由挂载在 `api.junedrinleng.com` 的 Worker 签发 `__Host-lune_session` 会话 Cookie 并代理读取 **private repo**。

## 架构

```
Private repo: JuneDrinleng/notes
  posts/*.md       中文
  posts-en/*.md    英文
  graph/graph.json 知识图谱增强结构（可选）
  wiki/*.md        Wiki 术语 / 技术 / 方案词条（可选，跳过 README.md 与 _*）

Cloudflare Worker（同时保留 junedrinlengblog.zhuzilan520.workers.dev 并绑定自定义域 api.junedrinleng.com）
  POST /api/session                → 用一次性 GitHub OAuth token 换取 __Host-lune_session (HttpOnly Cookie)
  GET  /api/session                → 校验当前会话并在剩余 < 7 天时自动续期至 14 天
  POST /api/logout                 → 清除 __Host-lune_session Cookie
  GET  /api/posts?lang=zh|en       → [{ slug, markdown }, ...]
  GET  /api/posts/:slug?lang=zh|en → { slug, markdown }
  GET  /api/graph                  → graph/graph.json 图谱结构 JSON
  GET  /api/wiki                   → [{ slug, markdown }, ...]（wiki/*.md）
  GET  /api/wiki/:slug             → { slug, markdown }
  - 登录时校验一次 GitHub /user 是否为 ALLOWED_OWNER，之后全部通过本地 Web Crypto HMAC-SHA256 验签（< 0.1ms，零额外子请求）
  - 用 PRIVATE_REPO_TOKEN（Worker Secret）读取 private repo
```

## Cloudflare 配置步骤

### 1. 给知识库配置 `wiki.junedrinleng.com`

1. 在 Cloudflare 的 **`junedrinleng.com`** 域名 → **DNS** → 添加一条 `CNAME` 记录：
   - Name：`wiki`
   - Target：`junedrinleng.github.io`
   - Proxy status：建议先设为 **DNS only（灰色云朵）**，以便 GitHub Pages 自动签发 HTTPS 证书。
2. 在 GitHub 仓库 `JuneDrinleng/JuneDrinleng.github.io` → **Settings** → **Pages** → **Custom domain** 填入 `wiki.junedrinleng.com` 并勾选 **Enforce HTTPS**。

### 2. 给 Worker 绑定同站接口子域名 `api.junedrinleng.com`

在 Cloudflare Dashboard → **Workers & Pages** → 点进你的 Worker（`junedrinlengblog`）→ **Settings** → **Domains & Routes** → **Add** → **Custom Domain**：

- 输入 `api.junedrinleng.com` 并保存（Cloudflare 会自动在 `junedrinleng.com` 下添加记录并签发 SSL 证书）。
- **不要删除**原有的 `junedrinlengblog.zhuzilan520.workers.dev`，这样 GitHub OAuth App 里登记的回调地址完全无需改动。

### 3. 配置 `SESSION_SECRET` 密钥与环境变量

生成一个 32 字节以上的随机高强度密钥（例如运行 `openssl rand -hex 32`），添加到 Worker 的 **Variables and Secrets**（类型选 **Secret**）：

```bash
wrangler secret put SESSION_SECRET
wrangler secret put PRIVATE_REPO_TOKEN
```

环境变量（Plaintext / `[vars]`）配置为：

```toml
[vars]
PRIVATE_REPO        = "JuneDrinleng/notes"
PRIVATE_REPO_BRANCH = "main"
ALLOWED_OWNER       = "JuneDrinleng"
ALLOWED_ORIGINS     = "https://wiki.junedrinleng.com,http://localhost:5173"
```

### 4. 配置旧域名 `lune.ltd` 自动 301 跳转（到期前过渡）

1. 在 Cloudflare 进入 **`lune.ltd`** 域名 → **DNS**：确保根记录 `@`（及 `www`）已开启 **Proxied（橙色云朵）**（若原先指向 GitHub Pages 是灰色云朵，切为橙色云朵或改为 `A @ 192.0.2.1` 橙色云朵）。
2. 进入 **`lune.ltd`** 的 **Rules（规则）** → **Redirect Rules（重定向规则）** → **Create rule**：
   - When incoming requests match：**All incoming requests**
   - URL redirect → Type：**Dynamic**
   - Expression：`concat("https://wiki.junedrinleng.com", http.request.uri.path)`
   - Status code：**301**，勾选 **Preserve query string**，点击 **Deploy**。

## 前端环境变量（可选）

- `VITE_BLOG_API`：默认 `https://api.junedrinleng.com`
- `VITE_OAUTH_BASE`：默认 `https://junedrinlengblog.zhuzilan520.workers.dev`

## 安全边界

- OAuth 仅请求 `read:user`（零仓库读写权限），且一次性 GitHub Token 在换取会话后立即丢弃，前端不留存。
- 生产环境（`wiki.junedrinleng.com` ↔ `api.junedrinleng.com` 同属 `junedrinleng.com` 同站）会话凭证存放于 `__Host-lune_session`（`HttpOnly; Secure; SameSite=Lax; Path=/`），前端 JS 完全无法读取，防止离线盗用与子域覆盖。
- 如需紧急吊销所有已登录设备，只需在 Cloudflare 后台更新 `SESSION_SECRET` 即可全网立即失效。

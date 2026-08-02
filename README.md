# Free AI Proxy

Lightweight, multi-instance OpenAI-compatible proxy for free LLM providers.  
1 dependency (undici), chạy trên Node.js 22+.

---

## Triển khai

### Case 1: Cá nhân, 1 container (đơn giản nhất)

Dùng 1 mình, không cần scale. Chạy 1 lệnh:

```bash
cd free-proxy
docker build -t free-proxy .
docker run -d --name free-proxy -p 8080:3000 free-proxy
```

Xong. API tại `http://localhost:8080/v1/chat/completions`.

Kiểm tra:
```bash
curl http://localhost:8080/health
curl http://localhost:8080/v1/models
```

Dừng:
```bash
docker stop free-proxy && docker rm free-proxy
```

---

### Case 2: Multi-instance, không proxy (tăng throughput)

Mỗi container = IP riêng → tăng throughput khi dùng nhiều instance.

```bash
cd free-proxy
cp env.example .env
```

`.env`:
```bash
PROVIDERS=opencode,openrouter
OPENROUTER_API_KEY=sk-or-v1-xxxxxxxxxxxxxxxxxxxx
LB_PORT=8080
CHECKER_PORT=8081
PROXY_1=
PROXY_2=
PROXY_3=
```

Chạy:
```bash
docker compose up --build -d
```

Kiểm tra tất cả instance:
```bash
curl http://localhost:8081/check
curl http://localhost:8080/lb/status
```

Dừng:
```bash
docker compose down
```

---

### Case 3: Multi-instance + relay (bypass rate limit cả OpenCode)

Mỗi instance đi qua relay khác nhau → IP khác nhau → bypass rate limit.

#### Bước 1: Deploy relay (free)

Chọn 1 hoặc nhiều platform:

**Cloudflare Workers** (100K req/day free):
```bash
cd relay
npx wrangler login
npx wrangler deploy
# → https://free-proxy-relay.<your>.workers.dev
```

**Deno Deploy** (100K req/day free):
```bash
cd relay
deployctl deploy --project=free-relay deno-relay.ts
# → https://free-relay.deno.dev
```

**Vercel Edge** (100K req/month free):
```bash
# Tạo project Vercel, push relay/vercel-relay.js thành api/relay.js
# → https://your-relay.vercel.app/api/relay
```

#### Bước 2: Cấu hình .env

```bash
PROVIDERS=opencode,openrouter
LB_PORT=8080
CHECKER_PORT=8081
PROXY_1=https://free-proxy-relay.your-name.workers.dev
PROXY_2=https://free-relay.deno.dev
PROXY_3=https://your-relay.vercel.app/api/relay
```

#### Bước 3: Chạy

```bash
docker compose up --build -d
```

Kiểm tra:
```bash
# Xem từng instance đi qua proxy nào
curl http://localhost:8081/check
```

Response sẽ hiện `"proxy": "https://..."` cho mỗi instance.

---

### Case 4: Multi-instance + SOCKS5/HTTP proxy truyền thống

Nếu bạn có sẵn proxy (Oracle VPS, Webshare, residential proxy...):

`.env`:
```bash
PROXY_1=socks5://user:pass@vps1.example.com:1080
PROXY_2=http://user:pass@vps2.example.com:8080
PROXY_3=socks5://user:pass@rotating.proxy.io:9000
```

```bash
docker compose up --build -d
```

---

### Case 5: Không Docker, chạy trực tiếp

```bash
cd free-proxy
npm install
node server.js
# Một instance tại :3000
```

Hoặc full stack:
```bash
# Terminal 1: instance 1
PORT=3001 INSTANCE_ID=inst-1 node server.js

# Terminal 2: instance 2
PORT=3002 INSTANCE_ID=inst-2 node server.js

# Terminal 3: load balancer
BACKEND_HOSTS=localhost:3001,localhost:3002 PORT=8080 node lb.js

# Terminal 4: checker
BACKEND_HOSTS=localhost:3001,localhost:3002 PORT=8081 node checker.js
```

---

## Chọn case nào?

| Tình huống | Case | Ghi chú |
|---|---|---|
| Dùng 1 mình, test thử | Case 1 | 1 lệnh, xong |
| Dùng thường xuyên, muốn nhanh hơn | Case 2 | 3 instance |
| Bị OpenCode rate-limit | Case 3 | Deploy relay free, mỗi instance IP riêng |
| Có sẵn proxy/VPS | Case 4 | Cắm vào dùng |
| Không muốn Docker | Case 5 | Chạy Node trực tiếp |

---

## API Reference

Base URL: `http://localhost:8080`

### POST /v1/chat/completions

OpenAI-compatible chat endpoint. Auto-routes to the correct provider based on model name.

**Request:**

```json
{
  "model": "deepseek-v4-flash-free",
  "messages": [
    { "role": "user", "content": "Hello" }
  ],
  "stream": true
}
```

**Model routing:**

| Model pattern | Routes to |
|---|---|
| `openrouter/free` | OpenRouter Free Router (random free model) |
| `<org>/<model>:free` | OpenRouter (specific free model) |
| `openrouter/<model>` | OpenRouter (explicit) |
| `<org>/<model>` | OpenRouter (nếu provider enabled) |
| `opencode/<model>` | OpenCode Free (explicit) |
| Anything else | OpenCode Free |

**Response:** Standard OpenAI chat completion (streamed or non-streamed).

**Headers returned:**
- `X-Instance-Id` — which proxy instance handled the request
- `X-Backend-Ip` — which backend the LB routed to

---

### GET /v1/models

List available models from all enabled providers.

**Response:**

```json
{
  "object": "list",
  "data": [
    { "id": "deepseek-v4-flash-free", "object": "model" },
    { "id": "openrouter/free", "object": "model" },
    { "id": "deepseek/deepseek-r1:free", "object": "model" },
    { "id": "meta-llama/llama-4-maverick:free", "object": "model" }
  ]
}
```

> Model list is dynamic — fetched live from upstream on each call.

---

### GET /health

Per-instance health check (hit directly on proxy container, or via LB for a random instance).

**Response:**

```json
{
  "instance": "abc123def",
  "providers": {
    "opencode": { "status": 200, "ok": true },
    "openrouter": { "status": 200, "ok": true }
  },
  "ok": true
}
```

| Field | Description |
|---|---|
| `instance` | Container hostname (unique per replica) |
| `providers.<name>.ok` | Provider reachable and authenticated |
| `ok` | `true` only if ALL enabled providers healthy |

**Status codes:** `200` all healthy, `503` one or more down.

---

### GET /lb/status

Load balancer pool status — shows all discovered backends.

**Response:**

```json
{
  "total": 3,
  "alive": 3,
  "dead": 0,
  "backends": [
    { "ip": "172.18.0.2", "healthy": true },
    { "ip": "172.18.0.3", "healthy": true },
    { "ip": "172.18.0.4", "healthy": true }
  ]
}
```

---

### GET :8081/check

Instance checker — resolves all proxy containers via DNS and health-checks each one individually.

**Response:**

```json
{
  "total": 3,
  "alive": 3,
  "dead": 0,
  "instances": [
    { "ip": "172.18.0.2", "instance": "abc123", "ok": true, "providers": { "opencode": { "ok": true } } },
    { "ip": "172.18.0.3", "instance": "def456", "ok": true, "providers": { "opencode": { "ok": true } } }
  ]
}
```

---

## Configuration

| ENV | Default | Description |
|---|---|---|
| `PROVIDERS` | `opencode,openrouter` | Comma-separated list of enabled providers |
| `OPENROUTER_API_KEY` | (empty) | OpenRouter API key (get from https://openrouter.ai/keys) |
| `REPLICAS` | `3` | Number of proxy instances |
| `LB_PORT` | `8080` | Load balancer exposed port |
| `CHECKER_PORT` | `8081` | Instance checker exposed port |
| `INSTANCE_ID` | container hostname | Override instance identity |
| `HEALTH_INTERVAL` | `5000` | LB health check interval (ms) |

---

## Architecture

```
Client
  │
  ▼
:8080 (lb.js)
  │  round-robin + failover
  ├──► proxy-1 ──► OpenCode Free / OpenRouter Free
  ├──► proxy-2 ──► OpenCode Free / OpenRouter Free
  └──► proxy-3 ──► OpenCode Free / OpenRouter Free

:8081 (checker.js) ──► health-checks all instances
```

**Load balancer behavior:**
- Discovers backends via Docker DNS every 5s
- Health-checks each backend's `/health` endpoint
- Unhealthy backends removed from pool immediately
- On connection error: auto-retry next healthy backend (max 2 retries)
- Client sees 503 only if ALL backends are down

**OpenCode Free:**
- Direct passthrough to `opencode.ai/zen/v1`
- No auth, no fingerprint, no bootstrap

**OpenRouter Free:**
- Routes to `openrouter.ai/api/v1` — OpenAI-compatible
- Cần API key (đăng ký free tại https://openrouter.ai/keys)
- Model `openrouter/free`: router tự chọn model free ngẫu nhiên (hỗ trợ vision, tool calling, structured output)
- Model `<org>/<model>:free`: chọn model free cụ thể (ví dụ `deepseek/deepseek-r1:free`)
- Nhiều model free: DeepSeek R1, Llama 4, Qwen, Gemma, và nhiều model community khác
- Rate limit thấp hơn paid models nhưng đủ dùng cho dev/test

---

## Usage with OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:8080/v1", api_key="unused")

response = client.chat.completions.create(
    model="deepseek-v4-flash-free",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(response.choices[0].message.content)
```

```javascript
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://localhost:8080/v1", apiKey: "unused" });

const res = await client.chat.completions.create({
  model: "deepseek-v4-flash-free",
  messages: [{ role: "user", content: "Write a fibonacci function" }],
  stream: true,
});

for await (const chunk of res) {
  process.stdout.write(chunk.choices[0]?.delta?.content || "");
}
```

---

## Tích hợp vào công cụ code

### OpenCode

File `opencode.json` (hoặc `~/.config/opencode/opencode.json`):

```json
{
  "provider": {
    "id": "custom",
    "custom": {
      "name": "FreeProxy",
      "api_url": "http://localhost:8080/v1",
      "api_key": "unused",
      "model": "deepseek-v4-flash-free"
    }
  }
}
```

Hoặc dùng env:

```bash
export OPENCODE_PROVIDER=custom
export OPENCODE_CUSTOM_API_URL=http://localhost:8080/v1
export OPENCODE_CUSTOM_API_KEY=unused
export OPENCODE_CUSTOM_MODEL=deepseek-v4-flash-free
opencode
```

---

### Claude Code

Claude Code hỗ trợ custom API endpoint qua env:

```bash
export ANTHROPIC_BASE_URL=http://localhost:8080/v1
export ANTHROPIC_API_KEY=unused
claude
```

> Lưu ý: Claude Code expect Anthropic `/v1/messages` format. Free-proxy dùng OpenAI format.
> Để hoạt động, cần thêm cờ force OpenAI mode:

```bash
export CLAUDE_CODE_USE_OPENAI=1
export OPENAI_BASE_URL=http://localhost:8080/v1
export OPENAI_API_KEY=unused
export OPENAI_MODEL=deepseek-v4-flash-free
claude
```

---

### Cline (VS Code Extension)

Settings → Cline → API Provider → chọn **OpenAI Compatible**:

| Field | Value |
|---|---|
| Base URL | `http://localhost:8080/v1` |
| API Key | `unused` |
| Model | `deepseek-v4-flash-free` hoặc `openrouter/free` |

---

### Continue (VS Code / JetBrains)

File `~/.continue/config.yaml`:

```yaml
models:
  - name: FreeProxy
    provider: openai
    apiBase: http://localhost:8080/v1
    apiKey: unused
    model: deepseek-v4-flash-free
```

---

### Cursor

Settings → Models → Add Model:

| Field | Value |
|---|---|
| Provider | OpenAI |
| API Base | `http://localhost:8080/v1` |
| API Key | `unused` |
| Model | `deepseek-v4-flash-free` |

Hoặc file `~/.cursor/mcp.json`:

```json
{
  "openai": {
    "apiBase": "http://localhost:8080/v1",
    "apiKey": "unused",
    "model": "deepseek-v4-flash-free"
  }
}
```

---

### Windsurf

Settings → AI → Custom Model:

| Field | Value |
|---|---|
| API Base URL | `http://localhost:8080/v1` |
| API Key | `unused` |
| Model ID | `deepseek-v4-flash-free` |

---

### Aider

```bash
aider --openai-api-base http://localhost:8080/v1 \
      --openai-api-key unused \
      --model openai/deepseek-v4-flash-free
```

Hoặc file `.aider.conf.yml`:

```yaml
openai-api-base: http://localhost:8080/v1
openai-api-key: unused
model: openai/deepseek-v4-flash-free
```

---

### Zed Editor

File `~/.config/zed/settings.json`:

```json
{
  "language_models": {
    "openai": {
      "api_url": "http://localhost:8080/v1",
      "api_key": "unused",
      "available_models": [
        { "name": "deepseek-v4-flash-free", "max_tokens": 8192 }
      ]
    }
  }
}
```

---

### Neovim (avante.nvim / codecompanion.nvim)

**avante.nvim:**

```lua
require("avante").setup({
  provider = "openai",
  openai = {
    endpoint = "http://localhost:8080/v1",
    api_key = "unused",
    model = "deepseek-v4-flash-free",
  },
})
```

**codecompanion.nvim:**

```lua
require("codecompanion").setup({
  adapters = {
    freeproxy = function()
      return require("codecompanion.adapters").extend("openai", {
        url = "http://localhost:8080/v1/chat/completions",
        env = { api_key = "unused" },
        schema = { model = { default = "deepseek-v4-flash-free" } },
      })
    end,
  },
  strategies = { chat = { adapter = "freeproxy" } },
})
```

---

### Terminal / cURL

```bash
# OpenCode Free
curl http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4-flash-free",
    "messages": [{"role": "user", "content": "Hello"}],
    "stream": true
  }'

# OpenRouter Free (random model)
curl http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openrouter/free",
    "messages": [{"role": "user", "content": "Hello"}],
    "stream": true
  }'

# OpenRouter specific free model
curl http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek/deepseek-r1:free",
    "messages": [{"role": "user", "content": "Hello"}],
    "stream": true
  }'
```

---

### Mẹo chung

- **API Key**: luôn đặt `unused` hoặc bất kỳ string nào (proxy không check)
- **Base URL**: `http://localhost:8080/v1` (hoặc IP server nếu chạy remote)
- **Model**: xem `/v1/models` để lấy danh sách hiện có
- **Stream**: hầu hết tools mặc định stream — proxy hỗ trợ cả stream và non-stream

---

## Errors

All errors follow OpenAI format:

```json
{
  "error": {
    "message": "Provider \"xxx\" not enabled"
  }
}
```

| Status | Meaning |
|---|---|
| 400 | Provider not enabled or invalid request |
| 502 | Upstream provider error |
| 503 | No healthy backends (from LB) |

# BtcTurk Global Agent Plugin — Sıfırdan Kurulum Rehberi

> **Uyarı:** Bu proje resmi olmayan, topluluk tarafından sürdürülen açık kaynaklı bir eklentidir; BtcTurk ile resmi bir bağı yoktur.
> English guide: [INSTALL.md](INSTALL.md) · Çevrimdışı etkileşimli kurulum sayfası: [docs/setup.html](docs/setup.html)

Bu rehberle **BtcTurk Global** MCP sunucusunu ve ajan eklentisini sıfırdan kurup Claude Cowork, Claude Code, Claude Desktop, Google Antigravity, Gemini CLI, Cursor, VS Code / GitHub Copilot, OpenAI Codex CLI, Windsurf, Cline, Zed veya Docker içinde çalıştırabilirsin.

---

## 1. Ön Gereksinimler

- **Node.js >= 20.0.0** (`node -v` ile doğrula).
- **Sıfır çalışma zamanı bağımlılığı** — `npm install` çalıştırman gerekmez.
- Proje dizini: `/path/to/btcturk-global-mcp`

```bash
git clone https://github.com/BurakB/btcturk-global-mcp.git
cd /path/to/btcturk-global-mcp
node -v
```

---

## 2. (İsteğe Bağlı) BtcTurk Global API Anahtarı Oluşturma

> **Public piyasa verileri için API anahtarı gerekmez.** Fiyatlar, emir defteri, son işlemler, parite kuralları, ağ kanalları ve public WebSocket akışları anahtarsız çalışır.

Bakiye, açık emirler, al/sat veya private WebSocket için:

1. `https://global.btcturk.com` adresinden hesabına giriş yap.
2. Giriş yaptıktan **sonra** API sayfasını aç: `https://global.btcturk.com/account/api-access`
   *(Giriş yapmadan önce linki açarsan giriş sonrası ana sayfaya yönlendirilirsin; giriş yaptıktan sonra linki tekrar aç.)*
3. Yeni bir API anahtarı oluştur ve yalnızca ihtiyacın olan izin gruplarını aç:

| İzin Grubu | Kapsadığı Endpoint'ler |
| --- | --- |
| **Total Funds** | `GET /api/v1/users/balances` |
| **Trade** | `POST /api/v1/order`, `DELETE /api/v1/order`, `DELETE /api/v1/order/{id}`, `GET /api/v1/openOrders`, `GET /api/v1/allOrders`, `GET /api/v1/order/{orderId}` |
| **Account** | `GET /api/v1/users/transactions/trade`, `GET /api/v1/users/transactions/crypto`, `GET /api/v1/volumes` |
| **WebSocket** | Kimlik doğrulamalı WebSocket girişi (mesaj tipi `114`) |
| **Crypto Asset Withdrawal** | Yatırma adresi sorgulama, kayıtlı çekim adresleri ve kripto çekim talebi oluşturma/okuma |

*(Ajandan kripto çekimi yapmayacaksan **Crypto Asset Withdrawal** grubunu kapalı tut.)*

---

## 3. Kimlik Bilgilerini Tek Seferde Güvenli Kaydetme

```bash
node ./bin/install.mjs --configure
```

Etkileşimli kurulum şu ayarları ister:
1. **API Public Key (`X-PCK`)**
2. **API Secret (Base64)** — macOS'ta **Keychain** (`security`), Linux'ta `secret-tool`, Windows'ta `PasswordVault` içine kaydedilir. Sadece `0600` izinli `~/.config/btcturk-global/credentials.json` kullanmak için `--no-keychain` geçebilirsin.
3. **Spot al/sat açık olsun mu?** (`Y/n` — salt-okunur test için `n` seç.)
4. **Kripto çekimi açık olsun mu?** (`y/N` — güvenlik gereği varsayılan kapalıdır; açık olsa bile e-posta ile 1 saat içinde onay gerekir.)
5. **Emir başına üst tutar sınırı (`BTCTURK_MAX_ORDER_NOTIONAL`):** Örneğin `USDT:50,TRY:2000` girersen, ajan aracı otomatik onaylasa dahi bu tutarın üzerindeki emirler sunucu tarafından engellenir.

Bir kez kaydettikten sonra kurduğun tüm ajan platformları aynı kimlik deposunu otomatik kullanır. Alternatif olarak `BTCTURK_API_KEY` ve `BTCTURK_API_SECRET` değişkenlerini birlikte ortam değişkeni olarak verebilirsin (ikisi farklı kaynaklardan karıştırılamaz).

---

## 4. Ajan Platformuna Kurulum

### Claude Desktop (`.mcpb` ile tek tık)
```bash
npm run pack:mcpb
open ./dist/btcturk-global.mcpb
```
*(Veya `claude_desktop_config.json` için: `node ./bin/install.mjs --target claude-desktop`)*

### Claude Code / Claude Cowork
- Tam eklentiyi (MCP + skills + slash komutları + alt ajan) yükle:
  ```bash
  claude --plugin-dir /path/to/btcturk-global-mcp
  ```
- Veya güvenli `claude mcp add` komutunu yazdır:
  ```bash
  node ./bin/install.mjs --target claude-code
  ```
  *(Yalnızca `~/.claude.json` dosyasını doğrudan güncellemek istersen `--write-claude-json` ekle.)*

### Google Antigravity
```bash
node ./bin/install.mjs --target antigravity
```
`~/.gemini/config/plugins/btcturk-global/` altına `server/` ve `package.json` dahil bağımsız bir kopya kurar.

### Google Gemini CLI
```bash
gemini extensions install https://github.com/BurakB/btcturk-global-mcp
# veya yerel klasörden / ~/.gemini/settings.json için:
gemini extensions install /path/to/btcturk-global-mcp
node ./bin/install.mjs --target gemini
```

### Cursor
```bash
node ./bin/install.mjs --target cursor
```

### VS Code / GitHub Copilot
```bash
node ./bin/install.mjs --target vscode
```
Kullanıcı düzeyindeki `Code/User/mcp.json` (`"servers"`) dosyasına yazar; repodaki `.vscode/mcp.json` dosyasına dokunmaz.

### OpenAI Codex CLI
```bash
node ./bin/install.mjs --target codex
```

### Windsurf / Cline / Zed / Genel MCP İstemcileri
```bash
node ./bin/install.mjs --target windsurf     # veya cline, zed
node ./bin/install.mjs --target print-config # Genel MCP JSON çıktısı
```

### Docker (Minimal `node:24-alpine` Konteyneri)
```bash
npm run docker:build
docker run -i --rm --read-only \
  -e BTCTURK_API_KEY \
  -e BTCTURK_API_SECRET \
  -e BTCTURK_MAX_ORDER_NOTIONAL=USDT:50 \
  btcturk-global-mcp:latest
```

---

## 5. Kurulumu Doğrulama

### Terminal Kontrolleri
```bash
npm test              # Çevrimdışı birim & entegrasyon testleri (28 test)
npm run smoke -- --ws # Canlı salt-okunur public REST + WebSocket testi (11 kontrol)
npm run docker:smoke  # Tüm testler + canlı public test Alpine Linux içinde
```

### Ajan İçinden İlk Test
Ajan uygulamanı yeniden başlatıp şu komutu ver:
> *"BtcTurk Global hesap durumumu kontrol et (`btcturk_account_status`), BTCUSDT fiyatını getir ve sıfır olmayan bakiyelerimi listele."*

Emir doğrulamasını canlı emir göndermeden test etmek için:
> *"BTCUSDT paritesinde 15 USDT'lik market alım emrini `btcturk_validate_order` ile doğrula ve tahmini dolum fiyatı ile slippage değerini göster ama gönderme."*

---

## 6. Kritik API Kuralları ve Sorun Giderme

- **Market BUY `quantity` quote para birimindedir:** `orderMethod="market"` + `orderType="buy"` için `quantity`, `denominatorScale` hassasiyetinde quote tutarıdır (ör. USDT). Market `sell` ve tüm `limit` emirlerde `quantity` baz varlıktır (`numeratorScale`, ör. BTC).
- **Stop emirler API'de desteklenmez:** `stoplimit` ve `stopmarket` gönderilirse `400 ORDER_METHOD_NOT_SUPPORTED` (`1134`) döner.
- **Hız limitleri (Rate limit):** `500` ms'de `3` istek ve `10` saniyede `60` istek (sunucu tarafından otomatik uygulanır).
- **`401 Unauthorized` alırsan sırayla kontrol et:**
  1. Sistem saati UTC NTP ile senkron mu? (`X-Stamp` geriye doğru varsayılan `5000` ms, `X-Nonce` ile en fazla `60000` ms, ileriye doğru sabit `5000` ms tolerans tanır.) Docker/Colima içindeysen `-e BTCTURK_NONCE_MS=60000` geç veya VM'i yeniden başlat.
  2. API anahtarında ilgili izin grubu (`Total Funds`, `Trade`, `Account`, `WebSocket`, `Crypto Asset Withdrawal`) açık mı?
  3. Anahtarda IP kısıtlaması varsa mevcut çıkış IP'n izinli listede mi?
  *(Uyarı: 1 dakika içinde 10 geçersiz imza/bilinmeyen anahtar isteği 60 saniyelik `429` engeli tetikler.)*

# BtcTurk Universal Agent Plugin (`btcturk-mcp`) — Sıfırdan Kurulum Rehberi

> **Uyarı:** Bu proje resmi olmayan, topluluk tarafından sürdürülen açık kaynaklı bir eklentidir; BtcTurk ile resmi bir bağı yoktur.
> English guide: [INSTALL.md](INSTALL.md) · Çevrimdışı etkileşimli kurulum sayfası: [docs/setup.html](docs/setup.html)

Bu rehberle **BtcTurk Global** ve **BtcTurk Kripto** API'lerinin ikisini birden destekleyen **btcturk-mcp** sunucusunu sıfırdan kurup Claude Cowork, Claude Code, Claude Desktop, Google Antigravity, Gemini CLI, Cursor, VS Code / GitHub Copilot, OpenAI Codex CLI, Windsurf, Cline, Zed veya Docker içinde çalıştırabilirsin.

---

## 1. Ön Gereksinimler

- **Node.js >= 20.0.0** (`node -v` ile doğrula).
- **Sıfır çalışma zamanı bağımlılığı** — `npm install` çalıştırman gerekmez.
- Proje dizini: `/path/to/btcturk-mcp`

```bash
git clone https://github.com/BurakB/btcturk-mcp.git
cd /path/to/btcturk-mcp
node -v
```

---

## 2. (İsteğe Bağlı) BtcTurk Global ve/veya Kripto API Anahtarı Oluşturma

> **Public piyasa verileri için API anahtarı gerekmez.** Fiyatlar, emir defteri, son işlemler, Kripto Graph mum (Kline/OHLC) verileri, parite kuralları, ağ kanalları ve public WebSocket akışları anahtarsız çalışır.

Bakiye, açık emirler, al/sat, Travel Rule beyanları veya private WebSocket için:

- **BtcTurk Global:** `https://global.btcturk.com` adresinden giriş yap, ardından `https://global.btcturk.com/account/api-access` sayfasını aç.
- **BtcTurk Kripto:** `https://kripto.btcturk.com` adresinden giriş yap, ardından `https://kripto.btcturk.com/hesap/api-erisimi` sayfasını aç.

*(Giriş yapmadan önce linki açarsan giriş sonrası ana sayfaya yönlendirilirsin; giriş yaptıktan sonra linki tekrar aç.)*

Yalnızca ihtiyacın olan izin gruplarını aç:

| İzin Grubu | Kapsadığı Endpoint'ler |
| --- | --- |
| **Total Funds** | `GET /api/v1/users/balances` |
| **Trade** | `POST /api/v1/order`, `DELETE /api/v1/order`, `DELETE /api/v1/order/{id}`, `GET /api/v1/openOrders`, `GET /api/v1/allOrders`, `GET /api/v1/order/{orderId}` |
| **Account** | `GET /api/v1/users/transactions/trade`, `GET /api/v1/users/transactions/crypto`, `GET /api/v1/users/transactions/fiat` (Kripto), `GET /api/v1/volumes` |
| **WebSocket** | Kimlik doğrulamalı WebSocket girişi (mesaj tipi `114`) |
| **Crypto Asset Withdrawal** | Yatırma/çekim adresleri, kripto çekim talebi oluşturma/okuma ve Kripto Travel Rule yatırma beyanları |

*(Ajandan kripto çekimi veya Travel Rule onayı yapmayacaksan **Crypto Asset Withdrawal** grubunu kapalı tut.)*

---

## 3. Kimlik Bilgilerini Tek Seferde Güvenli Kaydetme

Her iki platformun anahtarlarını aynı kimlik deposuna ayrı ayrı kaydedebilirsin:

```bash
# BtcTurk Global yapılandırması
node ./bin/install.mjs --configure --platform global

# BtcTurk Kripto yapılandırması (Global kayıtlarını korur)
node ./bin/install.mjs --configure --platform kripto
```

Etkileşimli kurulum şu ayarları ister:
1. **API Public Key (`X-PCK`)**
2. **API Secret (Base64)** — macOS'ta **Keychain** (`security`), Linux'ta `secret-tool`, Windows'ta `PasswordVault` içine `global-api-secret` / `kripto-api-secret` hesaplarıyla kaydedilir. Sadece `0600` izinli `~/.config/btcturk/credentials.json` kullanmak için `--no-keychain` geçebilirsin.
3. **Spot al/sat açık olsun mu?** (`Y/n` — salt-okunur test için `n` seç.)
4. **Kripto çekimi açık olsun mu?** (`y/N` — güvenlik gereği varsayılan kapalıdır; açık olsa bile e-posta ile 1 saat içinde onay gerekir.)
5. **Emir başına üst tutar sınırı (`BTCTURK_MAX_ORDER_NOTIONAL`):** Örneğin `USDT:50,TRY:2000` girersen, ajan aracı otomatik onaylasa dahi bu tutarın üzerindeki emirler sunucu tarafından engellenir.

Alternatif olarak ortam değişkenleriyle `BTCTURK_PLATFORM` (`global` veya `kripto`), `BTCTURK_API_KEY`/`BTCTURK_API_SECRET` (Global) ve `BTCTURK_KRIPTO_API_KEY`/`BTCTURK_KRIPTO_API_SECRET` (Kripto) verebilirsin (ikisi farklı kaynaklardan karıştırılamaz).

---

## 4. Ajan Platformuna Kurulum

### Claude Desktop (`.mcpb` ile tek tık)
```bash
npm run pack:mcpb
open ./dist/btcturk-mcp.mcpb
```
*(Veya `claude_desktop_config.json` için: `node ./bin/install.mjs --target claude-desktop`)*

### Claude Code / Claude Cowork
- Tam eklentiyi (MCP + skills + slash komutları + alt ajan) yükle:
  ```bash
  claude --plugin-dir /path/to/btcturk-mcp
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
`~/.gemini/config/plugins/btcturk-mcp/` altına `server/` ve `package.json` dahil bağımsız bir kopya kurar.

### Google Gemini CLI
```bash
gemini extensions install https://github.com/BurakB/btcturk-mcp
# veya yerel klasörden / ~/.gemini/settings.json için:
gemini extensions install /path/to/btcturk-mcp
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
  -e BTCTURK_PLATFORM=global \
  -e BTCTURK_API_KEY \
  -e BTCTURK_API_SECRET \
  -e BTCTURK_KRIPTO_API_KEY \
  -e BTCTURK_KRIPTO_API_SECRET \
  -e BTCTURK_MAX_ORDER_NOTIONAL=USDT:50,TRY:2000 \
  btcturk-mcp:latest
```

---

## 5. Kurulumu Doğrulama

### Terminal Kontrolleri
```bash
npm test                                    # Çevrimdışı birim & entegrasyon testleri
npm run smoke -- --platform=both --ws       # Global & Kripto için canlı salt-okunur REST + Graph + WS testi
npm run docker:smoke                        # Tüm testler + canlı public test Alpine Linux içinde
```

### Ajan İçinden İlk Test
Ajan uygulamanı yeniden başlatıp şu komutu ver:
> *"BtcTurk hesap durumumu kontrol et (`btcturk_account_status`), Global'de BTCUSDT ve Kripto'da BTCTRY fiyatını getir."*

Emir doğrulamasını canlı emir göndermeden test etmek için:
> *"BtcTurk Kripto'da BTCTRY paritesinde 1000 TRY'lik market alım emrini `btcturk_validate_order` ile doğrula ve tahmini dolum fiyatı ile slippage değerini göster ama gönderme."*

---

## 6. Kritik API Kuralları ve Sorun Giderme

- **Market BUY `quantity` quote para birimindedir:** `orderMethod="market"` (veya Kripto'da `"stopmarket"`) + `orderType="buy"` için `quantity`, `denominatorScale` hassasiyetinde quote tutarıdır (ör. USDT veya TRY). `sell` ve tüm `limit`/`stoplimit` emirlerde `quantity` baz varlıktır (`numeratorScale`, ör. BTC).
- **Platforma göre stop emirler:** **Global** API'de `stoplimit` ve `stopmarket` desteklenmez (`1134 ORDER_METHOD_NOT_SUPPORTED`); **Kripto** API'de `stopPrice` ile desteklenir.
- **Kripto Graph API zaman damgaları:** `btcturk_get_klines` ve `btcturk_get_ohlc` milisaniye değil **saniye** cinsinden Unix timestamp bekler.
- **Hız limitleri (Rate limit):** Global `500` ms'de `3` ve `10` s'de `60` istek; Kripto endpoint bazlı limitler uygular (sunucu her platform için ayrı uygular).
- **`401 Unauthorized` alırsan sırayla kontrol et:**
  1. Sistem saati UTC NTP ile senkron mu? (`X-Stamp` geriye doğru varsayılan `5000` ms, `X-Nonce` ile en fazla `60000` ms, ileriye doğru sabit `5000` ms tolerans tanır.) Docker/Colima içindeysen `-e BTCTURK_NONCE_MS=60000` geç veya VM'i yeniden başlat.
  2. API anahtarı doğru platforma (`global` vs `kripto`) ait mi ve ilgili izin grubu açık mı?
  3. Anahtarda IP kısıtlaması varsa mevcut çıkış IP'n izinli listede mi?
  *(Uyarı: 1 dakika içinde 10 geçersiz imza/bilinmeyen anahtar isteği 60 saniyelik `429` engeli tetikler.)*

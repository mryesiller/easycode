# easycode — ajan kuralları

easycode, proje bazlı çoklu ajan, swarm alt ajanlar, çoklu terminal ve çoklu provider desteği sunan açık kaynak bir VS Code eklentisidir (TypeScript). Ürün planı: `../docs/PRD.md`. Ortak kurallar: `~/dev/agent-env/AGENTS.md`.

## Kararlar
- MVP doğrudan yerleşik, API tabanlı ajan motoruyla başlar. Harici CLI ajan köprüsü (`opencode`, `qodercli`, `aider`) Faz 2'dedir.
- Lisans MIT'tir. Açık çekirdek sınırı korunur: ileride satılabilecek Pro özellikler çekirdeğe gömülmez, tanımlı uzantı noktalarına bağlanan ayrı ve isteğe bağlı bir modül olarak tasarlanır.

## Çalışma kuralları
- Her değişiklik ayrı dalda (`feat/…`, `fix/…`, `chore/…`) yapılır; `main`'e doğrudan commit yok. Paralel dallar `../worktrees/<dal>` altında açılır.
- `main`'e birleştirme, GitHub'a push, GitHub reposu açma ve Marketplace/Open VSX yayını yalnızca Göksel'in açık onayıyla yapılır.
- API anahtarı, token veya `.env` asla commit edilmez, loglanmaz veya sohbete yazılmaz. Anahtarlar çalışma zamanında VS Code `SecretStorage` içinde tutulur.
- TypeScript `strict`; gerekçesiz `any` yok. Eklenti arayüz metinleri İngilizcedir.

## Mac mini kaynak kuralı
- Bu makinede ağır iş çalıştırma: tam paket derlemesi, `pnpm dev` / watch modları, tam test paketleri ve tam `tsc` yok. Yalnızca hedefli vitest/eslint çalıştır.
- Çalıştıramadığın doğrulamayı "UNTESTED" olarak raporla.
- Script yazarken `/bin/ls` ve `/usr/bin/grep` kullan; geçici dosyaları `/tmp` yerine kalıcı klasörlerde tut.

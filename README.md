# Imperium 3D Studio

Foto ou áudio → modelo 3D imprimível em FDM + orçamento + pedidos. Produto em pt-BR; empresa piloto: Imperium Forge 3D.

| Pasta | O que tem |
|---|---|
| `web/` | App React + Vite + Supabase: login por link mágico, empresa, projetos, novo projeto (fotos + consentimento LGPD), orçamento. |
| `supabase/migrations/` | Esquema multiempresa com RLS e bucket privado `referencias`. Já aplicado no projeto Supabase "Imperium 3D Studio". |
| `db/` | Stub de `auth` e testes de RLS para Postgres local. |
| `pipeline/` | Fase 0 em Python: reparo de malha (`mesh_check.py`), fatiamento PrusaSlicer (`fatiar.py`), conversão de textura em cores de AMS (`multicor.py`), renders. |
| `pricing/` | Núcleo de precificação (`precificacao.ts`) e testes (`node --test`). |

## Regras
- Chaves secretas (service role, Fal, OpenRouter) nunca vão para o navegador nem para o repositório.
- Foto de pessoa só com autorização registrada (`projects.consentimento_imagem`).
- Geração paga (Fal etc.) só com aprovação e dentro do limite da carteira de créditos.

## Rodar o app
```bash
cd web && cp .env.example .env && npm install && npm run dev
```

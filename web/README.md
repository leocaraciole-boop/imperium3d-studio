# Imperium 3D Studio — app web (Fase 1)

React + Vite + TypeScript + Supabase.

## Rodar
1. `cp .env.example .env` e preencha a URL e a chave **publicável** do Supabase (nunca a service role).
2. `npm install`
3. `npm run dev`

## Telas
- **Login** por link mágico no e-mail (sem senha).
- **Sua empresa**: cria a organização via `criar_organizacao()` (você vira dono).
- **Projetos**: lista com status.
- **Novo projeto**: nome, finalidade, altura, cores, fotos (bucket privado `referencias/<org>/<projeto>/`) e consentimento LGPD obrigatório quando há pessoa.
- **Orçamento**: calculadora com `precificacao.ts`; custos em branco aparecem como "não informados"; salva em `pricing_quotes`.

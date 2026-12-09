# Shogatsu Pedidos

Codigo do app de pedidos online Shogatsu (cardapio do cliente + painel do restaurante).

**Versao desta copia: 1.0.137.** O Render (shogatsupedidos.onrender.com) esta com Auto-Deploy desligado
e rodando um deploy anterior. NAO ligue o Auto-Deploy nem faca Manual Deploy sem testar antes.

## Rodar localmente
    node server.js

## Variaveis de ambiente (Render > Environment)
SUPABASE_URL, SUPABASE_SERVICE_KEY, GEMINI_API_KEY (opcional). Nunca grave senhas ou chaves aqui.

## Dados
A pasta data/ fica de fora do GitHub (tem senhas e chaves). O app recria os arquivos ao iniciar.

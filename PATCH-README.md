# Patch APITV Embed Canais — v1.1.2

Este patch adiciona um snapshot público de reserva com 155 canais únicos do Embed Canais e usa esse arquivo quando o fetch do site retorna 403 ou falha. A API continua tentando o upstream primeiro. Em `source=live`, `source=all` e na consulta individual, players correspondentes do Embed Canais são anexados aos canais do Rei por nome normalizado, preservando o player original do Rei.

## Aplicar

1. Extraia o conteúdo deste ZIP sobre a raiz do projeto APITV, preservando a estrutura de pastas.
2. Não substitua `config/app-config.json`, `config/epg.json`, variáveis de ambiente ou qualquer arquivo de credenciais.
3. Na raiz do projeto, execute `npm test`.
4. Após os testes passarem, faça o deploy do código no provedor desejado. O ZIP não publica nada no Railway.

## Verificação após deploy

- `GET /api/v1/channels?source=embedcanais&limit=500` deve retornar catálogo do Embed Canais. Com o upstream bloqueado, o snapshot local retorna 155 IDs únicos.
- `GET /api/v1/channels?source=live&limit=500` deve manter os embeds do Rei e acrescentar Embed Canais quando os nomes corresponderem.
- Consulte `GET /api/v1/channels/hbo`, `GET /api/v1/channels/telecineaction` e `GET /api/v1/channels/telecinepremium` para verificar o detalhe de canais.

## Limite conhecido

O snapshot é uma cópia de segurança do catálogo público observado em 24/11/2026. Se o Embed Canais trocar ou remover players enquanto o servidor continua respondendo 403, os links do snapshot podem ficar desatualizados; atualize `data/embedCanais.json` quando uma captura autorizada mais recente estiver disponível. Este patch não altera o EPG nem a prioridade de reprodução do addon.
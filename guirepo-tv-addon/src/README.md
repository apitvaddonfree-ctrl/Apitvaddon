# GuiRepo TV & Esportes BR — Addon para NuvioTV

[← Voltar ao README principal do GuiRepo](../README.md)

Addon de **TV ao Vivo e Agenda Esportiva** para o **NuvioTV**, usando o protocolo de addons do Stremio. Estas instruções descrevem o addon unificado; no **CloudStream**, os provedores de TV são instalados como plugins individuais.

## Instalação

No NuvioTV, abra **Definições → Addons → Instalar addon** e informe:

```text
https://guirepo-tv-addon.guirepo.workers.dev/manifest.json
```

Não é necessário hospedar um Worker próprio nem manter um computador ligado para usar esse endereço. As atualizações publicadas no serviço são disponibilizadas pelo mesmo manifesto.

## Provedores e fontes

| Provedor | Conteúdo integrado |
| --- | --- |
| BRFlix TV | Canais e agenda esportiva |
| EmbedTV | Canais e jogos/eventos |
| RedeCanais TV | Canais ao vivo |
| TV a Cabo | Canais e jogos do dia |
| Rei dos Embeds | Canais e agenda esportiva |

O **BRFlix TV aparece primeiro** quando oferece uma fonte para o canal ou evento. Fontes diferentes são mantidas como alternativas.

Quando dois provedores entregam o mesmo endereço de vídeo com o mesmo Referer e os mesmos cabeçalhos de acesso, a opção aparece uma única vez, com os nomes agrupados. Exemplo: **EmbedTV + TV a Cabo**. O nome indica onde encontramos a fonte; não significa troca automática entre provedores durante a reprodução.

A agenda agrupa eventos correspondentes das diferentes fontes e procura alternativas nos canais associados quando há correspondência disponível. A presença de uma opção não garante que o servidor externo esteja reproduzindo naquele momento.

As categorias **Filmes e Séries ao Vivo** e **Infantil & Desenhos** são canais de programação ao vivo, não catálogos de vídeos sob demanda.

## Atualização dos canais e da agenda

No serviço publicado, a atualização acontece no servidor e é compartilhada entre os usuários:

- **Agenda esportiva:** execução programada a cada cinco minutos.
- **Canais:** um provedor por execução, nos minutos 2, 12, 22, 32 e 42 de cada hora. Cada provedor tem uma atualização programada por hora.
- Consultas dos usuários leem o catálogo salvo; não reconstruem os catálogos dos provedores.
- Os endereços de reprodução são consultados ao abrir as fontes do canal ou evento.
- Uma falha preserva os últimos dados válidos daquele provedor e aumenta o intervalo até a próxima tentativa.
- Uma resposta válida de agenda vazia remove os eventos anteriores daquele provedor. Em falhas prolongadas, eventos de agendas sem atualização há mais de 30 minutos deixam de ser apresentados.

**O NuvioTV precisa solicitar novamente o catálogo para mostrar mudanças.** O catálogo da agenda permite cache HTTP por dois minutos, e uma tela já aberta pode continuar exibindo dados anteriores. Se necessário, saia e entre novamente no catálogo ou feche e reabra o aplicativo.

O catálogo de canais incluído no código é uma reserva inicial, sem tokens de vídeo. Ele não depende de arquivos na máquina do mantenedor para ser entregue aos usuários. As atualizações posteriores são salvas no armazenamento do serviço.

### Imagens dos eventos

Quando o BRFlix fornece os escudos das duas equipes, o addon monta um card com ambos. Os escudos compatíveis em SVG são convertidos para PNG.

Para eventos sem escudos, como automobilismo e golfe, utiliza a imagem disponível. Se uma imagem não puder ser carregada, gera um card com os nomes das equipes ou com o título do evento.

Os endereços de imagem do catálogo passam pelo endpoint do addon. Imagens completas ficam em cache por um dia; cards com imagens indisponíveis ficam em cache por cinco minutos para permitir novas tentativas. O cache do aplicativo também pode atrasar a exibição de uma mudança.

## Reprodução e endereços temporários

- **BRFlix:** preserva e prioriza o proxy de reprodução fornecido pelo próprio site, quando disponível. Nesse caminho, os vídeos não passam pelo Worker do GuiRepo.
- **Players compatíveis com renovação:** mantém um endereço estável de playlist e tenta obter um novo link quando a origem responde com HTTP 401, 403 ou 410, inclusive em playlists filhas.
- **Mídia direta:** os segmentos de vídeo e as chaves são solicitados diretamente aos servidores externos pelo aplicativo.
- **Playlists:** o Worker pode ajustar endereços e renovar links temporários. As rotas antigas de segmentos redirecionam para a origem, sem baixar ou retransmitir vídeo.

Os dados de descoberta e renovação possuem cache compartilhado e tentativas limitadas para reduzir consultas repetidas. A renovação não recupera necessariamente um servidor fora do ar, um bloqueio ou um token que tenha expirado sem uma resposta reconhecível da origem.

Se uma fonte falhar, escolha outra opção. O addon não oferece troca automática entre provedores durante a reprodução.

### Armazenamento, cache e diagnóstico

- Os agendamentos preveem 408 gravações KV por dia: 288 da agenda e 120 dos canais, além da inicialização. Esse total se refere às execuções programadas normais, não a todas as operações do serviço.
- O cache local de leitura do catálogo dura um minuto.
- Cards e dados de reprodução utilizam caches próprios. O volume de leituras, consultas externas e tráfego de reprodução depende do uso e das fontes escolhidas.
- `/catalog-status` informa se o armazenamento está configurado, as contagens e os dados de atualização e falha de cada provedor.
- `/health` verifica a resposta básica do serviço; ele não confirma a reprodução dos provedores.

## Conteúdo, créditos e licença

O addon integra fontes de terceiros e não mantém um acervo próprio dos vídeos. Conforme a fonte, pode ajustar e encaminhar playlists para permitir a reprodução. Os segmentos de vídeo são obtidos pelo aplicativo nos servidores externos. Catálogos e imagens podem ser armazenados em cache.

O código faz parte do **GuiRepo**, repositório para **CloudStream e NuvioTV**, e é distribuído sob a **GNU AGPL-3.0**. Preserve os créditos e cumpra as obrigações de disponibilização do código aplicáveis a modificações e redistribuições, inclusive versões modificadas oferecidas pela rede.

Consulte a [licença](../LICENSE) e as informações completas de [conteúdo, funcionamento e créditos no README principal](../README.md).

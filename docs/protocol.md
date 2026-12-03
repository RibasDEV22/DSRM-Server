# Multiplayer Foundation · protocolo v1

## Transporte e identidade

O cliente Android abre `wss://dsrnativeenhanced-server.onrender.com/v1/lobby`. Cada frame de aplicação é um objeto JSON em texto UTF-8. O servidor aceita clientes nativos sem o header `Origin`. `GET /healthz` retorna `{"status":"ok","protocol":1}`. O serviço opera em uma instância, com salas, tokens e digests de senha em memória.

Logo após conectar, envie `{"type":"hello","v":1}`. Em uma reconexão, inclua `resume` com o último token recebido. O servidor devolve:

```json
{"type":"welcome","v":1,"id":"<uuid>","resume":"<token>","resumed":false,"graceMs":45000}
```

O token é aleatório, privado e válido apenas enquanto a sessão em memória existir. Mantenha-o no processo do cliente e evite registrá-lo em logs. Se `resumed` for falso, o cliente passa a usar a nova identidade efêmera. Versões incompatíveis recebem `error/version`.

A identidade visual usada em `create` e `join` é `character: {"name":"<nome>","level":42}`. No APK vem do slot selecionado no Save Reader. O nome tem até 48 unidades UTF-16 e o nível é um inteiro de 1 a 999. O nome e o nível são metadados declarados pelo cliente, exibidos aos membros da sala. O diretório recebe somente os metadados públicos da sala. O arquivo SL2, caminho, número do slot e demais atributos ficam no dispositivo.

## Comandos

Após `welcome`, cada comando inclui `type` e um `req` inteiro positivo de até 2.147.483.647. A resposta é `{"type":"ok","req":1}` ou `{"type":"error","req":1,"code":"password"}`. Atualizações de sessão podem chegar antes do ACK. `ok` de `join` indica admissão na sala. O cliente confirma o canal P2P separadamente.

| `type` | Campos | Regra |
| --- | --- | --- |
| `create` | `name`, `password`, `limit`, `difficulty`, `allowInvasion`, `character` | Nome público de 1–48 unidades UTF-16. Senha de 4–64 unidades, com espaços significativos. Limite de 2–6 jogadores incluindo o host. Dificuldade `normal`, `hard` ou `very_hard`. |
| `join` | `room`, `role`, `character`, `password` para aliados | `role` é `ally` ou `invader`. Aliados precisam da senha. Invasores entram sem `password` quando o host habilita invasões, existe uma vaga na sala e o único slot de invasão está livre. |
| `leave` | — | Saída de um convidado libera a vaga. Saída do host fecha a sala para todos. |
| `signal` | `to`, `link`, `kind`, `sdp` | Um `offer` originado pelo host seguido de um `answer` do convidado, dentro da geração atual do par. |
| `retry` | `to`, `link` | Reinicia o par em uma nova geração. A geração atual precisa ter pelo menos cinco segundos. |
| `keepalive` | — | O APK envia a cada 30 segundos enquanto conectado. O servidor também verifica conexões com ping/pong de WebSocket. |

Os erros de comando são `invalid`, `busy`, `already_in_room`, `room_unavailable`, `room_full`, `password`, `invasion_unavailable`, `rate_limited`, `stale_link` e `invalid_signal`. Strings de exibição e senhas rejeitam caracteres de controle, formatação invisível e surrogates não pareados.

## Eventos do servidor

- `rooms` inclui `rooms: [{id, name, limit, difficulty, allowInvasion, count, invasionOpen}]`. O servidor envia um snapshot ao conectar e agrupa mudanças próximas numa nova publicação. Uma sala com host desconectado fica oculta do diretório. Vagas de membros desconectados permanecem reservadas até o fim da janela de reconexão.
- `session` inclui `room`, `self`, `members` e `ice`. Cada membro inclui `id`, `role` (`host`, `ally` ou `invader`), `character` e `online`. A geração `link` é visível somente na linha do outro lado de cada par host/convidado. `ice` é uma lista de objetos com `urls` e, para TURN, `username` e `credential`. Fora de uma sala, o evento tem `room: null` e pode informar `reason: "left"` ou `"room_closed"`.
- `signal` repassa `from`, `link`, `kind` e `sdp` somente ao outro lado do par. A geração muda no retry, na reconexão do host ou na reconexão daquele convidado. O cliente descarta sinalização de gerações antigas.

## WebRTC

O host cria o DataChannel confiável `dsr-foundation-v1`. Cada lado envia sua descrição SDP após coletar ICE, com prazo de 10 segundos para a coleta. Os candidatos seguem incorporados à descrição. O servidor aceita uma única seção de mídia `m=application … UDP/DTLS/SCTP webrtc-datachannel`, até 40 candidatos e SDP de até 20.000 unidades UTF-16.

Cada lado envia uma mensagem binária com os bytes ASCII de `dsr-foundation-v1` quando o canal abre. O APK sinaliza **P2P conectado** quando o ICE estiver conectado e o canal tiver confirmado a mensagem do outro lado. O prazo de negociação é de 40 segundos. Uma interrupção de ICE após a conexão tem 12 segundos para se recuperar. O APK tenta refazer o par automaticamente após falha e também permite nova tentativa manual.

ICE tenta um caminho direto entre os dispositivos. Se houver TURN externo configurado, uma rede restritiva pode usar esse relay. Candidatos ICE e endereços de rede necessários à negociação são compartilhados entre os participantes do par. A dificuldade e os papéis são metadados da sala nesta fase.

## Reconexão, limites e verificação

A janela no servidor é de 45 segundos a partir da detecção da desconexão do WebSocket. O cliente tenta reconectar com atraso crescente e aleatório. Ao retomar com o token, recebe o estado atual e renegocia seus canais com uma geração nova. Se o host expirar, todo o grupo recebe `room_closed`. Dificuldades e vagas pertencem somente à sala em memória. O servidor limita o tamanho dos frames, volume de mensagens, salas, conexões por IP, tentativas de senha e filas de saída. A senha trafega em WSS e é guardada no processo como digest com chave efêmera. Ative WSS em produção.

Rode `npm test` para validar o diretório, capacidade, senhas, invasão, encaminhamento restrito, fases da negociação, retomada, expiração e configuração TURN. Em dois APKs com saves válidos, abra **Multiplayer**, crie a sala no primeiro, entre no segundo e confira **P2P conectado** nos dois. Troque o segundo aparelho de rede e confira a retomada. Teste Wi-Fi e rede móvel para verificar se o par precisa de TURN.

## Phase 2 — Communication

Clientes que oferecem texto e voz incluem `"communication":{"v":1,"coopOnInvasion":false,"invadersOnly":false}`
no `hello`. O servidor anuncia `"communication":1` no `welcome` para confirmar a extensão. Clientes
Foundation continuam usando os mesmos comandos e links de jogo.

Em cada `session` de um cliente compatível dentro da sala, `communication` contém `channel`
(`world`, `coop` ou `invaders`) e `links: [{id, link, offerer}]`. Cada link liga diretamente dois
jogadores online do mesmo canal. Host e aliados com `coopOnInvasion` passam para `coop` enquanto
houver invasor na sala, inclusive durante a janela de reconexão dele. Um invasor com
`invadersOnly` usa `invaders`. As demais combinações usam `world`.

| Comando | Campos | Regra |
| --- | --- | --- |
| `comm_preferences` | `preferences` | Mesmo objeto oferecido no `hello`. Se estiver em sala, o cliente recebe o novo snapshot antes do ACK. |
| `comm_signal` | `to`, `link`, `kind`, `sdp` | Um offer do lado marcado como `offerer` e um answer do outro lado. O servidor repassa com `from` no lugar de `to`. Aceita somente DataChannel e áudio WebRTC. |
| `comm_retry` | `to`, `link` | Renova o link de comunicação após pelo menos cinco segundos. |

A mudança de canal ou de conexão de um participante revoga a geração anterior. O APK fecha os
pares revogados e abre os novos pares do snapshot. Texto UTF-8 (até 400 unidades UTF-16) segue
pelo DataChannel confiável `dsr-communication-v1`. O mesmo canal negocia a participação opt-in
na voz. O áudio mono segue por WebRTC com supressão de ruído. Mensagens e áudio trafegam entre
os aparelhos. O lobby mantém em memória apenas preferências, canais e sinalização.

### Global presence (optional server event, protocol v1)

After `welcome`, the server sends `{"type":"presence","online":12,"normal":9,"invaders":3}` and broadcasts changes (coalesced over 75 ms). Counts are global across rooms and the lobby: normal includes hosts, allies and connected lobby visitors; invaders are admitted players with the invader role. Only currently connected player identities count; resume-token socket replacement never adds a second player, and disconnected identities held during reconnect grace are excluded. No client requests or polling are required. Clients without support may ignore this event; clients on older servers should display unavailable until a presence event arrives.

## Global connectivity

Configure optional Cloudflare TURN credentials in the Render dashboard: `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN`. The server issues 24-hour temporary credentials via the official API on create/join/retry/resume; traditional TURN_URLS/TURN_SHARED_SECRET remain supported. Provider failures leave STUN/other TURN available. No secret belongs in the APK. Configure `DEVLOPER_MODE_KEY` (at least 12 characters) to enable developer authorization; absent/short keys deny access. developer_unlock and developer_lock use the existing WebSocket; developer_state grants at most one hour, bound to the connection, and is restored only after a fresh server validation of a remembered signed grant. A successful password unlock issues a bearer grant valid for 180 days; developer_resume verifies its signature and expiry on each new connection and before session expiry. Rotating DEVLOPER_MODE_KEY invalidates all saved grants. Older clients may ignore the optional grant. Explicit lock forgets the grant locally; no persistent per-device revocation database is present. Optional room country is a manually supplied ISO alpha-2 code (empty hides it); transport is auto/relay/p2p. Host-only network_stats reports generation-scoped peer RTT and route; values expire after 10 seconds and are advisory, not verified gameplay authority.

Automatic gameplay retries use relay-only on a fresh generation if both peers have relay credentials. Relay-only room creation/join fails explicitly when TURN is unavailable; P2P-only sessions never distribute relay credentials. Optional commTrickle capability adds incremental ICE for both audio and data m-lines without changing older clients. RTT is host-reported, and never used for gameplay authority.

# DSR Native Enhanced Multiplayer

Servidor de descoberta e sinalização para a aba Multiplayer do [DSR Native Enhanced](https://github.com/RibasDEV22/DSR-Native-Enhanced). As salas vivem em memória e são hospedadas pelos próprios jogadores. O anfitrião abre um WebRTC DataChannel com cada convidado.

## Executar localmente

Com Node.js 24:

```sh
npm ci
npm test
npm start
```

O processo usa a porta `PORT` (padrão `10000`). `GET /healthz` verifica o serviço e `/v1/lobby` recebe o upgrade WebSocket. A produção acessa o lobby por WSS.

## Render

O serviço `dsrnativeenhanced-server` usa a branch `main`, região **Virginia**, uma instância e o health check `/healthz`. O [Blueprint](render.yaml) descreve a configuração. Para um Web Service já criado, use as mesmas opções de build (`npm ci --omit=dev`) e start (`npm start`) no painel existente.

- Health check: `https://dsrnativeenhanced-server.onrender.com/healthz`
- Sinalização: `wss://dsrnativeenhanced-server.onrender.com/v1/lobby`
- Use uma instância por diretório. Um restart ou redeploy apaga as salas e reserva novos tokens na próxima conexão.

## STUN e TURN

O padrão fornece STUN. Configure `STUN_URLS` como lista de URLs separadas por vírgula para trocar o serviço.

Algumas combinações de CGNAT e firewall precisam de TURN. Para usar um relay externo compatível com o esquema de credenciais temporárias do coturn, configure `TURN_URLS` (URLs `turn:` e/ou `turns:`, separadas por vírgula) e `TURN_SHARED_SECRET` como segredo no Render. O relay deve usar o mesmo segredo e ter quotas de alocação e tráfego próprias. O Node gera credenciais de 24 horas quando envia uma sessão registrada. O tráfego do DataChannel continua criptografado de ponta a ponta e o Render continua dedicado à descoberta e sinalização.

O [protocolo v1](docs/protocol.md) descreve as mensagens, as permissões, a reconexão e o teste entre clientes.

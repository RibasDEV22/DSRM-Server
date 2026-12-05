# Adaptive Transport — server foundation (v1)

Deploy the same main branch on all five services. Configure the shared environment group:
CLUSTER_SHARED_SECRET (random 32+ characters, server-side only), RELAY_PROTOCOL_VERSION=1,
MASTER_SERVER_URL=https://virginia-server.onrender.com. Individual SERVER_NAME, SERVER_REGION
(virginia/ohio/oregon/frankfurt/singapore), SERVER_ROLE (master-relay on Virginia, relay on others).
RELAY_MAX_SOCKETS defaults to 120 per node (not a measured capacity); RELAY_NODES_JSON optionally
replaces the discovery array [{id,name,url}] on all nodes. This is a configured directory, not automatic
registration. Without a valid shared secret, adaptive relay is disabled and the legacy lobby remains available.

## Client integration contract

* All lobby sockets connect to Virginia /v1/lobby. Legacy hello remains v:1; advertise adaptiveRelay:1
  to receive relayNodes in welcome and adaptiveRelay:1 on compatible session members. Do not use
  WebRTC TURN fallback on such pairs unless explicitly supported by the client. For legacy clients,
  existing WebRTC/STUN/TURN remains intact. P2P-only rooms do not get relay assignments.
* GET /v1/relay/nodes on master returns discovery. Probe GET /v1/relay/health on each node over HTTPS
  several times, measure RTT, jitter and timeout fraction (not UDP packet loss). The returned signed
  health sample must be passed unchanged. Send lobby {type:"relay_probe",req,probes:[{rtt,jitter,loss,health}]}
  with milliseconds and loss in [0,1]. Refresh on demand, not via artificial keepalive; samples expire
  after 45 seconds. Report before requesting a route, preferably from both peers. No client-provided load
  is trusted without a signed health sample. The master scores both peers, worst-side latency, jitter,
  timeouts, verified load and recent reservations. Unprobed nodes are excluded except local fallback.
* An admitted host or guest sends {type:"relay_request",req,to,link} using the current session link.
  Both receive relay_assignment with room, stable pair, peer, node, url, ticket, expiresAt, renewAfterMs.
  Request only once per pair initially; duplicate requests within 2s get rate_limited. Start the relay before
  initiating background ICE. Both endpoints open the assigned WSS /v1/relay and send
  {"type":"auth","ticket":"..."} within five seconds. Wait for auth_ok and peer_ready.
  peer_offline signals a missing peer. All application data is opaque binary: first byte 0 = reliable,
  1 = replaceable real-time update; remaining bytes contain the client envelope (sequence, stream,
  acknowledgments, payload). Relay preserves the entire frame. Maximum 32768 bytes including prefix.
  No broadcast; host forwards to other guests as the existing gameplay topology requires.
* Refresh lease before expiry (recommended 60s) via relay_request with renew:true and current link.
  Both receive updated tickets; submit auth again on the existing relay sockets (lease_ok).
  Tickets last 120s; leaving the room prevents further renewals, but previously issued remote leases
  remain valid until expiration. Never log or persist tickets; never include the cluster secret in the APK.
* For regional failure, either endpoint reports relay_request with avoid equal to the currently assigned
  node (10s switch cooldown). Both receive a new assignment, same pair identity. Keep existing path until
  replacement is ready if available. Old tickets expire naturally. The P2P link generation may change
  independently; always use the latest link in lobby commands. Transport sequencing/deduplication,
  reliable event replay, switch acknowledgments, P2P upgrade and hot fallback must be implemented
  in the launcher. Server does not mark a player ready for gameplay by itself.
* Limits: 180 packets/s and 256 KiB/s per relay socket with bounded bursts; 24 relay sockets per IP;
  64 KiB destination backlog drops replaceable updates; 256 KiB cap closes congested sockets rather
  than silently dropping reliable messages. Missing peer plus reliable send closes sender; the client
  must queue until peer_ready and replay unacknowledged reliable events after reconnect.
* Free hosting sleeps/restarts and shared quotas still apply. Master remains a single point of failure;
  in-memory lobby state is not replicated. No guarantee of uninterrupted sessions after master restart.
  Verify end-to-end from multiple networks and load test before tuning limits.

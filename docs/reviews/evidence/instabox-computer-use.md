# Instabox computer use: latency audit

Measured on 2026-12-15 against one `agent-browser` VM (4 vCPU, 8 GiB) provisioned the way `InstaboxSandboxProvider` provisions a computer, running the production sandbox image. Clients were the orchestrator host (a VPS in Oregon) and a desktop client about 195 ms from Oregon. All numbers are medians unless marked otherwise; samples are 30 to 900 per row.

## Where the time goes

The SSH gateway and the published-port edge are both in Oregon. This VM was placed in St. Louis, so every packet between the gateway and the VM crosses the country.

| Leg | Round trip |
|---|---|
| Inside the VM: x11vnc and Chrome answer a key (loopback) | 22 ms |
| Orchestrator VPS → Instabox gateway (TCP) | 8 ms |
| Gateway → VM (in-band through the tunnel) | about 73 ms |
| Desktop client → Oregon | about 195 ms, p90 285 ms |

Key press to the first screen update, by path:

| Path | p50 | p90 |
|---|---|---|
| Loopback inside the VM | 22 ms | 29 ms |
| From the orchestrator VPS through the SSH tunnel | 100 ms | 105 ms |
| Desktop client → VPS → SSH tunnel → VM (today's path) | 302 ms | 371 ms |
| Desktop client → Instabox private port → VM (direct) | 286 ms | 340 ms |

Distance accounts for nearly all of it. The desktop's own cost is about 22 ms.

## A direct path through Instabox private ports

`screenAccess` is implemented only by the Runtime provider, so Instabox screens are relayed by the orchestrator. Instabox does offer private published ports (`POST /v1/machines/{id}/ports` with `access: "private"`). The response carries a `tokenUrl`, and a WebSocket upgrade with `?_token=` in the URL is accepted while one without it is refused; both were checked live.

The direct path saved 16 ms at p50 and 31 ms at p90, because the orchestrator and the Instabox edge are in the same region. It saves less still for take control: the in-computer screen gateway never forwards input, so keys and clicks would keep going through the orchestrator. Its value is moving pixel bandwidth off the orchestrator, not latency, for an orchestrator hosted in Oregon.

Constraints from the Instabox docs: a port token is shown once and never expires, rotating it closes every connection that used it, and a VM has at most 16 published ports. SSH tokens cannot be scoped to port forwarding, so handing one to a client would grant a shell on the VM. There is no region selection.

## Frame rate

Chrome animated at 62 fps and x11vnc served 68 fps on loopback at 3% CPU. Through the pipeline the rate is set by round trips:

- The upstream keeps one framebuffer request in flight, so it delivers one update per orchestrator-to-VM round trip: 12.2 fps from the VPS.
- Two or three requests sent together did not help (2.7 fps against 3.5 fps from the desktop client), because x11vnc merges requests that arrive together.
- A request every 33 ms regardless of answers gave 24.6 fps from the VPS; every 66 ms gave 15 fps.
- Each viewer may have at most `SCREEN_MAX_UPDATES_IN_FLIGHT` (3) updates unacknowledged, which caps a client 250 ms away at about 12 fps on its own.

Both limits bind at about 12 fps for a distant viewer, so raising only one gains little. Timer-paced requests also cut latency under load: an answer-paced pump often has no request waiting at x11vnc when a key lands, which adds up to one more round trip.

## Opening take control

| Step | Cost |
|---|---|
| Instabox SSH token (API) | 1.25 s from the desktop client; the API answers in about 5 ms from the VPS |
| SSH handshake to the gateway | 190 ms from the VPS |
| Channel open per new TCP connection | 75 ms p50, 591 ms p90 |
| Seat create | 0.85 to 1.2 s |
| Seat browser start | 0.5 to 0.9 s |
| RFB handshake from the VPS | 300 ms |
| First full frame from the VPS (78 KB) | 80 ms |

## Tunnel stalls

Of 900 in-band round trips from the VPS at 100 ms spacing, the p99 was 86 ms and one took 4.0 s. A second sample also peaked at 4.0 s, so stalls are rare but long when they happen.

## The bot's browser tools

The orchestrator drives the seat's Chrome with Playwright over CDP through the tunnel, and each action is several round trips:

| Action | Inside the VM | From the VPS |
|---|---|---|
| Connect (once per turn) | 10 ms | 645 ms |
| Navigate | 60 ms | 94 ms |
| Read (aria snapshot, 17 KB) | 38 ms | 268 ms |
| Click by reference | 179 ms | 776 ms |
| Fill | 48 ms | 381 ms |
| Key press | 44 ms | 151 ms |
| Screenshot (JPEG 80, 48 KB) | 72 ms | 553 ms |

Every call also validates the seat first: an Instabox API read (about 5 ms from the VPS) and a bridge request through the tunnel (about one round trip). A read, click and read step therefore costs about 1.6 s from the VPS against about 0.26 s next to the browser.

## Bugs found

Both are fixed in the same change as this report.

- The turn's browser handle dropped `scroll`, `pressKey`, `wait`, `select` and `tabs`, and the option arguments of `read` and `screenshot`. Five browser tools always answered "unsupported", paging a long page never advanced, and screenshots were sent as PNG labelled `image/jpeg`.
- A VM created without Vault or Secrets boots with Docker enabled but inactive, so host setup's first `docker` call failed and the computer was never created. Host setup now starts Docker after the firewall unit. Instabox has been told about the boot behaviour.

## Recommendations

In order of effect for the user:

1. Run browser actions next to the browser. An agent-bridge endpoint that performs one action locally turns 4 to 8 round trips into one: a click would drop from about 0.9 s to about 0.26 s from Oregon.
2. Keep the CDP connection per bot across turns instead of per turn, saving about 650 ms on every turn that touches the browser.
3. Pace framebuffer requests on a 33 ms timer and widen the viewer window together. The pacing must keep two invariants: the Tight compression dictionaries stay in step, and a new viewer is admitted only on a true full repaint. Verifying that an update paints every pixel without CopyRect, rather than inferring it from request order, keeps admission safe with more than one request outstanding.
4. Warm the tunnel, seat and browser when the panel opens rather than on the first frame.
5. Ask Instabox to place computers near its gateway, which would remove about 73 ms from every interaction.
6. Implement `screenAccess` for Instabox through private ports when pixel bandwidth on the orchestrator matters.

## Method

The probes are dependency-free RFB and CDP clients that send the same encodings as `RfbUpstream` (Tight, CopyRect, Raw, RichCursor, quality 6). Latency is the time from writing a KeyEvent or PointerEvent to the first byte of the update it caused, against a page that repaints on every key and pointer move, with a request already outstanding. The SSH tokens used were 10-minute tokens revoked after each run; the private port was unpublished after its run.

# Agency widget installation

Each independently deployed agency instance serves exactly one configured agency. Its public embed token is matched against that deployment's server-only configuration; it is not an agency ID, database credential, or authorization secret. A deployment cannot route to another agency by changing the token, request body, headers, or cookies.

The deployment requires server-only `AGENCY_DEPLOYMENT_AGENCY_ID`, `AGENCY_DEPLOYMENT_EMBED_TOKEN`, `AGENCY_DEPLOYMENT_VERIFIED_DOMAINS_JSON`, `AGENCY_DEPLOYMENT_STATUS`, `AGENCY_DEPLOYMENT_RATE_LIMIT_RPM`, `AGENCY_DEPLOYMENT_MONTHLY_MESSAGE_QUOTA`, `AGENCY_DEPLOYMENT_SLUG`, `AGENCY_DEPLOYMENT_NAME`, and `AGENCY_DEPLOYMENT_TIMEZONE`, plus `AGENCY_DEPLOYMENT_SUPABASE_URL` and `AGENCY_DEPLOYMENT_SUPABASE_SERVICE_ROLE_KEY`. The embed token is intentionally public in the generated URL; database credentials and signing keys must never be placed in browser code.

## Hosted iframe

The supported installation path is the hosted iframe route `https://<UQABAI_HOST>/embed/<AGENCY_PUBLIC_EMBED_TOKEN>`. Use the token configured for this deployment and put the snippet on a page whose exact hostname is configured in that deployment's verified domains:

```html
<iframe
  id="uqabai-property-assistant"
  title="Property assistant"
  src="https://assistant.example.com/embed/uqab_live_pk_REPLACE_WITH_THIS_AGENCY_TOKEN"
  style="position:fixed;right:0;bottom:0;width:360px;height:320px;border:0;background:transparent;z-index:2147482000"
></iframe>
<script>
  (() => {
    const frame = document.getElementById('uqabai-property-assistant');
    const widgetOrigin = 'https://assistant.example.com';
    if (!(frame instanceof HTMLIFrameElement)) return;

    let handshakeTimer;
    const sendHandshake = () => {
      frame.contentWindow?.postMessage('uqabai-widget-handshake', widgetOrigin);
    };
    window.addEventListener('message', (event) => {
      if (event.origin !== widgetOrigin || event.source !== frame.contentWindow) return;
      if (event.data === 'uqabai-widget-handshake-accepted') {
        window.clearInterval(handshakeTimer);
        return;
      }
      if (event.data?.type === 'uqabai-widget-origin-assertion' &&
          (event.data.status === 'accepted' || event.data.status === 'failed')) {
        // Optional, non-sensitive status only; the signed assertion stays in the iframe.
        return;
      }
      if (event.data?.type !== 'uqabai-widget-state' || typeof event.data.open !== 'boolean') return;

      frame.style.width = event.data.open
        ? `${Math.min(window.innerWidth, 440)}px`
        : `${Math.min(window.innerWidth, 360)}px`;
      frame.style.height = event.data.open ? `${Math.min(window.innerHeight, 840)}px` : '320px';
    });

    frame.addEventListener('load', sendHandshake);
    handshakeTimer = window.setInterval(sendHandshake, 300);
    window.setTimeout(() => window.clearInterval(handshakeTimer), 10000);
  })();
</script>
```

Use only the token configured for this deployment. The hosted route returns `Content-Security-Policy: frame-ancestors ...` containing only the configured concrete HTTPS domains. Wildcards are rejected; configure each hostname separately. Missing or invalid deployment configuration and mismatched tokens fail closed. The proxy layer must preserve this response header and must not override it or add a conflicting `X-Frame-Options: DENY` or `SAMEORIGIN` policy on `/embed/*`.

The parent page and iframe complete a browser `postMessage` handshake before the widget requests an origin assertion or initializes/restores a session. The iframe accepts the parent origin only from a `MessageEvent` whose `source` is exactly `window.parent`; the parent installation code sends to the exact widget origin. The server checks the claimed origin against this deployment's verified domains and signs the configured token/origin pair. The API also requires embedded requests' actual browser `Origin` to equal the deployed widget's `APP_URL` origin, so an assertion obtained outside the allowed frame cannot be replayed from an unrelated website. Session initialization, restoration, chat, and lead capture all use this common request check and retain tenant-scoped session verification.

After validating the handshake message, the iframe sends `uqabai-widget-handshake-accepted`. Once the same-origin assertion endpoint returns, it may also send `{ type: 'uqabai-widget-origin-assertion', status: 'accepted' | 'failed' }` to the already validated parent origin. This optional message contains no token, assertion, or server detail and lets host pages show whether the origin check passed; it does not replace server verification or change the fail-closed behavior.

The browser's CSP enforcement is the authority for whether a parent may frame the document. The server cannot independently inspect the browser's full ancestor chain; `postMessage` event provenance is checked in the browser, while the server separately verifies that the reported origin belongs to the token-resolved tenant. Neither `Referer` nor a browser-supplied origin string is treated as proof by itself. Keep `APP_URL` set to the canonical HTTPS origin serving the iframe. The hosted widget requires JavaScript, `postMessage`, and browser support for CSP `frame-ancestors`; a `no-referrer` policy does not provide authorization and does not replace the handshake.

The widget displays only public agency settings returned by validated session initialization or restoration. If the token, parent origin, deployment configuration, signing configuration, or settings are invalid or unavailable, the handshake/session flow fails closed and contact capture remains unavailable.

The inline host listener is required for the frame to expand when a visitor opens the chat. Validate the `event.origin`, `event.source`, and message shape exactly as shown. The snippet is an iframe embed, not a distributable JavaScript widget bundle. This repository does not publish an independently installable bundle.

## Demo and local preview

Local development may use the fictional branding preview. In production, the root page links to the deployment's configured assistant and provides its iframe URL. The hosted `/embed/<token>` route still verifies the configured token and parent-domain CSP policy.

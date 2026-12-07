// Same-origin proxy for the storefront's two host-license calls.
//
// buy.html posts checkout here, and buy-success.html fetches the signed license
// here, so the browser never sees the control plane's address. Set
// CONTROL_ORIGIN as a secret on the Pages project, for example
// `https://control.your-domain:8443`, with no trailing slash.
//
// Only these two routes are forwarded. This is not a general proxy.

const ROUTES = [
  { method: "POST", pattern: /^checkout$/ },
  { method: "GET", pattern: /^session\/[A-Za-z0-9_]{8,200}$/ },
];

const MAX_BODY_CHARS = 8 * 1024;

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export async function onRequest({ request, env, params }) {
  const origin = String(env.CONTROL_ORIGIN || "")
    .trim()
    .replace(/\/+$/, "");
  if (!/^https:\/\/[^/?#]+$/.test(origin)) {
    return json({ error: "Checkout is not configured on this site yet." }, 503);
  }

  const path = [].concat(params.path || []).join("/");
  const route = ROUTES.find((r) => r.pattern.test(path));
  if (!route) return json({ error: "Not found" }, 404);
  if (request.method !== route.method) return json({ error: "Method not allowed" }, 405);

  const init = { method: route.method, headers: { accept: "application/json" }, redirect: "manual" };
  if (route.method === "POST") {
    const body = await request.text();
    if (body.length > MAX_BODY_CHARS) return json({ error: "Request too large" }, 413);
    init.headers["content-type"] = "application/json";
    init.body = body;
  }

  let upstream;
  try {
    upstream = await fetch(`${origin}/v1/host-license/${path}`, init);
  } catch {
    return json({ error: "The license service is unreachable. Try again in a minute." }, 502);
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "cache-control": "no-store",
    },
  });
}

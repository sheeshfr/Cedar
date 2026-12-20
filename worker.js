export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const prefix = "/cedar";

    // Redirect bare /cedar -> /cedar/ so relative asset paths resolve inside /cedar/
    if (url.pathname === prefix) {
      return Response.redirect(url.origin + prefix + "/" + url.search, 301);
    }

    let hadPrefix = false;
    if (url.pathname.startsWith(prefix + "/")) {
      hadPrefix = true;
      url.pathname = url.pathname.slice(prefix.length);
    }

    // Rewrite client-routed subpaths to their HTML entrypoints
    if (url.pathname === "/help" || url.pathname === "/help/") {
      url.pathname = "/index.html";
    } else if (url.pathname.startsWith("/preview.html/")) {
      url.pathname = "/preview.html";
    }

    const res = await env.ASSETS.fetch(new Request(url, request));

    // Preserve /cedar prefix on canonical trailing-slash redirects from Static Assets
    if (hadPrefix && res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("Location");
      if (loc && loc.startsWith("/") && !loc.startsWith("//") && !loc.startsWith(prefix + "/")) {
        const headers = new Headers(res.headers);
        headers.set("Location", prefix + loc);
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }
    }

    return res;
  },
};

const SESSION_COOKIE_RE = /(?:^|;\s*)sheesh_session=([^;\s]+)/;
const ASSET_EXT_RE = /\.(?:js|mjs|css|png|jpe?g|webp|gif|svg|ico|json|woff2?|ttf|eot|webmanifest|map|xml|txt|mp3|wav|ogg|mp4|webm)$/i;

const LOGIN_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<meta name="theme-color" content="#111113">
<meta name="color-scheme" content="dark">
<title>Sign In — sheesh.gg</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#111113;color:#d4d4d8;-webkit-font-smoothing:antialiased}
body{display:flex;align-items:center;justify-content:center;padding:1.5rem;background-image:radial-gradient(115% 85% at 50% -10%,rgba(74,222,128,.075) 0%,rgba(74,222,128,.04) 24%,rgba(74,222,128,.014) 55%,rgba(74,222,128,0) 100%);background-repeat:no-repeat;background-position:top center}
.card{width:100%;max-width:400px;background:#18181c;border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:2rem 1.75rem;box-shadow:0 24px 60px rgba(0,0,0,.55),0 0 0 1px rgba(74,222,128,.04)}
.hdr{display:flex;justify-content:center;align-items:center;margin-bottom:1.45rem}
.logo{width:min(220px,72%);height:auto;display:block;user-select:none;filter:drop-shadow(0 8px 20px rgba(0,0,0,.55)) drop-shadow(0 0 18px rgba(74,222,128,.12))}
.err{margin-bottom:1rem;padding:.65rem .85rem;border-radius:9px;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.35);color:#fca5a5;font-size:.82rem;line-height:1.4}
.err[hidden],.hint[hidden]{display:none!important}
form{display:flex;flex-direction:column;gap:.95rem}
.fld{display:flex;flex-direction:column;gap:.38rem}
label.lbl{font-size:.78rem;font-weight:600;color:#d4d4d8}
input.inp{width:100%;height:42px;padding:0 .8rem;border-radius:9px;border:1px solid rgba(255,255,255,.12);background:#0c0d10;color:#fafafa;font-family:inherit;font-size:.92rem;outline:none;transition:border-color .15s,box-shadow .15s}
input.inp:focus{border-color:#4ade80;box-shadow:0 0 0 3px rgba(74,222,128,.16)}
input.mono{font-family:"JetBrains Mono",Consolas,Monaco,monospace;font-size:.88rem}
.pw{position:relative;display:flex;align-items:center}
.pw input.inp{padding-right:4.1rem}
.tgl{position:absolute;right:.45rem;height:28px;padding:0 .55rem;border:1px solid rgba(255,255,255,.1);border-radius:6px;background:rgba(255,255,255,.05);color:#a1a1aa;font-family:inherit;font-size:.72rem;font-weight:600;cursor:pointer}
.tgl:hover{color:#fafafa;background:rgba(255,255,255,.1)}
.hint{font-size:.74rem;color:#f59e0b;line-height:1.35}
.rem{display:flex;align-items:center;gap:.6rem;padding:.6rem .75rem;border-radius:9px;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.08);cursor:pointer;font-size:.82rem;color:#d4d4d8;user-select:none}
.rem input{width:15px;height:15px;accent-color:#4ade80;cursor:pointer}
.btn{width:100%;height:42px;margin-top:.2rem;border:1px solid rgba(163,230,53,.45);border-radius:9px;background:#a3e635;color:#090d0b;font-family:inherit;font-size:.9rem;font-weight:700;cursor:pointer;transition:background-color .15s,transform .15s,box-shadow .15s}
.btn:hover:not(:disabled){background:#bef264;transform:translateY(-1px);box-shadow:0 6px 20px rgba(163,230,53,.22)}
.btn:disabled{opacity:.6;cursor:not-allowed}
</style>
</head>
<body>
<main class="card" role="dialog" aria-modal="true" aria-label="Sign in to sheesh.gg">
  <div class="hdr">
    <img class="logo" src="/assets/sheesh.png" alt="Sheesh!" width="973" height="270" draggable="false">
  </div>
  <p class="err" id="err" role="alert" hidden></p>
  <form id="login-form" method="post" action="" autocomplete="on">
    <div class="fld">
      <label class="lbl" for="username">Username</label>
      <input class="inp" id="username" name="username" type="text" required spellcheck="false" autocomplete="username" autocapitalize="none" maxlength="32" autofocus>
      <p class="hint" id="h" hidden>Usernames only — no email addresses.</p>
    </div>
    <div class="fld">
      <label class="lbl" for="password">3-Word Passphrase</label>
      <div class="pw">
        <input class="inp mono" id="password" name="password" type="password" required spellcheck="false" autocomplete="current-password" maxlength="128">
        <button class="tgl" id="t" type="button" aria-label="Show passphrase">Show</button>
      </div>
    </div>
    <label class="rem" for="remember">
      <input id="remember" type="checkbox" checked>
      <span>Keep me signed in on this device</span>
    </label>
    <button class="btn" id="s" type="submit">Sign In</button>
  </form>
</main>
<script>
(function(){
  'use strict';
  var f=document.getElementById('login-form'),u=document.getElementById('username'),p=document.getElementById('password'),r=document.getElementById('remember'),t=document.getElementById('t'),s=document.getElementById('s'),e=document.getElementById('err'),h=document.getElementById('h');
  try{localStorage.removeItem('sheesh_auth_token');sessionStorage.removeItem('sheesh_auth_token_session');}catch(_){}
  function se(m){if(m){e.textContent=m;e.hidden=false;}else{e.textContent='';e.hidden=true;}}
  u.addEventListener('input',function(){if(u.value.indexOf('@')!==-1){u.value=u.value.replace(/@/g,'');h.hidden=false;}else{h.hidden=true;}se('');});
  p.addEventListener('input',function(){se('');});
  t.addEventListener('click',function(){var hide=p.type==='password';p.type=hide?'text':'password';t.textContent=hide?'Hide':'Show';t.setAttribute('aria-label',hide?'Hide passphrase':'Show passphrase');});
  f.addEventListener('submit',async function(ev){
    ev.preventDefault();
    var user=u.value.trim(),pass=p.value.trim();
    if(!user||!pass){se('Enter both your username and passphrase.');return;}
    s.disabled=true;s.textContent='Signing in...';se('');
    try{
      var res=await fetch('https://api.sheesh.gg/auth/login',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:user,passphrase:pass,persistent:Boolean(r.checked)})});
      var data={};try{data=await res.json();}catch(_){}
      if(!res.ok||!data||!data.ok){se((data&&data.error)||'Invalid username or passphrase.');return;}
      window.location.reload();
    }catch(_){se('Could not reach api.sheesh.gg. Please try again.');}
    finally{s.disabled=false;s.textContent='Sign In';}
  });
})();
</script>
</body>
</html>`;

async function isAuthenticated(request, env) {
  const cookieHeader = request.headers.get('Cookie') || '';
  if (!cookieHeader || !SESSION_COOKIE_RE.test(cookieHeader)) return false;
  if (!env || !env.AUTH_API) return false;
  try {
    const res = await env.AUTH_API.fetch('https://api.sheesh.gg/auth/me?light=1', {
      method: 'GET',
      headers: {
        Cookie: cookieHeader,
        Origin: 'https://sheesh.gg',
      },
    });
    return Boolean(res && res.ok);
  } catch (_) {
    return false;
  }
}

function isHtmlNavigation(request, pathname) {
  if (request.method !== 'GET') return false;
  const accept = (request.headers.get('Accept') || '').toLowerCase();
  if (!accept.includes('text/html')) return false;
  if (pathname.endsWith('.html')) return true;
  return !ASSET_EXT_RE.test(pathname);
}

function unauthorizedResponse(request, pathname) {
  if (isHtmlNavigation(request, pathname)) {
    return new Response(LOGIN_PAGE_HTML, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, private',
        'X-Robots-Tag': 'noindex, nofollow, noarchive',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src https://api.sheesh.gg; img-src 'self' data: chrome-extension: moz-extension: safari-web-extension:; font-src 'self' data: chrome-extension: moz-extension: safari-web-extension:; frame-src 'self' chrome-extension: moz-extension: safari-web-extension:; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
      },
    });
  }
  return new Response(JSON.stringify({ error: 'Authentication required.' }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, private',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function withPrivateHeaders(response, extraHeaders) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function requireSheeshAuth(request, env) {
  const url = new URL(request.url);
  if (await isAuthenticated(request, env)) {
    return null;
  }
  return unauthorizedResponse(request, url.pathname);
}

export default {
  async fetch(request, env) {
    const authResp = await requireSheeshAuth(request, env);
    if (authResp) return authResp;

    const url = new URL(request.url);
    const prefix = "/cedar";

    // Redirect bare /cedar -> /cedar/ so relative asset paths resolve inside /cedar/
    if (url.pathname === prefix) {
      return withPrivateHeaders(
        Response.redirect(url.origin + prefix + "/" + url.search, 301)
      );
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
        return withPrivateHeaders(res, { Location: prefix + loc });
      }
    }

    return withPrivateHeaders(res);
  },
};

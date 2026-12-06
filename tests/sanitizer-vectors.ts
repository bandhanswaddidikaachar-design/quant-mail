/**
 * Shared mail-HTML sanitizer vectors. Every sanitizer copy (src/html-sanitizer.ts and
 * apps/web/src/lib/html-sanitizer.ts) must satisfy all of them; see
 * tests/sanitizer-parity.test.ts. Add a vector here when fixing a sanitizer bug.
 */
export interface SanitizerVector {
  name: string;
  html: string;
  blockRemoteImages?: boolean;
  /** Output must not match any of these. */
  reject?: RegExp[];
  /** Output must contain each of these substrings (legitimate formatting survives). */
  keep?: string[];
  /** Output must match each of these. */
  match?: RegExp[];
  /** Expected blockedTrackersCount, when it matters. */
  trackers?: number;
}

export const SANITIZER_VECTORS: SanitizerVector[] = [
  // ---- script execution ----
  { name: 'javascript: href', html: '<a href="javascript:alert(1)">x</a>', reject: [/href=/i, /script/i], keep: ['>x</a>'] },
  { name: 'mixed-case javascript: href', html: '<a href="JaVaScRiPt:alert(1)">x</a>', reject: [/href=/i, /script/i] },
  { name: 'entity-encoded javascript: href', html: '<a href="java&#115;cript:alert(1)">x</a>', reject: [/href=/i, /script/i] },
  { name: 'hex-entity javascript: href', html: '<a href="&#x6A;avascript:alert(1)">x</a>', reject: [/href=/i, /script/i] },
  { name: 'tab-split javascript: href', html: '<a href="jav&Tab;ascript:alert(1)">x</a>', reject: [/href=/i, /script/i] },
  { name: 'control-prefixed javascript: href', html: '<a href=" \u0001javascript:alert(1)">x</a>', reject: [/href=/i, /script/i] },
  { name: 'vbscript: href', html: '<a href="vbscript:msgbox(1)">x</a>', reject: [/href=/i, /vbscript/i] },
  { name: 'data:text/html href', html: '<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>', reject: [/href=/i, /data:/i] },
  { name: 'img onerror', html: '<img src="cid:a" onerror="alert(1)">', reject: [/\son\w+=/i, /alert/] },
  { name: 'slash-separated onerror', html: '<img/src=x/onerror=alert(1)>', reject: [/\son\w+=/i, /alert/] },
  { name: 'body onload', html: '<body onload="alert(1)">hi</body>', reject: [/\son\w+=/i], keep: ['hi'] },
  { name: 'script element', html: '<p>a</p><script>alert(1)</script>', reject: [/<script/i, /alert/], keep: ['<p>a</p>'] },
  { name: 'iframe element', html: '<iframe src="https://evil.example"></iframe>', reject: [/<iframe/i, /evil\.example/] },
  { name: 'svg onload', html: '<svg onload=alert(1)><circle/></svg>', reject: [/<svg/i, /alert/] },
  { name: 'math xlink', html: '<math><mi xlink:href="javascript:alert(1)">m</mi></math>', reject: [/<math/i, /javascript/i] },
  { name: 'object/embed', html: '<object data="x.swf"></object><embed src="x.swf">', reject: [/<(object|embed)\b/i] },
  { name: 'form and input', html: '<form action="https://evil.example"><input name=a></form>', reject: [/<(form|input)\b/i, /evil\.example/] },
  { name: 'base href', html: '<base href="https://evil.example/">', reject: [/<base/i, /evil\.example/] },
  { name: 'meta refresh', html: '<meta http-equiv="refresh" content="0;url=https://evil.example">', reject: [/<meta/i, /evil\.example/] },
  { name: 'external stylesheet link', html: '<link rel="stylesheet" href="https://evil.example/x.css">', reject: [/<link/i, /evil\.example/] },
  { name: 'nested split script', html: '<scr<script>x</script>ipt>alert(1)</script>', reject: [/<script/i] },
  { name: 'comment breakout', html: '<!--><script>alert(1)</script>-->', reject: [/<script/i] },
  { name: 'svg style mXSS', html: '<svg><style><img src=x onerror=alert(1)></style></svg>', reject: [/<img[^>]*onerror/i] },
  { name: 'noscript attribute mXSS', html: '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>', reject: [/<img[^>]*onerror/i] },
  { name: 'textarea raw text', html: '<textarea><img src=x onerror=alert(1)></textarea>', reject: [/<img[^>]*onerror/i] },
  { name: 'unterminated tag', html: 'ok<img src="cid:a" onerror="alert(1)', reject: [/onerror/, /<img/] },

  // ---- CSS ----
  { name: 'css expression', html: '<div style="width:expression(alert(1))">x</div>', reject: [/expression/i], keep: ['>x</div>'] },
  { name: 'css comment-split expression', html: '<div style="width:exp/**/ression(alert(1))">x</div>', reject: [/expression/i] },
  { name: 'css escaped expression', html: '<div style="width:\\65xpression(alert(1))">x</div>', reject: [/expression/i] },
  { name: 'css behavior', html: '<div style="behavior:url(x.htc)">x</div>', reject: [/behavior/i] },
  { name: 'css -moz-binding', html: '<div style="-moz-binding:url(https://x.example/x.xml#x)">x</div>', reject: [/binding/i] },
  { name: 'css javascript url', html: '<div style="background:url(&quot;javascript:alert(1)&quot;)">x</div>', reject: [/javascript/i] },
  // Renamed to an unknown at-rule, which browsers drop without fetching; the URL text is inert.
  { name: 'css @import', html: '<style>@import url(https://evil.example/x.css);</style>', reject: [/@import/i], match: [/@x-import/] },
  { name: 'css fixed overlay', html: '<style>.a{position:fixed}</style>', reject: [/position:\s*fixed/i] },
  { name: 'css style close breakout', html: '<style>a{content:"\\3c/style><script>alert(1)</script>"}</style>', reject: [/<script/i] },

  // ---- URLs and attributes ----
  { name: 'relative href (app origin)', html: '<a href="/api/logout">a</a>', reject: [/\shref=/] },
  { name: 'relative img src (app origin)', html: '<img src="api/me.png">', reject: [/\ssrc=/] },
  { name: 'svg data image', html: '<img src="data:image/svg+xml;base64,PHN2Zz4=">', reject: [/\ssrc=/] },
  { name: 'DOM clobbering names', html: '<img name="body" id="defaultView" src="cid:a">', reject: [/name=|id=/] },
  { name: 'spoofed blocked-src marker', html: '<img src="cid:a" data-quant-blocked-src="https://x.example">', reject: [/data-quant-blocked-src="https:\/\/x\.example"/] },
  {
    name: 'link target forced safe',
    html: '<a href="https://x.example" target="_self" rel="opener">a</a>',
    reject: [/_self|"opener"/],
    keep: ['href="https://x.example"', 'target="_blank" rel="noopener noreferrer"'],
  },

  // ---- remote images / trackers ----
  {
    name: 'remote images blocked when requested',
    html: '<img src="https://img.example/a.png"><div style="background:url(https://img.example/b.png)">x</div><table background="https://img.example/c.png"><tr><td>y</td></tr></table>',
    blockRemoteImages: true,
    reject: [/\ssrc=/, /\sbackground=/, /url\(/],
    keep: ['data-quant-blocked-src="https://img.example/a.png"'],
    trackers: 3,
  },
  {
    name: 'tracking pixels blocked even when images are shown',
    html: '<img src="https://t.example/o.gif" width="1" height="1"><img src="https://img.example/real.png" width="600">',
    reject: [/\ssrc="https:\/\/t\.example/],
    keep: ['src="https://img.example/real.png"'],
    trackers: 1,
  },

  // ---- legitimate formatting must survive ----
  { name: 'bold and strong', html: '<p><b>bold</b> and <strong>strong</strong></p>', keep: ['<b>bold</b>', '<strong>strong</strong>'] },
  { name: 'https and mailto links', html: '<a href="https://x.example/p?a=1&amp;b=2">a</a><a href="mailto:a@x.example">b</a>', keep: ['href="https://x.example/p?a=1&amp;b=2"', 'href="mailto:a@x.example"'] },
  { name: 'cid and raster data images', html: '<img src="cid:logo@x"><img src="data:image/png;base64,iVBORw0KGgo=">', keep: ['src="cid:logo@x"', 'src="data:image/png;base64,'] },
  {
    name: 'tables',
    html: '<table><thead><tr><th>h</th></tr></thead><tbody><tr><td colspan="2">c</td></tr></tbody></table>',
    keep: ['<table>', '<th>h</th>', '>c</td>'],
  },
  { name: 'inline safe css', html: '<p style="color:red;font-weight:bold">x</p>', match: [/style="[^"]*color:\s*red/] },
];

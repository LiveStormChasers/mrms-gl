// ── Who may use this server (Dec 29, 2026) ──
// Strict: only our own sites, apps and servers get in. Everyone else gets 403,
// and so does a request that does not say where it comes from (scripts,
// scrapers, an address typed into a browser).
// A NEW pages.dev site of ours has to be added to this list.
const LSC_OURS = new RegExp('^(?:' + [
  'https?://(?:[a-z0-9-]+\\.)*livestormchasers\\.(?:com|net)',
  'https://livestormchasers-shop\\.fourthwall\\.com',
  'https://[a-z0-9-]+\\.livestormchaser\\.workers\\.dev',
  'https://(?:[a-z0-9-]+\\.)?(?:lsc-app-radar|eaaairventure|wxmap|flannelwx|jellyfishmap|wirehubshare|hubshare|wireshare-f3i|wxwarnings|nexradradar|mrms-gl|livenewsfeeds|daylighthours|tornadorisk|purewirenews|isspath|wintermap|greatlakeswaves|stormvault|spcgen2|prothumbnails|winterinfo|lscweather|tvwx|oshkosh|proberunner|tornadocount|auroramap|wxmap-aircraft-icons)\\.pages\\.dev',
  '(?:capacitor|https?)://(?:localhost|127\\.0\\.0\\.1)(?::[0-9]+)?',
  'http://app\\.test',
].join('|') + ')$', 'i');
function lscStranger(request) {
  const h = request.headers;
  let from = h.get('Origin');
  if (from === null) {
    const page = h.get('Referer');
    if (page) {
      const m = /^([a-z]+:\/\/[^\/?#]+)/i.exec(page);
      from = m ? m[1] : 'null';
    }
  }
  if (from !== null) return !LSC_OURS.test(from);
  // No address given. Our own servers calling each other:
  if (!h.get('CF-Connecting-IP')) return false;
  if (/^(?:[a-z0-9-]+\.)*(?:livestormchasers\.net|livestormchaser\.workers\.dev)$/i.test(h.get('CF-Worker') || '')) return false;
  // Pictures inside our iPhone app (the phone leaves the address off):
  if (/^(?:image|video|audio)$/.test(h.get('Sec-Fetch-Dest') || '') && /\((?:iPhone|iPad|iPod).*Mobile\/\w+$/.test(h.get('User-Agent') || '')) return false;
  return true;
}
// Runs before every file and every answer of this site.
export async function onRequest(context) {
  if (lscStranger(context.request)) return new Response('Not allowed', { status: 403 });
  return context.next();
}

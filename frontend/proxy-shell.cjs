/**
 * A duplicated or refreshed tab loads the address bar as a document.
 * Those URLs share prefixes with the API (/reports, /checks, ...).
 * The document must be the Angular shell. XHR stays on the API.
 * /preview documents are the landing itself and must stay on the API.
 */
function shouldServeSpaShell(url, accept, secFetchDest) {
  const path = String(url || '').split('?')[0];
  if (path === '/preview' || path.startsWith('/preview/')) return false;
  const dest = String(secFetchDest || '').trim().toLowerCase();
  if (dest === 'document') return true;
  if (!dest && /^text\/html\b/i.test(String(accept || '').trim())) return true;
  return false;
}

module.exports = { shouldServeSpaShell };

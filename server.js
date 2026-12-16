import http from 'node:http';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function loadDotEnv() {
  try {
    const text = await readFile('.env', 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
await loadDotEnv();

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const TIMEOUT_MS = 30_000;
const receipts = new Map();

function required(name) { if (!process.env[name]) throw new Error(`Missing required environment variable: ${name}`); return process.env[name]; }
function config() {
  const environment = (process.env.ENVIRONMENT || 'uat').toLowerCase() === 'prod' ? 'prod' : 'uat';
  return { environment, merchantId: required('MERCHANT_ID'), clientSecret: required('CLIENT_SECRET'), requestKey: required('REQUEST_ENCRYPTION_KEY'), responseKey: required('RESPONSE_ENCRYPTION_KEY'), oauthUrl: required('OAUTH_URL'), orderUrl: required('ORDER_URL'), product: process.env.PRODUCT || 'Demo product', customerAccount: process.env.CUSTOMER_ACCOUNT || '', email: process.env.CUSTOMER_EMAIL || 'demo@example.com', mobile: process.env.CUSTOMER_MOBILE || '9999999999', scriptUrl: process.env.CHECKOUT_SDK_URL || (environment === 'prod' ? 'https://payment1.atomtech.in/staticdata/ots/js/atomcheckout.js' : 'https://pgtest.atomtech.in/staticdata/ots/js/atomcheckout.js') };
}
function keyFromBase64(value) { const key = Buffer.from(value, 'base64'); if (key.length !== 32) throw new Error(`Invalid key length: expected 32 bytes, got ${key.length} bytes`); return key; }
function encrypt(plainText, base64Key) { if (!plainText || !base64Key) throw new Error('String to encrypt and Key are required.'); const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', keyFromBase64(base64Key), iv); const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]); return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64'); }
function decrypt(encData, base64Key) { if (!encData || !base64Key) throw new Error('Encrypted String to decrypt and Key are required.'); const combined = Buffer.from(encData.trim().replace(/ /g, '+'), 'base64'); if (combined.length < 28) throw new Error('Invalid encrypted data length'); const iv = combined.subarray(0, 12); const authTag = combined.subarray(combined.length - 16); const ciphertext = combined.subarray(12, combined.length - 16); if (ciphertext.length === 0) throw new Error('No ciphertext found in encrypted data'); const decipher = createDecipheriv('aes-256-gcm', keyFromBase64(base64Key), iv); decipher.setAuthTag(authTag); return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'); }
async function request(url, options = {}) { const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), TIMEOUT_MS); try { const response = await fetch(url, { ...options, signal: controller.signal }); const text = await response.text(); let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; } return { response, body }; } finally { clearTimeout(timer); } }
function dateString(date = new Date()) { const p = (n) => String(n).padStart(2, '0'); return `${date.toISOString().slice(0, 10)} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())}`; }
function callbackUrl() { return process.env.RETURN_URL || `${process.env.BASE_URL || `http://localhost:${PORT}`}/payment/return`; }
function generateTxnId() { return `TXN${Date.now()}${randomBytes(4).toString('hex')}`; }
function withMerchantId(url, merchantId) { const target = new URL(url); if (!target.searchParams.has('merchId')) target.searchParams.set('merchId', merchantId); return target.toString(); }

async function createOrder() {
  const c = config(); const amount = 100.00; const merchTxnId = generateTxnId();
  const payload = { payInstrument: { headDetails: { version: 'OTSv1.1', api: 'ORDER_API', platform: 'FLASH' }, merchDetails: { merchId: c.merchantId, merchTxnId, merchTxnDate: dateString() }, payDetails: { amount, product: c.product, custAccNo: c.customerAccount, txnCurrency: 'INR', prodDetails: [{ prodName: c.product, prodAmount: amount }] }, custDetails: { custEmail: c.email, custMobile: c.mobile }, extras: { udf1: '', udf2: '', udf3: '', udf4: '', udf5: '' } } };
  let tokenResult;
  try { tokenResult = await request(withMerchantId(c.oauthUrl, c.merchantId), { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${c.merchantId}:${c.clientSecret}`).toString('base64')}` } }); }
  catch (error) { return { error: error.name === 'AbortError' ? 'The operation was aborted' : error.message }; }
  if (!tokenResult.response.ok) return { error: `HTTP Error ${tokenResult.response.status}: ${JSON.stringify(tokenResult.body)}` };
  if (!tokenResult.body?.access_token) return { error: 'Access token not found in response', response: tokenResult.body };
  let encData; try { encData = encrypt(JSON.stringify(payload), c.requestKey); } catch (error) { return { error: `Encryption failed: ${error.message}` }; }
  try {
    const result = await request(c.orderUrl, { method: 'POST', headers: { Authorization: `Bearer ${tokenResult.body.access_token}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ encData, merchId: c.merchantId }) });
    if (!result.response.ok) return { error: `HTTP Error ${result.response.status}`, response: result.body };
    let parsed = result.body;
    if (typeof parsed === 'string' && parsed.includes('encData=')) { const responseEncData = new URLSearchParams(parsed).get('encData'); parsed = JSON.parse(decrypt(responseEncData, c.responseKey)); }
    const details = parsed?.responseDetails || parsed?.payInstrument?.responseDetails || {}; const atomTokenId = parsed?.atomTokenId ?? parsed?.orderId ?? parsed?.payInstrument?.atomTokenId; const success = atomTokenId !== undefined || details.txnStatusCode === 'OTS0000';
    if (!success) return { error: details.message || 'Transaction failed', errorCode: details.txnStatusCode || 'UNKNOWN', response: parsed };
    return { success: true, atomTokenId, merchTxnId, amount, merchId: c.merchantId, custEmail: c.email, custMobile: c.mobile, returnUrl: callbackUrl(), environment: c.environment, scriptUrl: c.scriptUrl };
  } catch (error) { return { error: error.name === 'AbortError' ? 'The operation was aborted' : error.message }; }
}

function processCallback(encData) {
  let parsed; try { parsed = JSON.parse(decrypt(encData, config().responseKey)); } catch (error) { throw new Error(error instanceof SyntaxError ? 'Failed to parse JSON response' : `Exception during response processing: ${error.message}`); }
  const payment = parsed?.payInstrument || parsed; const resultMessage = payment?.responseDetails?.description || payment?.responseDetails?.message || payment?.resultMessage || 'Unknown'; const statusCode = payment?.responseDetails?.txnStatusCode || payment?.responseDetails?.statusCode || payment?.statusCode || 'UNKNOWN';
  const record = { success: String(statusCode).toUpperCase().includes('OTS0000') || String(resultMessage).toUpperCase().includes('SUCCESS'), resultMessage, merchTxnId: payment?.merchDetails?.merchTxnId || 'Unknown', txnDate: payment?.payDetails?.txnCompleteDate || payment?.merchDetails?.merchTxnDate || 'Unknown', bankTxnId: payment?.payModeSpecificData?.bankDetails?.bankTxnId || payment?.payDetails?.bankTxnId || 'Unknown', amount: payment?.payDetails?.totalAmount ?? payment?.payDetails?.amount ?? 'Unknown', raw: parsed };
  const id = randomBytes(12).toString('hex'); receipts.set(id, record); return id;
}
async function readBody(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); }
function sendJson(res, status, data) { const body = JSON.stringify(data); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); }
function serveFile(res, file, type) { readFile(file).then((body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); }).catch(() => { res.writeHead(404); res.end('Not found'); }); }
function redirect(res, location) { res.writeHead(303, { Location: location }); res.end(); }

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/') return serveFile(res, join(ROOT, 'public/index.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/app.js') return serveFile(res, join(ROOT, 'public/app.js'), 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/styles.css') return serveFile(res, join(ROOT, 'public/styles.css'), 'text/css; charset=utf-8');
    if (req.method === 'POST' && url.pathname === '/api/orders') return sendJson(res, 200, await createOrder());
    if (req.method === 'POST' && url.pathname === '/payment/return') { const encData = new URLSearchParams(await readBody(req)).get('encData'); if (!encData) return redirect(res, '/receipt?error=No%20encrypted%20data%20received'); try { return redirect(res, `/receipt?id=${processCallback(encData)}`); } catch (error) { return redirect(res, `/receipt?error=${encodeURIComponent(error.message)}`); } }
    if (req.method === 'GET' && url.pathname === '/payment/return') return redirect(res, `/receipt${url.search}`);
    if (req.method === 'GET' && url.pathname === '/receipt') return serveFile(res, join(ROOT, 'public/index.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname.startsWith('/api/receipt/')) return sendJson(res, 200, receipts.get(url.pathname.split('/').pop()) || { error: 'Receipt not found' });
    res.writeHead(404); res.end('Not found');
  } catch (error) { sendJson(res, 500, { success: false, error: `Internal server error: ${error.message}` }); }
});
server.listen(PORT, '127.0.0.1', () => console.log(`NDPSI payment kit listening at http://localhost:${PORT}`));

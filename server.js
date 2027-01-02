const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Load local .env file if present (never overrides existing environment variables)
(function loadLocalEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (e) { }
})();

const PORT = process.env.PORT || 3000;
const isVercel = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const ORDERS_FILE = isVercel ? path.join('/tmp', 'orders.json') : path.join(__dirname, 'orders.json');
const CAPI_CONFIG_FILE = isVercel ? path.join('/tmp', 'capi_config.json') : path.join(__dirname, 'capi_config.json');

const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || '';
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_KEY || '').trim();

async function supabaseFetch(endpoint, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  const url = `${SUPABASE_URL}/rest/v1/${endpoint}`;
  const headers = Object.assign({
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  }, options.headers || {});

  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body,
    signal: AbortSignal.timeout(4000)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Supabase HTTP ${res.status}: ${errText.slice(0, 120)}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function mapOrderForSupabase(o) {
  return {
    id: String(o.id),
    order_id: o.order_id || null,
    razorpay_order_id: o.razorpay_order_id || null,
    name: o.name || 'Guest',
    email: o.email || '',
    phone: o.phone || '',
    amount: Number(o.amount) || 199,
    status: o.status || 'ABANDONED',
    contacted: Boolean(o.contacted),
    notes: o.notes || '',
    payment_id: o.payment_id || null,
    date: o.date || new Date().toISOString(),
    paid_at: o.paid_at || null,
    updated_at: new Date().toISOString()
  };
}

function createRazorpayOrder({ amountPaise, receipt, notes }) {
  return new Promise((resolve, reject) => {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
      return reject(new Error('RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is not configured in environment variables'));
    }
    const payload = JSON.stringify({
      amount: Number(amountPaise),
      currency: 'INR',
      receipt: receipt || `rcpt_${Date.now()}`,
      notes: notes || {}
    });

    const auth = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
    const req = https.request({
      hostname: 'api.razorpay.com',
      path: '/v1/orders',
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body || '{}');
          if (res.statusCode >= 200 && res.statusCode < 300 && json.id) {
            resolve(json);
          } else {
            const errMsg = (json.error && (json.error.description || json.error.reason)) || `Razorpay HTTP ${res.statusCode}`;
            reject(new Error(errMsg));
          }
        } catch (err) {
          reject(new Error(`Invalid Razorpay response (${res.statusCode})`));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('Razorpay order request timed out'));
    });
    req.write(payload);
    req.end();
  });
}

function fetchRazorpayOrderPayments(razorpayOrderId) {
  return new Promise((resolve) => {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET || !razorpayOrderId) {
      return resolve([]);
    }
    const auth = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
    const req = https.request({
      hostname: 'api.razorpay.com',
      path: `/v1/orders/${encodeURIComponent(razorpayOrderId)}/payments`,
      method: 'GET',
      headers: { Authorization: `Basic ${auth}` },
      timeout: 5000
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body || '{}');
          resolve(Array.isArray(json.items) ? json.items : []);
        } catch (e) {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.end();
  });
}

async function reconcileOrderWithRazorpay(order, req) {
  if (!order || order.status === 'PAID') return { changed: false, order };
  const rzpOrderId = order.razorpay_order_id || (String(order.order_id || '').startsWith('order_') ? order.order_id : '');
  if (!rzpOrderId) return { changed: false, order };

  const payments = await fetchRazorpayOrderPayments(rzpOrderId);
  const captured = payments.find(p => p && (p.status === 'captured' || p.captured === true));
  if (!captured) return { changed: false, order };

  order.status = 'PAID';
  order.payment_id = captured.id;
  order.paid_at = order.paid_at || (captured.created_at ? new Date(captured.created_at * 1000).toISOString() : new Date().toISOString());
  order.updated_at = new Date().toISOString();

  if (SUPABASE_URL && SUPABASE_KEY) {
    try {
      await supabaseFetch(`orders?id=eq.${encodeURIComponent(order.id)}`, {
        method: 'PATCH',
        headers: { 'Prefer': 'return=minimal' },
        body: JSON.stringify(mapOrderForSupabase(order))
      });
    } catch (e) {
      console.warn('Supabase reconcile update note:', e.message);
    }
  }

  const capiRes = await sendMetaCapiEvent('Purchase', `ev_pur_${captured.id}`, {
    name: order.name,
    email: order.email,
    phone: order.phone,
    amount: order.amount
  }, req).catch(err => ({ success: false, error: err.message }));

  return { changed: true, order, payment: captured, capi: capiRes };
}

function readCapiConfig() {
  const envDefaults = {
    pixel_id: process.env.FB_PIXEL_ID || '',
    access_token: process.env.FB_ACCESS_TOKEN || '',
    test_code: process.env.FB_TEST_CODE || '',
    kv_url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '',
    kv_token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || ''
  };
  try {
    let fileCfg = {};
    if (fs.existsSync(CAPI_CONFIG_FILE)) {
      fileCfg = JSON.parse(fs.readFileSync(CAPI_CONFIG_FILE, 'utf8') || '{}');
    } else {
      const seedFile = path.join(__dirname, 'capi_config.json');
      if (fs.existsSync(seedFile)) {
        fileCfg = JSON.parse(fs.readFileSync(seedFile, 'utf8') || '{}');
      }
    }
    return {
      pixel_id: envDefaults.pixel_id || fileCfg.pixel_id || '',
      access_token: envDefaults.access_token || fileCfg.access_token || '',
      test_code: envDefaults.test_code || fileCfg.test_code || '',
      kv_url: envDefaults.kv_url || fileCfg.kv_url || '',
      kv_token: envDefaults.kv_token || fileCfg.kv_token || ''
    };
  } catch (e) {
    return envDefaults;
  }
}

function saveCapiConfig(cfg) {
  try {
    fs.writeFileSync(CAPI_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving capi config:', e.message);
  }
}

function getKvCredentials() {
  const cfg = readCapiConfig();
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || cfg.kv_url || '';
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || cfg.kv_token || '';
  return { url: url.trim().replace(/\/$/, ''), token: token.trim() };
}

function hashSha256(str) {
  if (!str) return null;
  return crypto.createHash('sha256').update(String(str).trim().toLowerCase()).digest('hex');
}

function getEventSourceUrl(req) {
  if (req && req.headers) {
    if (req.headers.referer) return req.headers.referer;
    if (req.headers.origin) return req.headers.origin;
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (host) return `${proto}://${host}`;
  }
  return 'https://dropshippingcourse-beige.vercel.app';
}

function sendMetaCapiEvent(eventName, eventId, { name, email, phone, amount, currency, test_code }, req) {
  return new Promise((resolve) => {
    const config = readCapiConfig();
    const pixelId = config.pixel_id || '4879107795666392';
    const accessToken = config.access_token || process.env.FB_ACCESS_TOKEN || '';

    if (!accessToken) {
      console.log(`[Meta CAPI] Skipping ${eventName} (${eventId}): No access token provided yet.`);
      resolve({ skipped: true, reason: 'Access token not configured' });
      return;
    }

    try {
      const userData = {};

      if (email && email.includes('@')) {
        userData.em = [hashSha256(email)];
      }

      if (phone) {
        let cleanPhone = String(phone).replace(/[^0-9]/g, '');
        if (cleanPhone.length === 10) cleanPhone = '91' + cleanPhone;
        userData.ph = [hashSha256(cleanPhone)];
      }

      if (name) {
        const firstName = name.trim().split(' ')[0].toLowerCase();
        userData.fn = [hashSha256(firstName)];
      }

      if (req && req.headers) {
        const rawIp = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress);
        if (rawIp) {
          userData.client_ip_address = String(rawIp).split(',')[0].trim();
        }
        if (req.headers['user-agent']) {
          userData.client_user_agent = req.headers['user-agent'];
        }
      }

      const eventItem = {
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: eventId || `ev_${Date.now()}`,
        event_source_url: getEventSourceUrl(req),
        action_source: 'website',
        user_data: userData,
        custom_data: {
          currency: currency || 'INR',
          value: Number(amount) || 199.00,
          content_name: 'International Dropshipping Blueprint (PDF + 5 Bonuses)',
          content_type: 'product'
        }
      };

      const payload = {
        data: [eventItem]
      };

      const testCode = test_code || config.test_code;
      if (testCode) {
        payload.test_event_code = testCode;
      }

      const payloadString = JSON.stringify(payload);
      const postReq = https.request(`https://graph.facebook.com/v19.0/${pixelId}/events?access_token=${accessToken}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadString)
        },
        timeout: 3500
      }, (postRes) => {
        let resBody = '';
        postRes.on('data', chunk => (resBody += chunk));
        postRes.on('end', () => {
          try {
            const parsed = JSON.parse(resBody);
            console.log(`[Meta CAPI ${eventName}] Status ${postRes.statusCode}:`, resBody);
            resolve({ success: postRes.statusCode === 200, statusCode: postRes.statusCode, data: parsed });
          } catch (e) {
            resolve({ success: postRes.statusCode === 200, statusCode: postRes.statusCode, raw: resBody });
          }
        });
      });

      postReq.on('error', (err) => {
        console.error(`[Meta CAPI ${eventName}] Error:`, err.message);
        resolve({ success: false, error: err.message });
      });

      postReq.on('timeout', () => {
        postReq.destroy();
        resolve({ success: false, error: 'Timeout' });
      });

      postReq.write(payloadString);
      postReq.end();
    } catch (e) {
      console.error(`[Meta CAPI] Exception:`, e.message);
      resolve({ success: false, error: e.message });
    }
  });
}

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf'
};

async function readOrders() {
  // 1. Try reading from Supabase if configured
  if (SUPABASE_URL && SUPABASE_KEY) {
    try {
      const rows = await supabaseFetch('orders?select=*&order=date.desc');
      if (Array.isArray(rows)) {
        return rows;
      }
    } catch (e) {
      console.warn('Supabase read note:', e.message);
    }
  }

  const { url: kvUrl, token: kvToken } = getKvCredentials();

  // 2. Try reading from Upstash Redis / Vercel KV if configured
  if (kvUrl && kvToken) {
    try {
      const getRes = await fetch(`${kvUrl}/get/dropship_orders`, {
        headers: { 'Authorization': `Bearer ${kvToken}` },
        signal: AbortSignal.timeout(3000)
      });
      if (getRes.ok) {
        const kvData = await getRes.json();
        if (kvData && kvData.result) {
          const parsed = JSON.parse(kvData.result);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return parsed;
          }
        }
      }
    } catch (e) {
      console.warn('KV read note:', e.message);
    }
  }

  // 2. Read from local filesystem
  try {
    if (!fs.existsSync(ORDERS_FILE)) {
      const seedFile = path.join(__dirname, 'orders.json');
      if (isVercel && fs.existsSync(seedFile)) {
        try {
          const content = fs.readFileSync(seedFile, 'utf8');
          fs.writeFileSync(ORDERS_FILE, content, 'utf8');
          return JSON.parse(content);
        } catch (e) { }
      }
      try {
        fs.writeFileSync(ORDERS_FILE, JSON.stringify([]));
      } catch (e) { }
    }
    const data = fs.readFileSync(ORDERS_FILE, 'utf8');
    return JSON.parse(data || '[]');
  } catch (e) {
    return [];
  }
}

async function saveOrders(orders, options = {}) {
  // 1. Save locally to file
  try {
    fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving orders locally:', e.message);
  }

  // 2. Sync to Supabase if configured (unless caller performed an atomic row operation)
  if (!options.skipSupabase && SUPABASE_URL && SUPABASE_KEY && Array.isArray(orders) && orders.length > 0) {
    try {
      await supabaseFetch('orders', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(orders.map(mapOrderForSupabase))
      });
    } catch (e) {
      console.warn('Supabase save note:', e.message);
    }
  }

  // 3. Sync to Upstash Redis / Vercel KV if configured
  const { url: kvUrl, token: kvToken } = getKvCredentials();
  if (kvUrl && kvToken) {
    try {
      await fetch(`${kvUrl}/set/dropship_orders`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${kvToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(orders),
        signal: AbortSignal.timeout(3000)
      });
    } catch (e) {
      console.warn('KV save note:', e.message);
    }
  }
}

function parseBody(req) {
  return new Promise((resolve) => {
    if (req.body) {
      if (typeof req.body === 'object') return resolve(req.body);
      if (typeof req.body === 'string') {
        try {
          return resolve(JSON.parse(req.body));
        } catch (e) {
          return resolve({});
        }
      }
    }
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
  });
}

function getSanitizedPath(req) {
  if (req.endpoint) return req.endpoint;

  try {
    const parsed = new URL(req.url || '/', 'http://localhost');
    const rewrittenPath = parsed.searchParams.get('__path');
    if (rewrittenPath) {
      let rw = String(rewrittenPath).split('?')[0].trim().replace(/\/+/g, '/');
      if (rw.length > 1 && rw.endsWith('/')) rw = rw.slice(0, -1);
      return rw;
    }
  } catch (e) { }

  const candidate = req.url ||
    req.headers['x-invoke-path'] ||
    req.headers['x-matched-path'] ||
    '/';

  let clean = String(candidate).split('?')[0].trim();
  clean = clean.replace(/\/+/g, '/');

  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.slice(0, -1);
  }

  if (clean.endsWith('.js')) {
    clean = clean.slice(0, -3);
  }

  return clean;
}

function isAuthorized(req) {
  if (!ADMIN_PASSCODE) return false;
  const authHeader = req.headers['x-admin-passcode'] || '';
  const searchParams = new URL(req.url, 'http://localhost').searchParams;
  const queryPass = searchParams.get('passcode') || '';
  return (authHeader === ADMIN_PASSCODE || queryPass === ADMIN_PASSCODE);
}

async function handleRequest(req, res) {
  // CORS Headers for multi-domain support
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Passcode, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqPath = getSanitizedPath(req);

  // Health Check & Diagnostic API
  if (reqPath === '/api/admin/health' || reqPath.endsWith('/admin/health')) {
    const orders = await readOrders();
    const { url: kvUrl } = getKvCredentials();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      status: 'healthy',
      environment: isVercel ? 'Vercel Serverless' : 'Local Node.js',
      detectedHost: req.headers.host || 'unknown',
      hasSupabase: Boolean(SUPABASE_URL && SUPABASE_KEY),
      hasCloudKv: Boolean(kvUrl),
      orderCount: orders.length,
      timestamp: new Date().toISOString()
    }));
    return;
  }

  // API 1B: Create Razorpay Order
  if ((reqPath === '/api/order/checkout' || reqPath.endsWith('/order/checkout')) && req.method === 'POST') {
    const data = await parseBody(req);
    const orders = await readOrders();
    const amountInr = Number(data.amount) > 0 ? Number(data.amount) : 199;
    const amountPaise = Math.round(amountInr * 100);
    const customerName = (data.name || data.customerName || '').trim() || 'Guest';
    const localOrderId = `ord_${Date.now()}`;

    try {
      const rzpOrder = await createRazorpayOrder({
        amountPaise,
        receipt: localOrderId,
        notes: {
          customerName,
          email: (data.email || '').trim(),
          phone: (data.phone || '').trim()
        }
      });

      const newOrder = {
        id: localOrderId,
        order_id: rzpOrder.id,
        razorpay_order_id: rzpOrder.id,
        name: customerName,
        email: (data.email || '').trim(),
        phone: (data.phone || '').trim(),
        amount: amountInr,
        status: 'ABANDONED',
        contacted: false,
        payment_id: null,
        date: new Date().toISOString()
      };

      orders.unshift(newOrder);
      if (SUPABASE_URL && SUPABASE_KEY) {
        try {
          await supabaseFetch('orders', {
            method: 'POST',
            headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify([mapOrderForSupabase(newOrder)])
          });
        } catch (e) {
          console.warn('Supabase checkout insert note:', e.message);
        }
      }
      await saveOrders(orders, { skipSupabase: true });

      await sendMetaCapiEvent('InitiateCheckout', data.eventId, {
        name: newOrder.name,
        email: newOrder.email,
        phone: newOrder.phone,
        amount: newOrder.amount,
        test_code: data.test_code
      }, req).catch(err => console.warn('CAPI InitiateCheckout note:', err.message));

      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        success: true,
        orderId: newOrder.id,
        razorpayOrderId: rzpOrder.id,
        keyId: RAZORPAY_KEY_ID,
        amount: rzpOrder.amount,
        currency: rzpOrder.currency || 'INR'
      }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // API 1B-2: Check & Reconcile Razorpay Order Status (handles mobile UPI Intent / In-App Browser return)
  if ((reqPath === '/api/order/status' || reqPath.endsWith('/order/status')) && req.method === 'GET') {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const orderId = (reqUrl.searchParams.get('orderId') || '').trim();
    const razorpayOrderId = (reqUrl.searchParams.get('razorpayOrderId') || '').trim();

    if (!orderId && !razorpayOrderId) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ success: false, error: 'Missing orderId or razorpayOrderId' }));
      return;
    }

    const orders = await readOrders();
    const matched = orders.find(o =>
      (orderId && o.id === orderId) ||
      (razorpayOrderId && (o.razorpay_order_id === razorpayOrderId || o.order_id === razorpayOrderId))
    );

    if (!matched) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ success: false, paid: false, error: 'Order not found' }));
      return;
    }

    if (matched.status !== 'PAID') {
      const rec = await reconcileOrderWithRazorpay(matched, req);
      if (rec.changed) {
        await saveOrders(orders, { skipSupabase: true });
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      success: true,
      paid: matched.status === 'PAID',
      status: matched.status,
      orderId: matched.id,
      razorpayOrderId: matched.razorpay_order_id || matched.order_id,
      paymentId: matched.payment_id || null,
      amount: matched.amount,
      name: matched.name
    }));
    return;
  }

  // API 1B-3: Razorpay Webhook (payment.captured / order.paid)
  if ((reqPath === '/api/order/webhook' || reqPath.endsWith('/order/webhook')) && req.method === 'POST') {
    const data = await parseBody(req);
    const event = data && data.event;
    const paymentEntity = data && data.payload && data.payload.payment && data.payload.payment.entity;
    const orderEntity = data && data.payload && data.payload.order && data.payload.order.entity;

    if (event === 'payment.captured' || event === 'order.paid') {
      const rzpOrderId = (paymentEntity && paymentEntity.order_id) || (orderEntity && orderEntity.id) || '';
      const paymentId = (paymentEntity && paymentEntity.id) || `pay_${Date.now()}`;
      if (rzpOrderId) {
        const orders = await readOrders();
        let matched = orders.find(o => o.razorpay_order_id === rzpOrderId || o.order_id === rzpOrderId);
        const wasAlreadyPaid = matched && matched.status === 'PAID';
        if (matched && !wasAlreadyPaid) {
          matched.status = 'PAID';
          matched.payment_id = paymentId;
          matched.paid_at = matched.paid_at || new Date().toISOString();
          matched.updated_at = new Date().toISOString();
          if (SUPABASE_URL && SUPABASE_KEY) {
            try {
              await supabaseFetch(`orders?id=eq.${encodeURIComponent(matched.id)}`, {
                method: 'PATCH',
                headers: { 'Prefer': 'return=minimal' },
                body: JSON.stringify(mapOrderForSupabase(matched))
              });
            } catch (e) {}
          }
          await saveOrders(orders, { skipSupabase: true });
          await sendMetaCapiEvent('Purchase', `ev_pur_${paymentId}`, {
            name: matched.name,
            email: matched.email,
            phone: matched.phone,
            amount: matched.amount
          }, req).catch(err => console.warn('CAPI Webhook Purchase note:', err.message));
        }
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ received: true }));
    return;
  }

  // API 1C: Verify Razorpay Payment Signature & Mark Order PAID
  if ((reqPath === '/api/order/verify' || reqPath.endsWith('/order/verify')) && req.method === 'POST') {
    const data = await parseBody(req);
    const {
      orderId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      eventId,
      test_code
    } = data;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, verified: false, error: 'Missing Razorpay verification fields' }));
      return;
    }

    if (!RAZORPAY_KEY_SECRET) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, verified: false, error: 'RAZORPAY_KEY_SECRET is not configured' }));
      return;
    }

    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, verified: false, error: 'Invalid Razorpay payment signature' }));
      return;
    }

    const orders = await readOrders();
    let matched = orders.find(o =>
      (orderId && o.id === orderId) ||
      o.razorpay_order_id === razorpay_order_id ||
      o.order_id === razorpay_order_id
    );

    const wasAlreadyPaid = matched && matched.status === 'PAID';

    if (matched) {
      matched.status = 'PAID';
      matched.payment_id = razorpay_payment_id;
      matched.paid_at = matched.paid_at || new Date().toISOString();
      matched.updated_at = new Date().toISOString();
    } else {
      matched = {
        id: orderId || `ord_${Date.now()}`,
        order_id: razorpay_order_id,
        razorpay_order_id,
        name: data.name || 'Customer',
        email: data.email || '',
        phone: data.phone || '',
        amount: Number(data.amount) || 199,
        status: 'PAID',
        contacted: false,
        payment_id: razorpay_payment_id,
        date: new Date().toISOString(),
        paid_at: new Date().toISOString()
      };
      orders.unshift(matched);
    }

    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        await supabaseFetch('orders', {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify([mapOrderForSupabase(matched)])
        });
      } catch (e) {
        console.warn('Supabase verify upsert note:', e.message);
      }
    }
    await saveOrders(orders, { skipSupabase: true });

    let capiResult = null;
    if (!wasAlreadyPaid) {
      capiResult = await sendMetaCapiEvent('Purchase', eventId || `ev_pur_${razorpay_payment_id}`, {
        name: matched.name,
        email: matched.email,
        phone: matched.phone,
        amount: matched.amount,
        test_code
      }, req).catch(err => ({ success: false, error: err.message }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      success: true,
      verified: true,
      paymentId: razorpay_payment_id,
      amount: matched.amount,
      capiSent: Boolean(capiResult && capiResult.success)
    }));
    return;
  }

  // API 1: Initiate Order / Record Abandoned Lead & Trigger CAPI InitiateCheckout
  if ((reqPath === '/api/order/initiate' || reqPath.endsWith('/order/initiate')) && req.method === 'POST') {
    const data = await parseBody(req);
    const orders = await readOrders();

    const newOrder = {
      id: `ord_${Date.now()}`,
      order_id: `lead_${(data.phone || '').replace(/\D/g, '') || Date.now()}`,
      name: (data.name || '').trim() || 'Guest',
      email: (data.email || '').trim(),
      phone: (data.phone || '').trim(),
      amount: data.amount ? Number(data.amount) : 199,
      status: 'ABANDONED', // Starts as Abandoned until payment completes
      contacted: false,
      payment_id: null,
      date: new Date().toISOString()
    };

    orders.unshift(newOrder);
    await saveOrders(orders);

    // Trigger Meta Conversions API (CAPI) InitiateCheckout
    sendMetaCapiEvent('InitiateCheckout', data.eventId, {
      name: newOrder.name,
      email: newOrder.email,
      phone: newOrder.phone,
      amount: newOrder.amount || 199.00,
      test_code: data.test_code
    }, req).catch(err => console.warn('CAPI InitiateCheckout note:', err.message));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, orderId: newOrder.id }));
    return;
  }

  // API 2: Mark Order as Paid & Trigger CAPI Purchase
  if ((reqPath === '/api/order/complete' || reqPath.endsWith('/order/complete')) && req.method === 'POST') {
    const data = await parseBody(req);
    const orders = await readOrders();

    let updated = false;
    for (let ord of orders) {
      if ((data.orderId && ord.id === data.orderId) || (data.email && ord.email && ord.email.toLowerCase() === data.email.toLowerCase())) {
        ord.status = 'PAID';
        ord.payment_id = data.payment_id || `pay_${Date.now()}`;
        ord.paid_at = new Date().toISOString();
        if (data.amount) ord.amount = Number(data.amount);
        updated = true;
        break;
      }
    }

    if (!updated) {
      orders.unshift({
        id: `ord_${Date.now()}`,
        order_id: `lead_${Date.now()}`,
        name: data.name || 'Customer',
        email: data.email || '',
        phone: data.phone || '',
        amount: data.amount ? Number(data.amount) : 199,
        status: 'PAID',
        contacted: false,
        payment_id: data.payment_id || `pay_${Date.now()}`,
        date: new Date().toISOString(),
        paid_at: new Date().toISOString()
      });
    }

    await saveOrders(orders);

    // Trigger Meta Conversions API (CAPI) Purchase
    sendMetaCapiEvent('Purchase', data.eventId, {
      name: data.name,
      email: data.email,
      phone: data.phone,
      amount: data.amount ? Number(data.amount) : 199.00,
      test_code: data.test_code
    }, req).catch(err => console.warn('CAPI Purchase note:', err.message));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }

  // API 3: Get All Orders for Admin Dashboard
  if ((reqPath === '/api/admin/orders' || reqPath.endsWith('/admin/orders')) && req.method === 'GET') {
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized: Invalid Passcode' }));
      return;
    }

    const orders = await readOrders();

    // Auto-reconcile any recent ABANDONED orders against Razorpay (catches mobile UPI Intent payments)
    const cutoffMs = Date.now() - 48 * 60 * 60 * 1000;
    const toReconcile = orders
      .filter(o => o.status !== 'PAID' && (o.razorpay_order_id || String(o.order_id || '').startsWith('order_')) && new Date(o.date).getTime() >= cutoffMs)
      .slice(0, 10);

    if (toReconcile.length > 0) {
      const results = await Promise.all(toReconcile.map(o => reconcileOrderWithRazorpay(o, req)));
      if (results.some(r => r.changed)) {
        await saveOrders(orders, { skipSupabase: true });
      }
    }

    const paidOrders = orders.filter(o => o.status === 'PAID');
    const abandonedOrders = orders.filter(o => o.status === 'ABANDONED');
    const contactedOrders = orders.filter(o => o.contacted === true || o.status === 'CONTACTED');
    const totalRevenue = paidOrders.reduce((sum, o) => sum + (Number(o.amount) || 199), 0);

    // Calculate Today's Stats
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const todayOrders = orders.filter(o => new Date(o.date).getTime() >= startOfToday);
    const todayPaid = todayOrders.filter(o => o.status === 'PAID');
    const todayRevenue = todayPaid.reduce((sum, o) => sum + (Number(o.amount) || 199), 0);

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    res.end(JSON.stringify({
      success: true,
      stats: {
        totalOrders: orders.length,
        paidCount: paidOrders.length,
        abandonedCount: abandonedOrders.length,
        contactedCount: contactedOrders.length,
        totalRevenue: totalRevenue,
        recoverableRevenue: abandonedOrders.reduce((sum, o) => sum + (Number(o.amount) || 199), 0),
        conversionRate: orders.length > 0 ? ((paidOrders.length / orders.length) * 100).toFixed(1) : 0,
        todayCount: todayOrders.length,
        todayPaidCount: todayPaid.length,
        todayRevenue: todayRevenue
      },
      orders: orders
    }));
    return;
  }

  // API 4: Update Order (Status, Contacted tag, etc.)
  if ((reqPath === '/api/admin/orders/update' || reqPath.endsWith('/admin/orders/update')) && req.method === 'POST') {
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
      return;
    }

    const data = await parseBody(req);
    const orders = await readOrders();
    const target = orders.find(o => o.id === data.id);

    if (!target) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Order not found' }));
      return;
    }

    if (data.status) target.status = data.status;
    if (typeof data.contacted === 'boolean') target.contacted = data.contacted;
    if (typeof data.notes === 'string') target.notes = data.notes;
    if (data.name) target.name = data.name;
    if (data.phone) target.phone = data.phone;
    if (data.email) target.email = data.email;
    if (data.payment_id) target.payment_id = data.payment_id;
    target.updated_at = new Date().toISOString();

    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        await supabaseFetch(`orders?id=eq.${encodeURIComponent(data.id)}`, {
          method: 'PATCH',
          headers: { 'Prefer': 'return=minimal' },
          body: JSON.stringify(mapOrderForSupabase(target))
        });
      } catch (e) {
        console.warn('Supabase update note:', e.message);
      }
    }

    await saveOrders(orders, { skipSupabase: true });

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ success: true, order: target }));
    return;
  }

  // API 5: Create Order Manually
  if ((reqPath === '/api/admin/orders/create' || reqPath.endsWith('/admin/orders/create')) && req.method === 'POST') {
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
      return;
    }

    const data = await parseBody(req);
    const orders = await readOrders();

    const manualOrder = {
      id: `ord_${Date.now()}`,
      order_id: `manual_${Date.now()}`,
      name: (data.name || 'Manual Customer').trim(),
      email: (data.email || '').trim(),
      phone: (data.phone || '').trim(),
      amount: Number(data.amount) || 199,
      status: data.status || 'PAID',
      contacted: Boolean(data.contacted),
      notes: (data.notes || '').trim(),
      payment_id: data.payment_id || `manual_pay_${Date.now()}`,
      date: new Date().toISOString()
    };

    orders.unshift(manualOrder);
    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        await supabaseFetch('orders', {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify([mapOrderForSupabase(manualOrder)])
        });
      } catch (e) {
        console.warn('Supabase create note:', e.message);
      }
    }
    await saveOrders(orders, { skipSupabase: true });

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ success: true, order: manualOrder }));
    return;
  }

  // API 6: Delete Order
  if ((reqPath === '/api/admin/orders/delete' || reqPath.endsWith('/admin/orders/delete')) && req.method === 'POST') {
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
      return;
    }

    const data = await parseBody(req);
    const targetId = String(data.id || '').trim();
    if (!targetId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Missing order id' }));
      return;
    }

    if (SUPABASE_URL && SUPABASE_KEY) {
      try {
        const enc = encodeURIComponent(targetId);
        await supabaseFetch(`orders?or=(id.eq.${enc},order_id.eq.${enc})`, {
          method: 'DELETE',
          headers: { 'Prefer': 'return=representation' }
        });
      } catch (e) {
        console.error('Supabase delete error:', e.message);
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ success: false, error: 'Database delete failed: ' + e.message }));
        return;
      }
    }

    let orders = await readOrders();
    const initialLen = orders.length;
    orders = orders.filter(o => String(o.id) !== targetId && String(o.order_id || '') !== targetId);

    if (orders.length === initialLen && !(SUPABASE_URL && SUPABASE_KEY)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Order not found' }));
      return;
    }

    await saveOrders(orders, { skipSupabase: true });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ success: true, message: 'Order deleted' }));
    return;
  }

  // API 7: Bulk Sync / Restore Orders
  if ((reqPath === '/api/admin/orders/sync' || reqPath.endsWith('/admin/orders/sync')) && req.method === 'POST') {
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
      return;
    }

    const data = await parseBody(req);
    const newItems = Array.isArray(data.orders) ? data.orders : [];
    let currentOrders = await readOrders();
    const map = new Map();

    for (let ord of currentOrders) {
      if (ord.id) map.set(ord.id, ord);
    }

    for (let ord of newItems) {
      if (ord.id) {
        map.set(ord.id, Object.assign({}, map.get(ord.id) || {}, ord));
      }
    }

    const merged = Array.from(map.values()).sort((a, b) => new Date(b.date) - new Date(a.date));
    await saveOrders(merged);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, count: merged.length }));
    return;
  }

  // API 8: Get & Update Meta CAPI Settings & KV settings
  if (reqPath === '/api/admin/capi-settings' || reqPath.endsWith('/admin/capi-settings')) {
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
      return;
    }

    if (req.method === 'GET') {
      const cfg = readCapiConfig();
      const { url: kvUrl } = getKvCredentials();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        pixel_id: cfg.pixel_id || '4879107795666392',
        has_token: Boolean(cfg.access_token),
        test_code: cfg.test_code || '',
        kv_url: kvUrl || '',
        has_kv_token: Boolean(cfg.kv_token || process.env.KV_REST_API_TOKEN)
      }));
      return;
    }

    if (req.method === 'POST') {
      const data = await parseBody(req);
      const cfg = readCapiConfig();
      if (data.pixel_id) cfg.pixel_id = data.pixel_id.trim();
      if (data.access_token !== undefined) cfg.access_token = data.access_token.trim();
      if (data.test_code !== undefined) cfg.test_code = data.test_code.trim();
      if (data.kv_url !== undefined) cfg.kv_url = data.kv_url.trim();
      if (data.kv_token !== undefined) cfg.kv_token = data.kv_token.trim();
      saveCapiConfig(cfg);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: 'Settings saved successfully' }));
      return;
    }
  }

  // API 9: Send Test Event to Meta Conversions API
  if ((reqPath === '/api/admin/capi-test' || reqPath.endsWith('/admin/capi-test')) && req.method === 'POST') {
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
      return;
    }

    const data = await parseBody(req);
    const eventName = data.event_name || 'Purchase';

    const testRes = await sendMetaCapiEvent(eventName, `test_pur_${Date.now()}`, {
      name: 'Gurfateh Singh',
      email: 'fatehxgames12@gmail.com',
      phone: '9876543210',
      amount: 199.00
    }, req);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(testRes));
    return;
  }

  // If request begins with /api/ and wasn't handled, return clean 404 JSON
  if (reqPath.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Endpoint not found: ${reqPath}` }));
    return;
  }

  // If on Vercel CDN, static files are handled by Vercel edge
  if (isVercel) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('404 Not Found');
    return;
  }

  // Static File Serving & Admin Route (Local Server)
  let targetPath = reqPath;
  if (targetPath === '/' || targetPath === '') {
    targetPath = '/index.html';
  } else if (targetPath === '/admin' || targetPath === '/admin/' || targetPath === '/dashboard') {
    targetPath = '/admin.html';
  }

  const filePath = path.join(__dirname, targetPath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
      } else {
        res.writeHead(500);
        res.end('500 Server Error: ' + err.code);
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    }
  });
}

const server = http.createServer(handleRequest);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Landing Page Server running at http://localhost:${PORT}`);
    console.log(`Admin Panel available at http://localhost:${PORT}/admin`);
  });
}

module.exports = handleRequest;

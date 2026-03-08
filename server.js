/**
 * ShipSync Pro - Shopify Shipping Extension
 * Backend: Node.js + Express
 * Integrates: Shopify Orders API + Yalidine Shipping API
 * Author: ShipSync Pro
 */

const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const cors = require('cors');
require('dotenv').config();

const app = express();

// ─── Middleware ──────────────────────────────────────────────────────────────
app.use(cors({ origin: process.env.SHOPIFY_APP_URL }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Config ──────────────────────────────────────────────────────────────────
const CONFIG = {
  shopify: {
    apiKey:       process.env.SHOPIFY_API_KEY,
    apiSecret:    process.env.SHOPIFY_API_SECRET,
    accessToken:  process.env.SHOPIFY_ACCESS_TOKEN,
    shopDomain:   process.env.SHOPIFY_SHOP_DOMAIN, // e.g. mystore.myshopify.com
  },
  yalidine: {
    baseUrl:   'https://api.yalidine.app/v1',
    apiToken:  process.env.YALIDINE_API_TOKEN,
    apiId:     process.env.YALIDINE_API_ID,
  }
};

// ─── Shopify API Helper ───────────────────────────────────────────────────────
const shopifyAPI = axios.create({
  baseURL: `https://${CONFIG.shopify.shopDomain}/admin/api/2024-01`,
  headers: {
    'X-Shopify-Access-Token': CONFIG.shopify.accessToken,
    'Content-Type': 'application/json',
  }
});

// ─── Yalidine API Helper ──────────────────────────────────────────────────────
const yalidineAPI = axios.create({
  baseURL: CONFIG.yalidine.baseUrl,
  headers: {
    'X-API-ID':    CONFIG.yalidine.apiId,
    'X-API-TOKEN': CONFIG.yalidine.apiToken,
    'Content-Type': 'application/json',
  }
});

// ─── Webhook Verification ─────────────────────────────────────────────────────
function verifyShopifyWebhook(req, res, next) {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  const body = JSON.stringify(req.body);
  const hash = crypto
    .createHmac('sha256', CONFIG.shopify.apiSecret)
    .update(body, 'utf8')
    .digest('base64');

  if (hash !== hmac) {
    return res.status(401).json({ error: 'Unauthorized webhook' });
  }
  next();
}

// ══════════════════════════════════════════════════════════════════════════════
// ROUTES
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/orders
 * Fetch recent Shopify orders with shipping status
 */
app.get('/api/orders', async (req, res) => {
  try {
    const { data } = await shopifyAPI.get('/orders.json?status=open&limit=50');
    const orders = data.orders;

    // Enrich with Yalidine tracking if parcel_id exists in order note_attributes
    const enriched = orders.map(order => {
      const parcelAttr = (order.note_attributes || []).find(a => a.name === 'yalidine_parcel_id');
      return {
        id:            order.id,
        order_number:  order.order_number,
        created_at:    order.created_at,
        customer: {
          name:    `${order.billing_address?.first_name || ''} ${order.billing_address?.last_name || ''}`.trim(),
          phone:   order.billing_address?.phone || order.phone,
          email:   order.email,
          address: order.billing_address?.address1,
          city:    order.billing_address?.city,
          wilaya:  order.billing_address?.province,
          zip:     order.billing_address?.zip,
        },
        total_price:     order.total_price,
        currency:        order.currency,
        financial_status: order.financial_status,
        fulfillment_status: order.fulfillment_status,
        line_items:      order.line_items?.map(i => ({ title: i.title, quantity: i.quantity, price: i.price })),
        yalidine_parcel_id: parcelAttr?.value || null,
        shipping_sent:   !!parcelAttr?.value,
      };
    });

    res.json({ success: true, orders: enriched });
  } catch (err) {
    console.error('Error fetching orders:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch orders', details: err.message });
  }
});

/**
 * GET /api/orders/:id
 * Get a single order detail
 */
app.get('/api/orders/:id', async (req, res) => {
  try {
    const { data } = await shopifyAPI.get(`/orders/${req.params.id}.json`);
    res.json({ success: true, order: data.order });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch order' });
  }
});

/**
 * POST /api/shipping/create
 * Create a Yalidine parcel from a Shopify order
 * Body: { order_id, wilaya_id, commune_id, has_stop_desk, stop_desk_id?, declared_value }
 */
app.post('/api/shipping/create', async (req, res) => {
  const { order_id, wilaya_id, commune_id, has_stop_desk, stop_desk_id, declared_value, note } = req.body;

  try {
    // 1. Fetch order from Shopify
    const { data: shopifyData } = await shopifyAPI.get(`/orders/${order_id}.json`);
    const order = shopifyData.order;

    const customerName = `${order.billing_address?.first_name || ''} ${order.billing_address?.last_name || ''}`.trim();
    const phone = order.billing_address?.phone || order.phone || '';

    // 2. Build Yalidine parcel payload
    const parcelPayload = {
      order_id:        String(order.order_number),
      firstname:       order.billing_address?.first_name || customerName.split(' ')[0],
      familyname:      order.billing_address?.last_name  || customerName.split(' ').slice(1).join(' '),
      contact_phone:   phone.replace(/\D/g, '').slice(-9), // 9-digit Algerian number
      address:         order.billing_address?.address1 || '',
      to_wilaya_id:    parseInt(wilaya_id),
      to_commune_id:   parseInt(commune_id),
      product_list:    order.line_items?.map(i => i.title).join(', ') || 'Commande',
      price:           parseFloat(declared_value || order.total_price),
      do_insurance:    0,
      declared_value:  parseFloat(declared_value || order.total_price),
      length:          20,
      width:           15,
      height:          10,
      weight:          0.5,
      has_stop_desk:   has_stop_desk ? 1 : 0,
      stop_desk_id:    has_stop_desk ? parseInt(stop_desk_id) : undefined,
      freeshipping:    0,
      is_fragile:      0,
      note:            note || `Commande Shopify #${order.order_number}`,
    };

    // 3. Create parcel on Yalidine
    const { data: yalidineData } = await yalidineAPI.post('/parcels/', parcelPayload);
    const parcel = yalidineData.data?.[0] || yalidineData;

    // 4. Save parcel ID back to Shopify order (note_attributes)
    const existingAttrs = order.note_attributes || [];
    const updatedAttrs = [
      ...existingAttrs.filter(a => a.name !== 'yalidine_parcel_id' && a.name !== 'yalidine_tracking'),
      { name: 'yalidine_parcel_id', value: String(parcel.id || parcel.parcel_id) },
      { name: 'yalidine_tracking',  value: parcel.tracking || '' },
    ];

    await shopifyAPI.put(`/orders/${order_id}.json`, {
      order: { id: order_id, note_attributes: updatedAttrs }
    });

    // 5. Add fulfillment note to Shopify
    try {
      await shopifyAPI.post(`/orders/${order_id}/fulfillments.json`, {
        fulfillment: {
          notify_customer:    true,
          tracking_company:   'Yalidine',
          tracking_number:    parcel.tracking || parcel.id,
          tracking_url:       `https://yalidine.app/track/${parcel.tracking || parcel.id}`,
          line_items_by_fulfillment_order: [],
        }
      });
    } catch (_) { /* fulfillment may already exist */ }

    res.json({
      success:    true,
      parcel_id:  parcel.id || parcel.parcel_id,
      tracking:   parcel.tracking,
      message:    `Parcel created successfully for Order #${order.order_number}`,
    });

  } catch (err) {
    console.error('Shipping create error:', err.response?.data || err.message);
    res.status(500).json({
      error:   'Failed to create shipping parcel',
      details: err.response?.data || err.message
    });
  }
});

/**
 * GET /api/shipping/label/:parcel_id
 * Download Yalidine shipping label PDF
 */
app.get('/api/shipping/label/:parcel_id', async (req, res) => {
  try {
    const { parcel_id } = req.params;

    const response = await yalidineAPI.get(`/parcels/label/?parcel_list=${parcel_id}`, {
      responseType: 'arraybuffer',
      headers: {
        'Accept': 'application/pdf',
        'X-API-ID':    CONFIG.yalidine.apiId,
        'X-API-TOKEN': CONFIG.yalidine.apiToken,
      }
    });

    res.set({
      'Content-Type':        'application/pdf',
      'Content-Disposition': `attachment; filename="label-${parcel_id}.pdf"`,
      'Content-Length':      response.data.length,
    });
    res.send(Buffer.from(response.data));

  } catch (err) {
    console.error('Label error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to generate label', details: err.message });
  }
});

/**
 * GET /api/shipping/track/:parcel_id
 * Get Yalidine parcel tracking status
 */
app.get('/api/shipping/track/:parcel_id', async (req, res) => {
  try {
    const { data } = await yalidineAPI.get(`/parcels/${req.params.parcel_id}/`);
    res.json({ success: true, parcel: data });
  } catch (err) {
    res.status(500).json({ error: 'Failed to track parcel' });
  }
});

/**
 * GET /api/wilayas
 * Get list of Algerian wilayas from Yalidine
 */
app.get('/api/wilayas', async (req, res) => {
  try {
    const { data } = await yalidineAPI.get('/wilayas/');
    res.json({ success: true, wilayas: data.data || data });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch wilayas' });
  }
});

/**
 * GET /api/communes/:wilaya_id
 * Get communes for a wilaya
 */
app.get('/api/communes/:wilaya_id', async (req, res) => {
  try {
    const { data } = await yalidineAPI.get(`/communes/?wilaya_id=${req.params.wilaya_id}`);
    res.json({ success: true, communes: data.data || data });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch communes' });
  }
});

/**
 * POST /webhooks/orders/create
 * Shopify webhook: auto-notify on new order (optional automation)
 */
app.post('/webhooks/orders/create', verifyShopifyWebhook, async (req, res) => {
  const order = req.body;
  console.log(`📦 New order received: #${order.order_number} from ${order.email}`);
  // You can add auto-create parcel logic here if desired
  res.status(200).send('OK');
});

/**
 * GET /health
 */
app.get('/health', (_, res) => res.json({ status: 'ok', service: 'ShipSync Pro' }));

// ─── Start Server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`🚀 ShipSync Pro backend running on port ${PORT}`);
});

module.exports = app;

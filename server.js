const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');

dotenv.config();

const app = express();
app.set('trust proxy', 1); // behind Nginx on the VPS
const PORT = process.env.PORT || 3060;

// ==================== TELEGRAM CONFIG ====================
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

async function sendTelegramNotification(message) {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
        console.log('⚠️ Telegram not configured. Skipping notification.');
        return;
    }
    try {
        if (bot) {
            await bot.sendMessage(TELEGRAM_CHAT_ID, message, { parse_mode: 'HTML', disable_web_page_preview: true });
        } else {
            await axios.post(
                `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
                {
                    chat_id: TELEGRAM_CHAT_ID,
                    text: message,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true
                },
                { timeout: 10000 }
            );
        }
        console.log('✅ Telegram notification sent');
    } catch (err) {
        console.error('❌ Telegram send failed:', err.message);
    }
}

// ==================== TELEGRAM BOT ====================
// One bot token can only be polled by ONE process. The VPS owns polling; set
// TELEGRAM_POLLING=false on a second copy (alerts still send over HTTPS).
const TELEGRAM_POLLING = String(process.env.TELEGRAM_POLLING || 'true').toLowerCase() !== 'false';
const bot = TELEGRAM_BOT_TOKEN ? new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: TELEGRAM_POLLING }) : null;

if (bot) {
    console.log(TELEGRAM_POLLING
        ? '[TELEGRAM] Bot polling started'
        : '[TELEGRAM] Polling disabled — notifications sent over HTTPS');

    bot.on('polling_error', (err) => {
        if (bot._yefPollingErrorLogged) return;
        bot._yefPollingErrorLogged = true;
        const hint = /409/.test(err.message)
            ? ' (another process is polling this token — set TELEGRAM_POLLING=false in one of them)'
            : '';
        console.error(`[TELEGRAM] polling_error: ${err.message}${hint}`);
    });

    bot.onText(/\/start/, (msg) => {
        bot.sendMessage(msg.chat.id,
            'Welcome to the YOUTH FUND Admin Bot!\n\n' +
            'Commands:\n' +
            '/admin — Daily totals by stage\n' +
            '/payments — Recent payments\n' +
            '/help — Show help'
        );
    });

    bot.onText(/\/help/, (msg) => {
        bot.sendMessage(msg.chat.id,
            'YOUTH FUND Bot Commands\n\n' +
            '/admin — Daily totals & statistics\n' +
            '/payments — Last 10 transactions\n' +
            '/help — Show this message\n\n' +
            'Payment notifications are sent automatically.'
        );
    });

    bot.onText(/\/admin/, (msg) => {
        const chatId = msg.chat.id;
        const today = getKenyaDateString();
        const buckets = { boost: { c: 0, t: 0 }, verify: { c: 0, t: 0 }, activate: { c: 0, t: 0 }, release: { c: 0, t: 0 }, alt: { c: 0, t: 0 } };
        let total = 0, count = 0;

        for (const tx of transactions.values()) {
            if (tx.status === 'success' && tx.paidAt) {
                if (getKenyaDateString(new Date(tx.paidAt)) !== today) continue;
                total += tx.amount;
                count++;
                const desc = (tx.description || '').toLowerCase();
                if (desc.includes('tier') || desc.includes('boost')) { buckets.boost.c++; buckets.boost.t += tx.amount; }
                else if (desc.includes('verification') || desc.includes('clearance')) { buckets.verify.c++; buckets.verify.t += tx.amount; }
                else if (desc.includes('activation') || desc.includes('registration')) { buckets.activate.c++; buckets.activate.t += tx.amount; }
                else if (desc.includes('release')) { buckets.release.c++; buckets.release.t += tx.amount; }
                else if (desc.includes('alternative') || desc.includes('reroute')) { buckets.alt.c++; buckets.alt.t += tx.amount; }
            }
        }

        const menu = `📊 <b>YOUTH FUND — Daily Totals</b>
📅 ${today}

━━━━━━━━━━━━━━━━━━━━

🟡 <b>Tier 3 Upgrade (Ksh 280)</b>
   Count: ${buckets.boost.c}  |  Total: Ksh ${buckets.boost.t.toLocaleString()}

🔴 <b>ID Clearance (Ksh 222)</b>
   Count: ${buckets.verify.c}  |  Total: Ksh ${buckets.verify.t.toLocaleString()}

🟢 <b>Number Registration (Ksh 349)</b>
   Count: ${buckets.activate.c}  |  Total: Ksh ${buckets.activate.t.toLocaleString()}

💸 <b>Batch Release (Ksh 699)</b>
   Count: ${buckets.release.c}  |  Total: Ksh ${buckets.release.t.toLocaleString()}

🔄 <b>Transfer Reroute (Ksh 999)</b>
   Count: ${buckets.alt.c}  |  Total: Ksh ${buckets.alt.t.toLocaleString()}

━━━━━━━━━━━━━━━━━━━━

📈 <b>Grand Total:</b> Ksh ${total.toLocaleString()}
👥 <b>Total Transactions:</b> ${count}

<i>Updated: ${new Date().toLocaleTimeString('en-KE', { timeZone: 'Africa/Nairobi' })}</i>`;

        bot.sendMessage(chatId, menu, { parse_mode: 'HTML' });
    });

    bot.onText(/\/payments/, (msg) => {
        const chatId = msg.chat.id;
        const recent = Array.from(transactions.values())
            .filter(tx => tx.status === 'success')
            .sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0))
            .slice(0, 10);

        if (recent.length === 0) {
            bot.sendMessage(chatId, 'No payments yet.');
            return;
        }

        let text = '💰 <b>Recent YOUTH FUND Payments</b>\n\n';
        recent.forEach((tx) => {
            const phone = tx.phone ? '0' + tx.phone.replace(/^254/, '') : 'N/A';
            text += `✅ <b>Ksh ${tx.amount.toLocaleString()}</b> — ${phone}\n`;
            text += `   ${tx.description || 'Youth Fund Payment'}\n`;
            text += `   ${tx.receipt ? 'Receipt: ' + tx.receipt + '\n' : ''}`;
            text += `   ${tx.paidAt ? new Date(tx.paidAt).toLocaleTimeString('en-KE', { timeZone: 'Africa/Nairobi' }) : 'N/A'}\n\n`;
        });
        bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
    });
}

// ==================== CORS CONFIG ====================
const ALLOWED_ORIGINS = [
    'https://youthfund.website',
    'https://www.youthfund.website',
    'https://youthfund.pages.dev',
    'https://api.youthfund.website',
    'http://localhost:3000',
    'http://localhost:3060',
    'http://localhost:5500',
    'http://127.0.0.1:5500'
];

const corsOptions = {
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
        console.warn('Blocked by CORS:', origin);
        return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
};

app.use(cors(corsOptions));
// Keep the raw body around so webhook signatures can be verified byte-for-byte
const captureRaw = (req, res, buf) => {
    if (buf && buf.length) req.rawBody = buf;
};
app.use(express.json({ verify: captureRaw }));
app.use(express.urlencoded({ extended: false, verify: captureRaw }));

// ==================== CONFIG ====================
// Lipa Haraka — settles directly to the YEF Till (channel from LIPA_CHANNEL_ID)
const LIPA_API_URL = process.env.LIPA_API_URL || 'https://lipaharakaapis.co.ke/api.php?action=api_stk';
const LIPA_API_KEY = process.env.LIPA_API_KEY || '';
const LIPA_CHANNEL_ID = process.env.LIPA_CHANNEL_ID || '173';      // Till 4595704
const LIPA_CALLBACK_URL = process.env.LIPA_CALLBACK_URL || 'https://api.youthfund.website/api/lipaharaka/webhook';
const LIPA_CALLBACK_SECRET = process.env.LIPA_CALLBACK_SECRET || ''; // optional HMAC signing key

// MegaPay — kept fully functional, selectable from /add.html
const MEGAPAY_API_URL = process.env.MEGAPAY_API_URL || 'https://megapay.co.ke/backend/v1/initiatestk';
const MEGAPAY_API_KEY = process.env.MEGAPAY_API_KEY || '';
const MEGAPAY_EMAIL = process.env.MEGAPAY_EMAIL || '';
const MEGAPAY_CALLBACK_URL = process.env.MEGAPAY_CALLBACK_URL || 'https://api.youthfund.website/api/megapay/webhook';

// ==================== ACTIVE PROVIDER (runtime toggle) ====================
// Only ONE provider takes new payments at a time. Both webhooks stay live, so
// payments already in flight on the other provider still settle correctly.
const PROVIDERS = ['lipaharaka', 'megapay'];
const PROVIDER_LABELS = { lipaharaka: 'Lipa Haraka', megapay: 'MegaPay' };
const SETTINGS_FILE = path.join(__dirname, 'settings.json');

let PAYMENT_PROVIDER = 'lipaharaka';

function loadSettings() {
    try {
        if (!fs.existsSync(SETTINGS_FILE)) return;
        const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
        if (saved && PROVIDERS.includes(saved.provider)) PAYMENT_PROVIDER = saved.provider;
        console.log(`⚙️ Active provider from settings.json: ${PAYMENT_PROVIDER}`);
    } catch (err) {
        console.error('⚠️ Could not read settings.json:', err.message);
    }
}

function saveSettings() {
    try {
        const tmp = SETTINGS_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({
            provider: PAYMENT_PROVIDER,
            updatedAt: new Date().toISOString()
        }, null, 2));
        fs.renameSync(tmp, SETTINGS_FILE);
    } catch (err) {
        console.error('⚠️ Could not write settings.json:', err.message);
    }
}

function providerConfigured(provider) {
    if (provider === 'megapay') return Boolean(MEGAPAY_API_KEY && MEGAPAY_EMAIL);
    return Boolean(LIPA_API_KEY);
}

function setActiveProvider(provider) {
    if (!PROVIDERS.includes(provider)) return false;
    if (!providerConfigured(provider)) return false;
    PAYMENT_PROVIDER = provider;
    saveSettings();
    console.log(`🔀 Active provider switched to ${PROVIDER_LABELS[provider]}`);
    sendTelegramNotification(
        `🔀 <b>PAYMENTS PROVIDER SWITCHED</b>\n\n` +
        `▶️ Now collecting via <b>${PROVIDER_LABELS[provider]}</b>\n` +
        `🕒 ${new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })}`
    );
    return true;
}

loadSettings();

// ==================== TRANSACTION STORE (disk-backed) ====================
const DATA_FILE = path.join(__dirname, 'transactions.json');
const CALLBACK_LOG = path.join(__dirname, 'callbacks.log');
const RETENTION_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const MAX_ENTRIES = 5000;

const transactions = new Map();

function loadTransactions() {
    try {
        if (!fs.existsSync(DATA_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        for (const tx of raw) {
            if (tx && tx.ref) transactions.set(tx.ref, tx);
        }
        console.log(`📂 Loaded ${transactions.size} transaction(s) from disk`);
    } catch (err) {
        console.error('⚠️ Could not load transactions.json:', err.message);
    }
}

let saveTimer = null;
function saveTransactions() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        try {
            const now = Date.now();
            const keep = Array.from(transactions.values())
                .filter(tx => now - (tx.createdAt || 0) <= RETENTION_MS)
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
                .slice(0, MAX_ENTRIES)
                .reverse();
            const tmp = DATA_FILE + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(keep, null, 2));
            fs.renameSync(tmp, DATA_FILE);
        } catch (err) {
            console.error('⚠️ Could not save transactions.json:', err.message);
        }
    }, 250);
}

function logCallback(payload, meta) {
    try {
        const line = JSON.stringify({ at: new Date().toISOString(), meta, payload }) + '\n';
        fs.appendFileSync(CALLBACK_LOG, line);
    } catch (err) {
        console.error('⚠️ Could not write callbacks.log:', err.message);
    }
}

loadTransactions();

// Clean up old transactions every hour
setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [ref, tx] of transactions) {
        if (now - tx.createdAt > RETENTION_MS) {
            transactions.delete(ref);
            changed = true;
        }
    }
    if (changed) saveTransactions();
}, 1000 * 60 * 60);

// ==================== HELPERS ====================
function normalizePhone(raw) {
    let p = String(raw || '').replace(/\D/g, '');
    if (p.startsWith('0')) p = '254' + p.slice(1);
    if (p.length === 9 && (p.startsWith('7') || p.startsWith('1'))) p = '254' + p;
    if (p.length === 10 && (p.startsWith('07') || p.startsWith('01'))) p = '254' + p.slice(1);
    if (!p.startsWith('254')) p = '254' + p;
    return p;
}

function phoneToLocal(raw) {
    const p = String(raw || '');
    return p.startsWith('254') ? '0' + p.slice(3) : p;
}

// Get Kenya date string (YYYY-MM-DD) for grouping
function getKenyaDateString(date = new Date()) {
    // Kenya is UTC+3
    const kenyaTime = new Date(date.getTime() + (3 * 60 * 60 * 1000));
    return kenyaTime.toISOString().split('T')[0];
}

// Calculate today's stats from successful transactions
function getTodayStats() {
    const today = getKenyaDateString();
    let total = 0;
    let count = 0;
    const payments = [];

    for (const [ref, tx] of transactions) {
        if (tx.status === 'success' && tx.paidAt) {
            const txDate = getKenyaDateString(new Date(tx.paidAt));
            if (txDate === today) {
                total += tx.amount;
                count++;
                payments.push({
                    ref: tx.ref,
                    amount: tx.amount,
                    phone: tx.phone,
                    receipt: tx.receipt || '-',
                    description: tx.description,
                    paidAt: new Date(tx.paidAt).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })
                });
            }
        }
    }

    payments.sort((a, b) => new Date(b.paidAt) - new Date(a.paidAt));

    return { total, count, payments, date: today };
}

// Find a transaction by our reference or by the provider's checkout id
function findTransaction(ref, checkoutRequestId, phone, amount) {
    if (ref && transactions.has(ref)) return transactions.get(ref);
    if (checkoutRequestId) {
        for (const tx of transactions.values()) {
            if (tx.checkoutRequestId && tx.checkoutRequestId === checkoutRequestId) return tx;
        }
    }
    // Fallback for the "provider was slow, we never saw the checkout id" case:
    // match the most recent pending transaction with the same phone + amount.
    if (phone && amount) {
        let best = null;
        for (const tx of transactions.values()) {
            if (tx.status !== 'pending') continue;
            if (tx.phone !== phone) continue;
            if (Math.abs(Number(tx.amount) - Number(amount)) > 0.001) continue;
            if (Date.now() - tx.createdAt > 15 * 60 * 1000) continue;
            if (!best || tx.createdAt > best.createdAt) best = tx;
        }
        if (best) return best;
    }
    return null;
}

function getTodayStatsSafe() {
    try { return getTodayStats(); } catch (err) {
        console.error('Stats error:', err.message);
        return { total: 0, count: 0, payments: [], date: getKenyaDateString() };
    }
}

// ==================== ROUTES ====================

// Health check
app.get('/api/health', (req, res) => {
    res.json({
        status: 'ok',
        brand: 'YOUTH FUND',
        provider: PAYMENT_PROVIDER,
        providers: PROVIDERS.reduce((acc, p) => {
            acc[p] = { configured: providerConfigured(p), active: p === PAYMENT_PROVIDER };
            return acc;
        }, {}),
        channel: LIPA_CHANNEL_ID,
        transactions: transactions.size,
        timestamp: new Date().toISOString()
    });
});

// ==========================================
// ADMIN DASHBOARD — HTML
// ==========================================
app.get('/admin', (req, res) => {
    const stats = getTodayStatsSafe();
    const allTimeTotal = Array.from(transactions.values())
        .filter(tx => tx.status === 'success')
        .reduce((sum, tx) => sum + tx.amount, 0);
    const allTimeCount = Array.from(transactions.values())
        .filter(tx => tx.status === 'success').length;

    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>YOUTH FUND — Admin</title>
    <link href="https://fonts.googleapis.com/css2?family=Albert+Sans:wght@400;500;600&family=Urbanist:wght@600;700;800&display=swap" rel="stylesheet">
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: 'Albert Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f2f4f9; color: #101828; padding: 24px; }
        .container { max-width: 940px; margin: 0 auto; }
        h1 { font-family: 'Urbanist', sans-serif; color: #0a1f44; font-size: 26px; margin-bottom: 4px; }
        .subtitle { color: #667085; font-size: 13px; margin-bottom: 24px; }
        .tag { display:inline-block; background:#0a1f44; color:#ffcf5c; font-weight:700; font-size:11px; border-radius:6px; padding:4px 8px; letter-spacing:.5px; }
        .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; margin-bottom: 24px; }
        .card { background: #fff; border: 1px solid #e4e7ec; border-radius: 16px; padding: 20px; }
        .card.dark { background: linear-gradient(135deg,#0a1f44,#14336e); border:none; }
        .card.dark .card-label { color: #a9b8d8; }
        .card.dark .card-value { color: #ffcf5c; }
        .card.dark .card-sub { color: #93a4c8; }
        .card-label { font-size: 11px; color: #667085; text-transform: uppercase; letter-spacing: .6px; margin-bottom: 8px; font-weight:700; }
        .card-value { font-family: 'Urbanist', sans-serif; font-size: 30px; font-weight: 800; color: #0a1f44; }
        .card-sub { font-size: 12px; color: #98a2b3; margin-top: 5px; }
        .table-wrap { background: #fff; border: 1px solid #e4e7ec; border-radius: 16px; overflow: hidden; }
        .table-header { background: #fafbff; padding: 16px 20px; font-size: 14px; font-weight: 700; border-bottom: 1px solid #e4e7ec; display: flex; justify-content: space-between; align-items: center; font-family:'Urbanist',sans-serif; }
        table { width: 100%; border-collapse: collapse; font-size: 13px; }
        th { text-align: left; padding: 12px 20px; color: #667085; font-weight: 600; border-bottom: 1px solid #e4e7ec; }
        td { padding: 12px 20px; border-bottom: 1px solid #f2f4f7; color: #344054; }
        tr:last-child td { border-bottom: none; }
        .amount { color: #0e9f6e; font-weight: 700; }
        .badge { display: inline-block; padding: 3px 9px; border-radius: 20px; font-size: 11px; background: #eef2ff; color: #3538cd; font-weight:600; }
        .empty { text-align: center; padding: 44px; color: #98a2b3; font-size: 14px; }
        .refresh { background: #ffcf5c; color: #0a1f44; border: none; padding: 8px 16px; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; font-family:'Albert Sans',sans-serif; }
        .refresh:hover { background: #f5b800; }
        .links a { color:#14336e; font-weight:600; text-decoration:none; }
        @media (max-width: 600px) { td, th { padding: 10px 12px; font-size: 12px; } .card-value { font-size: 24px; } }
    </style>
</head>
<body>
    <div class="container">
        <span class="tag">YOUTH FUND · YEF</span>
        <h1 style="margin-top:10px">Admin Dashboard</h1>
        <div class="subtitle">${new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })} (EAT) · Till ${LIPA_CHANNEL_ID} · Provider <b>${PROVIDER_LABELS[PAYMENT_PROVIDER]}</b> · <span class="links"><a href="/add.html">⚙️ Switch provider</a></span></div>

        <div class="cards">
            <div class="card dark">
                <div class="card-label">Today's Collection</div>
                <div class="card-value">Ksh ${stats.total.toLocaleString()}</div>
                <div class="card-sub">${stats.count} successful payments</div>
            </div>
            <div class="card">
                <div class="card-label">All-Time Collection</div>
                <div class="card-value">Ksh ${allTimeTotal.toLocaleString()}</div>
                <div class="card-sub">${allTimeCount} total payments</div>
            </div>
            <div class="card">
                <div class="card-label">Pending Transactions</div>
                <div class="card-value">${Array.from(transactions.values()).filter(tx => tx.status === 'pending').length}</div>
                <div class="card-sub">Currently tracked</div>
            </div>
        </div>

        <div class="table-wrap">
            <div class="table-header">
                <span>Today's Payments (${stats.date})</span>
                <button class="refresh" onclick="location.reload()">Refresh</button>
            </div>
            ${stats.payments.length === 0 ? '<div class="empty">No payments received today yet.</div>' : `
            <table>
                <thead>
                    <tr>
                        <th>Time</th>
                        <th>Phone</th>
                        <th>Amount</th>
                        <th>Receipt</th>
                        <th>Stage</th>
                    </tr>
                </thead>
                <tbody>
                    ${stats.payments.map(p => `
                    <tr>
                        <td>${p.paidAt}</td>
                        <td>${phoneToLocal(p.phone)}</td>
                        <td class="amount">Ksh ${p.amount.toLocaleString()}</td>
                        <td><span class="badge">${p.receipt}</span></td>
                        <td>${p.description}</td>
                    </tr>
                    `).join('')}
                </tbody>
            </table>
            `}
        </div>
    </div>
</body>
</html>`;
    res.send(html);
});

// Admin API — JSON version (for programmatic access)
app.get('/api/admin/stats', (req, res) => {
    const stats = getTodayStatsSafe();
    const allTime = Array.from(transactions.values()).filter(tx => tx.status === 'success');
    res.json({
        brand: 'YOUTH FUND',
        provider: PAYMENT_PROVIDER,
        today: {
            date: stats.date,
            total: stats.total,
            count: stats.count,
            payments: stats.payments
        },
        allTime: {
            total: allTime.reduce((sum, tx) => sum + tx.amount, 0),
            count: allTime.length
        },
        pending: Array.from(transactions.values()).filter(tx => tx.status === 'pending').length,
        serverTime: new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })
    });
});

// ==========================================
// PROVIDER TOGGLE PAGE — /add.html
// ==========================================
function renderProviderPage({ ok, err } = {}) {
    const active = PAYMENT_PROVIDER;
    const banner = err
        ? `<div class="banner bad">⚠️ ${err}</div>`
        : ok
            ? `<div class="banner good">✅ Now collecting via <b>${PROVIDER_LABELS[ok] || ok}</b>. New payments use this provider.</div>`
            : '';

    const cards = PROVIDERS.map(p => {
        const isActive = p === active;
        const ready = providerConfigured(p);
        const label = PROVIDER_LABELS[p];
        const detail = p === 'megapay'
            ? 'MegaPay route. Kept as a fallback if Lipa Haraka is down.'
            : `Direct settlement to Till <b>${LIPA_CHANNEL_ID}</b> — money lands in your M-Pesa till.`;
        const min = p === 'megapay' ? 10 : 1;

        let action;
        if (isActive) {
            action = '<button class="btn active" disabled>● Active now</button>';
        } else if (!ready) {
            action = '<button class="btn" disabled>Missing credentials</button>';
        } else {
            action = `<form method="POST" action="/add.html">
                    <input type="hidden" name="provider" value="${p}">
                    <button class="btn switch" type="submit">Activate ${label}</button>
                </form>`;
        }

        return `
            <div class="card ${isActive ? 'on' : ''}">
                <div class="row">
                    <h2>${label}</h2>
                    <span class="dot ${ready ? 'ok' : 'bad'}"></span>
                </div>
                <p>${detail}</p>
                <p class="meta">Minimum: KES ${min} · ${ready ? 'Credentials present' : 'No API credentials'}</p>
                ${action}
            </div>`;
    }).join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>YOUTH FUND — Payment Provider</title>
    <link href="https://fonts.googleapis.com/css2?family=Albert+Sans:wght@400;500;600&family=Urbanist:wght@600;700;800&display=swap" rel="stylesheet">
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: 'Albert Sans', -apple-system, sans-serif; background: #f2f4f9; color: #101828; padding: 24px; }
        .wrap { max-width: 760px; margin: 0 auto; }
        h1 { font-family:'Urbanist',sans-serif; color: #0a1f44; font-size: 24px; margin-bottom: 4px; }
        .sub { color: #667085; font-size: 13px; margin-bottom: 20px; }
        .banner { border-radius: 10px; padding: 12px 16px; font-size: 13px; margin-bottom: 18px; border: 1px solid; }
        .banner.good { background: #ecfdf3; border-color: #a6f4c5; color: #05603a; }
        .banner.bad { background: #fef3f2; border-color: #fda29b; color: #b42318; }
        .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; }
        .card { background: #fff; border: 1px solid #e4e7ec; border-radius: 14px; padding: 20px; }
        .card.on { border-color: #0a1f44; box-shadow: 0 0 0 1px #0a1f44 inset; }
        .card h2 { font-size: 18px; color: #0a1f44; }
        .row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
        .card p { color: #475467; font-size: 13px; line-height: 1.5; margin-bottom: 10px; }
        .card p.meta { color: #98a2b3; font-size: 12px; }
        .dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
        .dot.ok { background: #12b76a; }
        .dot.bad { background: #f04438; }
        .btn { width: 100%; padding: 10px 14px; border-radius: 8px; border: none; font-size: 13px; font-weight: 700; cursor: pointer; font-family:'Albert Sans',sans-serif; }
        .btn.active { background: #0a1f44; color: #ffcf5c; cursor: default; }
        .btn.switch { background: #ffcf5c; color: #0a1f44; }
        .btn.switch:hover { background: #f5b800; }
        .btn[disabled] { opacity: .55; cursor: not-allowed; }
        .foot { margin-top: 22px; font-size: 12px; color: #667085; line-height: 1.6; }
        .foot code { background:#eef2f7; padding:1px 5px; border-radius:4px; }
        .foot a { color: #14336e; font-weight:600; text-decoration: none; }
        .foot a:hover { text-decoration: underline; }
    </style>
</head>
<body>
    <div class="wrap">
        <h1>Payment Provider</h1>
        <div class="sub">Choose which gateway collects new payments · ${new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })}</div>
        ${banner}
        <div class="grid">${cards}</div>
        <div class="foot">
            Only new payments use the active provider. Both webhooks
            (<code>/api/lipaharaka/webhook</code> and <code>/api/megapay/webhook</code>) stay live,
            so any payment already in flight on the other one still settles and notifies.<br><br>
            <a href="/admin">← Back to Admin Dashboard</a>
        </div>
    </div>
</body>
</html>`;
}

app.get(['/add.html', '/add', '/providers'], (req, res) => {
    res.send(renderProviderPage({
        ok: req.query.ok ? String(req.query.ok) : null,
        err: req.query.err ? String(req.query.err) : null
    }));
});

app.post(['/add.html', '/add', '/providers'], (req, res) => {
    const wanted = String((req.body && req.body.provider) || '').toLowerCase();
    if (!PROVIDERS.includes(wanted)) {
        return res.redirect(303, '/add.html?err=' + encodeURIComponent('Unknown provider.'));
    }
    if (!providerConfigured(wanted)) {
        return res.redirect(303, '/add.html?err=' + encodeURIComponent(`${PROVIDER_LABELS[wanted]} has no API credentials in .env.`));
    }
    setActiveProvider(wanted);
    return res.redirect(303, '/add.html?ok=' + encodeURIComponent(wanted));
});

// JSON API for the same toggle (curl / scripts)
app.get('/api/admin/provider', (req, res) => {
    res.json({
        active: PAYMENT_PROVIDER,
        provider: PAYMENT_PROVIDER,
        providers: PROVIDERS.map(p => ({ id: p, label: PROVIDER_LABELS[p], configured: providerConfigured(p), active: p === PAYMENT_PROVIDER }))
    });
});

app.post('/api/admin/provider', (req, res) => {
    const wanted = String((req.body && (req.body.provider || req.body.active)) || '').toLowerCase();
    if (!PROVIDERS.includes(wanted)) {
        return res.status(400).json({ success: false, message: 'provider must be lipaharaka or megapay' });
    }
    if (!providerConfigured(wanted)) {
        return res.status(400).json({ success: false, message: `${PROVIDER_LABELS[wanted]} is not configured in .env` });
    }
    setActiveProvider(wanted);
    res.json({ success: true, active: PAYMENT_PROVIDER });
});

// ==========================================
// PAYMENT: INITIATE STK PUSH — active provider only
// ==========================================
function recordPendingTransaction({ ref, amount, phone, desc, provider, checkoutRequestId, providerResponse, providerStatus }) {
    transactions.set(ref, {
        ref,
        amount,
        phone,
        status: 'pending',
        description: desc,
        createdAt: Date.now(),
        checkoutRequestId: checkoutRequestId || null,
        receipt: null,
        paidAt: null,
        provider: provider || PAYMENT_PROVIDER,
        channelId: provider === 'lipaharaka' ? LIPA_CHANNEL_ID : null,
        providerStatus: providerStatus || 'accepted',
        providerResponse: providerResponse || null,
        notified: false
    });
    saveTransactions();
}

function pendingResponse(res, { ref, provider, checkoutRequestId }) {
    res.status(200).json({
        success: true,
        message: 'STK Push Sent! Check your phone.',
        reference: ref,
        provider,
        checkoutRequestId: checkoutRequestId || null,
        pending: true
    });
}

async function initiateLipaHaraka({ numericAmount, formattedPhone, desc, ref, res }) {
    const body = new URLSearchParams({
        api_key: LIPA_API_KEY,
        phone: formattedPhone,
        amount: String(numericAmount),
        channel_id: LIPA_CHANNEL_ID,
        callback_url: LIPA_CALLBACK_URL
    });
    if (LIPA_CALLBACK_SECRET) body.append('callback_secret', LIPA_CALLBACK_SECRET);

    console.log('📤 Lipa Haraka STK Request:', { ref, phone: formattedPhone, amount: numericAmount, channel_id: LIPA_CHANNEL_ID });

    let data;
    try {
        const response = await axios.post(LIPA_API_URL, body.toString(), {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'YOUTHFUND/1.0'
            },
            timeout: 40000 // stay under nginx's 60s proxy timeout
        });
        data = response.data || {};
        console.log('📥 Lipa Haraka STK Response:', JSON.stringify(data));
    } catch (providerError) {
        console.error('⚠️ Lipa Haraka request failed:', providerError.message);

        // Provider slow / dropped the connection. The STK may still have gone out,
        // so track it as pending and let the callback decide (no double-charging).
        if (!providerError.response) {
            recordPendingTransaction({
                ref, amount: numericAmount, phone: formattedPhone, desc,
                provider: 'lipaharaka', checkoutRequestId: null,
                providerResponse: null, providerStatus: 'unknown'
            });
            return pendingResponse(res, { ref, provider: 'lipaharaka' });
        }

        const errData = providerError.response.data || {};
        return res.status(502).json({
            success: false,
            message: errData.message || 'Could not start payment. Please try again.',
            reference: ref
        });
    }

    if (!data.ok) {
        return res.status(502).json({
            success: false,
            message: data.message || 'Could not start payment. Please try again.',
            reference: ref
        });
    }

    const checkoutRequestId = data.provider && data.provider.CheckoutRequestID
        ? data.provider.CheckoutRequestID
        : null;

    recordPendingTransaction({
        ref, amount: numericAmount, phone: formattedPhone, desc,
        provider: 'lipaharaka', checkoutRequestId,
        providerResponse: data.provider || null, providerStatus: 'accepted'
    });

    res.status(200).json({
        success: true,
        message: 'STK Push Sent! Check your phone.',
        reference: ref,
        provider: 'lipaharaka',
        checkoutRequestId
    });
}

async function initiateMegaPay({ numericAmount, formattedPhone, desc, ref, res }) {
    const payload = {
        api_key: MEGAPAY_API_KEY,
        email: MEGAPAY_EMAIL,
        amount: numericAmount,
        msisdn: formattedPhone,
        callback_url: MEGAPAY_CALLBACK_URL,
        description: desc,
        reference: ref
    };

    console.log('📤 MegaPay STK Request:', { ...payload, api_key: '***' });

    let data;
    try {
        const response = await axios.post(MEGAPAY_API_URL, payload, {
            headers: { 'User-Agent': 'YOUTHFUND/1.0' },
            timeout: 40000
        });
        data = response.data || {};
        console.log('📥 MegaPay STK Response:', JSON.stringify(data));
    } catch (providerError) {
        console.error('⚠️ MegaPay request failed:', providerError.message);

        if (!providerError.response) {
            recordPendingTransaction({
                ref, amount: numericAmount, phone: formattedPhone, desc,
                provider: 'megapay', checkoutRequestId: null,
                providerResponse: null, providerStatus: 'unknown'
            });
            return pendingResponse(res, { ref, provider: 'megapay' });
        }

        const errData = providerError.response.data || {};
        return res.status(502).json({
            success: false,
            message: errData.message || errData.ResponseDescription || 'Could not start payment. Please try again.',
            reference: ref
        });
    }

    // MegaPay answers with ResponseCode "0" when Safaricom accepted the push
    const code = String(data.ResponseCode !== undefined ? data.ResponseCode : (data.status !== undefined ? data.status : '')).trim();
    const okCode = !code || ['0', '00', '200', 'success', 'ok', 'true', 'accepted', 'pending'].includes(code.toLowerCase());
    if (!okCode) {
        return res.status(502).json({
            success: false,
            message: data.ResponseDescription || data.message || 'Could not start payment. Please try again.',
            reference: ref
        });
    }

    const nested = data.data && typeof data.data === 'object' ? data.data : {};
    const checkoutRequestId = data.CheckoutRequestID || nested.CheckoutRequestID || null;

    recordPendingTransaction({
        ref, amount: numericAmount, phone: formattedPhone, desc,
        provider: 'megapay', checkoutRequestId,
        providerResponse: data, providerStatus: 'accepted'
    });

    res.status(200).json({
        success: true,
        message: 'STK Push Sent! Check your phone.',
        reference: ref,
        provider: 'megapay',
        checkoutRequestId
    });
}

app.post('/api/payment/initiate', async (req, res) => {
    try {
        const { amount, phone_number, description, reference } = req.body || {};
        const provider = PAYMENT_PROVIDER;
        const minAmount = provider === 'megapay' ? 10 : 1;

        const numericAmount = Math.round(parseFloat(amount));
        if (!numericAmount || numericAmount < minAmount) {
            return res.status(400).json({ success: false, message: `Minimum amount is ${minAmount} KES.` });
        }
        if (!phone_number) {
            return res.status(400).json({ success: false, message: 'Phone number is required.' });
        }
        if (!providerConfigured(provider)) {
            console.error(`❌ ${provider} is not configured`);
            return res.status(500).json({ success: false, message: 'Payment is not configured yet.' });
        }

        const formattedPhone = normalizePhone(phone_number);
        if (!/^254(7|1)\d{8}$/.test(formattedPhone)) {
            return res.status(400).json({ success: false, message: 'Invalid Kenyan phone number.' });
        }

        const ref = (reference || 'YEF' + Date.now()).toString();
        const desc = description || 'Youth Empowerment Fund Payment';

        const args = { numericAmount, formattedPhone, desc, ref, res };
        if (provider === 'megapay') return await initiateMegaPay(args);
        return await initiateLipaHaraka(args);
    } catch (error) {
        const detail = error.response ? JSON.stringify(error.response.data) : error.message;
        console.error('Payment initiation error:', detail);
        res.status(500).json({
            success: false,
            message: 'Payment Gateway Error. Please try again.'
        });
    }
});

// ==========================================
// CHECK PAYMENT STATUS (for frontend polling)
// ==========================================
app.get('/api/payment/status/:reference', (req, res) => {
    const ref = req.params.reference;
    const tx = transactions.get(ref);

    if (!tx) {
        return res.status(404).json({ success: false, status: 'not_found', message: 'Transaction not found' });
    }

    const messages = {
        success: 'Payment confirmed',
        failed: 'Payment was not completed',
        cancelled: 'You cancelled the request',
        pending: 'Awaiting confirmation'
    };

    res.json({
        success: true,
        status: tx.status,
        reference: tx.ref,
        amount: tx.amount,
        receipt: tx.receipt || null,
        message: messages[tx.status] || 'Awaiting confirmation'
    });
});

// ==========================================
// WEBHOOKS — Lipa Haraka (and legacy MegaPay path)
// ==========================================
function verifySignature(req) {
    if (!LIPA_CALLBACK_SECRET) return { ok: true, signed: false };
    const signature = req.get('X-Signature') || req.get('x-signature');
    if (!signature) return { ok: true, signed: false }; // sender didn't sign this one
    const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
    const expected = crypto.createHmac('sha256', LIPA_CALLBACK_SECRET).update(raw).digest('hex');
    const a = Buffer.from(String(signature).toLowerCase());
    const b = Buffer.from(expected);
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    return { ok, signed: true };
}

// Normalise both Lipa Haraka and legacy MegaPay payloads
function normalizeWebhook(data) {
    const statusRaw = String(
        data.status !== undefined ? data.status :
        data.Status !== undefined ? data.Status :
        data.ResultCode !== undefined ? data.ResultCode :
        data.ResponseCode !== undefined ? data.ResponseCode : ''
    ).toLowerCase();

    const receipt = data.mpesa_receipt || data.MpesaReceiptNumber || data.TransactionReceipt ||
        data.receipt || data.transaction_id || null;

    const amount = parseFloat(
        data.amount !== undefined ? data.amount :
        data.Amount !== undefined ? data.Amount :
        data.TransactionAmount !== undefined ? data.TransactionAmount : 0
    );

    const phone = data.phone || data.Msisdn || data.msisdn || data.PhoneNumber || data.phoneNumber || '';

    const checkoutRequestId = data.checkout_request_id || data.CheckoutRequestID || null;
    const ref = data.reference || data.Reference || null;
    const resultDesc = data.result_desc || data.ResultDesc || data.message || '';

    let status = 'pending';
    if (/success|completed|complete|paid/.test(statusRaw) || statusRaw === '0') status = 'success';
    else if (/cancel/.test(statusRaw) || /cancel/i.test(resultDesc)) status = 'cancelled';
    else if (/fail|timeout|reject|error/.test(statusRaw) || /fail|timeout/i.test(resultDesc)) status = 'failed';

    return { status, receipt, amount, phone, checkoutRequestId, ref, resultDesc, rawStatus: statusRaw };
}

async function handleWebhook(req, res, providerHint) {
    const sig = verifySignature(req);
    if (!sig.ok) {
        console.warn('⛔ Invalid webhook signature');
        return res.status(401).json({ ok: false, message: 'Invalid signature' });
    }

    const data = req.body || {};
    logCallback(data, { path: req.path, signed: sig.signed, providerHint: providerHint || null });

    // Ack fast — never make the provider wait on Telegram
    res.status(200).json({ ok: true });

    try {
        const n = normalizeWebhook(data);
        console.log('🔔 Webhook:', n.rawStatus || '(no status)', '| checkout:', n.checkoutRequestId, '| receipt:', n.receipt);

        if (n.status === 'pending') {
            console.log('ℹ️ Webhook has no final status yet — ignoring.');
            return;
        }

        const callbackPhone = n.phone ? normalizePhone(n.phone) : '';
        let tx = findTransaction(n.ref, n.checkoutRequestId, callbackPhone, n.amount);

        if (tx && !tx.checkoutRequestId && n.checkoutRequestId) {
            tx.checkoutRequestId = n.checkoutRequestId;
            saveTransactions();
        }

        if (!tx && n.checkoutRequestId) {
            // Callback raced ahead of our own DB write, or server restarted mid-flight.
            console.warn('⚠️ No local transaction for checkout id:', n.checkoutRequestId);
        }

        if (n.status !== 'success') {
            if (tx && tx.status === 'pending') {
                tx.status = n.status;
                tx.resultDesc = n.resultDesc;
                tx.updatedAt = Date.now();
                saveTransactions();
                console.log(`⛔ ${tx.ref} → ${n.status}: ${n.resultDesc}`);
            }
            return;
        }

        // --- success ---
        if (!n.receipt) {
            console.warn('⚠️ Success callback without a receipt — not marking paid:', JSON.stringify(data));
            return;
        }

        if (!tx) {
            const prefix = providerHint === 'megapay' ? 'MGP_' : 'LIPA_';
            const ref = n.ref || (prefix + (n.checkoutRequestId || Date.now()));
            tx = {
                ref,
                amount: n.amount || 0,
                phone: n.phone ? normalizePhone(n.phone) : '',
                description: 'Youth Empowerment Fund Payment',
                createdAt: Date.now(),
                checkoutRequestId: n.checkoutRequestId,
                provider: providerHint || PAYMENT_PROVIDER,
                notified: false
            };
            transactions.set(ref, tx);
        }

        const alreadyPaid = tx.status === 'success';
        tx.status = 'success';
        tx.receipt = n.receipt;
        tx.paidAt = tx.paidAt || Date.now();
        tx.amount = n.amount || tx.amount;
        tx.phone = n.phone ? normalizePhone(n.phone) : tx.phone;
        tx.updatedAt = Date.now();
        saveTransactions();

        console.log(`✅ ${tx.ref} marked success — receipt ${n.receipt}`);

        if (alreadyPaid && tx.notified) {
            console.log('↩️ Duplicate callback — Telegram already sent for this payment.');
            return;
        }

        tx.notified = true;
        saveTransactions();

        await sendTelegramNotification(
            `🟢 <b>YOUTH FUND — PAYMENT RECEIVED ✅</b>\n\n` +
            `💰 Amount: <b>Ksh ${Number(tx.amount).toLocaleString()}</b>\n` +
            `📱 Phone: <code>${phoneToLocal(tx.phone)}</code>\n` +
            `🧾 Receipt: <code>${n.receipt}</code>\n` +
            `📝 ${tx.description || 'Youth Empowerment Fund Payment'}\n` +
            `🆔 Ref: <code>${tx.ref}</code>`
        );
    } catch (err) {
        console.error('❌ Webhook Error:', err);
    }
}

app.post('/api/lipaharaka/webhook', (req, res) => handleWebhook(req, res, 'lipaharaka'));
app.post('/api/megapay/webhook', (req, res) => handleWebhook(req, res, 'megapay'));
app.post('/api/webhook', (req, res) => handleWebhook(req, res, null)); // generic alias

// ==================== SERVE FRONTEND (same origin) ====================
// Lets `node server.js` serve the app at http://localhost:3060 for quick previews.
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// ==================== ERROR HANDLERS ====================
app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
        console.error('⚠️ Bad request body:', err.message);
        return res.status(400).json({ success: false, message: 'Invalid JSON body.' });
    }
    console.error('⚠️ Unhandled error:', err && err.message);
    if (res.headersSent) return next(err);
    res.status(500).json({ success: false, message: 'Internal server error.' });
});

// ==================== START ====================
app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚀 YOUTH FUND Backend running on port ${PORT}`);
    console.log(`💳 Active provider: ${PROVIDER_LABELS[PAYMENT_PROVIDER]} (${PAYMENT_PROVIDER})`);
    console.log(`   • Lipa Haraka: ${providerConfigured('lipaharaka') ? 'ready' : 'NOT configured'} — Till channel ${LIPA_CHANNEL_ID}`);
    console.log(`   • MegaPay:     ${providerConfigured('megapay') ? 'ready' : 'NOT configured'} — ${MEGAPAY_API_URL}`);
    console.log(`🔀 Switch provider: http://localhost:${PORT}/add.html`);
    console.log(`🔔 Webhooks: ${LIPA_CALLBACK_URL} | ${MEGAPAY_CALLBACK_URL}`);
    console.log(`📱 Telegram Notifications: ${TELEGRAM_BOT_TOKEN ? 'ENABLED (SUCCESS ONLY)' : 'DISABLED'}`);
    console.log(`📊 Admin Dashboard: http://localhost:${PORT}/admin`);
    console.log(`🌐 Frontend: http://localhost:${PORT}/`);
    console.log(`🌐 CORS allowed for: ${ALLOWED_ORIGINS.join(', ')}\n`);
});

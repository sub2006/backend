// app.js
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const twilio = require('twilio');
require('dotenv').config(); // load .env variables

// Twilio credentials from environment
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;

if (!accountSid || !authToken) {
  console.error("❌ Missing Twilio credentials. Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env or Railway variables.");
  process.exit(1);
}

const client = twilio(accountSid, authToken);

const app = express();
const PORT = process.env.PORT || 3000;

// Middlewares
app.use(cors());
app.use(bodyParser.json());

// Test route
app.get('/', (req, res) => {
  res.send('🚨 Emergency WhatsApp Backend is running');
});

// POST /send-emergency
// Body: { message: "text", contacts: ["+919876543210", "+911234567890"] }
app.post('/send-emergency', async (req, res) => {
  const { message, contacts } = req.body;

  if (!message || !contacts || !Array.isArray(contacts)) {
    return res.status(400).json({ error: 'Invalid request body' });
  }

  const results = [];

  for (const phone of contacts) {
    try {
      const msg = await client.messages.create({
        body: message,
        from: 'whatsapp:+14155238886', // Twilio Sandbox WhatsApp number
        to: `whatsapp:${phone}`,
      });
      results.push({ phone, status: 'sent', sid: msg.sid });
    } catch (error) {
      console.error(`❌ Failed to send message to ${phone}:`, error.message);
      results.push({ phone, status: 'failed', error: error.message });
    }
  }

  res.json({
    success: results.every(r => r.status === 'sent'),
    sent: results.filter(r => r.status === 'sent'),
    failed: results.filter(r => r.status === 'failed'),
    message: results.every(r => r.status === 'sent') 
      ? '✅ All messages sent!' 
      : '⚠️ Some messages failed',
  });

  console.log('📩 Emergency messages processed:', results);
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});

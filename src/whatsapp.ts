import { config, whatsappEnabled } from './config.js';
import { pool } from './db.js';

type NotificationSettings = {
  channels?: Record<string, unknown>;
  preferences?: Record<
    string,
    { enabled?: unknown; channels?: Record<string, unknown> } | undefined
  >;
};

export async function sendWhatsAppNotification(
  storeId: string,
  event: string,
  title: string,
  body: string,
): Promise<void> {
  if (!whatsappEnabled) return;

  const result = await pool.query<{
    name: string;
    phone: string;
    settings: NotificationSettings | null;
  }>(
    `SELECT s.name,s.phone,ss.settings
     FROM stores s
     LEFT JOIN store_settings ss ON ss.store_id = s.id AND ss.section = 'notifications'
     WHERE s.id = $1`,
    [storeId],
  );
  const store = result.rows[0];
  if (!store) return;

  const settings = store.settings;
  const preference = settings?.preferences?.[event];
  const whatsappOn = settings?.channels?.['WhatsApp Alerts'] === true
    && preference?.enabled === true
    && preference.channels?.['WhatsApp Alerts'] === true;
  if (!whatsappOn) return;

  const recipient = toWhatsAppNumber(store.phone);
  if (!recipient) {
    console.warn(`WhatsApp alert skipped for store ${storeId}: store phone number is invalid.`);
    return;
  }

  const message = `${store.name}: ${title}. ${body}`.slice(0, 900);
  const response = await fetch(
    `https://graph.facebook.com/${config.WHATSAPP_GRAPH_API_VERSION}/${config.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.WHATSAPP_ACCESS_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: recipient,
        type: 'template',
        template: {
          name: config.WHATSAPP_TEMPLATE_NAME,
          language: { code: config.WHATSAPP_TEMPLATE_LANGUAGE },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: message }],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    const details = await response.text();
    throw new Error(`WhatsApp Cloud API returned HTTP ${response.status}: ${details.slice(0, 500)}`);
  }
}

function toWhatsAppNumber(phone: string): string | null {
  let digits = phone.replace(/\D/g, '');
  if (digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? digits : null;
}

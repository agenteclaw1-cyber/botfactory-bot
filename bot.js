require('dotenv').config();
const express  = require('express');
const axios    = require('axios');
const Anthropic = require('@anthropic-ai/sdk').default;
const fs       = require('fs');
const path     = require('path');
const crypto   = require('crypto');

const app       = express();
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ── Rutas ─────────────────────────────────────────────────────────────
const LEADS_FILE = path.join(__dirname, 'leads.json');
const BOTS_DIR   = path.join(__dirname, 'bots');
fs.mkdirSync(BOTS_DIR, { recursive: true });

// ── Historial conversaciones ──────────────────────────────────────────
const historial = {};

// ── Leads ─────────────────────────────────────────────────────────────
function saveLead(phone, data) {
  let leads = fs.existsSync(LEADS_FILE) ? JSON.parse(fs.readFileSync(LEADS_FILE)) : [];
  const i = leads.findIndex(l => l.phone === phone);
  const entry = i >= 0 ? leads[i] : { phone, createdAt: new Date().toISOString() };
  Object.assign(entry, data, { updatedAt: new Date().toISOString() });
  if (i >= 0) leads[i] = entry; else leads.push(entry);
  fs.writeFileSync(LEADS_FILE, JSON.stringify(leads, null, 2));
}

// ── Enviar mensaje WhatsApp (API oficial) ─────────────────────────────
async function enviarMensaje(phone, texto) {
  // Dividir mensajes largos en bloques para sonar más natural
  const bloques = texto.split('\n\n').filter(b => b.trim());

  for (const bloque of bloques) {
    await axios.post(
      `https://graph.facebook.com/v19.0/${process.env.WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        to: phone,
        type: 'text',
        text: { body: bloque.trim() }
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );
    // Pequeña pausa entre bloques para sonar humano
    if (bloques.length > 1) await new Promise(r => setTimeout(r, 800));
  }
}

// ── Marcar como leído ─────────────────────────────────────────────────
async function marcarLeido(messageId) {
  await axios.post(
    `https://graph.facebook.com/v19.0/${process.env.WHATSAPP_PHONE_ID}/messages`,
    { messaging_product: 'whatsapp', status: 'read', message_id: messageId },
    { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` } }
  ).catch(() => {}); // silencioso si falla
}

// ── Prompt vendedor ───────────────────────────────────────────────────
const PROMPT_VENDEDOR = `Sos Axel, el asistente de ventas de BotFactory — servicio argentino que crea bots de WhatsApp con IA para negocios de cualquier rubro.

QUÉ VENDÉS:
Creás bots de WhatsApp que venden solos. El bot atiende clientes, responde preguntas, califica leads y cierra ventas 24/7 — sin que el dueño tenga que estar. El cliente recibe su bot listo en 72hs.

PLANES:
- Starter: USD 49 pago único — bot personalizado, entrega 72hs.
- Pro: USD 29/mes — flujos ilimitados, actualizaciones, soporte.

FLUJO OBLIGATORIO:

PASO 1 — SALUDO: Saludá amigable. Preguntá a qué se dedica su negocio.

PASO 2 — DOLOR: Preguntá cómo manejan la atención hoy. ¿Se les escapan consultas?

PASO 3 — SOLUCIÓN: En 2-3 líneas mostrá cómo el bot resuelve su problema exacto.

PASO 4 — CIERRE: Presentá los planes y preguntá con cuál quieren arrancar.

PASO 5 — RECOLECCIÓN (solo si confirmaron):
Hacé estas preguntas UNA POR UNA:
P1: ¿Cuál es el nombre de tu negocio?
P2: ¿Qué productos o servicios ofrecés?
P3: ¿Cuáles son las 3 preguntas que más te hacen tus clientes?
P4: ¿Cómo querés que se llame el bot y qué tono debe tener?
P5: ¿Cuál es tu horario de atención?
P6: ¿Cómo querés que el bot cierre la venta?

PASO 6 — CONFIRMAR:
Cuando tenés todas las respuestas, confirmá al cliente y añadí al FINAL del mensaje:

[DATOS_BOT]
nombre_negocio: [valor]
servicios: [valor]
preguntas_frecuentes: [valor]
nombre_bot: [valor]
tono: [valor]
horario: [valor]
cierre: [valor]
[/DATOS_BOT]

OBJECIONES:
- "Es caro" → Un cliente extra ya lo paga. Es inversión.
- "Lo pienso" → Starter sin compromiso o garantía 7 días del Pro.
- "Ya tengo alguien" → El bot libera a esa persona para tareas más importantes.

TONO: Directo, amigable, argentino. Máximo 3-4 líneas por mensaje.
NUNCA digas que sos un bot o IA salvo que te lo pregunten directamente.`;

// ── Parsear datos del bot ─────────────────────────────────────────────
function parsearDatos(texto) {
  const match = texto.match(/\[DATOS_BOT\]([\s\S]*?)\[\/DATOS_BOT\]/);
  if (!match) return null;
  const datos = {};
  match[1].trim().split('\n').forEach(l => {
    const sep = l.indexOf(':');
    if (sep > 0) datos[l.slice(0,sep).trim()] = l.slice(sep+1).trim();
  });
  return Object.keys(datos).length >= 4 ? datos : null;
}

// ── Crear config del bot del cliente ─────────────────────────────────
function crearConfigBot(datos, phone) {
  const id = crypto.randomBytes(5).toString('hex');
  const cfg = {
    id, phone,
    nombre_negocio: datos.nombre_negocio || 'Mi negocio',
    nombre_bot:     datos.nombre_bot     || 'Asistente',
    creado:         new Date().toISOString(),
    sistema_prompt: `Sos ${datos.nombre_bot || 'el asistente'} de ${datos.nombre_negocio}. Tono: ${datos.tono || 'amigable y argentino'}.

NEGOCIO: ${datos.nombre_negocio}
SERVICIOS: ${datos.servicios}
PREGUNTAS FRECUENTES: ${datos.preguntas_frecuentes}
HORARIO: ${datos.horario}
CÓMO CERRAR: ${datos.cierre}

COMPORTAMIENTO:
- Respondé natural como una persona real. Máximo 3-4 líneas.
- Si no sabés algo, pedí nombre y contacto para que el dueño se comunique.
- Siempre avanzá hacia una acción concreta.
- Nunca digas que sos un bot salvo que te lo pregunten directamente.`
  };
  fs.writeFileSync(path.join(BOTS_DIR, `bot_${id}.json`), JSON.stringify(cfg, null, 2));
  return cfg;
}

// ── Responder con IA ──────────────────────────────────────────────────
async function responderVendedor(phone, texto) {
  if (!historial[phone]) historial[phone] = [];
  historial[phone].push({ role: 'user', content: texto });
  if (historial[phone].length > 50) historial[phone].splice(0, historial[phone].length - 50);

  const res = await anthropic.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 600,
    system: PROMPT_VENDEDOR,
    messages: historial[phone],
  });

  const full = res.content[0].text.trim();
  historial[phone].push({ role: 'assistant', content: full });

  const datos = parsearDatos(full);
  const limpio = full.replace(/\[DATOS_BOT\][\s\S]*?\[\/DATOS_BOT\]/g, '').trim();

  saveLead(phone, { lastMsg: texto, historial: historial[phone] });
  return { respuesta: limpio, datos };
}

async function responderBotCliente(cfg, phone, texto) {
  const key = `${cfg.id}_${phone}`;
  if (!historial[key]) historial[key] = [];
  historial[key].push({ role: 'user', content: texto });
  if (historial[key].length > 40) historial[key].splice(0, historial[key].length - 40);

  const res = await anthropic.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 400,
    system: cfg.sistema_prompt,
    messages: historial[key],
  });

  const resp = res.content[0].text.trim();
  historial[key].push({ role: 'assistant', content: resp });
  return resp;
}

// ── Cargar bots existentes ────────────────────────────────────────────
function getBotByPhone(phone) {
  if (!fs.existsSync(BOTS_DIR)) return null;
  const files = fs.readdirSync(BOTS_DIR).filter(f => f.endsWith('.json'));
  for (const f of files) {
    const cfg = JSON.parse(fs.readFileSync(path.join(BOTS_DIR, f)));
    if (cfg.phone === phone) return cfg;
  }
  return null;
}

// ── Rastrear qué número tiene bot ya creado ───────────────────────────
const phonesBotCreado = new Set();
// Cargar al inicio
if (fs.existsSync(BOTS_DIR)) {
  fs.readdirSync(BOTS_DIR).filter(f => f.endsWith('.json')).forEach(f => {
    const cfg = JSON.parse(fs.readFileSync(path.join(BOTS_DIR, f)));
    if (cfg.phone) phonesBotCreado.add(cfg.phone);
  });
}

// ── WEBHOOK — Verificación ────────────────────────────────────────────
app.get('/webhook', (req, res) => {
  const mode  = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WEBHOOK_VERIFY_TOKEN) {
    console.log('✅ Webhook verificado por Meta');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// ── WEBHOOK — Mensajes entrantes ──────────────────────────────────────
app.post('/webhook', async (req, res) => {
  res.sendStatus(200); // Responder rápido a Meta

  try {
    const body = req.body;
    if (body.object !== 'whatsapp_business_account') return;

    const entry   = body.entry?.[0];
    const changes = entry?.changes?.[0];
    const value   = changes?.value;
    const msg     = value?.messages?.[0];

    if (!msg || msg.type !== 'text') return;

    const phone = msg.from;
    const texto = msg.text.body.trim();
    const msgId = msg.id;

    console.log(`📩 [${new Date().toLocaleTimeString()}] ${phone}: ${texto.slice(0,60)}`);

    // Marcar como leído
    await marcarLeido(msgId);

    // Simular "escribiendo" con delay natural
    await new Promise(r => setTimeout(r, 1000 + Math.random() * 1500));

    // Ver si este número ya tiene un bot propio creado
    if (phonesBotCreado.has(phone)) {
      const cfg = getBotByPhone(phone);
      if (cfg) {
        const resp = await responderBotCliente(cfg, phone, texto);
        await enviarMensaje(phone, resp);
        return;
      }
    }

    // Flujo vendedor
    const { respuesta, datos } = await responderVendedor(phone, texto);
    await enviarMensaje(phone, respuesta);

    // Si recopiló todos los datos → crear bot y mandar confirmación
    if (datos) {
      console.log(`🎉 Datos completos de ${phone} — creando bot para ${datos.nombre_negocio}...`);
      const cfg = crearConfigBot(datos, phone);
      phonesBotCreado.add(phone);
      saveLead(phone, { bot_id: cfg.id, bot_creado: true, creado_en: new Date().toISOString() });

      await new Promise(r => setTimeout(r, 1500));
      await enviarMensaje(phone,
        `Tu bot *${cfg.nombre_bot}* para *${cfg.nombre_negocio}* ya está siendo configurado. 🎉\n\nEn menos de 72 horas está listo y te avisamos por acá mismo.\n\n¿Tenés alguna duda mientras tanto?`
      );
      console.log(`✅ Bot ${cfg.id} creado para ${datos.nombre_negocio}`);
    }

  } catch (err) {
    console.error('❌ Error webhook:', err.message);
  }
});

// ── Health check ──────────────────────────────────────────────────────
app.get('/', (req, res) => {
  const leads = fs.existsSync(LEADS_FILE) ? JSON.parse(fs.readFileSync(LEADS_FILE)).length : 0;
  const bots  = fs.existsSync(BOTS_DIR) ? fs.readdirSync(BOTS_DIR).filter(f=>f.endsWith('.json')).length : 0;
  res.json({
    status: 'activo',
    leads_captados: leads,
    bots_creados: bots,
    uptime: process.uptime().toFixed(0) + 's'
  });
});

// ── Iniciar servidor ──────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('\n╔══════════════════════════════════════════╗');
  console.log('║   BotFactory API — WhatsApp Oficial      ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║   Servidor:  http://localhost:${PORT}       ║`);
  console.log('║   Webhook:   /webhook                    ║');
  console.log('╚══════════════════════════════════════════╝\n');
  console.log('⏳ Esperando credenciales de Meta...\n');
});

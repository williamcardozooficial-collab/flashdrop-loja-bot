const express = require('express');
const { Client, LocalAuth, MessageMedia, Location } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

// Pasta onde a sessao do WhatsApp (LocalAuth) fica salva em disco. Por padrao
// fica dentro do proprio container (.wwebjs_auth), que e apagado toda vez que
// o Railway derruba/recria o container (por exemplo, ao "dormir" por
// inatividade para economizar - diferente da hibernacao interna do app, que
// so fecha o Chrome mas mantem o container e o disco vivos).
// Se WWEBJS_AUTH_PATH apontar para um Volume persistente do Railway montado
// nesse caminho, a sessao sobrevive ao container reiniciar e a loja acorda
// sozinha sem precisar escanear o QR de novo.
const WWEBJS_AUTH_PATH = process.env.WWEBJS_AUTH_PATH || path.join(process.cwd(), '.wwebjs_auth');
try { fs.mkdirSync(WWEBJS_AUTH_PATH, { recursive: true }); } catch (e) { console.error('[LOJA BOT] Erro ao preparar pasta de sessao:', e.message); }
console.log('[LOJA BOT] Sessao do WhatsApp salva em: ' + WWEBJS_AUTH_PATH + (process.env.WWEBJS_AUTH_PATH ? ' (via WWEBJS_AUTH_PATH)' : ' (padrao - NAO sobrevive a reinicio do container sem um Volume aqui)'));

const app = express();
app.use(express.json());

app.use((req, res, next) => { res.header('Access-Control-Allow-Origin', '*'); res.header('Access-Control-Allow-Headers', 'Content-Type, x-bot-secret'); res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS'); if (req.method === 'OPTIONS') return res.sendStatus(200); next(); });

app.use(express.static(path.join(__dirname, '../admin')));

const PORT = process.env.PORT || 3001;
const BOT_SECRET = process.env.BOT_SECRET || 'flashdrop-loja-bot-secret';
// Atendente do cardapio (Premium do backend): o robo le as mensagens SO das lojas com o atendente ligado e online
const BACKEND_URL = process.env.BACKEND_URL || 'https://flashdrop-backend-production.up.railway.app';

// Tempo de inatividade (sem enviar mensagem) apos o qual uma loja "hiberna":
// fecha o Chrome/Puppeteer daquela loja para liberar memoria, mas mantem a
// sessao do WhatsApp salva em disco (LocalAuth) para reconectar rapido depois,
// sem precisar escanear QR de novo.
const IDLE_TIMEOUT_MS = (parseInt(process.env.IDLE_TIMEOUT_MINUTES, 10) || 20) * 60 * 1000;
const HIBERNATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const WAKE_TIMEOUT_MS = 45 * 1000;

// Map de instÃ¢ncias: lojaId -> { client, status, qrCode, phone, lastActivity }
const instances = {};

// --- Auth middleware ---
function auth(req, res, next) {
  const secret = req.headers['x-bot-secret'] || req.query.secret;
  if (secret !== BOT_SECRET) return res.status(403).json({ error: 'Unauthorized' });
  next();
}

// --- Cria ou retorna instÃ¢ncia de uma loja ---
function getInstance(lojaId) {
  if (!instances[lojaId]) {
    instances[lojaId] = {
      client: null,
      status: 'disconnected',
      qrCode: null,
      phone: null,
      lastActivity: 0,
      waiters: [],
      wakingPromise: null,
      atendente: false,
      enviadasPeloRobo: new Set(),
      atendProntoEm: 0,           // quando o atendente comecou a valer nessa conexao (ignora mensagens antigas)
      atendVistas: new Set(),     // ids ja processados (o WhatsApp pode entregar a mesma mensagem 2x)
      atendFila: {},              // uma conversa por vez (sem respostas embaralhadas/duplicadas)
      atendEnvios: {}             // chat -> horarios dos envios (freio de seguranca)
    };
  }
  return instances[lojaId];
}

// Fecha o browser do Puppeteer de um client antigo com seguranca, sem travar
// o resto do fluxo caso algo de errado (client ja pode ter caido sozinho).
async function safeDestroy(client) {
  if (!client) return;
  try { await client.destroy(); } catch (e) { /* ja pode estar fechado */ }
}

function removerTravaChrome(lojaId) {
  const pasta = path.join(WWEBJS_AUTH_PATH, `session-loja_${lojaId}`);
  ['SingletonLock', 'SingletonSocket', 'SingletonCookie'].forEach(nome => {
    try { fs.rmSync(path.join(pasta, nome), { force: true }); } catch (e) { console.error(`[LOJA BOT] Nao foi possivel apagar ${nome} da loja ${lojaId}:`, e.message); }
  });
}

// --- Inicia (ou reinicia) o client WhatsApp de uma loja ---
async function startClient(lojaId) {
  const inst = getInstance(lojaId);

  // Espera o client anterior (se houver) fechar de verdade antes de criar um
  // novo - sem isso o browser antigo pode ficar "orfao" rodando em segundo
  // plano, consumindo memoria pra sempre (era a causa do vazamento).
  const oldClient = inst.client;
  inst.client = null;
  await safeDestroy(oldClient);

  inst.status = 'loading';
  inst.qrCode = null;
  inst.phone = null;

  // Trava velha do Chrome: quando o container reinicia, o perfil da loja salvo no Volume fica com
  // SingletonLock/Socket/Cookie apontando pro container antigo e o Chrome se recusa a abrir
  // ("The profile appears to be in use by another Chromium process") - o QR some e a loja nunca conecta.
  // Aqui so existe um Chrome por loja e o antigo ja foi fechado acima, entao e seguro apagar a trava.
  removerTravaChrome(lojaId);

  const client = new Client({
    authStrategy: new LocalAuth({ clientId: `loja_${lojaId}`, dataPath: WWEBJS_AUTH_PATH }),
    puppeteer: {
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking'
      ]
    }
  });

  // Guarda para os handlers abaixo: se enquanto isso ja rolou outro
  // startClient() pra essa mesma loja, esse client virou "velho" e nao deve
  // mais mexer no estado da instancia (evita condicao de corrida).
  const isCurrent = () => inst.client === client;

  client.on('qr', async (qr) => {
    if (!isCurrent()) return;
    inst.status = 'qr';
    inst.qrCode = await qrcode.toDataURL(qr);
    console.log(`[LOJA BOT] QR gerado para loja ${lojaId}`);
  });

  client.on('ready', () => {
    if (!isCurrent()) return;
    inst.status = 'connected';
    inst.qrCode = null;
    inst.phone = client.info?.wid?.user || null;
    inst.lastActivity = Date.now();
    inst.atendProntoEm = Date.now();
    console.log(`[LOJA BOT] Loja ${lojaId} conectada - ${inst.phone}`);
    if (inst.atendente) setTimeout(() => atenderPendentes(lojaId).catch(() => {}), 4000);
    const waiters = inst.waiters.splice(0, inst.waiters.length);
    waiters.forEach(w => w.resolve());
  });

  // ---- Atendente do cardapio: cliente mandou mensagem -> backend decide as respostas ----
  // Cliente mandou foto/PDF (comprovante do Pix): avisa o sistema pra marcar no pedido
  client.on('message', async (msg) => {
    try {
      if (!isCurrent() || !msg || msg.fromMe || !msg.hasMedia || ['image', 'document'].indexOf(msg.type) === -1) return;
      const de = String(msg.from || ''); if (!(de.endsWith('@c.us') || de.endsWith('@lid'))) return;
      const quando = (parseInt(msg.timestamp, 10) || 0) * 1000; if (!quando || Date.now() - quando > 30 * 60 * 1000) return;
      const phone = await numeroReal(client, de); if (!phone) return;
      await fetch(BACKEND_URL + '/atendente/comprovante', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bot-secret': BOT_SECRET }, body: JSON.stringify({ lojaId, phone }) });
    } catch (e) { console.error(`[LOJA BOT] comprovante loja ${lojaId}:`, e.message); }
  });
  // Cliente respondeu SAIR (rodape das mensagens automaticas): marca "nao enviar" no cadastro dele, com ou sem atendente
  const ehSair = (t) => /^\s*\*?\s*sair\s*\*?\s*[.!]*\s*$/i.test(String(t || ''));
  client.on('message', async (msg) => {
    try {
      if (!isCurrent() || !msg || msg.fromMe || msg.type !== 'chat' || !ehSair(msg.body)) return;
      const de = String(msg.from || '');
      if (!(de.endsWith('@c.us') || de.endsWith('@lid'))) return;
      const quando = (parseInt(msg.timestamp, 10) || 0) * 1000;
      if (!quando || Date.now() - quando > 10 * 60 * 1000) return;
      const phone = await numeroReal(client, de); if (!phone) return;
      const r = await fetch(BACKEND_URL + '/msg-clientes/sair', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bot-secret': BOT_SECRET }, body: JSON.stringify({ lojaId, phone }) });
      const j = await r.json().catch(() => ({}));
      if (j && j.resposta) { const env = await client.sendMessage(de, j.resposta); marcarEnviada(inst, env); return; } // estava no meio de um pedido: cancelou
      if (j && j.marcados > 0) { const env = await client.sendMessage(de, '✅ Pronto! Você não vai mais receber nossas mensagens automáticas.'); marcarEnviada(inst, env); }
    } catch (e) { console.error(`[LOJA BOT] SAIR loja ${lojaId}:`, e.message); }
  });
  client.on('message', (msg) => {
    try {
      if (!isCurrent() || !inst.atendente || !msg || msg.fromMe) return;
      if (!ehMensagemDoCliente(msg)) return; // aviso do WhatsApp (codigo de seguranca mudou etc.): ignora
      if (msg.type === 'chat' && ehSair(msg.body)) return; // SAIR e tratado acima, o atendente nao responde
      const de = String(msg.from || '');
      if (!(de.endsWith('@c.us') || de.endsWith('@lid'))) return; // so conversa privada (sem grupo/status)
      // Mensagem antiga (chegou enquanto o robo estava dormindo/desligado ou antes de ligar o atendente): ignora
      const quando = (parseInt(msg.timestamp, 10) || 0) * 1000;
      // So o que chegou com o robo ja pronto; o que chegou antes (desde a loja abrir) quem responde e o atenderPendentes
      const desde = Math.max(inst.atendProntoEm || 0, inst.atendDesde || inst.atendLigadoEm || 0);
      if (!quando || quando < desde - 5000 || Date.now() - quando > 2 * 60 * 1000) return;
      const id = msg.id && msg.id._serialized;
      if (id) { if (inst.atendVistas.has(id)) return; inst.atendVistas.add(id); if (inst.atendVistas.size > 2000) inst.atendVistas = new Set([...inst.atendVistas].slice(-500)); }
      enfileirar(msg, de);
    } catch (e) { console.error(`[LOJA BOT] atendente loja ${lojaId}:`, e.message); }
  });
  // Uma de cada vez por conversa
  function enfileirar(msg, de) {
    const anterior = inst.atendFila[de] || Promise.resolve();
    const atual = anterior.then(() => atenderMensagem(msg, de)).catch((e) => console.error(`[LOJA BOT] atendente loja ${lojaId}:`, e.message));
    inst.atendFila[de] = atual;
    atual.finally(() => { if (inst.atendFila[de] === atual) delete inst.atendFila[de]; });
  }
  inst.atenderMensagem = enfileirar;
  async function atenderMensagem(msg, de) {
    if (!isCurrent() || !inst.atendente) return;
    // Freio de seguranca (contra loop, ex: dois robos conversando): no maximo 40 mensagens do robo por conversa a
    // cada 2 minutos. Conferido ANTES de mandar ao backend, pra a conversa nao andar (nem cobrar) sem responder.
    const agora0 = Date.now();
    const hist0 = (inst.atendEnvios[de] || []).filter((t) => agora0 - t < 2 * 60 * 1000);
    if (hist0.length >= 40) { console.error(`[LOJA BOT] atendente loja ${lojaId}: freio de seguranca na conversa ${de}`); inst.atendEnvios[de] = hist0; return; }
    let nomeContato = '';
    try { const ct = await msg.getContact(); nomeContato = (ct && (ct.pushname || ct.name)) || ''; } catch (eC) {}
    const phone = await numeroReal(client, de);
    if (!phone) { console.error(`[LOJA BOT] atendente loja ${lojaId}: nao achei o numero real de ${de}`); return; }
    const corpo = { lojaId, phone, chatId: de, nomeContato, tipo: msg.type === 'location' ? 'location' : (msg.type === 'chat' ? 'chat' : msg.type), texto: msg.type === 'chat' ? (msg.body || '') : '' };
    if (msg.type === 'location' && msg.location) { corpo.lat = msg.location.latitude; corpo.lng = msg.location.longitude; }
    const r = await fetch(BACKEND_URL + '/atendente/mensagem', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bot-secret': BOT_SECRET }, body: JSON.stringify(corpo) });
    const j = await r.json().catch(() => ({}));
    inst.lastActivity = Date.now();
    const respostas = (j.respostas || []).slice(0, 5);
    const hist = (inst.atendEnvios[de] || []).filter((t) => Date.now() - t < 2 * 60 * 1000);
    for (const resp of respostas) {
      if (!isCurrent() || !inst.atendente) break;
      let enviada;
      if (resp.qr) {
        const dataUrl = await qrcode.toDataURL(String(resp.qr), { width: 480, margin: 2 });
        enviada = await client.sendMessage(de, new MessageMedia('image/png', dataUrl.split(',')[1], 'pix-qrcode.png'), { caption: resp.texto || '' });
      } else enviada = await client.sendMessage(de, resp.texto);
      marcarEnviada(inst, enviada);
      if (resp.loc && isFinite(parseFloat(resp.loc.lat)) && isFinite(parseFloat(resp.loc.lng))) {
        // Pin no mapa (endereco digitado pelo cliente, pra ele conferir)
        try {
          await new Promise((ok) => setTimeout(ok, 500));
          const pin = await client.sendMessage(de, new Location(parseFloat(resp.loc.lat), parseFloat(resp.loc.lng), { name: String(resp.loc.nome || 'Endereço de entrega').slice(0, 80) }));
          marcarEnviada(inst, pin);
        } catch (e) { console.error(`[LOJA BOT] pin loja ${lojaId}:`, e.message); }
      }
      hist.push(Date.now());
      await new Promise((ok) => setTimeout(ok, 700));
    }
    inst.atendEnvios[de] = hist;
  }
  // Alguem da loja respondeu pelo celular (mensagem "minha" que o robo nao mandou): o atendente para nessa conversa
  client.on('message_create', async (msg) => {
    try {
      if (!isCurrent() || !inst.atendente || !msg || !msg.fromMe) return;
      const id = msg.id && msg.id._serialized;
      if (id && inst.enviadasPeloRobo.has(id)) return;
      await new Promise((ok) => setTimeout(ok, 1500)); // da tempo do sendMessage do robo registrar o id
      if (id && inst.enviadasPeloRobo.has(id)) return;
      const para = String(msg.to || '');
      if (!(para.endsWith('@c.us') || para.endsWith('@lid'))) return;
      const phone = await numeroReal(client, para);
      if (!phone) return;
      await fetch(BACKEND_URL + '/atendente/loja-respondeu', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bot-secret': BOT_SECRET }, body: JSON.stringify({ lojaId, phone }) });
    } catch (e) { console.error(`[LOJA BOT] loja respondeu ${lojaId}:`, e.message); }
  });

  client.on('disconnected', async (reason) => {
    if (!isCurrent()) return;
    console.log(`[LOJA BOT] Loja ${lojaId} desconectada: ${reason}`);
    inst.status = 'disconnected';
    inst.qrCode = null;
    inst.phone = null;
    inst.client = null;
    const waiters = inst.waiters.splice(0, inst.waiters.length);
    waiters.forEach(w => w.reject(new Error('Loja desconectada: ' + reason)));
    // Fecha o browser desse client explicitamente: o evento 'disconnected'
    // por si so nao mata o processo do Chrome que ficaria orfao.
    await safeDestroy(client);
  });

  // client.initialize() retorna uma Promise. Sem tratar o erro dela, uma
  // falha ao abrir o Chrome de UMA loja (ex: sem memoria disponivel no
  // momento) derrubava o processo inteiro e desconectava TODAS as lojas de
  // uma vez - por isso o .catch abaixo.
  client.initialize().catch(e => {
    if (!isCurrent()) return;
    console.error(`[LOJA BOT] Erro ao inicializar loja ${lojaId}:`, e.message);
    inst.status = 'disconnected';
    inst.qrCode = null;
    inst.client = null;
    const waiters = inst.waiters.splice(0, inst.waiters.length);
    waiters.forEach(w => w.reject(e));
  });
  inst.client = client;
}

// Coloca a loja para "dormir": fecha o Chrome/Puppeteer (libera memoria) mas
// preserva a sessao salva em disco (LocalAuth), entao da pra acordar rapido
// e sem pedir QR de novo.
async function hibernateInstance(lojaId) {
  const inst = instances[lojaId];
  if (!inst || inst.status !== 'connected') return;
  console.log(`[LOJA BOT] Loja ${lojaId} hibernando por inatividade`);
  const client = inst.client;
  inst.client = null;
  inst.status = 'hibernated';
  inst.qrCode = null;
  await safeDestroy(client);
}

// Verifica periodicamente quais lojas estao conectadas mas ociosas ha muito
// tempo e hiberna elas para economizar memoria.
setInterval(() => {
  const now = Date.now();
  Object.keys(instances).forEach(lojaId => {
    const inst = instances[lojaId];
    if (inst.status === 'connected' && inst.lastActivity && (now - inst.lastActivity) > IDLE_TIMEOUT_MS) {
      hibernateInstance(lojaId).catch(e => console.error(`[LOJA BOT] Erro ao hibernar loja ${lojaId}:`, e.message));
    }
  });
}, HIBERNATE_CHECK_INTERVAL_MS);

// Garante que a loja esta acordada (conectada) antes de usar o client.
// Se estiver hibernada, reconecta usando a sessao ja salva em disco - nao
// deve pedir QR de novo. Se ja estiver conectada, so atualiza lastActivity.
async function ensureAwake(lojaId) {
  const inst = getInstance(lojaId);

  if (inst.status === 'connected' && inst.client) {
    inst.lastActivity = Date.now();
    return inst;
  }

  if (inst.status === 'hibernated') {
    // Se ja tem um "acordar" em andamento (ex: duas mensagens chegaram quase
    // juntas para a mesma loja), reaproveita a mesma promise em vez de
    // disparar dois startClient() concorrentes pra mesma loja.
    if (!inst.wakingPromise) {
      inst.wakingPromise = (async () => {
        console.log(`[LOJA BOT] Loja ${lojaId} acordando (estava hibernada)`);
        const waitPromise = new Promise((resolve, reject) => {
          inst.waiters.push({ resolve, reject });
        });
        await startClient(lojaId);
        await Promise.race([
          waitPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout acordando a loja')), WAKE_TIMEOUT_MS))
        ]);
      })().finally(() => { inst.wakingPromise = null; });
    }
    await inst.wakingPromise;
    inst.lastActivity = Date.now();
    return inst;
  }

  return inst;
}

// ============================
// ROTAS PÃBLICAS (sem auth)
// ============================

// Status de uma loja
app.get('/api/loja/:lojaId/status', (req, res) => {
  const { lojaId } = req.params;
  const inst = instances[lojaId];
  if (!inst) return res.json({ status: 'disconnected', phone: null, qrCode: null });
  res.json({ status: inst.status, phone: inst.phone, qrCode: inst.qrCode });
});

// Conectar loja (inicia o client e gera QR)
app.post('/api/loja/:lojaId/connect', (req, res) => {
  const { lojaId } = req.params;
  startClient(lojaId).catch(e => console.error(`[LOJA BOT] Erro ao conectar loja ${lojaId}:`, e.message));
  res.json({ ok: true, message: 'Iniciando conexÃ£o...' });
});

// Desconectar loja
app.post('/api/loja/:lojaId/disconnect', async (req, res) => {
  const { lojaId } = req.params;
  const inst = instances[lojaId];
  if (inst && inst.client) {
    try { await inst.client.logout(); } catch(e) {}
    try { await inst.client.destroy(); } catch(e) {}
  }
  instances[lojaId] = { client: null, status: 'disconnected', qrCode: null, phone: null, lastActivity: 0, waiters: [], wakingPromise: null };
  res.json({ ok: true });
});

// ============================
// ROTAS INTERNAS (com auth)
// ============================

// Enviar mensagem para nÃºmero
app.post('/api/send-message', auth, async (req, res) => {
  const { lojaId, phone, message } = req.body;
  if (!lojaId || !phone || !message) return res.status(400).json({ error: 'lojaId, phone e message obrigatorios' });

  let inst = instances[lojaId];
  if (!inst || (inst.status !== 'connected' && inst.status !== 'hibernated')) {
    return res.status(503).json({ error: 'Bot desta loja nao esta conectado' });
  }

  try {
    inst = await ensureAwake(lojaId);
  } catch (e) {
    console.error(`[LOJA BOT] Erro ao acordar loja ${lojaId}:`, e.message);
    return res.status(503).json({ error: 'Nao foi possivel reconectar o bot desta loja' });
  }

  if (!inst || inst.status !== 'connected' || !inst.client) {
    return res.status(503).json({ error: 'Bot desta loja nao esta conectado' });
  }

  try {
    const numClean = phone.replace(/\D/g, '');
    // Numero brasileiro sem o codigo do pais (DDD + numero = 10 ou 11 digitos) precisa
    // do "55" na frente antes de resolver no WhatsApp - sem isso o getNumberId pode
    // casar com um numero de outro pais que tem a mesma sequencia de digitos, mandando
    // a mensagem pro destinatario errado. Aqui e sempre Brasil, entao completamos o
    // codigo do pais quando ele nao vier junto (e nao mexemos se ja vier com 55 ou mais).
    const numBR = (numClean.length === 10 || numClean.length === 11) ? ('55' + numClean) : numClean;
    let numId = await inst.client.getNumberId(numBR);
    // Conta antiga registrada SEM o 9 (antes do nono digito): com 9 nao acha; tenta sem o 9 (e o contrario)
    if (numId == null && numBR.length === 13 && numBR.startsWith('55') && numBR[4] === '9') numId = await inst.client.getNumberId(numBR.slice(0, 4) + numBR.slice(5));
    else if (numId == null && numBR.length === 12 && numBR.startsWith('55') && /[6-9]/.test(numBR[4])) numId = await inst.client.getNumberId(numBR.slice(0, 4) + '9' + numBR.slice(4));
    if (numId == null) return res.status(404).json({ error: 'Numero nao encontrado no WhatsApp' });
    // Opcional: "qr" = texto (ex: Pix copia e cola) que vira imagem de QR Code, enviada com "message" de legenda
    if (req.body.qr) {
      const dataUrl = await qrcode.toDataURL(String(req.body.qr), { width: 480, margin: 2 });
      const media = new MessageMedia('image/png', dataUrl.split(',')[1], 'pix-qrcode.png');
      marcarEnviada(inst, await inst.client.sendMessage(numId._serialized, media, { caption: message }));
    } else {
      marcarEnviada(inst, await inst.client.sendMessage(numId._serialized, message));
    }
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Numero de telefone de verdade de uma conversa. O WhatsApp esconde o numero de alguns contatos e usa um
// "codigo interno" (@lid) no lugar: aqui pedimos ao WhatsApp o numero real ligado a esse codigo.
async function numeroReal(client, chatId) {
  const id = String(chatId || '');
  if (id.endsWith('@c.us')) return id.split('@')[0];
  try {
    if (typeof client.getContactLidAndPhone === 'function') {
      const r = await Promise.race([client.getContactLidAndPhone([id]), new Promise((ok) => setTimeout(() => ok(null), 8000))]);
      const pn = r && r[0] && r[0].pn;
      if (pn) return String(pn).split('@')[0];
    }
  } catch (e) {}
  try {
    const ct = await client.getContactById(id);
    if (ct && ct.number && ct.id && ct.id.server !== 'lid') return String(ct.number);
  } catch (e) {}
  return null;
}

function marcarEnviada(inst, m) {
  try {
    const id = m && m.id && m.id._serialized; if (!id) return;
    inst.enviadasPeloRobo.add(id);
    if (inst.enviadasPeloRobo.size > 500) inst.enviadasPeloRobo = new Set([...inst.enviadasPeloRobo].slice(-200));
  } catch (e) {}
}

// Atendente: a cada minuto pergunta ao backend quais lojas estao com o atendente ligado e online.
// Essas ficam acordadas (lendo mensagens); as outras voltam ao normal (hibernam quando ociosas).
// Robo acordou / loja abriu: responde quem mandou mensagem desde que a loja abriu (a ultima de cada cliente, uma vez so).
// O que veio antes da loja abrir fica sem resposta.
// So mensagem que o CLIENTE escreveu/mandou. Avisos automaticos do WhatsApp ("o codigo de seguranca mudou",
// chamada perdida, mensagem apagada, grupo...) chegam como mensagem e NAO podem acordar o robo.
const TIPOS_CLIENTE = ['chat', 'location', 'image', 'video', 'audio', 'ptt', 'document', 'sticker'];
function ehMensagemDoCliente(m) { return !!m && !m.fromMe && TIPOS_CLIENTE.indexOf(m.type) !== -1 && !m.isStatus && (m.type !== 'chat' || String(m.body || '').trim().length > 0); }
async function atenderPendentes(lojaId) {
  const inst = instances[lojaId]; if (!inst || !inst.client || inst.status !== 'connected' || !inst.atendente || !inst.atenderMensagem) return;
  const desde = inst.atendDesde || inst.atendLigadoEm || Date.now();
  const limite = Math.max(desde, Date.now() - 3 * 60 * 60 * 1000); // nunca mais de 3h pra tras
  let chats = [];
  try { chats = await Promise.race([inst.client.getChats(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 20000))]); } catch (e) { console.error(`[LOJA BOT] pendentes loja ${lojaId}:`, e.message); return; }
  const alvo = chats.filter((c) => !c.isGroup && c.unreadCount > 0 && (parseInt(c.timestamp, 10) || 0) * 1000 >= limite - 5000).slice(0, 30);
  for (const chat of alvo) {
    try {
      const de = chat.id && chat.id._serialized; if (!de || !(de.endsWith('@c.us') || de.endsWith('@lid'))) continue;
      const msgs = await chat.fetchMessages({ limit: 6 });
      const doCliente = msgs.filter((m) => ehMensagemDoCliente(m) && (parseInt(m.timestamp, 10) || 0) * 1000 >= limite - 5000);
      if (!doCliente.length) continue;
      const ultima = doCliente[doCliente.length - 1];
      if (!ultima.fromMe && msgs[msgs.length - 1] && msgs[msgs.length - 1].fromMe) continue; // a loja ja respondeu depois
      let jaVista = false;
      doCliente.forEach((m) => { const id = m.id && m.id._serialized; if (id) { if (m === ultima && inst.atendVistas.has(id)) jaVista = true; inst.atendVistas.add(id); } });
      if (jaVista) continue;
      console.log(`[LOJA BOT] loja ${lojaId}: respondendo mensagem que chegou com a loja aberta (${de})`);
      inst.atenderMensagem(ultima, de);
    } catch (e) { console.error(`[LOJA BOT] pendentes loja ${lojaId}:`, e.message); }
  }
}

async function sincronizarAtendente() {
  try {
    const r = await fetch(BACKEND_URL + '/atendente/lojas-ativas', { headers: { 'x-bot-secret': BOT_SECRET } });
    if (!r.ok) return;
    const dados = await r.json();
    const lista = new Set((dados.lojas || []).map(String)); const desdeMap = dados.desde || {};
    Object.keys(instances).forEach((id) => { if (!lista.has(id)) instances[id].atendente = false; });
    for (const lojaId of lista) {
      const inst = getInstance(lojaId);
      const novo = !inst.atendente;
      if (novo) inst.atendLigadoEm = Date.now();
      inst.atendDesde = parseInt(desdeMap[lojaId], 10) || inst.atendLigadoEm;
      inst.atendente = true;
      if (inst.status === 'connected') { inst.lastActivity = Date.now(); if (novo) atenderPendentes(lojaId).catch(() => {}); continue; }
      if (inst.status === 'loading' || inst.status === 'qr' || inst.wakingPromise) continue;
      // Sessao salva em disco (ex: depois de reiniciar o container): acorda sem pedir QR
      const temSessao = fs.existsSync(path.join(WWEBJS_AUTH_PATH, `session-loja_${lojaId}`));
      if (inst.falhouAcordarAte && Date.now() < inst.falhouAcordarAte) continue;
      if (inst.status === 'hibernated' || (inst.status === 'disconnected' && temSessao)) {
        inst.status = 'hibernated';
        ensureAwake(lojaId).catch(async (e) => {
          console.error(`[LOJA BOT] atendente: nao acordou loja ${lojaId}:`, e.message);
          // Sessao vencida (pediu QR) ou erro: fecha o Chrome pra nao ficar gastando memoria e espera 30 min pra tentar de novo
          inst.falhouAcordarAte = Date.now() + 30 * 60 * 1000;
          if (inst.status === 'qr' || inst.status === 'loading') { const c = inst.client; inst.client = null; inst.status = 'disconnected'; inst.qrCode = null; await safeDestroy(c); }
        });
      }
    }
  } catch (e) { console.error('[LOJA BOT] sincronizar atendente:', e.message); }
}
setTimeout(sincronizarAtendente, 20 * 1000);
setInterval(sincronizarAtendente, 60 * 1000);

// Health check
app.get('/health', (req, res) => {
  const summary = Object.entries(instances).map(([id, inst]) => ({
    lojaId: id, status: inst.status, phone: inst.phone
  }));
  res.json({ ok: true, instances: summary.length, detail: summary });
});

app.listen(PORT, () => console.log(`[LOJA BOT] Servidor rodando na porta ${PORT}`));

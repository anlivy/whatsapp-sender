import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '@whiskeysockets/baileys'
import express from 'express'
import qrcode from 'qrcode'
import pino from 'pino'
import fs from 'fs'
import NodeCache from '@cacheable/node-cache'

const app = express()
app.use(express.json())

const API_KEY = process.env.API_KEY
if (!API_KEY) {
  console.error('Variavel API_KEY nao configurada.')
  process.exit(1)
}
// Pasta da sessao do WhatsApp — configuravel pra testar localmente sem
// mexer na sessao de producao (e pra apontar pra um Volume no Railway).
const SESSIONS_DIR = process.env.SESSIONS_DIR || './sessions'
let sock = null
let qrBase64 = null
let connectionStatus = 'disconnected'
let lastCode = null
let watchdog = null
let starting = false

// Guarda os ultimos logs em memoria pra diagnosticar pela rota /logs
// (sem precisar abrir o painel do Railway).
const LOG_MAX = 200
const logLines = []
for (const level of ['log', 'error']) {
  const orig = console[level].bind(console)
  console[level] = (...args) => {
    const line = `${new Date().toISOString()} ${args.map(a => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`
    logLines.push(line)
    if (logLines.length > LOG_MAX) logLines.shift()
    orig(...args)
  }
}
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err))
process.on('uncaughtException', (err) => console.error('uncaughtException:', err))

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: timeout ${ms}ms`)), ms)),
  ])
}

function scheduleRestart(ms) {
  clearTimeout(watchdog)
  watchdog = setTimeout(startWhatsApp, ms)
}

// Quando o aparelho do destinatario nao consegue descriptografar uma mensagem
// (aparece "Aguardando mensagem" pra ele), ele pede reenvio. O Baileys so
// reenvia se getMessage devolver o conteudo original — sem isso a mensagem
// fica presa no relogio. Guarda as ultimas mensagens enviadas pra isso.
const SENT_CACHE_MAX = 1000
const sentMessages = new Map()
const msgRetryCounterCache = new NodeCache()

function rememberSent(msg) {
  if (!msg?.key?.id || !msg.message) return
  sentMessages.set(msg.key.id, msg.message)
  if (sentMessages.size > SENT_CACHE_MAX) {
    sentMessages.delete(sentMessages.keys().next().value)
  }
}

const authMiddleware = (req, res, next) => {
  const key = req.headers['apikey']
  if (key !== API_KEY) return res.status(401).json({ error: 'Unauthorized' })
  next()
}

// Para numeros brasileiros de 13 digitos (55+DDD+9+8), tenta 12 digitos (remove o 9).
// Para 12 digitos (55+DDD+8), tenta 13 digitos (adiciona o 9).
function alternateFormat(digits) {
  if (!digits.startsWith('55')) return null
  if (digits.length === 13) {
    const local = digits.slice(4)
    if (local.startsWith('9')) return digits.slice(0, 4) + local.slice(1)
  }
  if (digits.length === 12) {
    return digits.slice(0, 4) + '9' + digits.slice(4)
  }
  return null
}

// Retorna o JID correto verificando com o WhatsApp. Tenta o formato alternativo se o principal nao existir.
async function resolveJid(number) {
  const digits = number.replace(/\D/g, '')
  const primaryJid = `${digits}@s.whatsapp.net`

  try {
    const [primary] = await sock.onWhatsApp(primaryJid)
    if (primary?.exists) return primary.jid

    const alt = alternateFormat(digits)
    if (alt) {
      const [altResult] = await sock.onWhatsApp(`${alt}@s.whatsapp.net`)
      if (altResult?.exists) return altResult.jid
    }
  } catch (err) {
    console.error('Erro ao verificar numero:', err.message)
  }

  return null
}

let generation = 0
let consecutiveFails = 0

async function startWhatsApp() {
  if (starting) return
  starting = true
  const gen = ++generation
  clearTimeout(watchdog)
  try {
    await connectWhatsApp(gen)
  } catch (err) {
    console.error('Falha ao iniciar WhatsApp:', err)
    connectionStatus = 'disconnected'
    scheduleRestart(10000)
  } finally {
    starting = false
  }
}

async function connectWhatsApp(gen) {
  // Encerra socket anterior (se houver) pra nao ficar com dois conectando
  if (sock) {
    try { sock.ev.removeAllListeners(); sock.end(undefined) } catch {}
    sock = null
  }

  // Muitas falhas seguidas sem nunca chegar no QR = sessao salva corrompida.
  if (consecutiveFails >= 5) {
    console.log('Muitas falhas seguidas, apagando sessao salva...')
    fs.rmSync(SESSIONS_DIR, { recursive: true, force: true })
    consecutiveFails = 0
  }

  const { state, saveCreds } = await useMultiFileAuthState(SESSIONS_DIR)
  // Usa a versão ATUAL do WhatsApp Web (lida do próprio web.whatsapp.com).
  // A versão embutida no Baileys fica velha e o WhatsApp passa a recusar a
  // conexão com código 405 em loop (sem gerar QR) — aconteceu em 01/12/2026.
  // Timeout: no Railway essa busca pode travar pra sempre sem erro.
  let version
  try {
    ;({ version } = await withTimeout(fetchLatestWaWebVersion({}), 15000, 'fetchLatestWaWebVersion'))
  } catch (err) {
    console.error('Nao consegui ler versao do WA Web:', err.message)
    try {
      ;({ version } = await withTimeout(fetchLatestBaileysVersion(), 15000, 'fetchLatestBaileysVersion'))
    } catch (err2) {
      console.error('Nao consegui ler versao do Baileys:', err2.message)
    }
  }
  console.log('Versao WhatsApp Web:', version ? version.join('.') : '(padrao do Baileys)')

  // Watchdog: se em 60s nao gerar QR nem conectar, recomeça do zero.
  clearTimeout(watchdog)
  watchdog = setTimeout(() => {
    if (gen !== generation) return
    if (connectionStatus !== 'connected' && connectionStatus !== 'qr_ready') {
      console.log('Watchdog: 60s sem QR nem conexao, reiniciando socket...')
      consecutiveFails++
      startWhatsApp()
    }
  }, 60000)

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    msgRetryCounterCache,
    getMessage: async (key) => sentMessages.get(key.id),
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (gen !== generation) return
    try {
      if (qr) {
        qrBase64 = await qrcode.toDataURL(qr)
        connectionStatus = 'qr_ready'
        consecutiveFails = 0
        console.log('QR Code pronto!')
      }
      if (connection === 'close') {
        connectionStatus = 'disconnected'
        qrBase64 = null
        const code = lastDisconnect?.error?.output?.statusCode
        lastCode = code ?? lastDisconnect?.error?.message ?? null
        const shouldReconnect = code !== DisconnectReason.loggedOut
        console.log('Conexao encerrada, codigo:', code, 'erro:', lastDisconnect?.error?.message, 'reconectando:', shouldReconnect)
        if (shouldReconnect) {
          consecutiveFails++
          scheduleRestart(5000)
        } else {
          // Sessao deslogada pelo WhatsApp: apaga credenciais antigas e gera QR novo (sem precisar de Redeploy)
          fs.rmSync(SESSIONS_DIR, { recursive: true, force: true })
          console.log('Sessao removida, gerando novo QR code...')
          scheduleRestart(3000)
        }
      }
      if (connection === 'open') {
        connectionStatus = 'connected'
        qrBase64 = null
        consecutiveFails = 0
        clearTimeout(watchdog)
        console.log('WhatsApp conectado!')
      }
    } catch (err) {
      console.error('Erro no connection.update:', err)
    }
  })
}

app.get('/', (req, res) => {
  res.json({ status: 'ok', connection: connectionStatus, lastCode, version: '2.2.0' })
})

// Ultimos logs do servidor (pra diagnostico): /logs?key=API_KEY
app.get('/logs', (req, res) => {
  if (req.query.key !== API_KEY && req.headers['apikey'] !== API_KEY) return res.status(401).send('Unauthorized')
  res.type('text/plain').send(logLines.join('\n'))
})

// Forca gerar QR novo apagando a sessao salva: POST /reset com header apikey
app.post('/reset', authMiddleware, (req, res) => {
  console.log('Reset manual solicitado: apagando sessao...')
  fs.rmSync(SESSIONS_DIR, { recursive: true, force: true })
  connectionStatus = 'disconnected'
  qrBase64 = null
  consecutiveFails = 0
  scheduleRestart(1000)
  res.json({ ok: true })
})

app.get('/qr', (req, res) => {
  const key = req.query.key
  if (key !== API_KEY) return res.status(401).send('Unauthorized')
  if (connectionStatus === 'connected') {
    return res.send('<html><body style="font-family:sans-serif;text-align:center;padding:40px"><h2 style="color:green">&#x2705; WhatsApp Conectado!</h2></body></html>')
  }
  const img = qrBase64 ? `<img src="${qrBase64}" style="width:300px;height:300px"/>` : '<p>Aguardando QR code... atualize em 5 segundos</p>'
  res.send(`<html><head><meta http-equiv="refresh" content="10"/></head><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>Escaneie o QR Code</h2>${img}<p style="color:gray">Atualiza automaticamente a cada 10 segundos</p></body></html>`)
})

app.get('/qrcode', authMiddleware, (req, res) => {
  if (connectionStatus === 'connected') {
    return res.json({ status: 'connected', message: 'WhatsApp ja esta conectado' })
  }
  if (!qrBase64) {
    return res.json({ status: 'aguardando', message: 'Aguarde alguns segundos e tente novamente' })
  }
  res.json({ status: 'qr_ready', qrcode: qrBase64 })
})

app.post('/send', authMiddleware, async (req, res) => {
  const { number, text } = req.body
  if (!number || !text) {
    return res.status(400).json({ error: 'Campos number e text sao obrigatorios' })
  }
  if (!sock || connectionStatus !== 'connected') {
    return res.status(503).json({ error: 'WhatsApp nao conectado. Escaneie o QR code primeiro.' })
  }
  try {
    const jid = await resolveJid(number)
    if (!jid) {
      return res.status(422).json({ error: `Numero ${number} nao encontrado no WhatsApp` })
    }
    const sent = await sock.sendMessage(jid, { text })
    rememberSent(sent)
    res.json({ success: true, number: jid.replace('@s.whatsapp.net', ''), status: 'sent' })
  } catch (err) {
    console.error('Erro ao enviar:', err)
    res.status(500).json({ error: err.message })
  }
})

// Verifica se um numero existe no WhatsApp e retorna o JID correto
app.get('/check/:number', authMiddleware, async (req, res) => {
  if (!sock || connectionStatus !== 'connected') {
    return res.status(503).json({ error: 'WhatsApp nao conectado.' })
  }
  const jid = await resolveJid(req.params.number)
  if (!jid) {
    return res.json({ exists: false, number: req.params.number })
  }
  res.json({ exists: true, jid, number: jid.replace('@s.whatsapp.net', '') })
})

const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`)
  startWhatsApp()
})

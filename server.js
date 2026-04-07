const express = require('express');
const cors = require('cors');
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const https = require('https');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const SESSION_FILE = path.join('/tmp', 'pinterest_session.json');
const PORT = process.env.PORT || 3000;

// ─── Helpers ────────────────────────────────────────────────────────────────

function log(msg) {
  console.log(`[PinStorm] ${new Date().toISOString()} — ${msg}`);
}

function saveSession(cookies) {
  try {
    fs.writeFileSync(SESSION_FILE, JSON.stringify(cookies));
    log('Sessão salva.');
  } catch (e) {
    log('Erro ao salvar sessão: ' + e.message);
  }
}

function loadSession() {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    }
  } catch (e) {
    log('Sessão inválida, vai fazer login completo.');
  }
  return null;
}

function randomDelay(min = 800, max = 2500) {
  return new Promise(r => setTimeout(r, Math.random() * (max - min) + min));
}

async function downloadImage(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https.get(url, res => {
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(destPath); });
    }).on('error', err => {
      fs.unlink(destPath, () => {});
      reject(err);
    });
  });
}

// ─── Login ───────────────────────────────────────────────────────────────────

async function doLogin(page, email, senha) {
  log('Fazendo login no Pinterest...');
  await page.goto('https://pinterest.com/login/', { waitUntil: 'networkidle' });
  await randomDelay(1000, 2000);

  await page.fill('input[id="email"]', email);
  await randomDelay(500, 1000);
  await page.fill('input[id="password"]', senha);
  await randomDelay(500, 1000);
  await page.click('button[type="submit"]');

  try {
    await page.waitForURL('**/pinterest.com/**', { timeout: 15000 });
    await randomDelay(2000, 3000);
    log('Login realizado com sucesso.');
    return true;
  } catch (e) {
    log('Falha no login: ' + e.message);
    return false;
  }
}

// ─── Publicar Pin ─────────────────────────────────────────────────────────────

async function publicarPin({ titulo, descricao, hashtags, imagem_url, link, board, email, senha }) {
  let browser;
  const tmpImg = path.join('/tmp', `pin_${Date.now()}.jpg`);

  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
      ],
    });

    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
      locale: 'pt-BR',
    });

    // Tenta reutilizar sessão salva
    const cookies = loadSession();
    if (cookies) {
      await context.addCookies(cookies);
      log('Sessão carregada, pulando login...');
    }

    const page = await context.newPage();

    // Verifica se sessão ainda é válida
    await page.goto('https://pinterest.com/', { waitUntil: 'networkidle' });
    await randomDelay(1500, 2500);

    const loggedIn = await page.url().includes('pinterest.com') &&
      !(await page.url().includes('login'));

    const needsLogin = !cookies || !loggedIn ||
      await page.$('a[href="/login/"]') !== null;

    if (needsLogin) {
      const ok = await doLogin(page, email, senha);
      if (!ok) throw new Error('Falha no login. Verifique email e senha.');
      const newCookies = await context.cookies();
      saveSession(newCookies);
    }

    // Baixa imagem
    log('Baixando imagem...');
    await downloadImage(imagem_url, tmpImg);
    log('Imagem baixada: ' + tmpImg);

    // Navega para criação de pin
    log('Abrindo criador de pins...');
    await page.goto('https://pinterest.com/pin-creation-tool/', { waitUntil: 'networkidle' });
    await randomDelay(2000, 3500);

    // Upload da imagem
    log('Fazendo upload da imagem...');
    const fileInput = await page.$('input[type="file"]');
    if (!fileInput) throw new Error('Campo de upload não encontrado.');
    await fileInput.setInputFiles(tmpImg);
    await randomDelay(3000, 5000);

    // Título
    log('Preenchendo título...');
    const tituloInput = await page.$('input[placeholder*="ítulo"], input[data-test-id="pin-draft-title"], input[name="title"]');
    if (tituloInput) {
      await tituloInput.click();
      await randomDelay(300, 600);
      await tituloInput.fill(titulo);
      await randomDelay(500, 1000);
    }

    // Descrição + hashtags
    log('Preenchendo descrição...');
    const desc = descricao + (hashtags ? '\n\n' + hashtags.split(',').map(t => t.trim().startsWith('#') ? t.trim() : '#' + t.trim()).join(' ') : '');
    const descInput = await page.$('textarea[placeholder*="escrição"], textarea[data-test-id="pin-draft-description"], textarea[name="description"]');
    if (descInput) {
      await descInput.click();
      await randomDelay(300, 600);
      await descInput.fill(desc);
      await randomDelay(500, 1000);
    }

    // Link de destino
    if (link) {
      log('Preenchendo link...');
      const linkInput = await page.$('input[placeholder*="ite"], input[data-test-id="pin-draft-link"], input[name="link"]');
      if (linkInput) {
        await linkInput.click();
        await randomDelay(300, 600);
        await linkInput.fill(link);
        await randomDelay(500, 1000);
      }
    }

    // Board
    if (board) {
      log(`Selecionando board: ${board}`);
      try {
        const boardBtn = await page.$('[data-test-id="board-dropdown-select-button"]');
        if (boardBtn) {
          await boardBtn.click();
          await randomDelay(1000, 1500);
          const boardOption = await page.$(`[data-test-id="board-row"]:has-text("${board}")`);
          if (boardOption) await boardOption.click();
          await randomDelay(500, 1000);
        }
      } catch (e) {
        log('Aviso: não conseguiu selecionar board — ' + e.message);
      }
    }

    // Publicar
    log('Clicando em Publicar...');
    const publishBtn = await page.$('[data-test-id="board-dropdown-save-button"], button:has-text("Publicar"), button:has-text("Publish")');
    if (!publishBtn) throw new Error('Botão de publicar não encontrado.');
    await publishBtn.click();
    await randomDelay(3000, 5000);

    // Confirma publicação
    const url = page.url();
    log('URL após publicar: ' + url);

    // Atualiza cookies
    const freshCookies = await context.cookies();
    saveSession(freshCookies);

    await browser.close();
    if (fs.existsSync(tmpImg)) fs.unlinkSync(tmpImg);

    log('Pin publicado com sucesso!');
    return { sucesso: true, mensagem: 'Pin publicado com sucesso!' };

  } catch (err) {
    log('ERRO: ' + err.message);
    if (browser) await browser.close().catch(() => {});
    if (fs.existsSync(tmpImg)) fs.unlinkSync(tmpImg);
    return { sucesso: false, erro: err.message };
  }
}

// ─── Rotas ───────────────────────────────────────────────────────────────────

app.get('/status', (req, res) => {
  res.json({ online: true, servidor: 'PinStorm', versao: '1.0.0', hora: new Date().toISOString() });
});

app.post('/publicar', async (req, res) => {
  const { titulo, descricao, hashtags, imagem_url, link, board, email, senha } = req.body;

  if (!titulo || !imagem_url || !email || !senha) {
    return res.status(400).json({ sucesso: false, erro: 'Campos obrigatórios: titulo, imagem_url, email, senha' });
  }

  log(`Novo post recebido: "${titulo}"`);
  const resultado = await publicarPin({ titulo, descricao, hashtags, imagem_url, link, board, email, senha });
  res.json(resultado);
});

app.delete('/sessao', (req, res) => {
  try {
    if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
    res.json({ sucesso: true, mensagem: 'Sessão apagada. Próximo post fará login completo.' });
  } catch (e) {
    res.status(500).json({ sucesso: false, erro: e.message });
  }
});

app.post('/testar-login', async (req, res) => {
  const { email, senha } = req.body;
  if (!email || !senha) return res.status(400).json({ sucesso: false, erro: 'Email e senha obrigatórios.' });

  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
    const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' });
    const page = await context.newPage();
    const ok = await doLogin(page, email, senha);
    if (ok) {
      const cookies = await context.cookies();
      saveSession(cookies);
    }
    await browser.close();
    if (ok) res.json({ sucesso: true, mensagem: 'Login funcionando! Sessão salva.' });
    else res.json({ sucesso: false, erro: 'Email ou senha incorretos.' });
  } catch (e) {
    if (browser) await browser.close().catch(() => {});
    res.status(500).json({ sucesso: false, erro: e.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  log(`Servidor rodando na porta ${PORT}`);
});

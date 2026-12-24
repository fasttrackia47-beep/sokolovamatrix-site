// Public, read-only probes. Never start an order or send a customer token.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const site = 'https://sokolovamatrix.ru/';
const pay = 'https://pay.sokolovamatrix.ru';
const products = ['money', 'prime', 'year', 'full'];
const checkout = id => pay + '/checkout.html?product=' + id;
const post = data => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data)
});

async function request(url, options = {}, expected = 200) {
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (res.status !== expected) throw new Error('HTTP ' + res.status);
  return res;
}

const probes = [
  ['Сайт и ссылки на оформление', async () => {
    const html = await (await request(site)).text();
    const links = Array.from(html.matchAll(/<a\b[^>]*\shref=["']([^"']+)["']/gi), m => m[1]);
    return products.every(id => links.includes(checkout(id)));
  }],
  ['Страница оформления', async () => {
    const html = await (await request(checkout('money'))).text();
    if (!html.includes('id="checkout-view"')) return false;
    const scripts = await Promise.all(['checkout', 'purchase'].map(async name => {
      const path = html.match(new RegExp('src=["\'](/' + name + '\\.js(?:\\?[^"\']*)?)["\']'))?.[1];
      return path ? (await request(pay + path)).text() : '';
    }));
    return scripts[0].includes('matrixCheckout') && scripts[1].includes('webReady');
  }],
  ...products.map(id => ['Готовность оформления (' + id + ')', async () => {
    const options = post({ action: 'webReady', product: id });
    options.headers.Origin = pay;
    const data = await (await request(pay + '/api/checkout', options)).json();
    return data.ready === true && data.product?.id === id && data.product.amount > 0;
  }]),
  ['Страница анкеты', async () => {
    const html = await (await request(pay + '/order.html')).text();
    return html.includes('/order-form.js') && html.includes('/order.js');
  }],
  ['API анкет', async () => {
    // The expected unauthenticated response checks routing without touching any order.
    const data = await (await request(pay + '/api/form/status', {}, 400)).json();
    return data.ok === false && data.reason === 'no_token';
  }]
];

async function failed(items) {
  const results = await Promise.all(items.map(async ([name, probe]) => {
    try {
      if (await probe()) return true;
      console.log(name, '— неожиданный ответ');
    } catch (e) {
      console.log(name, /^HTTP \d{3}$/.test(e.message) ? e.message : '— ошибка соединения или ответа');
    }
    return false;
  }));
  return items.filter((_, i) => !results[i]);
}

const token = process.env.MONITOR_BOT_TOKEN?.trim();
const recipient = process.env.MONITOR_CHAT_ID?.trim();
const connect = process.env.CONNECT === 'true';
const state = '.monitor-state';
const output = (name, value) => appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');

async function telegram(method, data) {
  const response = await request('https://api.telegram.org/bot' + token + '/' + method, post(data))
    .catch(error => {
      const reason = /^HTTP \d{3}$/.test(error.message) ? error.message :
        error.name === 'TimeoutError' ? 'таймаут' : 'ошибка сети';
      console.error('Telegram ' + method + ' — ' + reason);
      throw new Error();
    });
  const result = await response.json();
  if (!result.ok) throw new Error();
  return result.result;
}

async function notify(failures) {
  const down = failures.length > 0;
  const next = down ? 'down' : 'up';
  let last = 'up';
  try { last = readFileSync(state, 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }

  if (!token && !recipient && !connect) {
    console.log('::warning::Telegram ещё не подключён');
    return;
  }
  if (!token || !recipient) {
    console.error('Telegram — отсутствует один из секретов');
    throw new Error();
  }
  let chat = recipient;
  // Check enrollment on deployment. Only manual setup can send to a resolved username.
  if ((connect || process.env.GITHUB_EVENT_NAME === 'push') && /^@[a-z0-9_]+$/i.test(recipient)) {
    const updates = await telegram('getUpdates', { timeout: 0, allowed_updates: ['message'] });
    const ids = new Set(updates.map(update => update.message).filter(m =>
      m?.text === '/start' && m.chat.type === 'private' && m.chat.id === m.from?.id &&
      !m.from.is_bot && '@' + m.from.username?.toLowerCase() === recipient.toLowerCase()
    ).map(m => String(m.chat.id)));
    if (ids.size !== 1) {
      console.error(!updates.length ? 'Telegram — нет входящих обновлений' :
        updates.some(u => u.message?.text === '/start') ? 'Telegram — нет однозначного совпадения получателя' :
        'Telegram — нет команды /start');
      throw new Error();
    }
    if (!connect) {
      console.log('Telegram — личный чат подтверждён, ожидается ручное подключение');
      return;
    }
    chat = [...ids][0];
  }
  if (!/^[1-9]\d{0,15}$/.test(chat)) {
    console.error('Telegram — требуется ID личного чата');
    throw new Error();
  }
  if (!connect && last === next) return;

  const time = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
  const lines = [];
  if (connect) lines.push('🔔 Матрица · Мониторинг подключён', 'Проверяю раз в час. Напишу при сбое и восстановлении.');
  if (down) lines.push('🔴 Две проверки подряд не прошли', ...failures.map(([name]) => '• ' + name));
  else lines.push(connect ? '🟢 Все проверки прошли' : '🟢 Сайт, оформление и анкеты снова доступны');
  lines.push(time);
  if (chat !== recipient) lines.push('ID чата для настройки: ' + chat);
  const sent = await telegram('sendMessage', { chat_id: chat, text: lines.join('\n') });
  if (String(sent.chat.id) !== chat) throw new Error();
  console.log('Telegram подтвердил доставку в нужный чат');
  if (next !== last) {
    writeFileSync(state, next);
    output('changed', true);
  }
}

let failures = await failed(probes);
if (failures.length) {
  console.log('Через минуту повторяем только неудачные проверки');
  await sleep(60000);
  failures = await failed(failures);
}
console.log('Проверок:', probes.length, 'Ошибок:', failures.length);
output('down', failures.length > 0);
try { await notify(failures); }
catch {
  // Never log a Telegram request URL, response body, chat ID or exception details.
  console.error('::error::Проверьте секреты Telegram, запуск бота и доступность API');
  process.exitCode = 1;
}

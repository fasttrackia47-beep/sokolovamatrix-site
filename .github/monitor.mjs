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

  if (!/^\d+:[\w-]{30,}$/.test(token || '') || !/^[1-9]\d{0,15}$/.test(recipient || '')) {
    console.error('Telegram — требуется токен бота и числовой ID личного чата');
    throw new Error();
  }
  if (last === next) return;

  const time = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
  const lines = [];
  if (down) lines.push('🔴 Две проверки подряд не прошли', ...failures.map(([name]) => '• ' + name));
  else lines.push('🟢 Сайт, оформление и анкеты снова доступны');
  lines.push(time);
  const sent = await telegram('sendMessage', { chat_id: recipient, text: lines.join('\n') });
  if (String(sent.chat.id) !== recipient) throw new Error();
  console.log('Telegram подтвердил доставку в нужный чат');
  writeFileSync(state, next);
  output('changed', true);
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

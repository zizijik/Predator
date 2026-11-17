// 통합 검증용 API 호출 도구: node test/api.mjs <METHOD> <path> [json]
const base = `http://127.0.0.1:${process.env.PREDATOR_PORT || 4317}`;
const html = await (await fetch(base + '/')).text();
const csrf = html.match(/name="csrf" content="([^"]+)"/)[1];
const [method, p, body] = process.argv.slice(2);
const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Predator-Token': csrf }, body: body || undefined });
console.log(await r.text());

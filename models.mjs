// Local model registry for the live meter and usage history.
// Override with BOARD_LOCAL_MODELS, either JSON ([{"port":8080,"id":"my-model","label":"My model"}])
// or a short list ("8080=my-model:My model,8081=other-model").
const DEFAULT_MODELS = [
  { port: 8080, id: 'local-model-a', label: 'Local model A' },
  { port: 8081, id: 'local-model-b', label: 'Local model B' }
];
const ID = /^[A-Za-z0-9][\w.-]{0,63}$/;

export function parseModels(text) {
  if (!text || !text.trim()) return DEFAULT_MODELS;
  let rows;
  if (text.trim().startsWith('[')) rows = JSON.parse(text);
  else rows = text.split(',').filter((s) => s.trim()).map((s) => {
    const m = s.trim().match(/^(\d{1,5})=([^:]+)(?::(.+))?$/);
    if (!m) throw new Error('BOARD_LOCAL_MODELS: expected port=id[:label]');
    return { port: Number(m[1]), id: m[2].trim(), label: (m[3] ?? m[2]).trim() };
  });
  if (!Array.isArray(rows)) throw new Error('BOARD_LOCAL_MODELS: expected a list');
  const seen = new Set();
  return rows.map((r) => {
    const port = Number(r?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || seen.has(port)) throw new Error('BOARD_LOCAL_MODELS: bad port');
    if (typeof r.id !== 'string' || !ID.test(r.id)) throw new Error('BOARD_LOCAL_MODELS: bad model id');
    seen.add(port);
    const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 40) : r.id;
    return { port, id: r.id, label };
  });
}

export const LOCAL_MODELS = parseModels(process.env.BOARD_LOCAL_MODELS);

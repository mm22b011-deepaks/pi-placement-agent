// Thin client for taskd (Bearer token, localhost).
export class TaskdError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}

export function createApi({ url = 'http://127.0.0.1:8765', token, fetchImpl = fetch } = {}) {
  async function call(method, path, body) {
    let r;
    try {
      r = await fetchImpl(url + path, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
      });
    } catch (e) { throw new TaskdError(0, `taskd unreachable: ${e.message}`); }
    let data = null;
    try { data = await r.json(); } catch { /* empty */ }
    if (!r.ok) throw new TaskdError(r.status, data?.detail || `HTTP ${r.status}`);
    return data;
  }
  return {
    classify: (text) => call('POST', '/classify', { text }),
    createTask: (text, { origin = 'typed', due, list } = {}) => call('POST', '/tasks', { text, origin, due, list }),
    createNote: (text, { origin = 'typed' } = {}) => call('POST', '/notes', { text, origin }),
    list: (filter = 'open') => call('GET', `/tasks?filter=${filter}`),
    done: (id) => call('POST', `/tasks/${id}/done`),
    del: (id) => call('DELETE', `/tasks/${id}`),
    undo: () => call('POST', '/undo'),
    patchDue: (id, due_text) => call('PATCH', `/tasks/${id}`, { due_text }),
    setKind: (id, kind) => call('POST', `/items/${id}/kind`, { kind }),
    get: (id) => call('GET', `/items/${id}`),
  };
}

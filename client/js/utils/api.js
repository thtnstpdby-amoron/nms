/** JSON request to the NMS. Throws an Error with .status and .body when refused. */
export async function api(url, { method = 'GET', body } = {}) {
    const res = await fetch(url, {
        method, credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed.'), { status: res.status, body: data });
    return data;
}

// Only named, unambiguous text controls in the current top-level document.
// Never synthesize input/change events: sites can submit on either one.
export function pageState(doc, url, saved) {
    const win = doc.defaultView;
    if (!win || !/^https?:/.test(url))
        throw Error('Missing document');
    const controls = Array.from(doc.querySelectorAll('input,textarea'));
    const matches = (a, b) => a.type === b.type && a.name === b.name && a.id === b.id;
    const find = (item) => {
        const fields = controls.filter(el => matches(el, item));
        const el = fields[0];
        if (fields.length !== 1 || !el || !(el.id || el.name) || !['text', 'search', 'textarea'].includes(el.type) ||
            el.disabled || el.readOnly || !el.getClientRects().length || el.autocomplete && !['on', 'off'].includes(el.autocomplete) ||
            typeof item.value !== 'string')
            throw Error('Draft field is unavailable');
        return el;
    };
    if (saved) {
        if (saved.url !== url || !Number.isFinite(saved.x) || !Number.isFinite(saved.y) || !Array.isArray(saved.drafts) || saved.drafts.length > 128)
            throw Error('Page changed');
        const fields = saved.drafts.map(find);
        fields.forEach((el, i) => { el.value = saved.drafts[i].value; });
        win.scrollTo({ left: saved.x, top: saved.y, behavior: 'instant' });
        if (fields.some((el, i) => el.value !== saved.drafts[i].value) || Math.abs(win.scrollY - saved.y) > 1 || Math.abs(win.scrollX - saved.x) > 1)
            throw Error('Page state readback failed');
        return saved;
    }
    const drafts = controls.filter(el => ['text', 'search', 'textarea'].includes(el.type) && el.value !== el.defaultValue &&
        !(el.type === 'textarea' && el.name === 'g-recaptcha-response' && !el.getClientRects().length)).map(el => {
        find(el);
        return { id: el.id, name: el.name, type: el.type, value: el.value };
    });
    const state = { url, x: win.scrollX, y: win.scrollY, drafts };
    if (drafts.length > 128 || JSON.stringify(state).length > 65536)
        throw Error('Page state exceeds transfer budget');
    return state;
}

"use strict";
function tabDestination(raw, tabs, current, website) {
    let url;
    const app = tabs.find(t => t.id === 'app');
    try {
        url = current === 'app' && /^[/?#]/.test(raw.trim()) ? new URL(raw, app?.url) : new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : 'https://' + raw.trim());
    }
    catch {
        return { id: website, action: 'navigate', url: raw };
    }
    if (app?.url && url.origin === new URL(app.url).origin && url.pathname === '/')
        url.pathname = '/app';
    const existing = tabs.find(t => t.url === url.href);
    if (existing)
        return { id: existing.id, action: existing.id === current ? 'reload' : 'select', url: url.href };
    const local = app?.url && url.origin === new URL(app.url).origin;
    return { id: local ? 'app' : website, action: 'navigate', url: local ? url.href : raw };
}
// Every presentation and the MCP adapter use the same selected record.
function createTabNavigation(workspace) {
    const address = document.querySelector('#address');
    let sites = [], website = '', selected = '', lastURL = '';
    let execute = () => { }, selectSite = () => { };
    const list = () => workspace?.tab ? [workspace.tab, ...sites] : sites;
    const current = () => workspace?.active ? 'app' : website;
    const active = () => list().find(t => t.id === current());
    function paint(force = false) {
        const tab = active();
        if (!tab)
            return;
        const url = tab.url || '';
        if (force || selected !== tab.id || (lastURL !== url && document.activeElement !== address))
            address.value = url;
        selected = tab.id;
        lastURL = url;
    }
    function select(id) {
        if (!list().some(t => t.id === id))
            throw Error('Unknown tab');
        if (workspace?.tab && workspace.active !== (id === 'app'))
            workspace.select(id === 'app');
        const pending = id !== 'app' && id !== website ? selectSite(id) : undefined;
        paint(true);
        return pending;
    }
    function dispatch(action, raw = address.value) {
        const target = action === 'navigate' ? tabDestination(raw, list(), current(), website) : { id: current(), action, url: undefined };
        if (target.id !== current())
            return dispatchTo(target, select(target.id));
        return dispatchTo(target);
    }
    function dispatchTo(target, pending) {
        if (target.action === 'select')
            return pending;
        if (target.action === 'navigate')
            address.value = target.url;
        return (target.id === 'app' ? workspace.execute : execute)(target.action, target.url);
    }
    async function command(cmd, edit) {
        if (cmd.name === 'browser_tabs') {
            switch (cmd.action || 'list') {
                case 'list': break;
                case 'select':
                    await select(cmd.tabId);
                    break;
                case 'new':
                case 'close':
                    if (!edit || cmd.tabId === 'app' || cmd.action === 'close' && !cmd.tabId && workspace?.active)
                        throw Error('Pinned tab');
                    if (cmd.action === 'new' && workspace?.active)
                        workspace.select(false);
                    await edit(cmd);
                    break;
                default: throw Error('Unknown tab action');
            }
            return { tabs: list().map(({ id, title, url }) => ({ id, title, url, active: id === current() })), active_tab: current() };
        }
        if (cmd.name === 'browser_navigate') {
            await dispatch((cmd.action || 'navigate'), cmd.url);
            return { status: 'applied' };
        }
        if (!workspace?.active)
            throw Error('Inactive tab');
        return workspace.tool(cmd);
    }
    function driver(site) {
        const pinned = Number.MAX_SAFE_INTEGER;
        const tabs = () => {
            const all = site.tabs();
            if (!workspace?.tab)
                return all;
            const { url, title } = workspace.tab;
            return [{ tabId: pinned, url, title, active: workspace.active }, ...all.map(t => ({ ...t, active: !workspace.active && t.active }))];
        };
        const navigate = (id, url) => {
            if (!workspace?.tab)
                return site.navigate(id, url);
            if (!tabs().some(t => t.tabId === id && t.active))
                throw Error('Select the tab first');
            return Promise.resolve(dispatch('navigate', url)).then(() => ({ ok: true, tabs: tabs() }));
        };
        async function remote(id, name, args) {
            if (id === pinned)
                return { ...await command({ ...args, name, id: crypto.randomUUID(), find: args.name }), tabId: id };
            if (workspace?.active || !site.remote)
                throw Error('Select the tab first');
            return site.remote(id, name, args);
        }
        return { ...site, tabs, navigate, get remote() { return workspace?.active || site.remote ? remote : undefined; },
            async tabAction(args) {
                if (!args.action || args.action === 'list')
                    return tabs();
                if (args.tabId === pinned) {
                    if (args.action !== 'update')
                        throw Error('Pinned tab');
                    if (args.update?.active || args.update?.url)
                        select('app');
                    if (args.update?.url)
                        return navigate(pinned, args.update.url);
                }
                else {
                    if (workspace?.active && (args.action === 'create' && args.active !== false || args.update?.active || args.update?.url))
                        workspace.select(false);
                    const result = await site.tabAction(args);
                    if (!workspace?.tab)
                        return result;
                    return { ...result, tabs: tabs() };
                }
                return { ok: true, tabs: tabs() };
            } };
    }
    document.querySelector('#nav').addEventListener('submit', e => { e.preventDefault(); dispatch('navigate'); });
    for (const name of ['home', 'back', 'forward', 'reload']) {
        document.getElementById(name === 'home' ? 'demo' : name)?.addEventListener('click', () => dispatch(name));
    }
    return { list, current, active, paint, select, dispatch, command, driver, bind: (handler) => { execute = handler; },
        update(tabs, id, onSelect) { sites = tabs; website = id; selectSite = onSelect; paint(); },
        setURL(url) { const tab = sites.find(t => t.id === website); if (tab)
            tab.url = url; paint(); } };
}
// Reconcile in place so title updates never steal focus from the document.
function renderBrowserTabs(list, nodes, tabs, active, workspace, select, closeTab) {
    const navigation = workspace?.navigation;
    navigation?.update(tabs, active, select);
    const entries = navigation?.list() ?? tabs;
    const focused = document.activeElement, hadFocus = list.contains(focused);
    const ids = new Set(entries.map(t => t.id));
    for (const [id, item] of nodes)
        if (!ids.has(id)) {
            item.row.remove();
            nodes.delete(id);
        }
    let before = list.firstElementChild;
    for (const { id, title, url } of entries) {
        let item = nodes.get(id);
        if (!item) {
            const row = document.createElement('div');
            row.className = 'browser-tab';
            row.setAttribute('role', 'presentation');
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.setAttribute('role', 'tab');
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'tab-close';
            close.textContent = '×';
            row.append(tab);
            if (id !== 'app') {
                row.dataset.tabId = tab.dataset.tabId = close.dataset.tabClose = id;
                tab.setAttribute('aria-controls', 'surface');
                row.append(close);
                close.addEventListener('click', () => closeTab(id));
            }
            tab.addEventListener('click', () => navigation ? navigation.select(id) : select(id));
            tab.addEventListener('keydown', e => {
                if (e.key === 'Delete') {
                    e.preventDefault();
                    if (id !== 'app')
                        closeTab(id);
                    return;
                }
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key))
                    return;
                const buttons = Array.from(list.querySelectorAll('[role="tab"]'));
                const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
                    (buttons.indexOf(tab) + (e.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length;
                e.preventDefault();
                buttons[next]?.focus();
            });
            item = { row, tab, close };
            nodes.set(id, item);
        }
        const label = (title || (url !== 'about:blank' && url) || 'Новая вкладка').slice(0, 200);
        const selected = id === (navigation?.current() ?? active);
        item.tab.textContent = label;
        item.tab.title = label + (url && url !== label ? '\n' + url : '');
        item.tab.setAttribute('aria-selected', String(selected));
        item.tab.tabIndex = selected ? 0 : -1;
        item.row.toggleAttribute('data-active', selected);
        item.close.setAttribute('aria-label', 'Закрыть вкладку «' + label + '»');
        item.close.title = 'Закрыть вкладку';
        if (item.row === before)
            before = before.nextElementSibling;
        else
            list.insertBefore(item.row, before);
    }
    if (hadFocus && !list.contains(focused))
        nodes.get(active)?.tab.focus();
}

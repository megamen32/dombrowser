"use strict";
// Reconcile in place so title updates never steal focus from the document.
function renderBrowserTabs(list, nodes, tabs, active, workspace, select, closeTab) {
    const entries = workspace?.label ? [{ id: null, title: workspace.label, url: '' }, ...tabs] : tabs;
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
            if (id !== null) {
                row.dataset.tabId = tab.dataset.tabId = close.dataset.tabClose = id;
                tab.setAttribute('aria-controls', 'surface');
                row.append(close);
                close.addEventListener('click', () => closeTab(id));
            }
            tab.addEventListener('click', () => {
                if (id === null || workspace?.active)
                    workspace?.select(id === null);
                if (id !== null)
                    select(id);
            });
            tab.addEventListener('keydown', e => {
                if (e.key === 'Delete') {
                    e.preventDefault();
                    if (id !== null)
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
        const selected = workspace?.active ? id === null : id === active;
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

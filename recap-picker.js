'use strict';

function makeRecapPicker(root, placeholder, onChange) {
  const trigger = root.querySelector('.choice-trigger');
  const label = trigger.querySelector('span');
  const panel = root.querySelector('.choice-panel');
  const search = root.querySelector('input');
  const status = root.querySelector('.choice-status');
  const results = root.querySelector('ul');
  const more = root.querySelector('.choice-more');
  const searchKey = text => text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
  const pageSize = 40;
  let items = [], selected, limit = pageSize;

  function render() {
    const terms = searchKey(search.value).trim().split(/\s+/).filter(Boolean);
    const matches = terms.length ? items.filter(item => terms.every(term => item.key.includes(term))) : items;
    const rows = matches.slice(0, limit).map(item => {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(item.value === selected?.value));
      const title = document.createElement('span');
      title.textContent = item.title;
      title.dir = 'auto';
      button.append(title);
      if (item.detail) {
        const detail = document.createElement('small');
        detail.textContent = item.detail;
        detail.dir = 'auto';
        button.append(detail);
      }
      button.addEventListener('click', () => {
        select(item);
        close(true);
        onChange(item.value);
      });
      row.append(button);
      return row;
    });
    results.replaceChildren(...rows);
    more.hidden = matches.length <= limit;
    status.textContent = matches.length ? `${Math.min(matches.length, limit).toLocaleString()} of ${matches.length.toLocaleString()} ${matches.length === 1 ? 'result' : 'results'}` : 'No matches. Try a different name.';
  }

  function select(item) {
    selected = item;
    label.textContent = item?.title ?? placeholder;
  }

  function close(focus = false) {
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }

  trigger.addEventListener('click', () => {
    if (!panel.hidden) return close();
    root.dispatchEvent(new Event('recap-picker-open', { bubbles: true }));
    search.value = '';
    limit = pageSize;
    render();
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    search.focus();
  });
  search.addEventListener('input', () => { limit = pageSize; render(); });
  more.addEventListener('click', () => {
    const firstNew = limit;
    limit += pageSize;
    render();
    results.querySelectorAll('button')[firstNew]?.focus();
  });
  root.addEventListener('keydown', event => {
    if (panel.hidden || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.target === search && event.key === 'Enter') {
      const first = results.querySelector('button');
      if (first && results.childElementCount === 1 && more.hidden) first.click();
      return;
    }
    const direction = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!direction || (event.target !== search && !results.contains(event.target))) return;
    const buttons = [...results.querySelectorAll('button')];
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(event.target);
    (event.target === search ? buttons[direction === 1 ? 0 : buttons.length - 1] : buttons[index + direction] ?? search).focus();
  });

  return {
    root, close,
    setOptions(options, current) {
      close();
      items = options.map(item => ({ ...item, key: searchKey(`${item.title} ${item.aliases ?? ''}`) }));
      select(items.find(item => item.value === current));
      search.value = '';
      results.replaceChildren();
      status.textContent = '';
    }
  };
}

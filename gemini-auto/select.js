(() => {
  const label = "Windows Local Agent";
  const newChat = () => /^\/(u\/\d+\/)?app\/?$/.test(location.pathname);
  const visible = el => el && el.getClientRects().length > 0;
  const composer = () => [...document.querySelectorAll('rich-textarea [contenteditable="true"],[role="textbox"][contenteditable="true"]')].find(visible);
  const clean = s => (s || "").replace(/[\u200b-\u200f\ufeff]/g,"").trim().replace(/\s+/g," ");
  const value = e => clean(e.innerText);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const row = '[id^="at-mentions-"],[role="menuitem"],[role="option"],button';
  function candidate(edit) {
    for (const el of document.querySelectorAll(row+',.cdk-overlay-container span')) {
      if (!visible(el) || edit.contains(el)) continue;
      if (![el.innerText,el.textContent,el.getAttribute("aria-label")].some(s => clean(s) === label)) continue;
      const item = el.closest(row) || el;
      if (item.closest('[id^="at-mentions-"],.cdk-overlay-container,[role="listbox"],[role="menu"]') && !item.matches(':disabled,[aria-disabled="true"]')) return item;
    }
  }
  let attempted = false, generation = 0;
  async function select(edit,id,retry=true) {
    const current = () => id === generation && newChat() && document.hasFocus() && composer() === edit;
        // Let the new route finish binding its mention listeners.
    await sleep(750);
    if (!current() || (value(edit) && value(edit)!=="@Win")) return;
    if (value(edit)==="@Win" && !candidate(edit)) {
      edit.focus({preventScroll:true});
      if (!current() || document.activeElement !== edit || value(edit)!=="@Win") return;
      const range = document.createRange();
      range.selectNodeContents(edit);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      document.execCommand("delete");
    }
    if (!value(edit)) {
      edit.focus({preventScroll:true});
      let prefix = "";
      for (const ch of "@Win") {
        if (value(edit) !== prefix) return;
        prefix += ch;
        edit.dispatchEvent(new KeyboardEvent("keydown",{key:ch,bubbles:true}));
        if (!current() || document.activeElement !== edit || !document.execCommand("insertText",false,ch)) return;
        edit.dispatchEvent(new KeyboardEvent("keyup",{key:ch,bubbles:true}));
        await sleep(ch==="@" ? 250 : 65);
      }
    }
    // Gemini can transfer focus to its menu while suggestions load.
    for (let n=0;n<35;n++) {
      await sleep(100);
      if (!current() || value(edit) !== "@Win") return;
      const item = candidate(edit);
      if (!item) continue;
      const options = {bubbles:true,cancelable:true,view:window,button:0};
      for (const type of ["pointerdown","mousedown","pointerup","mouseup","click"]) {
        if (!current() || value(edit) !== "@Win" || !item.isConnected) break;
        const EventType = type.startsWith("pointer") ? PointerEvent : MouseEvent;
        item.dispatchEvent(new EventType(type, options));
      }
      await sleep(350);
      if (current() && value(edit).includes(label)) edit.focus({preventScroll:true});
      return;
    }
    if (retry && current() && value(edit)==="@Win") select(edit,id,false);
  }
  setInterval(() => {
    if (!newChat() || document.querySelector('[id^="user-query-content-"]')) {
      attempted=false; generation++; return;
    }
    if (attempted || !document.hasFocus() || document.querySelector('dialog[open],[role="dialog"]')) return;
    const edit = composer();
    if (!edit || (document.activeElement !== edit && document.activeElement.matches('input,textarea,[contenteditable=true]'))) return;
    if (value(edit) && value(edit)!=="@Win") return;
    attempted=true;
    select(edit,++generation);
  },350);
})();

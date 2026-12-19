// Shared by page.js (Advanced sends each function separately) and Standard's isolated world
// (chrome.scripting.executeScript accepts packaged scripts, not imports or generated code).
globalThis.BridgeControls = {
  isSecret: function () {
    const tokens = (this.getAttribute?.("autocomplete") || "").toLowerCase().split(/\s+/);
    return (this instanceof HTMLInputElement && this.type === "password") || ["one-time-code", "current-password", "new-password"].some((t) => tokens.includes(t));
  },

  // True for the target or its contents, "label" for a possible label fallback. A nested
  // control or focusable element takes the click instead, even at the centre of the target.
  hitMatches: function (h, rejectNested, controls) {
    for (let n = h; n; n = n.parentNode || n.host) {
      if (n !== this) continue;
      if (rejectNested) for (let m = h; m !== this; m = m.parentNode || m.host) if (m.matches?.(controls + ", [tabindex]")) return false;
      return true;
    }
    const label = h.closest?.("label");
    if (label?.control !== this) return false;
    const ancestors = new Set();
    for (let n = this; n; n = n.parentNode || n.host) ancestors.add(n);
    // Label activation bubbles through shared ancestors too: a shared control or tab stop takes the
    // click, and only a shared structural focus container (tabindex=-1) is exempt.
    for (let n = h; n; n = n.parentNode || n.host) {
      if (n.matches?.(controls)) return false;
      if (n.hasAttribute?.("tabindex") && (!ancestors.has(n) || n.tabIndex >= 0)) return false;
    }
    return "label";
  },

  chooseOption: function (wanted) {
    if (!(this instanceof HTMLSelectElement)) return {error: "is not a <select>. For a custom dropdown, click it, then click the option"};
    if (this.matches(":disabled")) return {error: "is disabled"};
    const norm = (s) => s.replace(/\s+/g, " ").trim();
    const options = [...this.options];
    const option = options.find((o) => o.value === wanted) || options.find((o) => norm(o.label) === norm(wanted)) ||
      options.find((o) => norm(o.label).toLowerCase() === norm(wanted).toLowerCase());
    if (!option) return {error: `has no option ${JSON.stringify(wanted)}. Its options: ${options.slice(0, 50).map((o) => JSON.stringify(norm(o.label))).join(", ")}`};
    if (option.disabled || option.parentElement?.disabled) return {error: `has option ${JSON.stringify(norm(option.label))} disabled`};
    this.selectedIndex = option.index;
    this.dispatchEvent(new Event("input", {bubbles: true, composed: true}));
    this.dispatchEvent(new Event("change", {bubbles: true}));
    return {value: option.value, label: norm(option.label)};
  },
};

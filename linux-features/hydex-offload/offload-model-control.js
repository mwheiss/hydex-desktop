"use strict";

// The patch serializes this function into the composer along with its React and JSX imports.
module.exports = function createOffloadModelControl(React, jsx) {
  return function HydexOffloadModelControl() {
    const button = React.useRef(null);
    const menu = React.useRef(null);
    const request = React.useRef(0);
    const [catalog, setCatalog] = React.useState(null);
    const [open, setOpen] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(null);
    const label = catalog?.models.find((model) => model.id === catalog.selected)?.label;

    async function update(id) {
      const current = ++request.current;
      setBusy(true);
      setError(null);
      try {
        const send = globalThis.codexLinuxHydexOffloadModels;
        if (typeof send !== "function") throw new Error("Hydex is still connecting.");
        const result = await send(id);
        if (current !== request.current) return;
        setCatalog(result);
        if (id !== undefined) {
          menu.current?.hidePopover();
          button.current?.focus();
          try {
            localStorage.setItem("hydex.offloadModelChanged", String(Date.now()));
          } catch {}
        } else if (menu.current?.matches(":popover-open")) {
          requestAnimationFrame(() => menu.current?.querySelector('[aria-checked="true"]')?.focus());
        }
      } catch (err) {
        if (current === request.current) {
          setError(err?.message ?? "Could not read Hydex offload models.");
        }
      } finally {
        if (current === request.current) setBusy(false);
      }
    }

    React.useEffect(() => {
      const refresh = (event) => {
        if (event?.type === "storage" && event.key !== "hydex.offloadModelChanged") return;
        if (typeof globalThis.codexLinuxHydexOffloadModels === "function") void update();
      };
      refresh();
      window.addEventListener("hydex-offload-model-bridge-ready", refresh);
      window.addEventListener("focus", refresh);
      window.addEventListener("storage", refresh);
      return () => {
        request.current++;
        window.removeEventListener("hydex-offload-model-bridge-ready", refresh);
        window.removeEventListener("focus", refresh);
        window.removeEventListener("storage", refresh);
      };
    }, []);

    function toggle() {
      const anchor = button.current;
      const popover = menu.current;
      if (!anchor || !popover) return;
      if (popover.matches(":popover-open")) {
        popover.hidePopover();
        return;
      }
      const bounds = anchor.getBoundingClientRect();
      popover.style.left = `${Math.max(8, Math.min(bounds.left, window.innerWidth - 264))}px`;
      popover.style.bottom = `${Math.max(8, window.innerHeight - bounds.top + 8)}px`;
      popover.showPopover();
      void update();
    }

    function moveFocus(event) {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const options = Array.from(event.currentTarget.querySelectorAll('[role="menuitemradio"]:enabled'));
      if (!options.length) return;
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const active = options.indexOf(document.activeElement);
      const next = active < 0 ? (direction > 0 ? 0 : options.length - 1) : active + direction;
      event.preventDefault();
      options[(next + options.length) % options.length].focus();
    }

    const choices = (catalog?.models ?? []).map((model) => {
      const selected = model.id === catalog.selected;
      return jsx.jsxs("button", {
        type: "button",
        role: "menuitemradio",
        "aria-checked": selected,
        disabled: busy,
        onClick: () => void update(model.id),
        className: "flex w-full cursor-interaction items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm outline-none hover:bg-primary-ghost-hover focus-visible:bg-primary-ghost-hover" +
          (selected ? " bg-primary-ghost-hover" : ""),
        children: [
          jsx.jsxs("span", {
            children: [
              model.label,
              model.backend && jsx.jsx("span", { className: "block text-xs text-secondary", children: model.backend }),
            ],
          }),
          selected && jsx.jsx("span", { "aria-hidden": true, children: "✓" }),
        ],
      }, model.id);
    });
    return jsx.jsxs("span", {
      className: "relative inline-flex min-w-0",
      children: [
        jsx.jsxs("button", {
          ref: button,
          type: "button",
          "aria-label": "Hydex offload model",
          "aria-haspopup": "menu",
          "aria-expanded": open,
          title: label || "Hydex offload model",
          onClick: toggle,
          className: "h-token-button-composer flex max-w-[132px] min-w-0 cursor-interaction items-center gap-1 rounded-lg border border-default bg-primary px-2 text-sm text-default outline-none hover:bg-primary-ghost-hover focus-visible:ring-2 focus-visible:ring-ring",
          children: [
            jsx.jsx("span", { className: "truncate", children: label || "Offload model" }),
            jsx.jsx("span", { "aria-hidden": true, className: "text-tertiary", children: "⌄" }),
          ],
        }),
        jsx.jsxs("div", {
          ref: menu,
          popover: "auto",
          role: "menu",
          "aria-label": "Hydex offload model",
          "aria-busy": busy,
          className: "max-h-[70vh] w-64 max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl bg-surface-elevated-secondary p-1 text-default shadow-lg ring-1 ring-border",
          style: { position: "fixed", inset: "auto", margin: 0 },
          onToggle: (event) => setOpen(event.currentTarget.matches(":popover-open")),
          onKeyDown: moveFocus,
          children: [
            error && jsx.jsx("div", { role: "alert", className: "px-3 py-2 text-sm", children: error }),
            !catalog && busy && jsx.jsx("div", { role: "status", className: "px-3 py-2 text-sm", children: "Loading models…" }),
            ...choices,
          ],
        }),
      ],
    });
  };
};

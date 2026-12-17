// Apply the same preference as @noomers/brand/theme before first paint.
(() => {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  function sync() {
    let saved;
    try {
      saved = localStorage.getItem("noomers-theme");
    } catch {
      /* Storage can be unavailable. */
    }
    const mode = saved === "light" || saved === "dark" ? saved : media.matches ? "dark" : "light";
    document.documentElement.setAttribute("data-mode", mode);
  }
  sync();
  media.addEventListener("change", sync);
})();

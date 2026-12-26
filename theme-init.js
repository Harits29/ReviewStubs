/* Apply the saved UI theme before first paint (kept external so CSP can forbid inline scripts). */
try {
  if (localStorage.getItem("reviewstubs-ui-theme") === "light") {
    document.documentElement.dataset.theme = "light";
  }
} catch (e) {}

// Vercel Web Analytics queue stub. Kept external (not inline) so the CSP can stay script-src 'self'.
window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };

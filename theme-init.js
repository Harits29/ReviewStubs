/* Apply the saved UI theme before first paint (kept external so CSP can forbid inline scripts). */
try {
  if (localStorage.getItem("reviewstubs-ui-theme") === "light") {
    document.documentElement.dataset.theme = "light";
  }
} catch (e) {}

/* =========================================
   Security Engineering Journal
   Light / Dark theme switch
   ========================================= */

(() => {
  const root = document.documentElement;

  // Read the saved preference.
  const savedTheme = localStorage.getItem("site-theme");

  // Apply the saved theme, if one exists.
  if (savedTheme === "light") {
    root.classList.add("theme-light");
  }

  // Create the toggle button.
  const button = document.createElement("button");

  button.className = "theme-toggle";
  button.type = "button";
  button.setAttribute("aria-label", "Switch website theme");

  // Update the button label.
  function updateButton() {
    const isLight = root.classList.contains("theme-light");

    button.textContent = isLight
      ? "☾ Dark mode"
      : "☀ Light mode";
  }

  updateButton();

  // Switch themes when clicked.
  button.addEventListener("click", () => {
    const isLight = root.classList.toggle("theme-light");

    localStorage.setItem(
      "site-theme",
      isLight ? "light" : "dark"
    );

    updateButton();
  });

  // Add the button to the page.
  document.body.appendChild(button);
})();

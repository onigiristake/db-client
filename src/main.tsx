import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import { ModalApp } from "./app/ModalApp";
import "./index.css";
import { DEFAULT_THEME_ID, applyTheme } from "./themes/themes";
import { DEFAULT_SKIN } from "./lib/defaults";
import { MODAL_WINDOW_LABEL } from "./lib/ipc";

const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
document.documentElement.dataset.skin = DEFAULT_SKIN;
applyTheme(
  document.documentElement,
  { themeId: DEFAULT_THEME_ID },
  { systemDark: prefersDark, translucencyAvailable: false },
);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {getCurrentWindow().label === MODAL_WINDOW_LABEL ? <ModalApp /> : <App />}
  </React.StrictMode>,
);

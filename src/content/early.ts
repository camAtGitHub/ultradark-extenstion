// File: src/content/early.ts
// Synchronous document_start bootstrap — zero awaits, no storage.
import { debugSync } from "../utils/logger";
import { applyShield, ensurePreInjectCss } from "./instant-shield";

(() => {
  const root = document.documentElement;
  if (root.hasAttribute("data-udr-early")) {
    debugSync("[UltraDark][Early] document_start bootstrap already applied");
    return;
  }

  root.setAttribute("data-udr-early", "1");
  applyShield();
  ensurePreInjectCss();
  debugSync("[UltraDark][Early] Applied shield and pre-inject CSS at document_start");
})();

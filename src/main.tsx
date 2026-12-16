import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./ui/App.tsx";
import "./ui/styles.css";

// Replaced at build time, so the normal build contains none of the demo code.
if (import.meta.env.MODE === "demo") {
  const { startDemo } = await import("./demo/start.ts");
  await startDemo();
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

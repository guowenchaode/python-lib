import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import AgentPage from "./pages/AgentPage.jsx";
import CallPage from "./pages/CallPage.jsx";
import OllamaPage from "./pages/OllamaPage.jsx";
import Navigation from "./components/Navigation.jsx";
import "./styles.css";

function App() {
  return (
    <BrowserRouter>
      <Navigation />
      <Routes>
        <Route path="/agent" element={<AgentPage />} />
        <Route path="/agent/calls/:jobId" element={<CallPage />} />
        <Route path="/agent/calls/:jobId/:callId" element={<CallPage />} />
        <Route path="/ollama" element={<OllamaPage />} />
        <Route path="/" element={<Navigate to="/agent/" replace />} />
        <Route path="*" element={<Navigate to="/agent/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

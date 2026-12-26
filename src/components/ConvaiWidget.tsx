"use client";

import { useEffect } from "react";

const AGENT_ID = process.env.NEXT_PUBLIC_ELEVENLABS_AGENT_ID || "agent_7001kty498d4fdmsmed15mf47k1c";
const SCRIPT_URL = "https://unpkg.com/@elevenlabs/convai-widget-embed@0.34.1";

export default function ConvaiWidget() {
  useEffect(() => {
    if (document.querySelector("elevenlabs-convai")) return;

    const widget = document.createElement("elevenlabs-convai");
    widget.setAttribute("agent-id", AGENT_ID);
    document.body.appendChild(widget);

    if (!document.querySelector(`script[src="${SCRIPT_URL}"]`)) {
      const script = document.createElement("script");
      script.src = SCRIPT_URL;
      script.async = true;
      script.type = "text/javascript";
      document.body.appendChild(script);
    }
  }, []);

  return null;
}

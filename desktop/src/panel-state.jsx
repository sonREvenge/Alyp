import React from "react";
import { LoaderCircle } from "lucide-react";

export function PanelState({ children, loading, error, action }) {
  return (
    <div className="panel-state">
      <p role={error ? "alert" : "status"}>
        {loading && <LoaderCircle aria-hidden="true" size={16} />}
        {children}
      </p>
      {action}
    </div>
  );
}

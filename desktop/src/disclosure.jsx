import React, { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "../ui/Button";

export function Disclosure({ title, children }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="disclosure">
      <Button
        variant="ghost-muted"
        size="sm"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((expanded) => !expanded)}
      >
        <ChevronRight className="disclosure-chevron" />
        {title}
      </Button>
      <div id={id} className="disclosure-content" data-open={open ? "" : undefined} inert={!open}>
        <div className="disclosure-body">{children}</div>
      </div>
    </div>
  );
}

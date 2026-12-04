import { Button } from "./Button";

export function IconButton({ icon: Icon, label, ...props }) {
  return (
    <Button
      variant="ghost-muted"
      size="icon-sm"
      title={label}
      aria-label={label}
      {...props}
    >
      <Icon />
    </Button>
  );
}

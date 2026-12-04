import React from "react";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/Select";

export function Dropdown({ label, value, onChange, options, disabled, id, icon: Icon }) {
  const items = options.map((option) =>
    typeof option === "string"
      ? { value: option, label: option }
      : { value: option[0], label: option[1], disabled: option[2] },
  );
  return (
    <Select
      value={value}
      onValueChange={(next) => next !== null && onChange(next)}
      items={items}
      disabled={disabled}
    >
      <SelectTrigger aria-label={label} id={id}>
        {Icon && <Icon aria-hidden="true" />}
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} disabled={item.disabled}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
